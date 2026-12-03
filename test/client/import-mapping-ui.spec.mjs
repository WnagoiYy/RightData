import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function upload(page, text, name = 'mapping.csv') {
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from('\ufeff' + text) });
}

test('先选文件再切换新建表时默认导入全部字段，手动取消仍有效', async ({ page }) => {
  await installNativeMock(page);
  await page.goto('/#import');
  await upload(page, 'month,total,category\n202610,15,A');
  const mapping = page.locator('.rd-mapping-table');
  await expect(mapping.getByRole('switch')).toHaveCount(3);
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(0);
  await page.getByText('新建表导入', { exact: true }).click();
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(3);
  await expect(page.getByText('3/3 个字段参与导入', { exact: true })).toBeVisible();
  await mapping.getByRole('switch').nth(1).click();
  await page.getByPlaceholder('例如 monthly_sales').fill('monthly_sales');
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(2);
  await expect(mapping.locator('.ant-table-row').nth(1).getByRole('textbox')).toBeDisabled();
  await page.getByText('导入已有表', { exact: true }).click();
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(0);
  await page.getByText('新建表导入', { exact: true }).click();
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(3);
});

test('已有表结构迟到时重新匹配，只默认启用同名字段', async ({ page }) => {
  await installNativeMock(page);
  await page.addInitScript(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      const result = await invoke(command, args);
      if (command === 'api_request' && args?.request?.path?.endsWith('/schema')) {
        await new Promise(resolve => { window.__releaseImportSchema = resolve; });
      }
      return result;
    };
  });
  await page.goto('/#import');
  await expect.poll(() => page.evaluate(() => typeof window.__releaseImportSchema)).toBe('function');
  await upload(page, '编号,地市,自定义字段\n1,贵阳,A');
  const mapping = page.locator('.rd-mapping-table');
  await expect(mapping.getByRole('switch')).toHaveCount(3);
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(0);
  await page.evaluate(() => window.__releaseImportSchema());
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(2);
  await expect(mapping.locator('.ant-table-row').nth(0).getByText('编号 · BIGINT', { exact: true })).toBeVisible();
  await expect(mapping.locator('.ant-table-row').nth(1).getByText('地市 · VARCHAR', { exact: true })).toBeVisible();
  await expect(mapping.getByRole('switch').nth(2)).not.toBeChecked();
});

test('新建表先选模式再选文件默认全选，更换文件不沿用旧映射', async ({ page }) => {
  await installNativeMock(page);
  await page.goto('/#import');
  await page.getByText('新建表导入', { exact: true }).click();
  await upload(page, 'code,amount\n1,12', 'first.csv');
  const mapping = page.locator('.rd-mapping-table');
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(2);
  await mapping.getByRole('textbox').first().fill('renamed');
  await mapping.getByRole('switch').nth(1).click();
  await upload(page, 'code,amount\n2,36', 'second.csv');
  await expect(page.getByText('second.csv', { exact: true })).toBeVisible();
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(2);
  await expect(mapping.getByRole('textbox').first()).toHaveValue('code');
});
