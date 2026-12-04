import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('role assignments stay separate from inherited permissions and menu restrictions save', async ({ page }) => {
  const control = await installNativeMock(page);
  const role = { id: 'analyst-role', kind: 'role', name: '分析员', version: 1, body: { enabled: true, permissions: ['resources.read', 'docs.read'] } };
  control.configs.set(role.id, role);
  control.users = [control.user, { id: 'analyst', username: '数据分析员', permissions: ['data.read', 'resources.read', 'docs.read'], directPermissions: ['data.read'], roleIds: [role.id], disabled: false }];
  await page.goto('/#users');
  const row = page.getByRole('row').filter({ hasText: '数据分析员' });
  await expect(row).toContainText('数据分析员');
  await expect(page.getByRole('columnheader', { name: '角色', exact: true })).toHaveCount(0);
  expect(control.requests.filter(request => request.path === '/api/v1/users' && request.method === 'GET')).toHaveLength(1);
  expect(control.requests.filter(request => request.path === '/api/v1/configs?kind=role' && request.method === 'GET')).toHaveLength(0);
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog').getByLabel('角色', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('dialog').getByText('附加功能权限', { exact: true })).toHaveCount(0);
  await page.getByRole('dialog').getByLabel('姓名', { exact: true }).fill('分析员甲');
  await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.requests.find(request => request.path === '/api/v1/users/analyst' && request.method === 'PATCH')?.body).toEqual({ displayName: '分析员甲' });
  expect(control.users.find(user => user.id === 'analyst')).toMatchObject({ directPermissions: ['data.read'], roleIds: [role.id] });
  await page.goto('/#menus');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益日常明细' }).click();
  const roles = page.locator('.rd-config-field').filter({ has: page.locator('span').filter({ hasText: /^允许访问的角色$/ }) });
  await roles.locator('.ant-select').click();
  await page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option').filter({ hasText: /^分析员$/ }).click();
  await page.getByLabel('菜单名称', { exact: true }).click();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.configs.get('daily-menu').body.roleIds).toEqual([role.id]);
  await page.goto('/#roles');
  await page.locator('.rd-config-name-button').filter({ hasText: '分析员' }).click();
  await expect(page.locator('.rd-config-field').filter({ hasText: '附加功能权限' })).toContainText('接口文档');
});


