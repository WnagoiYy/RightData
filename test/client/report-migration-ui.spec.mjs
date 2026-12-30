import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';
import { fileURLToPath } from 'node:url';

test('主内容区报表配置读取字段、保存能力并预览精确整数', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#reports');
  await page.getByRole('button', { name: '新增报表', exact: true }).click();
  const editor = page.getByRole('region', { name: '报表编辑', exact: true });
  await expect(editor).toBeVisible();
  await expect(page.locator('.ant-drawer')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const name = editor.getByLabel('报表名称', { exact: true });
  await expect(name).toHaveValue('');
  const autoWidth = editor.getByRole('switch', { name: '自适应列宽' });
  await expect(autoWidth).toBeChecked();
  await autoWidth.click();
  await expect(editor.getByRole('switch', { name: '启用', exact: true })).toBeChecked();
  await expect(editor.getByText('请选择编号系列')).toBeVisible();
  await editor.getByLabel('数据库连接', { exact: true }).click();
  await page.getByText('权益业务库', { exact: true }).click();
  await editor.getByLabel('数据表', { exact: true }).click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: '权益明细' }).click();
  await expect(name).toHaveValue('权益明细');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('.ant-message').getByText('请选择编号系列')).toBeVisible();
  expect([...control.configs.values()].some(c => c.name === '权益明细')).toBe(false);
  await editor.getByLabel('编号系列').click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: 'R · 通用报表' }).click();
  await name.fill('迁移报表');
  await editor.getByRole('tab', { name: '字段显示', exact: true }).click();
  await expect(editor.getByLabel('编号 显示名称', { exact: true })).toHaveValue('编号');
  await editor.getByLabel('编号 显示名称', { exact: true }).fill('流水编号');
  await editor.getByRole('tab', { name: '基础信息', exact: true }).click();
  await editor.getByRole('switch', { name: '允许编辑', exact: true }).click();
  await editor.getByRole('tab', { name: '查询与编辑', exact: true }).click();
  await editor.getByRole('checkbox', { name: '金额 可编辑', exact: true }).check();
  await editor.getByLabel('地市 查询类型', { exact: true }).click();
  await page.getByText('文本精确匹配', { exact: true }).click();
  await expect(editor.getByText('固定过滤', { exact: true })).toBeHidden();
  await expect(editor.getByLabel('默认排序', { exact: true })).toBeHidden();
  const sortFilter = editor.getByRole('tab', { name: '其他设置', exact: true });
  await sortFilter.click();
  await expect(editor.getByLabel('地市 查询类型', { exact: true })).toBeHidden();
  await editor.getByRole('button', { name: '添加条件', exact: true }).click();
  await editor.getByLabel('过滤值', { exact: true }).fill('9007199254740993');
  await editor.getByLabel('默认排序', { exact: true }).click();
  await page.locator('.ant-select-item-option-content').getByText('金额 ↓', { exact: true }).click();
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => [...control.configs.values()].find(item => item.name === '迁移报表')?.version).toBe(1);
  await page.getByRole('button', { name: '留在当前页' }).click();
  const saved = [...control.configs.values()].find(item => item.name === '迁移报表');
  expect(saved.body.autoColumnWidth).toBe(false);
  expect(saved.body.source).toEqual({ datasetId: 'rights-db', table: '权益明细' });
  expect(saved.body.fields.find(field => field.fieldName === '金额').canEdit).toBe(true);
  expect(saved.body.fields.find(field => field.fieldName === '地市').searchType).toBe('文本精确匹配');
  expect(saved.body.fixedFilters).toEqual([{ field: '编号', op: 'eq', value: '9007199254740993' }]);
  expect(saved.body.sortRules).toEqual(['金额 desc']);
  await editor.getByRole('button', { name: '预览', exact: true }).click();
  await expect(editor.getByRole('cell', { name: '9007199254740993', exact: true })).toBeVisible();
  await editor.getByRole('textbox', { name: '地市', exact: true }).fill('贵阳');
  await editor.getByRole('button', { name: /查询$/ }).click();
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/preview').at(-1)?.body.filters).toEqual([{ field: '地市', op: 'eq', value: '贵阳' }]);
  await expect(editor.getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
  await page.screenshot({ path: fileURLToPath(new URL('../results/report-migration-preview.png', import.meta.url)) });
  await page.reload();
  await page.locator('.rd-config-name-button').filter({ hasText: '迁移报表' }).click();
  await sortFilter.click();
  await expect(editor.getByLabel('过滤值', { exact: true })).toHaveValue('9007199254740993');
  await expect(editor.getByText('金额 ↓', { exact: true })).toBeVisible();
});

test('资源维护使用记录令牌和字段白名单，分页向服务端读取', async ({ page }) => {
  const control = await installNativeMock(page);
  const config = control.configs.get('daily-report');
  config.body = { enabled: true, permissions: [], definitionIds: [], source: { datasetId: 'rights-db', table: '权益明细' }, canDownload: false, canSearch: true, canEdit: true, canDelete: true, useSummary: true, pageSize: 20, fields: [
    { fieldName: '编号', labelName: '编号', dataType: 'BIGINT', isShow: true, width: 180, align: 'left', showType: '整数', unitFormat: 'raw', searchType: '无', canAdd: false, canEdit: false },
    { fieldName: '金额', labelName: '金额', dataType: 'DECIMAL(18,2)', isShow: true, width: 180, align: 'right', showType: '小数', unitFormat: '2', searchType: '数字范围', canAdd: false, canEdit: true, canSummary: true },
  ] };
  control.queryTotal = 45;
  control.querySummary = { 金额: '12000.50' };
  control.rowTokens = control.rows.map((_, i) => `token-${i}`);
  await page.goto('/#resource:daily-menu');
  await expect(page.getByText('合计：5351.30', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '导出', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '编辑', exact: true }).first().click();
  const modal = page.getByRole('dialog', { name: '编辑记录' });
  await expect(modal.getByRole('textbox')).toHaveCount(1);
  await modal.getByRole('textbox').fill('1500.25');
  await modal.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.requests.find(item => item.path === '/api/v1/resources/daily-report/records:mutate')?.body).toEqual({ version: 1, operations: [{ action: 'update', rowToken: 'token-0', values: { 金额: '1500.25' } }] });
  control.rows = [{ 金额: '0.1' }, { 金额: '0.2' }, { 金额: null }];
  await page.locator('.ant-pagination-item-2').click();
  await expect(page.getByText('合计：0.30', { exact: true })).toBeVisible();
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/daily-report/execute').at(-1)?.body.offset).toBe(20);
});


test('同步表结构保留草稿、字段顺序、嵌套过滤、排序及数据权限', async ({ page }) => {
  const control = await installNativeMock(page);
  const field = name => ({ fieldName: name, labelName: name, isShow: true, dataType: 'VARCHAR', showType: '文本', width: 164, align: 'left', searchType: '文本精确匹配', canEdit: true });
  const rules = {
    sortRules: ['地市 desc'],
    fixedFilters: [{ logic: 'or', rules: [{ field: '地市', op: 'eq', value: '贵阳' }] }],
    dataPermission: { enabled: true, logic: 'and', rules: [{ field: '地市', userField: 'company' }], exemptions: [{ userField: 'department', values: ['管理部'] }] },
  };
  const report = control.configs.get('daily-report');
  report.body = { enabled: true, source: { datasetId: 'rights-db', table: '权益明细' }, fields: [field('产品'), field('地市')], ...rules };
  control.reportSchema = [{ name: '地市', dataType: 'VARCHAR' }, { name: '产品', dataType: 'VARCHAR' }, { name: '数量', dataType: 'INTEGER' }];
  await page.goto('/#reports');
  await page.locator('.rd-config-name-button').filter({hasText:report.name}).click();
  const editor = page.getByRole('region', { name: '报表编辑' });
  const sync = editor.getByRole('button', { name: '同步表结构' });
  await editor.getByRole('tab', { name: '字段显示' }).click();
  await editor.getByLabel('产品 显示名称', {exact:true}).fill('业务产品');
  await sync.click();
  await expect(editor.getByLabel('数量 显示', {exact:true})).not.toBeChecked();
  await sync.click();
  await expect(page.getByText('表结构已是最新')).toBeVisible();
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('button', { name: '留在当前页' }).click();
  const saved = () => control.configs.get('daily-report');
  await expect.poll(() => saved().body.fields.length).toBe(3);
  expect(saved().body).toMatchObject({ ...rules, fields: [{ ...field('产品'), labelName: '业务产品' }, field('地市'), { fieldName: '数量', isShow: false, dataType: 'INTEGER' }] });
  control.reportSchema = [{ name: '产品', dataType: 'VARCHAR' }, { name: '数量', dataType: 'BIGINT' }];
  await sync.click();
  const dialog = page.getByRole('dialog', { name: '确认同步表结构' });
  await expect(dialog).toContainText('INTEGER → BIGINT');
  await expect(dialog).toContainText('数据权限「地市」');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(editor.getByLabel('地市 显示名称', {exact:true})).toBeVisible();
  await sync.click();
  await dialog.getByRole('button', { name: '应用到草稿' }).click();
  await expect(editor.getByLabel('启用数据权限')).toBeChecked();
  await editor.locator('.rd-editor-toolbar button').filter({hasText:/^保存$/}).click();
  await expect(page.getByText(/请先修正.*固定过滤.*默认排序.*数据权限/)).toBeVisible();
  expect(saved().body.fields.length).toBe(3);
});

test('新建报表切换数据表时只更新自动填写的名称', async ({ page }) => {
  const control = await installNativeMock(page);
  control.sqlTables = ['权益明细', '权益汇总'];
  await page.goto('/#reports');
  await page.getByRole('button', { name: '新增报表', exact: true }).click();
  const editor = page.getByRole('region', { name: '报表编辑' });
  const name = editor.getByLabel('报表名称');
  await editor.getByLabel('数据库连接', { exact: true }).click();
  await page.getByText('权益业务库', { exact: true }).click();
  for (const [index, table] of ['权益明细', '权益汇总', '权益明细'].entries()) {
    if (index === 2) await name.fill('手动命名');
    await editor.getByLabel('数据表', { exact: true }).click();
    await page.locator('.ant-select-item-option-content:visible').filter({ hasText: table }).click();
    if (index) await page.getByRole('dialog').getByRole('button', { name: /切\s*换/ }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(name).toHaveValue(index === 2 ? '手动命名' : table);
  }
});

test('长表头省略并展示完整名称，缩放和横向滚动后仍与数据对齐', async ({ page }) => {
  await page.setViewportSize({ width: 1240, height: 720 });
  const control = await installNativeMock(page);
  const labels = ['地市ID', '地市', '黔心系会员日新增', '黔心系会员累计新增', '黔心系会员本月累计退订客户数及当日退订客户数合计',
    '黔心系会员月累计退订', '黔心系会员当日在订', '黔心系会员当月累计在订人数', '黔心系会员当月累计办理'];
  control.configs.get('daily-report').body = {
    enabled: true, definitionIds: [], source: { datasetId: 'rights-db', table: '权益明细' },
    autoColumnWidth: false, pageSize: 50, canSearch: true, canEdit: true, canDelete: true,
    fields: labels.map((labelName, i) => ({
      fieldName: '列' + i, labelName, dataType: 'VARCHAR', isShow: true, align: 'left',
      width: i === 1 ? 12 : 140, widthUnit: i === 1 ? '%' : 'px', showType: '文本', searchType: '无',
    })),
  };
  control.rows = Array.from({ length: 40 }, () => Object.fromEntries(labels.map((_, i) => ['列' + i, String(i + 1)])));
  control.rowTokens = control.rows.map((_, i) => 'token-' + i);
  await page.goto('/#resource:daily-menu');
  const table = page.locator('.rd-report-runtime .workspace-table');
  const body = table.locator('.ant-table-body');
  await expect(body.locator('.ant-table-row').first()).toBeVisible();
  const aligned = async (checkWidths = true) => {
    await expect.poll(() => table.evaluate((root, checkWidths) => {
      const headers = [...root.querySelectorAll('.ant-table-header th:not(.ant-table-cell-scrollbar)')];
      const cells = [...root.querySelector('.ant-table-row').children];
      const width = root.closest('.rd-config-data-surface').clientWidth;
      return headers.length === cells.length && cells.length === 10 && cells.every((cell, i) => {
        const h = headers[i].getBoundingClientRect(), c = cell.getBoundingClientRect();
        return Math.abs(h.left - c.left) < 1 && Math.abs(h.right - c.right) < 1 &&
          (!checkWidths || Math.abs(c.width - (i === 1 ? Math.round(width * 0.12) : i === 9 ? 120 : 140)) < 1);
      });
    }, checkWidths)).toBe(true);
  };
  await aligned();
  const labelsInTable = table.locator('.rd-report-heading > span');
  await expect(labelsInTable.nth(1)).toHaveCSS('font-size', '13px');
  await expect(body.locator('.ant-table-row').first().locator('td').first()).toHaveCSS('font-size', '13px');
  const title = labelsInTable.nth(4);
  await expect(title).toHaveCSS('font-size', '10px');
  await expect(title).toHaveCSS('text-overflow', 'ellipsis');
  await expect(title).toHaveCSS('-webkit-line-clamp', '2');
  expect(await title.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight === 34)).toBe(true);
  const fitted = labelsInTable.nth(7);
  await expect(fitted).toHaveCSS('font-size', '13px');
  const lines = el => {
    const counts = new Map();
    const range = document.createRange();
    for (let i = 0; i < el.textContent.length; i++) {
      range.setStart(el.firstChild, i);
      range.setEnd(el.firstChild, i + 1);
      const top = range.getBoundingClientRect().top;
      counts.set(top, (counts.get(top) ?? 0) + 1);
    }
    return [...counts.values()];
  };
  expect(await fitted.evaluate(lines)).toEqual([7, 6]);
  await expect(labelsInTable.nth(8)).toHaveCSS('font-size', '10px');
  expect(await labelsInTable.nth(8).evaluate(lines)).toEqual([11]);
  await expect(labelsInTable.nth(3)).toHaveCSS('font-size', '12px');
  expect(await labelsInTable.nth(3).evaluate(lines)).toEqual([9]);
  expect(await labelsInTable.nth(1).evaluate(lines)).toEqual([2]);
  await table.locator('.ant-table-header').screenshot({ path: '../test/results/report-fit-header.png' });
  await title.hover();
  await expect(page.getByRole('tooltip')).toHaveText(labels[4]);
  await page.mouse.move(0, 0);
  for (const width of [1240, 980]) {
    await page.setViewportSize({ width, height: 720 });
    for (const fraction of [0.5, 1, 0]) {
      const left = await body.evaluate((el, f) => {
        el.scrollLeft = (el.scrollWidth - el.clientWidth) * f;
        return el.scrollLeft;
      }, fraction);
      if (fraction) expect(left).toBeGreaterThan(0);
      await expect.poll(() => table.locator('.ant-table-header').evaluate(el => el.scrollLeft)).toBe(left);
      await aligned();
    }
  }
  await page.setViewportSize({ width: 1920, height: 900 });
  await expect.poll(() => body.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await aligned(false);

  control.configs.get('daily-report').body.autoColumnWidth = true;
  control.configs.get('daily-report').body.fields[1].width = 8;
  await page.setViewportSize({ width: 980, height: 720 });
  await page.reload();
  await expect(body.locator('.ant-table-row').first()).toBeVisible();
  for (const width of [980, 1240, 1920]) {
    await page.setViewportSize({ width, height: 720 });
    await expect.poll(() => table.evaluate(root => {
      const limit = Math.round(root.closest('.rd-config-data-surface').clientWidth * 0.08);
      const body = root.querySelector('.ant-table-body');
      const row = body.querySelector('.ant-table-row');
      return body.scrollWidth > body.clientWidth
        ? row.children[1].offsetWidth === Math.min(limit, 64)
        : row.offsetWidth === body.clientWidth && row.children[1].offsetWidth >= Math.min(limit, 64);
    })).toBe(true);
    const end = await body.evaluate(el => {
      el.scrollLeft = el.scrollWidth;
      return el.scrollLeft;
    });
    if (width === 980) expect(end).toBeGreaterThan(0);
    await expect.poll(() => table.locator('.ant-table-header').evaluate(el => el.scrollLeft)).toBe(end);
    await aligned(false);
  }
});

test('报表筛选恢复配置的多字段排序，手动排序仅在本次分页内保留', async ({page}) => {
  const control = await installNativeMock(page);
  control.queryTotal = 80;
  const defaults = [{field:'渠道类型', direction:'asc'}, {field:'地市ID', direction:'desc'}];
  control.configs.get('daily-report').body = {
    enabled:true, definitionIds:[], source:{datasetId:'rights-db',table:'权益明细'}, pageSize:20,
    canSearch:true, canDownload:true, sortRules:['渠道类型 asc','地市ID desc'],
    fields:['数据日期','渠道类型','地市ID','地市'].map(fieldName => ({
      fieldName, labelName:fieldName, isShow:true, dataType:'VARCHAR', width:140, showType:'文本',
      searchType:fieldName === '数据日期' ? '文本精确匹配' : '无',
    })),
  };
  const query = () => control.requests.filter(item => item.path?.endsWith('/execute')).at(-1)?.body;
  await page.goto('/#resource:daily-menu');
  await expect.poll(query).toMatchObject({orderBy:defaults, offset:0});
  const table = page.locator('.rd-report-runtime');
  const city = table.getByRole('columnheader').filter({hasText:/^地市$/});
  await city.click();
  const manual = [{field:'地市',direction:'asc'}];
  await expect.poll(query).toMatchObject({orderBy:manual});
  await table.locator('.ant-pagination-item-2').click();
  await expect.poll(query).toMatchObject({orderBy:manual,offset:20});
  await table.getByRole('textbox',{name:'数据日期',exact:true}).fill('2026-12-16');
  await table.getByRole('button',{name:'查询',exact:true}).click();
  await expect.poll(query).toMatchObject({orderBy:defaults,offset:0,filters:[{field:'数据日期',op:'eq',value:'2026-12-16'}]});
  await city.click();
  await expect.poll(query).toMatchObject({orderBy:manual});
  await table.getByRole('button',{name:/重\s*置/}).click();
  await expect.poll(query).toMatchObject({orderBy:defaults,filters:[],offset:0});
  const channel = table.getByRole('columnheader').filter({hasText:/^渠道类型$/});
  await channel.click();
  await expect.poll(query).toMatchObject({orderBy:[{field:'渠道类型',direction:'desc'}]});
  await channel.click();
  await expect.poll(query).toMatchObject({orderBy:[],clearSort:true,offset:0});
  await expect(table.locator('.ant-table-column-sorter .active')).toHaveCount(0);
  await table.locator('.ant-pagination-item-2').click();
  await expect.poll(query).toMatchObject({orderBy:[],clearSort:true,offset:20});
  await table.getByRole('button',{name:/导\s*出/}).click();
  await expect.poll(() => control.requests.find(item => item.path?.endsWith('/export-jobs'))?.body)
    .toMatchObject({orderBy:[],clearSort:true});
  await table.getByRole('button',{name:'查询',exact:true}).click();
  await expect.poll(query).toMatchObject({orderBy:defaults,clearSort:false,offset:0});
});

test('自适应列宽优先补齐截断列，再按比例铺满，翻页和刷新复用', async ({ page, context }) => {
  const control = await installNativeMock(page);
  await page.setViewportSize({width:900,height:760});
  const labels = ['统计日期', '省份', '活跃率', '当月截至当日累计客户数量'];
  const report = control.configs.get('daily-report');
  report.body = {
    definitionIds: [], source: { datasetId: 'rights-db', table: '权益明细' },
    pageSize: 50, canEdit: true, canDelete: true,
    fields: labels.map((labelName, i) => ({
      fieldName: labelName, labelName, dataType: 'VARCHAR', isShow: true, align: 'left',
      width: i === 3 ? 110 : 140, widthUnit: 'px', showType: '文本', searchType: '无',
    })),
  };
  control.rows = Array.from({length: 50}, () => ({统计日期:'2026-12-21', 省份:'贵州', 活跃率:'4.2', 当月截至当日累计客户数量:'12345678'.repeat(8)}));
  control.queryTotal = 51;
  await page.addInitScript(() => {
    window.probes = 0;
    const measure = CanvasRenderingContext2D.prototype.measureText;
    CanvasRenderingContext2D.prototype.measureText = function(text) {
      if (text === '省份') window.probes++;
      return measure.call(this, text);
    };
  });
  await page.goto('/#resource:daily-menu');
  const root = page.locator('.rd-report-runtime .workspace-table');
  const bounds = () => root.evaluate(el => {
    const edges = list => Array.from(list, node => {
      const {left,right} = node.getBoundingClientRect();
      return [left,right];
    });
    const head = edges(el.querySelectorAll('.ant-table-header th:not(.ant-table-cell-scrollbar)'));
    const data = edges(el.querySelector('.ant-table-row')?.children || []);
    return { aligned: data.length === 5 && head.length === 5 && head.every(([l,r],i) =>
      Math.abs(l-data[i][0]) < 1 && Math.abs(r-data[i][1]) < 1), widths:data.map(([l,r]) => Math.round(r-l)) };
  });
  await expect(root.getByText('贵州').first()).toBeVisible();
  const bodyWidth = () => root.locator('.ant-table-body').evaluate(el => el.clientWidth);
  const filled = async () => {
    const {aligned,widths} = await bounds();
    return aligned && widths[4] === 120 && widths.reduce((a,b) => a+b,0) === await bodyWidth();
  };
  await expect.poll(filled).toBe(true);
  const initial = await bounds();
  const headerHeight = () => root.locator('.ant-table-header').evaluate(el => el.offsetHeight);
  const initialHeight = await headerHeight();
  const longTitle = root.locator('.rd-report-heading > span').nth(3);
  await expect(longTitle).toHaveCSS('white-space', 'nowrap');
  await expect(longTitle).toHaveCSS('font-size', '13px');
  expect(await longTitle.evaluate(el => el.clientHeight)).toBe(17);
  console.log('自适应列宽', initial);
  expect(initial.widths.slice(1,3)).toEqual([64,67]);
  expect(initial.widths[3]).toBeGreaterThan(110);
  await page.getByRole('button',{name:'收起菜单'}).click();
  await expect.poll(async () => (await bounds()).widths[3]).toBeGreaterThan(initial.widths[3]+100);
  await expect.poll(filled).toBe(true);
  await page.getByRole('button',{name:'展开菜单'}).click();
  await expect.poll(bounds).toEqual(initial);
  await page.setViewportSize({width:1720,height:760});
  await expect.poll(filled).toBe(true);
  const wide = await bounds();
  expect(wide.widths[1]).toBeGreaterThan(64);
  expect(Math.abs(wide.widths[0]/initial.widths[0] - wide.widths[1]/64)).toBeLessThan(0.03);
  await page.setViewportSize({width:900,height:760});
  await expect.poll(bounds).toEqual(initial);
  expect(await page.evaluate(() => window.probes)).toBe(1);
  control.rows = [{...control.rows[0], 省份:'很长很长的省份名称用于翻页测试'}];
  await root.locator('.ant-pagination-next').click();
  await expect(root.getByText(control.rows[0].省份)).toBeVisible();
  await expect.poll(bounds).toEqual(initial);
  expect(await headerHeight()).toBe(initialHeight);
  const province = root.locator('.ant-table-row').first().locator('td').nth(1);
  await expect(province).toHaveCSS('white-space', 'nowrap');
  expect(await province.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => window.probes)).toBe(1);
  await page.reload();
  await expect(root.getByText(control.rows[0].省份)).toBeVisible();
  await expect.poll(bounds).toEqual(initial);
  expect(await page.evaluate(() => window.probes)).toBe(0);
  const fresh = await context.newPage();
  const mock = await installNativeMock(fresh);
  mock.configs.get('daily-report').body = report.body;
  mock.rows = control.rows;
  await fresh.setViewportSize({width:900,height:760});
  await fresh.goto('/#resource:daily-menu');
  await expect.poll(() => fresh.locator('.rd-report-runtime .ant-table-row').first().locator('td').nth(1).evaluate(el => el.offsetWidth)).toBeGreaterThan(140);
  await fresh.close();
});

test('慢速翻页保留报表和分页位置，仅主动查询时按钮加载', async ({ page }) => {
  const control = await installNativeMock(page);
  control.configs.get('daily-report').body = {
    definitionIds: [], source: {datasetId:'rights-db', table:'权益明细'}, pageSize:20,
    fields: [{fieldName:'城市',labelName:'城市',isShow:true,showType:'文本',searchType:'文本精确匹配',width:140}],
  };
  control.queryTotal = 43;
  control.rows = Array.from({length:20}, () => ({城市:'贵阳'}));
  await page.goto('/#resource:daily-menu');
  const root = page.locator('.rd-report-runtime');
  const button = root.getByRole('button',{name:'查询',exact:true});
  const pager = root.locator('.ant-table-pagination');
  await expect(pager).toBeVisible();
  await expect(pager).toHaveCSS('margin-top','6px');
  await expect(pager).toHaveCSS('margin-bottom','6px');
  const node = await pager.elementHandle();
  const geometry = () => root.evaluate(el => ['.ant-table-body','.ant-table-pagination'].map(selector => {
    const r = el.querySelector(selector).getBoundingClientRect();
    return [r.y,r.height];
  }));
  const before = await geometry();
  let release;
  control.reportGate = new Promise(resolve => { release = resolve; });
  control.rows = [{城市:'遵义'}];
  try {
    await pager.locator('.ant-pagination-item-3').click();
    await expect.poll(() => control.requests.filter(r => r.path?.endsWith('/execute')).at(-1)?.body.offset).toBe(40);
    await expect(button).toHaveAttribute('aria-busy','false');
    await expect(root.getByText('贵阳').first()).toBeVisible();
    expect(await geometry()).toEqual(before);
    expect(await node.evaluate(el => el.isConnected)).toBe(true);
  } finally { release(); }
  await expect(root.getByText('遵义')).toBeVisible();
  await expect(pager.locator('.ant-pagination-item-3')).toHaveClass(/item-active/);
  expect(await node.evaluate(el => el.isConnected)).toBe(true);
  expect(await geometry()).toEqual(before);
  control.reportGate = new Promise(resolve => { release = resolve; });
  try {
    await button.click();
    await expect(button).toHaveAttribute('aria-busy','true');
    await expect(button.locator('.ant-btn-loading-icon')).toBeVisible();
  } finally { release(); }
  await expect(button).toHaveAttribute('aria-busy','false');
});

test('自适应列宽性能采样与缓存命中', async ({ page }) => {
  await installNativeMock(page);
  await page.goto('/');
  const timing = await page.evaluate(async () => {
    const { reportSizer } = await import('/src/features/config/report-width.ts');
    const keys = Array.from({length:50}, (_, i) => '测试指标' + i);
    const rows = Array.from({length:100}, (_, i) => Object.fromEntries(keys.map(k => [k, k + i])));
    let count = 0;
    const sample = id => {
      const start = performance.now();
      const { size, fill } = reportSizer(true, id, rows);
      const columns = keys.map(k => ({width:size(140,k,k,'文本',v => { count++; return String(v); })}));
      fill(columns, 8000);
      return performance.now()-start;
    };
    const cold = [], warm = [];
    for (let i=0; i<11; i++) {
      cold.push(sample(i));
      const start = performance.now();
      for (let j=0; j<100; j++) sample(i);
      warm.push((performance.now()-start)/100);
    }
    return {count, coldMs:cold.sort((a,b)=>a-b)[5], warmMs:warm.sort((a,b)=>a-b)[5]};
  });
  console.log('50 列各抽样 50 行，11 轮中位数', timing);
  expect(timing.count).toBe(11*50*50);
});
