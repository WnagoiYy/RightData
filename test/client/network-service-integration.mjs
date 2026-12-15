import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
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
const backend = JSON.parse((await readFile(process.env.COLLAB_SESSION || new URL('../runtime/client-integration-session.json', import.meta.url), 'utf8')).replace(/^\uFEFF/, ''));
const binary = process.env.RIGHTDATA_NETWORK_BINARY || `${root}/test/build/network-service-check/x86_64-pc-windows-msvc/debug/rightdata-network-service.exe`;
const certPath = `${directory}/localhost.pem`;
const keyPath = `${directory}/localhost.key`;
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', keyPath, '-out', certPath, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-addext', 'basicConstraints=critical,CA:FALSE'], { stdio: 'ignore', windowsHide: true });
const certificate = await readFile(certPath);
let loginSocket, reusedForDataset = false;
const tlsBackend = createHttpsServer({ key: await readFile(keyPath), cert: certificate }, (req, res) => {
  if (req.url === '/api/v1/auth/login') loginSocket = req.socket;
  if (req.url === '/api/v1/datasets') reusedForDataset = !!loginSocket && req.socket === loginSocket;
  const forward = httpRequest(new URL(req.url, backend.address), { method: req.method, headers: { ...req.headers, host: new URL(backend.address).host } }, upstream => {
    res.writeHead(upstream.statusCode, upstream.headers); upstream.pipe(res);
  });
  forward.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(forward);
});
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
const tlsPort = await listen(tlsBackend);
const discovery = createDiscoveryServer({ rateLimitMax: 1000 });
const discoveryPort = await listen(discovery);
const discoveryUrl = `http://127.0.0.1:${discoveryPort}`;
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
    env: { ...process.env, RIGHTDATA_NETWORK_PIPE: pipe, RIGHTDATA_TEST_LOOPBACK_PORT: name === "external" ? String(closedPort) : "", RIGHTDATA_TEST_CA_PEM: certPath },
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

try {
  const internalUrl = `https://localhost:${tlsPort}`;
  const localNode = await startNode('internal', internalUrl);
  const internal = await until(async () => { const status = await pipeCall(localNode.pipe, 'status'); if (!status.ready && status.lastError) throw new Error(status.lastError); return status.ready ? status : false; });
  const key = createHash('sha256').update(internalUrl).digest('hex');
  assert.equal((await request(internal, internalUrl, '/api/probe')).status, 200);
  assert.deepEqual((await pipeCall(localNode.pipe, 'logs')).items, []);
  await until(async () => { const nodes = await fetch(`${discoveryUrl}/v1/servers/${key}/nodes`).then(response => response.json()); return nodes.nodes?.some(node => node.endpointId === internal.deviceId); });
  checks.push('internal node automatically registers without business login');
  const externalUrl = internalUrl;
  const externalNode = await startNode('external', externalUrl);
  const status = externalNode.status;
  const probe = await request(status, externalUrl, '/api/probe');
  assert.equal(probe.status, 200); assert.equal(probe.body.data.ready, true);
  assert.equal((await pipeCall(externalNode.pipe, 'status')).mode, 'peer');
  checks.push('unreachable direct endpoint falls back to iroh peer with end-to-end verified TLS');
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
} catch (error) {
  await writeFile(new URL('../results/client-network-integration.json', import.meta.url), JSON.stringify({ passed: false, time: new Date().toISOString(), checks, error: String(error) }, null, 2));
  throw error;
} finally {
  await Promise.all(pipes.map(pipe => pipeCall(pipe, 'stop').catch(() => {})));
  for (const child of processes) child.kill();
  for (const socket of directSockets) socket.destroy();
  if (restoredDirect) await new Promise(resolve => restoredDirect.close(resolve));
  discovery.closeAllConnections(); await new Promise(resolve => discovery.close(resolve));
  tlsBackend.closeAllConnections(); await new Promise(resolve => tlsBackend.close(resolve));
}
