import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function openSettings(page) {
  await page.locator('.user-button').click();
  await page.locator('.ant-dropdown:visible').getByRole('menuitem', { name: /系统设置$/ }).click();
  const dialog = page.locator('.rd-system-settings:visible');
  await expect(dialog).toBeVisible();
  return dialog;
}

test('头像打开系统设置弹窗，支持自动保存和窄窗口滚动', async ({ page }) => {
  const control = await installNativeMock(page);
  control.environment = Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['WORKFLOW_DATABASE_CONNECTION_' + i, 'mock']));
  await page.goto('/#reports');
  await expect(page.locator('.side-menu')).not.toContainText('系统设置');
  const settings = await openSettings(page);
  await expect(page).toHaveURL(/#reports$/);
  await expect(page.getByRole('dialog', { name: '系统设置' })).toBeVisible();
  await expect(settings.getByRole('heading', { level: 3 })).toHaveText(['Python 环境', 'AI 接口', '环境变量']);
  const fields = settings.locator('.rd-settings-fields > label');
  const rows = () => fields.evaluateAll(items => new Set(items.map(item => item.getBoundingClientRect().top)).size);
  await expect.poll(rows).toBe(1);
  const path = settings.getByRole('textbox', { name: '环境路径' });
  await path.fill('C:/tools/python.exe');
  await path.press('Tab');
  await expect.poll(() => control.pythonPath).toBe('C:/tools/python.exe');
  expect(control.requests.some(item => item.command === 'ai_settings_save')).toBe(false);
  await page.locator('.ant-modal-close:visible').click();
  await expect(settings).toHaveCount(0);
  await expect(page.locator('.ant-breadcrumb')).toContainText('报表配置');
  await openSettings(page);
  await expect(path).toHaveValue('C:/tools/python.exe');
  for (const width of [520, 360, 320]) {
    await page.setViewportSize({ width, height: 480 });
    await expect.poll(rows).toBe(2);
    const body = settings;
    await expect.poll(() => body.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight > el.clientHeight)).toBe(true);
    await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(settings.getByLabel('WORKFLOW_DATABASE_CONNECTION_15', {exact:true})).toBeInViewport();
  }
});

test('普通用户无需配置或菜单授权即可打开本机设置', async ({ page }) => {
  const control = await installNativeMock(page, { permissions: [] });
  control.user.menuIds = ['page:overview'];
  control.systemItems = [{ id: 'page:overview', page: 'overview', name: '系统概览' }];
  await page.goto('/#overview');
  await openSettings(page);
  await expect(page).toHaveURL(/#overview$/);
  await page.locator('.ant-modal-close:visible').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('从 DACP 返回概览打开设置，再返回时恢复内嵌页', async ({ page }) => {
  const control = await installNativeMock(page);
  control.dacpCredential = 'existing-session';
  await page.goto('/#dacp');
  await expect(page.locator('.dacp-embed-host.is-open')).toBeVisible();
  const visible = () => control.requests.filter(item => item.command === 'dacp_set_visible').at(-1)?.visible;
  await page.getByRole('button', { name: '返回系统概览' }).click();
  await openSettings(page);
  await expect.poll(visible).toBe(false);
  await page.locator('.ant-modal-close:visible').click();
  await page.goBack();
  await expect.poll(visible).toBe(true);
  expect(control.requests.filter(item => item.command === 'dacp_open')).toHaveLength(1);
});

test('从在线链接返回概览打开设置，再返回时恢复原链接', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#online-links');
  await page.getByRole('link', { name: control.onlineLinks[0].url, exact: true }).first().click();
  await expect.poll(() => control.onlineLinkOpen?.id).toBe(control.onlineLinks[0].id);
  const visible = () => control.requests.filter(item => item.command === 'online_link_set_visible').at(-1)?.visible;
  await page.getByRole('button', { name: '返回系统概览' }).click();
  await openSettings(page);
  await expect.poll(visible).toBe(false);
  await page.locator('.ant-modal-close:visible').click();
  await page.goBack();
  await expect.poll(visible).toBe(true);
  expect(control.requests.filter(item => item.command === 'online_link_open')).toHaveLength(1);
});

test('DACP 和自定义变量分别自动保存且只显示配置状态', async ({ page }) => {
  const control = await installNativeMock(page);
  control.dacpCredential = 'existing-session';
  await page.goto('/#overview');
  await openSettings(page);
  const session = page.getByLabel('DACP_JSESSIONID', { exact: true });
  await expect(session).toHaveAttribute('placeholder', '••••••••');
  await expect(session).toHaveValue('');
  await session.fill('JSESSIONID=new-session; other=value');
  await session.press('Tab');
  await expect.poll(() => control.dacpCredential).toBe('new-session');
  await expect(session).toHaveValue('');

  await page.getByRole('button', { name: '添加变量' }).click();
  await page.getByLabel('变量名', { exact: true }).fill('WORKFLOW_DSN');
  await page.getByLabel('变量值', { exact: true }).fill('desktop-only');
  await page.getByLabel('变量值', { exact: true }).press('Enter');
  const variable = page.getByLabel('WORKFLOW_DSN', { exact: true });
  await expect(variable).toBeVisible();
  await expect.poll(() => control.environment.WORKFLOW_DSN).toBe('desktop-only');
  await page.reload();
  await openSettings(page);
  await expect(variable).toHaveValue('');
  await expect(variable).toHaveAttribute('placeholder','••••••••');
  await variable.fill('replacement');
  await variable.press('Enter');
  await expect.poll(() => control.environment.WORKFLOW_DSN).toBe('replacement');
  await page.getByRole('button', { name: '删除 WORKFLOW_DSN', exact: true }).click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(variable).toHaveCount(0);
  await page.locator('.ant-modal-close:visible').click();
  await page.goto('/#dacp');
  await expect(page.locator('.dacp-embed-host.is-open')).toBeVisible();
  expect(control.requests.find(item => item.command === 'dacp_open')?.credential).toBeUndefined();
  expect(control.dacpCredential).toBe('new-session');
});

test('AI 字段自动保存并保留未修改的凭证', async ({ page }) => {
  const control = await installNativeMock(page);
  control.aiSettings = { provider: 'openai-compatible', baseUrl: '', model: 'first', apiKey: 'existing-key' };
  await page.goto('/#overview');
  await openSettings(page);
  const model = page.getByRole('textbox', { name: '模型', exact: true });
  await expect(model).toHaveValue('first');
  await model.fill('second');
  await model.press('Enter');
  await expect.poll(() => control.aiSettings.model).toBe('second');
  expect(control.aiSettings.apiKey).toBe('existing-key');
  await page.reload();
  await openSettings(page);
  await expect(model).toHaveValue('second');
  await page.getByLabel('API 协议', { exact: true }).click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: /^OpenAI Responses$/ }).click();
  await expect.poll(() => control.aiSettings.protocol).toBe('responses');
  expect(control.aiSettings.apiKey).toBe('existing-key');
  await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('API Key',{exact:true})).toHaveAttribute('placeholder','••••••••');
});

test('减少动态效果时下拉选项仍在输入框旁显示', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installNativeMock(page);
  await page.goto('/#overview');
  await openSettings(page);
  for (const [label, option] of [['提供方', 'DeepSeek'], ['API 协议', 'OpenAI Responses']]) {
    const input = page.getByRole('combobox', { name: label, exact: true });
    await input.click();
    const item = page.locator('.ant-select-item-option-content').getByText(option, { exact: true });
    await expect(item).toBeInViewport({ timeout: 3000 });
    await input.press('Escape');
  }
});

test('空凭证首次填写后立即显示掩码，重新进入不回填明文', async ({page})=>{
  const control=await installNativeMock(page);
  await page.goto('/#overview');
  await openSettings(page);
  const key=page.getByLabel('API Key',{exact:true});
  const session=page.getByLabel('DACP_JSESSIONID',{exact:true});
  for(const input of [key,session]){
    await expect(input).toBeEnabled();
    await expect(input).not.toHaveAttribute('placeholder','••••••••');
    await input.fill('example-secret');
    await input.press('Tab');
    await expect(input).toHaveValue('');
    await expect(input).toHaveAttribute('placeholder','••••••••');
  }
  await page.reload();
  await openSettings(page);
  for(const input of [key,session]){
    await expect(input).toHaveAttribute('placeholder','••••••••');
    await expect(input).toHaveValue('');
    await input.focus();
    await input.blur();
  }
  expect(control.aiSettings.apiKey).toBe('example-secret');
  expect(control.dacpCredential).toBe('example-secret');
  await page.screenshot({path:'test/results/system-settings-masked.png',animations:'disabled'});
});
