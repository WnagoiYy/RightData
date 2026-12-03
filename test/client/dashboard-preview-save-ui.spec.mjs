import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function openEditor(page, { pending = false } = {}) {
  const control = await installNativeMock(page);
  const board = control.configs.get('daily-board');
  board.body = {
    enabled: true, editorVersion: 2, filters: [], definitionIds: [],
    widgets: ['kpi', 'gauge', 'table'].map((type, index) => ({
      id: type, type, title: type, color: '#2563eb', valueFormat: 'integer',
      source: { datasetId: 'rights-db', connectionId: 'rights-db', table: '权益明细', fields: [] },
      aggregation: 'count', filterQuery: { logic: 'and', rules: [] },
      layouts: { lg: { x: index * 4, y: 0, w: 4, h: 4 }, md: { x: 0, y: index * 4, w: 8, h: 4 }, sm: { x: 0, y: index * 4, w: 4, h: 4 } },
    })),
  };
  await page.addInitScript(({ pending }) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const gate = pending ? new Promise(resolve => { window.__releaseDashboardPreview = resolve; }) : Promise.resolve();
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      const result = await invoke(command, args);
      const request = args?.request;
      if (command === 'api_request' && request?.path === '/api/v1/resources/preview') {
        await gate;
        window.__dashboardPreviewReturns = (window.__dashboardPreviewReturns || 0) + 1;
        if (request.body.widgetId === 'table') throw new Error('查询失败测试信息');
        result.data.data.data = { fields: [{ name: 'value', type: 'number' }], rows: [{ value: 42 }], total: 1 };
      }
      if (command === 'api_request' && request?.method === 'PUT') {
        // Go responses may serialize nested object keys in a different order.
        result.data.data.body = JSON.parse(JSON.stringify(result.data.data.body, (_, value) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
      }
      return result;
    };
  }, { pending });
  await page.goto('/#dashboards');
  await page.locator('.rd-config-name-button').filter({ hasText: board.name }).click();
  const editor = page.getByRole('region', { name: '看板编辑', exact: true });
  await editor.getByRole('button', { name: '预览数据', exact: true }).click();
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/preview').length).toBe(3);
  return { control, editor };
}

async function expectResults(editor) {
  await expect(editor.locator('.dashboard-kpi strong')).toHaveText('42');
  await expect(editor.locator('.dashboard-chart canvas')).toBeVisible();
  await expect(editor.getByText('查询失败测试信息', { exact: true })).toBeVisible();
  await expect(editor.getByText('配置数据源后点击预览数据', { exact: true })).toHaveCount(0);
}

test('预览后保存保留图表、指标和查询信息，不重复查询', async ({ page }) => {
  const { control, editor } = await openEditor(page);
  await expectResults(editor);
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor.getByRole('button', { name: '保存记录', exact: true })).toBeVisible();
  await expect.poll(() => control.configs.get('daily-board').version).toBe(2);
  await expectResults(editor);
  expect(control.requests.filter(item => item.path === '/api/v1/resources/preview')).toHaveLength(3);
});

test('预览查询尚未完成时保存，返回结果仍能显示', async ({ page }) => {
  const { control, editor } = await openEditor(page, { pending: true });
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor.getByRole('button', { name: '保存记录', exact: true })).toBeVisible();
  await expect.poll(() => control.configs.get('daily-board').version).toBe(2);
  await page.evaluate(() => window.__releaseDashboardPreview());
  await expectResults(editor);
});

test('实际修改配置后，不接收旧预览的迟到结果', async ({ page }) => {
  const { editor } = await openEditor(page, { pending: true });
  await editor.getByText('聚合方式', { exact: true }).locator('..').click();
  await page.locator('.ant-select-dropdown:visible').getByText('求和', { exact: true }).click();
  await page.evaluate(() => window.__releaseDashboardPreview());
  await expect.poll(() => page.evaluate(() => window.__dashboardPreviewReturns)).toBe(3);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(editor.getByRole('button', { name: '预览数据', exact: true })).not.toHaveClass(/ant-btn-loading/);
  await expect(editor.locator('.dashboard-kpi strong')).toHaveCount(0);
  await expect(editor.locator('.dashboard-chart canvas')).toHaveCount(0);
});

test('修改图表标题、颜色和大小后保留预览，保存也不重新查询', async ({ page }) => {
  const { control, editor } = await openEditor(page);
  await expectResults(editor);
  const chart = editor.locator('.dashboard-widget').nth(1);
  await chart.locator('.dashboard-widget-handle').click();
  await editor.getByLabel('组件标题', { exact: true }).fill('已调整样式');
  await expectResults(editor);
  await editor.locator('.dashboard-properties .ant-color-picker-trigger').click();
  const color = page.locator('.ant-color-picker-hex-input input');
  await color.fill('e11d48');
  await color.press('Tab');
  await editor.getByLabel('组件标题', { exact: true }).click();
  await expectResults(editor);
  await editor.getByRole('tab', { name: '画布', exact: true }).click();
  const before = await chart.boundingBox();
  await editor.getByLabel('组件宽度', { exact: true }).fill('3');
  await editor.getByLabel('组件高度', { exact: true }).fill('5');
  await editor.getByLabel('组件高度', { exact: true }).press('Tab');
  await expect.poll(async () => (await chart.boundingBox()).width).toBeLessThan(before.width);
  await expect.poll(async () => (await chart.boundingBox()).height).toBeGreaterThan(before.height);
  await expectResults(editor);
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.configs.get('daily-board').version).toBe(2);
  const saved = control.configs.get('daily-board').body.widgets[1];
  expect(saved.title).toBe('已调整样式');
  expect(saved.color).toBe('#e11d48');
  expect(saved.layouts.lg).toMatchObject({ w: 3, h: 5 });
  await expectResults(editor);
  expect(control.requests.filter(item => item.path === '/api/v1/resources/preview')).toHaveLength(3);
});

test('预览加载期间修改样式，返回数据继续使用新样式', async ({ page }) => {
  const { editor } = await openEditor(page, { pending: true });
  await editor.getByLabel('组件名称（仅编辑器）', { exact: true }).fill('等待中的指标');
  await editor.getByLabel('指标文字', { exact: true }).fill('等待中的指标');
  await editor.getByRole('tab', { name: '画布', exact: true }).click();
  await editor.getByLabel('组件高度', { exact: true }).fill('5');
  await editor.getByLabel('组件高度', { exact: true }).press('Tab');
  await expect(editor.getByRole('button', { name: '预览数据', exact: true })).toHaveClass(/ant-btn-loading/);
  await page.evaluate(() => window.__releaseDashboardPreview());
  await expectResults(editor);
  await expect(editor.locator('.dashboard-kpi')).toContainText('等待中的指标');
});
