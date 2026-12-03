import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
const types = ['文本精确匹配', '文本模糊匹配', '数字', '数字范围', '日期', '日期范围', '日期时间', '日期时间范围', '下拉选项'];

test('报表全部搜索控件遵守尺寸规范，范围分隔和精确数值筛选正常', async ({ page }, testInfo) => {
  const control = await installNativeMock(page);
  Object.assign(control.configs.get('daily-report').body, {
    source: { datasetId: 'rights-db', table: '权益明细' }, canSearch: true, canDownload: false,
    fields: types.map((searchType, index) => ({ fieldName: `field${index}`, labelName: searchType, dataType: 'VARCHAR', isShow: true, width: 160, searchType, defaultData: searchType === '下拉选项' ? Array.from({ length: 30 }, (_, i) => `选项 ${i}`) : undefined })),
  });
  await page.goto('/#resource:daily-menu');
  const params = page.locator('.rd-report-runtime .rd-config-param');
  await expect(params).toHaveCount(types.length);
  const expectedWidths = [180, 180, 180, 300, 180, 280, 200, 380, 180];
  for (let index = 0; index < types.length; index++) {
    const box = await params.nth(index).locator(':scope > :last-child').boundingBox();
    expect(box.height).toBe(34);
    expect(box.width).toBe(expectedWidths[index]);
  }
  const range = page.getByRole('group', { name: '数字范围', exact: true });
  await expect(range.locator('.rd-range-separator')).toHaveText('-');
  for (const input of await range.locator('.ant-input-number').all()) expect((await input.boundingBox()).height).toBe(34);
  for (const separator of await page.locator('.rd-config-param .ant-picker-range-separator').all()) await expect(separator).toHaveText('-');
  await page.getByRole('spinbutton', { name: '数字范围 起始值' }).fill('9007199254740993');
  await page.getByRole('spinbutton', { name: '数字范围 结束值' }).fill('9007199254740999');
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/daily-report/execute').at(-1)?.body.filters).toEqual([{ logic: 'and', rules: [{ field: 'field3', op: 'gte', value: '9007199254740993' }, { field: 'field3', op: 'lte', value: '9007199254740999' }] }]);
  await page.screenshot({ path: testInfo.outputPath('search-desktop.png') });
  await page.getByRole('combobox', { name: '下拉选项', exact: true }).click();
  const thumb = page.locator('.ant-select-dropdown [class*="-scrollbar-thumb"]');
  await expect(thumb).toHaveCSS('background-color', 'rgb(184, 193, 206)');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '重置', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: '数字范围 起始值' })).toHaveValue('');
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/daily-report/execute').at(-1)?.body.filters).toEqual([]);
  await page.setViewportSize({ width: 620, height: 900 });
  await expect.poll(() => page.locator('.rd-config-querybar').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  for (const param of await params.all()) expect((await param.locator(':scope > :last-child').boundingBox()).height).toBe(34);
  await page.screenshot({ path: testInfo.outputPath('search-narrow.png') });
});

test('非虚拟下拉和表格采用侧栏同款滚动条', async ({ page }, testInfo) => {
  const control = await installNativeMock(page);
  Object.assign(control.configs.get('daily-report').body, {
    source: { datasetId: 'rights-db', table: '权益明细' }, canSearch: true,
    fields: [{ fieldName: '编号', labelName: '编号', dataType: 'BIGINT', isShow: true, searchType: '无' }],
  });
  await page.goto('/#reports');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益日常明细' }).click();
  await page.getByRole('tab', { name: '查询与编辑', exact: true }).click();
  await page.getByLabel('编号 查询类型', { exact: true }).click();
  const list = page.locator('.ant-select-dropdown-list-holder');
  await expect(list).toBeVisible();
  const scrollStyle = el => ({ width: getComputedStyle(el, '::-webkit-scrollbar').width, color: getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundColor, radius: getComputedStyle(el, '::-webkit-scrollbar-thumb').borderRadius, buttons: getComputedStyle(el, '::-webkit-scrollbar-button').display });
  const expected = { width: '7px', color: 'rgb(184, 193, 206)', radius: '6px', buttons: 'none' };
  expect(await list.evaluate(scrollStyle)).toEqual(expected);
  expect(await page.locator('.rd-report-fields .ant-table-content').last().evaluate(scrollStyle)).toEqual(expected);
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath('dropdown-scrollbar.png') });
});
