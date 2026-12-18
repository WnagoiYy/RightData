import { fileURLToPath } from 'node:url';
import { expect, test } from './cdp-test.mjs';

const entry = 'http://135.10.141.31:9000/dacp/console/frame?menuActive=sql-query';
const missing = '<h1>404</h1>对不起，您访问的页面不存在！<button>返回首页(2秒自动返回)</button>';
test.beforeEach(async ({ page }) => {
  await page.addInitScript({ path: fileURLToPath(new URL('../../client/src-tauri/src/dacp-recovery.js', import.meta.url)) });
});

test('重新显示时只恢复 404，正常 SQL 页面不重载', async ({ page }) => {
  let visits = 0;
  await page.route('**/*', route => {
    visits++;
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<textarea>select 404</textarea>' });
  });
  await page.goto(entry);
  const resume = () => page.evaluate(() => window.dispatchEvent(new Event('rightdata:dacp-resume')));
  await resume();
  await expect(page.locator('textarea')).toHaveValue('select 404');
  expect(visits).toBe(1);
  await page.evaluate(html => {
    document.body.innerHTML = html;
    window.dispatchEvent(new Event('rightdata:dacp-resume'));
  }, missing);
  await expect(page.locator('textarea')).toHaveValue('select 404');
  expect(visits).toBe(2);
});

test('入口持续返回 404 时只重试一次', async ({ page }) => {
  let visits = 0;
  await page.route('**/*', route => {
    visits++;
    return route.fulfill({ status: 404, contentType: 'text/html; charset=utf-8', body: missing });
  });
  await page.goto(entry, { waitUntil: 'commit' });
  await expect.poll(() => visits).toBe(2);
  await expect(page.getByRole('heading')).toHaveText('404');
  await page.evaluate(() => window.dispatchEvent(new Event('rightdata:dacp-resume')));
  await page.waitForTimeout(2000);
  expect(visits).toBe(2);
});

test('失效警告不阻塞窗口，正常确认框仍可使用', async ({page}) => {
  await page.addInitScript({ path: fileURLToPath(new URL('../../client/src-tauri/src/dacp-expiry.js', import.meta.url)) });
  const dialogs = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  let redirects = 0;
  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/dacp/login') {
      redirects++;
      return route.abort();
    }
    return route.fulfill({contentType:'text/html', body:'<main>SQL</main>'});
  });
  await page.goto(entry);
  await page.evaluate(() => {
    confirm('确认删除记录？');
    for (let i = 0; i < 20; i++) {
      alert('登录已失效，请重新登录');
      confirm('会话超时');
    }
  });
  await expect.poll(() => redirects).toBe(1);
  expect(dialogs).toEqual(['确认删除记录？']);
});
