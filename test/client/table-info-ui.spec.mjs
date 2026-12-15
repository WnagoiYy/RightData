import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

const sales = {
  datasetId: 'orders-db', databaseFile: 'orders.duckdb', schemaName: 'main',
  tableName: '订单 & 明细', comment: '订单流水', createdAt: '2026-12-10T02:00:00Z',
};
const archive = {
  datasetId: 'archive-db', databaseFile: 'archive.duckdb', schemaName: 'history',
  tableName: '订单 & 明细', comment: '', createdAt: null,
};

test('数据管理显示数据表信息并按库和表备注筛选', async ({ page }) => {
  const control = await installNativeMock(page);
  control.tableInfo = [sales, archive];
  control.systemItems = [
    { id: 'group:data-management', name: '数据管理', system: true },
    { id: 'page:table-info', parentId: 'group:data-management', page: 'table-info', name: '数据表信息', system: true },
  ];
  await page.goto('/#table-info');
  await expect(page.getByRole('menuitem', { name: '数据表信息', exact: true })).toBeVisible();
  const catalog = page.locator('.workspace-table');
  await expect(catalog.getByRole('columnheader')).toHaveText(['数据库文件', '数据表表名', '数据表备注', '创建时间', '操作']);
  await expect(catalog.getByRole('row').filter({ hasText: 'archive.duckdb' })).toContainText('history.订单 & 明细');
  await expect(catalog.getByRole('row').filter({ hasText: 'archive.duckdb' }).getByRole('cell').nth(3)).toHaveText('—');
  const search = page.getByRole('searchbox', { name: '查找数据表' });
  await search.fill('订单流水');
  await expect(catalog.getByRole('cell', { name: 'archive.duckdb' })).toHaveCount(0);
  await search.clear();
  await page.getByRole('button', { name: /archive.duckdb/ }).click();
  await expect(catalog.getByRole('cell', { name: 'orders.duckdb' })).toHaveCount(0);
  await expect(catalog.getByRole('cell', { name: 'archive.duckdb' })).toBeVisible();
});

test('表结构弹窗区分同名表并显示默认值、主键和可空状态', async ({ page }) => {
  const control = await installNativeMock(page);
  control.tableInfo = [sales, archive];
  control.tableInfoFields = new Map([[JSON.stringify([archive.datasetId, archive.schemaName, archive.tableName]), [
    { name: '编号', comment: '订单标识', dataType: 'BIGINT', nullable: false, defaultValue: null, primaryKey: true, unique: true },
    { name: '金额', comment: '', dataType: 'DECIMAL(18,2)', nullable: true, defaultValue: '0.00', primaryKey: false, unique: false },
  ]]]);
  await page.goto('/#table-info');
  await page.getByRole('row').filter({ hasText: 'archive.duckdb' }).getByRole('button', { name: '查看表结构' }).click();
  const dialog = page.getByRole('dialog', { name: '表结构 · history.订单 & 明细' });
  await expect(dialog.getByRole('row').filter({ hasText: '订单标识' }).getByRole('cell')).toHaveText(['编号', '订单标识', 'BIGINT', '否', '—', '是', '是']);
  await expect(dialog.getByRole('row').filter({ hasText: '金额' }).getByRole('cell')).toHaveText(['金额', '—', 'DECIMAL(18,2)', '是', '0.00', '否', '否']);
  const request = control.requests.find(item => item.path?.startsWith('/api/v1/table-info/fields?'));
  expect(Object.fromEntries(new URL(request.path, 'http://localhost').searchParams)).toEqual({ datasetId: 'archive-db', schemaName: 'history', tableName: '订单 & 明细' });
  await expect(dialog.locator('.ant-modal-footer')).toHaveCount(0);
  await expect(dialog.locator('.ant-modal-body')).toHaveCSS('overflow-y', 'hidden');
  const body = dialog.locator('.ant-table-body');
  expect(await body.evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true);
  await dialog.locator('.ant-modal-close').click();
  await expect(dialog).toBeHidden();

  const fields = Array.from({ length: 60 }, (_, i) => ({ name: '字段' + i, dataType: 'INTEGER' }));
  control.tableInfoFields.set(JSON.stringify([archive.datasetId, archive.schemaName, archive.tableName]), fields);
  await page.getByRole('row').filter({ hasText: 'archive.duckdb' }).getByRole('button', { name: '查看表结构' }).click();
  await expect(dialog.getByText('字段59', { exact: true })).toBeAttached();
  for (const height of [900, 500]) {
    await page.setViewportSize({ width: 1200, height });
    await expect.poll(() => dialog.evaluate(el => el.offsetHeight)).toBe(height * 0.8);
    expect(await body.evaluate(el => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop > 0 && el.scrollTop + el.clientHeight === el.scrollHeight;
    })).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('返回数据表信息时重新读取建表删表后的列表', async ({ page }) => {
  const control = await installNativeMock(page);
  control.tableInfo = [sales];
  await page.goto('/#table-info');
  await expect(page.getByRole('cell', { name: '订单 & 明细', exact: true })).toBeVisible();
  await page.evaluate(() => { location.hash = '#overview'; });
  await expect(page.getByRole('navigation').getByText('系统概览', { exact: true })).toBeVisible();
  control.tableInfo = [{ ...sales, tableName: '新建汇总' }];
  await page.evaluate(() => { location.hash = '#table-info'; });
  await expect(page.getByRole('cell', { name: '新建汇总', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '订单 & 明细', exact: true })).toHaveCount(0);
});

test('数据表单页仍能调整分页，切换数据库回第一页', async ({ page }) => {
  const control = await installNativeMock(page);
  control.tableInfo = [...Array.from({length: 32}, (_, index) => ({ ...sales, tableName: 'orders_' + index })), archive];
  await page.goto('/#table-info');
  const pager = page.locator('.workspace-table .ant-pagination');
  await pager.locator('.ant-select').click();
  await page.locator('.ant-select-item-option').filter({hasText:/^20\s*条/}).click();
  await pager.locator('.ant-pagination-item-2').click();
  await expect(page.getByRole('cell', {name:'orders_31'})).toBeVisible();
  await expect(page.getByRole('cell', {name:'orders_0', exact:true})).toHaveCount(0);
  await page.getByRole('button', { name: /archive.duckdb/ }).click();
  await expect(page.getByRole('cell', {name:'archive.duckdb'})).toBeVisible();
  await expect(pager).toHaveCount(0);
});
