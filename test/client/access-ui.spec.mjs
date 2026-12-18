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

test('首次登录菜单加载失败可重试，成功后不再读取权限', async ({ page }) => {
  const control = await setup(page);
  control.pathErrors = new Map([['/api/v1/auth/me', { status: 502, message: '连接失败' }]]);
  await page.goto('/#users');
  await expect(page.getByText('暂时无法加载登录信息')).toBeVisible();
  expect(control.requests.some(r => r.path === '/api/v1/users')).toBe(false);
  control.pathErrors.clear();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: '业务用户' })).toBeVisible();
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect.poll(() => control.requests.filter(r => r.path === '/api/v1/users').length).toBe(2);
  expect(control.requests.filter(r => r.path === '/api/v1/auth/me')).toHaveLength(2);
});

test('保存菜单权限不重载已打开的页面，重新登录才更新权限', async ({ page }) => {
  const control = await setup(page);
  await page.goto('/#users');
  await expect(page.getByRole('row').filter({ hasText: '业务用户' })).toBeVisible();
  await page.getByRole('menuitem', { name: '菜单权限', exact: true }).click();
  await page.getByRole('button', { name: '全部展开' }).click();
  await page.getByRole('checkbox', { name: '接口管理：业务查看员', exact: true }).check();
  const count = () => control.requests.filter(r => r.path === '/api/v1/users').length;
  const initial = count();
  control.user.authzRevision = 'changed';
  control.pathErrors = new Map([['/api/v1/users', { message: '中转连接暂不可用' }]]);
  await page.getByRole('button', { name: '保存权限' }).click();
  await expect(page.getByText('菜单权限已保存')).toBeVisible();
  expect(control.requests.filter(r => r.path === '/api/v1/permission-menus')).toHaveLength(1);
  expect(control.requests.filter(r => r.path === '/api/v1/auth/me')).toHaveLength(1);
  await expect(page.getByRole('button', { name: '刷新权限和菜单' })).toHaveCount(0);
  expect(count()).toBe(initial);
  control.pathErrors.clear();
  await page.getByRole('menuitem', { name: '用户管理', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: '业务用户' })).toBeVisible();
  expect(count()).toBe(initial);
  control.user.permissions = ['data.read'];
  control.user.menuIds = ['page:data'];
  await expect(page.getByRole('menuitem', { name: '用户管理', exact: true })).toBeVisible();
  await page.locator('.user-button').hover();
  await page.getByRole('menuitem', { name: /退出登录$/ }).click();
  await page.getByLabel('账号或手机号', { exact: true }).fill('admin');
  await page.getByLabel('密码', { exact: true }).fill('test-only');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect.poll(() => control.requests.filter(r => r.path === '/api/v1/auth/me').length).toBe(2);
  await expect(page.getByRole('menuitem', { name: '用户管理', exact: true })).toHaveCount(0);
});

test('用户加载失败时可原位重试，刷新失败不误报空表', async ({ page }) => {
  const control = await setup(page);
  control.pathErrors = new Map([['/api/v1/users', { message: '中转连接暂不可用' }]]);
  await page.goto('/#users');
  await expect(page.getByText('用户列表加载失败')).toBeVisible();
  control.pathErrors.clear();
  await page.locator('.workspace-table').getByRole('button', { name: '重试' }).click();
  const row = page.getByRole('row').filter({ hasText: '业务用户' });
  await expect(row).toBeVisible();
  control.pathErrors.set('/api/v1/users', { message: '刷新连接失败' });
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.getByText('刷新连接失败')).toBeVisible();
  await expect(row).toBeVisible();
});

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
  control.configs.set('role:administrator', { id: 'role:administrator', kind: 'role', name: '系统管理员', version: 1, body: { menuIds: [] } });
  await page.goto('/#menu-permissions');
  await page.getByRole('button', { name: '全部展开' }).click();
  const box = (name, role = '业务查看员') => page.getByRole('checkbox', { name: name + '：' + role, exact: true });
  const save = page.getByRole('button', { name: '保存权限' });
  await expect(page.getByRole('columnheader').filter({ hasText: '配置维护员' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: '选择角色' })).toHaveCount(0);
  await expect(box('权限管理', '系统管理员')).toBeDisabled();
  await expect(box('接口管理', '系统管理员')).toBeChecked();
  await box('资源中心').check();
  await expect(box('接口管理')).toBeChecked();
  await box('权益日常明细').check();
  await box('用户角色', '配置维护员').check();
  await expect(box('权限管理', '配置维护员')).toHaveAttribute('aria-checked', 'mixed');
  await expect(box('用户角色')).not.toBeChecked();
  control.pathErrors = new Map([['/api/v1/roles/other-role/menus', { message: '暂时无法保存' }]]);
  await save.click();
  await expect(page.getByText('配置维护员：暂时无法保存')).toBeVisible();
  expect(control.configs.get('reader-role').body.menuIds.slice().sort()).toEqual(['menu:daily-menu','page:docs']);
  expect(control.configs.get('reader-role').body.description).toBe('查看业务数据');
  await expect(box('用户角色', '配置维护员')).toBeChecked();
  control.pathErrors.clear();
  const start = control.requests.length;
  await save.click();
  await expect(save).toBeDisabled();
  expect(control.requests.slice(start).filter(item => item.path?.endsWith('/menus') && item.method === 'PUT').map(item => item.path)).toEqual(['/api/v1/roles/other-role/menus']);
  await page.reload();
  await page.getByRole('button', { name: '全部展开' }).click();
  await expect(box('接口管理')).toBeChecked();
  await expect(box('用户角色', '配置维护员')).toBeChecked();
  control.configs.get('reader-role').version++;
  await box('用户角色').check();
  await save.click();
  await expect(page.getByText(/角色已更新，请刷新后重试/).first()).toBeVisible();
  expect(control.configs.get('reader-role').body.menuIds.slice().sort()).toEqual(['menu:daily-menu','page:docs']);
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
  await page.getByRole('button', { name: '全部展开' }).click();
  const box = name => page.getByRole('checkbox', { name: name + '：业务查看员', exact: true });
  const search = page.getByRole('searchbox', { name: '查找菜单' });
  await box('接口管理').check();
  await search.fill('用户');
  await box('全选').check();
  await search.clear();
  await page.getByRole('button', { name: '全部展开' }).click();
  await expect(box('全选')).toHaveAttribute('aria-checked', 'mixed');
  await expect(box('接口管理')).toBeChecked();
  await expect(box('角色管理')).not.toBeChecked();
  await page.getByRole('button', { name: '收起权限管理' }).click();
  await expect(box('用户角色')).toHaveCount(0);
  await page.getByRole('button', { name: '展开权限管理' }).click();
  await expect(box('用户角色')).toBeChecked();
  await page.getByRole('button', { name: '保存权限' }).click();
  await expect.poll(() => control.configs.get('reader-role').body.menuIds.slice().sort()).toEqual(['page:docs','page:user-roles','page:users']);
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
  await page.getByRole('button', { name: '全部展开' }).click();
  const box = name => page.getByRole('checkbox', { name: name + '：业务查看员', exact: true });
  await expect(box('月报甲')).toBeChecked();
  await box('月报甲').uncheck();
  await expect(box('月报')).toHaveAttribute('aria-checked', 'mixed');
  await expect(box('月报乙')).toBeChecked();
  await page.getByRole('button', { name: '保存权限' }).click();
  await expect.poll(() => control.configs.get('reader-role').body.menuIds).toEqual(['menu:b']);
});

test('explicit menu scope hides entries and refuses direct routes on next session', async ({ page }) => {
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
  await expect(page.getByRole('menuitem',{name:'用户角色',exact:true})).toBeVisible();
  await page.reload();
  await expect(page.locator('.keep-alive-page:visible').getByText('无权访问此页面')).toBeVisible();
  await expect(page.getByRole('menuitem',{name:'用户角色',exact:true})).toHaveCount(0);
});

test('新增角色只写一次，不重读权限和后台列表，手动刷新失败保留角色', async ({ page }) => {
  const control = await setup(page);
  await page.goto('/#users');
  await expect(page.getByRole('row').filter({ hasText: '业务用户' })).toBeVisible();
  await page.getByRole('menuitem', { name: '角色管理', exact: true }).click();
  await expect(page.getByText('业务查看员', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '新增角色' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('角色名称', { exact: true }).fill('新增测试角色');
  control.user.authzRevision = 'changed';
  control.pathErrors = new Map(['/api/v1/configs', '/api/v1/users'].map(path => [path, { status: 502, message: '中转连接失败' }]));
  const before = control.requests.length;
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('配置已保存')).toBeVisible();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: '新增测试角色' });
  await expect(row).toBeVisible();
  expect(control.requests.slice(before).filter(r => r.path?.startsWith('/api/v1/configs') || r.path === '/api/v1/users').map(r => r.method)).toEqual(['PUT']);
  expect(control.requests.filter(r => r.path === '/api/v1/auth/me')).toHaveLength(1);
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.getByText('中转连接失败')).toHaveCount(1);
  await expect(row).toBeVisible();
  control.pathErrors.set('/api/v1/configs', { status: 403, message: '无权访问' });
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.getByText('角色列表加载失败')).toBeVisible();
  await expect(row).toHaveCount(0);
  control.pathErrors.clear();
  await page.locator('.workspace-table').getByRole('button', { name: '重试' }).click();
  await expect(row).toBeVisible();
});

for (const [route, title] of [['menu-permissions','菜单权限'], ['user-roles','用户角色']]) {
  test(title + '读取失败不显示空数据，可原位重试', async ({ page }) => {
    const control = await setup(page);
    control.pathErrors = new Map([['/api/v1/configs', { status: 502, message: '中转失败' }]]);
    await page.goto('/#' + route);
    await expect(page.getByText(title + '加载失败')).toBeVisible();
    await expect(page.getByText('暂无角色，请先在角色管理中创建')).toHaveCount(0);
    control.pathErrors.clear();
    await page.locator('.workspace-table').getByRole('button', { name: '重试' }).click();
    await expect(page.getByRole('columnheader').filter({ hasText: '业务查看员' }).first()).toBeVisible();
  });
}

test('用户管理和菜单权限长文本单行省略且仍可勾选', async ({ page }) => {
  const control = await setup(page);
  const name = '[O01]预存话费活动办理清单' + '超长名称'.repeat(12);
  control.users[1].company = name;
  control.permissionMenus.at(-1).name = name;
  const check = async cell => {
    await expect(cell).toBeVisible();
    await expect(cell).toHaveCSS('white-space', 'nowrap');
    await expect(cell).toHaveCSS('text-overflow', 'ellipsis');
    await expect(cell).toHaveAttribute('title',name);
    expect(await cell.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  };
  await page.goto('/#users');
  await check(page.getByRole('cell',{name,exact:true}));
  await page.goto('/#menu-permissions');
  const label = page.locator('.menu-permission-name').getByText(name,{exact:true});
  await check(label);
  await page.setViewportSize({width:390,height:720});
  await check(label);
  const box = page.getByRole('checkbox',{name:name+'：业务查看员', exact:true});
  await box.check();
  await expect(box).toBeChecked();
});
