import { createServer } from 'node:http';
import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

const screenModule = `
  document.querySelector('#native-ipc').textContent = typeof window.__TAURI_INTERNALS__;
  window.rightData.query('daily-query', { city: '贵阳' }).then(
    data => document.querySelector('#bound-query').textContent = data.rows[0]['地市'],
    error => document.querySelector('#bound-query').textContent = error.message
  );
  window.rightData.query('forbidden-query').then(
    () => document.querySelector('#forbidden-query').textContent = '越权成功',
    error => document.querySelector('#forbidden-query').textContent = error.message
  );
  fetch('https://blocked.example/business-token').then(
    () => document.querySelector('#external-fetch').textContent = '联网成功',
    () => document.querySelector('#external-fetch').textContent = '已阻止'
  );
`;

const assetRequests = [];
let assetFailureMode = '';
let failedAssetBase = '';
const assetServer = createServer((request, response) => {
  assetRequests.push(request.url || '');
  response.setHeader('Access-Control-Allow-Origin', '*');
  if (assetFailureMode && /\/screen\.(css|js)$/.test(request.url || '')) {
    if (!failedAssetBase) failedAssetBase = request.url.slice(0, request.url.lastIndexOf('/') + 1);
    if (assetFailureMode === 'always' || request.url.startsWith(failedAssetBase)) {
      response.statusCode = 503;
      response.end('asset unavailable');
      return;
    }
  }
  if (request.url?.endsWith('/screen.css')) {
    response.setHeader('Content-Type', 'text/css; charset=utf-8');
    response.end('body{background:#07152d;color:white}');
    return;
  }
  if (request.url?.endsWith('/screen.js')) {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    response.end(screenModule);
    return;
  }
  response.statusCode = 404;
  response.end('missing');
});

test.beforeAll(async () => {
  await new Promise((resolve, reject) => assetServer.listen(80, '127.0.0.1', error => error ? reject(error) : resolve()));
});

test.afterAll(async () => {
  await new Promise(resolve => assetServer.close(resolve));
});

test.beforeEach(() => { assetRequests.length = 0; assetFailureMode = ''; failedAssetBase = ''; });

async function installScreenRoutes(page) {
  const externalRequests = [];
  await page.route('https://blocked.example/**', async route => { externalRequests.push(route.request().url()); await route.abort(); });
  return { externalRequests };
}

test('大屏首轮资源加载失败自动恢复并释放旧授权，伪造消息不能触发重建', async ({ page }) => {
  const control = await installNativeMock(page);
  assetFailureMode = 'once';
  await page.goto('/#resource:screen-menu');
  const frame = page.frameLocator('iframe[title="数据大屏"]');
  await expect(frame.locator('#bound-query')).toHaveText('贵阳');
  await expect.poll(() => control.screenReleases).toContain('http://rd-screen.localhost' + failedAssetBase);
  await expect(frame.locator('#native-ipc')).toHaveText('undefined');
  await expect(frame.locator('#forbidden-query')).toHaveText('数据源未绑定到此通报');
  const prepares = control.screenPrepares.length;
  await page.evaluate(() => window.postMessage({ type: 'rightdata:asset-error', channel: 'forged' }, '*'));
  await page.waitForTimeout(500);
  expect(control.screenPrepares).toHaveLength(prepares);
});

test('大屏持续资源失败停止自动重试，手动重试后可恢复', async ({ page }) => {
  const control = await installNativeMock(page);
  assetFailureMode = 'always';
  await page.goto('/#resource:screen-menu');
  await expect(page.getByText('大屏资源加载失败，请重试', { exact: true })).toBeVisible();
  await expect(page.locator('.ant-notification-notice')).toHaveCount(1);
  await expect(page.locator('.rd-screen-runtime .ant-alert')).toHaveCount(0);
  await expect(page.locator('iframe[title="数据大屏"]')).toHaveCount(0);
  const prepares = control.screenPrepares.length;
  await page.waitForTimeout(800);
  expect(control.screenPrepares).toHaveLength(prepares);
  assetFailureMode = '';
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.frameLocator('iframe[title="数据大屏"]').locator('#bound-query')).toHaveText('贵阳');
});

function versionRow(page, version) {
  return page.getByRole('row').filter({ has: page.getByRole('cell', { name: new RegExp(`^${version.replaceAll('.', '\\.')}`) }) });
}

async function confirmPublish(page, row, dispatch = false) {
  const trigger = row.getByRole('button', { name: '发布' });
  if (dispatch) await trigger.dispatchEvent('click');
  else await trigger.click();
  await page.locator('.ant-popconfirm').last().getByRole('button', { name: '发布', exact: true }).click();
}

test('大屏版本管理保留不可变版本、冲突预览和回退语义', async ({ page }) => {
  const control = await installNativeMock(page);
  await installScreenRoutes(page);
  await page.goto('/#screen-resources');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益数据大屏' }).click();

  const row2 = versionRow(page, '2.0.0');
  await expect(row2).toBeVisible();
  await expect(page.getByText('已发布 1.0.0')).toBeVisible();
  await row2.getByRole('button', { name: '预览' }).click();
  await expect.poll(() => control.screenPrepares.at(-1)).toMatchObject({ resourceId: 'daily-screen', version: '2.0.0', preview: true });

  await page.getByRole('button', { name: '独立预览' }).click();
  await expect.poll(() => control.previewOpens.at(-1)?.draft?.previewVersion).toBe('2.0.0');
  await page.getByRole('button', { name: '返回编辑', exact: true }).click();
  await expect(row2.locator('.ant-tag').filter({ hasText: '预览' })).toBeVisible();

  control.failNextScreenPublishConflict = true;
  await confirmPublish(page, row2);
  await expect(page.getByText('发布版本已被修改，请核对当前版本后重试')).toBeVisible();
  await expect(row2.locator('.ant-tag').filter({ hasText: '预览' })).toBeVisible();

  await confirmPublish(page, row2);
  await expect(page.locator('.ant-tag').filter({ hasText: '已发布 2.0.0' })).toBeVisible();
  const row1 = versionRow(page, '1.0.0');
  await confirmPublish(page, row1);
  await expect(page.locator('.ant-tag').filter({ hasText: '已发布 1.0.0' })).toBeVisible();
  const publishBodies = control.requests.filter(request => request.path === '/api/v1/screens/daily-screen/publish').map(request => request.body);
  expect(publishBodies).toEqual([
    { version: '2.0.0', expectedRevision: 1 },
    { version: '2.0.0', expectedRevision: 2 },
    { version: '1.0.0', expectedRevision: 3 },
  ]);

  const upload = page.locator('input[type="file"][accept*="zip"]');
  await upload.setInputFiles({ name: 'screen-3.0.0.zip', mimeType: 'application/zip', buffer: Buffer.from('first immutable bytes') });
  const row3 = versionRow(page, '3.0.0');
  await expect(row3).toBeVisible();
  await upload.setInputFiles({ name: 'screen-3.0.0.zip', mimeType: 'application/zip', buffer: Buffer.from('changed immutable bytes') });
  await expect(page.getByText('相同版本已存在且内容不同')).toBeVisible();

  await page.getByLabel('大屏名称').fill('尚未保存的大屏名称');
  await expect(page.getByText('保存配置更改后可发布资源版本')).toBeVisible();
  await expect(row3.getByRole('button', { name: '发布' })).toBeDisabled();
});

test('普通入口加载隔离大屏并只允许绑定查询', async ({ page }) => {
  const control = await installNativeMock(page);
  const routes = await installScreenRoutes(page);
  await page.goto('/#screens');
  await expect(page.getByRole('button', { name: '切换大屏' })).toBeVisible();

  const iframe = page.locator('iframe[title="数据大屏"]');
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(iframe).toHaveAttribute('src', /^blob:/);
  const frame = page.frameLocator('iframe[title="数据大屏"]');
  const srcdoc = await frame.locator('html').evaluate(element => element.outerHTML);
  expect(srcdoc).toContain('connect-src http://rd-screen.localhost');
  expect(srcdoc).toMatch(/<base href="http:\/\/rd-screen\.localhost\/screen-\d+\/">/);
  expect(srcdoc).not.toMatch(/authorization|bearer|__TAURI_INTERNALS__|api_request/i);

  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '1.0.0');
  await expect(frame.locator('#bound-query')).toHaveText('贵阳');
  await expect(frame.locator('#forbidden-query')).toHaveText('数据源未绑定到此通报');
  await expect(frame.locator('#external-fetch')).toHaveText('已阻止');
  await expect(frame.locator('#native-ipc')).toHaveText('undefined');
  expect(srcdoc).toContain('href="./screen.css"');
  expect(srcdoc).toContain('src="./screen.js"');
  await expect.poll(() => frame.locator('body').evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgb(7, 21, 45)');
  expect(assetRequests.some(path => path.endsWith('/screen.css'))).toBeTruthy();
  expect(assetRequests.some(path => path.endsWith('/screen.js'))).toBeTruthy();
  expect(routes.externalRequests).toEqual([]);

  const resourceRequests = control.requests.filter(request => request.command === 'api_request');
  expect(resourceRequests.some(request => request.path === '/api/v1/resources/daily-screen')).toBeTruthy();
  expect(resourceRequests.some(request => request.path === '/api/v1/resources/daily-screen/execute' && request.body?.definitionId === 'daily-query')).toBeTruthy();
  expect(resourceRequests.some(request => request.body?.definitionId === 'forbidden-query')).toBeFalsy();
});

test('大屏刷新失败保留当前画面，成功切换后释放旧缓存令牌', async ({ page }) => {
  const control = await installNativeMock(page);
  await installScreenRoutes(page);
  control.screenCache.set('daily-screen', '1.0.0');
  control.screenPublication.publishedVersion = control.screenVersions.get('2.0.0');
  let finishDownload;
  control.screenPrepareGate = new Promise(resolve => { finishDownload = resolve; });
  await page.goto('/#resource:screen-menu');
  const frame = page.frameLocator('iframe[title="数据大屏"]');
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '1.0.0');
  const firstBaseUrl = control.screenPrepares.at(-1).result.baseUrl;
  const firstDocumentUrl = await page.locator('iframe[title="数据大屏"]').getAttribute('src');

  control.failNextScreenPrepare = { code: 'screen_invalid', message: '资源校验失败' };
  finishDownload();
  await expect(page.getByRole('button', { name: '更新大屏' })).toHaveCount(0);
  await expect(page.getByText('资源校验失败')).toBeVisible();
  await expect(page.locator('.ant-notification-notice')).toContainText('资源校验失败');
  await expect(page.locator('.rd-screen-runtime .ant-alert')).toHaveCount(0);
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '1.0.0');
  expect(control.screenReleases).not.toContain(firstBaseUrl);

  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '2.0.0');
  await expect.poll(() => control.screenReleases).toContain(firstBaseUrl);
  expect(await page.evaluate(url => fetch(url).then(() => true).catch(() => false), firstDocumentUrl)).toBe(false);
});

test('优先显示本地缓存，后台更新完成后自动切换，版本不变不重载', async ({ page }) => {
  const control = await installNativeMock(page);
  control.screenCache.set('daily-screen', '1.0.0');
  control.screenPublication.publishedVersion = control.screenVersions.get('2.0.0');
  let finishDownload;
  control.screenPrepareGate = new Promise(resolve => { finishDownload = resolve; });
  await page.goto('/#resource:screen-menu');
  const frame = page.frameLocator('iframe[title="数据大屏"]');
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '1.0.0');
  await expect.poll(() => control.requests.filter(item => item.command === 'screen_prepare' && !item.preferCache).length).toBe(1);
  const oldBase = control.screenPrepares.at(-1).result.baseUrl;
  expect(control.screenDownloads).toEqual([]);
  await page.evaluate(() => { for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('focus')); });
  expect(control.requests.filter(item => item.command === 'screen_prepare' && !item.preferCache)).toHaveLength(1);
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '1.0.0');
  finishDownload();
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '2.0.0');
  await expect.poll(() => control.screenReleases).toContain(oldBase);
  expect(control.screenDownloads).toEqual([{ resourceId: 'daily-screen', version: '2.0.0' }]);
  const documentUrl = await page.locator('iframe').getAttribute('src');
  const prepareCount = control.screenPrepares.length;
  const checks = control.requests.filter(item => item.path === '/api/v1/resources/daily-screen').length;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(control.requests.filter(item => item.path === '/api/v1/resources/daily-screen')).toHaveLength(checks);
  await expect(page.locator('iframe')).toHaveAttribute('src', documentUrl);
  expect(control.screenPrepares).toHaveLength(prepareCount);
  await expect(page.getByRole('button', { name: '更新大屏' })).toHaveCount(0);
});

test('停留和聚焦只复核可见目录，不检查大屏版本，刷新页面后自动加载新版', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.clock.install();
  await page.goto('/#screens');
  const frame = page.frameLocator('iframe[title="数据大屏"]');
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '1.0.0');
  await expect.poll(() => control.requests.filter(item => item.path === '/api/v1/resources/daily-screen').length).toBeGreaterThanOrEqual(2);
  const countChecks = () => control.requests.filter(item => item.path === '/api/v1/resources/daily-screen').length;
  const countCatalog = () => control.requests.filter(item => item.path === '/api/v1/screens').length;
  const initialCatalog = countCatalog();
  const checks = countChecks();
  control.screenPublication.publishedVersion = control.screenVersions.get('2.0.0');
  await page.clock.fastForward(5 * 60_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '1.0.0');
  await expect.poll(countCatalog).toBeGreaterThan(initialCatalog);
  expect(countChecks()).toBe(checks);
  expect(control.screenDownloads.filter(item => item.version === '2.0.0')).toHaveLength(0);
  await page.reload();
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '2.0.0');
  expect(control.screenDownloads.filter(item => item.version === '2.0.0')).toHaveLength(1);
});

test('自动检测支持服务端回退版本，权限失效后清除缓存画面', async ({ page }) => {
  const control = await installNativeMock(page);
  control.screenCache.set('daily-screen', '2.0.0');
  await page.goto('/#resource:screen-menu');
  const frame = page.frameLocator('iframe[title="数据大屏"]');
  await expect(frame.locator('main')).toHaveAttribute('data-screen-version', '1.0.0');
  expect(control.screenPrepares.some(item => item.preferCache && item.result.version === '2.0.0')).toBe(true);
  control.pathErrors = new Map([['/api/v1/resources/daily-screen', { status: 403, code: 'forbidden', message: '没有大屏访问权限' }]]);
  await page.reload();
  await expect(page.locator('iframe[title="数据大屏"]')).toHaveCount(0);
});

test('分页旧响应不能覆盖刚完成的发布状态', async ({ page }) => {
  const control = await installNativeMock(page);
  await installScreenRoutes(page);
  const template = control.screenVersions.get('1.0.0');
  for (let index = 1; index <= 21; index += 1) {
    const version = `0.0.${index}`;
    control.screenVersions.set(version, { ...template, version, downloadUrl: `/api/v1/screens/daily-screen/versions/${version}/download` });
  }
  control.screenListDelayMs = 900;
  await page.goto('/#screen-resources');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益数据大屏' }).click();
  const row2 = versionRow(page, '2.0.0');
  await expect(page.getByRole('button', { name: '加载更多版本' })).toBeVisible();
  await page.getByRole('button', { name: '加载更多版本' }).click();
  await expect.poll(() => control.requests.some(request => request.path?.includes('/versions?limit=20&offset=20'))).toBe(true);

  await confirmPublish(page, row2, true);
  await expect(page.locator('.ant-tag').filter({ hasText: '已发布 2.0.0' })).toBeVisible();
  await expect.poll(() => control.screenListCompletions).toContain(20);
  await expect(page.locator('.ant-tag').filter({ hasText: '已发布 2.0.0' })).toBeVisible();
  expect(control.screenPublication.publishRevision).toBe(2);
});

test('待处理上传经历 A 到 B 再回 A 后不会污染新编辑会话', async ({ page }) => {
  const control = await installNativeMock(page);
  await installScreenRoutes(page);
  let releaseUpload;
  control.screenUploadGate = new Promise(resolve => { releaseUpload = resolve; });
  await page.goto('/#screen-resources');
  const daily = page.locator('.rd-config-name-button').filter({ hasText: '权益数据大屏' });
  const secondary = page.locator('.rd-config-name-button').filter({ hasText: '备用数据大屏' });
  await daily.click();
  await page.locator('input[type="file"][accept*="zip"]').setInputFiles({ name: 'screen-4.0.0.zip', mimeType: 'application/zip', buffer: Buffer.from('pending upload') });
  await expect(page.getByRole('button', { name: '上传 ZIP' })).toHaveAttribute('class', /ant-btn-loading/);

  await page.getByRole('button', { name: '返回列表', exact: true }).click();
  await secondary.click();
  await expect(page.getByLabel('大屏名称')).toHaveValue('备用数据大屏');
  await expect(page.getByRole('button', { name: '上传 ZIP' })).toBeEnabled();
  await page.getByRole('button', { name: '返回列表', exact: true }).click();
  await daily.click();
  await expect(page.getByLabel('大屏名称')).toHaveValue('权益数据大屏');
  await expect(page.getByRole('button', { name: '上传 ZIP' })).toBeEnabled();

  releaseUpload();
  await expect.poll(() => control.screenVersions.has('4.0.0')).toBe(true);
  await expect(versionRow(page, '4.0.0')).toHaveCount(0);
  expect(control.screenPrepares.some(item => item.version === '4.0.0')).toBeFalsy();
  await expect(page.getByText('版本已上传')).toHaveCount(0);
});

