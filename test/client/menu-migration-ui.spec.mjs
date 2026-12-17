import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('隐藏大屏入口不出现在菜单管理列表和搜索结果', async ({ page }) => {
  const control = await installNativeMock(page);
  control.configs.get('screen-menu').body.hidden = true;
  await page.goto('/#menus');
  await expect(page.getByRole('button', { name: '权益日常明细', exact: true })).toBeVisible();
  const workspace = page.locator('.keep-alive-page:not([hidden])');
  await expect(workspace.getByRole('button', { name: '权益数据大屏', exact: true })).toHaveCount(0);
  await workspace.getByLabel('搜索名称或标识').fill('screen-menu');
  await expect(workspace.getByText('暂无配置', { exact: true })).toBeVisible();
  expect(control.configs.get('screen-menu').body).toMatchObject({ hidden: true, resourceId: 'daily-screen' });
});

test('新增一级目录和二级资源菜单，表单保持同行并阻止循环选择', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#menus');
  await page.getByRole('button', { name: '新增一级菜单', exact: true }).click();
  const modal = page.getByRole('dialog');
  await modal.getByLabel('菜单名称', { exact: true }).fill('经营分析');
  await modal.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => [...control.configs.values()].find(item => item.name === '经营分析')?.version).toBe(1);
  const directory = [...control.configs.values()].find(item => item.name === '经营分析');
  expect(directory.body.parentId).toBe('');
  expect(directory.body.resourceId).toBe('');
  await page.getByRole('button', { name: '留在当前页' }).click();
  const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: '经营分析', exact: true }) });
  await row.getByRole('button', { name: '添加子菜单', exact: true }).click();
  await modal.getByLabel('菜单名称', { exact: true }).fill('销售明细');
  const parent = modal.locator('.rd-config-field').filter({ hasText: '上级菜单' });
  await expect(parent).toContainText('经营分析');
  await parent.locator('.ant-select').click();
  await expect(page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)')).not.toContainText('权益日常明细');
  await modal.getByLabel('菜单名称', { exact: true }).click();
  control.configs.set('new-report', { ...control.configs.get('daily-report'), id: 'new-report', name: '新增明细', resourceCode: 'O01' });
  await modal.locator('.rd-config-field').filter({ hasText: '绑定资源' }).locator('.ant-select').click();
  await page.locator('.ant-cascader-menu-item-content').filter({hasText:/^报表$/}).click();
  await page.locator('.ant-cascader-menu-item-content').filter({hasText:'[O01]新增明细'}).click();
  const name = modal.getByLabel('菜单名称', { exact: true });
  await expect(name).toHaveValue('[O01]新增明细');
  await expect(name).not.toBeEditable();
  await modal.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => [...control.configs.values()].find(item => item.name === '[O01]新增明细')?.body.parentId).toBe(directory.id);
  await page.getByRole('button', { name: '留在当前页' }).click();
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  const editing = page.getByRole('dialog', { name: '编辑菜单', exact: true });
  await expect(editing.locator('.rd-config-field').filter({ hasText: '绑定资源' }).locator('.ant-select')).toHaveClass(/ant-select-disabled/);
  await editing.locator('.rd-config-field').filter({ hasText: '上级菜单' }).locator('.ant-select').click();
  const options = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
  await expect(options).not.toContainText('经营分析');
  await expect(options).not.toContainText('[O01]新增明细');
});

test('切换页面时隐藏菜单编辑框，返回后保留未保存的草稿', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#menus');
  await page.getByRole('button', { name: '新增一级菜单', exact: true }).click();
  const modal = page.getByRole('dialog');
  const name = modal.getByLabel('菜单名称', { exact: true });
  await name.fill('未提交的目录');
  await page.goto('/#users');
  await expect(modal).toHaveCount(0);
  await page.goto('/#menus');
  await expect(name).toHaveValue('未提交的目录');
  await modal.getByRole('button', { name: '取消', exact: true }).click();
  expect([...control.configs.values()].some(item => item.name === '未提交的目录')).toBe(false);
});

test('动态多级目录按顺序显示并自动展开当前资源祖先', async ({ page }) => {
  const control = await installNativeMock(page);
  const base = control.configs.get('daily-menu');
  control.configs.set('business', { ...base, id: 'business', name: '业务目录', body: { ...base.body, resourceId: '', resourceKind: '', parentId: '', order: 1 } });
  control.configs.set('region', { ...base, id: 'region', name: '区域分析', body: { ...base.body, resourceId: '', resourceKind: '', parentId: 'business', order: 1 } });
  base.body.parentId = 'region';
  await page.goto('/#resource:daily-menu');
  await expect(page.getByRole('menuitem', { name: /权益日常明细$/ })).toBeVisible();
  await expect(page.locator('.side-menu .ant-menu-submenu-open').filter({ hasText: '业务目录' }).first()).toBeVisible();
  await expect(page.locator('.side-menu .ant-menu-submenu-open').filter({ hasText: '区域分析' }).last()).toBeVisible();
});

test('菜单展开图标与名称同行，子菜单缩进且停用资源有明确状态', async ({ page }) => {
  const control = await installNativeMock(page);
  const base = control.configs.get('daily-menu');
  control.configs.set('business', { ...base, id: 'business', name: '测试菜单', body: { enabled: true, resourceId: '', resourceKind: '', parentId: '', order: 0 } });
  base.name = '新建菜单'; base.body.parentId = 'business';
  control.configs.get('daily-report').body.enabled = false;
  await page.goto('/#menus');
  const parent = page.getByRole('row').filter({ has: page.getByRole('button', { name: '测试菜单', exact: true }) });
  const child = page.getByRole('row').filter({ has: page.getByRole('button', { name: '新建菜单', exact: true }) });
  await expect(child).toBeVisible();
  await expect(child.getByText('资源已停用', { exact: true })).toBeVisible();
  for (const width of [1440, 980]) {
    await page.setViewportSize({ width, height: 900 });
    const icon = await parent.locator('.ant-table-row-expand-icon').boundingBox();
    const name = await parent.locator('.rd-config-name-button').boundingBox();
    const nested = await child.locator('.rd-config-name-button').boundingBox();
    expect(Math.abs(icon.y + icon.height / 2 - name.y - name.height / 2)).toBeLessThan(5);
    expect(name.x).toBeGreaterThan(icon.x);
    expect(nested.x - name.x).toBeGreaterThanOrEqual(23);
    await page.screenshot({ path: `../test/results/menu-hierarchy-${width}.png` });
  }
  await parent.locator('.ant-table-row-expand-icon').click();
  await expect(child).toHaveCount(0);
  await parent.locator('.ant-table-row-expand-icon').click();
  await child.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('dialog');
  await expect(editor.getByText('访问权限', { exact: true })).toHaveCount(0);
  await expect(editor.getByText('绑定资源已停用，此菜单暂不显示在侧栏')).toBeVisible();
  await expect(editor.locator('.rd-config-field').filter({ hasText: '绑定资源' })).toContainText('已停用');
});

test('所有资源和查询表单移除访问权限输入，保存清理旧权限字段', async ({ page }) => {
  const control = await installNativeMock(page);
  for (const [route, id] of [['reports', 'daily-report'], ['dashboards', 'daily-board'], ['bulletins', 'daily-bulletin'], ['screen-resources', 'daily-screen'], ['queries', 'daily-query']]) {
    await page.goto('/#' + route);
    await page.locator('.rd-config-name-button').filter({ hasText: control.configs.get(id).name }).click();
    await expect(page.getByText('访问权限', { exact: true })).toHaveCount(0);
    await expect(page.getByPlaceholder(/输入权限标识/)).toHaveCount(0);
  }
  control.configs.get('daily-menu').body.permissions = ['resources.read'];
  await page.goto('/#menus');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益日常明细' }).click();
  const editor = page.getByRole('dialog');
  await expect(editor.getByLabel('菜单名称', { exact: true })).not.toBeEditable();
  await editor.getByRole('spinbutton').fill('18');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => control.configs.get('daily-menu').body.order).toBe(18);
  expect(control.configs.get('daily-menu').name).toBe('权益日常明细');
  expect(control.configs.get('daily-menu').body).not.toHaveProperty('permissions');
});

test('动态菜单与系统菜单在同层统一排序并保留父子关系', async ({ page }) => {
  const control = await installNativeMock(page);
  control.systemItems = [
    { id: 'group:home', name: '数据工作台', order: 100, system: true },
    { id: 'page:overview', name: '系统概览', parentId: 'group:home', order: 10, page: 'overview', system: true },
    { id: 'page:screens', name: '数据大屏', parentId: 'group:home', order: 20, page: 'screens', system: true },
    { id: 'group:config', name: '应用配置', order: 300, system: true },
    { id: 'page:menus', name: '菜单管理', parentId: 'group:config', order: 20, page: 'menus', system: true },
  ];
  const base = control.configs.get('daily-menu');
  control.configs.set('business', { ...base, id: 'business', name: '经营分析', body: { ...base.body, resourceId: '', resourceKind: '', parentId: '', order: 0 } });
  base.body.parentId = 'business';
  control.configs.get('board-menu').body.parentId = 'group:config';
  control.configs.get('board-menu').body.order = 5;
  await page.goto('/#menus');
  await expect(page.getByRole('menuitem', { name: /经营分析$/ })).toBeVisible();
  const rootLabels = await page.locator('.side-menu > li > .ant-menu-title-content, .side-menu > li > .ant-menu-submenu-title > .ant-menu-title-content').allTextContents();
  expect(rootLabels).toEqual(expect.arrayContaining(['经营分析', '系统概览', '数据大屏']));
  expect(rootLabels.indexOf('经营分析')).toBeLessThan(rootLabels.indexOf('系统概览'));
  expect(rootLabels).not.toContain('数据工作台');
  const group = page.locator('.side-menu .ant-menu-submenu').filter({ has: page.locator('.ant-menu-submenu-title').filter({ hasText: /^应用配置$/ }) });
  const children = await group.locator('.ant-menu-item .ant-menu-title-content').allTextContents();
  expect(children).toEqual(['权益运营看板', '菜单管理']);
  await page.getByRole('menuitem', { name: /经营分析$/ }).click();
  await page.getByRole('menuitem', { name: /权益日常明细$/ }).click();
  await expect(page.getByRole('cell', { name: '贵阳', exact: true })).toBeVisible();
});


test('子菜单可同级拖动并连续编号，内置目录默认收起', async ({page}) => {
  const c = await installNativeMock(page);
  const base = c.configs.get('daily-menu');
  for (const [id, name, system, parentId] of [
    ['folder', '结算数据', false, ''], ['group:admin', '内置目录', true, ''],
    ['page:users', '内置页面', true, 'group:admin'],
  ]) c.configs.set(id, { ...base, id, name, body: { system, parentId, order: 10, enabled: true } });
  for (const id of ['daily-menu', 'board-menu']) Object.assign(c.configs.get(id).body, {parentId:'folder', order:0});
  const calls = [];
  c.requestHandlers = new Map([['/api/v1/menu-order', ({body}) => {
    calls.push(body);
    body.items.forEach(({id}, index) => { c.configs.get(id).body.order = index + 1; });
    return {};
  }]]);
  await page.goto('/#menus');
  const table = page.locator('.rd-config-table');
  const row = id => table.locator('tr[data-row-key="' + id + '"]');
  await expect(row('daily-menu')).toBeVisible();
  await expect(row('page:users')).toBeHidden();
  await page.getByRole('button',{name:'全部展开'}).click();
  await expect(row('page:users')).toBeVisible();
  await page.getByRole('button',{name:'全部收起'}).click();
  await expect(row('daily-menu')).toBeHidden();
  await page.getByRole('button',{name:'全部展开'}).click();
  await row('daily-menu').locator('.rd-menu-grip').dragTo(row('page:users'));
  expect(calls).toHaveLength(0);
  await row('daily-menu').locator('.rd-menu-grip').dragTo(row('board-menu'));
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]).toEqual({parentId:'folder',items:[{id:'daily-menu',version:1},{id:'board-menu',version:1}]});
  await expect(row('daily-menu').locator('td').nth(1)).toHaveText('1');
  await expect(row('board-menu').locator('td').nth(1)).toHaveText('2');
  await row('folder').getByRole('button',{name:'添加子菜单'}).click();
  await expect(page.getByRole('dialog').getByRole('spinbutton')).toHaveValue('3');
});

test('保存报表后前往菜单管理，新增后关闭编辑框并前往菜单权限', async ({page}) => {
  const c = await installNativeMock(page);
  c.configs.set('reader', { id:'reader',kind:'role',name:'查看员',version:1,body:{menuIds:[]} });
  c.permissionGroups = [{id:'group:admin',name:'内置目录',order:20}];
  c.permissionMenus = [
    {id:'page:users',name:'内置子项',parentId:'group:admin',order:1},
    {id:'menu:custom',name:'自建目录',parentId:'group:dynamic',order:10},
    {id:'menu:leaf',name:'自建明细',parentId:'menu:custom',order:1},
  ];
  await page.goto('/#reports');
  await page.getByRole('button',{name:'新增报表',exact:true}).click();
  const editor = page.getByRole('region',{name:'报表编辑'});
  for (const [label, text] of [['编号系列','R · 通用报表'],['数据库连接','权益业务库'],['数据表','权益明细']]) {
    await editor.getByLabel(label,{exact:true}).click();
    await page.locator('.ant-select-item-option-content:visible').filter({hasText:text}).click();
  }
  await expect(editor.getByLabel('报表名称')).toHaveValue('权益明细');
  await editor.getByRole('button',{name:'保存',exact:true}).click();
  await page.getByRole('button',{name:'前往菜单管理'}).click();
  await page.getByRole('button',{name:'新增一级菜单'}).click();
  const modal = page.getByRole('dialog',{name:'新增菜单'});
  await modal.getByLabel('菜单名称').fill('自建目录');
  await modal.getByRole('button',{name:'保存',exact:true}).click();
  await expect(modal).toBeHidden();
  await page.getByRole('button',{name:'前往菜单权限'}).click();
  await expect(page).toHaveURL(/#menu-permissions$/);
  const matrix = page.locator('.menu-permission-matrix');
  await expect(matrix.locator('tbody .ant-table-row td:first-child')).toHaveText(['自建目录','自建明细','内置目录']);
  await matrix.getByRole('button',{name:'全部展开'}).click();
  await expect(matrix.getByText('内置子项')).toBeVisible();
});
