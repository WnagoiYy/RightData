import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';
import { fileURLToPath } from 'node:url';

test('资源编辑留在主内容区，普通表单使用紧凑弹窗，标签保持同行', async ({ page }) => {
  test.setTimeout(120000);
  await installNativeMock(page);
  const discard = async () => {
    const warning = page.getByRole('dialog').filter({ hasText: '放弃未保存的修改？' });
    await expect(warning).toBeVisible();
    await expect(warning).not.toHaveClass(/ant-zoom-(enter|appear)/);
    await warning.getByRole('button', { name: '放弃修改', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  };
  for (const width of [1440, 980, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [route, name] of [['reports', '报表'], ['dashboards', '看板'], ['bulletins', '通报'], ['screen-resources', '大屏']]) {
      await page.goto(`/#${route}`);
      await page.getByRole('button', { name: `新增${name}`, exact: true }).click();
      const editor = page.getByRole('region', { name: `${name}编辑`, exact: true });
      await expect(editor).toBeVisible();
      await expect(editor.locator('.page-loading, .rd-config-editor-loading')).toHaveCount(0);
      if (route === 'bulletins') await expect(editor.locator('.monaco-editor .view-lines')).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.locator('.ant-drawer-open')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${route}/${width}`).toBeLessThanOrEqual(2);
      await page.screenshot({ animations: 'disabled', path: fileURLToPath(new URL(`../results/editor-${route}-${width}.png`, import.meta.url)) });
      await editor.getByRole('button', { name: '返回列表', exact: true }).click();
      await discard();
    }
    for (const [route, label] of [['roles', '新增角色'], ['menus', '新增一级菜单'], ['queries', '新增查询定义']]) {
      await page.goto(`/#${route}`);
      await page.getByRole('button', { name: label, exact: true }).click();
      const modal = page.getByRole('dialog');
      await expect(modal).toBeVisible();
      await expect(page.locator('.ant-drawer-open')).toHaveCount(0);
      const field = modal.locator('.rd-config-field').first();
      const sameRow = await field.evaluate(element => { const label = element.firstElementChild.getBoundingClientRect(); const control = element.lastElementChild.getBoundingClientRect(); return Math.abs(label.y + label.height / 2 - control.y - control.height / 2) < 5; });
      expect(sameRow, `${route}/${width}`).toBe(true);
      expect((await modal.boundingBox()).width).toBeLessThanOrEqual(Math.min(900, width));
      await page.screenshot({ animations: 'disabled', path: fileURLToPath(new URL(`../results/editor-${route}-${width}.png`, import.meta.url)) });
      await modal.getByRole('button', { name: '关闭', exact: true }).click();
      await discard();
    }
  }
});

test('字体只读取客户端本地资源', async ({ page, baseURL }) => {
  await installNativeMock(page);
  const fonts = [];
  page.on('request', request => { if (/\.(woff2?|ttf)(\?|$)/i.test(request.url())) fonts.push(request.url()); });
  await page.goto('/#reports');
  await expect(page.getByRole('button', { name: '新增报表', exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => fonts.filter(url => url.includes('MiSans')).length).toBeGreaterThan(0);
  expect(fonts.every(url => new URL(url).origin === new URL(baseURL).origin)).toBe(true);
});

