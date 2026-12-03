import { chromium, expect, test as base } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

// An existing isolated browser avoids machine-specific Edge process teardown stalls.
const test = process.env.RIGHTDATA_TEST_CDP ? base.extend({
  browser: async ({}, use) => {
    const browser = await chromium.connectOverCDP(process.env.RIGHTDATA_TEST_CDP);
    try { await use(browser); } finally { await browser.close(); }
  },
}) : base;

const source = { datasetId: 'rights-db', connectionId: 'rights-db', table: '权益明细', fields: [] };
const dashboard = {
  id: 'standalone-board', kind: 'dashboard', name: '独立预览看板', version: 1,
  body: { enabled: true, editorVersion: 2, filters: [], definitionIds: [], widgets: ['orders', 'amount'].map((id, index) => ({
    id, type: 'kpi', title: id, source, aggregation: 'count', valueFormat: 'integer',
    filterQuery: { logic: 'and', rules: [] },
    layouts: { lg: { x: index * 6, y: 0, w: 6, h: 4 }, md: { x: 0, y: index * 4, w: 8, h: 4 }, sm: { x: 0, y: index * 4, w: 4, h: 4 } },
  })) },
};

async function openPreview(page, resource, mode = 'dashboard') {
  const control = await installNativeMock(page);
  await page.addInitScript(({ resource, mode }) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'preview_get_state') return { resource, params: {} };
      const result = await invoke(command, args);
      const input = args?.request;
      if (command !== 'api_request' || input?.path !== '/api/v1/resources/preview') return result;
      if (mode === 'missing') delete result.data.data.data;
      if (mode === 'dashboard' && input.body.widgetId) {
        result.data.data.data = { fields: [{ name: 'value', type: 'number' }], rows: [{ value: input.body.widgetId === 'orders' ? 125 : 968 }], total: 1 };
      }
      if (mode === 'report') {
        result.data.data.data = { fields: [{ name: '编号', type: 'number' }], rows: [{ 编号: (input.body.offset ?? 0) + 1 }], total: 45 };
      }
      return result;
    };
  }, { resource, mode });
  await page.goto(`/index.html?preview=${resource.id}`);
  return control;
}

test('独立看板预览按组件查询，刷新仍保留各组件标识', async ({ page }) => {
  const control = await openPreview(page, dashboard);
  await expect(page.locator('[data-widget-id="orders"] .dashboard-kpi strong')).toHaveText('125');
  await expect(page.locator('[data-widget-id="amount"] .dashboard-kpi strong')).toHaveText('968');
  const requests = () => control.requests.filter(item => item.path === '/api/v1/resources/preview');
  expect([...new Set(requests().map(item => item.body.widgetId))].sort()).toEqual(['amount', 'orders']);
  const refresh = page.getByRole('button', { name: /刷新数据/ });
  await expect(refresh).not.toHaveClass(/ant-btn-loading/);
  const beforeRefresh = requests().length;
  await refresh.click();
  await expect.poll(() => requests().length).toBe(beforeRefresh + 2);
  expect(requests().slice(beforeRefresh).map(item => item.body.widgetId).sort()).toEqual(['amount', 'orders']);
  await expect(page.locator('.ant-alert')).toHaveCount(0);
});

test('独立预览无查询结果时显示可理解的失败，不读取未定义 rows', async ({ page }) => {
  await openPreview(page, dashboard, 'missing');
  await expect(page.getByText('查询未返回数据', { exact: true })).toHaveCount(2);
  await expect(page.getByText(/Cannot read properties/)).toHaveCount(0);
  await expect(page.locator('.dashboard-kpi strong')).toHaveCount(0);
});

test('独立通报预览传递具名数据源及参数', async ({ page }) => {
  const resource = { id: 'standalone-bulletin', kind: 'h5', name: '具名来源', version: 1, body: {
    enabled: true, definitionIds: [], parameters: [],
    dataSources: [{ key: 'orders', datasetId: 'rights-db', mode: 'sql', sql: 'select * from orders' }],
    html: '<main id="result"></main><script>window.rightData.querySource("orders", { city: "贵阳" }).then(result => document.querySelector("#result").textContent = "已读取 " + result.rows.length + " 行").catch(error => document.querySelector("#result").textContent = error.message)</script>',
  } };
  const control = await openPreview(page, resource, 'bulletin');
  await expect(page.frameLocator('iframe').locator('#result')).toHaveText('已读取 4 行');
  expect(control.requests.find(item => item.path === '/api/v1/resources/preview').body).toMatchObject({ sourceKey: 'orders', params: { city: '贵阳' } });
});

test('独立报表预览传递分页、筛选及排序条件', async ({ page }) => {
  const resource = { id: 'standalone-report', kind: 'report', name: '独立报表', version: 1, body: {
    enabled: true, source, pageSize: 20, canDownload: false,
    fields: [{ fieldName: '编号', labelName: '编号', dataType: 'INTEGER', isShow: true, searchType: '文本', searchFunc: '精确', showType: '文本', width: 140, align: 'left' }],
  } };
  const control = await openPreview(page, resource, 'report');
  const lastBody = () => control.requests.filter(item => item.path === '/api/v1/resources/preview').at(-1)?.body;
  await expect(page.locator('.ant-table-tbody')).toContainText('1');
  expect(lastBody()).toMatchObject({ limit: 20, offset: 0, filters: [] });
  await page.locator('.ant-pagination-next button').click();
  await expect.poll(() => lastBody()?.offset).toBe(20);
  await expect(page.locator('.ant-table-tbody')).toContainText('21');
  await page.getByRole('textbox', { name: '编号', exact: true }).fill('25');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect.poll(() => lastBody()?.filters).toEqual([{ field: '编号', op: 'eq', value: '25' }]);
  expect(lastBody()).toMatchObject({ limit: 20, offset: 0 });
  await page.getByRole('columnheader', { name: '编号' }).click();
  await expect.poll(() => lastBody()?.orderBy).toEqual([{ field: '编号', direction: 'asc' }]);
  await expect(page.locator('.ant-alert')).toHaveCount(0);
});
