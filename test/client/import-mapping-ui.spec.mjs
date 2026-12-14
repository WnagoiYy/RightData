import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';
import XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js';

async function upload(page, text, name = 'mapping.csv') {
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from('\ufeff' + text) });
}

test('多工作表可跳过空封面，切换后只显示当前映射和预览', async ({ page }) => {
  await installNativeMock(page);
  await page.goto('/#import');
  await page.getByText('新建表导入', { exact: true }).click();
  const book = XLSX.utils.book_new();
  for (const [name, data] of [['封面', [['说明']]], ['明细', [['月份', '金额'], ['202612', 108]]], ['汇总', [['合计'], [501]]]]) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(data), name);
  }
  await page.locator('input[type="file"]').setInputFiles({
    name: '多表.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(XLSX.write(book, { type: 'array', bookType: 'xlsx' })),
  });
  const choose = async name => {
    await page.getByRole('combobox', { name: '工作表' }).click();
    await page.locator('.ant-select-item-option-content').filter({ hasText: name }).click();
  };
  const mapping = page.locator('.rd-mapping-table');
  await expect(page.getByRole('button', { name: '提交导入任务' })).toBeDisabled();
  await choose('明细');
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(2);
  await expect(page.getByText('202612', { exact: true })).toBeVisible();
  await choose('汇总');
  await expect(mapping.getByRole('switch', { checked: true })).toHaveCount(1);
  await expect(page.getByText('501', { exact: true })).toBeVisible();
  await expect(page.getByText('202612', { exact: true })).toHaveCount(0);
  await choose('封面');
  await expect(mapping.getByRole('switch')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '提交导入任务' })).toBeDisabled();
  await choose('明细');
  await expect(page.getByText('202612', { exact: true })).toBeVisible();
});

test('先选的慢文件不能覆盖后来选中的文件', async ({ page }) => {
  await installNativeMock(page);
  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      if (this.name === 'slow.csv') await new Promise(resolve => { window.__releaseSlowFile = resolve; });
      return read.call(this);
    };
  });
  await page.goto('/#import');
  await upload(page, '旧表头\nold', 'slow.csv');
  await expect.poll(() => page.evaluate(() => typeof window.__releaseSlowFile)).toBe('function');
  await upload(page, '新表头\nnew', 'new.csv');
  await expect(page.locator('.rd-import-file')).toContainText('new.csv');
  await page.evaluate(() => window.__releaseSlowFile());
  await expect(page.locator('.rd-mapping-table')).toContainText('新表头');
  await expect(page.locator('.rd-import-file')).toContainText('new.csv');
});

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
