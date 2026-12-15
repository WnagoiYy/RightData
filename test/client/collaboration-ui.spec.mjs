import { readFile } from 'node:fs/promises';
import { test, expect } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';

test('collaboration with live service, markdown preview, tasks and menu list', async ({ page }, info) => {
  test.skip(!process.env.COLLAB_SESSION, 'isolated server required');
  test.setTimeout(100000);
  const s = JSON.parse((await readFile(process.env.COLLAB_SESSION, 'utf8')).replace(/^\uFEFF/, ''));
  const login = await fetch(s.address + '/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: s.username, password: s.password }),
  });
  const { user, accessToken } = (await login.json()).data;
  const control = await installNativeMock(page);
  Object.assign(control.user, user);
  control.backendRequest = async (input) => {
    const url = new URL(input.path, s.address);
    url.search = new URLSearchParams(input.query);
    const res = await fetch(url, {
      method: input.method,
      headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
      body: JSON.stringify(input.body ?? undefined),
    });
    const data = await res.json();
    if (!res.ok) console.log(url.pathname, res.status, data.message);
    return { status: res.status, data, headers: {} };
  };
  await page.goto('/#knowledge');
  await expect(page.getByText('协作事务', { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() =>
      document.body.dispatchEvent(new MouseEvent('contextmenu', { cancelable: true, bubbles: true })),
    ),
  ).toBe(false);
  const dialog = page.getByRole('dialog');
  page.setDefaultTimeout(8500);
  const button = (name) => page.getByRole('button', { name });
  await button('新建文档').click();
  const name = '使用记录' + Date.now();
  await expect(dialog.getByLabel('文档分类')).toHaveCount(0);
  await dialog.getByLabel('文档名').fill(name);
  await dialog.locator('textarea').first().fill('# 实时预览');
  await expect(dialog.locator('.wmde-markdown h1')).toHaveText('实时预览');
  await dialog.getByRole('button', { name: /确\s*定/ }).click();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  await page.getByText(name, { exact: true }).click();
  await expect(dialog.locator('h1')).toHaveText('实时预览');
  await page.keyboard.press('Escape');
  for (const [pageName, create, label] of [
    ['任务系统', '新增任务', '任务'],
    ['问题反馈', '反馈问题', '问题'],
  ]) {
    await page.getByRole('menuitem', { name: pageName, exact: true }).click();
    await button(create).click();
    await dialog.getByLabel(label + '名称').fill(name + label);
    await dialog.getByLabel(label + '描述').fill('验证任务内容');
    if (pageName === '问题反馈')
      await dialog
        .locator('input[type=file]')
        .setInputFiles({ name: 'feedback.txt', mimeType: 'text/plain', buffer: Buffer.from('test feedback') });
    await dialog.getByLabel('审核人').click();
    await page.locator('.ant-select-item-option').first().click();
    await dialog.getByRole('button', { name: /确\s*定/ }).click();
    await expect(page.getByText(name + label, { exact: true })).toBeVisible();
    if (pageName === '问题反馈')
      await expect(page.getByText('feedback.txt', { exact: true }).first()).toBeVisible();
    await page.screenshot({ path: info.outputPath(label + '.png') });
  }
  await page.getByRole('menuitem', { name: '菜单申请', exact: true }).click();
  await expect(button('申请审核')).toBeVisible();
  await expect(page.locator('.collab-menu-table').getByText('系统文档', { exact: true })).toBeVisible();
  await page.goto('/#menus');
  await expect(page.getByRole('columnheader', { name: '序号' })).toBeVisible();
});
