import { expect, test } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';

test('流程开发支持节点库搜索、配置节点并保存采集流程', async ({ page }) => {
  const control = await installNativeMock(page);

  await page.goto('/#collector');
  await expect(page.getByRole('menuitem', { name: '流程开发', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /新建流程/ }).click();

  await expect(page.locator('.workflow-editor-shell')).toBeVisible();
  await expect(page.getByRole('button', { name: '节点库' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: '节点配置' })).toContainText('开始');
  await expect(page.locator('.workflow-viewport-toolbar')).toContainText('4 个节点');

  const canvasShell = page.locator('.workflow-canvas-shell');
  await page.getByRole('button', { name: '节点库' }).click();
  await expect(canvasShell).toHaveClass(/library-open/);
  await expect(page.getByRole('complementary', { name: '节点库' })).toContainText('集市数据源');
  await page.getByRole('button', { name: '收起节点库', exact: true }).click();
  await expect(canvasShell).not.toHaveClass(/library-open/);
  await expect.poll(() => canvasShell.evaluate(element => getComputedStyle(element).gridTemplateColumns)).toMatch(/326px$/);
  await page.getByRole('button', { name: /节点库/ }).click();
  await expect(canvasShell).toHaveClass(/library-open/);

  await page.getByLabel('搜索节点', { exact: true }).fill('清洗转换');
  await expect(page.getByRole('button', { name: '清洗转换' })).toBeVisible();
  await page.getByRole('button', { name: '清洗转换' }).click();
  await expect(page.locator('.workflow-viewport-toolbar')).toContainText('5 个节点');
  await expect(page.getByRole('complementary', { name: '节点配置' })).toContainText('清洗转换');

  await page.locator('.workflow-node-card').filter({ hasText: '集市数据源' }).click();
  const sourceProperties = page.getByRole('complementary', { name: '节点配置' });
  await sourceProperties.locator('.ant-select').first().click();
  await page.locator('.ant-select-dropdown:visible').getByText('Python', { exact: true }).click();

  await page.locator('.workflow-node-card').filter({ hasText: '写入本地表' }).click();
  const writeProperties = page.getByRole('complementary', { name: '节点配置' });
  await writeProperties.locator('.ant-select').nth(0).click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await writeProperties.locator('.ant-select').nth(1).click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');

  await page.getByRole('button', { name: /保存流程/ }).click();
  await expect(page.getByText('流程已保存', { exact: true })).toBeVisible();
  await expect(page.locator('.workflow-editor-shell')).toHaveCount(0);
  await expect(page.getByRole('cell', { name: '未命名流程', exact: true })).toBeVisible();

  const saveRequest = control.requests.findLast(request => request.command === 'collector_job_save');
  expect(saveRequest.name).toBe('未命名流程');
  expect(saveRequest.flow.nodes.map(node => node.data.kind)).toEqual(['start', 'source', 'write', 'end', 'transform']);
  expect(saveRequest.flow.target).toEqual({ datasetId: 'rights-db', table: '权益明细' });
});
