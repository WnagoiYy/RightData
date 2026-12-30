import { createHash } from 'node:crypto';
export async function installNativeMock(page, options = {}) {
  const permissions = options.permissions || ['*'];
  const menuIds = options.menuIds ?? ['page:overview', 'page:todos', 'page:knowledge', 'page:tasks', 'page:feedback', 'page:menu-requests', 'page:dacp', 'page:mcp'];
  const user = { id: 'test-user', username: '联调管理员', permissions, menuIds, disabled: false };
  const control = { requests: [], authenticated: options.authenticated !== false, unauthorized: false, downloads: [], saves: [], exportEvents: [], configs: new Map(), jobs: new Map(), collectorJobs: new Map(), collectorRuns: [], jobErrors: new Map(), jobDelays: new Map(), jobGates: new Map(), jobCompletions: [], failNext: undefined };
  control.user = user;
  control.update = { available: false, currentVersion: '0.1.0', configured: false };
  const fields = options.fields ?? [
    { name: '编号', dataType: 'BIGINT', nullable: false, primaryKey: true, ordinal: 0 },
    { name: '地市', dataType: 'VARCHAR', nullable: false, ordinal: 1 },
    { name: '产品', dataType: 'VARCHAR', nullable: true, ordinal: 2 },
    { name: '金额', dataType: 'DECIMAL(18,2)', nullable: true, ordinal: 3 },
  ];
  control.rows = [
    { 编号: '9007199254740993', 地市: '贵阳', 产品: '权益产品 A', 金额: '1280.50' },
    { 编号: '9007199254740994', 地市: '遵义', 产品: '权益产品 B', 金额: '960.00' },
    { 编号: '9007199254740995', 地市: '毕节', 产品: '权益产品 A', 金额: '2310.80' },
    { 编号: '9007199254740996', 地市: '六盘水', 产品: null, 金额: '800.00' },
  ];
  const saved = (id, kind, name, body) => ({ id, kind, name, body, ownerId: user.id, version: 1, updatedAt: '2026-10-23T01:00:00Z' });
  for (const config of [
    saved('daily-query', 'query', '权益明细取数', { datasetId: 'rights-db', permissions: [], query: { table: '权益明细', limit: 100 } }),
    saved('daily-report', 'report', '权益日常明细', { enabled: true, permissions: [], definitionIds: ['daily-query'], primaryDefinitionId: 'daily-query', columns: [], parameters: [], pageSize: 20 }),
    saved('daily-board', 'dashboard', '权益运营看板', { enabled: true, permissions: [], definitionIds: ['daily-query'], widgets: [{ id: 'detail', type: 'table', title: '地市数据', definitionId: 'daily-query' }], refreshSeconds: 0 }),
    saved('daily-bulletin', 'h5', '权益日报', { enabled: true, permissions: [], definitionIds: ['daily-query'], html: '<main><h2>权益日报</h2><div id="result"></div><script>window.rightData.query("daily-query").then(result => document.querySelector("#result").textContent = "已加载 " + result.rows.length + " 条记录")</script>' }),
    saved('daily-screen', 'screen', '权益数据大屏', { enabled: true, permissions: [], definitionIds: ['daily-query'], parameters: [] }),
    saved('secondary-screen', 'screen', '备用数据大屏', { enabled: true, permissions: [], definitionIds: ['daily-query'], parameters: [] }),
    saved('daily-menu', 'menu', '权益日常明细', { enabled: true, permissions: [], parentId: '', order: 1, resourceId: 'daily-report', resourceKind: 'report' }),
    saved('board-menu', 'menu', '权益运营看板', { enabled: true, permissions: [], parentId: '', order: 2, resourceId: 'daily-board', resourceKind: 'dashboard' }),
    saved('bulletin-menu', 'menu', '权益日报', { enabled: true, permissions: [], parentId: '', order: 3, resourceId: 'daily-bulletin', resourceKind: 'h5' }),
    saved('screen-menu', 'menu', '权益数据大屏', { enabled: true, permissions: [], parentId: '', order: 4, resourceId: 'daily-screen', resourceKind: 'screen' }),
  ]) control.configs.set(config.id, config);
  const screenVersion = (version, marker, sizeBytes = 1024) => ({
    screenId: 'daily-screen', version, entry: 'index.html', containerApiVersion: 1,
    files: [{ path: 'index.html', size: 200, sha256: marker.repeat(64) }, { path: 'screen.css', size: 80, sha256: marker.repeat(64) }, { path: 'screen.js', size: 300, sha256: marker.repeat(64) }],
    sha256: marker.repeat(64), sizeBytes, createdAt: `2026-10-${version === '1.0.0' ? '20' : '22'}T00:00:00Z`,
    downloadUrl: `/api/v1/screens/daily-screen/versions/${version}/download`,
  });
  control.screenVersions = new Map([['2.0.0', screenVersion('2.0.0', 'b', 2048)], ['1.0.0', screenVersion('1.0.0', 'a')]]);
  control.screenUploadBytes = new Map();
  control.screenPublication = { publishedVersion: control.screenVersions.get('1.0.0'), publishRevision: 1, publishedAt: '2026-10-21T00:00:00Z' };
  const screenEntry = version => `<!doctype html><html><head><link rel="stylesheet" href="./screen.css"></head><body><main data-screen-version="${version}"><h1>大屏 ${version}</h1><div id="bound-query">等待查询</div><div id="forbidden-query">等待拒绝</div><div id="external-fetch">等待阻止</div><div id="native-ipc"></div><script type="module" src="./screen.js"></script></main></body></html>`;
  control.screenEntries = new Map([...control.screenVersions.keys()].map(version => [version, screenEntry(version)]));
  control.screenPrepares = [];
  control.screenCache = new Map();
  control.screenDownloads = [];
  control.screenReleases = [];
  control.screenListCompletions = [];
  control.previewOpens = [];
  control.screenTokenSequence = 0;
  control.files = [{ id: 'guide', name: '权益口径说明.txt', size: 3200, ownerId: user.id, mediaType: 'text/plain', sha256: 'a'.repeat(64), updatedAt: '2026-10-23T01:00:00Z' }];
  const linkFixture = [
    ['三大计划日报更新', 'http://135.10.141.31:9000/dacp/dataps/devops/procTest/CMZJPR2500010848/false'],
    ['IT管理平台D333+D334', 'http://135.10.26.26/logon/index.html#/'],
    ['线下渠道高价值权益按日统计（剔除小黔包）', 'https://docs.qq.com/sheet/DQk9hVWx4T05Ja1Rs?tab=u95hur'],
    ['概产品中心主推产品发展情况-平台生态室述', 'https://docs.qq.com/sheet/DQm9ob2Z6aGxJYURY?tab=BB08J2'],
    ['【腾讯文档】附件：财统月报_2026xx月', 'https://docs.qq.com/sheet/DSk92Zk9CV3NnTWNx'],
    ['贵州移动2026年权益产品需求登记表', 'https://docs.qq.com/sheet/DTGVzaXF1THJVTEZO'],
    ['【腾讯文档】权益资料库', 'https://docs.qq.com/sheet/DVXJGakFHV3lzZm12'],
    ['贵州权益运营平台周月报', 'https://docs.qq.com/sheet/DZWVxTExwdUduZ2hN?tab=BB08J2'],
    ['权益线上渠道销量', 'https://docs.qq.com/sheet/DZXdNdVZGWmpETGpE?tab=BB08J2'],
    ['爱购商城发票平台链接：', 'https://manage.jf.cmft.com.cn/aibuy/user/login'],
    ['权益业务日常数据分析跟踪', 'https://www.kdocs.cn/l/caJhW2JQ4Okt'],
    ['权益数据汇总', 'https://www.kdocs.cn/l/cafMccq1q165'],
    ['贵州移动权益运营项目员工日周报填写', 'https://www.kdocs.cn/l/cbWLw0yJiz9o'],
    ['属地权益结算数据', 'https://www.kdocs.cn/l/cblCewe2xfWo?from=docs&startTime=1779267892119'],
    ['权益运营业务跟进表', 'https://www.kdocs.cn/l/ccak1tYo40Jn'],
    ['26年3月产品中心绩效考核表', 'https://www.kdocs.cn/l/ccbzHnQQ12XM'],
    ['26年二季度产品中心绩效考核表', 'https://www.kdocs.cn/l/ccbzHnQQ12XM'],
    ['【金山文档】26年三季度产品中心绩效考核表', 'https://www.kdocs.cn/l/ccbzHnQQ12XM'],
    ['26年三季度产品中心绩效考核表', 'https://www.kdocs.cn/l/ccbzHnQQ12XM'],
    ['报表能力-重点指标', 'https://www.kdocs.cn/l/cd69DTJEbuPg'],
    ['金山文档 | WPS云文档】营销活动日历', 'https://www.kdocs.cn/l/ceLO2G7C2Ize'],
    ['2026年贵州权益运营业务规划表', 'https://www.kdocs.cn/l/ces6uyylexFH'],
    ['经分临时需求管理', 'https://www.kdocs.cn/l/cf9QLYnVBYKu'],
    ['贵州移动算力产品办理数据报表', 'https://www.kdocs.cn/l/cfYxIvFyhul6'],
    ['金山文档 | WPS云文档】工作量统计表-20260512(2)', 'https://www.kdocs.cn/l/cfoz1MK4v0j2'],
    ['贵州权益运营项目9月绩效评分表', 'https://www.kdocs.cn/l/cgVojoLip88l'],
    ['权益工作梳理', 'https://www.kdocs.cn/l/chDzS6bLF1CL'],
    ['爱购商城运营规划v2', 'https://www.kdocs.cn/l/ci5rMiO8yvRR'],
    ['工作量统计表', 'https://www.kdocs.cn/l/ckOvQzRfS8HM'],
    ['权益口径', 'https://www.kdocs.cn/l/cmbyvR9K6Dxj'],
    ['贵州权益运营项目绩效评分表_v3', 'https://www.kdocs.cn/l/cnibE4yMGBi0'],
    ['贵州权益运营项目绩效评分表_v3（副本）', 'https://www.kdocs.cn/l/cnibE4yMGBi0'],
    ['团队信息收集', 'https://www.kdocs.cn/l/cq0uQfcFg5rN'],
    ['权益相关日数据', 'https://www.kdocs.cn/l/cqZC9ie2pdNb'],
    ['权益产品情况汇总', 'https://www.kdocs.cn/l/cqhbS9fuyc2t'],
    ['2026-线下渠道权益工作表', 'https://www.kdocs.cn/l/crx6xWHYOQC3'],
    ['金山文档 | WPS云文档】互联网渠道产品申请模板', 'https://www.kdocs.cn/l/ctupJw6iBEF1'],
    ['贵州权益运营项目绩效评分表(1)', 'https://www.kdocs.cn/l/cuYc1g2OUfGT'],
    ['金山文档 | WPS云文档】原子权益库（新）', 'https://www.kdocs.cn/l/cua59WLe7mGO'],
    ['权益业务需求整理', 'https://www.kdocs.cn/l/cvFnciQ7Zr0c'],
  ];
  control.onlineLinks = linkFixture.map(([name, url], index) => ({ id: `online-link-${index + 1}`, name, url, passwordConfigured: false, tags: [], rating: index % 5 + 1, ownerId: user.id, ownerName: user.username, createdAt: '2026-10-23T01:00:00Z', updatedAt: '2026-10-23T01:00:00Z', version: 1 }));
  control.settings = { serverUrl: 'http://127.0.0.1:8003', discoveryUrl: 'https://39.106.128.14', allowPublicRelay: false };
  const state = () => ({ settings: control.settings, connection: { mode: 'direct', apiVersion: '1', ready: true }, session: { authenticated: control.authenticated, user: control.authenticated ? user : undefined, remember: true } });
  const result = data => ({ status: 200, headers: {}, data: { code: 'ok', message: '', data, requestId: 'test-request' } });
  const query = () => ({ fields, rows: control.rows, total: control.queryTotal ?? control.rows.length, truncated: control.queryTruncated === true, ...(control.querySummary ? { summary: control.querySummary } : {}), ...(control.boundValues ? { boundValues: control.boundValues } : {}), ...(control.rowTokens ? { rowTokens: control.rowTokens } : {}) });
  control.query = query;
  await page.exposeFunction('__rightdataTestNative', async (command, args) => {
    const input = args?.request || args?.input || {};
    control.requests.push({ command, ...input, ...(args?.cancelId ? { cancelId: args.cancelId } : {}) });
    if (control.reportGate && input?.path?.endsWith('/execute')) await control.reportGate;
    if (command === 'cancel_query') return { ok: true, value: null };
    try {
      if (control.failNext) { const error = control.failNext; control.failNext = undefined; throw error; }
      if (control.dataTransport && (command === 'api_request' || command === 'api_upload')) {
        const response = await control.dataTransport(command, input);
        if (response) return { ok:true, value:response };
      }
      if (command === 'development_command') return { ok: true, value: await control.development?.(input) ?? (['list','logs'].includes(input.action)?[]:{}) };
      if (command === 'transport_get_state') return { ok: true, value: state() };
      if (command === 'dacp_status') return { ok: true, value: { saved: Boolean(control.dacpCredential) } };
      if (command === 'dacp_open') {
        if (control.dacpGate) await control.dacpGate;
        if (control.dacpError) throw control.dacpError;
        control.dacpCredential = input.credential || control.dacpCredential;
        return { ok: true, value: { saved: Boolean(control.dacpCredential) } };
      }
      if (command === 'dacp_credential_save') {
        control.dacpCredential = input.credential;
        return { ok: true, value: { saved: true } };
      }
      if (command === 'app_environment_list') return { ok: true, value: Object.keys(control.environment || {}) };
      if (command === 'app_environment_update') {
        control.environment ??= {};
        if (input.value === null) delete control.environment[input.name];
        else control.environment[input.name] = input.value;
        return { ok: true, value: Object.keys(control.environment).sort() };
      }
      if (command === 'ai_settings_get') {
        if (!control.aiSettings) return { ok: true, value: { items: [] } };
        const { apiKey, ...item } = control.aiSettings;
        return { ok: true, value: { items: [{ ...item, apiKeyConfigured: Boolean(apiKey) }] } };
      }
      if (command === 'ai_settings_save') {
        control.aiSettings = { ...input, apiKey: input.apiKey || control.aiSettings?.apiKey };
        return { ok: true, value: { saved: true } };
      }
      if (command === 'embed_prewarm' || command === 'online_link_reset') {
        control.requests.at(-1).online = args?.online;
        return { ok: true, value: {} };
      }
      if (command === 'dacp_set_visible' || command === 'online_link_set_visible') {
        control.requests.at(-1).visible = args?.visible;
        return { ok: true, value: {} };
      }
      if (command === 'dacp_resize' || command === 'dacp_close') return { ok: true, value: {} };
      if (command === 'online_link_open') {
        control.onlineLinkOpen = input;
        if (control.onlineLinkGate) await control.onlineLinkGate;
        if (control.onlineLinkError) throw control.onlineLinkError;
        return { ok: true, value: {} };
      }
      if (command === 'online_link_resize' || command === 'online_link_close') return { ok: true, value: {} };
      if (command === 'transport_get_logs') return { ok: true, value: { items: control.logs || [] } };
      if (command === 'client_update_check') {
        control.requests.at(-1).startup = args?.startup;
        return { ok: true, value: control.update };
      }
      if (command === 'export_event_status') return { ok: true, value: { pending: 0, rejected: 0 } };
      if (command === 'client_update_download') {
        if (control.updateDownloadGate) await control.updateDownloadGate;
        if (control.updateDownloadError) throw control.updateDownloadError;
        return { ok: true, value: { verified: true, version: input.version } };
      }
      if (command === 'client_update_install') {
        control.requests.at(-1).automatic = args?.automatic;
        return { ok: true, value: { started: true } };
      }
      if (command === 'network_service_get_state') return { ok: true, value: { running: true, enabled: true, autoStart: false, deviceId: 'test-device', mode: 'direct', ready: true } };
      if (command === 'network_service_set_enabled') return { ok: true, value: { running: true, enabled: input.enabled, autoStart: false, deviceId: 'test-device', mode: input.enabled ? 'direct' : 'disconnected', ready: input.enabled } };
      if (command === 'network_service_set_autostart') return { ok: true, value: { running: true, enabled: true, autoStart: input.autoStart, deviceId: 'test-device', mode: 'direct', ready: true } };
      if (command === 'transport_probe') {
        if (control.probeGate) await control.probeGate;
        if (control.probeError) throw control.probeError;
        return { ok: true, value: { service: 'RightData', apiVersion: '1', ready: true, mode: 'direct', latencyMs: 4 } };
      }
      if (command === 'transport_configure') { control.settings = input; return { ok: true, value: state() }; }
      if (command === 'auth_restore') {
        await control.restoreGate;
        if (control.restoreError) throw control.restoreError;
        return { ok: true, value: { authenticated: control.authenticated, user: control.authenticated ? user : undefined } };
      }
      if (command === 'auth_login') {
        if (input.password === 'wrong') throw { status: 401, code: 'invalid_credentials', message: '账号或密码不正确' };
        control.authenticated = true; return { ok: true, value: { authenticated: true, user, expiresIn: 900, remember: input.remember } };
      }
      if (command === 'auth_logout') { control.authenticated = false; return { ok: true, value: { loggedOut: true, remoteRevoked: true } }; }
      if (command === 'mcp_exports') return { ok: true, value: [] };
      if (command === 'collector_job_list') return { ok: true, value: { items: [...control.collectorJobs.values()] } };
      if (command === 'collector_job_delete') {
        control.collectorJobs.delete(input.id);
        return { ok: true, value: {} };
      }
      if (command === 'collector_job_save') {
        const id = input.id || `collector-${Date.now()}`;
        const previous = control.collectorJobs.get(id);
        const item = { ...input, id, status: previous?.status || 'idle', createdAt: previous?.createdAt || '2026-10-23T01:00:00Z', updatedAt: '2026-10-23T01:00:00Z' };
        control.collectorJobs.set(id, item);
        return { ok: true, value: item };
      }
      if (command === 'collector_preview') return { ok: true, value: { columns: ['编号', '地市'], rows: [{ 编号: '1', 地市: '贵阳' }] } };
      if (command === 'collector_run_start') {
        const runId = `run-${Date.now()}`;
        control.collectorRuns.push({ id: runId, jobId: input.jobId, state: 'running' });
        return { ok: true, value: { runId } };
      }
      if (command === 'collector_run_pause' || command === 'collector_upload_start') return { ok: true, value: {} };
      if (command === 'collector_run_list') {
        const runs = control.collectorRuns.filter(item => (!input.jobId || item.jobId === input.jobId)
          && (!input.state || item.state === input.state)
          && (!input.query || [item.name, item.taskdate].join(' ').includes(input.query)));
        const start = ((input.page ?? 1) - 1) * (input.pageSize ?? 0);
        return { ok: true, value: { items: input.pageSize ? runs.slice(start, start + input.pageSize) : runs, total: runs.length } };
      }
      if (command === 'collector_runtime_list') return { ok: true, value: { items: [{ id: 'python-3.12', path: 'C:/Python312/python.exe', version: '3.12.8', valid: true }] } };
      if (command === 'collector_runtime_verify') return { ok: true, value: { valid: true, version: '3.12.8', dependencies: [] } };
      if (command === 'python_settings_get') return { ok: true, value: { defaultPath: control.pythonPath ?? 'C:/Python312/python.exe' } };
      if (command === 'python_settings_save') {
        control.pythonPath = input.defaultPath || '';
        return { ok: true, value: { saved: true, defaultPath: control.pythonPath } };
      }
      if (command === 'pick_database_package') return { ok: true, value: control.packagePath || null };
      if (command === 'api_upload' && input.path === '/api/v1/data-files/package/restore') {
        (control.packageUploads ??= []).push(input.filePath);
        return { ok: true, value: { status: 200, data: { code: 'ok', data: { restartRequired: true } } } };
      }
      if (command === 'api_download_read') {
        if (control.exportReadError) throw control.exportReadError;
        const prefix = [JSON.stringify({ type: 'schema', fields }), JSON.stringify({ type: 'chunk', sequence: 0, rows: control.rows.map(row => fields.map(field => row[field.name])) })].join('\n') + '\n';
        const sha256 = createHash('sha256').update(prefix).digest('hex');
        return { ok: true, value: [...new TextEncoder().encode(prefix + JSON.stringify({ type: 'complete', complete: true, totalRows: control.rows.length, sha256 }) + '\n')] };
      }
      if (command === 'api_download') { control.downloads.push(input); return { ok: true, value: { saved: true, path: `test/${input.suggestedName}`, size: 32 } }; }
      if (command === 'desktop_save_file') { if (control.exportSaveError) throw control.exportSaveError; control.saves.push(input); return { ok: true, value: { saved: true, path: `test/${input.suggestedName}` } }; }
      if (command === 'export_event_enqueue') { control.exportEvents.push(input); return { ok: true, value: {} }; }
      if (command === 'preview_open') { control.previewOpens.push(input); return { ok: true, value: { created: true, label: 'preview-test' } }; }
      if (command === 'screen_prepare') {
        const cached = input.preferCache && !input.preview ? control.screenCache.get(input.resourceId) : undefined;
        if (!cached && control.screenPrepareGate) await control.screenPrepareGate;
        if (control.failNextScreenPrepare) { const error = control.failNextScreenPrepare; control.failNextScreenPrepare = undefined; throw error; }
        const version = cached || (input.preview ? input.version : control.screenPublication.publishedVersion?.version);
        const record = control.screenVersions.get(version);
        if (!record) throw { status: 404, code: 'screen_version_not_found', message: '大屏版本不存在' };
        const cacheHit = control.screenCache.get(input.resourceId) === version;
        if (!cacheHit) control.screenDownloads.push({ resourceId: input.resourceId, version });
        if (!input.preview) control.screenCache.set(input.resourceId, version);
        const prepared = { resourceId: input.resourceId, version, entryHtml: control.screenEntries.get(version), baseUrl: `http://rd-screen.localhost/screen-${++control.screenTokenSequence}/`, cacheHit, sha256: record.sha256 };
        control.screenPrepares.push({ ...input, result: prepared });
        return { ok: true, value: prepared };
      }
      if (command === 'screen_release') { control.screenReleases.push(input.baseUrl); return { ok: true, value: {} }; }
      if (command === 'api_upload') {
        if (input.path === '/api/v1/uploads') return { ok: true, value: result({ uploadId: 'test-upload', sizeBytes: input.bytes.length, sha256: createHash('sha256').update(Buffer.from(input.bytes)).digest('hex'), expiresAt: new Date(Date.now() + 3600000).toISOString() }) };
        if (input.path === '/api/v1/screens/daily-screen/versions') {
          const version = control.nextScreenUploadVersion || input.fileName.match(/(\d+\.\d+\.\d+)/)?.[1] || '3.0.0';
          control.nextScreenUploadVersion = undefined;
          const bytes = JSON.stringify(input.bytes);
          if (control.screenUploadGate) await control.screenUploadGate;
          if (control.screenUploadDelayMs) await new Promise(resolveDelay => setTimeout(resolveDelay, control.screenUploadDelayMs));
          const existing = control.screenVersions.get(version);
          if (existing) {
            if (control.screenUploadBytes.get(version) === bytes) return { ok: true, value: result(existing) };
            throw { status: 409, code: 'screen_version_exists', message: '相同版本已存在且内容不同' };
          }
          const record = screenVersion(version, 'c', input.bytes.length);
          control.screenVersions.set(version, record); control.screenUploadBytes.set(version, bytes);
          control.screenEntries.set(version, screenEntry(version));
          return { ok: true, value: result(record) };
        }
        const file = { id: 'uploaded-file', name: input.fileName, size: input.bytes.length, mediaType: input.mediaType, updatedAt: new Date().toISOString(), ownerId: user.id }; control.files.push(file);
        return { ok: true, value: result(file) };
      }
      if (command !== 'api_request') throw { message: `Unmocked native command ${command}` };
      if (control.unauthorized) throw { status: 401, code: 'unauthenticated', message: '登录已失效' };
      const url = new URL(input.path, 'http://test');
      const path = decodeURIComponent(url.pathname);
      if (control.pathErrors?.has(path)) throw control.pathErrors.get(path);
      if (control.backendRequest && (path === '/api/v1/folders' || path.startsWith('/api/v1/collaboration') || path === '/api/v1/overview' || path.startsWith('/api/v1/resources/') || path === '/api/v1/auth/me' || path === '/api/v1/menus')) {
        return { ok: true, value: await control.backendRequest(input) };
      }
      let data;
      if (control.requestHandlers?.has(path)) data = await control.requestHandlers.get(path)(input);
      else if (path === '/api/v1/overview') data = { counts: { connections: 0, reports: 0, users: 1, dashboards: 0, bulletins: 0, screens: 0 }, days: Array.from({ length: 7 }, (_, i) => ({ date: '2026-12-0' + (i + 1), users: 0, reports: 0 })), items: [] };
      else if (control.docsAssets?.has(path)) data = control.docsAssets.get(path);
      else if (path === '/api/v1/auth/me' || path === '/api/v1/menus') {
        const items = [...control.configs.values()].filter(config => config.kind === 'menu' && !config.body.system).map(config => ({ id: config.id, name: config.name, ...config.body }));
        const system = [...control.configs.values()].filter(config => config.kind === 'menu' && config.body.system && config.body.enabled !== false).map(config => ({ id: config.id, name: config.name, ...config.body }));
        data = { items, ...(Object.hasOwn(control, 'systemItems') ? { systemItems: control.systemItems } : control.systemNavigation ? { systemItems: system } : {}) };
        if (path === '/api/v1/auth/me') data = input.query?.includeMenus === 'true' ? { ...user, navigation: control.navigation || data } : user;
      }
      else if (path === '/api/v1/screens') {
        const items = [...control.configs.values()].filter(item => item.kind === 'screen' && item.body.enabled).map(({id,name}) => ({id,name}));
        const setting = control.configs.get('system:screen-default');
        data = control.screenCatalog || { items, defaultScreenId: items.find(item => item.id === setting?.body.screenId)?.id || items[0]?.id || null, version: setting?.version || 0 };
      }
      else if (path === '/api/v1/screens/default' && input.method === 'PUT') {
        const setting = control.configs.get('system:screen-default');
        if (input.body.version !== (setting?.version || 0)) throw {status:409,code:'version_conflict',message:'默认大屏已更新，请刷新后重试'};
        data = {...input.body,version:input.body.version+1};
        control.configs.set('system:screen-default',{id:'system:screen-default',kind:'settings',body:{screenId:input.body.screenId},version:data.version});
      }
      else if (path === '/api/v1/data-connections') data = {items:[{id:'rights-connection',name:'权益业务库',datasetId:'rights-db'}]};
      else if (path === '/api/v1/datasets') data = { datasets: Object.hasOwn(control, 'datasets') ? control.datasets : [{ id: 'rights-db', name: '权益业务库' }] };
      else if(path==='/api/v1/table-info'){
 const all=control.tableInfo||[],{datasetId,search='',page=1,size=50}=input.query||{};
 const rows=all.filter(r=>(!datasetId||r.datasetId===datasetId)&&[r.schemaName,r.tableName,r.comment].join(' ').includes(search));
 const databases=[...new Set(all.map(t=>t.datasetId))].map(id=>{const list=all.filter(t=>t.datasetId===id);return {id,file:list[0].databaseFile,name:list[0].databaseFile,count:list.length}});
 data={items:rows.slice((page-1)*size,page*size),total:rows.length,databases};
}
      else if (path === '/api/v1/table-info/fields') {
        const identity = ['datasetId', 'schemaName', 'tableName'].map(key => url.searchParams.get(key));
        data = { fields: control.tableInfoFields?.get(JSON.stringify(identity)) || [] };
      }
      else if (path.endsWith('/tables')) data = { tables: control.sqlTables ?? ['权益明细'] };
      else if (path.endsWith('/schema')) data = { fields };
      else if (path.endsWith('/sql:execute') && control.sqlConfirm) {
        if (!input.body.confirm) data = { confirm: true };
        else { control.sqlTables = ['新视图']; data = { ...query(), changed: true }; }
      }
      else if (path.endsWith('/query') || path.endsWith('/sql:query') || path.endsWith('/sql:execute')) data = query();
      else if (path.endsWith('/records:mutate')) data = { inserted: 0, updated: 1, deleted: 0 };
      else if (path.endsWith('/schema:mutate')) data = { success: true };
      else if (path === '/api/v1/report-series') data = { items: [{ prefix: 'R', name: '通用报表', kind: 'report', assigned: 0, next: 'R01' }] };
      else if (path === '/api/v1/configs/report/schema-sync') {
        const draft = input.body.fields;
        const current = control.reportSchema ?? fields;
        data = {
          added: current.filter(col => !draft.some(old => old.name === col.name)),
          changed: current.filter(col => draft.some(old => old.name === col.name && old.dataType !== col.dataType)),
          removed: draft.filter(old => !current.some(col => col.name === old.name)).map(col => col.name),
        };
      }
      else if (path === '/api/v1/configs') data = { items: [...control.configs.values()].filter(config => !url.searchParams.get('kind') || config.kind === url.searchParams.get('kind')) };
      else if (path === '/api/v1/folders') {
        const {kind,parent='',scope,search='',rating,tag,size=50,page=1}=input.body || input.query;
        const folders=(control.folders??=[]).filter(f=>f.kind===kind);
        const records=kind==='files'?control.files:kind==='online-links'?control.onlineLinks:control.documents||[];
        if(input.method==='POST'){
          const {action,id,ids,name}=input.body;
          data={};
          if(action==='create')control.folders.push({kind,name,id:'dir-'+Date.now(),parent,ownerId:user.id});
          if(action==='move')for(const row of records)if(ids.includes(row.id))row.folderId=parent;
          if(action==='recent')records.find(row=>row.id===id).recent=true;
          if(action==='rename')folders.find(row=>row.id===id).name=name;
          if(action==='delete')control.folders=control.folders.filter(row=>row.id!==id);
        }else{
          const children=folders.filter(f=>f.parent===parent);
          const path=[];let cursor=parent;
          while(cursor){const f=folders.find(f=>f.id===cursor);if(!f)break;path.unshift(f);cursor=f.parent}
          const rows=records.filter(r=>(scope||search||(r.folderId||'')===parent)&&(!tag||r.tags.includes(tag))&&(!Number(rating)||r.rating===Number(rating))&&(scope!=='recent'||r.recent)&&[r.name,r.title,r.url,...(r.tags||[])].join(' ').includes(search));
          const items=[...(!scope&&!search?children.map(f=>({...f,directory:true,folderId:parent})):[]),...rows].map(r=>({...r,ownerName:user.username,location:folders.find(f=>f.id===r.folderId)?.name||'根目录'}));
          data={children,path,items:items.slice((page-1)*size,page*size),total:items.length,tags:[...new Set(records.flatMap(r=>r.tags||[]))]};
        }
      }
      else if (path === '/api/v1/online-links') {
        if (input.method === 'POST') {
          const item = { ...input.body, id: `online-link-${Date.now()}`, passwordConfigured: Boolean(input.body.password), ownerId: user.id, ownerName: user.username, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), version: 1 };
          delete item.password; control.onlineLinks.unshift(item); data = item;
        } else data = { items: control.onlineLinks };
      }
      else if (/^\/api\/v1\/online-links\/[^/]+$/.test(path)) {
        const id = path.split('/')[4]; const item = control.onlineLinks.find(value => value.id === id);
        if (!item) throw { status: 404, message: '在线链接不存在' };
        if (input.method === 'PUT') { Object.assign(item, input.body, { id, version: item.version + 1, updatedAt: new Date().toISOString() }); if (input.body.password) item.passwordConfigured = true; delete item.password; data = item; }
        else if (input.method === 'DELETE') { control.onlineLinks = control.onlineLinks.filter(value => value.id !== id); data = {}; }
        else data = item;
      }
      else if (path === '/api/v1/screens/daily-screen/versions') {
        const offset = Number(url.searchParams.get('offset') || 0); const limit = Number(url.searchParams.get('limit') || 20);
        const snapshot = { items: [...control.screenVersions.values()].slice(offset, offset + limit), ...control.screenPublication };
        if (offset > 0 && control.screenListDelayMs) await new Promise(resolveDelay => setTimeout(resolveDelay, control.screenListDelayMs));
        control.screenListCompletions.push(offset);
        data = snapshot;
      }
      else if (path === '/api/v1/screens/secondary-screen/versions') data = { items: [], publishedVersion: null, publishRevision: 0, publishedAt: null };
      else if (path === '/api/v1/screens/daily-screen/publish' && input.method === 'POST') {
        if (control.failNextScreenPublishConflict) {
          control.failNextScreenPublishConflict = false;
          control.screenPublication = { ...control.screenPublication, publishRevision: control.screenPublication.publishRevision + 1 };
          throw { status: 409, code: 'version_conflict', message: '发布版本已更新' };
        }
        if (input.body.expectedRevision !== control.screenPublication.publishRevision) throw { status: 409, code: 'version_conflict', message: '发布版本已更新' };
        const publishedVersion = control.screenVersions.get(input.body.version);
        if (!publishedVersion) throw { status: 404, code: 'screen_version_not_found', message: '大屏版本不存在' };
        control.screenPublication = { publishedVersion, publishRevision: control.screenPublication.publishRevision + 1, publishedAt: new Date().toISOString() };
        data = control.screenPublication;
      }
      else if (path.startsWith('/api/v1/configs/') && input.method === 'PUT') {
        const id = path.split('/')[4]; const old = control.configs.get(id);
        if (old && old.version !== input.body.version) throw { code: 'version_conflict', status: 409, message: '配置已更新，请重新读取后保存' };
        data = { ...input.body, id, version: (old?.version || 0) + 1, ownerId: old?.ownerId ?? user.id, updatedAt: new Date().toISOString() }; control.configs.set(id, data);
      }
      else if (path.startsWith('/api/v1/configs/') && input.method === 'DELETE') { control.configs.delete(path.split('/')[4]); data = {}; }
      else if (path === '/api/v1/resources/preview') data = { body: input.body.body, data: input.body.definitionId || input.body.body?.source || input.body.widgetId || input.body.sourceKey ? query() : undefined };
      else if (path.endsWith('/execute')) data = query();
      else if (/^\/api\/v1\/resources\/[^/]+$/.test(path)) {
        const resource = control.configs.get(path.split('/')[4]);
        data = resource?.kind === 'screen' ? { ...resource, ...control.screenPublication } : resource;
      }
      else if (path === '/api/v1/files') data = { items: control.files };
      else if (path.startsWith('/api/v1/files/')) { const id = path.split('/')[4]; if (input.method === 'PATCH') Object.assign(control.files.find(file => file.id === id), input.body); if (input.method === 'DELETE') control.files = control.files.filter(file => file.id !== id); data = {}; }
      else if (path === '/api/v1/connections') data = { items: [{ id: 'rights-db', name: '权益业务库', fileId: 'db-file', createdAt: '2026-10-23T00:00:00Z' }] };
      else if (path === '/api/v1/data-files') data = { items: [{ id: 'db-file', name: 'rights.duckdb', kind: 'business', ownerId: user.id, size: 1048576, hasPassword: true, createdAt: '2026-10-23T00:00:00Z', connections: [{ id: 'rights-db', name: '权益业务库' }] }] };
      else if (path === '/api/v1/permission-menus') data = { items: control.permissionMenus || [], ...(control.permissionGroups ? {groups:control.permissionGroups} : {}) };
      else if (/^\/api\/v1\/users\/[^/]+\/roles$/.test(path) && input.method === 'PUT') {
        const account = control.users?.find(item => item.id === path.split('/')[4]);
        if (!account) throw { status: 404, message: '用户不存在' };
        account.roleIds = input.body.roleIds; data = {};
      }
      else if (/^\/api\/v1\/roles\/[^/]+\/menus$/.test(path) && input.method === 'PUT') {
        const id = path.split('/')[4]; const old = control.configs.get(id);
        if (old.version !== input.body.version) throw { status: 409, code: 'version_conflict', message: '角色已更新，请刷新后重试' };
        data = { ...old, body: { ...old.body, menuIds: input.body.menuIds }, version: old.version + 1 }; control.configs.set(id, data);
      }
      else if (path === '/api/v1/users' && input.method === 'POST') {
        data = { id: 'created-user', disabled: false, ...input.body, directPermissions: input.body.permissions || [] };
        control.users ||= [user]; control.users.push(data);
      }
      else if (/^\/api\/v1\/users\/[^/]+$/.test(path)) {
        const account = (control.users || [user]).find(item => item.id === path.split('/')[4]);
        if (!account) throw {status:404,message:'用户不存在'};
        if (input.method === 'PATCH' || input.method === 'PUT') { Object.assign(account,input.body); if ('permissions' in input.body) account.directPermissions = input.body.permissions; }
        data = account;
      }
      else if (path === '/api/v1/users') data = { items: control.users || [user, { id: 'analyst', username: '数据分析员', permissions: ['data.read', 'resources.read'], disabled: false }] };
      else if (/^\/api\/v1\/users\/[^/]+$/.test(path) && input.method === 'PUT') { data = input.body; }
      else if (path === '/api/v1/logs' || path === '/api/v1/query-logs') data = { items: control.logs || [{ id: 'event-1', createdAt: '2026-10-23T00:00:00Z', actorId: user.id, actorName: user.username, targetName: '权益业务库 / 权益明细', category: url.searchParams.get('category'), action: 'query', target: '权益明细', outcome: 'success', durationMs: 18, requestId: 'audit-test-id', source: 'workbench', sqlTemplate: 'SELECT * FROM "权益明细"' }] };
      else if (path === '/api/v1/client-events') data = { items: control.clientEvents || [] };
      else if (path === '/api/v1/import-jobs') data = { jobId: 'import-test', state: 'queued' };
      else if (path === '/api/v1/export-jobs' || /^\/api\/v1\/resources\/[^/]+\/export-jobs$/.test(path)) data = { jobId: 'export-test', state: 'queued' };
      else if (path.endsWith('/backups') && input.method === 'POST') data = { jobId: 'backup-test', state: 'queued' };
      else if (path.startsWith('/api/v1/jobs/')) {
        const id = path.split('/')[4];
        const gate = control.jobGates.get(id);
        if (gate) await gate;
        const delay = control.jobDelays.get(id);
        if (delay) await new Promise(resolveDelay => setTimeout(resolveDelay, delay));
        const jobError = control.jobErrors.get(id);
        if (jobError) throw jobError;
        control.jobCompletions.push(id);
        data = control.jobs.get(id) || { id, kind: id.startsWith('export') ? 'export' : 'import', datasetId: 'rights-db', state: 'succeeded', progress: { phase: 'done', percent: 100 }, result: { insertedRows: 2 }, createdAt: '2026-10-23T00:00:00Z', updatedAt: '2026-10-23T00:00:01Z', expiresAt: '2026-10-24T00:00:00Z' };
      }
      else throw { message: `Unmocked API ${input.method || 'GET'} ${path}` };
      return { ok: true, value: result(data) };
    } catch (error) { return { ok: false, error: typeof error === 'object' ? error : { message: String(error) } }; }
  });
  await page.addInitScript(() => {
    if (window.top !== window) return;
    window.isTauri = true;
    window.__rightdataTestResponses = [];
    window.__rightdataFileRequest = input => {
      if (!(input instanceof Uint8Array)) return input.request;
      const length = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
      const metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input.subarray(4, 4 + length)));
      return { ...metadata, bytes: Array.from(input.subarray(4 + length)) };
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    let callbackId = 0;
    const callbacks = new Map();
    window.__TAURI_INTERNALS__ = { transformCallback: callback => { const id = ++callbackId; callbacks.set(id, callback); return id; }, unregisterCallback: id => callbacks.delete(id), invoke: async (command, args) => {
      if (command.startsWith('agent_') && window.__rightdataTestAgent) {
        return window.__rightdataTestAgent(command, args, callbacks);
      }
      if (command === 'development_command' && args.progress) {
        const callback = callbacks.get(args.progress.id);
        let index = 0;
        window.emitDevelopmentProgress = message => callback({index:index++,message});
        args = {request:args.request};
      }
      if (command === 'collector_preview' && args.progress) {
        if (args.request.agent) {
          window.__lastAgentPreview = args.request;
          const callback = callbacks.get(args.progress.id);
          const steps = args.request.agent.nodeIds.map((nodeId, index) => {
            const step = { nodeId, state: 'succeeded', detail: { rowCount: 2, check: { field: 'city_id', value: 999, matchedRows: 1, sample: '[{"city_id":999,"amount":30}]' } } };
            callback({ index, message: step });
            return step;
          });
          const yesterday = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(Date.now() - 86400000));
          return { taskdate: args.request.date ?? yesterday, steps };
        }
        const node = args.request.flow.nodes.find(node => node.data.kind === 'source');
        const callback = callbacks.get(args.progress.id);
        callback({index:0,message:{nodeId:node.id,state:'running'}});
        await new Promise(resolve => setTimeout(resolve,750));
        callback({index:1,message:{nodeId:node.id,state:'succeeded',detail:{rowCount:1,sample:'[{"地市":"贵阳"}]'}}});
        return {taskdate:args.request.date};
      }
      if (command === 'plugin:event|listen') {
        if (args.event === 'rightdata:client-update-progress') window.emitUpdateProgress = payload => callbacks.get(args.handler)?.({ payload });
        if (args.event === 'dacp-feedback') window.emitDacpFeedback = payload => callbacks.get(args.handler)?.({ payload });
        return ++callbackId;
      }
      if (command === 'plugin:event|unlisten') return;
      if (command === 'api_upload' || command === 'desktop_save_file') {
        args = { request: window.__rightdataFileRequest(args) };
      }
      const result = await window.__rightdataTestNative(command, args);
      if (command === 'api_request' && args?.request?.path?.startsWith('/api/v1/jobs/')) window.__rightdataTestResponses.push(args.request.path.split('/')[4]);
      if (!result.ok) throw result.error;
      return result.value;
    } };
  });
  return control;
}
