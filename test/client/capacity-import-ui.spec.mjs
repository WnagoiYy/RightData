import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { createHash } from 'node:crypto';
import XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js';
import { installNativeMock } from './mock-native.mjs';

test('大工作表解析和提交保留每一个单元格', async ({ page }) => {
  test.skip(process.env.RIGHTDATA_CAPACITY !== '1', '显式开启文件容量测试');
  const count = 20000;
  const header = ['业务编码', '行号', '有效', '比例', '地区', '备注', '空值'];
  const rows = Array.from({ length: count }, (_, i) => [String(9007199254740993n + BigInt(i)), i, i % 2 === 0, i / 4, '华南' + i, '部门,"甲"', null]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([header, ...rows], { dense: true }), '月报');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['切换表头'], ['切换成功']]), '小表');
  const buffer = Buffer.from(XLSX.write(book, { bookType: 'xlsx', compression: true, type: 'buffer' }));
  const expected = createHash('sha256').update(header.join(','));
  for (const row of rows) expected.update('\n' + row.slice(0, 5).join(',') + ',"部门,""甲""",\\N');
  const control = await installNativeMock(page);
  await page.addInitScript(() => {
    const native = window.__TAURI_INTERNALS__.invoke;
    const WorkerCtor = window.Worker;
    const metrics = window.__importTest = { started: 0, stopped: 0, previews: 0, files: 0, framesWhileReading: 0, uploads: [], frameGaps: [], tasks: [] };
    window.Worker = class extends WorkerCtor {
      constructor(url, options) {
        super(url, options);
        this.tracking = options?.name === 'rightdata-import';
        if (this.tracking) {
          metrics.started++;
          this.addEventListener('message', ({ data }) => {
            if (data.ready) metrics.open = performance.now();
            if (data.value?.rows) {
              if (!metrics.previews) metrics.framesWhileReading = metrics.frameGaps.length - metrics.initialFrame;
              metrics.previews++;
              metrics.previewLength = data.value.rows.length;
            }
            if (data.value?.buffer) metrics.files++;
          });
        }
      }
      postMessage(message, options) {
        if (this.tracking && message?.command?.file) metrics.initialFrame = metrics.frameGaps.length;
        super.postMessage(message, options);
      }
      terminate() {
        if (this.tracking) metrics.stopped++;
        super.terminate();
      }
    };
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command !== 'api_upload') return native(command, args);
      const request = window.__rightdataFileRequest(args);
      const bytes = Uint8Array.from(request.bytes);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const sha256 = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
      metrics.uploads.push({ sha256, length: bytes.length, name: request.fileName });
      return { status: 200, data: { code: 'ok', data: { uploadId: 'test-upload', sizeBytes: bytes.length, sha256,
        expiresAt: new Date(Date.now() + 3600000).toISOString() } } };
    };
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) metrics.tasks.push([entry.startTime, entry.duration]);
    }).observe({ type: 'longtask' });
    document.addEventListener('change', e => {
      if (e.target.type !== 'file' || metrics.start) return;
      let previous = metrics.start = performance.now();
      const tick = () => {
        const now = performance.now();
        metrics.frameGaps.push(now - previous);
        previous = now;
        if (document.querySelector('.rd-preview-head')) metrics.end = now;
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, true);
  });
  await page.goto('/#import');
  await page.getByText('新建表导入', { exact: true }).click();
  await page.getByPlaceholder('例如 monthly_sales').fill('import_capacity');
  const input = page.locator('input[type=file]');
  await input.setInputFiles({ name: '月报.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer });
  await expect(page.locator('.rd-preview-head')).toContainText('20,000', { timeout: 45000 });
  await expect(page.getByText('9007199254740993', { exact: true })).toBeVisible();
  await page.waitForFunction(() => window.__importTest.end);
  const timing = await page.evaluate(() => {
    const { start, end, tasks, frameGaps, started } = window.__importTest;
    const durations = tasks.filter(([time]) => time >= start && time <= end).map(([, duration]) => duration);
    return { totalMs: Math.round(end - start), frames: frameGaps.length,
      maxFrameGapMs: Math.round(Math.max(...frameGaps)), longestTaskMs: Math.max(0, ...durations), started, framesWhileReading: window.__importTest.framesWhileReading };
  });
  console.log(JSON.stringify({ ...timing, fileBytes: buffer.length, cells: count * header.length }));
  expect(timing.started).toBe(1);
  expect(timing.framesWhileReading).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__importTest.previewLength)).toBe(50);
  const choose = async name => {
    await page.getByRole('combobox', { name: '工作表' }).click();
    await page.locator('.ant-select-item-option-content').filter({ hasText: name }).click();
  };
  await choose('小表');
  await expect(page.getByText('切换成功', { exact: true })).toBeVisible({ timeout: 25000 });
  await choose('月报');
  await expect(page.getByText('9007199254740993', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '提交导入任务' }).click();
  await expect.poll(() => control.requests.some(r => r.path === '/api/v1/import-jobs'), { timeout: 30000 }).toBe(true);
  const uploads = await page.evaluate(() => window.__importTest.uploads);
  expect(uploads).toHaveLength(1);
  expect(await page.evaluate(() => window.__importTest.previews)).toBe(3);
  expect(await page.evaluate(() => window.__importTest.files)).toBe(1);
  expect(uploads[0].sha256).toBe(expected.digest('hex'));
  expect(uploads[0].name).toBe('月报.csv');
  await input.setInputFiles({ name: '小文件.csv', mimeType: 'text/csv', buffer: Buffer.from('标识\n已更换') });
  await expect(page.getByText('已更换', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__importTest.stopped)).toBe(timing.started);
});
