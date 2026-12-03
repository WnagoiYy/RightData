import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

let control;

test.beforeEach(async ({ page }) => {
  control = await installNativeMock(page);
  control.rows = control.rows.map((row) => ({ ...row, 占比: '0.1234' }));
  const dashboard = control.configs.get('daily-board');
  control.configs.set('daily-board', {
    ...dashboard,
    body: {
      ...dashboard.body,
      definitionIds: ['daily-query'],
      widgets: [
        { id: 'metric', title: '占比指标', type: 'metric', definitionId: 'daily-query', valueField: '占比', valueFormat: 'percent', decimalPlaces: 1 },
        { id: 'line', title: '金额趋势', type: 'line', definitionId: 'daily-query', categoryField: '地市', valueField: '金额', valueFormat: 'number', decimalPlaces: 0 },
        { id: 'pie', title: '产品占比', type: 'pie', definitionId: 'daily-query', categoryField: '产品', valueField: '金额', valueFormat: 'compact', decimalPlaces: 1 },
      ],
    },
  });
});

async function openDashboard(page) {
  await page.goto('/#dashboards');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益运营看板' }).click();
  await page.getByRole('button', { name: '预览数据', exact: true }).click();
  await expect(page.locator('.rd-config-widget[data-widget-id="metric"]')).toContainText('12.3%');
}

test('缓存的看板暂停自动取数，返回页面后恢复', async ({ page }) => {
  control.configs.get('daily-board').body.refreshSeconds = 10;
  const queries = () => control.requests.filter(request => request.path === '/api/v1/resources/daily-board/execute').length;
  await page.clock.install();
  await page.goto('/#resource:board-menu');
  const widget = page.locator('.rd-config-widget[data-widget-id="metric"]');
  await expect(widget).toContainText('12.3%');
  await page.evaluate(() => { window.location.hash = 'overview'; });
  await expect(widget).toBeHidden();
  const count = queries();
  const menus = () => control.requests.filter(request => request.path === '/api/v1/menus').length;
  const users = () => control.requests.filter(request => request.path === '/api/v1/auth/me').length;
  const before = [users(), menus()];
  await page.clock.fastForward(60000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect([users(), menus()]).toEqual(before);
  await page.getByRole('button', { name: '刷新权限和菜单', exact: true }).click();
  await expect.poll(() => [users(), menus()]).toEqual(before.map(value => value + 1));
  expect(queries()).toBe(count);
  await page.evaluate(() => { window.location.hash = 'resource:board-menu'; });
  await expect(widget).toBeVisible();
  await page.clock.fastForward(11000);
  await expect.poll(queries).toBeGreaterThan(count);
});

test('看板渲染折线、饼图和可配置数值格式', async ({ page }) => {
  await openDashboard(page);
  await expect(page.locator('.rd-config-line-chart polyline')).toBeVisible();
  await expect(page.locator('.rd-config-line-chart circle')).toHaveCount(4);
  await expect(page.locator('.rd-config-pie-segment')).toHaveCount(3);
  await expect(page.locator('.rd-config-chart-legend')).toContainText('权益产品 A');
  expect(control.requests.filter(request => request.path === '/api/v1/resources/preview' && request.body?.definitionId === 'daily-query')).toHaveLength(1);

  const decimals = page.getByLabel('小数位数 占比指标');
  await decimals.fill('2');
  await page.getByRole('button', { name: '预览数据', exact: true }).click();
  await expect(page.locator('.rd-config-widget[data-widget-id="metric"]')).toContainText('12.34%');
});

test('看板组件可调整宽度和位置并保存响应式布局', async ({ page }) => {
  await openDashboard(page);
  await page.getByRole('tab', { name: '画布', exact: true }).click();
  await page.getByLabel('组件宽度', { exact: true }).fill('4');
  await page.getByLabel('组件宽度', { exact: true }).press('Tab');
  const widget = page.getByRole('button', { name: '布局组件 占比指标', exact: true });
  await widget.focus();
  await page.keyboard.press('ArrowDown');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.configs.get('daily-board').version).toBe(2);
  const saved = control.configs.get('daily-board');
  expect(saved.body.widgets.find(widget => widget.id === 'metric').layouts.lg.w).toBe(4);
  expect(saved.body.widgets.find(widget => widget.id === 'metric').layouts.lg.y).toBeGreaterThanOrEqual(1);
});
test('仪表盘和进度组件汇总已返回数据、映射参数并支持键盘布局', async ({ page }) => {
  control.queryTotal = 12;
  const dashboard = control.configs.get('daily-board');
  control.configs.set('daily-board', {
    ...dashboard,
    body: {
      ...dashboard.body,
      parameters: [{ key: 'city', label: '地市', type: 'text', defaultValue: '贵阳' }],
      widgets: [
        { id: 'gauge', title: '总金额', type: 'gauge', definitionId: 'daily-query', valueField: '金额', aggregation: 'sum', valueFormat: 'integer', maxValue: 6000, color: '#8b5cf6', parameterBindings: [{ dashboardKey: 'city', queryKey: 'area' }] },
        { id: 'progress', title: '返回进度', type: 'progress', definitionId: 'daily-query', aggregation: 'count', valueFormat: 'integer', maxValue: 12 },
      ],
    },
  });

  await page.goto('/#dashboards');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益运营看板' }).click();
  await page.getByRole('button', { name: '预览数据', exact: true }).click();
  await expect(page.getByRole('meter', { name: '总金额' })).toBeVisible();
  await expect(page.getByRole('progressbar', { name: '返回进度' })).toBeVisible();
  await expect(page.locator('.rd-config-widget[data-widget-id="gauge"]')).toContainText('5,351');
  await expect(page.locator('.rd-config-widget[data-widget-id="progress"]')).toContainText('4');
  await expect(page.locator('.rd-config-widget-warning').first()).toContainText('仅基于已返回的 4 条记录，查询总数 12 条');
  await expect.poll(() => control.requests.some((request) => request.path === '/api/v1/resources/preview' && request.body?.params?.area === '贵阳')).toBe(true);

  const layoutWidget = page.getByRole('button', { name: '布局组件 总金额' });
  await layoutWidget.focus();
  await page.keyboard.press('ArrowDown');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.requests.filter((request) => request.command === 'api_request' && request.method === 'PUT').length).toBe(1);
  const saved = control.requests.find((request) => request.command === 'api_request' && request.method === 'PUT');
  expect(saved.body.body.widgets.find((widget) => widget.id === 'gauge').layouts.lg.y).toBeGreaterThanOrEqual(1);
});

