import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

// Run each route in a new Edge context. Keep the transport deterministic and
// report asset sizes separately from wall time on the build machine.
for (const route of ['overview', 'resource:daily-menu', 'resource:board-menu', 'screens', 'import']) {
  test('首屏资源 ' + route, async ({ page }) => {
    test.skip(process.env.RIGHTDATA_CAPACITY !== '1', '显式开启界面容量测试');
    const control = await installNativeMock(page);
    for (const [version] of control.screenEntries) control.screenEntries.set(version, '<!doctype html><html><body>大屏内容</body></html>');
    const board = control.configs.get('daily-board');
    board.metricBatchSize = 16;
    board.body = {
      enabled: true, editorVersion: 2, definitionIds: [], filters: [],
      widgets: Array.from({ length: 12 }, (_, i) => {
        const narrow = { x: 0, y: i * 3, w: 4, h: 3 };
        return {
          id: 'kpi-' + i, type: 'kpi', title: '部门 ' + i, valueFormat: 'raw', measure: '金额', aggregation: 'sum',
          source: { datasetId: 'rights-db', connectionId: 'rights-db', table: '权益明细', fields: [] },
          layouts: { lg: { x: i % 4 * 3, y: Math.floor(i / 4) * 3, w: 3, h: 3 }, md: narrow, sm: narrow },
        };
      }),
    };
    const point = id => ({ fields: [{ name: 'value' }], rows: [{ value: +id.slice(4) + 100 }], total: 1 });
    control.requestHandlers = new Map([
      ['/api/v1/resources/daily-board/execute', async r => point(r.body.widgetId)],
      ['/api/v1/resources/daily-board/metrics', async r => ({ items: Object.fromEntries(r.body.widgetIds.map(id => [id, point(id)])) })],
    ]);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      performance.setResourceTimingBufferSize(2000);
      window.__startupTasks = [];
      new PerformanceObserver(entries => {
        for (const task of entries.getEntries()) window.__startupTasks.push(Math.round(task.duration));
      }).observe({ type: 'longtask' });
    });
    await page.goto('/#' + route, { waitUntil: 'domcontentloaded' });
    if (route === 'resource:board-menu') {
      await expect(page.locator('.dashboard-kpi strong')).toHaveText(Array.from({ length: 12 }, (_, i) => String(i + 100)));
    } else if (route === 'resource:daily-menu') {
      await expect(page.getByText('9007199254740993', { exact: true })).toBeVisible();
    } else {
      const selector = { overview: '.overview-workspace', screens: 'iframe[title="数据大屏"]', import: '.rd-import-drop' }[route];
      await expect(page.locator(selector).first()).toBeVisible();
    }
    const metrics = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rendered = Math.round(performance.now());
      const assets = performance.getEntriesByType('resource').filter(r => r.name.startsWith(location.origin + '/assets/'));
      const scripts = assets.filter(r => r.name.endsWith('.js'));
      const bytes = items => items.reduce((n, resource) => n + resource.decodedBodySize, 0);
      const name = r => new URL(r.name).pathname.split('/').at(-1).replace(/-[\w-]{8}\.js$/, '');
      return { rendered, longestTask: Math.max(0, ...window.__startupTasks), js: bytes(scripts), bundleRequests: scripts.length,
        css: bytes(assets.filter(r => r.name.endsWith('.css'))), fonts: bytes(assets.filter(r => r.name.endsWith('.woff2'))),
        modules: scripts.map(name), heavy: scripts.filter(r => r.decodedBodySize >= 40000).map(name).sort() };
    });
    expect(errors).toEqual([]);
    expect(metrics.js).toBeGreaterThan(0);
    const { modules, ...summary } = metrics;
    if (route === 'screens' || route === 'resource:daily-menu') {
      expect(modules.filter(name => /^Dashboard|^StudioDashboard/.test(name))).toEqual([]);
    }
    if (route === 'resource:board-menu') {
      expect(modules.filter(name => /^(DashboardChart|DashboardTableWidget|DashboardRenderer|table|echarts[.]min)$/.test(name))).toEqual([]);
    }
    console.log(JSON.stringify({ route, ...summary }));
  });
}
