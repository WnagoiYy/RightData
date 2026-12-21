import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from '../../client/node_modules/playwright/index.mjs';
import { installNativeMock } from './mock-native.mjs';

const dist = new URL(process.env.RIGHTDATA_TEST_DIST || '../../client/dist/', import.meta.url);
const { app } = JSON.parse(await readFile(new URL('../../client/src-tauri/tauri.conf.json', import.meta.url)));
const origin = 'http://tauri.localhost';
const browser = await chromium.launch({ channel: 'msedge' });

try {
  const page = await browser.newPage({ userAgent: process.env.RIGHTDATA_STYLE_USER_AGENT || undefined });
  await page.addInitScript(() => {
    window.styleViolations = [];
    document.addEventListener('securitypolicyviolation', event => {
      if (event.effectiveDirective.startsWith('style-src')) window.styleViolations.push(event.blockedURI);
    });
  });
  const control = await installNativeMock(page, { authenticated: false });
  await page.route(origin + '/**', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname !== '/') {
      const body = await readFile(new URL('.' + pathname, dist));
      const type = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', woff2: 'font/woff2' }[pathname.split('.').at(-1)];
      return route.fulfill({ body, contentType: type || 'application/octet-stream' });
    }
    let body = await readFile(new URL('index.html', dist), 'utf8');
    const script = body.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    let policy = app.security.csp;
    if (script) {
      const hash = createHash('sha256').update(script).digest('base64');
      policy = policy.replace('script-src ', `script-src 'sha256-${hash}' `);
    }
    if (body.includes('<style>')) {
      // Tauri gives the document's inline styles a nonce and appends it to style-src.
      const nonce = 'cmVsZWFzZS1zdHlsZS1jaGVjaw==';
      body = body.replaceAll('<style>', `<style nonce="${nonce}">`);
      policy = policy.replace('style-src ', `style-src 'nonce-${nonce}' `);
    }
    return route.fulfill({ body, contentType: 'text/html', headers: { 'Content-Security-Policy': policy } });
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '用户登录' }).waitFor();
  const button = await page.getByRole('button', { name: '登录', exact: true }).evaluate(node => {
    const style = getComputedStyle(node);
    return { background: style.backgroundColor, width: node.getBoundingClientRect().width };
  });
  const blockedStyle = await page.evaluate(() => window.styleViolations);
  console.log(JSON.stringify({ button, blockedStyleCount: blockedStyle.length }));
  assert.equal(blockedStyle.length, 0, 'Production CSP blocked a runtime stylesheet');
  assert.equal(button.background, 'rgb(0, 102, 255)');
  assert.ok(button.width >= 200, 'Login button should fill the form');

  assert.equal(await page.getByRole('button', { name: '连接设置', exact: true }).count(), 0);
  assert.equal(await page.getByRole('dialog', { name: '连接设置' }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.styleViolations), []);

  control.authenticated = true;
  await page.reload();
  for (const [path, selector] of [
    ['users', '.workspace-table .ant-table-thead'],
    ['data', '.app-content .ant-select'],
    ['resource:daily-menu', '.rd-report-runtime .ant-table-thead'],
  ]) {
    await page.goto(`${origin}/#${path}`);
    await page.locator(`${selector}:visible`).first().waitFor({ timeout: 15000 });
    assert.deepEqual(await page.evaluate(() => window.styleViolations), [], path);
    console.log(`Styles loaded: ${path}`);
  }

  control.authenticated = false;
  control.update = { available: true, configured: true, version: '0.1.11', currentVersion: '0.1.10', source: 'public' };
  control.requests.length = 0;
  let finishDownload;
  control.updateDownloadGate = new Promise(resolve => { finishDownload = resolve; });
  await page.reload();
  await page.getByText('正在下载更新 0.1.11', { exact: true }).waitFor();
  const progress = page.locator('.startup-update').getByRole('progressbar');
  await progress.waitFor();
  await page.waitForFunction(() => typeof window.emitUpdateProgress === 'function');
  await page.evaluate(() => window.emitUpdateProgress(47));
  await page.getByText('47%', { exact: true }).waitFor();
  assert.equal(await progress.getAttribute('aria-valuenow'), '47');
  const bounds = await progress.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(Math.abs(bounds.x + bounds.width / 2 - viewport.width / 2) < 4);
  assert.ok(Math.abs(bounds.y - viewport.height / 2) < 60);
  assert.equal(await page.locator('.ant-notification-notice').count(), 0);
  await page.evaluate(() => window.emitUpdateProgress(100));
  await page.getByText('正在验证安装包 0.1.11', { exact: true }).waitFor();
  assert.ok(control.requests.every(item => item.command !== 'client_update_install'));
  finishDownload();
  await page.locator('[role="progressbar"][aria-valuenow="100"]').waitFor();
  await page.getByText('正在安装更新 0.1.11', { exact: true }).waitFor();
  assert.equal(await page.locator('.ant-notification-notice').count(), 0);
  const updateCommands = control.requests.filter(item => item.command.startsWith('client_update_'));
  assert.deepEqual(updateCommands, [
    { command: 'client_update_check', startup: true },
    { command: 'client_update_download', version: '0.1.11' },
    { command: 'client_update_install', version: '0.1.11', automatic: true },
  ]);
  assert.ok(control.requests.every(item => item.command !== 'auth_login'));
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.styleViolations), []);
  console.log('Startup update verified and started before login without an application confirmation');

  control.updateDownloadGate = undefined;
  control.updateDownloadError = { code: 'update_size_mismatch', message: '安装包长度与发布清单不一致' };
  control.requests.length = 0;
  await page.reload();
  await page.getByText('客户端更新失败', { exact: true }).waitFor();
  await page.getByText('安装包长度与发布清单不一致').waitFor();
  assert.equal(await page.locator('.ant-notification-notice').count(), 0);
  await page.getByRole('button', {name:'重试'}).click();
  await page.waitForFunction(() => document.body.textContent.includes('客户端更新失败'));
  await page.getByRole('button', {name:'继续启动'}).click();
  assert.equal(control.requests.filter(item => item.command === 'client_update_download').length, 2);
  await page.getByRole('heading', { name: '用户登录' }).waitFor();
  assert.ok(control.requests.every(item => item.command !== 'client_update_install'));
} finally {
  await browser.close();
}
