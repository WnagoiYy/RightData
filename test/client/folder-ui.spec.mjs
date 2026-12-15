import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

for (const kind of ['files', 'online-links', 'knowledge']) {
  test(kind + ' 目录分页、批量移动、定位和拖放', async ({ page }) => {
    test.setTimeout(90000);
    const control = await installNativeMock(page);
    const items = Array.from({ length: 52 }, (_, i) => ({
      ...control.files[0],
      ...control.onlineLinks[0],
      id: 'item' + i,
      ownerId: control.user.id,
      title: '业务规范' + i,
      name: '业务规范' + i,
      owner: control.user.id,
    }));
    if (kind === 'knowledge') control.documents = items;
    else if (kind === 'files') control.files = items;
    else control.onlineLinks = items;
    await page.goto('/#' + kind);
    const area = page.locator('.rb-browser:visible');
    const table = area.locator('.workspace-table');
    await area.getByRole('button', { name: '新建目录' }).click();
    await page.getByLabel('目录名称').fill('日常运营');
    await page.getByRole('button', { name: /确\s*定/ }).click();
    await expect(table.locator('.rb-folder')).toHaveText('日常运营');
    await table.locator('.ant-pagination-item-2').click();
    await expect(table.getByText('业务规范51', { exact: true })).toBeVisible();
    await table.locator('thead input[type=checkbox]').check({ force: true });
    await area.getByRole('button', { name: /移动 \(3\)/ }).click();
    await page.getByRole('dialog').getByText('日常运营').click();
    await page.getByRole('button', { name: /确\s*定/ }).click();
    await expect(table.getByText('业务规范0', { exact: true })).toBeVisible();
    await table.locator('tr[data-row-key="item0"]').dragTo(area.locator('.rb-tree .rb-node[title="日常运营"]'));
    await expect(table.locator('tr[data-row-key="item0"]')).toHaveCount(0);
    await area.locator('.rb-node[title="日常运营"]').click();
    await expect(table.locator('tr[data-row-key="item0"]')).toBeVisible();
    await expect(table.getByText('业务规范51', { exact: true })).toBeVisible();
    await page.screenshot({ path: 'test/results/folder-' + kind + '.png' });
    await area.getByRole('button', { name: '全部资源' }).click();
    await area.locator('input.ant-input').first().fill('业务规范51');
    await table.locator('tr[data-row-key="item51"]').getByRole('button', { name: '日常运营' }).click();
    await expect(area.locator('.rb-crumbs')).toContainText('日常运营');
    await page.reload();
    await expect(area.locator('.rb-crumbs')).toContainText('日常运营');
  });
}
