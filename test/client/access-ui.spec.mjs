import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function setup(page) {
  const control = await installNativeMock(page);
  control.configs.set('reader-role', { id: 'reader-role', name: '业务查看员', kind: 'role', version: 1, body: { description: '查看业务数据', permissions: [], menuIds: [] } });
  control.configs.set('other-role', { id: 'other-role', name: '配置维护员', kind: 'role', version: 1, body: { permissions: [], menuIds: [] } });
  control.users = [control.user, { id: 'reader', username: '业务用户', permissions: ['data.read'], directPermissions: ['data.read'], roleIds: [], disabled: false }];
  control.permissionMenus = [
    ...[['users','用户管理'],['roles','角色管理'],['user-roles','用户角色'],['menus','菜单管理'],['menu-permissions','菜单权限']].map(([id,name]) => ({ id:`page:${id}`,name,parentId:'group:admin',permissions:[id==='menus'?'config.write':'users.manage'] })),
    { id: 'page:docs', name: '接口管理', parentId: 'group:resources', permissions: ['docs.read'] },
    { id: 'menu:daily-menu', name: '权益日常明细', parentId: 'group:dynamic', permissions: ['resources.read'] },
  ];
  return control;
}

test('five admin entries and dedicated role assignment persist without changing account fields', async ({ page }) => {
  const control = await setup(page);
  Object.assign(control.users[1], { displayName: '陈文', position: '数据分析' });
  await page.goto('/#user-roles');
  for (const label of ['用户管理','角色管理','用户角色','菜单管理','菜单权限']) await expect(page.getByRole('menuitem', { name:label, exact:true })).toBeVisible();
  await expect(page.getByRole('columnheader').first()).toHaveText('姓名');
  await expect(page.getByRole('columnheader').nth(1)).toHaveText('岗位');
  await expect(page.getByRole('row').filter({ hasText: '陈文' })).toContainText('数据分析');
  await page.getByRole('checkbox',{name:'陈文：业务查看员', exact:true}).check();
  await page.getByRole('button',{name:'保存分配'}).click();
  await expect.poll(() => control.users[1].roleIds).toEqual(['reader-role']);
  expect(control.users[1].directPermissions).toEqual(['data.read']);
  expect(control.users[1].disabled).toBe(false);
  const request = control.requests.find(item => item.path === '/api/v1/users/reader/roles');
  expect(request.body).toEqual({roleIds:['reader-role'],expectedRoleIds:[]});
  await page.reload();
  await expect(page.getByRole('checkbox',{name:'陈文：业务查看员', exact:true})).toBeChecked();
  await page.screenshot({path:'../test/results/access-users-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({path:'../test/results/access-users-mobile.png',fullPage:true});
  await expect(page.getByRole('checkbox',{name:'联调管理员：业务查看员', exact:true})).toBeDisabled();
});

test('role column select-all uses the filter and retains rows that fail to save', async ({ page }) => {
  const control = await setup(page);
  control.users.push(...Array.from({ length: 18 }, (_, index) => ({
    id: `user-${index}`, username: `审计用户${index + 1}`, position: '审计', permissions: [], roleIds: [], disabled: false,
  })));
  for (let index = 0; index < 10; index++) {
    const id = `role-${index}`;
    control.configs.set(id, { id, kind: 'role', name: `自定义角色 ${index}`, version: 1, body: {} });
  }
  await page.goto('/#user-roles');
  await expect(page.getByRole('checkbox', { name: '审计用户18：业务查看员', exact: true })).toBeAttached();
  await expect(page.locator('.ant-pagination')).toHaveCount(0);
  expect(await page.locator('.workspace-table .ant-table-body').evaluate(body => body.scrollWidth > body.clientWidth && body.scrollHeight > body.clientHeight)).toBe(true);
  const search = page.getByRole('searchbox', { name: '查找用户' });
  await search.fill('审计用户1');
  const column = page.getByRole('checkbox', { name: '全选：业务查看员', exact: true });
  await column.focus();
  await page.keyboard.press('Space');
  await expect(column).toBeChecked();
  await search.clear();
  await expect(column).toHaveAttribute('aria-checked', 'mixed');
  await expect(page.getByRole('checkbox', { name: '业务用户：业务查看员', exact: true })).not.toBeChecked();
  await expect(page.getByRole('checkbox', { name: '联调管理员：业务查看员', exact: true })).not.toBeChecked();
  control.pathErrors = new Map([['/api/v1/users/user-0/roles', { message: '用户角色保存失败' }]]);
  await page.getByRole('button', { name: '保存分配' }).click();
  await expect(page.getByText('用户角色保存失败', { exact: true })).toBeVisible();
  expect(control.users.find(user => user.id === 'user-9').roleIds).toEqual(['reader-role']);
  expect(control.users.find(user => user.id === 'user-0').roleIds).toEqual([]);
  await expect(page.getByRole('checkbox', { name: '审计用户1：业务查看员', exact: true })).toBeChecked();
  control.pathErrors.clear();
  const saved = control.requests.length;
  await page.getByRole('button', { name: '保存分配' }).click();
  await expect(page.getByRole('button', { name: '保存分配' })).toBeDisabled();
  expect(control.requests.slice(saved).filter(item => item.path?.endsWith('/roles')).map(item => item.path)).toEqual(['/api/v1/users/user-0/roles']);
});

test('menu permission tree saves checked entries, handles conflicts, and fits desktop and mobile', async ({ page }) => {
  const control = await setup(page);
  await page.goto('/#menu-permissions');
  await expect(page.getByRole('region',{name:'菜单授权树'})).toBeVisible();
  const checkMenu = async name => page.locator('.ant-tree-treenode').filter({has:page.locator('.ant-tree-title').filter({hasText:new RegExp(`^${name}$`)})}).locator('.ant-tree-checkbox').click();
  await checkMenu('接口管理'); await checkMenu('权益日常明细');
  await page.getByRole('button',{name:'保存权限'}).click();
  await expect.poll(() => control.configs.get('reader-role').body.menuIds).toEqual(['page:docs','menu:daily-menu']);
  expect(control.configs.get('reader-role').body.description).toBe('查看业务数据');
  await page.reload();
  await expect(page.locator('.ant-tree-treenode').filter({hasText:'接口管理'}).locator('.ant-tree-checkbox')).toHaveClass(/checked/);
  await page.screenshot({path:'../test/results/access-menu-desktop.png',fullPage:true});
  control.configs.get('reader-role').version++;
  await checkMenu('用户角色');
  await page.getByRole('button',{name:'保存权限'}).click();
  await expect(page.getByText('角色已更新，请刷新后重试').first()).toBeVisible();
  expect(control.configs.get('reader-role').body.menuIds).toEqual(['page:docs','menu:daily-menu']);
  await page.setViewportSize({width:390,height:844});
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({path:'../test/results/access-menu-mobile.png',fullPage:true});
});

test('explicit menu scope hides entries and refuses direct routes after live revocation', async ({ page }) => {
  const control = await installNativeMock(page,{permissions:['users.manage']});
  control.user.menuIds=['page:user-roles'];
  await page.goto('/#user-roles');
  await expect(page.getByRole('menuitem',{name:'用户角色',exact:true})).toBeVisible();
  await expect(page.getByRole('menuitem',{name:'用户管理',exact:true})).toHaveCount(0);
  await page.goto('/#menu-permissions');
  await expect(page.getByText('无权访问此页面')).toBeVisible();
  expect(control.requests.some(item=>item.path==='/api/v1/permission-menus')).toBe(false);
  await page.goto('/#user-roles');
  control.user.menuIds=[];
  control.user.authzRevision='revoked';
  await page.getByRole('button', { name: '刷新权限和菜单', exact: true }).click();
  await expect(page.locator('.keep-alive-page:visible').getByText('无权访问此页面')).toBeVisible();
  await expect(page.getByRole('menuitem',{name:'用户角色',exact:true})).toHaveCount(0);
});
