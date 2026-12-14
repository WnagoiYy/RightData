import { expect, test } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';

function dashboard(control) {
  const resource = control.configs.get('daily-board');
  resource.body = {
    enabled: true, editorVersion: 2, filters: [], definitionIds: [],
    widgets: ['a', 'b', 'c'].map((id, index) => ({
      id, title: id, type: 'kpi', measure: '金额', aggregation: 'sum', valueFormat: 'raw',
      source: { datasetId: 'rights-db', connectionId: 'rights-db', table: '权益明细', fields: [] },
      layouts: {
        lg: { x: index * 4, y: 0, w: 4, h: 3 },
        md: { x: 0, y: index * 3, w: 4, h: 3 },
        sm: { x: 0, y: index * 3, w: 4, h: 3 },
      },
    })),
  };
  return resource;
}

test('看板首批数据无需等待最慢组件，刷新时整批切换', async ({ page }) => {
  const control = await installNativeMock(page);
  dashboard(control);
  let release;
  let gate = new Promise(resolve => { release = resolve; });
  let round = 1;
  const calls = [];
  control.requestHandlers = new Map([['/api/v1/resources/daily-board/execute', async request => {
    const { widgetId } = request.body;
    calls.push(widgetId);
    const value = widgetId + '-' + round;
    if (widgetId === 'c') await gate;
    return { fields: [{ name: 'value' }], rows: [{ value }], total: 1 };
  }]]);
  const board = page.locator('.rd-dashboard-runtime');
  const values = board.locator('.dashboard-kpi strong');
  const download = page.getByRole('button', { name: '导出', exact: true });
  try {
    await page.goto('/#resource:board-menu');
    await expect(values).toHaveText(['a-1', 'b-1']);
    await expect(board.locator('[data-widget-id="c"] .ant-skeleton')).toBeVisible();
    await expect(download).toBeDisabled();
    release();
    await expect(values).toHaveText(['a-1', 'b-1', 'c-1']);
    await expect(download).toBeEnabled();
    round++;
    gate = new Promise(resolve => { release = resolve; });
    await page.getByRole('button', { name: '刷新数据', exact: true }).click();
    await expect.poll(() => calls.length).toBe(6);
    await expect(download).toBeDisabled();
    await page.waitForTimeout(200);
    await expect(values).toHaveText(['a-1', 'b-1', 'c-1']);
    release();
    await expect(values).toHaveText(['a-2', 'b-2', 'c-2']);
    expect(calls).toHaveLength(6);
  } finally { release(); }
});

test('切换同库组件复用连接与表名，关闭再打开重新读取', async ({ page }) => {
  const control = await installNativeMock(page);
  dashboard(control);
  const count = path => control.requests.filter(request => request.path === path).length;
  await page.goto('/#dashboards');
  await page.locator('.rd-config-name-button').first().click();
  const datasets = '/api/v1/datasets';
  const tables = datasets + '/rights-db/tables';
  await expect.poll(() => count(tables)).toBe(1);
  for (const id of ['b', 'c', 'a']) {
    await page.locator('[data-widget-id="' + id + '"]').click();
    await expect(page.locator('.rd-dashboard-selection strong')).toHaveText(id);
  }
  expect(count('/api/v1/configs?kind=dashboard')).toBe(1);
  expect(count('/api/v1/configs')).toBe(0);
  expect(count(datasets)).toBe(1);
  expect(count(tables)).toBe(1);
  await page.getByRole('button', { name: '返回列表', exact: true }).click();
  await page.locator('.rd-config-name-button').first().click();
  await expect.poll(() => count(tables)).toBe(2);
  expect(count(datasets)).toBe(2);
});

test('仅指标看板不加载图表库，图表模块迟到时不会导出占位图', async ({ page }) => {
  const control = await installNativeMock(page);
  const resource = dashboard(control);
  const chartModules = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(/\/DashboardChart(?:-|\.tsx)/, async route => {
    chartModules.push(route.request().url());
    await gate;
    await route.continue();
  });
  control.requestHandlers = new Map([['/api/v1/resources/daily-board/execute', () => ({
    fields: [{ name: 'dimension' }, { name: 'value' }], rows: [{ dimension: '贵阳', value: 31 }], total: 1,
  })]]);
  const download = page.getByRole('button', { name: '导出', exact: true });
  try {
    await page.goto('/#resource:board-menu');
    await expect(page.locator('.dashboard-kpi strong')).toHaveText(['31', '31', '31']);
    expect(chartModules).toHaveLength(0);
    resource.body.widgets[0].type = 'pie';
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => chartModules.length).toBe(1);
    await expect(download).toBeDisabled();
    await expect(page.locator('.dashboard-kpi strong')).toHaveText(['31', '31']);
    release();
    await expect(page.locator('.dashboard-chart canvas')).toBeVisible();
    await expect(download).toBeEnabled();
    expect(chartModules).toHaveLength(1);
    expect(control.saves).toHaveLength(0);
  } finally { release(); }
});

test('组件工具栏在连续改名后复制最新内容，删除副本保留原件', async ({ page }) => {
  const control = await installNativeMock(page);
  dashboard(control);
  await page.goto('/#dashboards');
  await page.locator('.rd-config-name-button').first().click();
  const title = page.locator('.dashboard-property-form input[maxlength="80"]').first();
  await title.fill('已调整的指标');
  const original = page.locator('.dashboard-widget[data-widget-id="a"]');
  await original.locator('.dashboard-widget-actions button').first().click();
  await expect(title).toHaveValue('已调整的指标 副本');
  await expect(page.locator('.dashboard-widget')).toHaveCount(4);
  await page.locator('.dashboard-widget.is-selected .dashboard-widget-actions button').last().click();
  await expect(page.locator('.dashboard-widget')).toHaveCount(3);
  await original.click();
  await expect(title).toHaveValue('已调整的指标');
  expect(control.requests.filter(request => request.path === '/api/v1/datasets')).toHaveLength(1);
  expect(control.requests.filter(request => request.path === '/api/v1/datasets/rights-db/tables')).toHaveLength(1);
});

test('取消看板图片保存只提示一次，不自动重复保存', async ({ page }) => {
  const control = await installNativeMock(page);
  dashboard(control);
  control.exportSaveError = { code: 'canceled', message: '已取消保存' };
  await page.goto('/#resource:board-menu');
  const download = page.getByRole('button', { name: '导出', exact: true });
  await expect(download).toBeEnabled();
  await download.click();
  await page.getByRole('menuitem', { name: 'PNG', exact: true }).click();
  await expect(page.getByText('已取消保存', { exact: true })).toBeVisible();
  await expect(page.locator('.ant-message-error, .ant-notification-notice-error')).toHaveCount(0);
  await expect(download).toBeEnabled();
  expect(control.requests.filter(request => request.command === 'desktop_save_file')).toHaveLength(1);
  expect(control.saves).toHaveLength(0);
});

test('表名读取失败只重试该请求，迟到的其他库响应不覆盖选中组件', async ({ page }) => {
  const control = await installNativeMock(page);
  const board = dashboard(control);
  board.body.widgets[1].source.datasetId = 'other-db';
  const current = '/api/v1/datasets/rights-db/tables';
  const other = '/api/v1/datasets/other-db/tables';
  const count = path => control.requests.filter(request => request.path === path).length;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let tries = 0;
  control.requestHandlers = new Map([
    [current, () => {
      if (++tries === 1) throw new Error('表名暂时不可用');
      return { tables: ['当前库明细'] };
    }],
    [other, async () => { await gate; return { tables: ['其他库明细'] }; }],
  ]);
  try {
    await page.goto('/#dashboards');
    await page.locator('.rd-config-name-button').first().click();
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await expect.poll(() => count(current)).toBe(2);
    expect(count('/api/v1/datasets')).toBe(1);
    await page.locator('[data-widget-id="b"]').click();
    await expect.poll(() => count(other)).toBe(1);
    await page.locator('[data-widget-id="a"]').click();
    await expect.poll(() => count(current)).toBe(3);
    release();
    await page.getByRole('combobox', { name: '数据表', exact: true }).click();
    await expect(page.locator('.ant-select-dropdown:visible .ant-select-item-option-content')).toHaveText(['当前库明细']);
    expect(count('/api/v1/datasets')).toBe(1);
  } finally { release(); }
});

test('编辑器预览按组件发送配置，首批可见、刷新整批替换，保存保留全部映射', async ({ page }) => {
  const control = await installNativeMock(page);
  const resource = dashboard(control);
  const mappings = ['a', 'c'].map(widgetId => ({ widgetId, field: '地市', binding: 'filter' }));
  resource.body.filters = [{ id: 'city', key: 'city', label: '地市', type: 'text', defaultValue: '贵阳', mappings }];
  const sent = [];
  let release;
  let gate = new Promise(resolve => { release = resolve; });
  let round = 1;
  control.requestHandlers = new Map([['/api/v1/resources/preview', async ({ body }) => {
    sent.push(body);
    const value = body.widgetId + '-' + round;
    if (body.widgetId === 'c') await gate;
    return { body: body.body, data: { fields: [{ name: 'value' }], rows: [{ value }], total: 1 } };
  }]]);
  const values = page.locator('.rd-dashboard-studio .dashboard-kpi strong');
  const button = page.getByRole('button', { name: '预览数据', exact: true });
  try {
    await page.goto('/#dashboards');
    await page.locator('.rd-config-name-button').first().click();
    await button.click();
    await expect.poll(() => sent.length).toBe(3);
    for (const { body, params, widgetId } of sent) {
      expect(body.widgets).toEqual(resource.body.widgets.filter(widget => widget.id === widgetId));
      expect(body.filters[0].mappings).toEqual(mappings.filter(mapping => mapping.widgetId === widgetId));
      expect(params).toEqual({ city: '贵阳' });
    }
    await expect(values).toHaveText(['a-1', 'b-1']);
    await expect(page.locator('[data-widget-id="c"] .ant-skeleton')).toBeVisible();
    release();
    await expect(values).toHaveText(['a-1', 'b-1', 'c-1']);
    round++;
    gate = new Promise(resolve => { release = resolve; });
    await button.click();
    await expect.poll(() => sent.length).toBe(6);
    await page.locator('.dashboard-property-form input[maxlength="80"]').first().fill('已编辑');
    await expect(values).toHaveText(['a-1', 'b-1', 'c-1']);
    release();
    await expect(values).toHaveText(['a-2', 'b-2', 'c-2']);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    const saved = () => control.requests.find(item => item.method === 'PUT' && item.path === '/api/v1/configs/daily-board')?.body.body;
    await expect.poll(() => saved()?.widgets.map(widget => widget.id)).toEqual(['a', 'b', 'c']);
    expect(saved().widgets[0].title).toBe('已编辑');
    expect(saved().filters[0].mappings).toEqual(mappings);
    expect(sent).toHaveLength(6);
  } finally { release(); }
});
