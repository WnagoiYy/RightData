// Run against an isolated Vite production build. No business credentials or live requests.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { preview } from '../../client/node_modules/vite/dist/node/index.js';
import { chromium } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

const phase = process.argv[2];
if (!phase || !/^[a-z0-9-]+$/.test(phase)) throw Error('Specify a build name');
const root = new URL('../../client/', import.meta.url);
const source = await readFile(new URL('src/lib/navigation.ts', root), 'utf8');
const routes = [...source.matchAll(/\{ key: '([^']+)', label: '([^']+)' \}/g)].map(([, id, label]) => ({ id, label }));
const host = await preview({ root: fileURLToPath(root), configFile: false,
  build: { outDir: fileURLToPath(new URL('../build/frontend-perf/' + phase, import.meta.url)) },
  preview: { host: '127.0.0.1', port: 14733, strictPort: true } });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const samples = [], errors = [];
try {
  const page = await browser.newPage({ viewport: {width:1440,height:900}, locale:'zh-CN' });
  const control = await installNativeMock(page);
  for (const version of control.screenEntries.keys()) {
    control.screenEntries.set(version, '<!doctype html><html><body>大屏内容</body></html>');
  }
  const policy = {reviewers:['review'],assignees:['worker'],defaultReviewer:'review',defaultAssignee:'worker',version:1};
  const people = {review:'审核人',worker:'处理人'};
  control.requestHandlers = new Map([
    ['/api/v1/collaboration/todos', () => ({lists:[],tasks:[],version:0})],
    ['/api/v1/collaboration/settings', () => ({policy,people})],
    ['/api/v1/collaboration', () => ({admin:true,policy,people,eligible:Object.keys(people),items:[]})],
  ]);
  for (const item of control.configs.values()) {
    if (item.kind === 'menu' && item.body.resourceId) routes.push({id:'resource:' + item.id, label:item.name});
  }
  routes.push({id:'resource-series',label:'资源编号'}, {id:'collaboration-settings',label:'协作配置'});
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const task = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration').value;
  const calls = from => control.requests.slice(from).map(r => r.path || r.command);
  let label;
  page.on('pageerror', e => errors.push([label,e.message]));
  const origin = 'http://127.0.0.1:14733/';
  const active = '.keep-alive-page:not([hidden])';
  await page.goto(origin + '#screens');
  await page.locator(active).waitFor();
  await page.waitForTimeout(600);
  for (const round of [0,1]) {
    for (const item of routes) {
      label = item.label;
      const from = control.requests.length;
      const before = await task();
      const ms = await page.evaluate(async ({id, active}) => {
        const old = document.querySelector(active);
        const same = (decodeURIComponent(location.hash.slice(1)) || 'overview') === id;
        const started = performance.now();
        if (!same) location.hash = id;
        for (;;) {
          await new Promise(requestAnimationFrame);
          const el = document.querySelector(active);
          if (el && (same || el !== old) && el.firstElementChild && !el.querySelector('.page-loading')) break;
          if (performance.now()-started > 5000) return -1;
        }
        await new Promise(requestAnimationFrame);
        return Math.round(performance.now()-started);
      }, {id:item.id,active});
      await page.waitForTimeout(round ? 180 : 400);
      const taskMs = Math.round((await task()-before)*1000);
      const metrics = await page.locator(active).evaluate(el => ({
        nodes: el.querySelectorAll('*').length, totalNodes: document.getElementsByTagName('*').length,
        tables: el.querySelectorAll('.ant-table').length, fixed: el.querySelectorAll('th[class*="cell-fix"]').length,
        overflow: Math.max(0,document.documentElement.scrollWidth-innerWidth),
        header: document.querySelector('.ant-breadcrumb')?.innerText,
        status: el.querySelector('.ant-result-title,.ant-alert-error')?.innerText,
        text: el.innerText.trim().slice(0,46),
      }));
      const row = {round,...item,ms,taskMs,calls:calls(from),...metrics};
      samples.push(row);
      console.log(JSON.stringify(row));
    }
  }
  const start = control.requests.length, before = await task();
  await page.waitForTimeout(16000);
  const idle = { taskMs:Math.round(1000*((await task())-before)), calls:calls(start) };
  await cdp.send('HeapProfiler.collectGarbage');
  console.log(JSON.stringify({idle,errors,heap:await cdp.send('Runtime.getHeapUsage')}));
  await writeFile(new URL('../results/'+phase+'.json',import.meta.url),JSON.stringify({routes,samples,idle,errors},null,2));
  const failed = samples.filter(row => row.ms < 0 || row.status || row.overflow > 0);
  if (failed.length || errors.length) {
    throw Error(JSON.stringify({ failed: failed.map(row => row.id), errors }));
  }
} finally {
  await browser.close();
  await host.close();
}
