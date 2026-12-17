import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('迁移编辑器与真实服务联调：报表维护和全量导出、看板分析、通报来源及目录', async ({ page }) => {
  test.skip(process.env.RIGHTDATA_EDITOR_INTEGRATION !== '1', '需要本机隔离编辑器联调服务');
  test.setTimeout(180000);
  const runtime = JSON.parse(await readFile(new URL('../runtime/editor-migration-session.json', import.meta.url), 'utf8'));
  expect(new URL(runtime.baseUrl).hostname).toBe('127.0.0.1');
  let token = '';
  const prefix = `ui-${randomUUID().slice(0, 8)}`;
  const requests = [], savedFiles = [];
  let dataFile, connection;
  const ids = [];
  const raw = async (path, options = {}) => {
    const response = await fetch(runtime.baseUrl + path, { method: options.method || 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(options.method && options.method !== 'GET' ? { 'idempotency-key': options.idempotencyKey || randomUUID() } : {}) }, body: options.body === undefined ? undefined : JSON.stringify(options.body), signal: AbortSignal.timeout(30000) });
    return { status: response.status, data: await response.json() };
  };
  const api = async (path, options) => { const response = await raw(path, options); expect(response.status, `${path}: ${response.data.message}`).toBeLessThan(400); expect(response.data.code).toBe('ok'); return response.data.data; };
  const save = async (kind, suffix, body) => { const id = `${prefix}-${suffix}`; const result = await api(`/api/v1/configs/${id}`, { method: 'PUT', body: { kind, name: id, version: 0, body } }); ids.push(id); return result; };
  try {
    const login = await api('/api/v1/auth/login', { method: 'POST', body: { username: runtime.username, password: runtime.password } });
    token = login.accessToken;
    dataFile = await api('/api/v1/data-files', { method: 'POST', body: { name: `${prefix}.duckdb`, password: `Db-${randomUUID()}` } });
    connection = await api('/api/v1/connections', { method: 'POST', body: { fileId: dataFile.id, name: prefix } });
    await api(`/api/v1/datasets/${dataFile.id}/schema:mutate`, { method: 'POST', body: { action: 'create_table', table: 'sales', fields: [{ name: 'id', dataType: 'BIGINT', nullable: false }, { name: 'city', dataType: 'VARCHAR', nullable: false }, { name: 'amount', dataType: 'DECIMAL(18,2)', nullable: false }, { name: 'day', dataType: 'DATE', nullable: false }] } });
    await api(`/api/v1/datasets/${dataFile.id}/tables/sales/records:mutate`, { method: 'POST', body: { operations: Array.from({ length: 25 }, (_, index) => ({ action: 'insert', values: { id: String(9007199254740993n + BigInt(index)), city: index % 2 ? '遵义' : '贵阳', amount: '1.10', day: index % 2 ? '2026-10-02' : '2026-10-01' } })) } });
    const control = await installNativeMock(page);
    Object.assign(control.user, await api('/api/v1/auth/me'));
    await page.exposeFunction('__editorIntegrationRequest', async input => { requests.push(input); return raw(input.path + (input.query ? `?${new URLSearchParams(input.query)}` : ''), input); });
    await page.exposeFunction('__editorIntegrationDownload', async input => {
      const response = await fetch(runtime.baseUrl + input.path, { headers: { authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`Download ${response.status}`);
      const bytes = [...new Uint8Array(await response.arrayBuffer())]; savedFiles.push({ path: input.path, bytes }); return bytes;
    });
    await page.addInitScript(() => {
      const original = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, args) => command === 'api_request' ? window.__editorIntegrationRequest(args.request) : command === 'api_download_read' ? window.__editorIntegrationDownload(args.request) : command === 'api_download' ? window.__editorIntegrationDownload(args.request).then(() => ({ saved: true })) : original(command, args);
    });
    await page.goto('/#reports');
    await page.getByRole('button', { name: '新增报表', exact: true }).click();
    const editor = page.getByRole('region', { name: '报表编辑', exact: true });
    await editor.getByLabel('报表名称', { exact: true }).fill(`${prefix}-report`);
    await expect(editor.getByRole('switch', { name: '启用', exact: true })).toBeChecked();
    await editor.getByLabel('编号系列').click();
    await page.locator('.ant-select-item-option-content').filter({ hasText: 'R · 通用报表' }).click();
    await editor.getByLabel('数据库连接', { exact: true }).click();
    await page.locator('.ant-select-item-option-content').filter({ hasText: prefix }).click();
    await editor.getByLabel('数据表', { exact: true }).click();
    await page.locator('.ant-select-item-option-content').filter({ hasText: /^sales$/ }).click();
    await editor.getByRole('switch', { name: '允许编辑', exact: true }).click();
    await editor.getByRole('switch', { name: '启用汇总', exact: true }).click();
    await editor.locator('.rd-config-field').filter({ hasText: '每页条数' }).locator('.ant-select').click();
    await page.locator('.ant-select-item-option-content').filter({ hasText: /^20$/ }).click();
    await editor.getByRole('tab', { name: '查询与编辑', exact: true }).click();
    await editor.getByRole('checkbox', { name: 'amount 可编辑', exact: true }).check();
    await editor.getByRole('checkbox', { name: 'amount 可汇总', exact: true }).check();
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('button', { name: '留在当前页' }).click();
    const report = (await api('/api/v1/configs')).items.find(item => item.name === `${prefix}-report`);
    expect(report).toBeTruthy(); ids.push(report.id);
    const directory = await save('menu', 'directory', { enabled: true, permissions: [], parentId: '', resourceId: '', resourceKind: '', order: 1 });
    const menu = await save('menu', 'menu', { enabled: true, permissions: [], parentId: directory.id, resourceId: report.id, resourceKind: 'report', order: 1 });
    await page.goto(`/?editor=${menu.id}#resource:${menu.id}`);
    await expect(page.getByRole('cell', { name: '9007199254740993', exact: true })).toBeVisible();
    await expect(page.getByText('合计：22.00', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '编辑', exact: true }).first().click();
    await page.getByRole('dialog').getByLabel('amount', { exact: true }).fill('5.20');
    await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('合计：26.10', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '导出', exact: true }).click();
    await expect.poll(() => control.saves.length).toBe(1);
    expect(savedFiles).toHaveLength(1);
    const exported = Buffer.from(savedFiles[0].bytes).toString('utf8');
    expect(exported).toContain('9007199254741017');
    expect(exported).toContain('"totalRows":25');
    const exportRequest = requests.find(item => item.path.endsWith('/export-jobs'));
    expect(exportRequest.path).toBe(`/api/v1/resources/${report.id}/export-jobs`);
    expect(exportRequest.body).not.toHaveProperty('limit');

    const analysis = { version: 2, encoding: { axis: { field: 'day', transform: 'date', grain: 'day' }, metric: { field: 'amount', aggregation: 'sum', label: '金额' }, series: { field: '', transform: 'value', values: [], limit: 8 } }, time: { field: 'day', format: 'date', range: 'all', unit: 'month', count: 1, anchor: 'latest', anchorDate: '', start: '', end: '', endMode: 'anchor', compare: false, compareUnit: 'month', offset: 1 }, calculation: { type: 'none', reset: 'none' }, sort: { by: 'axis', direction: 'asc', take: 'first', limit: 100, series: 0 }, reference: { type: 'none', series: 0, window: 7, excludePartial: true, value: 0, label: '' }, marks: { labels: 'auto', smooth: true, area: 'auto', unit: '', divisor: 1, colors: [] }, ranking: { base: 'max', target: 100 } };
    const source = { datasetId: dataFile.id, connectionId: dataFile.id, database: '', schema: 'main', table: 'sales', fields: report.body.fields };
    const board = await save('dashboard', 'board', { enabled: true, permissions: [], definitionIds: [], editorVersion: 2, deviceType: 'desktop', widgets: [{ id: 'trend', type: 'line', title: '金额趋势', source, analysis, layouts: { lg: { x: 0, y: 0, w: 8, h: 5 }, md: { x: 0, y: 0, w: 8, h: 5 }, sm: { x: 0, y: 0, w: 4, h: 5 } } }], filters: [] });
    const boardMenu = await save('menu', 'board-menu', { enabled: true, permissions: [], parentId: directory.id, resourceId: board.id, resourceKind: 'dashboard', order: 2 });
    const boardData = await api(`/api/v1/resources/${board.id}/execute`, { method: 'POST', body: { widgetId: 'trend', params: {} } });
    expect(boardData.categories).toHaveLength(2);
    expect(boardData.series).toHaveLength(1);
    await page.goto(`/?editor=${boardMenu.id}#resource:${boardMenu.id}`);
    await expect(page.locator('.dashboard-chart canvas')).toBeVisible();
    await expect(page.locator('.ant-alert-error')).toHaveCount(0);

    const bulletin = await save('h5', 'bulletin', { enabled: true, permissions: [], definitionIds: [], parameters: [{ key: 'month', label: '月份', type: 'month', defaultMode: 'currentMonth' }], dataSources: [{ key: 'totals', name: '城市汇总', datasetId: dataFile.id, mode: 'visual', visualQuery: { table: 'sales', fields: [{ field: 'city', alias: 'city' }, { field: 'amount', alias: 'total', aggregate: 'sum' }], filters: [], groupBy: ['city'], orderBy: [] }, autoRun: true, maxRows: 100, timeoutSeconds: 15 }], html: '<p id="month">{{ params.month }}</p><p id="result"></p><script>RDP.ready(function(){RDP.query("totals").then(function(data){document.getElementById("result").textContent=data.rows.map(function(r){return r.city+":"+r.total}).join(" / ")})})</script>' });
    const bulletinMenu = await save('menu', 'bulletin-menu', { enabled: true, permissions: [], parentId: directory.id, resourceId: bulletin.id, resourceKind: 'h5', order: 3 });
    await page.goto(`/?editor=${bulletinMenu.id}#resource:${bulletinMenu.id}`);
    const frame = page.frameLocator('iframe[title="通报内容"]');
    await expect(frame.locator('#result')).toHaveText(/贵阳:18\.40?(?: \/ |$)/);
    await expect(frame.locator('#result')).toHaveText(/遵义:13\.20?(?: \/ |$)/);
    await expect(frame.locator('#month')).toHaveText(/^\d{4}-\d{2}$/);
    const unbound = await raw(`/api/v1/resources/${bulletin.id}/execute`, { method: 'POST', body: { sourceKey: 'missing', params: {} } });
    expect(unbound.status).toBe(403);
  } finally {
    if (token) {
      const configs = await api('/api/v1/configs').catch(() => ({ items: [] }));
      const targets = configs.items.filter(item => ids.includes(item.id) || item.name === `${prefix}-report`);
      targets.sort((a, b) => (a.kind === 'menu' && a.body.resourceId ? 0 : a.kind === 'menu' ? 1 : 2) - (b.kind === 'menu' && b.body.resourceId ? 0 : b.kind === 'menu' ? 1 : 2));
      for (const item of targets) await raw(`/api/v1/configs/${item.id}?version=${item.version}`, { method: 'DELETE' });
      if (connection) await raw(`/api/v1/connections/${connection.id}`, { method: 'DELETE' });
      if (dataFile) await raw(`/api/v1/data-files/${dataFile.id}`, { method: 'DELETE' });
      await raw('/api/v1/auth/logout', { method: 'POST', body: {} });
    }
  }
});

