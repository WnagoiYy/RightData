import { test, expect } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';
test('personal todos persist and remain usable in compact windows', async ({ page }, info) => {
  const control = await installNativeMock(page);
  let board = { lists: [], tasks: [], version: 0 };
  const live = process.env.TODO_TEST_URL;
  test.setTimeout(100000);
  if (live) {
    const me = await fetch(live + '/api/v1/auth/me', {
      headers: { authorization: 'Bearer ' + process.env.TODO_TEST_TOKEN },
    });
    expect(me.ok).toBeTruthy();
    Object.assign(control.user, (await me.json()).data);
    control.backendRequest = async (input) => {
      const url = new URL(input.path, live);
      url.search = new URLSearchParams(input.query);
      const res = await fetch(url, {
        method: input.method,
        headers: { authorization: 'Bearer ' + process.env.TODO_TEST_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify(input.body ?? undefined),
      });
      const data = await res.json();
      if (!res.ok) console.log(input.path, res.status, data.code);
      if (input.path.endsWith('/todos') && res.ok)
        board = input.body ? { ...input.body.board, version: data.data.version } : data.data;
      return { status: res.status, data, headers: {} };
    };
  } else {
    control.backendRequest = async (input) => {
      if (input.path.includes('/todos') && input.body) board = { ...input.body.board, version: board.version + 1 };
      const navigation = { items: [], systemItems: [
        { id: 'page:overview', name: '系统概览', page: 'overview', system: true },
        { id: 'group:collaboration', name: '协作事务', system: true },
        { id: 'page:todos', name: '个人待办', parentId: 'group:collaboration', page: 'todos', system: true },
      ] };
      const data = input.path.endsWith('/overview')
        ? { counts: { connections: 0, reports: 0, users: 1, dashboards: 0, bulletins: 0, screens: 0 }, days: [], items: [] }
        : input.path.includes('/todos')
        ? board
        : input.path.endsWith('/me')
          ? { ...control.user, navigation }
          : input.path.endsWith('/menus') ? navigation : { items: [] };
      return { status: 200, data: { code: 'ok', data }, headers: {} };
    };
  }
  await page.goto('/#overview');
  await page.locator('.side-menu').getByText('协作事务', { exact: true }).click();
  await page.locator('.side-menu').getByText('个人待办', { exact: true }).click();
  await expect(page).toHaveURL(/#todos$/);
  const area = page.locator('.td-board');
  const add = async (text) => {
    await area.getByPlaceholder('添加任务').fill(text);
    await area.getByPlaceholder('添加任务').press('Enter');
  };
  await expect(area).toBeVisible();
  await area.getByLabel('新建清单').click();
  await page.getByLabel('清单名称').fill('开发与测试');
  await page.getByLabel('清单名称').press('Enter');
  await add('明天下午3点验证 Excel 日期导入');
  await expect(area.getByLabel('任务名称', { exact: true })).toHaveValue('验证 Excel 日期导入');
  await expect(area.getByPlaceholder('截止时间')).toHaveValue(/15:00$/);
  for (const name of ['验证 XLS 文件', '验证 XLSX 文件', '核对入库结果']) {
    await area.getByPlaceholder('添加子任务').fill(name);
    await area.getByPlaceholder('添加子任务').press('Enter');
  }
  await area.getByLabel('完成子任务 验证 XLS 文件').check();
  await area.getByPlaceholder('添加描述').fill('核对预览和入库后的日期是否一致');
  await area.getByPlaceholder('添加描述').blur();
  await add('测试内网客户端升级');
  await add('整理数据开发需求');
  await area.getByText('验证 Excel 日期导入', { exact: true }).click();
  await expect.poll(() => board.tasks.length).toBe(3);
  expect(board.tasks[2].steps[0].done).toBe(true);
  expect(board.tasks[2].note).toContain('核对预览');
  await page.screenshot({ path: info.outputPath('personal-todos.png') });
  const remove = area.getByLabel('删除待办');
  await remove.click({ trial: true });
  await page.reload();
  await area
    .getByRole('button', { name: /^开发与测试/ })
    .first()
    .click();
  await area.getByLabel('完成 整理数据开发需求').click();
  await expect.poll(() => board.tasks.find((t) => t.title === '整理数据开发需求').done).toBe(true);
  await area.getByText('验证 Excel 日期导入', { exact: true }).click();
  await page.setViewportSize({ width: 980, height: 640 });
  await expect(area.getByLabel('任务名称', { exact: true })).toBeVisible();
  expect(await area.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await area.getByLabel('关闭详情').click();
  await expect(area.getByPlaceholder('搜索')).toBeVisible();
});
