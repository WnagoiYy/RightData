import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('文档列表按需加载编辑器，插图预览和保存包含同一张图片', async ({ page }) => {
  const control = await installNativeMock(page);
  let saved;
  control.requestHandlers = new Map([
    ['/api/v1/collaboration', () => ({ items: [], people: {} })],
    ['/api/v1/collaboration/document', input => { saved = input.body; return {}; }],
  ]);
  const chunks = [];
  page.on('request', request => {
    if (/\/DocumentImages-[^/]+\.js$/.test(request.url())) chunks.push(request.url());
  });
  await page.goto('/#knowledge');
  const create = page.getByRole('button', { name: '新建文档' });
  await expect(create).toBeVisible();
  expect(chunks).toHaveLength(0);
  await create.click();
  const modal = page.getByRole('dialog');
  await modal.getByLabel('文档名').fill('图片预览');
  const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]);
  const chooser = page.waitForEvent('filechooser');
  await modal.getByRole('button', { name: '插入图片' }).click();
  await (await chooser).setFiles({ name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await expect(modal.locator('.wmde-markdown img')).toBeVisible();
  await modal.getByRole('button', { name: /确\s*定/ }).click();
  await expect(modal).toBeHidden();
  expect(saved.title).toBe('图片预览');
  const id = saved.content.match(/rd-image\/([a-f0-9]{32})/)[1];
  expect(saved.images).toEqual({ [id]: png });
});

test('流程日志只读一次，后台停止轮询，返回时继续追踪运行中的任务', async ({ page }) => {
  const control = await installNativeMock(page);
  const reads = () => control.requests.filter(r => r.command === 'collector_run_list').length;
  control.collectorRuns = [{ id: 'run', jobId: 'job', name: '账期检查', state: 'running' }];
  await page.goto('/#collector-log');
  const active = page.locator('.keep-alive-page:not([hidden])');
  await expect(active.getByText('运行中', { exact: true })).toBeVisible();
  await page.waitForTimeout(450);
  expect(reads()).toBe(1);
  await page.goto('/#overview');
  await expect(page.getByLabel('搜索流程日志')).toBeHidden();
  await page.waitForTimeout(5300);
  expect(reads()).toBe(1);
  control.collectorRuns[0].state = 'succeeded';
  await page.goto('/#collector-log');
  await expect(active.getByText('成功', { exact: true })).toBeVisible();
  expect(reads()).toBe(2);
  await page.getByLabel('搜索流程日志').fill('账期检查');
  await expect.poll(reads).toBe(3);
  await page.goto('/#overview');
  await expect(page.getByLabel('搜索流程日志')).toBeHidden();
  await page.goto('/#collector-log');
  await expect(active.getByLabel('搜索流程日志')).toHaveValue('账期检查');
  await active.getByRole('button', { name: /刷\s*新/ }).click();
  await expect.poll(reads).toBe(4);
});

test('切换菜单保留报表筛选草稿、横纵滚动位置和固定操作列', async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 650 });
  const control = await installNativeMock(page);
  const names = ['编号', '地市', '产品', '金额'];
  Object.assign(control.configs.get('daily-report').body, {
    source: { datasetId: 'rights-db', table: '权益明细' }, canSearch: true, canDelete: true, pageSize: 50,
    fields: names.map(fieldName => ({ fieldName, labelName: fieldName, dataType: 'VARCHAR',
      isShow: true, width: 320, searchType: fieldName === '地市' ? '文本模糊匹配' : '无' })),
  });
  control.rows = Array.from({ length: 50 }, (_, i) => ({ 编号: String(i), 地市: '地市' + i, 产品: '产品', 金额: '10' }));
  control.queryTotal = 120;
  const queries = () => control.requests.filter(r => r.path?.endsWith('/execute') || r.path?.endsWith('/query')).length;
  await page.goto('/#resource:daily-menu');
  const report = page.locator('.rd-report-runtime');
  const body = report.locator('.ant-table-body');
  const draft = report.locator('.rd-report-querybar input').first();
  const header = report.getByRole('columnheader', { name: '操作' });
  const pager = report.locator('.ant-pagination');
  await expect(body.getByText('地市0', { exact: true })).toBeVisible();
  await expect(pager).toBeVisible();
  const before = await Promise.all([header.boundingBox(), pager.boundingBox()]);
  const initial = queries();
  expect(initial).toBeGreaterThan(0);
  await draft.pressSequentially('Guiyang');
  const position = () => body.evaluate(el => [el.scrollLeft, el.scrollTop]);
  await body.evaluate(el => el.scrollTo(200, 350));
  await expect.poll(position).toEqual([200, 350]);
  await page.goto('/#online-links');
  await expect(report).toBeHidden();
  await expect(page.getByRole('button', { name: '新建链接' })).toBeVisible();
  await page.goto('/#resource:daily-menu');
  await expect(draft).toHaveValue('Guiyang');
  await expect.poll(position).toEqual([200, 350]);
  await expect.poll(() => Promise.all([header.boundingBox(), pager.boundingBox()])).toEqual(before);
  expect(queries()).toBe(initial);
});
