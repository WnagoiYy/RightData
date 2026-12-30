import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';
import XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js';

const fields = [
  ['order_id', 'BIGINT'], ['order_date', 'DATE'], ['region', 'VARCHAR'], ['product', 'VARCHAR'],
  ['quantity', 'INTEGER'], ['unit_price', 'DECIMAL(12,2)'], ['amount', 'DECIMAL(14,2)'], ['status', 'VARCHAR'],
].map(([name, dataType], ordinal) => ({ name, dataType, ordinal, nullable: ordinal !== 0, primaryKey: ordinal === 0 }));

async function setup(page, count = 1000) {
  const control = await installNativeMock(page, { fields });
  control.rows = Array.from({ length: count }, (_, index) => ({
    order_id: String(index + 1), order_date: '2026-10-23', region: '华东', product: `无线鼠标 ${index + 1}`,
    quantity: index % 9 + 1, unit_price: '128.50', amount: '1028.00', status: '已完成',
  }));
  await page.goto('/#data');
  await expect(page.getByRole('button', { name: /查询$/ })).toBeEnabled();
  return control;
}

test('查询结果复制和导出包含表头及全部已返回行，不重跑 SQL', async ({page}) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {value:{writeText: async text => { window.copied = text; }}}));
  const control = await setup(page, 100);
  control.rows[0].order_id = '9007199254740993';
  await page.getByText('SQL', {exact:true}).click();
  const editor = page.getByLabel('SQL 查询编辑器');
  await editor.focus();
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText('SELECT * FROM "权益明细"');
  await page.keyboard.press('Control+Enter');
  const bar = page.locator('.rd-result-summary');
  await bar.getByRole('button',{name:'复制'}).click();
  const text = await page.evaluate(() => window.copied);
  expect(text.split('\r\n')).toHaveLength(101);
  expect(text).toContain('order_id\torder_date');
  expect(text).toContain('无线鼠标 100');
  await bar.getByRole('button',{name:'导出'}).click();
  await expect.poll(() => control.saves.length).toBe(1);
  const book = XLSX.read(Uint8Array.from(control.saves[0].bytes), {type:'array'});
  const rows = XLSX.utils.sheet_to_json(book.Sheets['查询结果']);
  expect(rows).toHaveLength(100);
  expect(rows[0].order_id).toBe('9007199254740993');
  expect(rows[99].product).toBe('无线鼠标 100');
  expect(control.requests.filter(r=>r.path?.endsWith('/sql:execute'))).toHaveLength(1);
});

test('SQL 单面板优先执行选区，确认写入沿用选区，空白选区不回退全文', async ({page}) => {
  const control = await setup(page, 3);
  await page.getByText('SQL', {exact:true}).click();
  const editor = page.getByLabel('SQL 查询编辑器');
  await editor.focus();
  const run = page.getByRole('button',{name:/search 执行$/});
  const calls = () => control.requests.filter(r => r.path?.endsWith('/sql:execute')).map(r=>r.body.sql);
  const keys = key => page.keyboard.press(key);
  const write = 'UPDATE orders SET amount = 2';
  await keys('Control+A');
  await page.keyboard.insertText('SELECT 1;\n' + write);
  await keys('Shift+Home');
  control.sqlConfirm = true;
  await run.click();
  await expect(page.getByRole('dialog').locator('pre')).toHaveText(write);
  await page.getByRole('button',{name:'确认执行',exact:true}).click();
  await expect.poll(calls).toEqual([write,write]);
  control.sqlConfirm = false;
  await expect(run).toBeEnabled();
  await editor.focus();
  await keys('Control+Home');
  await keys('Shift+End');
  await keys('Control+Enter');
  await expect.poll(calls).toEqual([write,write,'SELECT 1;']);
  await expect(run).toBeEnabled();
  await editor.focus();
  await keys('Control+Home');
  for (let i=0; i<6; i++) await keys('ArrowRight');
  await keys('Shift+ArrowRight');
  await run.click();
  await expect(page.getByText('选中内容为空，请重新选择 SQL')).toBeVisible();
  expect(calls()).toHaveLength(3);
  await expect(page.locator('.rd-sql-status')).toHaveCount(0);
  const split = page.locator('.rd-query-panels');
  expect(await split.evaluate(el => el.querySelector('.rd-sql-source').clientHeight / el.clientHeight)).toBeGreaterThan(.55);
});

async function expectResultFilled(page) {
  const row = page.locator('.rd-result-table .ant-table-row').first();
  if (await row.count()) await expect(row).toHaveCSS('height', '28px');
  await expect.poll(() => page.locator('.rd-result-panel').evaluate(panel => {
    const body = panel.querySelector('.ant-table-tbody-virtual-holder, .ant-table-body');
    if (!body) return Infinity;
    const footer = panel.querySelector('.rd-result-footer');
    const expectedBottom = footer ? footer.getBoundingClientRect().top : panel.getBoundingClientRect().bottom;
    return Math.abs(expectedBottom - body.getBoundingClientRect().bottom);
  })).toBeLessThanOrEqual(5);
}

test('SQL uses a local light editor and resizes without losing the current query or result', async ({ page }, testInfo) => {
  const errors = [], remote = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    remote.push(url.href); return route.abort();
  });
  const control = await setup(page);
  await page.getByText('SQL', { exact: true }).click();
  const editor = page.getByLabel('SQL 查询编辑器');
  await expect(editor).toBeVisible();
  const sql = 'SELECT order_id, product, amount FROM "权益明细" WHERE region = \'华东\' LIMIT 1000';
  await editor.focus();
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText(sql);
  await page.keyboard.press('Control+Enter');
  await expect.poll(() => control.requests.filter(request => request.path?.endsWith('/sql:execute')).at(-1)?.body.sql).toBe(sql);
  await expect(page.locator('.rd-result-cell').filter({ hasText: /^无线鼠标 1$/ })).toBeVisible();
  await expect(page.locator('.rd-result-cell').first()).toHaveCSS('font-size', '12px');
  await expect(page.locator('.rd-sql-source .monaco-editor')).toHaveCSS('background-color', /^rgb\(25[0-5], 25[0-5], 25[0-5]\)$/);
  await expect.poll(() => page.locator('.rd-sql-source .view-line span').evaluateAll(nodes => new Set(nodes.map(node => getComputedStyle(node).color)).size)).toBeGreaterThan(1);
  await expectResultFilled(page);
  await expect(page.locator('.rd-result-table .ant-table-tbody-virtual-scrollbar-horizontal')).toHaveCount(0);

  const separator = page.getByRole('separator', { name: '调整查询区高度' });
  const initial = Number(await separator.getAttribute('aria-valuenow'));
  const box = await separator.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down(); await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 100, { steps: 8 }); await page.mouse.up();
  await expect.poll(async () => Number(await separator.getAttribute('aria-valuenow'))).toBe(initial + 100);
  await expectResultFilled(page);
  await separator.press('ArrowUp');
  await expect(separator).toHaveAttribute('aria-valuenow', String(initial + 84));
  await expectResultFilled(page);
  await page.mouse.move(10, 10);
  await page.screenshot({ path: testInfo.outputPath('sql-desktop.png'), animations: 'disabled' });

  const holder = page.locator('.rd-result-table .ant-table-tbody-virtual-holder');
  await expect.poll(() => page.locator('.rd-result-table .ant-table-row').count()).toBeLessThan(60);
  await holder.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(page.locator('.rd-result-cell').filter({ hasText: /^无线鼠标 1000$/ })).toBeVisible();
  await expect(page.locator('.rd-result-cell').filter({ hasText: /^无线鼠标 1$/ })).toHaveCount(0);
  const metrics = await page.locator('.rd-result-table').evaluate(element => ({
    rows: element.querySelectorAll('.ant-table-row').length,
    cells: element.querySelectorAll('.rd-result-cell').length,
    widths: [...element.querySelectorAll('.ant-table-header th')].map(header => header.getBoundingClientRect().width),
    height: element.querySelector('.ant-table-tbody-virtual-holder').clientHeight,
  }));
  await testInfo.attach('query-render-metrics', { body: JSON.stringify(metrics), contentType: 'application/json' });
  expect(metrics.widths.reduce((sum, width) => sum + width, 0)).toBeLessThan(1150);
  expect(await page.locator('.rd-column-heading b, .rd-column-heading small').evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);

  await page.getByText('条件查询', { exact: true }).click();
  await expect(separator).toHaveAttribute('aria-valuenow', '112');
  await page.getByText('SQL', { exact: true }).click();
  await expect(separator).toHaveAttribute('aria-valuenow', String(initial + 84));
  await expect(page.getByLabel('SQL 查询编辑器')).toBeVisible();
  await page.getByLabel('SQL 查询编辑器').focus();
  await page.keyboard.press('Control+Enter');
  await expect.poll(() => control.requests.filter(request => request.path?.endsWith('/sql:execute')).length).toBe(2);
  expect(control.requests.filter(request => request.path?.endsWith('/sql:execute')).at(-1).body.sql).toBe(sql);

  for (const viewport of [{ width: 980, height: 640 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await expectResultFilled(page);
    expect(await page.locator('.rd-result-cell[title="2026-10-23"]').first().evaluate(cell => cell.scrollWidth <= cell.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (viewport.width === 390) await page.locator('.rd-result-panel').scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`sql-${viewport.width}.png`), fullPage: true, animations: 'disabled' });
  }
  expect(errors).toEqual([]);
  expect(remote).toEqual([]);
});

test('结果表格 keeps fixed actions aligned, supports editing and fills empty and filtered results', async ({ page }, testInfo) => {
  const control = await setup(page, 200);
  await page.getByRole('button', { name: /查询$/ }).click();
  await expect(page.locator('.rd-result-cell').filter({ hasText: /^无线鼠标 1$/ })).toBeVisible();
  await expectResultFilled(page);
  await page.getByRole('button', { name: '编辑记录', exact: true }).first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog').getByLabel(/product/)).toHaveValue('无线鼠标 1');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.setViewportSize({ width: 980, height: 640 });
  await expectResultFilled(page);
  const holder = page.locator('.rd-result-table .ant-table-tbody-virtual-holder');
  await holder.hover();
  await page.mouse.wheel(600, 0);
  await expect.poll(() => page.locator('.rd-result-table .ant-table-header').evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  const firstEdit = page.getByRole('button', { name: '编辑记录', exact: true }).first();
  await expect(firstEdit).toBeVisible();
  await expect.poll(() => page.locator('.rd-result-table').evaluate(element => {
    const headers = [...element.querySelectorAll('.ant-table-header th')];
    const cells = [...element.querySelector('.ant-table-row').children];
    return Math.max(...headers.map((header, index) => Math.abs(header.getBoundingClientRect().left - cells[index].getBoundingClientRect().left)));
  })).toBeLessThan(2);
  await page.screenshot({ path: testInfo.outputPath('structured-980.png'), animations: 'disabled' });

  control.rows = [];
  await page.getByRole('button', { name: /查询$/ }).click();
  await expect(page.locator('.rd-result-table .ant-table-placeholder')).toBeVisible();
  await expectResultFilled(page);
  await expect.poll(() => page.locator('.rd-result-table .ant-table-body').evaluate(body => body.scrollHeight - body.clientHeight)).toBe(0);
  control.rows = [{ order_id: '1', order_date: '2026-10-23', region: null, product: 'A'.repeat(300), quantity: 1, unit_price: '1.00', amount: '1.00', status: '已完成' }];
  await page.getByRole('button', { name: /查询$/ }).click();
  await expect(page.locator('.rd-result-table .rd-null')).toHaveText('NULL');
  await expectResultFilled(page);
  expect(await page.locator('.rd-result-table .ant-table-row').count()).toBe(1);
  await expect(page.locator('.rd-result-cell[title="' + 'A'.repeat(300) + '"]')).toHaveCount(1);
});

test('首次目录随附表结构，换表后忽略旧查询并重新读取字段', async ({ page }) => {
  const control = await installNativeMock(page, { fields });
  const directory = '/api/v1/datasets';
  const path = directory + '/rights-db/tables';
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started = false;
  control.requestHandlers = new Map([
    [directory, async input => {
      expect(input.query.includeFirst).toBe('true');
      return { datasets: [{ id: 'rights-db', name: '权益业务库' }], first: { tables: ['first', 'second'], selected: 'first', fields } };
    }],
    [path + '/first/query', async () => {
      started = true;
      await gate;
      return { fields, rows: [{ product: '上张表的旧结果' }], total: 1 };
    }],
    [path + '/second/schema', async () => ({ fields: [{ name: 'new_field', dataType: 'VARCHAR' }] })],
    [path + '/second/query', async () => ({ fields: [{ name: 'new_field', dataType: 'VARCHAR' }], rows: [{ new_field: '新表结果' }], total: 1 })],
  ]);
  await page.goto('/#data');
  const rail = page.locator('.rd-schema-rail');
  await expect(rail).toContainText('order_id');
  expect(control.requests.filter(r => r.path?.startsWith(path))).toHaveLength(0);
  const run = page.getByRole('button', { name: /查询$/ });
  await run.click();
  await expect.poll(() => started).toBe(true);
  await rail.getByText('second', { exact: true }).click();
  await expect(rail).toContainText('new_field');
  await run.click();
  await expect(page.getByText('新表结果', { exact: true })).toBeVisible();
  release();
  await rail.getByText('first', { exact: true }).click();
  await expect.poll(() => control.requests.filter(r => r.path === path + '/first/schema').length).toBe(1);
  await expect(page.getByText('上张表的旧结果', { exact: true })).toHaveCount(0);
});

test('数据查询工具栏优先收窄选择框，窄窗口允许折行', async ({ page }) => {
  await setup(page, 1);
  const bar = page.locator('.rd-data-workspace > .rd-toolbar');
  for (const width of [1440, 1366, 1280, 900]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => bar.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (width >= 1280) {
      await expect.poll(() => bar.evaluate(el => el.offsetHeight)).toBeLessThanOrEqual(58);
    }
    if (width === 1366) await bar.screenshot({ path: 'test/results/data-query-toolbar.png' });
  }
});

test('SQL 空库无需选表，跨库浏览不切换默认库，确认写入后刷新目录', async ({page}) => {
  const control = await installNativeMock(page);
  control.datasets = [{id:'east',name:'东区'}, {id:'west',name:'西区'}];
  control.sqlTables = [];
  await page.goto('/#data');
  await page.getByText('SQL',{exact:true}).click();
  await expect(page.getByLabel('数据表',{exact:true})).toHaveCount(0);
  const editor = page.getByLabel('SQL 查询编辑器');
  await editor.focus();
  await page.keyboard.insertText('select 1');
  const run = page.getByRole('button',{name:/search 执行$/});
  await run.click();
  const requests = () => control.requests.filter(r=>r.path?.endsWith('/sql:execute'));
  await expect.poll(()=>requests().length).toBe(1);
  control.sqlTables=['明细'];
  await page.getByLabel('浏览数据库').click();
  await page.locator('.ant-select-item-option-content').getByText('西区',{exact:true}).click();
  await page.locator('.rd-table-list button').filter({hasText:'明细'}).dblclick();
  await expect(page.locator('.rd-sql-source .view-lines')).toContainText('"西区"."明细"');
  await page.getByLabel('浏览数据库').click();
  await page.locator('.ant-select-item-option-content').getByText('东区',{exact:true}).click();
  await editor.focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('create view 新视图 as select 1 as 值');
  control.sqlConfirm=true;
  await run.click();
  await page.getByRole('button',{name:'取消',exact:true}).click();
  expect(requests()).toHaveLength(2);
  await run.click();
  await page.getByRole('button',{name:'确认执行',exact:true}).click();
  await expect(page.locator('.rd-table-list')).toContainText('新视图');
  expect(requests().at(-1).path).toBe('/api/v1/datasets/east/sql:execute');
  expect(requests().at(-1).body.confirm).toBe(true);
});
