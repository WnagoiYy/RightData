import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import * as XLSX from '../../client/node_modules/xlsx/xlsx.mjs';
import { installNativeMock } from './mock-native.mjs';
import { api, raw, login, manifest, base, out, saveJson } from './platform-audit-lib.mjs';

const credentials = JSON.parse(await readFile(new URL('../runtime/platform-audit-user.json', import.meta.url), 'utf8'));
const token = (await login(credentials.username, credentials.password)).accessToken;
const user = await api('/api/v1/auth/me', { token });
assert.ok(user.permissions.includes('data.export'));
assert.ok(!user.permissions.includes('jobs.read'));
const meta = await manifest();
assert.equal((await api('/api/probe')).ready, true);
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const control = await installNativeMock(page, { permissions: user.permissions });
Object.assign(control.user, user);
const requests = [], events = [], saves = [];
let cancelSave = false;
try {
  await page.exposeFunction('__fixRequest', async input => {
    requests.push({ path: input.path, method: input.method });
    const response = await raw(input.path, { token, method: input.method, body: input.body, key: input.idempotencyKey });
    return { status: response.status, data: response };
  });
  await page.exposeFunction('__fixDownload', async input => {
    const response = await fetch(base + input.path, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    return [...new Uint8Array(await response.arrayBuffer())];
  });
  await page.exposeFunction('__fixSave', async input => {
    if (cancelSave) return { saved: false };
    const file = new URL('viewer-fixed.xlsx', out);
    await writeFile(file, Buffer.from(input.bytes));
    saves.push(input);
    return { saved: true, path: fileURLToPath(file) };
  });
  await page.exposeFunction('__fixEvent', async input => {
    await api('/api/v1/client-events', { token, method: 'POST', body: { eventId: randomUUID(), occurredAt: new Date().toISOString(), category: 'client_export', action: 'file_generation', targetId: input.jobId, outcome: input.outcome } });
    if (!input.jobId.startsWith('RD-')) events.push(input);
    return {};
  });
  await page.addInitScript(() => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (command, args) => {
      if (command === 'api_request') return window.__fixRequest(args.request);
      if (command === 'api_download_read') return window.__fixDownload(args.request);
      if (command === 'desktop_save_file') return window.__fixSave(window.__rightdataFileRequest(args));
      if (command === 'export_event_enqueue') return window.__fixEvent(args.request);
      return original(command, args);
    };
  });
  await page.goto('http://127.0.0.1:1429/#resource:' + meta.prefix + '-report-menu');
  const exportButton = page.getByRole('button', { name: '导出', exact: true });
  await exportButton.click();
  await expect.poll(() => events.length, { timeout: 30000 }).toBe(1);
  assert.equal(events[0].outcome, 'success');
  assert.equal(saves.length, 1);
  const workbook = XLSX.read(Buffer.from(saves[0].bytes), { type: 'buffer' });
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[1]]);
  assert.equal(rows.length, 125);
  const completed = await api('/api/v1/jobs/' + events[0].jobId, { token });
  assert.equal(completed.clientReport.outcome, 'success');
  await page.waitForTimeout(1600);
  assert.equal(saves.length, 1);
  cancelSave = true;
  await exportButton.click();
  await expect.poll(() => events.length, { timeout: 30000 }).toBe(2);
  assert.equal(events[1].outcome, 'canceled');
  assert.equal(saves.length, 1);
  await expect(page.locator('.ant-notification-notice-info').getByText('已取消保存', { exact: true })).toBeVisible();
  const canceled = await api('/api/v1/jobs/' + events[1].jobId, { token });
  assert.equal(canceled.clientReport.outcome, 'canceled');
  const prior = JSON.parse(await readFile(new URL('recheck-results.json', out), 'utf8'));
  const foreign = prior.priorJobs.find(job => job.kind === 'export');
  const denied = await raw('/api/v1/jobs/' + foreign.id, { token });
  assert.equal(denied.status, 403);
  await page.screenshot({ path: fileURLToPath(new URL('frontend-viewer-export.png', out)) });
  await saveJson('frontend-viewer-export-results.json', { time: new Date().toISOString(), permissions: user.permissions, rows: rows.length, events, singleSave: true, foreignJobStatus: denied.status, saveDialog: 'simulated by test driver; actual XLSX bytes written to viewer-fixed.xlsx', requests });
  console.log(JSON.stringify({ rows: rows.length, jobsReadGranted: false, savedFiles: saves.length, outcomes: events.map(event => event.outcome), foreignJobStatus: denied.status }));
} finally {
  await api('/api/v1/auth/logout', { token, method: 'POST' });
  await browser.close();
}
