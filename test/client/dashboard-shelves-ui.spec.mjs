import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { createDashboardWidget } from '../../client/src/features/config/dashboard-utils.ts';
import { installNativeMock } from './mock-native.mjs';

async function setup(page) {
  const control = await installNativeMock(page);
  const widget = createDashboardWidget('bar', 0);
  widget.id = 'analysis'; widget.title = '地市金额';
  widget.source = { datasetId: 'rights-db', connectionId: 'rights-db', schema: 'main', database: '', table: '权益明细', fields: [
    { fieldName: '地市', labelName: '地市', dataType: 'VARCHAR' }, { fieldName: '产品', labelName: '产品', dataType: 'VARCHAR' }, { fieldName: '金额', labelName: '金额', dataType: 'DECIMAL' }, { fieldName: '日期', labelName: '日期', dataType: 'DATE' },
  ] };
  control.configs.get('daily-board').body = { enabled: true, editorVersion: 2, widgets: [widget], filters: [], definitionIds: [] };
  await page.addInitScript(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      const response = await invoke(command, args);
      if (command === 'api_request' && args?.request?.path === '/api/v1/resources/preview') {
        const widget = args.request.body.body.widgets[0];
        if (window.__holdPreview) await new Promise(resolve => { window.__releasePreview = resolve; });
        const avg = widget.analysis.encoding.metric.aggregation === 'avg';
        const values = [1280, 960, 2310, 800].map(value => avg ? value / 2 : value);
        response.data.data.data = { fields: [], rows: [{ dimension: '贵阳', value: values[0] }], total: 4, categories: ['贵阳', '遵义', '毕节', '六盘水'], series: widget.analysis.encoding.series.field ? [{ key: 'a', name: '权益产品 A', values }, { key: 'b', name: '权益产品 B', values: values.map(value => value * .6) }] : [{ key: 'value', name: avg ? '平均金额' : '金额', values }] };
      }
      return response;
    };
  });
  await page.goto('/#dashboards');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益运营看板' }).click();
  await page.getByRole('button', { name: '编辑图表 · 行列字段' }).click();
  return control;
}

test('行列点选、拖放、聚合、换轴与保存重开', async ({ page }, testInfo) => {
  const control = await setup(page);
  const worksheet = page.locator('.dashboard-worksheet');
  await page.getByRole('button', { name: '添加字段 地市', exact: true }).click();
  await page.getByRole('button', { name: '添加字段 金额', exact: true }).click();
  await expect(worksheet.locator('[data-shelf="columns"]')).toContainText('地市');
  await expect(worksheet.locator('[data-shelf="rows"]')).toContainText('求和(金额)');
  await expect(worksheet.locator('canvas')).toBeVisible();
  await page.getByRole('button', { name: '行字段设置 求和(金额)', exact: true }).click();
  await page.getByLabel('指标聚合', { exact: true }).click();
  await page.locator('.ant-select-dropdown:visible').getByText('平均', { exact: true }).click();
  await page.getByLabel('图表标题').click();
  await expect(worksheet.locator('[data-shelf="rows"]')).toContainText('平均(金额)');
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/preview').at(-1)?.body.body.widgets[0].analysis.encoding.metric.aggregation).toBe('avg');
  await expect(worksheet.locator('canvas')).toBeVisible();
  const queries = control.requests.filter(item => item.path === '/api/v1/resources/preview').length;
  await page.getByRole('button', { name: '交换行列', exact: true }).click();
  await expect(worksheet.locator('[data-shelf="columns"]')).toContainText('平均(金额)');
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/preview').length).toBeGreaterThan(queries);
  await worksheet.locator('.worksheet-field').filter({ has: page.getByRole('button', { name: '添加字段 产品', exact: true }) }).dragTo(worksheet.locator('[data-shelf="color"]'));
  await expect(worksheet.locator('[data-shelf="color"]')).toContainText('产品');
  await expect(worksheet.locator('canvas')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('worksheet-desktop.png') });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByText('时间窗口', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '返回看板', exact: true }).click();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.configs.get('daily-board').version).toBe(2);
  const saved = control.configs.get('daily-board').body.widgets[0];
  expect(saved.transposeAxes).toBe(true);
  expect(saved.analysis.encoding.metric.aggregation).toBe('avg');
  expect(saved.analysis.encoding.series.field).toBe('产品');
  await page.reload();
  await page.locator('.rd-config-name-button').filter({ hasText: '权益运营看板' }).click();
  await page.getByRole('button', { name: '编辑图表 · 行列字段' }).click();
  await expect(worksheet.locator('[data-shelf="columns"]')).toContainText('平均(金额)');
  for (const width of [980, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.getByRole('button', { name: '返回看板', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (width === 390) {
      const fields = await worksheet.locator('.worksheet-fields').boundingBox();
      const list = await worksheet.locator('.worksheet-field-list').boundingBox();
      const center = await worksheet.locator('.worksheet-center').boundingBox();
      expect(list.y + list.height).toBeLessThanOrEqual(fields.y + fields.height);
      expect(fields.y + fields.height).toBeLessThanOrEqual(center.y + 1);
    }
    await page.screenshot({ path: testInfo.outputPath(`worksheet-${width}.png`) });
  }
});

test('字段清空后忽略旧预览的迟到结果', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: '添加字段 金额', exact: true }).click();
  await page.evaluate(() => { window.__holdPreview = true; });
  await page.getByRole('button', { name: '添加字段 地市', exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof window.__releasePreview)).toBe('function');
  await page.getByRole('button', { name: '移除列字段 地市', exact: true }).click();
  await page.evaluate(() => { window.__holdPreview = false; window.__releasePreview(); });
  await expect(page.locator('.worksheet-preview')).toContainText('选择分类字段和汇总指标');
  await expect(page.locator('.worksheet-preview canvas')).toHaveCount(0);
});

test('连续修改组件筛选不增加条件组层级', async ({ page }) => {
  const control = await setup(page);
  await page.getByRole('button', { name: '添加字段 地市', exact: true }).click();
  await page.getByRole('button', { name: '添加字段 金额', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '筛选', exact: true }).click();
  await page.getByRole('button', { name: '添加条件', exact: true }).click();
  for (const value of ['贵', '贵阳', '遵义', '贵阳']) await page.getByRole('textbox', { name: '过滤值', exact: true }).fill(value);
  await expect(page.locator('.worksheet-settings .rd-filter-group')).toHaveCount(1);
  await page.getByRole('button', { name: '返回看板', exact: true }).click();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.configs.get('daily-board').version).toBe(2);
  expect(control.configs.get('daily-board').body.widgets[0].filterQuery).toEqual({ logic: 'and', rules: [{ field: '地市', op: 'eq', value: '贵阳' }] });
});

test('日期快捷视图把已有日期移到分类轴末尾并保留其他维度', async ({ page }) => {
  const control = await setup(page);
  for (const field of ['日期', '产品', '金额']) await page.getByRole('button', { name: `添加字段 ${field}`, exact: true }).click();
  await page.getByRole('button', { name: '日期视图', exact: true }).click();
  await page.getByText('最新三个月 · 每日趋势', { exact: true }).click();
  await expect(page.locator('[data-shelf="columns"] [data-shelf-field]')).toHaveText(['产品', '日期 · 日']);
  await page.getByRole('button', { name: '返回看板', exact: true }).click();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.configs.get('daily-board').version).toBe(2);
  const analysis = control.configs.get('daily-board').body.widgets[0].analysis;
  expect(analysis.encoding.axis.field).toBe('日期');
  expect(analysis.shelves.columns.map(field => field.field)).toEqual(['产品', '日期']);
  expect(analysis.time).toMatchObject({ count: 3, unit: 'month', anchor: 'latest', endMode: 'anchor' });
});
