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
