import { readFile, writeFile, mkdir, copyFile, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer as createHttpsServer } from 'node:https';
import { request as httpRequest } from 'node:http';

import { connect as netConnect, createServer as createTcpServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createDiscoveryServer } from '../../deploy/discovery/server.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const runId = randomUUID();
const directory = fileURLToPath(new URL(`../runtime/client-network-${runId}/`, import.meta.url));
await mkdir(directory, { recursive: true });
const balance = process.argv.includes('--balance');
const liveRelay = process.argv.includes('--live-relay');
const phone = liveRelay && process.argv.includes('--phone');
const phonePassword = process.env.RIGHTDATA_RELAY_TEST_PASSWORD;
delete process.env.RIGHTDATA_RELAY_TEST_PASSWORD;
if (phone && !phonePassword) throw new Error('Missing test password');
const capacity = liveRelay || process.argv.includes('--capacity');
const backend = capacity ? null : JSON.parse((await readFile(process.env.COLLAB_SESSION || new URL('../runtime/client-integration-session.json', import.meta.url), 'utf8')).replace(/^\uFEFF/, ''));
const binary = process.env.RIGHTDATA_NETWORK_BINARY || `${root}/test/build/network-service-check/x86_64-pc-windows-msvc/debug/rightdata-network-service.exe`;
const certPath = `${directory}/localhost.pem`;
const keyPath = `${directory}/localhost.key`;
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', keyPath, '-out', certPath, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-addext', 'basicConstraints=critical,CA:FALSE'], { stdio: 'ignore', windowsHide: true });
const certificate = await readFile(certPath);
let loginSocket, reusedForDataset = false;
let active = 0, peak = 0, lookups = 0, writes = 0;
const held = [];
const tlsOptions = { key: await readFile(keyPath), cert: certificate };
const serveBackend = (req, res) => {
  if (capacity) {
    const probe = req.url === '/api/probe';
    if (!probe) peak = Math.max(peak, ++active);
    const complete = () => {
      if (!probe) active--;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({code:'ok', data: probe
        ? {service:'rightdata', ready:true, apiVersion:'1'} : {path:req.url}}));
    };
    if (req.method === 'POST') writes++;
    if (req.url.startsWith('/api/v1/users?hold=')) held.push(complete);
    else if (probe) complete();
    else setTimeout(complete, 40);
    return;
  }
  if (req.url === '/api/v1/auth/login') loginSocket = req.socket;
  if (req.url === '/api/v1/datasets') reusedForDataset = !!loginSocket && req.socket === loginSocket;
  const forward = httpRequest(new URL(req.url, backend.address), { method: req.method, headers: { ...req.headers, host: new URL(backend.address).host } }, upstream => {
    // Close measured sockets so the forwarding nodes flush per-tunnel logs.
    if (balance && req.url.startsWith('/api/v1/users')) upstream.headers.connection = 'close';
    res.writeHead(upstream.statusCode, upstream.headers); upstream.pipe(res);
  });
  forward.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(forward);
};
const tlsBackend = createHttpsServer(tlsOptions, serveBackend);
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
const tlsPort = liveRelay ? await new Promise((resolve, reject) => {
  tlsBackend.once('error',reject).listen(18445,'127.0.0.1',()=>resolve(18445));
}) : await listen(tlsBackend);
// Avoid measuring the Windows IPv6 refusal timeout for localhost.
const ipv6Backend = createHttpsServer(tlsOptions, serveBackend);
await new Promise((resolve, reject) => {
  ipv6Backend.once('error', err => ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(err.code) ? resolve() : reject(err));
  ipv6Backend.listen(tlsPort, '::1', resolve);
});
const discovery = createDiscoveryServer({ rateLimitMax: 1000 });
let deletes = 0;
discovery.on('request', req => {
  if (req.method === 'GET') lookups++;
  if (req.method === 'DELETE') deletes++;
});
const discoveryPort = await listen(discovery);
const discoveryUrl = liveRelay ? 'https://39.106.128.14' : `http://127.0.0.1:${discoveryPort}`;
const reserved = createTcpServer();
const closedPort = await listen(reserved);
await new Promise(resolve => reserved.close(resolve));
const processes = [];
const pipes = [];
const checks = [];
let restoredDirect;
const directSockets = new Set();

function pipeCall(pipe, op, extra = {}) {
  return new Promise((resolve, reject) => {
    const socket = netConnect(pipe);
    const id = randomUUID();
    let bytes = Buffer.alloc(0);
    socket.setTimeout(30000, () => socket.destroy(new Error('control pipe timeout: '+op)));
    socket.once('error', reject);
    socket.on('connect', () => {
      const body = Buffer.from(JSON.stringify({ v: 1, id, op, ...extra }));
      const prefix = Buffer.alloc(4); prefix.writeUInt32BE(body.length); socket.write(Buffer.concat([prefix, body]));
    });
    socket.on('data', part => {
      bytes = Buffer.concat([bytes, part]);
      if (bytes.length < 4) return;
      const length = bytes.readUInt32BE(0);
      if (length > 65536) { socket.destroy(new Error('oversize control frame')); return; }
      if (bytes.length < length + 4) return;
      const response = JSON.parse(bytes.subarray(4, length + 4)); socket.end();
      if (response.id !== id || response.v !== 1) { reject(new Error('invalid control response')); return; }
      if (!response.ok) { reject(new Error(response.error?.message || 'control failed')); return; }
      resolve(response.data);
    });
  });
}
async function until(check, timeout = 30000) {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) {
    try { const result = await check(); if (result) return result; } catch (error) { last = error; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw last || new Error('condition did not become ready');
}
async function startNode(name, serverUrl) {
  const folder = `${directory}/${name}`; await mkdir(folder, { recursive: true });
  const pipe = `\\\\.\\pipe\\rightdata-test-${name}-${runId}`;
  pipes.push(pipe);
  const config = { serverUrl, discoveryUrl, allowPublicRelay: true, enabled: true };
  await writeFile(`${folder}/network.json`, JSON.stringify(config));
  const localBinary = `${folder}/rightdata-network-service.exe`; await copyFile(binary, localBinary);
  const child = spawn(localBinary, ['--data-dir', folder], {
    env: { ...process.env, RIGHTDATA_NETWORK_PIPE: pipe, RIGHTDATA_TEST_LOOPBACK_PORT: name.startsWith('external') ? String(closedPort) : "", ...(!phone ? {RIGHTDATA_TEST_CA_PEM: certPath} : {}), ...(liveRelay && name.startsWith("external") ? {RIGHTDATA_TEST_OFFLINE_LAN:"1"} : {}), ...(name === 'external-no-udp' ? { RIGHTDATA_TEST_RELAY_ONLY:'1' } : {}) },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(createWriteStream(`${folder}/stdout.log`)); child.stderr.pipe(createWriteStream(`${folder}/stderr.log`));
  processes.push(child);
  return { pipe, process: child, status: await until(() => pipeCall(pipe, 'status')) };
}

function request(status, logicalUrl, path, { method = 'GET', body, token, tls = true } = {}) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const target = new URL(logicalUrl);
    const proxy = new URL(status.proxyUrl);
    const req = httpRequest({host:proxy.hostname,port:proxy.port,method,path:'http://'+target.host+path,agent:false,
      headers: {Host:target.host, 'Proxy-Authorization':'Basic '+Buffer.from('rightdata:'+status.proxyToken).toString('base64'),
        ...(tls?{'X-RightData-TLS':'1'}:{}), ...(encoded ? { 'Content-Type': 'application/json', 'Content-Length': encoded.length } : {}), ...(token ? { Authorization: 'Bearer '+token } : {}), Connection:'close'}}, response => {
      response.on('error', reject);
      const chunks = []; response.on('data', part => chunks.push(part));
      response.on('end', () => {
        try { resolve({ status: response.statusCode, body: path.startsWith('/api/swagger/') ? Buffer.concat(chunks).length : JSON.parse(Buffer.concat(chunks).toString() || 'null') }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error',reject);
    req.setTimeout(25000,()=>req.destroy(new Error('business request timeout')));
    req.end(encoded);
  });
}

async function run() {
  const internalUrl = phone ? 'https://10.231.1.3:8003' : `https://localhost:${tlsPort}`;
  const localNode = await startNode('internal', internalUrl);
  const internal = await until(async () => { const status = await pipeCall(localNode.pipe, 'status'); if (!status.ready && status.lastError) throw new Error(status.lastError); return status.ready ? status : false; });
  const key = createHash('sha256').update(internalUrl).digest('hex');
  assert.equal((await request(internal, internalUrl, '/api/probe')).status, 200);
  assert.deepEqual((await pipeCall(localNode.pipe, 'logs')).items, []);
  await until(async () => { const nodes = await fetch(`${discoveryUrl}/v1/servers/${key}/nodes`).then(response => response.json()); return nodes.nodes?.some(node => node.endpointId === internal.deviceId); });
  checks.push('internal node automatically registers without business login');
  let nodes;
  const list = async () => (await fetch(`${discoveryUrl}/v1/servers/${key}/nodes`)).json();
  if (liveRelay) {
    const second = await startNode('second', internalUrl);
    await until(async () => {
      const peers = (await list()).nodes;
      return [localNode,second].every(n=>peers.some(p=>p.endpointId===n.status.deviceId && p.relayUrl===discoveryUrl));
    });
    assert.equal(internal.mode,'direct');
    for (const [name, expected] of [['external','p2p'],['external-no-udp','relay']]) {
      const node = await startNode(name,internalUrl);
      const status = () => pipeCall(node.pipe,'status');
      const begin = Date.now();
      const warm = await request(node.status,internalUrl,'/api/probe');
      const state = await status();
      console.log(name,'cold',warm.status,Date.now()-begin,state.mode,state.peerPath,state.lastError);
      assert.equal(warm.status,200);
      assert.equal(state.mode,'peer');
      assert.equal(state.peerPath,expected);
      if (phone) {
        const call = async (path, token, body) => {
          const start = Date.now();
          const r = await request(node.status,internalUrl,'/api/v1/'+path,{method:body?'POST':'GET',body,token});
          console.log((await status()).peerPath,path,r.status,r.body?.code,Date.now()-start);
          assert.equal(r.status,200);
          assert.equal(r.body.code,'ok');
          return r.body.data;
        };
        const {accessToken} = await call('auth/login',undefined,{username:'test',password:phonePassword,remember:false});
        assert.ok(accessToken);
        try { await Promise.all(['auth/me','menus','datasets'].map(path=>call(path,accessToken))); }
        finally { await call('auth/logout',accessToken,{}); }
        if (expected === 'relay') {
          await Promise.all([localNode,second].map(n=>pipeCall(n.pipe,'stop')));
          await until(async()=>!(await list()).nodes.length);
          const checkRoute = async path => {
            const start = Date.now();
            const response = await request(node.status,internalUrl,'/api/probe');
            const route = await status();
            console.log('route',path,response.status,route.peerPath,Date.now()-start,route.lastError);
            assert.equal(response.status,200);
            assert.equal(route.peerPath,path);
          };
          await checkRoute('phone');
          const session = await call('auth/login',undefined,{username:'test',password:phonePassword,remember:false});
          assert.ok(session.accessToken);
          try {
            await Promise.all(Array.from({length:16},()=>call('auth/me',session.accessToken)));
            assert.equal((await status()).peerPath,'phone');
          } finally { await call('auth/logout',session.accessToken,{}); }
          const restored = await startNode('restored',internalUrl);
          await until(async()=>(await list()).nodes.some(n=>n.endpointId===restored.status.deviceId));
          await new Promise(resolve=>setTimeout(resolve,16500));
          await checkRoute('relay');
        }
        continue;
      }
      const times = await Promise.all(Array.from({length:16},async(_,i)=>{
        const start=Date.now(),path='/api/v1/users?case='+name+'&n='+i;
        const r=await request(node.status,internalUrl,path);
        assert.equal(r.status,200); assert.equal(r.body.data.path,path);
        return Date.now()-start;
      }));
      console.log(name,'16/16',Math.max(...times),'ms');
      const split = await until(async () => {
        const counts = await Promise.all([localNode,second].map(async n =>
          (await pipeCall(n.pipe,'logs',{limit:100})).items.filter(x =>
            x.peerId === node.status.deviceId && x.bytesSent && x.bytesReceived).length));
        return counts.every(Boolean) && counts;
      },8000);
      console.log(name,'completed tunnels sampled on both nodes',split);
      if (expected === 'relay') {
        const selected = (await status()).peerId;
        const victim = [localNode,second].find(n=>n.status.deviceId===selected);
        assert.ok(victim);
        victim.process.kill();
        await until(()=>victim.process.exitCode!==null || victim.process.signalCode!==null);
        const start=Date.now();
        const r=await request(node.status,internalUrl,'/api/v1/users?after=failover');
        const next=await status();
        console.log('failover',r.status,Date.now()-start,next.peerPath,next.lastError);
        assert.equal(r.status,200);
        assert.notEqual(next.peerId,selected);
        assert.equal(next.peerPath,'relay');
      }
    }
    return;
  }
  if (balance) {
    nodes = [localNode, await startNode('second', internalUrl)];
    await until(async () => (await list()).nodes.length === 2);
    lookups = 0;
  }
  const externalUrl = internalUrl;
  const externalNode = await startNode('external', externalUrl);
  const status = externalNode.status;
  const probe = await request(status, externalUrl, '/api/probe');
  assert.equal(probe.status, 200); assert.equal(probe.body.data.ready, true);
  assert.equal((await pipeCall(externalNode.pipe, 'status')).mode, 'peer');
  checks.push('unreachable direct endpoint falls back to iroh peer with end-to-end verified TLS');
  if (balance) {
    const login = await request(status, externalUrl, '/api/v1/auth/login', {method:'POST',body:{username:backend.username,password:backend.password}});
    assert.equal(login.status, 200);
    const token = login.body.data.accessToken;
    const counts = () => Promise.all(nodes.map(async node => (await pipeCall(node.pipe, 'logs', {limit:100})).items
      .filter(x => x.peerId === status.deviceId && x.bytesSent && x.bytesReceived).length));
    for (let batch=0; batch<4; batch++) {
      if (batch) await new Promise(resolve => setTimeout(resolve, 2300));
      await Promise.all(Array.from({length:8}, async () => {
        const r = await request(status, externalUrl, '/api/v1/users', {token});
        assert.equal(r.status, 200);
        assert.ok(r.body.data.items.length);
      }));
    }
    const split = await until(async () => {
      const rows = await counts();
      return rows[0]+rows[1] >= 32 && rows;
    }, 5000);
    console.log('32 authenticated reads',split,'directory GET',lookups);
    assert.ok(split.every(n => n > 0));
    assert.equal(lookups, 1);
    await new Promise(resolve => setTimeout(resolve, 24000));
    const advertised = await until(async () => {
      const rows = (await list()).nodes;
      return rows.length === 2 && rows.every(row => row.load?.capacity === 48) && rows;
    }, 45000);
    console.log('renewal load', advertised.map(n => n.load), 'unnecessary DELETE',deletes);
    assert.equal(deletes, 0);
    const warm = await request(status, externalUrl, '/api/v1/datasets', {token});
    assert.equal(warm.status, 200);
    const selected = (await pipeCall(externalNode.pipe,'status')).peerId;
    const victim = nodes.find(n => n.status.deviceId === selected);
    assert.ok(victim);
    const before = lookups;
    victim.process.kill();
    await until(() => victim.process.exitCode !== null || victim.process.signalCode !== null);
    const started = Date.now();
    const recovered = await request(status, externalUrl, '/api/v1/datasets', {token});
    assert.equal(recovered.status, 200);
    const route = await pipeCall(externalNode.pipe, 'status');
    assert.equal(route.mode, 'peer');
    assert.notEqual(route.peerId, selected);
    console.log('failover ms', Date.now()-started, 'additional GET',lookups-before);
    assert.equal(lookups, before);
    if (process.argv.includes('--offline')) {
      discovery.closeAllConnections();
      await new Promise(resolve => discovery.close(resolve));
      const offline = Date.now();
      for (let i=0; i<8; i++) {
        await new Promise(resolve => setTimeout(resolve, 8000));
        const result = await request(status, externalUrl, '/api/v1/users', {token});
        assert.equal(result.status, 200);
        assert.ok(result.body.data.items.length);
        console.log('directory down ms', Date.now()-offline, 'authenticated read', result.status);
      }
    }
    await request(status,externalUrl,'/api/v1/auth/logout',{method:'POST',token,body:{}});
    return;
  }
  if (capacity) {
    const cap = Number(process.env.RIGHTDATA_TEST_TUNNELS || 8);
    for (const n of [8, 32, 64, 96, 128]) {
      peak = 0;
      const initialLookups = lookups, start = performance.now();
      const elapsed = await Promise.all(Array.from({length:n}, async (_, i) => {
        const path = '/api/v1/users?batch=' + n + '&seq=' + i;
        const result = await request(status, externalUrl, path);
        assert.equal(result.status, 200);
        assert.equal(result.body.data.path, path);
        return Math.round(performance.now() - start);
      }));
      elapsed.sort((a,b) => a-b);
      console.log(JSON.stringify({ cap, n, peak, p95:elapsed[Math.ceil(n * .95)-1], max:elapsed.at(-1), lookups:lookups-initialLookups }));
      assert.ok(peak > 1 && peak <= cap);
      assert.ok(lookups - initialLookups < n);
    }
    if (process.argv.includes('--queue-timeout')) {
      const busy = Promise.all(Array.from({length:cap}, (_, i) =>
        request(status, externalUrl, '/api/v1/users?hold=' + i)));
      try {
        await until(() => held.length === cap, 6000);
        const rejected = await request(status, externalUrl, '/api/v1/users', { method:'POST', body:{test:true} });
        assert.equal(rejected.status, 503);
        assert.equal(rejected.body.code, 'relay_busy');
      } finally {
        held.splice(0).forEach(finish => finish());
        await busy;
      }
      assert.equal((await request(status, externalUrl, '/api/probe')).status, 200);
      assert.equal(writes, 0);
      console.log('Queue timeout returned 503, no write forwarded, probe recovered');
    }
    return;
  }
  assert.equal((await request(status,externalUrl,'/private')).status,403);
  assert.equal((await request(status,externalUrl,'/api/probe',{tls:false})).status,403);
  assert.equal((await request(status,'https://localhost:'+closedPort,'/api/probe')).status,403);
  const wrong = await startNode('wrong-host', 'https://127.0.0.1:'+tlsPort);
  assert.equal((await request(wrong.status,'https://127.0.0.1:'+tlsPort,'/api/probe')).status,502);
  checks.push('reject wrong origin, non-API, downgrade and certificate hostname mismatch');
  const login = await request(status, externalUrl, '/api/v1/auth/login', { method: 'POST', body: { username: backend.username, password: backend.password } });
  assert.equal(login.status, 200);
  const token = login.body.data.accessToken;
  assert.ok(token);
  const datasets = await request(status, externalUrl, '/api/v1/datasets', { token });
  assert.equal(datasets.status, 200); assert.equal(datasets.body.code, 'ok');
  assert.ok(reusedForDataset, 'separate authenticated local requests should share the upstream TLS socket');
  for (const asset of ['swagger-ui.css', 'swagger-ui-bundle.js']) {
    const path = '/api/swagger/assets/' + asset;
    const response = await request(status, externalUrl, path, { token });
    assert.equal(response.status, 200);
    assert.ok(response.body > 1000);
    assert.equal((await request(status, externalUrl, path, { method: 'POST', token })).status, 403);
  }
  checks.push('Swagger CSS and JS load through the proxy and reject POST');
  checks.push('login and dataset read reuse the same encrypted peer tunnel');
  checks.push('login and authenticated business query travel through the peer without node business login');
  const after = await pipeCall(externalNode.pipe, 'status'); assert.equal(after.allowPublicRelay, false);
  const published = await fetch(`${discoveryUrl}/v1/servers/${key}/nodes`).then(response => response.json());
  assert.ok(published.nodes.every(node => !node.relayUrl));
  checks.push('public business relay is disabled and registration contains no relay URL');
  await pipeCall(externalNode.pipe, 'stop');
  assert.equal((await request(status, externalUrl, '/api/probe')).status, 502);
  assert.equal((await pipeCall(externalNode.pipe, 'status')).enabled, false);
  checks.push('explicit pause blocks business traffic and status probes do not restart it');
  const resumed = await pipeCall(externalNode.pipe, 'start');
  assert.equal(resumed.deviceId, status.deviceId);
  assert.equal((await request(resumed, externalUrl, '/api/probe')).status, 200);
  assert.deepEqual((await pipeCall(externalNode.pipe, 'logs')).items, []);
  const logs = await until(async () => {
    const received = await pipeCall(localNode.pipe, 'logs');
    return received.items.some(item => item.peerId === status.deviceId && item.outcome === 'success') ? received : false;
  });
  assert.ok(logs.items.every(item => item.action === 'forward' && item.mode === 'peer' && [status.deviceId, wrong.status.deviceId].includes(item.peerId) && item.bytesSent + item.bytesReceived > 0));
  assert.ok(logs.items.some(item => item.peerId === status.deviceId && item.outcome === 'success' && item.bytesSent > 0 && item.bytesReceived > 0));
  assert.ok(!JSON.stringify(logs).includes(token)); assert.ok(!JSON.stringify(logs).includes(backend.password));
  checks.push('direct and outgoing traffic leave no relay logs; only the forwarding node records incoming transfers and byte counts');

  const backupNode = await startNode('internal-backup', internalUrl);
  await until(async () => {
    const nodes = await fetch(`${discoveryUrl}/v1/servers/${key}/nodes`).then(response => response.json());
    return nodes.nodes?.length >= 2;
  });
  await request(resumed, externalUrl, '/api/probe');
  const selectedPeer = (await pipeCall(externalNode.pipe, 'status')).peerId;
  const selectedNode = [localNode, backupNode].find(node => node.status.deviceId === selectedPeer);
  assert.ok(selectedNode, 'selected peer must belong to one of the two internal test nodes');
  selectedNode.process.kill();
  await until(() => selectedNode.process.exitCode !== null || selectedNode.process.signalCode !== null);
  const recovered = await request(resumed, externalUrl, '/api/v1/datasets', { token });
  assert.equal(recovered.status, 200);
  const recoveredStatus = await pipeCall(externalNode.pipe, 'status');
  assert.equal(recoveredStatus.mode, 'peer');
  assert.notEqual(recoveredStatus.peerId, selectedPeer);
  checks.push('a failed selected peer is replaced by another internal node while retaining the business session');

  let stallHandshake = false;
  restoredDirect = createTcpServer(socket => {
    if (stallHandshake) {
      directSockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => directSockets.delete(socket));
      return;
    }
    const upstream = netConnect({ host: '127.0.0.1', port: tlsPort });
    directSockets.add(socket); directSockets.add(upstream);
    socket.on('error', () => upstream.destroy()); upstream.on('error', () => socket.destroy());
    socket.on('close', () => { directSockets.delete(socket); upstream.destroy(); });
    upstream.on('close', () => { directSockets.delete(upstream); socket.destroy(); });
    socket.pipe(upstream); upstream.pipe(socket);
  });
  await new Promise((resolve, reject) => { restoredDirect.once('error', reject); restoredDirect.listen(closedPort, '127.0.0.1', resolve); });
  await until(async () => {
    const result = await request(resumed, externalUrl, '/api/v1/datasets', { token });
    assert.equal(result.status, 200);
    return (await pipeCall(externalNode.pipe, 'status')).mode === 'direct';
  }, 65_000);
  checks.push('restoring the same logical TLS endpoint switches subsequent requests back to direct without logging in again');
  stallHandshake = true;
  // HEAD uses a new connection even if a warm GET is available.
  const stalled = await request(resumed, externalUrl, '/api/probe', { method: 'HEAD' });
  if (stalled.status === 502) {
    const { mode, lastError } = await pipeCall(externalNode.pipe, 'status');
    const { nodes } = await fetch(`${discoveryUrl}/v1/servers/${key}/nodes`).then(response => response.json());
    console.error({ mode, lastError, registered: nodes.length, surviving: nodes.some(node => node.endpointId === recoveredStatus.peerId) });
  }
  assert.notEqual(stalled.status, 502);
  assert.equal((await pipeCall(externalNode.pipe, 'status')).mode, 'peer');
  assert.equal((await request(resumed, externalUrl, '/api/v1/datasets', { token })).status, 200);
  checks.push('a stalled direct TLS handshake falls back before forwarding business data');
  await request(resumed, externalUrl, '/api/v1/auth/logout', { method: 'POST', token, body: {} });
  await writeFile(new URL('../results/client-network-integration.json', import.meta.url), JSON.stringify({ passed: true, time: new Date().toISOString(), checks }, null, 2));
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
}
try {
  await run();
} catch (error) {
  if (capacity || balance) throw error;
  await writeFile(new URL('../results/client-network-integration.json', import.meta.url), JSON.stringify({ passed: false, time: new Date().toISOString(), checks, error: String(error) }, null, 2));
  throw error;
} finally {
  await Promise.all(pipes.map(pipe => pipeCall(pipe, 'stop').catch(() => {})));
  for (const child of processes) child.kill();
  for (const socket of directSockets) socket.destroy();
  if (restoredDirect) await new Promise(resolve => restoredDirect.close(resolve));
  if (discovery.listening) { discovery.closeAllConnections(); await new Promise(resolve => discovery.close(resolve)); }
  if (ipv6Backend.listening) { ipv6Backend.closeAllConnections(); await new Promise(resolve => ipv6Backend.close(resolve)); }
  tlsBackend.closeAllConnections(); await new Promise(resolve => tlsBackend.close(resolve));
  if (liveRelay) await rm(directory, { recursive:true, force:true, maxRetries:10, retryDelay:200 });
}
