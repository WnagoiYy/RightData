import { createServer } from '../../client/node_modules/vite/dist/node/index.js';
import { chromium } from '../../client/node_modules/@playwright/test/index.mjs';
import { fileURLToPath } from 'node:url';
import { writeFile } from 'node:fs/promises';

const phase = process.argv[2];
if (!['before', 'after'].includes(phase)) throw new Error('Expected before or after');
const root = fileURLToPath(new URL('../../client/', import.meta.url));
const started = performance.now();
const server = await createServer({ root, configFile: `${root}/vite.config.ts`, cacheDir: fileURLToPath(new URL(`../runtime/startup-cold-${phase}`, import.meta.url)), server: { port: 1423, host: '127.0.0.1', strictPort: true, open: false } });
let browser;
try {
  await server.listen();
  const listeningMs = Math.round(performance.now() - started);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const navigationStarted = performance.now();
  await page.goto('http://127.0.0.1:1423/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.getByRole('heading', { name: '用户登录' }).waitFor({ timeout: 60000 });
  const watched = server.watcher.getWatched();
  const report = { phase, listeningMs, navigationMs: Math.round(performance.now() - navigationStarted), totalMs: Math.round(performance.now() - started), watchedDirectories: Object.keys(watched).length, watchedTargetDirectories: Object.keys(watched).filter(path => path.includes('/target/') || path.includes('\\target\\')).length, memoryMiB: Math.round(process.memoryUsage().rss / 1048576), errors };
  await writeFile(new URL(`../results/startup-cold-${phase}.json`, import.meta.url), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally { await browser?.close(); await server.close(); }
