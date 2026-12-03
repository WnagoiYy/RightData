import { test, expect } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';

for (const datasets of [null, []]) {
  const label = datasets === null ? 'legacy null' : 'empty array';
  test(`overview and data pages render with ${label} datasets`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', entry => { if (entry.type() === 'error') errors.push(entry.text()); });
    const control = await installNativeMock(page);
    control.datasets = datasets;
    await page.goto('/#overview');
    await expect(page.locator('.overview-workspace')).toBeVisible();
    await expect(page.getByText('暂无可访问的数据集', { exact: true })).toBeVisible();
    await expect(page.getByText('页面加载失败', { exact: true })).toHaveCount(0);

    for (const route of ['data', 'import']) {
      await page.goto(`/#${route}`);
      await expect(page.locator('.app-content')).toBeVisible();
      await expect(page.locator('.page-loading')).toHaveCount(0);
      await expect(page.getByText('页面加载失败', { exact: true })).toHaveCount(0);
    }
    expect(errors).toEqual([]);
  });

  test(`user management has no per-user data grants with ${label} datasets`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', entry => { if (entry.type() === 'error') errors.push(entry.text()); });
    const control = await installNativeMock(page);
    control.datasets = datasets;
    await page.goto('/#users');
    await expect(page.getByRole('button', { name: '编辑', exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: '数据授权', exact: true })).toHaveCount(0);
    expect(control.requests.some(request => request.path?.includes('/grants') || request.path === '/api/v1/datasets')).toBe(false);
    await expect(page.getByText('页面加载失败', { exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}
