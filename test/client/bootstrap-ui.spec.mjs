import { expect, test } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';
test.use({ actionTimeout: 10000 });

const fields = { displayName: ['姓名','张晓'], phone: ['手机号','13912345678'], email: ['邮箱','zhangxiao@example.test'], company: ['公司','贵州权益'], department: ['部门','数据部'], section: ['科室/组','业务科'], position: ['岗位','主管'] };
const profile = Object.fromEntries(Object.entries(fields).map(([key,[,value]]) => [key,value]));
function systemConfig(id,name,body) { return {id,kind:'menu',name,version:1,body:{system:true,enabled:true,permissions:[],roleIds:[],order:0,...body},updatedAt:'2026-10-23T00:00:00Z'}; }

test('完整用户资料创建、回读和局部清空不覆盖其他授权', async ({page}) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const control = await installNativeMock(page);
  control.users=[control.user];
  control.configs.set('role:viewer',{id:'role:viewer',kind:'role',name:'查看员',version:1,body:{enabled:true,permissions:[]}});
  await page.goto('/#users');
  await expect(page.getByRole('columnheader', { name: '账号', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '角色', exact: true })).toHaveCount(0);
  const userListReads = () => control.requests.filter(item => item.path === '/api/v1/users' && item.method === 'GET');
  expect(userListReads()).toHaveLength(1);
  await page.getByRole('button',{name:/新建用户/}).click();
  const drawer = page.getByRole('dialog',{name:'新建用户'});
  await expect(drawer.getByLabel('岗位',{exact:true})).toHaveValue('员工');
  await drawer.getByRole('button',{name:'保存',exact:true}).click();
  await expect(drawer.locator('.ant-form-item-explain-error').first()).toBeVisible();
  expect(control.requests.some(item => item.path === '/api/v1/users' && item.method === 'POST')).toBe(false);
  await drawer.getByLabel('账号',{exact:true}).fill('zhangxiao');
  await drawer.getByLabel('初始密码',{exact:true}).fill('Test-User-Password-2026');
  
  for (const [label,value] of Object.values(fields)) await drawer.getByLabel(label,{exact:true}).fill(value);
  await expect(drawer.getByLabel('角色',{exact:true})).toHaveCount(0);
  await drawer.getByRole('button',{name:'保存',exact:true}).click();
  await expect(drawer).not.toBeVisible();
  const created = control.users.find(user=>user.id==='created-user');
  expect(created).toMatchObject(profile);
  expect(control.requests.find(item => item.path === '/api/v1/users' && item.method === 'POST').body).not.toHaveProperty('roleIds');
  expect(userListReads()).toHaveLength(2);
  const row=page.getByRole('row').filter({has:page.getByRole('cell',{name:'zhangxiao',exact:true})});
  await expect(row).toContainText('张晓');
  for (const value of [profile.department,profile.section,profile.phone,profile.email,profile.position]) await expect(row.getByRole('cell',{name:value,exact:true})).toBeVisible();
  await row.getByRole('button',{name:'编辑',exact:true}).click();
  const edit=page.getByRole('dialog',{name:'编辑用户'});
  await expect(edit.getByLabel('手机号',{exact:true})).toHaveValue(profile.phone);
  await expect(edit.getByLabel('角色',{exact:true})).toHaveCount(0);
  
  for (const [label,value] of Object.values(fields)) await expect(edit.getByLabel(label,{exact:true})).toHaveValue(value);
  created.roleIds=['role:concurrently-assigned'];
  await edit.getByLabel('手机号',{exact:true}).fill('');
  await edit.getByLabel('岗位',{exact:true}).fill('经理');
  await page.screenshot({path:'../test/results/bootstrap-profile-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:'../test/results/bootstrap-profile-mobile.png',fullPage:true});
  await edit.getByRole('button',{name:'保存',exact:true}).click();
  await expect(edit).not.toBeVisible();
  const patch=control.requests.findLast(item=>item.path==='/api/v1/users/created-user'&&item.method==='PATCH');
  expect(patch.body).toEqual({phone:'',position:'经理'});
  expect(created.roleIds).toEqual(['role:concurrently-assigned']);
  expect(created.company).toBe(profile.company);
  expect(userListReads()).toHaveLength(3);
  expect(control.requests.some(item => item.path === '/api/v1/configs?kind=role')).toBe(false);
  const editButton = row.getByRole('button',{name:'编辑',exact:true});
  await expect(editButton).toBeInViewport();
  expect(pageErrors).toEqual([]);
});

test('个人资料兼容旧姓名并仅提交资料字段',async({page})=>{
  const control=await installNativeMock(page,{permissions:['data.read']});
  Object.assign(control.user,{displayName:'旧姓名',department:'数据部'});
  await page.goto('/#overview');
  await page.getByRole('button',{name:/旧姓名/}).hover();
  await page.getByRole('menuitem',{name:/个人资料/}).click();
  const drawer=page.getByRole('dialog',{name:'个人资料'});
  await expect(drawer.getByLabel('姓名',{exact:true})).toHaveValue('旧姓名');
  await expect(drawer.getByLabel('角色',{exact:true})).toHaveCount(0);
  await expect(drawer.getByText('账号授权',{exact:true})).toHaveCount(0);
  await drawer.getByLabel('姓名',{exact:true}).fill('新姓名');
  await drawer.getByRole('button',{name:'保存',exact:true}).click();
  await expect(page.getByRole('button',{name:/新姓名/})).toBeVisible();
  expect(control.requests.findLast(item=>item.method==='PATCH').body).toEqual({displayName:'新姓名'});
});

test('系统菜单名称与分组驱动导航，空授权不回退，隐藏菜单保留资源访问',async({page})=>{
  const control=await installNativeMock(page);
  control.systemNavigation=true;
  for(const item of [systemConfig('group:home','工作区',{}),systemConfig('group:config','业务配置',{}),systemConfig('page:overview','运行总览',{page:'overview',parentId:'group:home'}),systemConfig('page:data','订单查询',{page:'data',parentId:'group:config'})])control.configs.set(item.id,item);
  control.configs.get('screen-menu').body.hidden=true;
  await page.goto('/#data');
  await expect(page.getByRole('menuitem',{name:'订单查询',exact:true})).toBeVisible();
  await expect(page.getByRole('menuitem',{name:/业务配置/})).toBeVisible();
  await expect(page.getByRole('menuitem',{name:'权益数据大屏',exact:true})).toHaveCount(0);
  await expect(page.getByRole('menuitem',{name:'用户管理',exact:true})).toHaveCount(0);
  control.configs.get('page:data').name='销售查询';
  control.configs.get('page:data').body.parentId='group:home';
  await page.getByRole('button', { name: '刷新权限和菜单', exact: true }).click();
  await expect(page.getByRole('menuitem',{name:'销售查询',exact:true})).toBeVisible();
  await expect(page.getByRole('menuitem',{name:'业务配置',exact:true})).toHaveCount(0);
  control.systemItems=[];
  control.user.authzRevision='revoked';
  await page.reload();
  await expect(page.getByText('无权访问此页面')).toBeVisible();
  await expect(page.getByRole('menuitem',{name:'运行总览',exact:true})).toHaveCount(0);
  await expect(page.getByRole('menuitem',{name:'销售查询',exact:true})).toHaveCount(0);
});

test('内置菜单仅编辑允许字段并清理旧权限字段，分组保持顶层',async({page})=>{
  const control=await installNativeMock(page);
  const group=systemConfig('group:config','应用配置',{});
  const item=systemConfig('page:screen-resources','大屏配置',{page:'screen-resources',parentId:'group:config',permissions:['config.write','config.read']});
  control.configs.set(group.id,group);control.configs.set(item.id,item);
  await page.goto('/#menus');
  const row=page.getByRole('row').filter({has:page.getByText('大屏配置',{exact:true})});
  await expect(row.getByRole('button',{name:'删除',exact:true})).toHaveCount(0);
  await row.getByRole('button',{name:'编辑',exact:true}).click();
  const drawer=page.getByRole('dialog');
  await expect(drawer.getByText('绑定资源',{exact:true})).toHaveCount(0);
  await expect(drawer.getByText('访问权限',{exact:true})).toHaveCount(0);
  await expect(drawer.getByRole('button',{name:'原始 JSON'})).toHaveCount(0);

  await drawer.getByLabel('菜单名称').fill('展示配置');
  await drawer.getByRole('button',{name:'保存',exact:true}).click();
  await expect.poll(()=>control.configs.get(item.id).name).toBe('展示配置');
  const { permissions: _legacyPermissions, ...expectedBody } = item.body;
  expect(control.configs.get(item.id).body).toEqual(expectedBody);
  await drawer.getByRole('button',{name:'取消',exact:true}).click();
  await page.locator('.rd-config-name-button').filter({hasText:'应用配置'}).click();
  await expect(page.getByRole('dialog').getByLabel('上级菜单')).toBeDisabled();
});

test('数据大屏自动打开默认项，切换释放旧容器，停用回退和空列表清理',async({page})=>{
  const control=await installNativeMock(page);
  // The real embedded packages and bridge are covered by the live integration and screen safety suite.
  for(const [version] of control.screenEntries)control.screenEntries.set(version,'<!doctype html><html><body><main>大屏内容</main></body></html>');
  control.configs.set('system:screen-default',{id:'system:screen-default',kind:'settings',version:1,body:{screenId:'secondary-screen'}});
  await page.goto('/#screens');
  await expect.poll(()=>control.screenPrepares.at(-1)?.resourceId).toBe('secondary-screen');
  const previous=control.screenPrepares.at(-1).result.baseUrl;
  await page.getByRole('button',{name:'切换大屏'}).click();
  await page.getByRole('menuitem',{name:'权益数据大屏',exact:true}).click();
  await expect.poll(()=>control.screenPrepares.at(-1)?.resourceId).toBe('daily-screen');
  await expect.poll(()=>control.screenReleases).toContain(previous);
  control.configs.get('daily-screen').body.enabled=false;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect.poll(()=>control.screenPrepares.at(-1)?.resourceId).toBe('secondary-screen');
  const fallback=control.screenPrepares.at(-1).result.baseUrl;
  control.configs.get('secondary-screen').body.enabled=false;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('暂无可访问的大屏')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect.poll(()=>control.screenReleases).toContain(fallback);
});

test('配置默认项冲突后刷新版本，重进数据大屏采用已保存选择',async({page})=>{
  const control=await installNativeMock(page);
  for(const [version] of control.screenEntries)control.screenEntries.set(version,'<!doctype html><html><body>大屏内容</body></html>');
  await page.goto('/#screen-resources');
  await page.locator('.rd-config-name-button').filter({hasText:'权益数据大屏'}).click();
  const button=page.getByRole('button',{name:'设为默认',exact:true});
  await expect(button).toBeEnabled();
  control.configs.set('system:screen-default',{id:'system:screen-default',kind:'settings',version:1,body:{screenId:'secondary-screen'}});
  await button.click();
  await expect(page.getByText('默认大屏已更新，请核对后重试')).toBeVisible();
  await expect(button).toHaveAttribute('aria-busy','false');
  await button.click();
  await expect(page.getByRole('button',{name:'当前默认大屏'})).toBeDisabled();
  const updates=control.requests.filter(item=>item.path==='/api/v1/screens/default');
  expect(updates.map(item=>item.body.version)).toEqual([0,1]);
  expect(updates.every(item=>!!item.idempotencyKey)).toBe(true);
  await page.goto('/#screens');
  await expect.poll(()=>control.screenPrepares.at(-1)?.preview).toBe(false);
  await expect.poll(()=>control.screenPrepares.at(-1)?.resourceId).toBe('daily-screen');
  await expect(page.getByRole('button',{name:'设为默认'})).toHaveCount(0);
});

test('权限目录提供完整分组名称，受限管理员不依赖可见导航，全选不提交分组',async({page})=>{
  const control=await installNativeMock(page,{permissions:['users.manage']});
  control.user.menuIds=['page:menu-permissions'];
  control.systemItems=[{id:'group:admin',name:'权限管理',system:true},{id:'page:menu-permissions',page:'menu-permissions',parentId:'group:admin',name:'菜单权限',system:true}];
  control.configs.set('role:limited',{id:'role:limited',kind:'role',name:'测试角色',version:1,body:{permissions:[],menuIds:[]}});
  control.permissionGroups=[{id:'group:config',name:'资料与展示',parentId:'',permissions:[]}];
  control.permissionMenus=[{id:'page:screen-resources',name:'大屏配置',parentId:'group:config',permissions:['config.write','config.read']}];
  await page.goto('/#menu-permissions');
  await expect(page.locator('.menu-permission-matrix')).toContainText('资料与展示');
  await expect(page.locator('.side-menu')).not.toContainText('资料与展示');
  await page.getByRole('checkbox',{name:'全选：测试角色',exact:true}).click();
  await page.getByRole('button',{name:/保存权限/}).click();
  await expect.poll(()=>control.configs.get('role:limited').body.menuIds).toEqual(['page:screen-resources']);
});

test('旧服务menus权限响应保持本地菜单兼容',async({page})=>{
  const control=await installNativeMock(page,{permissions:['users.manage']});
  control.user.menuIds=['page:users'];
  control.pathErrors=new Map([['/api/v1/menus',{status:403,code:'forbidden',message:'没有资源权限'}]]);
  await page.goto('/#users');
  await expect(page.getByRole('button',{name:/新建用户/})).toBeVisible();
  await expect(page.getByRole('menuitem',{name:'用户管理',exact:true})).toBeVisible();
  await expect(page.getByText('系统概览',{exact:true})).toHaveCount(0);
});


