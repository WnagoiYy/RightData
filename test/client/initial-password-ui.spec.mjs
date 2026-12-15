import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('初始密码可重新生成、手改、复制并提交，取消后不保留', async ({ page }) => {
  const control = await installNativeMock(page);
  let submitted;
  control.requestHandlers = new Map([['/api/v1/users', request => {
    if (request.method === 'POST') submitted = request.body.password;
    return { items: [] };
  }]]);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { window.copied = text; },
    } });
  });
  await page.goto('/#users');
  const open = page.getByRole('button', { name: '新建用户' });
  await open.click();
  const dialog = page.getByRole('dialog');
  const password = dialog.getByLabel('初始密码', { exact: true });
  const generate = dialog.getByRole('button', { name: '随机生成密码' });
  const copy = dialog.getByRole('button', { name: '复制密码' });
  await expect(copy).toBeDisabled();
  await generate.click();
  const first = await password.inputValue();
  expect(first).toMatch(/^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[-_]).{20}$/);
  await expect(password).toHaveAttribute('type', 'password');
  await generate.click();
  expect(await password.inputValue()).not.toBe(first);
  await copy.click();
  expect(await page.evaluate(() => window.copied)).toBe(await password.inputValue());
  await password.fill('Manual_123456');
  await copy.click();
  expect(await page.evaluate(() => window.copied)).toBe('Manual_123456');
  await dialog.getByRole('button', { name: /取\s*消/ }).click();
  await expect(dialog).toHaveCount(0);
  await open.click();
  await expect(password).toHaveValue('');
  await dialog.getByLabel('账号', { exact: true }).first().fill('password-test');
  await generate.click();
  const final = await password.inputValue();
  await dialog.getByRole('button', { name: /保\s*存/ }).click();
  await expect.poll(() => submitted).toBe(final);
});
