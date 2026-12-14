// Drive the phone from a different machine so the generator's CPU, heap,
// TLS and JSON work are not attributed to the service.
import assert from 'node:assert/strict';
import { stats, withPhoneFixture } from './capacity-phone.mjs';

await withPhoneFixture('network', async ({ base, binary, probes, login, report }) => {
  const accounts = [];
  for (let i = 0; i < 8; i++) {
    const session = await login('user' + i);
    assert.equal(session.user.id, 'u' + i);
    accounts.push(session);
  }
  console.log(JSON.stringify({ binary, probeMs: stats(probes) }));
  const paths = ['/users', '/logs?category=access&limit=50', '/query-logs?limit=50', '/auth/me'];
  for (const [clients, count] of [[4, 512], [8, 768], [16, 768], [32, 1024]]) {
    const samples = [];
    const ids = [], actors = [];
    let bytes = 0;
    const started = performance.now();
    await Promise.all(Array.from({ length: clients }, async (_, index) => {
      for (let i = index; i < count; i += clients) {
        const account = accounts[(i + Math.floor(i / 4)) % accounts.length];
        const path = paths[i % paths.length];
        const begin = performance.now();
        const response = await fetch(base + '/api/v1' + path, {
          headers: { Authorization: 'Bearer ' + account.accessToken }, redirect: 'error', signal: AbortSignal.timeout(30000),
        });
        const content = await response.text();
        const { code, data, requestId } = JSON.parse(content);
        assert.equal(response.status, 200);
        assert.equal(code, 'ok');
        assert.ok(requestId && requestId === response.headers.get('X-Request-ID'));
        samples.push(performance.now() - begin);
        bytes += Buffer.byteLength(content);
        if (path === '/auth/me') {
          assert.equal(data.id, account.user.id);
        } else {
          if (path === '/users') assert.ok(data.items.length >= 59);
          else assert.equal(data.items.length, 50);
          ids.push(requestId);
          actors.push(account.user.id);
        }
      }
    }));
    const elapsed = performance.now() - started;
    assert.equal(new Set(ids).size, 3 * count / 4);
    assert.equal(new Set(actors).size, 8);
    console.log(JSON.stringify({ clients, rps: +(1000 * count / elapsed).toFixed(2), latencyMs: stats(samples), bytes }));
    await report({ clients, ids, actors });
  }
});
