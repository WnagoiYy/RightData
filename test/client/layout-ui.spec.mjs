import { readFile } from 'node:fs/promises';
import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('all menu layouts keep labeled filters left and scroll records beneath fixed headers', async ({ page }) => {
  test.setTimeout(180000);
  const control = await installNativeMock(page);
  control.logs = Array.from({ length: 50 }, (_, index) => ({ id: `row-${index}`, createdAt: '2026-10-23T00:00:00Z', actorId: 'test-user', action: 'GET', target: '/api/v1/datasets', outcome: 'success', durationMs: 12 }));
  const listRoutes = ['users', 'roles', 'menus', 'connections', 'queries', 'reports', 'dashboards', 'bulletins', 'screen-resources', 'files', 'access-log', 'relay-log', 'query-log', 'import-log', 'export-log'];
  for (const route of listRoutes) {
    await page.goto(`/#${route}`);
    const toolbar = page.locator('.keep-alive-page:not([hidden]) .toolbar');
    await expect(toolbar).toBeVisible();
    await expect(page.locator('.keep-alive-page:not([hidden]) .workspace-table')).toBeVisible();
    await expect(page.locator('.app-content .ant-alert-error')).toHaveCount(0);
    const filter = toolbar.locator('.filter-field').first();
    await expect(filter).toBeVisible();
    const geometry = await toolbar.evaluate(element => {
      const label = element.querySelector('.filter-field');
      const content = document.querySelector('.app-content');
      return { left: label.getBoundingClientRect().left - element.getBoundingClientRect().left, background: getComputedStyle(element).backgroundColor, overflow: content.scrollHeight - content.clientHeight };
    });
    expect(geometry.left, route).toBeLessThan(24);
    expect(geometry.background, route).toBe('rgb(255, 255, 255)');
    expect(geometry.overflow, route).toBeLessThanOrEqual(2);
    await page.screenshot({ path: `../test/results/layout-${route}.png` });
  }
  await page.goto('/#access-log');
  const table = page.locator('.keep-alive-page:not([hidden]) .workspace-table');
  const headerBefore = await table.locator('.ant-table-header').boundingBox();
  const body = table.locator('.ant-table-body');
  expect(await body.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await body.evaluate(element => { element.scrollTop = 500; });
  expect((await table.locator('.ant-table-header').boundingBox()).y).toBe(headerBefore.y);
  expect(await page.locator('.app-content').evaluate(element => element.scrollTop)).toBe(0);
  for (const route of ['overview', 'data', 'import', 'databases']) {
    await page.goto(`/#${route}`);
    await expect(page.locator('.app-content')).toBeVisible();
    if (route === 'data') await expect(page.getByRole('button', { name: /查询$/ })).toBeEnabled();
    if (route === 'import') await expect(page.getByRole('button', { name: '导入记录', exact: true })).toBeVisible();
    if (route === 'databases') await expect(page.locator('.keep-alive-page:not([hidden]) .workspace-table')).toBeVisible();
    await expect(page.getByPlaceholder('任务 ID')).toHaveCount(0);
    await page.screenshot({ path: `../test/results/layout-${route}.png` });
  }
});

test('a transient context error keeps the current draft and navigation mounted', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#bulletins');
  await page.getByRole('button', { name: '新增通报', exact: true }).click();
  const name = page.getByLabel('通报名称', { exact: true });
  await expect(page.getByRole('region', { name: '通报编辑', exact: true })).toBeVisible();
  await name.fill('未保存的通报草稿');
  control.pathErrors = new Map([['/api/v1/auth/me', { status: 502, code: 'backend_unavailable', message: '暂时无法连接服务，请稍后重试' }]]);
  await page.getByRole('button', { name: '刷新权限和菜单', exact: true }).click();
  await expect(page.getByText('暂时无法连接服务，请稍后重试')).toBeVisible();
  await expect(page.getByRole('region', { name: '通报编辑', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '返回列表', exact: true })).toHaveCount(1);
  control.pathErrors.clear();
  await page.getByRole('button', { name: '刷新权限和菜单', exact: true }).click();
  await expect(page.getByText('暂时无法连接服务，请稍后重试')).toHaveCount(0);
  await expect(page.getByRole('region', { name: '通报编辑', exact: true })).toBeVisible();
  await expect(name).toHaveValue('未保存的通报草稿');
});

test('放弃草稿后切换菜单不再重复提示', async ({ page }) => {
  await installNativeMock(page);
  await page.goto('/#bulletins');
  await page.getByRole('button', { name: '新增通报', exact: true }).click();
  await page.getByLabel('通报名称', { exact: true }).fill('未保存的通报草稿');
  const menu = page.locator('.side-menu');
  const overview = menu.getByRole('menuitem', { name: /系统概览$/ });
  const report = menu.getByRole('menuitem', { name: /权益日常明细$/ });
  await overview.click();
  const warning = page.getByRole('dialog').filter({ hasText: '放弃未保存的修改？' });
  await warning.getByRole('button', { name: '继续编辑', exact: true }).click();
  await expect(page.getByLabel('通报名称', { exact: true })).toHaveValue('未保存的通报草稿');
  await expect(warning).toHaveCount(0);
  await overview.click();
  await warning.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(page).toHaveURL(/#overview$/);
  await report.click();
  await expect(page.getByRole('navigation').getByText('权益日常明细', { exact: true })).toBeVisible();
  await expect(warning).toHaveCount(0);
  await page.evaluate(() => { location.hash = '#bulletins'; });
  const create = page.getByRole('button', { name: '新增通报', exact: true });
  await create.click();
  await page.getByLabel('通报名称', { exact: true }).fill('后台保留的草稿');
  await page.evaluate(() => { location.hash = '#overview'; });
  await expect(page.getByText('最近七天访问用户数', { exact: true })).toBeVisible();
  await report.click();
  await expect(page.getByRole('navigation').getByText('权益日常明细', { exact: true })).toBeVisible();
  await expect(warning).toHaveCount(0);
});

test('documentation loads locally and reports asset failures with retry', async ({ page }) => {
  const control = await installNativeMock(page);
  control.docsAssets = new Map([
    ['/api/api.json', { openapi: '3.0.0', info: { title: '接口验证', version: '1' }, paths: { '/api/v1/auth/me': { get: { summary: '当前用户', responses: { 200: { description: 'OK' } } } } } }],
    ['/api/swagger/assets/swagger-ui.css', await readFile(new URL('../../server/app/assets/swagger-ui.css', import.meta.url), 'utf8')],
    ['/api/swagger/assets/swagger-ui-bundle.js', await readFile(new URL('../../server/app/assets/swagger-ui-bundle.js', import.meta.url), 'utf8')],
  ]);
  await page.goto('/#docs');
  const docs = page.frameLocator('iframe[title="服务端接口文档"]');
  await expect(docs.locator('.swagger-ui .info .title')).toContainText('接口验证');
  const operation = docs.locator('.opblock');
  await operation.locator('.opblock-summary').click();
  await operation.getByRole('button', { name: 'Try it out', exact: true }).click();
  await operation.getByRole('button', { name: 'Execute', exact: true }).click();
  await expect(operation.locator('.live-responses-table')).toContainText('联调管理员');
  await expect(page.getByRole('button', { name: '刷新文档' })).not.toHaveClass(/ant-btn-loading/);
  await page.screenshot({ path: '../test/results/layout-docs.png' });
  control.pathErrors = new Map([['/api/swagger/assets/swagger-ui.css', { status: 502, code: 'backend_unavailable', message: '暂时无法连接服务，请稍后重试' }]]);
  await page.getByRole('button', { name: '刷新文档' }).click();
  await expect(page.getByText('暂时无法连接服务，请稍后重试')).toBeVisible();
  control.pathErrors.clear();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(docs.locator('.swagger-ui .info .title')).toContainText('接口验证');
});

test('compact layouts keep fields and actions reachable', async ({ page }) => {
  await installNativeMock(page);
  for (const size of [{ width: 980, height: 640 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    for (const route of ['data', 'import', 'users', 'access-log', 'databases']) {
      await page.goto(`/#${route}`);
      await expect(page.locator('.app-content')).toBeVisible();
      if (route === 'data') {
        await expect(page.getByRole('button', { name: /查询$/ })).toBeEnabled();
        await page.getByRole('button', { name: /添加条件$/ }).click();
      } else if (route === 'import') {
        await expect(page.getByRole('button', { name: '导入记录', exact: true })).toBeVisible();
        const form = await page.locator('.rd-import-config').boundingBox();
        const stage = await page.locator('.rd-import-stage').boundingBox();
        if (size.width < 960) expect(stage.y).toBeGreaterThan(form.y + form.height);
      }
      else {
        const table = page.locator('.keep-alive-page:not([hidden]) .workspace-table');
        await expect(table).toBeVisible();
        if (route === 'databases') {
          await expect(table.locator('.ant-table-row').first()).toBeVisible();
          expect((await table.boundingBox()).height).toBeGreaterThan(100);
        }
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${route}/${size.width}`).toBeLessThanOrEqual(2);
      await page.screenshot({ path: `../test/results/layout-${route}-${size.width}.png` });
    }
  }
});


