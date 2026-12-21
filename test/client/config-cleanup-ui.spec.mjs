import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

for (const [route, id, label] of [['reports', 'daily-report', '报表'], ['dashboards', 'daily-board', '看板'], ['bulletins', 'daily-bulletin', '通报']]) {
  test(`${label}显示创建人并可复制修改，保存副本不覆盖原配置`, async ({ page }) => {
    const control = await installNativeMock(page);
    const original = control.configs.get(id);
    original.ownerName = '创建者';
    if (route === 'reports') {
      original.body = {
        enabled: true, pageSize: 20, definitionIds: [],
        source: { datasetId: 'rights-db', table: '权益明细' },
        fields: [{ fieldName: '编号', labelName: '编号', dataType: 'BIGINT', isShow: true, width: 180, searchType: '无' }],
      };
    }
    const before = structuredClone(original);
    await page.goto(`/#${route}`);
    const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: original.name, exact: true }) });
    await expect(row.getByRole('cell', { name: '创建者', exact: true })).toBeVisible();
    for (const header of await page.locator('.ant-table-thead th').all()) await expect(header).toHaveCSS('text-align', 'center');
    await row.getByRole('button', { name: '复制', exact: true }).click();
    const editor = page.getByRole('region', { name: `${label}编辑`, exact: true });
    await expect(editor.getByLabel(`${label}名称`, { exact: true })).toHaveValue(`${original.name} 副本`);
    await expect(editor.locator('.rd-editor-toolbar').getByRole('switch', { name: '启用', exact: true })).not.toBeChecked();
    await expect(page.getByText('访问权限', { exact: true })).toHaveCount(0);
    if (route === 'reports') {
      await editor.getByLabel('编号系列').click();
      await page.locator('.ant-select-item-option-content').filter({ hasText: 'R · 通用报表' }).click();
    }
    await editor.getByLabel(`${label}名称`, { exact: true }).fill(`${original.name} 复制测试`);
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => [...control.configs.values()].find(item => item.name === `${original.name} 复制测试`)?.version).toBe(1);
    const copy = [...control.configs.values()].find(item => item.name === `${original.name} 复制测试`);
    expect(copy.id).not.toBe(original.id);
    if (route === 'reports') expect(copy.body.source).toEqual(original.body.source);
    expect(copy.body).not.toHaveProperty('permissions');
    expect(control.configs.get(original.id)).toEqual(before);
  });
}

test('报表数据类型独立列与工具栏开关', async ({ page }, testInfo) => {
  const control = await installNativeMock(page);
  Object.assign(control.configs.get('daily-report').body, { source: { datasetId: 'rights-db', table: '权益明细' }, fields: [{ fieldName: '编号', labelName: '编号', dataType: 'BIGINT', isShow: true }] });
  await page.goto('/#reports');
  await page.getByRole('button', { name: '权益日常明细', exact: true }).click();
  const editor = page.getByRole('region', { name: '报表编辑', exact: true });
  await expect(editor.getByLabel('数据库连接', { exact: true }).locator('..')).toContainText('权益业务库');
  await expect(editor.locator('.rd-editor-toolbar').getByRole('switch', { name: '启用', exact: true })).toBeChecked();
  await expect(editor.locator('.rd-config-policy-bar')).toHaveCount(0);
  await page.getByRole('tab', { name: '字段显示', exact: true }).click();
  await expect(page.getByRole('columnheader', { name: '字段名', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '数据类型', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'BIGINT', exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('report-editor.png') });
});

test('通报多个具名数据源分别保存各自连接与 SQL', async ({ page }) => {
  const control = await installNativeMock(page);
  control.datasets = [{ id: 'sales-db', name: '销售数据库' }, { id: 'stock-db', name: '库存数据库' }];
  await page.goto('/#bulletins');
  await page.getByRole('button', { name: '新增通报', exact: true }).click();
  const editor = page.getByRole('region', { name: '通报编辑', exact: true });
  await editor.getByRole('button', { name: '数据源', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '通报数据源', exact: true });
  for (const [name, sql] of [['销售数据库', 'SELECT 1 AS sales'], ['库存数据库', 'SELECT 2 AS stock']]) {
    await dialog.getByRole('button', { name: '添加数据源', exact: true }).click();
    await dialog.getByLabel('查询方式', { exact: true }).click();
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option-content').filter({ hasText: /^SQL 查询$/ }).click();
    await dialog.getByLabel('数据库连接', { exact: true }).click();
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option-content').filter({ hasText: name }).click();
    await dialog.getByLabel('数据源 SQL', { exact: true }).fill(sql);
  }
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => [...control.configs.values()].find(item => item.name === '新建通报')?.version).toBe(1);
  const sources = [...control.configs.values()].find(item => item.name === '新建通报').body.dataSources;
  expect(sources.map(item => [item.key, item.datasetId, item.sql])).toEqual([['source1', 'sales-db', 'SELECT 1 AS sales'], ['source2', 'stock-db', 'SELECT 2 AS stock']]);
});

test('通报纯代码可保存，短长弹窗都居中且只有内容滚动', async ({ page }, testInfo) => {
  const control = await installNativeMock(page);
  await page.goto('/#bulletins');
  await page.getByRole('button', { name: '新增通报', exact: true }).click();
  const editor = page.getByRole('region', { name: '通报编辑', exact: true });
  await expect(editor.getByLabel('通报 HTML 源码')).toBeVisible();
  await expect(editor.getByRole('tab')).toHaveCount(0);
  await expect(editor.locator('.rd-config-querybar')).toHaveCount(0);
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => [...control.configs.values()].find(item => item.name === '新建通报')?.version).toBe(1);
  const saved = [...control.configs.values()].find(item => item.name === '新建通报');
  expect(saved.body.definitionIds || []).toHaveLength(0);
  expect(saved.body.dataSources || []).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath('bulletin-editor.png') });
  await editor.getByRole('button', { name: '设置', exact: true }).click();
  const short = page.getByRole('dialog', { name: '通报设置', exact: true });
  await expect(short).toBeVisible();
  await expect.poll(async () => { const box = await short.boundingBox(); return Math.abs(box.y + box.height / 2 - 450); }).toBeLessThan(2);
  await short.getByRole('button', { name: '完成', exact: true }).click();
  await editor.getByRole('button', { name: '参数', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '通报参数', exact: true });
  for (let i = 0; i < 6; i++) await dialog.getByRole('button', { name: '添加参数', exact: true }).click();
  for (const [width, height] of [[1440, 900], [980, 650]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => { const box = await dialog.boundingBox(); return Math.abs(box.y + box.height / 2 - height / 2); }).toBeLessThan(2);
    const box = await dialog.boundingBox();
    expect(Math.abs(box.x + box.width / 2 - width / 2)).toBeLessThan(2);
    expect(box.height).toBeLessThanOrEqual(height - 48);
    expect(box.width).toBeLessThanOrEqual(width - 32);
    const body = dialog.locator('.ant-modal-body');
    expect(await body.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100);
    expect(await dialog.locator('..').evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    const footerBefore = await dialog.locator('.ant-modal-footer').boundingBox();
    await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
    expect(await body.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
    expect(await dialog.locator('.ant-modal-footer').boundingBox()).toEqual(footerBefore);
    await expect(dialog.getByRole('button', { name: '完成', exact: true })).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`modal-${width}.png`) });
  }
});
