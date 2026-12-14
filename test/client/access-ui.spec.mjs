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
  await expect(page.locator('.app-content')).toHaveCSS('font-size', '13px');
  await expect(page.getByRole('searchbox', { name: '查找用户' })).toHaveCSS('font-size', '13px');
  await expect(page.getByRole('button', { name: '保存分配' })).toHaveCSS('font-size', '13px');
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

test('assignment and management tables match the report row height', async ({ page }) => {
  await setup(page);
  const measure = async route => {
    await page.goto(`/#${route}`);
    const table = page.locator('.workspace-table:visible');
    const header = table.locator('.ant-table-header tr');
    const row = table.locator('.ant-table-body tr.ant-table-row').first();
    await expect(row).toBeVisible();
    await expect(header.locator('th').first()).toHaveCSS('font-size', '13px');
    await expect(row.locator('td').first()).toHaveCSS('font-size', '13px');
    return { header: (await header.boundingBox()).height, row: (await row.boundingBox()).height };
  };
  const report = await measure('resource:daily-menu');
  expect(report).toEqual({ header: 33, row: 33 });
  for (const route of ['user-roles', 'users', 'menus', 'connections', 'queries', 'reports', 'online-links', 'files']) {
    expect(await measure(route), route).toEqual(report);
  }
});

test('role column select-all uses the filter and retains rows that fail to save', async ({ page }) => {
  const control = await setup(page);
  control.users.push(...Array.from({ length: 26 }, (_, index) => ({
    id: `user-${index}`, username: `审计用户${index + 1}`, position: '审计', permissions: [], roleIds: [], disabled: false,
  })));
  for (let index = 0; index < 10; index++) {
    const id = `role-${index}`;
    control.configs.set(id, { id, kind: 'role', name: `自定义角色 ${index}`, version: 1, body: {} });
  }
  await page.goto('/#user-roles');
  await expect(page.getByRole('checkbox', { name: '审计用户26：业务查看员', exact: true })).toBeAttached();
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

test('菜单权限按角色分列，支持多列保存、分组选择及失败重试', async ({ page }) => {
  const control = await setup(page);
  control.configs.set('admin', { id: 'admin', kind: 'role', name: '实例管理员', version: 1, body: { permissions: ['*'], menuIds: [] } });
  await page.goto('/#menu-permissions');
  const box = (name, role = '业务查看员') => page.getByRole('checkbox', { name: name + '：' + role, exact: true });
  const save = page.getByRole('button', { name: '保存权限' });
  await expect(page.getByRole('columnheader').filter({ hasText: '配置维护员' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: '选择角色' })).toHaveCount(0);
  await expect(box('权限管理', '实例管理员')).toBeDisabled();
  await expect(box('接口管理', '实例管理员')).toBeChecked();
  await box('资源中心').check();
  await expect(box('接口管理')).toBeChecked();
  await box('权益日常明细').check();
  await box('用户角色', '配置维护员').check();
  await expect(box('权限管理', '配置维护员')).toHaveAttribute('aria-checked', 'mixed');
  await expect(box('用户角色')).not.toBeChecked();
  control.pathErrors = new Map([['/api/v1/roles/other-role/menus', { message: '暂时无法保存' }]]);
  await save.click();
  await expect(page.getByText('配置维护员：暂时无法保存')).toBeVisible();
  expect(control.configs.get('reader-role').body.menuIds).toEqual(['page:docs','menu:daily-menu']);
  expect(control.configs.get('reader-role').body.description).toBe('查看业务数据');
  await expect(box('用户角色', '配置维护员')).toBeChecked();
  control.pathErrors.clear();
  const start = control.requests.length;
  await save.click();
  await expect(save).toBeDisabled();
  expect(control.requests.slice(start).filter(item => item.path?.endsWith('/menus') && item.method === 'PUT').map(item => item.path)).toEqual(['/api/v1/roles/other-role/menus']);
  await page.reload();
  await expect(box('接口管理')).toBeChecked();
  await expect(box('用户角色', '配置维护员')).toBeChecked();
  control.configs.get('reader-role').version++;
  await box('用户角色').check();
  await save.click();
  await expect(page.getByText(/角色已更新，请刷新后重试/).first()).toBeVisible();
  expect(control.configs.get('reader-role').body.menuIds).toEqual(['page:docs','menu:daily-menu']);
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.getByRole('button', { name: '继续编辑' }).click();
  await expect(box('用户角色')).toBeChecked();
});

test('筛选只批量修改匹配菜单，目录折叠保留选择，窄屏固定菜单列', async ({ page }) => {
  const control = await setup(page);
  control.systemItems = [
    { id: 'group:admin', name: '权限管理' },
    { id: 'page:menu-permissions', name: '菜单权限', page: 'menu-permissions', parentId: 'group:admin' },
    { id: 'page:agent', name: 'AI 助手', page: 'agent', hidden: true },
  ];
  for (let i = 0; i < 10; i++) {
    const id = 'role-' + i;
    control.configs.set(id, { id, kind: 'role', name: '角色' + i, version: 1, body: { menuIds: [] } });
  }
  control.permissionMenus.push(...Array.from({ length: 35 }, (_, i) => ({ id: 'menu:report-' + i, name: '报表' + i, parentId: 'group:dynamic' })));
  await page.goto('/#menu-permissions');
  const box = name => page.getByRole('checkbox', { name: name + '：业务查看员', exact: true });
  const search = page.getByRole('searchbox', { name: '查找菜单' });
  await box('接口管理').check();
  await search.fill('用户');
  await box('全选').check();
  await search.clear();
  await expect(box('全选')).toHaveAttribute('aria-checked', 'mixed');
  await expect(box('接口管理')).toBeChecked();
  await expect(box('角色管理')).not.toBeChecked();
  await page.getByRole('button', { name: '收起权限管理' }).click();
  await expect(box('用户角色')).toHaveCount(0);
  await page.getByRole('button', { name: '展开权限管理' }).click();
  await expect(box('用户角色')).toBeChecked();
  await page.getByRole('button', { name: '保存权限' }).click();
  await expect.poll(() => control.configs.get('reader-role').body.menuIds).toEqual(['page:users','page:user-roles','page:docs']);
  await page.setViewportSize({ width: 390, height: 720 });
  await expect(page.locator('.app-header').getByRole('button', { name: '打开 AI 助手' })).toBeInViewport();
  const body = page.locator('.menu-permission-matrix .ant-table-body');
  await expect.poll(() => body.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth > el.clientWidth)).toBe(true);
  const first = body.locator('tr[data-row-key] td').first();
  const left = (await first.boundingBox()).x;
  await body.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await expect.poll(async () => Math.abs((await first.boundingBox()).x - left)).toBeLessThan(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('动态目录继承授权，取消单个子项保留其他授权，不提交系统分组', async ({ page }) => {
  const control = await setup(page);
  control.configs.get('reader-role').body.menuIds = ['menu:folder'];
  control.permissionMenus.push(
    { id: 'menu:folder', name: '月报', parentId: 'menu:group:resources' },
    { id: 'menu:a', name: '月报甲', parentId: 'menu:folder' },
    { id: 'menu:b', name: '月报乙', parentId: 'menu:folder' },
  );
  await page.goto('/#menu-permissions');
  const box = name => page.getByRole('checkbox', { name: name + '：业务查看员', exact: true });
  await expect(box('月报甲')).toBeChecked();
  await box('月报甲').uncheck();
  await expect(box('月报')).toHaveAttribute('aria-checked', 'mixed');
  await expect(box('月报乙')).toBeChecked();
  await page.getByRole('button', { name: '保存权限' }).click();
  await expect.poll(() => control.configs.get('reader-role').body.menuIds).toEqual(['menu:b']);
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
