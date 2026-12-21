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
  expect(await page.locator('.rd-report-fields .ant-table-body').last().evaluate(scrollStyle)).toEqual(expected);
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath('dropdown-scrollbar.png') });
});

test('报表字段列表固定页签和表头，结算月份选项可批量录入并用于筛选', async ({page}) => {
  await page.setViewportSize({width:1100,height:720});
  const control = await installNativeMock(page);
  const report = control.configs.get('daily-report');
  report.body = {
    enabled:true, source:{datasetId:'rights-db',table:'权益明细'}, canSearch:true,
    fields:Array.from({length:30}, (_, i) => {
      const name = i === 0 ? '结算月份' : '字段' + i;
      return {fieldName:name,labelName:name,isShow:true,dataType:'VARCHAR',width:140,align:'left',showType:'文本',searchType:'无'};
    }),
  };
  await page.goto('/#reports');
  await page.locator('.rd-config-name-button').filter({hasText:report.name}).click();
  const editor = page.getByRole('region',{name:'报表编辑'});
  for (const label of ['字段显示','查询与编辑']) {
    const tab = editor.getByRole('tab',{name:label,exact:true});
    await tab.click();
    const body = editor.locator('.rd-report-fields .ant-table-body');
    const head = editor.locator('.rd-report-fields .ant-table-header');
    await expect(body).toBeVisible();
    await expect.poll(() => body.evaluate(el => el.clientHeight)).toBeGreaterThan(260);
    const top = (await head.boundingBox()).y;
    const tabTop = (await tab.boundingBox()).y;
    await body.evaluate(el => { el.scrollTop = el.scrollHeight; el.scrollLeft = el.scrollWidth; });
    await expect.poll(() => head.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    expect(await body.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await expect(body.locator('tr[data-row-key="字段29"]')).toBeInViewport();
    expect((await head.boundingBox()).y).toBe(top);
    expect((await tab.boundingBox()).y).toBe(tabTop);
    expect(await editor.locator('.rd-editor-content').evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    await body.evaluate(el => { el.scrollTop = 0; el.scrollLeft = 0; });
  }
  await editor.getByLabel('结算月份 查询类型').click();
  await page.locator('.ant-select-item-option-content:visible').filter({hasText:/^下拉选项$/}).click();
  const input = editor.getByLabel('结算月份 选项');
  await input.fill('202601，202602,202601,');
  await input.fill('202603');
  await input.press('Enter');
  await input.press('Escape');
  await editor.getByRole('button',{name:'保存',exact:true}).click();
  await expect.poll(() => control.configs.get('daily-report').body.fields[0].defaultData).toEqual(['202601','202602','202603']);
  await page.getByRole('button',{name:'留在当前页'}).click();
  await page.goto('/#resource:daily-menu');
  await page.getByRole('combobox',{name:'结算月份',exact:true}).click();
  await page.locator('.ant-select-item-option-content:visible').filter({hasText:'202603'}).click();
  await page.getByRole('button',{name:'查询',exact:true}).click();
  await expect.poll(() => control.requests.filter(r => r.path?.endsWith('/execute')).at(-1)?.body.filters)
    .toEqual([{field:'结算月份',op:'eq',value:'202603'}]);
});

test('切换关键词时只取消旧下拉查询，迟到结果不覆盖新选项', async ({ page }) => {
  const control = await installNativeMock(page);
  const path = '/api/v1/resources/daily-report/execute';
  let resume;
  const delayed = new Promise(resolve => { resume = resolve; });
  control.requestHandlers = new Map([[path, async ({ body }) => {
    if (body.optionSearch === '旧') await delayed;
    return { fields: [{ name: '地区' }], rows: body.optionField ? [{ 地区: body.optionSearch + '选项' }] : [], total: 1 };
  }]]);
  Object.assign(control.configs.get('daily-report').body, {
    source: { datasetId: 'rights-db', table: '权益明细' }, canSearch: true,
    fields: [{ fieldName: '地区', labelName: '地区', dataType: 'VARCHAR', searchType: '下拉选项(自动读取)', isShow: true }],
  });
  await page.goto('/#resource:daily-menu');
  const combo = page.getByRole('combobox', { name: '地区', exact: true });
  await combo.click();
  try {
    await combo.fill('旧');
    const old = () => control.requests.find(r => r.path === path && r.body?.optionSearch === '旧');
    await expect.poll(() => old()?.cancelId).toBeTruthy();
    expect(old().body).not.toHaveProperty('signal');
    await combo.fill('新');
    await expect.poll(() => control.requests.some(r => r.command === 'cancel_query' && r.cancelId === old().cancelId)).toBe(true);
    await expect(page.locator('.ant-select-item-option-content:visible').filter({ hasText: '新选项' })).toBeVisible();
  } finally {
    resume();
  }
  await expect(page.getByText('旧选项', { exact: true })).toHaveCount(0);
});

test('自动下拉按关键词加载，月份按六位账期筛选', async ({ page }) => {
  const control = await installNativeMock(page);
  const path = '/api/v1/resources/daily-report/execute';
  control.requestHandlers = new Map([[path, ({body}) => ({
    fields: [{name:'地区'}], rows: body.optionField ? [{地区:'贵阳'}] : [], total: 1,
  })]]);
  Object.assign(control.configs.get('daily-report').body, {
    source: { datasetId:'rights-db', table:'权益明细' }, canSearch:true,
    fields: [{fieldName:'地区',labelName:'地区',dataType:'VARCHAR',searchType:'下拉选项(自动读取)',isShow:true},
      {fieldName:'账期',labelName:'账期',dataType:'BIGINT',searchType:'月份',isShow:true}],
  });
  await page.goto('/#resource:daily-menu');
  const combo = page.getByRole('combobox',{name:'地区',exact:true});
  await combo.click();
  await combo.fill('贵');
  const latest = () => control.requests.filter(r => r.path === path).at(-1)?.body;
  await expect.poll(latest).toMatchObject({optionField:'地区',optionSearch:'贵'});
  await page.locator('.ant-select-item-option-content:visible').filter({hasText:'贵阳'}).click();
  const month = page.locator('.rd-report-querybar .ant-picker input').first();
  await month.fill('2026-03');
  await month.press('Enter');
  await page.getByRole('button',{name:'查询',exact:true}).click();
  await expect.poll(() => latest()?.filters).toEqual([{field:'地区',op:'eq',value:'贵阳'},{field:'账期',op:'eq',value:'202603'}]);
});

test('年份、年份范围和日期列月份范围覆盖完整周期', async ({ page }) => {
  const control = await installNativeMock(page);
  Object.assign(control.configs.get('daily-report').body, {
    source: {datasetId:'rights-db', table:'权益明细'}, canSearch:true,
    fields: ['年份','年份范围','月份范围'].map((name,i) => ({
      fieldName:name,labelName:name,dataType:i===2?'TIMESTAMP':'BIGINT',searchType:name,isShow:true,
    })),
  });
  await page.setViewportSize({width:1800,height:900});
  await page.goto('/#resource:daily-menu');
  const inputs = page.locator('.rd-report-querybar .ant-picker input');
  await expect(inputs).toHaveCount(5);
  for (const [i, value] of ['2026','2024','2025','2023-12','2024-02'].entries()) {
    await inputs.nth(i).click();
    await inputs.nth(i).fill(value);
    await inputs.nth(i).press('Enter');
  }
  await page.getByRole('button',{name:'查询',exact:true}).click();
  await expect.poll(() => control.requests.filter(r => r.path?.endsWith('/execute')).at(-1)?.body.filters).toEqual([
    {field:'年份',op:'eq',value:'2026'},
    {logic:'and',rules:[{field:'年份范围',op:'gte',value:'2024'},{field:'年份范围',op:'lte',value:'2025'}]},
    {logic:'and',rules:[{field:'月份范围',op:'gte',value:'2023-12-01'},{field:'月份范围',op:'lt',value:'2024-03-01'}]},
  ]);
});
