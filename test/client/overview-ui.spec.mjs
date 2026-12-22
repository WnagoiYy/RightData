import { readFile } from 'node:fs/promises';
import { test, expect } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';

function fixture() {
  return {
    counts: { connections: 8, reports: 32, users: 126, dashboards: 12, bulletins: 16, screens: 6 },
    days: [32, 45, 38, 56, 49, 68, 62].map((users, i) => ({
      date: '2026-12-' + String(7 + i).padStart(2, '0'), users, reports: [128, 186, 152, 218, 194, 256, 232][i],
    })),
    items: [
      ['report', '订单明细', '13T10:30', 'daily-menu'],
      ['dashboard', '权益运营看板', '13T09:15', 'board-menu'],
      ['h5', '各地市核销通报', '12T17:20'],
      ['screen', '贵州权益运营大屏', '12T14:00', undefined, 'daily-screen'],
      ['report', '城市订单汇总', '11T16:45', 'daily-menu'],
      ['dashboard', '渠道分析看板', '11T10:20'],
      ['h5', '订单日报', '10T18:00', 'bulletin-menu'],
      ['report', '权益发放明细', '10T11:30'],
      ['screen', '地市业务大屏', '09T15:10', undefined, 'daily-screen'],
      ['h5', '权益核销周报', '08T09:00', 'bulletin-menu'],
    ].map(([kind, name, stamp, menuId, screenId]) => ({ kind, name, publishedAt: '2026-12-' + stamp + ':00+08:00', menuId, screenId })),
  };
}

test('overview renders seven days, locked summaries, refresh and responsive cards', async ({ page }, info) => {
  const control = await installNativeMock(page);
  control.user.displayName = '管理员';
  control.systemItems = [
    { id: 'page:overview', page: 'overview', name: '系统概览' },
    { id: 'page:screens', page: 'screens', name: '数据大屏' },
    { id: 'page:agent', page: 'agent', name: 'AI 助手', hidden: true },
    ...['权限管理','应用配置','资源中心','数据管理','系统日志'].flatMap((name,i) => {
      const page = ['users','reports','files','data','access-log'][i];
      return [{ id: 'group:' + i, name, order: i }, { id: 'page:' + page, page, name, parentId: 'group:' + i }];
    }),
  ];
  const data = fixture();
  control.requestHandlers = new Map([['/api/v1/overview', () => data]]);
  await page.setViewportSize({ width: 1550, height: 980 });
  await page.goto('/#overview');
  await expect(page.locator('.ov-stat strong')).toHaveText(['8', '32', '126', '12', '16', '6']);
  await expect(page.locator('.ov-plot .ov-value')).toHaveCount(14);
  await expect(page.locator('.ov-news tbody tr')).toHaveCount(10);
  await expect(page.locator('.ov-news button')).toHaveCount(7);
  await expect(page.locator('.ov-news [aria-label="无访问权限"]')).toHaveCount(3);
  const locked = page.getByText('各地市核销通报', { exact: true });
  await locked.click();
  await expect(page).toHaveURL(/#overview$/);
  expect(await locked.evaluate(el => el.closest('button,a,[tabindex]'))).toBeNull();
  await expect(page.locator('.app-header .rd-agent-launch')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: info.outputPath('overview.png') });
  for (const [width, height] of [[1550, 980], [1350, 680], [1100, 740], [768, 860]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.locator('.overview-workspace').evaluate(el => {
      const box = selector => el.querySelector(selector).getBoundingClientRect();
      const bottom = box('.ov-chart:nth-child(2)').bottom;
      const assistant = document.querySelector('.rd-agent-launch').getBoundingClientRect();
      const aligned = Math.abs(box('.ov-stat:nth-child(3)').right - box('.ov-chart').right) < 1 &&
        Math.abs(box('.ov-stat:nth-child(4)').left - box('.ov-news').left) < 1;
      return el.scrollWidth <= el.clientWidth + 1 && box('.ov-plot svg').height > 90 &&
        (el.clientWidth <= 810 || (aligned && assistant.bottom <= box('.ov-scroll').top &&
          Math.abs(bottom - box('.ov-news').bottom) < 1 && Math.abs(bottom - el.getBoundingClientRect().bottom) < 1 &&
          el.scrollHeight <= el.clientHeight + 1));
    })).toBeTruthy();
  }
  delete data.items[0].menuId;
  data.items[1].name = '很长的看板名称'.repeat(20);
  await page.getByRole('button', { name: '刷新最近七天访问用户数' }).click();
  await expect(page.locator('.ov-news button')).toHaveCount(6);
  data.items = [];
  await page.getByRole('button', { name: '刷新最近七天访问报表次数' }).click();
  await expect(page.getByText('暂无上新')).toBeVisible();
});

test('overview uses menu routes and opens the requested non-default screen', async ({ page }) => {
  const control = await installNativeMock(page);
  control.requestHandlers = new Map([
    ['/api/v1/overview', fixture],
    ['/api/v1/screens', () => ({ items: [{ id: 'other', name: '其他' }, { id: 'daily-screen', name: '权益数据大屏' }], defaultScreenId: 'other', version: 1 })],
  ]);
  for (const [label, id, resource] of [['订单明细','daily-menu','daily-report'],['权益运营看板','board-menu','daily-board'],['订单日报','bulletin-menu','daily-bulletin'],['贵州权益运营大屏',null,'daily-screen']]) {
    await page.goto('/#overview');
    await page.locator('.ov-news').getByRole('button', { name: label, exact: true }).click();
    await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toBe(id ? '#resource:' + id : '#screens');
    await expect.poll(() => control.requests.some(req => req.path === '/api/v1/resources/' + resource)).toBe(true);
  }
  expect(control.requests.some(req => req.path === '/api/v1/resources/other')).toBe(false);
});

test('overview reads a live server snapshot and refreshes without recalculating', async ({ page }, info) => {
  test.skip(!process.env.RIGHTDATA_OVERVIEW_SESSION, 'requires isolated integration server');
  const session = JSON.parse((await readFile(process.env.RIGHTDATA_OVERVIEW_SESSION, 'utf8')).replace(/^\uFEFF/, ''));
  const login = await fetch(session.address + '/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: session.username, password: session.password }) });
  const { accessToken: token, user } = (await login.json()).data;
  const control = await installNativeMock(page);
  Object.assign(control.user, user);
  const snapshots = [];
  control.backendRequest = async input => {
    const url = new URL(input.path, session.address);
    url.search = new URLSearchParams(input.query);
    const response = await fetch(url, { headers: { authorization: 'Bearer ' + token } });
    const data = await response.json();
    if (url.pathname === '/api/v1/overview') snapshots.push(data.data);
    return { status: response.status, headers: {}, data };
  };
  await page.goto('/#overview');
  await expect(page.locator('.ov-plot .ov-value')).toHaveCount(14);
  await expect(page.locator('.ov-stat strong').nth(2)).toHaveText(String(snapshots[0].counts.users));
  await page.screenshot({ path: info.outputPath('overview-live.png') });
  const count = snapshots.length;
  await page.getByRole('button', { name: '刷新最近七天访问用户数' }).click();
  await expect.poll(() => snapshots.length).toBeGreaterThan(count);
  expect(snapshots.at(-1).updatedAt).toBe(snapshots[0].updatedAt);
});
