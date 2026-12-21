import { expect, test } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';
import { fileURLToPath } from 'node:url';

test('在线网页滚动和跳转后左上角仍只有一个返回按钮', async ({ page }) => {
  await page.addInitScript({ path: fileURLToPath(new URL('../../client/src-tauri/src/online-link-navigation.js', import.meta.url)) });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<body style="height:3000px"><iframe srcdoc="frame"></iframe></body>' }));
  const back = page.getByRole('button', { name: '返回在线链接' });
  for (const path of ['first', 'second']) {
    await page.goto('https://example.invalid/' + path);
    await page.evaluate(() => window.scrollTo(0, 500));
    await expect(back).toBeVisible();
    expect(await back.boundingBox()).toMatchObject({ x: 12, y: 12 });
    await expect(page.frameLocator('iframe').getByRole('button')).toHaveCount(0);
  }
  const request = page.waitForRequest('https://rightdata.invalid/online-link-back');
  await back.click();
  await request;
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 980, height: 640 }]) {
  test(`访问大屏再切回在线链接保留四周留白 ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await installNativeMock(page);
    await page.goto('/#screens');
    await expect(page.locator('.rd-screen-gallery')).toBeVisible();
    await page.evaluate(() => { location.hash = '#online-links'; });
    const workspace = page.locator('.online-links-workspace');
    await expect(workspace.getByRole('button', { name: '新建链接', exact: true })).toBeVisible();
    await expect(page.locator('.app-content')).toHaveCSS('padding', '16px 20px');
    const content = await page.locator('.app-content').boundingBox();
    const toolbar = await workspace.locator('.toolbar').boundingBox();
    const table = await workspace.locator('.workspace-table').boundingBox();
    expect(toolbar.x - content.x).toBeCloseTo(20, 0);
    expect(toolbar.y - content.y).toBeCloseTo(16, 0);
    expect(content.x + content.width - toolbar.x - toolbar.width).toBeCloseTo(20, 0);
    expect(content.y + content.height - table.y - table.height).toBeCloseTo(16, 0);
    expect(table.y - toolbar.y - toolbar.height).toBeCloseTo(14, 0);
    await page.screenshot({ path: `../test/results/online-links-padding-${viewport.width}.png` });
    await page.evaluate(() => { location.hash = '#users'; });
    await expect(page.getByRole('button', { name: /新建用户/ })).toBeVisible();
    await expect(page.locator('.app-content')).toHaveCSS('padding', '16px 20px');
    await page.evaluate(() => { location.hash = '#screens'; });
    await expect(page.locator('.rd-screen-gallery')).toBeVisible();
    await expect(page.locator('.app-content')).toHaveCSS('padding', '0px');
  });
}

test('在线链接可直接点击网址打开并返回列表', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#online-links');

  await expect(page.getByText('三大计划日报更新')).toBeVisible();
  await expect(page.getByText('IT管理平台D333+D334')).toBeVisible();
  const toolbar = await page.locator('.online-links-workspace .toolbar').boundingBox();
  const table = await page.locator('.online-links-workspace .workspace-table').boundingBox();
  expect(table.y - toolbar.y - toolbar.height).toBeGreaterThanOrEqual(14);
  await expect(page.getByText('已设置')).toHaveCount(0);
  await page.getByLabel('查找在线链接').fill('腾讯文档');
  await expect(page.getByText('【腾讯文档】权益资料库')).toBeVisible();
  await expect(page.getByText('三大计划日报更新')).toHaveCount(0);

  await page.getByRole('button', { name: '新建链接', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '新建在线链接' })).toBeVisible();
  await page.getByRole('button', { name: '取消' }).click();

  await page.getByLabel('查找在线链接').fill('');
  const firstItem = control.onlineLinks[0];
  await page.getByRole('row').filter({ hasText: firstItem.name }).getByRole('link', { name: firstItem.url, exact: true }).click();
  await expect(page.getByLabel(/内容区$/)).toBeVisible();
  await expect.poll(() => control.requests.filter(item => item.command === 'online_link_open').length).toBe(1);
  expect(control.onlineLinkOpen).toMatchObject({ id: firstItem.id, url: firstItem.url });
  await expect(page).toHaveURL(/#online-links$/);
  const content = page.locator('.app-content');
  await expect(content).toHaveCSS('padding', '0px');
  expect(await page.locator('.online-link-embed-host').boundingBox()).toEqual(await content.boundingBox());
  await expect(page.locator('.app-header')).toHaveCount(0);
  expect((await content.boundingBox()).y).toBe(0);
  const back = page.locator('.online-link-embed-host').getByRole('button', { name: '返回在线链接' });
  await expect(back).toBeVisible();
  await expect(back).toHaveText('');
  await page.setViewportSize({ width: 1100, height: 700 });
  await expect.poll(() => control.requests.filter(item => item.command === 'online_link_resize').length).toBeGreaterThan(0);
  expect(await page.locator('.online-link-embed-host').boundingBox()).toEqual(await content.boundingBox());
  const visible = () => control.requests.filter(item => item.command === 'online_link_set_visible').at(-1)?.visible;
  await expect.poll(visible).toBe(true);
  await page.evaluate(() => { location.hash = '#overview'; });
  await expect.poll(visible).toBe(false);
  await page.evaluate(() => { location.hash = '#online-links'; });
  await expect.poll(visible).toBe(true);
  expect(control.requests.filter(item => item.command === 'online_link_open')).toHaveLength(1);
  const resets = control.requests.filter(item => item.command === 'online_link_reset').length;
  await page.setViewportSize({ width: 800, height: 700 });
  await expect(page.locator('.app-sider')).toBeVisible();
  await expect(page.locator('.embed-side-actions, .rd-agent-launch, .header-menu-toggle')).toHaveCount(0);
  expect((await back.boundingBox()).x).toBe((await content.boundingBox()).x + 12);
  expect((await back.boundingBox()).y).toBe(12);
  await back.click();
  await expect(page.getByRole('button', { name: '新建链接', exact: true })).toBeVisible();
  await expect(content).toHaveCSS('padding', '16px 20px');
  await expect.poll(() => control.requests.filter(item => item.command === 'online_link_reset').length).toBeGreaterThan(resets);
});

test('打开失败关闭残留子页面，列表可继续搜索和编辑', async ({ page }) => {
  const control = await installNativeMock(page);
  control.onlineLinkError = { message: '无法打开在线链接：测试创建失败' };
  await page.goto('/#online-links');
  const previousCloses = control.requests.filter(item => item.command === 'online_link_close').length;
  await page.getByRole('button', { name: '打开', exact: true }).first().click();
  await expect(page.getByRole('alert').filter({ hasText: '测试创建失败' })).toBeVisible();
  await expect.poll(() => control.requests.filter(item => item.command === 'online_link_close').length).toBeGreaterThan(previousCloses);
  await page.getByLabel('查找在线链接').fill('腾讯文档');
  await page.getByRole('button', { name: /编辑/ }).first().click();
  await expect(page.getByRole('dialog', { name: '编辑在线链接' })).toBeVisible();
});

test('打开过程中切换页面，迟到的子页面也会关闭', async ({ page }) => {
  const control = await installNativeMock(page);
  let release;
  control.onlineLinkGate = new Promise(resolve => { release = resolve; });
  await page.goto('/#online-links');
  await page.getByRole('button', { name: '打开', exact: true }).first().click();
  await expect.poll(() => control.requests.filter(item => item.command === 'online_link_open').length).toBe(1);
  await page.evaluate(() => { location.hash = '#users'; });
  await expect(page.getByRole('button', { name: '新建用户' })).toBeVisible();
  const before = control.requests.filter(item => item.command === 'online_link_close').length;
  release();
  await expect.poll(() => control.requests.filter(item => item.command === 'online_link_close').length).toBeGreaterThan(before);
  await page.getByRole('button', { name: '新建用户' }).click();
  await expect(page.getByRole('dialog', { name: '新建用户' })).toBeVisible();
  await expect(page.locator('.ant-notification-notice')).toHaveCount(0);
});

test('后台预热不访问站点', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#overview');
  await expect.poll(() => control.requests.filter(r => r.command === 'embed_prewarm').map(r => r.online)).toEqual([false, true]);
  expect(control.requests.some(r => ['online_link_open', 'dacp_open'].includes(r.command))).toBe(false);
});

test('新建链接自动清理空白，重复时保留输入并提示', async ({page}) => {
  const control = await installNativeMock(page);
  await page.goto('/#online-links');
  await page.getByRole('button',{name:'新建链接'}).click();
  const dialog = page.getByRole('dialog',{name:'新建在线链接'});
  const name = dialog.getByLabel('名称',{exact:true});
  const url = dialog.getByPlaceholder('https://...');
  await name.fill(' 测 试　链\t接 ');
  await url.fill(' https://example.com/ rep ort?a= 1 ');
  await expect(name).toHaveValue('测试链接');
  await expect(url).toHaveValue('https://example.com/report?a=1');
  const submitted = [];
  control.requestHandlers = new Map([['/api/v1/online-links', ({body}) => {
    submitted.push(body);
    return body.duplicatePolicy === 'prompt'
      ? { duplicates: [{name:'原有页面',url:'https://example.com/report?a=2'}] }
      : {id:'confirmed',...body};
  }]]);
  const ok = dialog.getByRole('button',{name:/确\s*定/});
  await ok.click();
  await expect(page.getByText('原有页面')).toBeVisible();
  await expect(page.getByText('https://example.com/report?a=2',{exact:true})).toBeVisible();
  await expect(page.getByText('https://example.com/report?a=1',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'返回修改'}).click();
  await expect(url).toHaveValue('https://example.com/report?a=1');
  expect(submitted).toHaveLength(1);
  await ok.click();
  await page.getByRole('button',{name:'仍然添加'}).click();
  await expect(dialog).toBeHidden();
  expect(submitted.map(item=>item.duplicatePolicy)).toEqual(['prompt','prompt','allow']);
  expect(submitted[2]).toMatchObject({name:'测试链接',url:'https://example.com/report?a=1'});
});

test('普通用户可以打开他人在线链接但不能编辑或删除', async ({page}) => {
  const control = await installNativeMock(page, {permissions:['resources.read'],menuIds:['page:online-links']});
  const item = control.onlineLinks[0];
  item.ownerId = 'someone-else';
  item.ownerName = '其他用户';
  await page.goto('/#online-links');
  const row = page.getByRole('row').filter({hasText:item.name});
  await expect(row).toBeVisible();
  await expect(row.getByRole('button',{name:/编辑|删除/})).toHaveCount(0);
  await row.getByRole('button',{name:/打\s*开/}).click();
  await expect.poll(() => control.onlineLinkOpen).toMatchObject({id:item.id,url:item.url});
});
