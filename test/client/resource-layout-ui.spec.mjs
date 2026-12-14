import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function checkHorizontalBounds(page) {
  await expect.poll(() => page.locator('.app-content, .rd-resource-view, .rd-config-runtime, .dashboard-view-canvas-scroll').evaluateAll(nodes =>
    nodes.map(node => node.scrollWidth - node.clientWidth).reduce((max, value) => Math.max(max, value), 0)
  )).toBeLessThanOrEqual(1);
}

test('看板工具栏紧凑，缩放不产生虚假滚动，长画布仍可滚到底部', async ({ page }, testInfo) => {
  const control = await installNativeMock(page);
  const board = control.configs.get('daily-board');
  board.body.editorVersion = 2;
  board.body.widgets = [{ id: 'city', title: '城市金额', type: 'bar', definitionId: 'daily-query', categoryField: '地市', valueField: '金额', aggregation: 'sum', layouts: { lg: { x: 0, y: 0, w: 12, h: 5 }, md: { x: 0, y: 0, w: 8, h: 5 }, sm: { x: 0, y: 0, w: 4, h: 5 } } }];
  await page.goto('/#resource:board-menu');
  const toolbar = page.locator('.app-header .rd-resource-toolbar-actions');
  const scroll = page.locator('.dashboard-view-canvas-scroll');
  await expect(page.locator('.dashboard-widget')).toBeVisible();
  await expect.poll(async () => (await toolbar.boundingBox()).height).toBeLessThanOrEqual(36);
  await checkHorizontalBounds(page);
  await expect.poll(() => scroll.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('dashboard.png') });
  const before = control.requests.length;
  await toolbar.getByRole('button', { name: '刷新数据' }).click();
  await expect.poll(() => control.requests.slice(before).filter(item => item.path?.includes('/execute')).length).toBeGreaterThan(0);
  await toolbar.getByRole('button', { name: '进入全屏' }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  await checkHorizontalBounds(page);
  await page.locator('.rd-resource-fullscreen').getByRole('button', { name: '退出全屏' }).click();
  for (const width of [900, 600, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await checkHorizontalBounds(page);
    await expect(toolbar.getByRole('button', { name: '进入全屏' })).toBeInViewport();
  }
  board.body.widgets.push({ ...structuredClone(board.body.widgets[0]), id: 'bottom', title: '底部图表', layouts: { lg: { x: 0, y: 5, w: 12, h: 28 }, md: { x: 0, y: 5, w: 8, h: 28 }, sm: { x: 0, y: 5, w: 4, h: 28 } } });
  await page.reload();
  await expect(page.locator('.dashboard-widget[data-widget-id="bottom"]')).toBeAttached();
  await expect.poll(() => scroll.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(100);
  await checkHorizontalBounds(page);
  await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(page.locator('.dashboard-widget[data-widget-id="bottom"]')).toBeInViewport();
  const bottom = await page.locator('.dashboard-widget[data-widget-id="bottom"]').boundingBox();
  const viewport = await scroll.boundingBox();
  expect(bottom.y + bottom.height).toBeLessThanOrEqual(viewport.y + viewport.height + 1);
  await expect(toolbar).toBeInViewport();
});

for (const withParameters of [false, true]) {
  test(`通报${withParameters ? '有参数' : '无参数'}时操作同栏，窄窗口内容内部滚动`, async ({ page }, testInfo) => {
    const control = await installNativeMock(page);
    const bulletin = control.configs.get('daily-bulletin');
    if (withParameters) bulletin.body.parameters = [{ key: 'city', label: '地市', type: 'text' }];
    await page.goto('/#resource:bulletin-menu');
    const toolbar = page.locator('.app-header .rd-resource-toolbar-actions');
    await expect(page.frameLocator('iframe[title="通报内容"]').locator('#result')).toContainText('已加载 4 条记录');
    await expect.poll(async () => (await toolbar.boundingBox()).height).toBeLessThanOrEqual(withParameters ? 64 : 36);
    await checkHorizontalBounds(page);
    await page.screenshot({ path: testInfo.outputPath('bulletin.png') });
    if (withParameters) {
      await toolbar.getByRole('button', { name: '筛选条件' }).click();
      await page.getByLabel('地市').fill('贵阳');
      await page.getByRole('button', { name: '查询', exact: true }).click();
      await toolbar.getByRole('button', { name: '筛选条件' }).click();
      await expect.poll(() => control.requests.some(item => item.body?.params?.city === '贵阳')).toBe(true);
    }
    await toolbar.getByRole('button', { name: '进入全屏' }).click();
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
    await page.locator('.rd-resource-fullscreen').getByRole('button', { name: '退出全屏' }).click();
    await page.setViewportSize({ width: 600, height: 600 });
    await checkHorizontalBounds(page);
    await expect(toolbar.getByRole('button', { name: '进入全屏' })).toBeInViewport();
    await expect.poll(() => page.locator('.rd-config-runtime').evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
  });
}

test('看板和通报切换时顶栏只操作当前资源，离开后清空', async ({ page }) => {
  const control = await installNativeMock(page);
  const actions = page.locator('.resource-header-slot .rd-resource-toolbar-actions');
  await page.goto('/#resource:board-menu');
  await expect(actions).toHaveCount(1);
  await page.evaluate(() => { location.hash = '#resource:bulletin-menu'; });
  await expect(page.frameLocator('iframe[title="通报内容"]').locator('#result')).toContainText('已加载');
  await expect(actions).toHaveCount(1);
  await actions.getByRole('button', { name: '导出', exact: true }).click();
  await page.getByRole('menuitem', { name: 'PNG', exact: true }).click();
  await expect.poll(() => control.saves.map(file => file.suggestedName)).toEqual(['权益日报.png']);
  expect(control.saves[0].bytes.slice(0, 4)).toEqual([137, 80, 78, 71]);
  await page.evaluate(() => { location.hash = '#overview'; });
  await expect(actions).toHaveCount(0);
});
