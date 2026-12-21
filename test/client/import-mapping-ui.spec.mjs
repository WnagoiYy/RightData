import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';
import XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js';

async function upload(page, text, name = 'mapping.csv') {
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from('\ufeff' + text) });
}

test('仅有导入菜单的用户新建表导入 1999 行后自动显示结果，查询中断不会重复提交', async ({ page }) => {
  const control = await installNativeMock(page, { menuIds: ['page:import'], permissions: ['data.read', 'data.write', 'schema.manage'] });
  const path = '/api/v1/jobs/import-test';
  const job = { id: 'import-test', kind: 'import', datasetId: 'rights-db', state: 'succeeded', progress: { percent: 100 }, result: { insertedRows: 1999 } };
  let reads = 0;
  control.requestHandlers = new Map([[path, () => {
    reads++;
    if (reads === 1) throw { status: 503, message: '暂时无法读取任务' };
    return job;
  }]]);
  await page.goto('/#import');
  await page.getByText('新建表导入', { exact: true }).click();
  const book = XLSX.utils.book_new();
  const rows = Array.from({ length: 1999 }, (_, i) => Array.from({ length: 11 }, (_, j) => i * 11 + j));
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([rows[0].map((_, i) => '字段' + i), ...rows]), '历史办理清单');
  await page.locator('input[type="file"]').setInputFiles({ name: 'import.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(XLSX.write(book, { type: 'array', bookType: 'xlsx', compression: true })) });
  await expect(page.getByText('11/11 个字段参与导入')).toBeVisible();
  await page.getByPlaceholder('例如 monthly_sales').fill('办理清单');
  const submit = page.getByRole('button', { name: '提交导入任务' });
  await submit.click();
  const status = page.getByTestId('import-job-status');
  await expect(status).toHaveAttribute('data-state', 'succeeded', { timeout: 7000 });
  await expect(status).toContainText(/1,?999/);
  await expect(submit).toBeEnabled();
  await expect(page.getByTestId('import-job-history')).toBeVisible();
  expect(control.requests.filter(r => r.path === '/api/v1/import-jobs')).toHaveLength(1);
  expect(control.requests.filter(r => r.path === path).map(r => r.query?.waitMs)).toEqual(['1400', undefined]);
});

test('导入菜单可取消自己的任务，迟到的进度不能覆盖取消结果', async ({ page }) => {
  const control = await installNativeMock(page, { menuIds: ['page:import'], permissions: ['data.read', 'data.write', 'schema.manage'] });
  const path = '/api/v1/jobs/import-test';
  const job = { id: 'import-test', kind: 'import', datasetId: 'rights-db', progress: { percent: 20 } };
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  control.requestHandlers = new Map([
    [path, () => pending],
    [path + '/cancel', () => ({ ...job, state: 'canceled' })],
  ]);
  await page.goto('/#import');
  await page.getByText('新建表导入', { exact: true }).click();
  await upload(page, '编号,地市\n1,贵阳');
  await expect(page.getByText('2/2 个字段参与导入')).toBeVisible();
  await page.getByPlaceholder('例如 monthly_sales').fill('cancel_test');
  await page.getByRole('button', { name: '提交导入任务' }).click();
  await expect.poll(() => control.requests.some(r => r.path === path)).toBe(true);
  const status = page.getByTestId('import-job-status');
  await status.getByRole('button', { name: /取\s*消/ }).click();
  await expect(status).toHaveAttribute('data-state', 'canceled');
  release({ ...job, state: 'running' });
  await page.waitForFunction(() => window.__rightdataTestResponses.filter(id => id === 'import-test').length >= 2);
  await expect(status).toHaveAttribute('data-state', 'canceled');
});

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

test('CSV 新建表预览自动区分日期、时间和业务编号', async ({ page }) => {
  await installNativeMock(page, { menuIds: ['page:import'], permissions: ['data.read', 'data.write', 'schema.manage'] });
  await page.goto('/#import');
  await page.getByText('新建表导入', { exact: true }).click();
  await upload(page, 'op_time,创建时间,订单编号,月份\n20240229,20261220153045,20261220,202612');
  const table = page.locator('.rd-preview-table');
  for (const text of ['2024-02-29', '2026-12-20 15:30:45', '20261220', '202612']) {
    await expect(table.getByText(text,{exact:true})).toBeVisible();
  }
});

test('已有表按目标类型预览并上传，非法日期阻止提交', async ({ page }) => {
  await installNativeMock(page, { fields: ['DATE','BIGINT','VARCHAR','TIMESTAMP'].map((dataType, ordinal) => ({
    name: '列' + ordinal, dataType, ordinal, nullable: true,
  })) });
  await page.addInitScript(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'api_upload') {
        const payload = new Uint8Array(args);
        const offset = 4 + new DataView(payload.buffer).getUint32(0, true);
        window.uploadText = new TextDecoder().decode(payload.subarray(offset));
      }
      return invoke(command, args);
    };
  });
  await page.goto('/#import');
  const csv = '列0,列1,列2,列3\n';
  const submit = page.getByRole('button', { name: '提交导入任务' });
  await upload(page, csv + '20260229,20261220,20261220,20261220101213');
  await expect(page.getByText('4/4 个字段参与导入')).toBeVisible();
  await submit.click();
  await expect(page.getByText(/列0.*1 个无效日期.*20260229/)).toBeVisible();
  expect(await page.evaluate(() => window.uploadText)).toBeUndefined();
  await upload(page, csv + '20261220,20261220,20261220,20261220101213', 'ready.csv');
  await expect(page.locator('.rd-preview-table').getByText('2026-12-20', {exact:true})).toBeVisible();
  await submit.click();
  await expect.poll(() => page.evaluate(() => window.uploadText)).toContain('2026-12-20,20261220,20261220,2026-12-20 10:12:13');
});

test('日报导入识别已改名的括号字段，重复建表先提示', async ({page}) => {
  const control = await installNativeMock(page, { fields: [
    { name: '客户数_含PLUS', dataType: 'BIGINT', nullable: true, ordinal: 0 },
    { name: '日期', dataType: 'DATE', nullable: true, ordinal: 1 },
  ] })
  await page.goto('/#import')
  await upload(page, '客户数（含PLUS）,日期\n,20261220\n0,20261221')
  await expect(page.getByText('2/2 个字段参与导入')).toBeVisible()
  await expect(page.locator('.rd-mapping-table').getByText('客户数_含PLUS · BIGINT', {exact:true})).toBeVisible()
  await page.getByText('新建表导入',{exact:true}).click()
  await expect(page.locator('.rd-mapping-table input').first()).toHaveValue('客户数_含PLUS')
  await page.getByPlaceholder('例如 monthly_sales').fill('权益明细')
  await page.getByRole('button',{name:'提交导入任务'}).click()
  await expect(page.getByText(/权益明细.*已存在.*导入已有表/)).toBeVisible()
  expect(control.requests.some(r => r.path?.endsWith('/schema:mutate'))).toBe(false)
})
