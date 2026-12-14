import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';

test('fresh backend renders every workspace without a React crash', async ({ page }, testInfo) => {
  test.skip(!process.env.RIGHTDATA_EMPTY_BACKEND || !process.env.RIGHTDATA_EMPTY_PASSWORD, 'Requires an explicitly selected empty backend and its admin password');
  test.setTimeout(180_000);
  const base = process.env.RIGHTDATA_EMPTY_BACKEND.replace(/\/$/, '');
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(base).hostname);
  let token;
  const calls = [];
  const errors = [];
  const visited = [];
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json();
    calls.push({ path, status: response.status, code: data.code });
    return { status: response.status, data };
  };
  try {
    const login = await request('/api/v1/auth/login', 'POST', { username: 'admin', password: process.env.RIGHTDATA_EMPTY_PASSWORD, remember: false });
    expect(login.status).toBe(200);
    token = login.data.data.accessToken;
    const user = login.data.data.user;
    const probe = (await request('/api/probe')).data.data;
    const datasets = await request('/api/v1/datasets');
    expect(datasets.status).toBe(200);
    expect(datasets.data.data.datasets ?? []).toEqual([]);

    page.on('pageerror', error => errors.push(error.stack || error.message));
    page.on('console', entry => { if (entry.type() === 'error') errors.push(entry.text()); });
    await page.exposeFunction('__emptyBackendNative', async (command, args = {}) => {
      if (command === 'transport_get_state') return { settings: { serverUrl: base, allowPublicRelay: false }, connection: { ...probe, mode: 'direct' }, session: { authenticated: true, user, remember: false } };
      if (command === 'auth_restore') return { authenticated: true, user };
      if (command === 'transport_probe') return { ...probe, mode: 'direct' };
      if (command === 'client_update_check') return { available: false, configured: false };
      if (command === 'dacp_close' || command === 'online_link_close') return;
      if (command === 'export_event_status') return { pending: 0, rejected: 0 };
      if (command === 'transport_get_logs') return { items: [] };
      if (command.startsWith('plugin:event|')) return 1;
      if (command !== 'api_request') throw new Error(`Unexpected native command: ${command}`);
      const input = args.request;
      if (input.method !== 'GET') throw new Error(`Read-only workspace check rejected ${input.method} ${input.path}`);
      const query = new URLSearchParams(input.query).toString();
      return request(query ? input.path + (input.path.includes('?') ? '&' : '?') + query : input.path);
    });
    await page.addInitScript(() => {
      window.isTauri = true;
      let callbackId = 0;
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => ++callbackId,
        unregisterCallback() {},
        invoke: (command, args) => window.__emptyBackendNative(command, args),
      };
    });

    const routes = ['overview', 'users', 'roles', 'connections', 'reports', 'dashboards', 'menus', 'bulletins', 'queries', 'screens', 'screen-resources', 'files', 'data', 'import', 'databases', 'access-log', 'relay-log', 'query-log', 'import-log', 'export-log'];
    for (const route of routes) {
      await page.goto(`/#${route}`);
      await expect(page.locator('.app-content')).toBeVisible();
      const workspace = page.locator('.keep-alive-page:not([hidden])');
      await expect(workspace).toBeVisible();
      await expect(workspace.locator('.page-loading, .ant-spin-spinning')).toHaveCount(0);
      // Wait for the page's API reads and React state updates, not just its shell.
      await page.waitForTimeout(400);
      const failed = await workspace.getByText(/^(页面加载失败|无权访问此页面)$/).count();
      visited.push({ route, failed: failed > 0 });
      if (route === 'overview' || failed) await page.screenshot({ path: testInfo.outputPath(`${route}.png`), fullPage: true });
      expect.soft(failed, `${route} must render its workspace`).toBe(0);
    }
    expect.soft(errors, 'No React exceptions or console errors').toEqual([]);
  } finally {
    await testInfo.attach('empty-backend-checks', { body: JSON.stringify({ visited, errors, calls }, null, 2), contentType: 'application/json' });
    if (token) await request('/api/v1/auth/logout', 'POST', {}).catch(() => {});
  }
});
