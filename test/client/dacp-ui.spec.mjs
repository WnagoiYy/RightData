import { expect, test } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';

test('进入DACP菜单后自动使用系统凭证并打开嵌入页面', async ({ page }) => {
  const control = await installNativeMock(page);
  control.dacpCredential = 'saved-test-session';
  await page.goto('/#dacp');
  await expect.poll(() => control.requests.filter(item => item.command === 'dacp_open').length).toBe(1);
  expect(control.requests.filter(item => item.command === 'dacp_open').at(-1).credential).toBeUndefined();
  await expect(page.getByLabel('DACP Cookie')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /登\s*录/ })).toHaveCount(0);
  await expect(page.locator('.dacp-embed-host.is-open')).toBeVisible();

  await expect(page.locator('.app-header, .embed-side-actions, .rd-agent-launch, .header-menu-toggle, .online-link-back')).toHaveCount(0);
  expect((await page.locator('.app-content').boundingBox()).y).toBe(0);
  await page.evaluate(() => { window.location.hash = '#overview'; });
  await expect(page.locator('.app-header')).toBeVisible();
  await expect(page.locator('.keep-alive-page').filter({ has: page.locator('.dacp-workspace') })).toHaveAttribute('hidden', '');
  await expect.poll(() => control.requests.filter(item => item.command === 'dacp_set_visible').at(-1)?.visible).toBe(false);
  await page.evaluate(() => { window.location.hash = '#dacp'; });
  await expect(page.locator('.dacp-embed-host.is-open')).toBeVisible();
  expect(control.requests.filter(item => item.command === 'dacp_open').map(item => item.credential)).toEqual([undefined]);
  await expect.poll(() => control.requests.filter(item => item.command === 'dacp_set_visible').at(-1)?.visible).toBe(true);
  expect(control.requests.some(item => item.command === 'dacp_close')).toBe(false);

  await page.reload();
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.locator('.login-page')).toHaveCount(0);
  await expect.poll(() => control.requests.filter(item => item.command === 'dacp_open').length).toBe(2);
});

test('DACP凭证失效使用通知且页面不再提供局部凭证输入', async ({ page }) => {
  const control = await installNativeMock(page);
  control.dacpCredential = 'saved-test-session';
  control.dacpError = { message: 'DACP 凭证已失效，请更新后重试' };
  await page.goto('/#dacp');
  await expect(page.locator('.ant-notification-notice')).toContainText('DACP 凭证已失效');
  await expect(page.locator('.app-content .ant-alert')).toHaveCount(0);
  await expect(page.getByLabel('DACP Cookie')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /登\s*录/ })).toHaveCount(0);
});

test('主平台刷新后失去登录态会关闭残留的DACP子页面', async ({ page }) => {
  const control = await installNativeMock(page);
  control.dacpCredential = 'saved-test-session';
  await page.goto('/#dacp');
  await expect.poll(() => control.requests.filter(item => item.command === 'dacp_open').length).toBe(1);
  control.authenticated = false;
  await page.reload();
  await expect(page.getByRole('heading', { name: '用户登录' })).toBeVisible();
  expect(control.requests.filter(item => item.command === 'dacp_close').length).toBeGreaterThan(0);
});

test('服务器未授权DACP菜单时不能打开页面', async ({ page }) => {
  const control = await installNativeMock(page, { permissions: ['data.read'] });
  control.systemItems = [{ id: 'page:data', name: '数据查询', page: 'data', system: true }];
  await page.goto('/#dacp');
  await expect(page.getByText('无权访问此页面')).toBeVisible();
  await expect(page.getByLabel('DACP Cookie')).toHaveCount(0);
  expect(control.requests.some(item => item.command === 'dacp_status' || item.command === 'dacp_open')).toBe(false);
});

test('DACP 失效后切换页面不自动重试，更新系统凭证后只重新打开一次', async ({page}) => {
  const control = await installNativeMock(page);
  control.dacpCredential = 'saved-test-session';
  const opens = () => control.requests.filter(item => item.command === 'dacp_open').length;
  await page.goto('/#dacp');
  await expect(page.locator('.dacp-embed-host.is-open')).toBeVisible();
  await page.evaluate(() => {
    for (let i = 0; i < 10; i++) window.emitDacpFeedback({key:'dacp-login',type:'error',message:'DACP 登录已失效'});
  });
  await expect(page.locator('.ant-notification-notice')).toHaveCount(1);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.goto('/#overview');
  await expect(page.locator('.app-header')).toBeVisible();
  await page.goto('/#dacp');
  const update = page.getByRole('button', { name:'更新 DACP 凭证' });
  await expect(update).toBeVisible();
  expect(opens()).toBe(1);
  await update.click();
  const cookie = page.getByLabel('DACP_JSESSIONID', {exact:true});
  await cookie.fill('new-test-session');
  await cookie.press('Enter');
  await expect.poll(opens).toBe(2);
  await page.getByRole('dialog', {name:'系统设置'}).getByRole('button',{name:/关闭|Close/}).first().click();
  await expect(page.locator('.dacp-embed-host.is-open')).toBeVisible();
  expect(opens()).toBe(2);
});
