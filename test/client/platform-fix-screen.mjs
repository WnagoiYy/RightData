import { fileURLToPath } from 'node:url';
import { expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { connectFixNative } from './platform-fix-cdp.mjs';
import { localPassword, manifest, out, saveJson } from './platform-audit-lib.mjs';

const browser = await connectFixNative();
const page = browser.contexts()[0].pages().find(item => item.url().includes(':1420')) ?? browser.contexts()[0].pages()[0];
const meta = await manifest();
const report = { time: new Date().toISOString(), stages: [], failures: [] };
page.setDefaultTimeout(15000);
page.on('requestfailed', request => report.failures.push({ url: request.url().replace(/(rd-screen\.localhost\/)\w+/g, '$1<grant>'), reason: request.failure()?.errorText, type: request.resourceType() }));
page.on('pageerror', error => report.failures.push({ message: error.message }));
await page.addInitScript(() => {
  window.__screenAssetFailures = 0;
  addEventListener('message', event => { if (event.data?.type === 'rightdata:asset-error') window.__screenAssetFailures += 1; });
});
try {
  await page.goto('http://localhost:1420');
  if (await page.getByRole('button', { name: '登录', exact: true }).isVisible()) {
    await page.getByLabel('账号或手机号', { exact: true }).fill('admin');
    await page.getByLabel('密码', { exact: true }).fill(localPassword());
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 30000 });
  await page.evaluate(id => { location.hash = 'resource:' + id; }, meta.prefix + '-screen-menu');
  for (const name of ['initial', ...Array.from({ length: 10 }, (_, index) => 'reload-' + (index + 1))]) {
    if (name !== 'initial') await page.reload();
    const frame = page.frameLocator('iframe[title="数据大屏"]');
    let passed = true;
    try { await expect(frame.locator('#row-count')).toHaveText('125', { timeout: 20000 }); } catch { passed = false; }
    const text = await frame.locator('body').innerText().catch(() => page.locator('body').innerText());
    report.stages.push({ name, passed, assetFailuresRecovered: await page.evaluate(() => window.__screenAssetFailures ?? 0), text: text.slice(0, 600) });
    if (name === 'initial' || name === 'reload-10' || !passed) await page.screenshot({ path: fileURLToPath(new URL('frontend-screen-' + name + '.png', out)) });
    await saveJson('frontend-screen-results.json', report);
    console.log(JSON.stringify({ name, passed, text: text.slice(0, 100) }));
  }
  if (report.stages.some(stage => !stage.passed)) process.exitCode = 1;
} finally { await browser.close(); }
