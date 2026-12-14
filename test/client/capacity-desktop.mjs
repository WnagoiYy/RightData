// Run only against the disposable TestCapacity guest. The regular desktop
// transport is mocked, but the saved resource and its queries use real HTTP.
import assert from 'node:assert/strict';
import { chromium } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

import { stats, withPhoneFixture } from './capacity-phone.mjs';

const clientUrl = process.argv[6];
assert.match(clientUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
await withPhoneFixture('desktop', async ({ base, binary, probes, login, report }) => {
  const session = await login('admin');
  const token = session.accessToken;
  const ids = new Set();
  let runs = 0;
  const browser = await chromium.launch({ channel: 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const control = await installNativeMock(page);
    Object.assign(control.user, session.user);
    const values = Array.from({ length: 12 }, (_, i) => 499500000 + i * 10000);
    const resource = '/api/v1/resources/bench-board';
    let batch, bytes = 0, views = 0, identityReads = 0, menuReads = 0, embedded = false;
    const latencies = [];
    const widgetIds = new Set();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    control.backendRequest = async input => {
      try {
        const method = input.method || 'GET';
        assert.ok(method === 'GET' && [resource, '/api/v1/auth/me', '/api/v1/menus'].includes(input.path) ||
          method === 'POST' && [resource + '/metrics', resource + '/execute'].includes(input.path));
        const start = performance.now();
        const url = new URL(input.path, base);
        url.search = new URLSearchParams(input.query).toString();
        const reply = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(15000),
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: method === 'GET' ? undefined : JSON.stringify(input.body) });
        const content = await reply.text();
        const body = JSON.parse(content);
        assert.equal(body.code, 'ok', input.path + ' ' + body.code);
        assert.equal(body.requestId, reply.headers.get('x-request-id'));
        if (input.path === '/api/v1/auth/me') {
          identityReads++;
          assert.equal(body.data.id, session.user.id);
          embedded = body.data.navigation !== undefined;
          if (embedded) assert.ok(body.data.navigation.items.some(item => item.id === 'bench-menu-a'));
        } else if (input.path === '/api/v1/menus') {
          menuReads++;
          assert.ok(body.data.items.some(item => item.id === 'bench-menu-a'));
        } else if (method === 'GET') {
          views++;
          batch = body.data.metricBatchSize >= values.length;
        } else {
          latencies.push(performance.now() - start);
          bytes += Buffer.byteLength(content);
          assert.ok(body.requestId && !ids.has(body.requestId));
          ids.add(body.requestId);
          const items = batch ? body.data.items : { [input.body.widgetId]: body.data };
          for (const [id, result] of Object.entries(items)) {
            assert.match(id, /^sum-\d+$/);
            assert.ok(!widgetIds.has(id));
            widgetIds.add(id);
            assert.equal(result.rows[0].value, values[Number(id.slice(4))]);
          }
        }
        return { status: reply.status, headers: {}, data: body };
      } catch (error) { errors.push(error.message); throw error; }
    };
    const first = performance.now();
    await page.goto(clientUrl + '/#resource:bench-menu-a');
    const selector = '.rd-dashboard-runtime .dashboard-kpi strong';
    try {
      await page.waitForFunction(s => document.querySelectorAll(s).length === 12, selector, { timeout: 25000 });
    } catch (error) {
      console.error({ errors, views, identityReads, menuReads, responses: ids.size, rendered: await page.locator(selector).count() });
      throw error;
    }
    const firstMs = +(performance.now() - first).toFixed(2);
    const verify = async () => {
      assert.deepEqual(errors, []);
      assert.equal(views, 1);
      assert.equal(identityReads, 1);
      assert.equal(menuReads, embedded ? 0 : 1);
      assert.equal(widgetIds.size, values.length);
      assert.equal(ids.size, (runs + 1) * (batch ? 1 : 12));
      const rendered = await page.locator(selector).allTextContents();
      assert.deepEqual(rendered.map(text => Number(text.replaceAll(',', ''))).sort((a, b) => a - b), values);
      widgetIds.clear();
      runs++;
    };
    await verify();
    const samples = [];
    const refresh = page.getByRole('button', { name: '刷新数据', exact: true });
    for (let i = 0; i < 12; i++) {
      // Start at the DOM click, then wait for the actual pending -> settled
      // transition and two frames. Stale numbers alone cannot satisfy the wait.
      const elapsed = await refresh.evaluate(button => new Promise((resolve, reject) => {
        const start = performance.now();
        let loading = false;
        const frame = () => {
          if (performance.now() - start > 20000) return reject(new Error('Refresh timeout'));
          if (button.classList.contains('ant-btn-loading')) loading = true;
          else if (loading) return requestAnimationFrame(() => resolve(performance.now() - start));
          requestAnimationFrame(frame);
        };
        button.click();
        requestAnimationFrame(frame);
      }));
      await verify();
      samples.push(elapsed);
    }
    console.log(JSON.stringify({ binary, batch, embedded, identityReads, menuReads, firstMs, probeMs: stats(probes), refreshMs: stats(samples),
      httpMs: stats(latencies), responseJsonBytes: bytes, runs, requests: ids.size, values: runs * values.length,
      samplesMs: samples.map(value => +value.toFixed(2)) }));
    await report({ runs, ids: [...ids] });
  } finally {
    await browser.close();
  }
});
