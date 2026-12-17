import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('import and export logs use job audit records and distinguish submission from completion', async ({ page }) => {
  const control = await installNativeMock(page);
  const base = { createdAt: '2026-10-23T00:00:00Z', actorId: control.user.id, actorName: '业务管理员', targetName: '平台验收测试库 / gzqy_shoru_mon', requestId: 'raw-request-identifier', category: 'job', outcome: 'success' };
  control.logs = [
    { ...base, id: 'import-log', action: 'submit_import', target: 'import-test' },
    { ...base, id: 'export-log', action: 'submit_export', target: 'export-test' },
    { ...base, id: 'download-log', action: 'download', target: 'export-test' },
  ];
  await page.goto('/#import-log');
  await expect(page.getByText('提交导入', { exact: true })).toBeVisible();
  await expect(page.getByText('提交导出', { exact: true })).toHaveCount(0);
  await expect(page.getByText('提交成功', { exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '业务管理员', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '平台验收测试库 / gzqy_shoru_mon', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '请求标识' })).toHaveCount(0);
  await expect(page.getByRole('cell', { name: 'import-test', exact: true })).toHaveCount(0);
  expect(control.requests.some(item => item.path?.startsWith('/api/v1/logs?category=job&') && item.path.includes('jobKind=import'))).toBe(true);
  await page.locator('button.ant-table-row-expand-icon').click();
  await expect(page.getByText('任务状态', { exact: true })).toBeVisible();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
  await expect(page.locator('pre.log-details').last()).toContainText('raw-request-identifier');
  expect(control.requests.some(item => item.path === '/api/v1/jobs/import-test')).toBe(true);
  await page.goto('/#export-log');
  await expect(page.getByText('提交导出', { exact: true })).toBeVisible();
  await expect(page.getByText('下载结果', { exact: true })).toBeVisible();
  expect(control.requests.some(item => item.path?.includes('jobKind=export'))).toBe(true);
  await expect(page.locator('.keep-alive-page:not([hidden])').getByText('提交导入', { exact: true })).toHaveCount(0);
});

test('read-only logs show and filter names across client exports, queries and access without user lookups', async ({ page }) => {
  const control = await installNativeMock(page, { menuIds: ['page:access-log','page:relay-log','page:query-log','page:import-log','page:export-log','page:collection-log','page:collector-log'], permissions: ['logs.read'] });
  const names = { actorId: 'raw-user-id', actorName: '报表审核员', targetName: '权益业务库 / 月度明细' };
  control.clientEvents = [{ ...names, eventId: 'client-event', occurredAt: '2026-10-23T00:00:00Z', receivedAt: '2026-10-23T00:00:01Z', action: 'file_generation', targetId: 'raw-job-id', outcome: 'success', applied: true }];
  await page.goto('/#export-log');
  await page.getByLabel('导出阶段').click();
  await page.getByTitle('本地文件生成', { exact: true }).click();
  await expect(page.getByRole('cell', { name: '报表审核员', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '权益业务库 / 月度明细', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '生成文件', exact: true })).toBeVisible();
  await page.getByLabel('筛选当前页日志').fill('月度明细');
  await expect(page.getByRole('cell', { name: '报表审核员', exact: true })).toBeVisible();
  await page.getByLabel('筛选当前页日志').fill('不匹配');
  await expect(page.getByRole('cell', { name: '报表审核员', exact: true })).toHaveCount(0);
  control.logs = [{ ...names, id: 'query-row', createdAt: '2026-10-23T00:00:00Z', source: 'workbench', sqlTemplate: 'SELECT 1', outcome: 'success' }];
  await page.goto('/#query-log');
  await expect(page.getByRole('cell', { name: '报表审核员', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '权益业务库 / 月度明细', exact: true })).toBeVisible();
  await page.goto('/#access-log');
  await expect(page.getByRole('cell', { name: '报表审核员', exact: true })).toBeVisible();
  expect(control.requests.some(item => item.path === '/api/v1/users' || item.path?.startsWith('/api/v1/jobs/'))).toBe(false);
});

test('job log paging retains the next page when category filtering reduces visible rows', async ({ page }) => {
  const control = await installNativeMock(page, { menuIds: ['page:access-log','page:relay-log','page:query-log','page:import-log','page:export-log','page:collection-log','page:collector-log'], permissions: ['logs.read'] });
  control.logs = Array.from({ length: 50 }, (_, index) => ({ id: `log-${index}`, category: 'job', action: index === 0 ? 'submit_import' : 'submit_export', target: `job-${index}`, outcome: 'success', createdAt: '2026-10-23T00:00:00Z' }));
  await page.goto('/#import-log');
  await expect(page.getByText('提交导入', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '下一页' })).toBeEnabled();
  await page.locator('button.ant-table-row-expand-icon').click();
  expect(control.requests.some(item => item.path?.startsWith('/api/v1/jobs/'))).toBe(false);
  await page.getByRole('button', { name: '下一页' }).click();
  await expect.poll(() => control.requests.some(item => item.path?.includes('category=job&limit=50&offset=50'))).toBe(true);
});

test('日志同页刷新失败保留记录', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#access-log');
  const cell = page.getByRole('cell', { name: '权益业务库 / 权益明细', exact: true });
  await expect(cell).toBeVisible();
  control.pathErrors = new Map([['/api/v1/logs', { status: 502, message: '日志读取失败' }]]);
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.getByText('日志读取失败')).toBeVisible();
  await expect(cell).toBeVisible();
});

test('只有导入日志菜单也能查看任务状态，不读取其他用户的任务详情', async ({ page }) => {
  const control = await installNativeMock(page, {menuIds: ['page:import-log'], permissions: ['logs.read']});
  control.logs = [{ id: 'import-audit', createdAt: '2026-10-23T00:00:00Z', category: 'job', actorId: 'other', action: 'submit_import', target: 'other-job', outcome: 'success', jobState: 'failed' }];
  await page.goto('/#import-log');
  await page.locator('button.ant-table-row-expand-icon').click();
  await expect(page.getByText('任务状态', { exact:true })).toBeVisible();
  await expect(page.getByText('失败', { exact:true })).toBeVisible();
  expect(control.requests.some(item => item.path?.startsWith('/api/v1/jobs/'))).toBe(false);
});
