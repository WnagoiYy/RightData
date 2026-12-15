import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('系统文档使用当前目录和单行文档名，正文随窗口伸缩', async ({ page }) => {
  const control = await installNativeMock(page);
  control.requestHandlers = new Map([['/api/v1/collaboration', () => ({ items: [], people: {} })]]);
  await page.goto('/#knowledge');
  await page.getByRole('button', { name: '新建文档' }).click();
  const modal = page.getByRole('dialog');
  await expect(modal.getByLabel('文档分类')).toHaveCount(0);
  const title = modal.getByLabel('文档名');
  await expect(title).toBeVisible();
  await modal.getByRole('button', { name: /确\s*定/ }).click();
  await expect(modal.locator('.ant-form-item-explain-error')).toHaveCount(1);
  await title.fill('数据查询');
  await modal.locator('textarea').first().fill('# 数据查询');
  await expect(modal.locator('.wmde-markdown h1')).toHaveText('数据查询');
  for (const width of [1366, 900, 640]) {
    await page.setViewportSize({ width, height: 768 });
    await expect.poll(() => modal.locator('.w-md-editor').evaluate(el => el.offsetHeight)).toBeGreaterThan(410);
    await expect.poll(() => modal.locator('.ant-modal-body').evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth)).toBe(true);
    if (width === 1366) await modal.screenshot({ path: 'test/results/document-editor.png' });
  }
});
