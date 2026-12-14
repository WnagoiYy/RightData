// A single-use SSH channel to an isolated loopback guest. Never accept a
// production URL, session, credential, or an unverified tunnel destination.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const q = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(2);
  return { n: samples.length, p50: q(0.5), p95: q(0.95) };
}

export async function withPhoneFixture(mode, run) {
  const [config, host, directory, binary] = process.argv.slice(2);
  assert.match(directory, /^\/data\/data\/com\.termux\/files\/home\/rightdata-mobile\/test\/runtime\/capacity-[a-zA-Z0-9]+$/);
  assert.match(binary, /^capacity-[a-z0-9-]+-arm64$/);
  assert.match(host, /^[a-z0-9][a-z0-9.-]*$/i);
  assert.ok(mode === 'network' || mode === 'desktop');
  const ssh = (...args) => spawn('ssh', ['-F', config, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10', '-T', ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const flags = mode === 'network' ? 'RIGHTDATA_CAPACITY_NETWORK=1' : 'RIGHTDATA_CAPACITY_BUSINESS=1 RIGHTDATA_CAPACITY_DESKTOP=1';
  const server = ssh(host, 'cd ' + directory + ' && ' + flags + ' python capacity.py ' + binary);
  const exited = once(server, 'close');
  const lines = createInterface({ input: server.stdout });
  const waitFor = pattern => new Promise((resolve, reject) => {
    const timer = setTimeout(() => end(new Error('Guest timed out')), 90000);
    function end(error, match) {
      clearTimeout(timer);
      lines.off('line', onLine);
      lines.off('close', onClose);
      if (error) reject(error);
      else resolve(match);
    }
    function onLine(line) {
      const match = line.match(pattern);
      if (match) end(null, match);
    }
    function onClose() { end(new Error('Guest exited before confirming the sample')); }
    lines.on('line', onLine);
    lines.on('close', onClose);
  });
  lines.on('line', line => {
    if (/desktop verified|verified c=|memory network-|FAIL|exitCode|^PASS/.test(line)) console.log(line);
  });
  let tunnel;
  try {
    const [, port, instanceId] = await waitFor(/^(?:DESKTOP|NETWORK)_READY http:\/\/127\.0\.0\.1:(\d+) (\S+)$/);
    const listener = createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const local = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    tunnel = ssh('-N', '-o', 'ExitOnForwardFailure=yes', '-L', '127.0.0.1:' + local + ':127.0.0.1:' + port, host);
    const base = 'http://127.0.0.1:' + local;
    const probe = async () => {
      const reply = await fetch(base + '/api/probe', { redirect: 'error', signal: AbortSignal.timeout(5000) });
      const { data } = await reply.json();
      assert.equal(data.instanceId, instanceId);
      assert.equal(data.ready, true);
    };
    for (let i = 0; ; i++) {
      try { await probe(); break; } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED' || tunnel.exitCode !== null || i >= 80) throw error;
        await delay(150);
      }
    }
    const probes = [];
    for (let i = 0; i < 12; i++) {
      const start = performance.now();
      await probe();
      probes.push(performance.now() - start);
    }
    const login = async username => {
      const response = await fetch(base + '/api/v1/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ username, password: 'test-password-at-least-12' }),
      });
      const session = (await response.json()).data;
      assert.ok(response.ok && session?.accessToken, 'Isolated guest login failed');
      return session;
    };
    const report = async sample => {
      const verified = mode === 'network' ? waitFor(new RegExp('^NETWORK_VERIFIED ' + sample.clients + '$')) : undefined;
      server.stdin.write(JSON.stringify(sample) + '\n');
      await verified;
    };
    await run({ base, binary, probes, login, report });
  } finally {
    if (server.stdin.writable) server.stdin.end();
    tunnel?.kill();
    const [code] = await exited;
    if (code) process.exitCode = 1;
  }
}
