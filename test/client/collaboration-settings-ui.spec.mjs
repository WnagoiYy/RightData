import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function setup(page, admin) {
  const c = await installNativeMock(page, { permissions: admin ? ['*'] : ['data.read'] });
  c.systemItems = ['tasks', 'feedback', 'overview'].map((page) => ({
    id: 'page:' + page,
    system: true,
    page,
    name: page,
  }));
  const people = { 'test-user': '当前账号', review: '王审核', worker: '张处理', extra: '李同事' };
  const policy = {
    reviewers: ['review'],
    assignees: ['worker'],
    defaultReviewer: 'review',
    defaultAssignee: 'worker',
    version: 1,
  };
  const state = { tasks: structuredClone(policy), feedback: structuredClone(policy), items: [] };
  c.requestHandlers = new Map([
    [
      '/api/v1/collaboration/settings',
      ({ method, query, body }) => {
        if (method === 'POST') {
          state[body.kind] = body.policy;
          return {};
        }
        return { people, policy: state[query.kind] };
      },
    ],
    [
      '/api/v1/collaboration',
      ({ query }) => ({
        admin,
        people,
        eligible: Object.keys(people),
        policy: state[query.kind],
        items: state.items,
      }),
    ],
  ]);
  return state;
}

test('管理员在平台管理中分别设置任务与反馈，默认人员受名单限制', async ({ page }) => {
  const state = await setup(page, true);
  await page.goto('/#tasks');
  await page.getByText('平台管理', { exact: true }).click();
  await page.getByText('协作配置', { exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const dialog = page.locator('.keep-alive-page:visible');
  await expect(dialog.locator('form')).toHaveCount(2);
  const tasks = dialog.locator('form').first();
  await expect(tasks).toContainText('王审核');
  await tasks.getByLabel('审核人员', { exact: true }).click();
  await page.locator('.ant-select-item-option').filter({ hasText: '李同事' }).click();
  await page.keyboard.press('Escape');
  await tasks.getByLabel('默认审核人', { exact: true }).click();
  const popup = page.locator('.ant-select-dropdown:visible');
  await expect(popup.getByText('张处理')).toHaveCount(0);
  await popup.locator('.ant-select-item-option').filter({ hasText: '李同事' }).click();
  await tasks.getByRole('button', { name: '保存任务系统' }).click();
  await expect.poll(() => state.tasks.defaultReviewer).toBe('extra');
  expect(state.feedback.defaultReviewer).toBe('review');
});

test('普通用户只能提交，审核和处理按钮按资格显示', async ({ page }) => {
  const state = await setup(page, false);
  state.items = [
    { id: 'pending', status: 'pending', title: '需求一', owner: 'extra', reviewer: 'test-user' },
    { id: 'assigned', title: '需求二', owner: 'extra', assignee: 'test-user', status: 'assigned' },
  ];
  await page.goto('/#tasks');
  await expect(page.getByText('需求一')).toBeVisible();
  await page.getByRole('button', { name: /联调管理员/ }).click();
  await expect(page.getByText('个人资料')).toBeVisible();
  await expect(page.getByText('协作配置')).toHaveCount(0);
  await expect(page.getByText('平台管理')).toHaveCount(0);
  await page.getByText('需求一').click();
  await expect(page.getByText('审核通过')).toHaveCount(0);
  await expect(page.getByText('开始处理')).toHaveCount(0);
  await page.getByRole('button', { name: /新增任务/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('王审核');
  await dialog.getByRole('button', { name: /取\s*消/ }).click();
  state.tasks.reviewers.push('test-user');
  await page.reload();
  await page.getByRole('button', { name: '审核通过' }).click();
  await expect(dialog).toContainText('张处理');
});

test('问题反馈排除本人，撤销最后一名其他审核人后阻止自审', async ({ page }) => {
  const state = await setup(page, false);
  state.feedback.reviewers = ['test-user', 'extra'];
  state.feedback.defaultReviewer = 'test-user';
  await page.goto('/#feedback');
  await page.getByRole('button', { name: /反馈问题/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('审核人').click();
  const options = page.locator('.ant-select-dropdown:visible .ant-select-item-option');
  await expect(options).toHaveText(['李同事']);
  await options.first().click();
  await dialog.getByRole('button', { name: /取\s*消/ }).click();
  await expect(dialog).toHaveCount(0);
  state.feedback.reviewers = ['test-user'];
  await page.getByRole('button', { name: /反馈问题/ }).click();
  await expect(page.getByText('暂无其他审核人，请联系管理员配置')).toBeVisible();
  await expect(dialog).toHaveCount(0);
});
