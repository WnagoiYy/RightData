import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('菜单申请按序号展开，目录没有状态和操作，叶子使用状态标签', async ({ page }) => {
  const control = await installNativeMock(page);
  const entry = (id, name, order, extra = {}) => ({
    id, configId: id, name, order, ownerId: 'creator', version: 2,
    updatedAt: '2026-12-14T14:51:04Z', system: true, ...extra,
  });
  const parentId = 'group:resources';
  control.requestHandlers = new Map([['/api/v1/collaboration', () => ({
    admin: false, people: { creator: '管理员' },
    items: [{ owner: control.user.id, status: 'pending', menu: 'page:docs', title: '接口管理' }],
    menus: [
      entry('menu:extra', '订单明细', 30, { parentId, system: false, configId: 'extra' }),
      entry(parentId, '资源中心', 400, { directory: true }),
      entry('page:docs', '接口管理', 20, { parentId }),
      entry('page:files', '文件管理', 10, { parentId, disabled: true }),
      entry('page:overview', '系统概览', 10, { granted: true }),
    ],
  })]]);
  await page.goto('/#menu-requests');
  const table = page.locator('.collab-menu-table');
  await expect(table.getByRole('button', { name: '单独授权' })).toHaveCount(0);
  await expect(table.locator('thead:visible th')).toHaveText(['名称', '序号', '状态', '创建人', '版本', '更新时间', '操作']);
  await expect(table.locator('tbody strong')).toHaveText(['系统概览', '资源中心']);
  await page.getByRole('button', { name: '全部展开' }).click();
  await expect(table.locator('tbody strong')).toHaveText(['系统概览', '资源中心', '文件管理', '接口管理', '订单明细']);
  const folder = table.locator('tr[data-row-key="group:resources"]');
  await expect(folder.locator('td').nth(2)).toBeEmpty();
  await expect(folder.locator('td').last()).toBeEmpty();
  await expect(folder.locator('td').nth(3)).toHaveText('管理员');
  await expect(folder.locator('td').nth(4)).toHaveText('V2');
  await expect(table.locator('.ant-tag')).toHaveText(['已有权限', '停用', '已申请', '未授权']);
  await folder.locator('.ant-table-row-expand-icon').click();
  await expect(table.getByText('订单明细')).toBeHidden();
  await page.getByPlaceholder('搜索菜单名称').fill('订单');
  await expect(table.locator('tbody strong')).toHaveText(['订单明细']);
  await page.getByPlaceholder('搜索菜单名称').fill('extra');
  await table.getByRole('button', { name: '申请' }).click();
  await expect(page.getByRole('dialog')).toContainText('订单明细');
});

test('管理员可按账号和姓名选择单独授权人员并撤销，目录和停用菜单无入口', async ({ page }) => {
  const control = await installNativeMock(page);
  const errors = [];
  page.on('console', message => {
    if (message.type() === 'error' && message.text().includes('flushSync')) errors.push(message.text());
  });
  const menu = 'menu:orders';
  const saves = [];
  const data = {
    admin: true, people: { a: '张三', b: '李四', c: '王五' },
    accounts: { a: 'zhang', b: 'li04', c: 'wang' },
    items: [{ id: 'x', menu, owner: 'a', status: 'approved', version: 2 },
            { id: 'y', menu, owner: 'b', status: 'pending', version: 1 }],
    menus: [
      { id: 'folder', configId: 'folder', name: '报表', directory: true },
      { id: menu, configId: 'orders', name: '订单明细', parentId: 'folder', granted: true },
      { id: 'menu:off', configId: 'off', name: '历史订单', disabled: true },
    ],
  };
  control.requestHandlers = new Map([
    ['/api/v1/collaboration', () => data],
    ['/api/v1/collaboration/menu-grants', input => { saves.push(input.body); return {}; }],
  ]);
  await page.goto('/#menu-requests');
  const button = page.getByRole('button', { name: '单独授权' });
  await expect(button).toHaveCount(1);
  await button.click();
  const modal = page.getByRole('dialog');
  await expect(modal).toContainText('单独授权 · 订单明细');
  const tags = modal.locator('.ant-select-selection-item');
  await expect(tags).toHaveCount(1);
  await expect(tags).toContainText('张三');
  const input = modal.getByRole('combobox');
  for (const [search, name] of [['li04', '李四'], ['王五', '王五']]) {
    await input.fill(search);
    await page.locator('.ant-select-item-option:visible').filter({ hasText: name }).click();
  }
  await input.press('Escape');
  await modal.getByRole('button', { name: /取\s*消/ }).click();
  await expect(modal).toBeHidden();
  expect(saves).toHaveLength(0);
  await button.click();
  await expect(tags).toHaveCount(1);
  for (const name of ['李四', '王五']) {
    await input.fill(name);
    await page.locator('.ant-select-item-option:visible').filter({ hasText: name }).click();
  }
  await input.press('Escape');
  await expect(tags).toHaveCount(3);
  await tags.first().locator('.ant-select-selection-item-remove').click();
  await expect(modal).toContainText('撤销 1 人');
  await modal.getByRole('button', { name: /保\s*存/ }).click();
  await expect(modal).toBeHidden();
  expect(errors).toEqual([]);
  expect(saves).toEqual([{ menu, users: ['b', 'c'], expected: ['x:2', 'y:1'] }]);
});
