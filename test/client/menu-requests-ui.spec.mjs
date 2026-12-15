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
  await expect(table.locator('thead:visible th')).toHaveText(['名称', '序号', '状态', '创建人', '版本', '更新时间', '操作']);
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
