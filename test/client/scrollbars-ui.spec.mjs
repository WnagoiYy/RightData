import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

// Run the same regressions against WebKit with RIGHTDATA_TEST_BROWSER=webkit.
const webkit = process.env.RIGHTDATA_TEST_BROWSER === 'webkit';
test.use({
  browserName: webkit ? 'webkit' : 'chromium',
  channel: webkit ? '' : 'msedge',
  launchOptions: webkit ? {} : { ignoreDefaultArgs: ['--hide-scrollbars'] },
  trace: 'off',
});

const metrics = element => ({
  vertical: element.scrollHeight - element.clientHeight,
  horizontal: element.scrollWidth - element.clientWidth,
  gutter: element.offsetWidth - element.clientWidth,
  overflowY: getComputedStyle(element).overflowY,
  scrollTop: element.scrollTop,
});

test('user menu opens only on click and does not create a document scrollbar or shift the header', async ({ page }) => {
  await installNativeMock(page);
  await page.goto('/#users');
  const user = page.locator('.user-button');
  await expect(user).toBeVisible();
  expect(await page.evaluate(() => [document.documentElement, document.body, document.querySelector('.app-shell')].map(element => getComputedStyle(element).overflow))).toEqual(['hidden', 'hidden', 'hidden']);
  for (const viewport of [{ width: 1440, height: 900 }, { width: 980, height: 640 }, { width: 390, height: 640 }]) {
    await page.setViewportSize(viewport);
    await page.mouse.move(0, 0);
    await expect(page.locator('.ant-dropdown:visible')).toHaveCount(0);
    const before = await user.boundingBox();
    const sampling = page.evaluate(async () => {
      const frames = [];
      for (let index = 0; index < 100; index++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const root = document.documentElement;
        const button = document.querySelector('.user-button').getBoundingClientRect();
        frames.push({ width: root.clientWidth, overflowX: root.scrollWidth - root.clientWidth, overflowY: root.scrollHeight - root.clientHeight, x: button.x });
      }
      return frames;
    });
    await page.mouse.move(before.x + before.width - 2, before.y + before.height / 2);
    const profile = page.getByRole('menuitem', { name: '个人资料' });
    await page.waitForTimeout(350);
    await expect(profile).toBeHidden();
    await user.click();
    await expect(profile).toBeVisible();
    const frames = await sampling;
    expect(frames.filter(frame => frame.overflowX > 0 || frame.overflowY > 0 || Math.abs(frame.x - before.x) > 0.5)).toEqual([]);
    await page.mouse.click(10, 10);
    await expect(profile).toBeHidden();
    await user.click();
    await page.getByRole('menuitem', { name: /连接设置/ }).click();
    await expect(page.getByRole('dialog', { name: '连接设置' })).toBeVisible();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
});

async function expectAligned(table) {
  await expect.poll(() => table.evaluate(element => {
    const headers = [...element.querySelectorAll('.ant-table-header th:not(.ant-table-cell-scrollbar)')];
    const cells = [...element.querySelector('.ant-table-body .ant-table-row')?.children || []];
    if (!cells.length || headers.length !== cells.length) return Infinity;
    return Math.max(...headers.map((header, index) => Math.abs(header.getBoundingClientRect().left - cells[index].getBoundingClientRect().left)));
  })).toBeLessThan(1.5);
}

test('tables show scrollbars only for overflowing content and retain header alignment', async ({ page }, testInfo) => {
  const control = await installNativeMock(page);
  control.users = [control.user];
  await page.goto('/#users');
  const table = page.locator('.keep-alive-page:not([hidden]) .workspace-table');
  const body = table.locator('.ant-table-body');
  await expect(table.locator('.ant-table-row')).toHaveCount(1);
  await expect.poll(() => body.evaluate(metrics)).toMatchObject({ vertical: 0, horizontal: 0 });
  await expectAligned(table);
  await page.screenshot({ path: testInfo.outputPath('users-one-row.png'), animations: 'disabled' });
  await page.getByPlaceholder('查找用户').fill('不存在的用户');
  await expect(table.locator('.ant-table-placeholder')).toBeVisible();
  await expect.poll(() => body.evaluate(metrics)).toMatchObject({ vertical: 0, horizontal: 0 });

  control.logs = Array.from({ length: 50 }, (_, index) => ({ id: `row-${index}`, createdAt: '2026-10-23T00:00:00Z', actorId: 'test-user', action: 'GET', target: `/api/v1/datasets/${index}`, outcome: 'success', durationMs: 12 }));
  await page.goto('/#access-log');
  await expect(table.locator('.ant-table-row')).toHaveCount(50);
  await expect.poll(async () => (await body.evaluate(metrics)).vertical).toBeGreaterThan(0);
  await expectAligned(table);
  const header = await table.locator('.ant-table-header').boundingBox();
  await body.evaluate(element => { element.scrollTop = 400; });
  await expect.poll(async () => (await body.evaluate(metrics)).scrollTop).toBeGreaterThan(0);
  expect((await table.locator('.ant-table-header').boundingBox()).y).toBe(header.y);
  expect((await body.evaluate(metrics)).gutter).toBeLessThanOrEqual(8);
  await page.mouse.move(800, 20);
  await page.screenshot({ path: testInfo.outputPath('table-overflow.png'), animations: 'disabled' });

  for (const width of [980, 390]) {
    await page.setViewportSize({ width, height: 640 });
    await expect.poll(async () => (await body.evaluate(metrics)).horizontal).toBeGreaterThan(0);
    await body.evaluate(element => { element.scrollLeft = element.scrollWidth; });
    await expectAligned(table);
    await page.getByPlaceholder('筛选当前页日志').fill('没有匹配结果');
    await expect(table.locator('.ant-table-placeholder')).toBeVisible();
    await expect.poll(async () => (await body.evaluate(metrics)).vertical).toBe(0);
    await page.screenshot({ path: testInfo.outputPath(`empty-horizontal-${width}.png`), animations: 'disabled' });
    await page.getByPlaceholder('筛选当前页日志').fill('');
    await expect(table.locator('.ant-table-row')).toHaveCount(50);
  }
});

test('menu thumb appears on hover and keyboard focus without shifting menu items', async ({ page }, testInfo) => {
  await installNativeMock(page);
  await page.goto('/#users');
  const menu = page.locator('.app-sider .side-menu');
  const thumb = () => menu.evaluate(element => getComputedStyle(element).getPropertyValue('--rd-scrollbar-thumb').trim());
  await expect(menu).toBeVisible();
  await page.mouse.move(800, 20);
  await expect.poll(thumb).toBe('transparent');
  const before = await menu.locator('.ant-menu-item').first().boundingBox();
  await menu.hover();
  await expect.poll(thumb).toBe('#b8c1ce');
  expect(await menu.locator('.ant-menu-item').first().boundingBox()).toEqual(before);
  await page.screenshot({ path: testInfo.outputPath('menu-hover.png'), animations: 'disabled' });
  await page.mouse.move(800, 20);
  await expect.poll(thumb).toBe('transparent');
  await page.keyboard.press('Tab');
  await menu.locator('.ant-menu-item').first().focus();
  await expect.poll(thumb).toBe('#b8c1ce');

  await page.setViewportSize({ width: 390, height: 640 });
  await page.getByRole('button', { name: '打开菜单', exact: true }).click();
  const drawerMenu = page.locator('.mobile-menu-drawer .side-menu');
  await expect(drawerMenu).toBeVisible();
  expect((await drawerMenu.evaluate(metrics)).vertical).toBeGreaterThan(0);
  await drawerMenu.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect.poll(async () => (await drawerMenu.evaluate(metrics)).scrollTop).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath('menu-narrow.png'), animations: 'disabled' });
});

test('文件管理固定操作列在短表和长表、横向滚动和缩放后对齐', async ({ page }) => {
  const control = await installNativeMock(page);
  for (const count of [2, 40]) {
    control.files = Array.from({length: count}, (_, i) => ({...control.files[0], id: 'f'+i, name: '文件'+i}));
    await page.setViewportSize({width:1040,height:650});
    if (count === 2) await page.goto('/#files');
    else await page.reload();
    const table = page.locator('.rb-browser:visible .workspace-table');
    const body = table.locator('.ant-table-body');
    await expect(table.locator('tr[data-row-key]')).toHaveCount(count);
    await expect.poll(async () => (await body.evaluate(metrics)).vertical > 0).toBe(count > 2);
    await expect.poll(async () => (await body.evaluate(metrics)).horizontal).toBeGreaterThan(0);
    for (const fraction of [0, 0.5, 1]) {
      await body.evaluate((el,f)=>{el.scrollLeft = f*(el.scrollWidth-el.clientWidth)}, fraction);
      await expectAligned(table);
    }
    await page.setViewportSize({width:1650,height:850});
    await expectAligned(table);
  }
});
