import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { fileURLToPath } from 'node:url';
import { installNativeMock } from './mock-native.mjs';

function longReport(control, source) {
  const report = control.configs.get('daily-report');
  control.rows = Array.from({ length: source ? 50 : 120 }, (_, index) => ({ 编号: String(index + 1), 地市: `地市 ${index + 1}`, 产品: '权益产品', 金额: '1280.50' }));
  control.queryTotal = 120;
  report.body.pageSize = 50;
  if (source) Object.assign(report.body, {
    source: { datasetId: 'rights-db', table: '权益明细' }, canDownload: true, canSearch: false, canAdd: true,
    fields: ['编号', '地市', '产品', '金额'].map(fieldName => ({ fieldName, labelName: fieldName, dataType: 'VARCHAR', isShow: true, width: 300, align: 'left', searchType: '无', canAdd: true })),
  });
}

for (const source of [true, false]) for (const size of [{ width: 1440, height: 900 }, { width: 980, height: 650 }]) {
  test(`${source ? '数据源' : '查询'}报表 ${size.width} 仅表格内容滚动且工具栏分页固定`, async ({ page }) => {
    await page.setViewportSize(size);
    const control = await installNativeMock(page);
    longReport(control, source);
    await page.goto('/#resource:daily-menu');
    const runtime = page.locator('.rd-report-runtime');
    const body = runtime.locator('.ant-table-body');
    await expect(body.getByRole('cell', { name: '地市 1', exact: true })).toBeVisible();
    await expect(runtime.getByRole('button', { name: '导出', exact: true })).toHaveCount(1);
    await expect(page.getByRole('button', { name: /进入全屏|导出 PNG|导出 JPEG|导出已加载/ })).toHaveCount(0);
    await expect.poll(() => body.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight > 100)).toBe(true);
    const header = runtime.locator('.ant-table-header');
    const pager = runtime.locator('.ant-pagination');
    await expect(pager).toHaveCSS('padding-inline-end', '10px');
    const lastPageControl = pager.locator(':scope > li:visible').last();
    const pagerRight = await pager.evaluate(el => el.getBoundingClientRect().right);
    expect(pagerRight - await lastPageControl.evaluate(el => el.getBoundingClientRect().right)).toBeCloseTo(10);
    const toolbar = runtime.locator('.rd-config-querybar');
    await expect.poll(async () => { const rect = await pager.boundingBox(); return rect.y + rect.height; }).toBeLessThanOrEqual(size.height);
    const before = await Promise.all([header.boundingBox(), pager.boundingBox(), toolbar.boundingBox()]);
    expect(before[1].y + before[1].height).toBeLessThanOrEqual(size.height);
    const refresh = await toolbar.getByRole('button', { name: '刷新数据' }).boundingBox();
    const exportButton = await toolbar.getByRole('button', { name: '导出', exact: true }).boundingBox();
    expect(refresh.y).toBe(exportButton.y);
    expect(before[2].x + before[2].width - exportButton.x - exportButton.width).toBeLessThan(20);
    await body.evaluate(el => { el.scrollTop = el.scrollHeight; el.scrollLeft = el.scrollWidth; });
    const after = await Promise.all([header.boundingBox(), pager.boundingBox(), toolbar.boundingBox()]);
    after.forEach((rect, index) => expect(rect.y).toBe(before[index].y));
    const overflow = await page.locator('.app-content, .rd-report-view, .rd-report-runtime').evaluateAll(items => items.map(el => ({ overflow: el.scrollHeight - el.clientHeight, top: el.scrollTop })));
    overflow.forEach(value => { expect(value.overflow).toBeLessThanOrEqual(1); expect(value.top).toBe(0); });
    await page.screenshot({ path: fileURLToPath(new URL(`../results/report-layout-${source ? 'source' : 'query'}-${size.width}.png`, import.meta.url)) });
    await pager.locator('.ant-pagination-item-2').click();
    if (source) await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/daily-report/execute').at(-1)?.body.offset).toBe(50);
    else await expect(body.getByRole('cell', { name: '地市 51', exact: true })).toBeVisible();
  });
}

test('数据源导出沿用当前筛选排序，无导出权限不显示入口', async ({ page }) => {
  const control = await installNativeMock(page);
  longReport(control, true);
  const report = control.configs.get('daily-report');
  report.body.canSearch = true;
  report.body.fields[1].searchType = '文本精确匹配';
  await page.goto('/#resource:daily-menu');
  await page.getByRole('textbox', { name: '地市', exact: true }).fill('贵阳');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await page.getByRole('columnheader', { name: '金额' }).click();
  await page.getByRole('button', { name: '导出', exact: true }).click();
  await expect.poll(() => control.requests.find(item => item.path === '/api/v1/resources/daily-report/export-jobs')?.body).toEqual({
    version: 1, clearSort: false, clientMaxBytes: 64 * 1024 * 1024,
    filters: [{ field: '地市', op: 'eq', value: '贵阳' }], orderBy: [{ field: '金额', direction: 'asc' }],
  });
  await expect.poll(() => control.saves.length).toBe(1);
  await expect(page.getByRole('button', { name: '下载 Excel' })).toHaveCount(0);
  control.user.permissions = ['data.read'];
  await page.reload();
  await expect(page.getByRole('cell', { name: '地市 1', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '导出', exact: true })).toHaveCount(0);
});

test('编辑器中的长报表预览也只滚动表格内容', async ({ page }) => {
  const control = await installNativeMock(page);
  longReport(control, true);
  await page.goto('/#reports');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益日常明细' }).click();
  await page.getByRole('button', { name: '预览', exact: true }).click();
  const preview = page.locator('.rd-editor-preview');
  const body = preview.locator('.ant-table-body');
  await expect.poll(() => body.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight > 100)).toBe(true);
  expect(await preview.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  await expect.poll(async () => { const pager = await preview.locator('.ant-pagination').boundingBox(); return pager.y + pager.height; }).toBeLessThanOrEqual(900);
});
