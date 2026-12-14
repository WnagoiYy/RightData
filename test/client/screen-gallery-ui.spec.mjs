import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function setup(page) {
  const control = await installNativeMock(page);
  for (const [version] of control.screenEntries) control.screenEntries.set(version, '<!doctype html><html><body>大屏内容</body></html>');
  await page.addInitScript(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      const result = await invoke(command, args);
      const catalog = command === 'api_request' && args?.request?.path === '/api/v1/screens';
      if (catalog && window.__holdNextCatalog) {
        window.__holdNextCatalog = false;
        await new Promise(resolve => { window.__releaseCatalog = resolve; });
      }
      if (command === 'screen_prepare' && window.__holdNextPrepare) {
        window.__holdNextPrepare = false;
        await new Promise(resolve => { window.__releasePrepare = resolve; });
      }
      return result;
    };
  });
  return control;
}
const disableAll = control => {
  control.configs.get('daily-screen').body.enabled = false;
  control.configs.get('secondary-screen').body.enabled = false;
};

test('切到其他页面后大屏目录停止轮询，返回时读取最新目录', async ({ page }) => {
  const control = await setup(page);
  await page.clock.install();
  await page.goto('/#screens');
  await expect(page.locator('iframe[title="数据大屏"]')).toBeVisible();
  const requests = () => control.requests.filter(item => item.path === '/api/v1/screens').length;
  await page.evaluate(() => { window.location.hash = 'overview'; });
  await expect(page.locator('iframe[title="数据大屏"]')).toBeHidden();
  const count = requests();
  await page.clock.fastForward(60000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(requests()).toBe(count);
  disableAll(control);
  await page.evaluate(() => { window.location.hash = 'screens'; });
  await expect(page.getByText('暂无可访问的大屏', { exact: true })).toBeVisible();
  expect(requests()).toBeGreaterThan(count);
});

test('迟到目录不能重新显示已停用大屏，目录不变时保留当前容器', async ({ page }) => {
  const control = await setup(page);
  await page.goto('/#screens');
  await expect(page.locator('iframe[title="数据大屏"]')).toHaveCount(1);
  const prepares = control.screenPrepares.length;
  const requests = control.requests.filter(request => request.path === '/api/v1/screens').length;
  await page.evaluate(() => {
    for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => control.requests.filter(request => request.path === '/api/v1/screens').length).toBe(requests + 1);
  expect(control.screenPrepares).toHaveLength(prepares);

  await page.evaluate(() => { window.__holdNextCatalog = true; window.dispatchEvent(new Event('focus')); });
  await expect.poll(() => page.evaluate(() => typeof window.__releaseCatalog)).toBe('function');
  disableAll(control);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText('暂无可访问的大屏', { exact: true })).toBeVisible();
  await page.evaluate(() => window.__releaseCatalog());
  await expect(page.locator('iframe[title="数据大屏"]')).toHaveCount(0);
  expect(control.screenPrepares).toHaveLength(prepares);
});

test('目录清空后释放迟到的大屏准备结果', async ({ page }) => {
  const control = await setup(page);
  await page.addInitScript(() => { window.__holdNextPrepare = true; });
  await page.goto('/#screens');
  await expect.poll(() => page.evaluate(() => typeof window.__releasePrepare)).toBe('function');
  const lateBase = control.screenPrepares.at(-1).result.baseUrl;
  disableAll(control);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('暂无可访问的大屏', { exact: true })).toBeVisible();
  await page.evaluate(() => window.__releasePrepare());
  await expect.poll(() => control.screenReleases).toContain(lateBase);
  await expect(page.locator('iframe[title="数据大屏"]')).toHaveCount(0);
});

test('停留在当前页面时定期清理停用大屏，非法默认项回退到可用项', async ({ page }) => {
  const control = await setup(page);
  control.screenCatalog = { items: [{ id: 'daily-screen', name: '权益数据大屏' }], defaultScreenId: 'missing-screen', version: 1 };
  await page.goto('/#screens');
  await expect.poll(() => control.screenPrepares.at(-1)?.resourceId).toBe('daily-screen');
  const base = control.screenPrepares.at(-1).result.baseUrl;
  control.screenCatalog = { items: [], defaultScreenId: null, version: 2 };
  await expect(page.getByText('暂无可访问的大屏', { exact: true })).toBeVisible({ timeout: 20000 });
  await expect.poll(() => control.screenReleases).toContain(base);
  await expect(page.locator('iframe[title="数据大屏"]')).toHaveCount(0);
});
