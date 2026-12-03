import { test, expect } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';

test('an initial React render failure shows recovery instead of clearing the window', async ({ page }) => {
  await installNativeMock(page);
  await page.route(/\/src\/Application\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: 'export default function App() { throw new Error("startup-render-test") }' }));
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('界面加载失败');
  await expect(page.getByRole('button', { name: '重新加载' })).toBeEnabled();
});

test('a stalled entry download keeps a visible timeout and reload action', async ({ page }) => {
  await installNativeMock(page);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(/\/src\/start\.ts(?:\?.*)?$/, async route => { await gate; await route.continue(); });
  try {
    await page.goto('/', { waitUntil: 'commit' });
    await expect(page.getByRole('status')).toContainText('启动耗时较长', { timeout: 16000 });
    await expect(page.getByRole('button', { name: '重新加载' })).toBeEnabled();
  } finally { release(); }
  await expect(page.locator('.overview-workspace')).toBeVisible();
});

test('restore starts before the UI finishes loading and runs once', async ({ page }) => {
  const control = await installNativeMock(page);
  let release;
  let intercepted = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(/\/src\/Application\.tsx(?:\?.*)?$/, async route => { intercepted = true; await gate; await route.continue(); });
  await page.goto('/', { waitUntil: 'commit' });
  await expect(page.getByRole('status')).toHaveText('正在启动…');
  await page.screenshot({ path: '../test/results/startup-shell.png' });
  await expect.poll(() => intercepted).toBe(true);
  await expect.poll(() => control.requests.filter(item => item.command === 'auth_restore').length).toBe(1);
  expect(await page.locator('.app-shell').count()).toBe(0);
  release();
  await expect(page.locator('.overview-workspace')).toBeVisible();
  expect(control.requests.filter(item => item.command === 'auth_restore')).toHaveLength(1);
});

test('slow restore offers connection settings without showing an unverified user', async ({ page }) => {
  const control = await installNativeMock(page);
  let release;
  control.restoreGate = new Promise(resolve => { release = resolve; });
  try {
    await page.goto('/');
    await expect(page.getByText('连接耗时较长，正在恢复登录…')).toBeVisible();
    await expect(page.locator('.app-shell')).toHaveCount(0);
    await page.screenshot({ path: '../test/results/startup-slow.png' });
    await page.getByRole('button', { name: '连接设置', exact: true }).click();
    await expect(page.getByLabel('服务端地址')).toHaveValue(`rd1:${Buffer.from(control.settings.serverUrl).toString('base64url')}`);
    await page.getByRole('button', { name: '取消', exact: true }).click();
  } finally { release(); }
  await expect(page.locator('.overview-workspace')).toBeVisible();
});

test('early restore failures reach login with an actionable error', async ({ page }) => {
  const control = await installNativeMock(page);
  control.restoreError = { code: 'network_error', message: '无法连接服务' };
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '用户登录' })).toBeVisible();
  await expect(page.getByText('无法连接服务', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '连接设置', exact: true })).toBeEnabled();
  await expect(page.locator('.app-shell')).toHaveCount(0);
});

test('connection edits wait for the in-flight restore before changing its target', async ({ page }) => {
  const control = await installNativeMock(page);
  let release;
  control.restoreGate = new Promise(resolve => { release = resolve; });
  await page.goto('/');
  await page.getByRole('button', { name: '连接设置', exact: true }).click();
  await page.getByLabel('服务端地址').fill('http://127.0.0.1:18003');
  await page.getByRole('button', { name: '保存并连接' }).click();
  await expect(page.getByRole('button', { name: '保存并连接' })).toHaveClass(/ant-btn-loading/);
  expect(control.requests.filter(item => item.command === 'transport_configure')).toHaveLength(0);
  control.authenticated = false;
  release();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '用户登录' })).toBeVisible();
  expect(control.settings.serverUrl).toBe('http://127.0.0.1:18003');
  await expect(page.locator('.app-shell')).toHaveCount(0);
});

test('a failed UI download leaves a reload action', async ({ page }) => {
  await installNativeMock(page);
  await page.route(/\/src\/Application\.tsx(?:\?.*)?$/, route => route.abort('failed'));
  await page.goto('/');
  await expect(page.getByRole('status')).toContainText('界面加载失败');
  await expect(page.getByRole('button', { name: '重新加载' })).toBeEnabled();
});
