import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('global and page failures share one notification without changing the table layout', async ({ page }) => {
  const control = await installNativeMock(page);
  const failure = { status: 502, code: 'backend_unavailable', message: '暂时无法连接服务，请稍后重试' };
  control.logs = [{ id: 'log', actorName: '管理员', targetName: '业务库 / 明细', category: 'job', action: 'submit_import', outcome: 'success' }];
  await page.goto('/#import-log');
  await expect(page.getByRole('cell', { name: '业务库 / 明细', exact: true })).toBeVisible();
  const before = await page.locator('.workspace-table').boundingBox();
  control.pathErrors = new Map([['/api/v1/auth/me', failure], ['/api/v1/logs', failure]]);
  await page.getByRole('button', { name: '刷新权限和菜单', exact: true }).click();
  await page.getByRole('button', { name: /刷新$/ }).click();
  const notices = page.locator('.ant-notification-notice');
  await expect(notices).toHaveCount(1);
  await expect(notices).toContainText(failure.message);
  await expect(page.locator('.app-content .ant-alert')).toHaveCount(0);
  expect(await page.locator('.workspace-table').boundingBox()).toEqual(before);
  await expect(page.locator('.ant-notification-bottomRight')).toBeVisible();
  const oldContextReads = control.requests.filter(item => item.path === '/api/v1/auth/me').length;
  const oldLogReads = control.requests.filter(item => item.path?.startsWith('/api/v1/logs?')).length;
  control.pathErrors.clear();
  await notices.getByRole('button', { name: '重试', exact: true }).click();
  await expect(notices).toHaveCount(0);
  await expect(page.getByRole('cell', { name: '业务库 / 明细', exact: true })).toBeVisible();
  expect(control.requests.filter(item => item.path === '/api/v1/auth/me').length).toBeGreaterThan(oldContextReads);
  expect(control.requests.filter(item => item.path?.startsWith('/api/v1/logs?')).length).toBeGreaterThan(oldLogReads);
});

for (const source of [false, true]) test(`${source ? 'source' : 'query'} report failures use one notification and retry restores the table`, async ({ page }) => {
  const control = await installNativeMock(page);
  if (source) Object.assign(control.configs.get('daily-report').body, {
    source: { datasetId: 'rights-db', table: '权益明细' },
    fields: [{ fieldName: '地市', labelName: '地市', isShow: true, searchType: '无', dataType: 'VARCHAR' }],
  });
  control.pathErrors = new Map([['/api/v1/resources/daily-report/execute', { message: '查询服务暂不可用' }]]);
  await page.goto('/#resource:daily-menu');
  const notice = page.locator('.ant-notification-notice');
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText('查询服务暂不可用');
  await expect(page.locator('.rd-report-runtime .ant-alert')).toHaveCount(0);
  control.pathErrors.clear();
  await notice.getByRole('button', { name: '重试', exact: true }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.getByRole('cell', { name: '贵阳', exact: true }).first()).toBeVisible();
});

test('role assignment save failures do not also produce a Message', async ({ page }) => {
  const control = await installNativeMock(page);
  control.configs.set('reader-role', { id: 'reader-role', name: '业务查看员', kind: 'role', version: 1, body: { permissions: [], menuIds: [] } });
  control.users = [control.user, { id: 'reader', username: '业务用户', permissions: [], roleIds: [], disabled: false }];
  await page.goto('/#user-roles');
  await page.getByRole('checkbox', { name: '业务用户：业务查看员', exact: true }).check();
  control.pathErrors = new Map([['/api/v1/users/reader/roles', { message: '角色保存失败' }]]);
  await page.getByRole('button', { name: '保存分配' }).click();
  await expect(page.locator('.ant-notification-notice')).toHaveCount(1);
  await expect(page.locator('.ant-notification-notice')).toContainText('角色保存失败');
  await expect(page.locator('.ant-message-notice')).toHaveCount(0);
  await expect(page.locator('.app-content .ant-alert')).toHaveCount(0);
});

test('dismissed errors do not reappear on rerender and successful retry removes stale errors', async ({ page }) => {
  const control = await installNativeMock(page);
  const failure = { status: 502, message: '暂时无法连接服务，请稍后重试' };
  control.pathErrors = new Map([['/api/v1/logs', failure]]);
  await page.goto('/#import-log');
  const notices = page.locator('.ant-notification-notice');
  await expect(notices).toHaveCount(1);
  await notices.locator('.ant-notification-notice-close').click();
  await expect(notices).toHaveCount(0);
  await page.getByLabel('筛选当前页日志').fill('测试');
  await expect(notices).toHaveCount(0);
  await page.getByRole('button', { name: /刷新$/ }).click();
  await expect(notices).toHaveCount(1);
  control.pathErrors.clear();
  await notices.getByRole('button', { name: '重试', exact: true }).click();
  await expect(notices).toHaveCount(0);
  await expect(page.locator('.app-content .ant-alert')).toHaveCount(0);
});

test('WebView切换生命周期错误不显示为可重试通知', async ({ page }) => {
  const control = await installNativeMock(page);
  control.pathErrors = new Map([['/api/v1/logs', { message: 'current webview is not a WebviewWindow' }]]);
  await page.goto('/#import-log');
  await expect(page.locator('.ant-notification-notice')).toHaveCount(0);
});
