import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('任务导出不受搜索影响，云端同步后本机不自动启用', async ({ page }) => {
  const c = await installNativeMock(page);
  const jobs = ['日报', '月报'].map((name, i) => ({
    name,
    id: String(i + 1),
    table: 'orders',
    datasetId: 'db1',
    mode: 'append',
    sources: [],
    schedule: { enabled: true },
    sql: 'select 1',
  }));
  const cloud = [];
  let saved;
  c.development = (q) => {
    if (q.action === 'list') return jobs;
    if (q.action === 'save') saved = q.job;
    return [];
  };
  c.requestHandlers = new Map([
    [
      '/api/v1/development/jobs',
      (q) => {
        if (q.method === 'POST') cloud.push(JSON.parse(q.body.definition));
        return { items: cloud };
      },
    ],
  ]);
  await page.goto('/#development');
  await page.getByPlaceholder('搜索任务名称或目标表').fill('日报');
  await page.getByRole('button', { name: '导出全部任务' }).click();
  await expect.poll(() => c.saves.length).toBe(1);
  expect(JSON.parse(Buffer.from(c.saves[0].bytes).toString()).jobs).toHaveLength(2);
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitem', { name: '上传到云端' }).click();
  await expect.poll(() => cloud.length).toBe(1);
  await page.locator('.task-location').getByText('云端').click();
  await page.getByRole('button', { name: '下载到本机' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /覆\s*盖/ })
    .click();
  await expect.poll(() => saved?.schedule.enabled).toBe(false);
  expect(saved.id).toBe('1');
  await page.getByRole('button', { name: '返回系统概览' }).click();
  await expect(page).toHaveURL(/#overview$/);
});

test('数据库信息可以编辑，文件名不变', async ({ page }) => {
  const c = await installNativeMock(page);
  const file = {
    id: 'db',
    name: 'sales.duckdb',
    kind: 'business',
    connections: [],
    size: 100,
    createdAt: '2026-01-01',
  };
  c.requestHandlers = new Map([
    ['/api/v1/data-files', () => ({ items: [file] })],
    ['/api/v1/data-files/db/details', (q) => Object.assign(file, q.body)],
  ]);
  await page.goto('/#databases');
  const actions = page.locator('tr[data-row-key="db"] td:last-child button');
  await expect(actions).toHaveCount(4);
  await expect(actions.filter({has:page.locator('.anticon')})).toHaveCount(4);
  const colors = await actions.evaluateAll(buttons => buttons.map(b => getComputedStyle(b).color));
  expect(new Set(colors).size).toBe(1);
  await expect(actions.first()).toHaveClass(/ant-btn-link/);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('数据库名称').fill('销售库');
  await page.getByLabel('备注信息').fill('订单明细');
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /确\s*定/ })
    .click();
  await expect(page.getByRole('row').filter({ hasText: 'sales.duckdb' })).toContainText('销售库');
  await expect(page.getByRole('cell', { name: '订单明细' })).toBeVisible();
});

test('流程位置使用本机云端切换', async ({ page }) => {
  await installNativeMock(page);
  await page.goto('/#collector');
  const tabs = page.locator('.task-location');
  await tabs.getByText('云端').click();
  await expect(tabs.locator('.ant-segmented-item-selected')).toHaveText('云端');
  await tabs.getByText('本机').click();
  await expect(tabs.locator('.ant-segmented-item-selected')).toHaveText('本机');
});
