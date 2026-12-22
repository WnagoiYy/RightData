import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('管理员在内容区设置报表分类，按编号搜索资源', async ({ page }) => {
  const c = await installNativeMock(page);
  const fixed = { D: 'screen', T: 'h5', K: 'dashboard', R: 'report' };
  const items = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', prefix => ({
    prefix, kind: fixed[prefix] || 'report', name: fixed[prefix] || '', assigned: 0, next: prefix + '01',
  }));
  c.configs.get('daily-menu').body.resourceCode = 'A01';
  c.requestHandlers = new Map([
    ['/api/v1/resource-series', ({method,body}) => {
      if (method === 'POST') {
        expect(body).toEqual({prefix:'A',name:'航空',originalName:''});
        items[0].name = body.name;
        return {};
      }
      return {items};
    }],
    ['/api/v1/report-series', () => ({items:items.filter(i => i.kind === 'report' && i.name)})],
  ]);
  await page.goto('/#overview');
  await page.getByText('平台管理',{exact:true}).click();
  await page.getByText('资源编号',{exact:true}).click();
  await expect(page).toHaveURL(/#resource-series$/);
  const table = page.locator('.keep-alive-page:visible .rd-config-table');
  await expect(table.locator('tr[data-row-key]')).toHaveCount(26);
  await expect(table.getByText('固定',{exact:true})).toHaveCount(4);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const row = table.locator('tr[data-row-key="A"]');
  await row.getByRole('button').click();
  await row.getByLabel('分类名称').fill('航空');
  await row.getByLabel('分类名称').press('Enter');
  await expect(row).toContainText('航空');
  await page.goto('/#reports');
  await page.getByRole('button',{name:'新增报表'}).click();
  await page.getByLabel('编号系列').click();
  await page.locator('.ant-select-item-option').filter({hasText:'A · 航空'}).click();
  await expect(page.getByText('预计 A01')).toBeVisible();
  await page.reload();
  await page.getByLabel('搜索资源',{exact:true}).click();
  await page.getByLabel('资源编号或名称').fill('a01');
  await expect(page.getByRole('dialog')).toContainText('[A01] 权益日常明细');
  await page.getByLabel('资源编号或名称').press('Enter');
  await expect(page).toHaveURL(/#resource(%3A|:)daily-menu$/);
});

test('普通用户无法通过地址打开平台管理页面', async ({page}) => {
  await installNativeMock(page,{permissions:['config.write','config.read']});
  for (const key of ['resource-series','collaboration-settings']) {
    await page.goto('/#'+key);
    await expect(page.locator('.keep-alive-page:visible')).toContainText('无权访问此页面');
    await expect(page.getByText('平台管理')).toHaveCount(0);
  }
});

test('编号菜单隐藏图标并缩小名称，超长时省略并悬停显示全名', async ({ page }) => {
  const control = await installNativeMock(page);
  const menu = control.configs.get('daily-menu');
  menu.name = '本省外渠办理客户数日报表';
  menu.body.resourceCode = 'E01';
  const long = control.configs.get('board-menu');
  long.name = '本省电渠办理客户数每日统计明细及当月累计新增和退订客户数汇总看板';
  long.body.resourceCode = 'K02';
  const folder = control.configs.get('screen-menu');
  folder.name = '电渠报表';
  folder.body = { enabled: true, parentId: '', order: 2 };
  long.body.parentId = folder.id;
  control.configs.set('child-menu', { ...menu, id: 'child-menu', name: '本省电渠办理客户数日统计', body: { ...menu.body, resourceCode: 'E02', parentId: folder.id } });
  await page.goto('/#overview');
  const sidebar = page.locator('.app-sider');
  const item = code => sidebar.locator('.ant-menu-item').filter({hasText:code});
  const first = item('[E01]');
  await expect(first).toBeVisible();
  await expect(first.locator('.side-menu-icon')).toHaveCount(0);
  await expect(item('权益日报').locator('.side-menu-icon')).toBeVisible();
  const fit = first.locator('.side-menu-label');
  await expect.poll(() => fit.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const size = await first.locator('.side-menu-name').evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().width / el.textContent.trim().length;
  });
  expect(size).toBeLessThan(13);
  expect(size).toBeGreaterThanOrEqual(9.99);
  const group = sidebar.locator('.ant-menu-submenu-title').filter({hasText:folder.name});
  if (!await item('[K02]').isVisible()) await group.click();
  await expect(item('[E02]').locator('.side-menu-icon')).toHaveCount(0);
  await expect(item('[E02]').locator('.side-menu-name')).toBeVisible();
  await sidebar.screenshot({path:'../test/results/sidebar-fit.png', animations:'disabled'});
  const clipped = item('[K02]').locator('.side-menu-label > span');
  await expect(clipped).toHaveCSS('font-size','10px');
  await expect(clipped).toHaveCSS('text-overflow','ellipsis');
  await clipped.hover();
  await expect(page.getByRole('tooltip')).toHaveText('[K02] ' + long.name);
  await page.mouse.move(300, 10);
  await page.getByRole('button',{name:'收起菜单'}).click();
  await expect(first.locator('.side-menu-code')).toBeVisible();
  await expect(first.locator('.side-menu-name')).toBeHidden();
  await expect(first.locator('.ant-menu-title-content')).toHaveCSS('opacity', '1');
  await first.click();
  await expect(page).toHaveURL(/#resource(%3A|:)daily-menu$/);
});
