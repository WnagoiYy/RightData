import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { connectFixNative } from './platform-fix-cdp.mjs';
import { api, login, manifest, out, saveJson } from './platform-audit-lib.mjs';

const browser = await connectFixNative();
const page = browser.contexts()[0].pages().find(item => item.url().includes(':1420'));
const token = (await login()).accessToken;
const meta = await manifest();
const report = { time: new Date().toISOString(), checks: [] };
page.setDefaultTimeout(15000);
const configs = () => api('/api/v1/configs', { token });
try {
  const original = (await configs()).items.find(item => item.id === meta.prefix + '-board');
  const copyName = '验收·看板缺省兼容修复副本';
  const existing = (await configs()).items.find(item => item.name === copyName);
  await page.goto('http://localhost:1420/#dashboards');
  const originalRow = page.getByRole('row').filter({ has: page.getByRole('button', { name: original.name, exact: true }) });
  await originalRow.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('region', { name: '看板编辑', exact: true });
  await expect(editor.locator('.dashboard-properties')).toContainText('组件筛选');
  await page.screenshot({ path: fileURLToPath(new URL('frontend-dashboard-original.png', out)) });
  await editor.getByRole('button', { name: '返回列表', exact: true }).click();
  if (existing) await page.getByRole('row').filter({ has: page.getByRole('button', { name: copyName, exact: true }) }).getByRole('button', { name: '编辑', exact: true }).click();
  else await originalRow.getByRole('button', { name: '复制', exact: true }).click();
  await editor.getByLabel('看板名称', { exact: true }).fill(copyName);
  await editor.locator('.dashboard-properties').getByLabel('组件标题', { exact: true }).fill('城市订单（兼容验证）');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(async () => (await configs()).items.find(item => item.name === copyName)?.body.widgets[0].title).toBe('城市订单（兼容验证）');
  const savedConfigs = (await configs()).items;
  const unchanged = savedConfigs.find(item => item.id === original.id);
  const copy = savedConfigs.find(item => item.name === copyName);
  assert.equal(unchanged.version, original.version);
  assert.equal(unchanged.ownerId, original.ownerId);
  assert.notEqual(copy.id, original.id);
  report.checks.push({ name: 'original-dashboard-edit-and-copy-save', originalId: original.id, originalVersion: original.version, originalUnchanged: true, copyId: copy.id });
  await saveJson('frontend-editors-results.json', report);

  const cdnRequests = [];
  const blockCdn = route => { cdnRequests.push(route.request().url()); return route.abort(); };
  await page.route('https://cdn.jsdelivr.net/**', blockCdn);
  await page.goto('http://localhost:1420/#bulletins');
  await page.getByRole('row').filter({ has: page.getByRole('button', { name: '验收·纯代码通报', exact: true }) }).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(page.getByLabel('通报 HTML 源码')).toBeVisible({ timeout: 30000 });
  assert.deepEqual(cdnRequests, []);
  await page.screenshot({ path: fileURLToPath(new URL('frontend-bulletin-offline.png', out)) });
  report.checks.push({ name: 'native-cold-bulletin-with-cdn-blocked', monacoReady: true, cdnRequests });
  await page.unroute('https://cdn.jsdelivr.net/**', blockCdn);

  await page.goto('http://localhost:1420/#resource:' + meta.prefix + '-screen-menu');
  const screen = page.frameLocator('iframe[title="数据大屏"]');
  await expect(screen.locator('#row-count')).toHaveText('125', { timeout: 30000 });
  const before = await page.locator('iframe[title="数据大屏"]').getAttribute('src');
  await screen.locator('body').evaluate(body => {
    const script = body.ownerDocument.createElement('script');
    script.src = 'missing-verification-resource.js';
    body.append(script);
  });
  await expect.poll(() => page.locator('iframe[title="数据大屏"]').getAttribute('src').catch(() => before)).not.toBe(before);
  await expect(screen.locator('#row-count')).toHaveText('125', { timeout: 30000 });
  report.checks.push({ name: 'native-asset-failure-recovery', injectedMissingAsset: true, rowsAfterRecovery: 125 });
  await page.screenshot({ path: fileURLToPath(new URL('frontend-screen-recovered.png', out)) });
  await saveJson('frontend-editors-results.json', report);
  console.log(JSON.stringify(report));
} finally {
  await api('/api/v1/auth/logout', { token, method: 'POST' });
  await browser.close();
}
