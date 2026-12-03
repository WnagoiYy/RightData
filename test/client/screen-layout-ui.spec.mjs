import { readFile } from 'node:fs/promises';
import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function example(name) {
  const directory = new URL(`../../server/app/example-screens/${name}/`, import.meta.url);
  const [html, css, js] = await Promise.all(['index.html', 'screen.css', 'screen.js'].map(file => readFile(new URL(file, directory), 'utf8')));
  return html.replace('<link rel="stylesheet" href="./screen.css">', () => `<style>${css}</style>`)
    .replace('<script type="module" src="./screen.js"></script>', () => `<script type="module">${js}</script>`);
}

async function installExamples(page) {
  const control = await installNativeMock(page);
  control.screenEntries.set('1.0.0', await example('sales-pulse'));
  control.screenEntries.set('2.0.0', await example('fulfillment-board'));
  for (const id of ['daily-screen', 'secondary-screen']) control.configs.get(id).body.definitionIds = ['example-query-sales-orders'];
  control.rows = Array.from({ length: 120 }, (_, index) => ({ order_id: index + 1, quantity: 1 + index % 5, order_date: `2026-10-${String(1 + index % 24).padStart(2, '0')}`, region: ['华东', '华北', '华南', '西南'][index % 4], product: ['显示器', '移动硬盘', '机械键盘', '扩展坞', '电脑支架', '无线鼠标'][index % 6], amount: 200 + index * 31, status: ['已完成', '已发货', '待发货'][index % 3] }));
  return control;
}

async function assertFits(page) {
  await expect.poll(async () => page.locator('.rd-screen-presentation').evaluate(element => {
    const frame = element.querySelector('iframe').getBoundingClientRect();
    const screen = element.getBoundingClientRect();
    return Math.max(Math.abs(frame.width - screen.width), Math.abs(frame.height - screen.height));
  })).toBeLessThan(2);
  const metrics = await page.locator('.rd-screen-presentation').evaluate(element => {
    const frame = element.querySelector('iframe');
    const area = document.querySelector('.app-content').getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const picture = frame.getBoundingClientRect();
    return { area: { x: area.x, y: area.y, width: area.width, height: area.height }, screen: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, frame: { width: picture.width, height: picture.height }, scroll: element.scrollHeight - element.clientHeight, pageScroll: document.documentElement.scrollHeight - innerHeight };
  });
  for (const key of ['x', 'y', 'width', 'height']) expect(Math.abs(metrics.screen[key] - metrics.area[key])).toBeLessThan(2);
  expect(Math.abs(metrics.frame.width - metrics.screen.width)).toBeLessThan(2);
  expect(Math.abs(metrics.frame.height - metrics.screen.height)).toBeLessThan(2);
  expect(metrics.scroll).toBeLessThan(2);
  expect(metrics.pageScroll).toBeLessThan(2);
  const inside = await page.frameLocator('iframe[title="数据大屏"]').locator('body').evaluate(body => {
    const root = document.documentElement;
    const main = body.querySelector('main').getBoundingClientRect();
    return { width: innerWidth, height: innerHeight, mainBottom: main.bottom, mainRight: main.right, overflow: Math.max(root.scrollHeight - innerHeight, root.scrollWidth - innerWidth), scrolling: [...body.querySelectorAll('*')].filter(element => ['auto', 'scroll'].includes(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1).map(element => element.className) };
  });
  expect(inside.mainBottom).toBeLessThanOrEqual(inside.height + 1);
  expect(inside.mainRight).toBeLessThanOrEqual(inside.width + 1);
  expect(inside.overflow).toBeLessThan(2);
  expect(inside.scrolling).toEqual([]);
}

test('大屏贴满内容区，在窗口缩放和侧栏变化时完整展示两套实际模板', async ({ page }) => {
  test.setTimeout(90000);
  const control = await installExamples(page);
  await page.goto('/#screens');
  const frame = page.frameLocator('iframe[title="数据大屏"]');
  await expect(frame.locator('#status')).toContainText('120 条');
  await expect(page.locator('.rd-screen-gallery > .toolbar, .rd-screen-runtime-toolbar')).toHaveCount(0);
  await expect(page.locator('.rd-screen-presentation > .rd-resource-fullscreen-actions button')).toHaveCount(2);
  for (const [width, height] of [[1920, 1080], [1440, 900], [980, 650]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => {
      const box = await page.locator('.rd-screen-frame').boundingBox();
      const stage = await page.locator('.rd-screen-presentation').boundingBox();
      return Math.abs(box.height - stage.height);
    }).toBeLessThan(2);
    await assertFits(page);
    await page.screenshot({ path: `../test/results/screen-sales-${width}.png` });
  }
  await frame.locator('#region').selectOption('华东');
  await expect(frame.locator('#orders')).toHaveText('30 笔订单');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('.header-menu-toggle').click();
  await expect.poll(async () => (await page.locator('.app-sider').boundingBox()).width).toBe(64);
  await assertFits(page);

  control.screenPublication = { ...control.screenPublication, publishedVersion: control.screenVersions.get('2.0.0') };
  await page.reload();
  await expect(frame.locator('.operations-screen')).toBeVisible();
  await expect(frame.locator('#status')).toContainText('120');
  await assertFits(page);
  await page.screenshot({ path: '../test/results/screen-fulfillment-1440.png' });
});

test('全屏内切换大屏保持全屏，退出恢复贴满布局，单个大屏不显示切换', async ({ page }) => {
  const control = await installExamples(page);
  await page.goto('/#screens');
  await expect(page.frameLocator('iframe').locator('#status')).toContainText('120 条');
  await page.getByRole('button', { name: '进入全屏' }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.classList.contains('rd-screen-presentation'))).toBe(true);
  const previous = control.screenPrepares.at(-1).result.baseUrl;
  control.screenCache.set('secondary-screen', '1.0.0');
  control.screenPublication.publishedVersion = control.screenVersions.get('2.0.0');
  await page.getByRole('button', { name: '切换大屏' }).click();
  await page.getByRole('menuitem', { name: '备用数据大屏', exact: true }).click();
  await expect.poll(() => control.screenPrepares.at(-1)?.resourceId).toBe('secondary-screen');
  await expect.poll(() => control.screenReleases).toContain(previous);
  await expect(page.frameLocator('iframe').locator('.operations-screen')).toBeVisible();
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  await page.getByRole('button', { name: '退出全屏' }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBe(null);
  await assertFits(page);
  control.configs.get('daily-screen').body.enabled = false;
  await page.reload();
  await expect(page.getByRole('button', { name: '切换大屏' })).toHaveCount(0);
});

test('配置管理启用标签与用户管理的正常标签使用相同浅色背景', async ({ page }) => {
  await installNativeMock(page);
  await page.goto('/#users');
  const normal = page.locator('.ant-tag').filter({ hasText: /^正常$/ }).first();
  await expect(normal).toBeVisible();
  const appearance = element => { const style = getComputedStyle(element); return { color: style.color, background: style.backgroundColor, border: style.borderColor }; };
  const expected = await normal.evaluate(appearance);
  await page.goto('/#screen-resources');
  const enabled = page.locator('.ant-tag').filter({ hasText: /^启用$/ }).first();
  await expect(enabled).toBeVisible();
  expect(await enabled.evaluate(appearance)).toEqual(expected);
  await page.screenshot({ path: '../test/results/screen-status-tags.png' });
});
