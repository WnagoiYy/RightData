// Windows-only. Run the isolated debug build with its own WebView2 profile
// and test pipe. The server accepts synthetic data on loopback only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createPipe } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../client/node_modules/@playwright/test/index.mjs';
import XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js';

assert.equal(process.platform, 'win32');
const root = fileURLToPath(new URL('../../', import.meta.url));
const binary = join(root, 'test/build/latency-native/debug/client.exe');
assert.equal(await realpath(binary), resolve(binary));
const entries = (await readdir(join(root, 'test/build/latency-web/assets'))).filter(name => /^export-runtime-[\w-]+\.js$/.test(name));
assert.equal(entries.length, 1);
const readers = (await readdir(join(root, 'test/build/latency-web/assets'))).filter(name => /^import-runtime-[\w-]+\.js$/.test(name));
assert.equal(readers.length, 1);
const runtime = await realpath(join(root, 'test/runtime'));
const work = await mkdtemp(join(runtime, 'file-ipc-'));
const runId = randomUUID();
const pipe = '\\\\.\\pipe\\rightdata-capacity-' + runId;
const user = { id: 'fixture', username: 'ipc-test', permissions: ['data.write'], disabled: false };
const token = randomUUID();
const file = Buffer.alloc(1024 * 1024);
for (let i = 0; i < file.length; i++) file[i] = i % 256;
let verified = 0;
let downloads = 0;
const parts = [JSON.stringify({ type: 'schema', fields: [
  { name: '编号', dataType: 'BIGINT' }, { name: '计数', dataType: 'INTEGER' }, { name: '地区', dataType: 'VARCHAR' },
] })];
for (let i = 0; i < 16; i++) {
  const rows = Array.from({ length: 1000 }, (_, j) => [String(9007199254740993n + BigInt(i * 1000 + j)), String(i * 1000 + j), '华南地区，销售部门']);
  parts.push(JSON.stringify({ type: 'chunk', sequence: i, rows }));
}
const content = parts.join('\n') + '\n';
const sha256 = createHash('sha256').update(content).digest('hex');
const exportFile = Buffer.from(content + JSON.stringify({ type: 'complete', complete: true, totalRows: 16000, sha256 }) + '\n');
let badRequest;
const server = createServer(async (request, response) => {
  const id = randomUUID();
  response.setHeader('Content-Type', 'application/json');
  response.setHeader('X-Request-ID', id);
  try {
    const parts = [];
    for await (const chunk of request) parts.push(chunk);
    const body = Buffer.concat(parts);
    let data;
    if (request.url === '/api/probe') {
      data = { service: 'RightData', apiVersion: '1', ready: true };
    } else if (request.url === '/api/v1/auth/login') {
      assert.equal(JSON.parse(body).username, user.username);
      data = { user, expiresIn: 3600, accessToken: token, refreshToken: randomUUID() };
    } else {
      assert.ok(request.headers.authorization === 'Bearer ' + token);
      if (request.url === '/api/v1/auth/me?includeMenus=true') {
        data = { ...user, authzRevision: '1', navigation: { items: [], systemItems: [] } };
      } else if (request.url === '/api/v1/jobs/fixture-export/download') {
        downloads++;
        response.setHeader('Content-Type', 'application/x-ndjson');
        response.end(exportFile);
        return;
      } else if (request.url === '/api/v1/uploads') {
        const boundary = request.headers['content-type'].split('boundary=')[1];
        const name = body.indexOf('name="file"');
        const start = body.indexOf('\r\n\r\n', name) + 4;
        const end = body.indexOf('\r\n--' + boundary, start);
        assert.ok(name > 0 && start > name && end > start);
        assert.ok(body.subarray(start, end).equals(file), 'Received file differs from original bytes');
        assert.ok(body.includes('name="purpose"') && body.includes('\r\n\r\nimport\r\n'));
        data = { sizeBytes: end - start, sequence: ++verified };
      } else {
        throw Error('Unexpected fixture request ' + request.url);
      }
    }
    response.end(JSON.stringify({ code: 'ok', message: '', data, requestId: id }));
  } catch (error) {
    badRequest = error.message;
    response.writeHead(400);
    response.end(JSON.stringify({ code: 'fixture_error', message: 'fixture failed', requestId: id }));
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const control = createPipe(socket => {
  let bytes = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', part => {
    bytes = Buffer.concat([bytes, part]);
    if (bytes.length < 4 || bytes.length < bytes.readUInt32BE() + 4) return;
    const request = JSON.parse(bytes.subarray(4));
    const status = {
      running: true, enabled: true, autoStart: false, deviceId: 'ipc-fixture',
      serverUrl: base, allowPublicRelay: false,
      mode: 'direct', ready: true,
    };
    const reply = Buffer.from(JSON.stringify({ v: 1, id: request.id, ok: true, data: status }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(reply.length);
    socket.end(Buffer.concat([length, reply]));
  });
});
control.listen(pipe);
await once(control, 'listening');
const listener = createPipe().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const child = spawn(binary, [], {
  windowsHide: true, cwd: work, stdio: ['ignore', 'ignore', 'ignore'],
  env: { ...process.env, RIGHTDATA_NETWORK_PIPE: pipe, RIGHTDATA_TEST_DEBUG_PORT: String(port),
    RIGHTDATA_CLIENT_DATA_DIR: join(work, 'state'), WEBVIEW2_USER_DATA_FOLDER: join(work, 'webview'),
    TEMP: work, TMP: work },
});
const exited = once(child, 'exit');
let browser;
let page;
try {
  for (let i = 0; i < 180; i++) {
    if (child.exitCode !== null) throw Error('Isolated desktop process closed during startup');
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 2000 });
      break;
    } catch { await delay(500); }
  }
  assert.ok(browser);
  for (let i = 0; i < 120; i++) {
    page = browser.contexts().flatMap(context => context.pages()).find(tab => tab.url().startsWith('http://127.0.0.1:16420/'));
    if (page) break;
    await delay(500);
  }
  assert.ok(page, 'Isolated preview missing');
  await page.waitForFunction(() => !!window.__TAURI_INTERNALS__?.invoke);
  const result = await page.evaluate(async ({ base, username }) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const state = await invoke('transport_get_state');
    if (state.settings.serverUrl.replace(/\/$/, '') !== base) throw Error('Unexpected backend');
    const probe = await invoke('transport_probe');
    if (probe.service !== 'RightData' || !probe.ready) throw Error('Wrong fixture');
    await invoke('auth_login', { request: { username, password: 'temporary-fixture-password', remember: false } });
    const me = await invoke('api_request', { request: {
      method: 'GET', path: '/api/v1/auth/me', query: { includeMenus: 'true' },
    } });
    const current = await invoke('transport_get_state');
    if (!me.data.data.navigation || current.session.user.navigation || current.session.user.authzRevision !== '1') {
      throw Error('The session must only retain the current user');
    }
    const bytes = new Uint8Array(1024 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
    const metadata = { path: '/api/v1/uploads', fileName: '容量验证.xlsx', fields: { purpose: 'import' },
      method: 'POST', mediaType: 'application/octet-stream' };
    const run = async binary => {
      const start = performance.now();
      let payload;
      if (binary) {
        const header = new TextEncoder().encode(JSON.stringify(metadata));
        payload = new Uint8Array(4 + header.length + bytes.length);
        new DataView(payload.buffer).setUint32(0, header.length, true);
        payload.set(header, 4);
        payload.set(bytes, 4 + header.length);
      } else {
        payload = { request: { ...metadata, bytes: Array.from(bytes) } };
      }
      const response = await invoke('api_upload', payload);
      if (response.data.data.sizeBytes !== bytes.length) throw Error('Invalid response size');
      return performance.now() - start;
    };
    await run(false);
    await run(true);
    const records = [];
    for (const binary of [false, true, true, false]) {
      const samples = [];
      for (let i = 0; i < 6; i++) samples.push(+(await run(binary)).toFixed(2));
      records.push({ binary, samples });
    }
    return records;
  }, { base, username: user.username });
  assert.equal(badRequest, undefined);
  assert.equal(verified, 26);
  for (const binary of [false, true]) {
    const samples = result.filter(record => record.binary === binary).flatMap(record => record.samples).sort((a, b) => a - b);
    console.log(JSON.stringify({ binary, bytes: file.length, n: samples.length, p50ms: samples[5], p95ms: samples[11], samples }));
  }
  console.log('Verified all ' + verified + ' multipart uploads and the session projection');
  const excel = await page.evaluate(async ([entry, reader]) => {
    const { workbookBytes } = await import('/assets/' + entry);
    const worker = window.Worker;
    let converted = 0, previews = 0, files = 0;
    let stopped = 0;
    window.Worker = class extends worker {
      constructor(url, options) {
        super(url, options);
        this.addEventListener('message', ({ data }) => {
          if (data.bytes) converted++;
          if (data.value?.rows) previews++;
          if (data.value?.buffer) files++;
        });
      }
      terminate() { stopped++; super.terminate(); }
    };
    try {
      const start = performance.now();
      const file = await window.__TAURI_INTERNALS__.invoke('api_download_read', { request: { path: '/api/v1/jobs/fixture-export/download' } });
      const input = new Uint8Array(file);
      const bytes = input.length;
      const received = performance.now();
      const output = await workbookBytes(input, '测试', { name:'测试', company:'', position:'', source:'测试', id:'RD-'+crypto.randomUUID(), actor:'capacity', time:new Date().toISOString(), png:Uint8Array.from(atob(document.createElement('canvas').toDataURL().split(',')[1]),c=>c.charCodeAt(0)) });
      const finished = performance.now();
      const { openImportSession } = await import('/assets/' + reader);
      const controller = new AbortController();
      const book = await openImportSession(new File([output], '往返.xlsx'), controller.signal);
      const sheet = await book.preview('测试');
      const mapping = sheet.headers.map(source => ({ source, target: source, included: true, dataType: 'VARCHAR' }));
      const csv = await book.csv('测试', mapping);
      controller.abort();
      const imported = { previews, files, previewRows: sheet.rows.length, total: sheet.rowCount, sha256: csv.sha256,
        bytes: csv.buffer.byteLength, importMs: +(performance.now() - finished).toFixed(2) };
      let binary = '';
      for (let i = 0; i < output.length; i += 8192) binary += String.fromCharCode(...output.subarray(i, i + 8192));
      return { bytes, imported, xlsxBytes: output.length, converted, stopped, transferred: input.byteLength === 0,
        readMs: +(received - start).toFixed(2), convertMs: +(finished - received).toFixed(2), body: btoa(binary) };
    } finally { window.Worker = worker; }
  }, [entries[0], readers[0]]);
  assert.equal(downloads, 1);
  assert.equal(excel.bytes, exportFile.length);
  assert.equal(excel.converted, 1);
  assert.equal(excel.stopped, 2);
  assert.equal(excel.imported.previews, 1);
  assert.equal(excel.imported.files, 1);
  assert.equal(excel.imported.total, 16000);
  assert.equal(excel.imported.previewRows, 50);
  const expected = createHash('sha256').update('编号,计数,地区');
  for (let i = 0; i < 16000; i++) expected.update('\n' + String(9007199254740993n + BigInt(i)) + ',' + i + ',华南地区，销售部门');
  assert.equal(excel.imported.sha256, expected.digest('hex'));
  assert.ok(excel.transferred);
  const { body, ...stats } = excel;
  const workbook = XLSX.read(Buffer.from(body, 'base64'), { type: 'buffer', raw: true, dense: true });
  assert.deepEqual(workbook.SheetNames, ['数据安全','测试']);
  const cells = XLSX.utils.sheet_to_json(workbook.Sheets['测试'], { header: 1, raw: true });
  assert.equal(cells.length, 16001);
  for (let i = 0; i < 16000; i++) assert.deepEqual(cells[i + 1], [String(9007199254740993n + BigInt(i)), i, '华南地区，销售部门']);
  console.log(JSON.stringify({ ...stats, rows: cells.length - 1, verifiedCells: 48000 }));
} finally {
  if (badRequest) console.error('Fixture error', badRequest);
  if (page) await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('app_exit')).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (child.exitCode === null) await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null) child.kill();
  await exited;
  control.close();
  server.closeAllConnections();
  server.close();
  if (dirname(await realpath(work)) === runtime && (await realpath(work)) === work) {
    await rm(work, { recursive: true, maxRetries: 8, retryDelay: 500 });
  }
}
