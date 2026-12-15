import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
const types = ['文本精确匹配', '文本模糊匹配', '数字', '数字范围', '日期', '日期范围', '日期时间', '日期时间范围', '下拉选项'];

test('报表全部搜索控件遵守尺寸规范，范围分隔和精确数值筛选正常', async ({ page }, testInfo) => {
  const control = await installNativeMock(page);
  Object.assign(control.configs.get('daily-report').body, {
    source: { datasetId: 'rights-db', table: '权益明细' }, canSearch: true, canDownload: false, canDelete: true,
    fields: types.map((searchType, index) => ({ fieldName: `field${index}`, labelName: searchType, dataType: 'VARCHAR', isShow: true, width: 160, searchType, defaultData: searchType === '下拉选项' ? Array.from({ length: 30 }, (_, i) => `选项 ${i}`) : undefined })),
  });
  await page.goto('/#resource:daily-menu');
  const toolbar = page.locator('.rd-report-querybar');
  const more = toolbar.getByRole('button', { name: '更多筛选条件' });
  const panel = toolbar.getByRole('group', { name: '更多筛选条件' });
  const query = toolbar.getByRole('button', { name: '查询', exact: true });
  const results = page.locator('.rd-report-runtime .rd-config-data-surface');
  await expect(query).not.toHaveClass(/loading/);
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  const before = await results.boundingBox();
  const toolbarBefore = await toolbar.boundingBox();
  const queryBefore = await query.boundingBox();
  await more.press('Enter');
  await expect(panel).toBeVisible();
  await expect(panel).toBeFocused();
  const actionHeader=results.getByRole('columnheader',{name:'操作'});
  await expect(actionHeader).toBeVisible();
  expect(await actionHeader.evaluate(th=>{
    const r=th.getBoundingClientRect()
    return !!document.elementFromPoint(r.left+r.width/2,r.top+5)?.closest('.rd-report-querybar')
  })).toBe(true);
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  expect(await results.boundingBox()).toEqual(before);
  expect(await query.boundingBox()).toEqual(queryBefore);
  const toolbarExpanded = await toolbar.boundingBox();
  const panelBox = await panel.boundingBox();
  expect(toolbarExpanded).toMatchObject({ x: toolbarBefore.x, y: toolbarBefore.y, width: toolbarBefore.width });
  expect(toolbarExpanded.height).toBeGreaterThan(toolbarBefore.height);
  expect(panelBox.width).toBe(toolbarExpanded.width - 26);
  expect(panelBox.y).toBeGreaterThan(queryBefore.y + queryBefore.height);

  const params = toolbar.locator('label.rd-config-param');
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
  await query.click();
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/daily-report/execute').at(-1)?.body.filters).toEqual([{ logic: 'and', rules: [{ field: 'field3', op: 'gte', value: '9007199254740993' }, { field: 'field3', op: 'lte', value: '9007199254740999' }] }]);
  await expect(panel).toBeHidden();
  expect(await toolbar.boundingBox()).toEqual(toolbarBefore);
  expect(await results.boundingBox()).toEqual(before);
  await page.screenshot({ path: testInfo.outputPath('search-desktop.png') });
  await more.click();
  await page.getByRole('combobox', { name: '下拉选项', exact: true }).click();
  const thumb = page.locator('.ant-select-dropdown [class*="-scrollbar-thumb"]');
  await expect(thumb).toHaveCSS('background-color', 'rgb(184, 193, 206)');
  await page.locator('.ant-select-dropdown .ant-select-item-option').getByText('选项 0', { exact: true }).click();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(more).toBeFocused();
  await page.getByRole('button', { name: '重置', exact: true }).click();
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/daily-report/execute').at(-1)?.body.filters).toEqual([]);
  await page.setViewportSize({ width: 620, height: 900 });
  await expect.poll(() => toolbar.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await more.click();
  await expect(panel).toBeFocused();
  await expect(page.getByRole('spinbutton', { name: '数字范围 起始值' })).toHaveValue('');
  expect((await panel.boundingBox()).x).toBeGreaterThanOrEqual(0);
  await expect(params).toHaveCount(types.length);
  for (const param of await params.all()) expect((await param.locator(':scope > :last-child').boundingBox()).height).toBe(34);
  await page.screenshot({ path: testInfo.outputPath('search-narrow.png') });
  await page.setViewportSize({ width: 3600, height: 900 });
  await expect(more).toHaveCount(0);
  await expect(panel).toBeHidden();
  await expect(toolbar.locator('label.rd-config-param')).toHaveCount(types.length);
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
