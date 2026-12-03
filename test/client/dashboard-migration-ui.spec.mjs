import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';
import { fileURLToPath } from 'node:url';

for (const [label, filterQuery] of [['缺省', undefined], ['null', null], ['空对象', {}], ['空规则', { logic: 'and', rules: [] }]]) {
  test(`API 创建的看板兼容${label}筛选并可编辑、复制组件和保存`, async ({ page }) => {
    const control = await installNativeMock(page);
    const original = control.configs.get('daily-board');
    original.ownerId = 'original-creator';
    original.version = 7;
    original.body = {
      enabled: true, editorVersion: 2, filters: [], definitionIds: [],
      widgets: [{
        id: 'api-table', type: 'table', title: 'API 明细',
        source: { datasetId: 'rights-db', connectionId: 'rights-db', table: '权益明细', fields: [{ fieldName: '编号', labelName: '编号', dataType: 'BIGINT', isShow: true }] },
        layouts: { lg: { x: 0, y: 0, w: 8, h: 5 }, md: { x: 0, y: 0, w: 8, h: 5 }, sm: { x: 0, y: 0, w: 4, h: 5 } },
        ...(filterQuery === undefined ? {} : { filterQuery }),
      }],
    };
    const before = structuredClone(original);
    await page.goto('/#dashboards');
    await page.locator('.rd-config-name-button').filter({ hasText: original.name }).click();
    const editor = page.getByRole('region', { name: '看板编辑', exact: true });
    await expect(editor.locator('.dashboard-property-form').getByText('组件筛选', { exact: true })).toBeVisible();
    expect(control.configs.get('daily-board')).toEqual(before);
    await editor.locator('.dashboard-properties').getByLabel('组件标题', { exact: true }).fill('已编辑明细');
    await editor.getByRole('button', { name: '复制组件', exact: true }).click();
    await expect(editor.locator('.dashboard-widget')).toHaveCount(2);
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => control.configs.get('daily-board').version).toBe(8);
    const saved = control.configs.get('daily-board');
    expect(saved.ownerId).toBe('original-creator');
    expect(saved.body.widgets[0].title).toBe('已编辑明细');
    expect(saved.body.widgets[1].id).not.toBe(saved.body.widgets[0].id);
    expect(control.requests.find(item => item.method === 'PUT' && item.path === '/api/v1/configs/daily-board').body.version).toBe(7);
    await page.reload();
    await page.locator('.rd-config-name-button').filter({ hasText: original.name }).click();
    await expect(page.getByRole('region', { name: '看板编辑' })).toBeVisible();
    await expect(page.getByText('页面加载失败', { exact: true })).toHaveCount(0);
  });
}

test('看板主画布组件独立选表、保存并以 widgetId 预览', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#dashboards');
  await page.getByRole('button', { name: '新增看板', exact: true }).click();
  const editor = page.getByRole('region', { name: '看板编辑', exact: true });
  await expect(editor).toBeVisible();
  await expect(page.locator('.ant-drawer')).toHaveCount(0);
  await editor.getByLabel('看板名称', { exact: true }).fill('迁移看板');
  await editor.getByRole('button', { name: '添加指标卡', exact: true }).click();
  const properties = editor.locator('.dashboard-properties');
  await properties.getByLabel('数据库连接', { exact: true }).click();
  await page.getByText('权益业务库', { exact: true }).click();
  await properties.getByLabel('数据表', { exact: true }).click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: '权益明细' }).click();
  await expect(properties.locator('.dashboard-property-form').getByText('指标字段', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => [...control.configs.values()].find(item => item.name === '迁移看板')?.version).toBe(1);
  const saved = [...control.configs.values()].find(item => item.name === '迁移看板');
  expect(saved.body.editorVersion).toBe(2);
  expect(saved.body.widgets[0].source.datasetId).toBe('rights-db');
  expect(saved.body.widgets[0].source.fields).toHaveLength(4);
  await editor.getByRole('button', { name: /预览数据$/ }).click();
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/preview').at(-1)?.body.widgetId).toBe(saved.body.widgets[0].id);
  await editor.getByRole('button', { name: '复制组件', exact: true }).click();
  await expect(editor.locator('.dashboard-widget')).toHaveCount(2);
  await editor.getByRole('tab', { name: '全局筛选', exact: true }).click();
  await editor.getByRole('button', { name: /添加全局筛选/ }).click();
  await expect(editor.getByText('映射到组件字段', { exact: true })).toBeVisible();
  await page.screenshot({ path: fileURLToPath(new URL('../results/dashboard-migration-editor.png', import.meta.url)) });
});
