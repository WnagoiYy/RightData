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
  await page.goto('/#user-roles');
  for (const label of ['用户管理','角色管理','用户角色','菜单管理','菜单权限']) await expect(page.getByRole('menuitem', { name:label, exact:true })).toBeVisible();
  await expect(page.getByRole('region', { name:'角色分配' })).toContainText('业务用户');
  await page.getByRole('checkbox',{name:'业务查看员'}).check();
  await page.getByRole('button',{name:'保存分配'}).click();
  await expect.poll(() => control.users[1].roleIds).toEqual(['reader-role']);
  expect(control.users[1].directPermissions).toEqual(['data.read']);
  expect(control.users[1].disabled).toBe(false);
  const request = control.requests.find(item => item.path === '/api/v1/users/reader/roles');
  expect(request.body).toEqual({roleIds:['reader-role'],expectedRoleIds:[]});
  await page.reload();
  await expect(page.getByRole('checkbox',{name:'业务查看员'})).toBeChecked();
  await page.screenshot({path:'../test/results/access-users-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({path:'../test/results/access-users-mobile.png',fullPage:true});
  await page.getByRole('button',{name:/联调管理员/}).filter({has:page.locator('.access-count')}).click();
  await expect(page.getByRole('checkbox',{name:'业务查看员'})).toBeDisabled();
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
