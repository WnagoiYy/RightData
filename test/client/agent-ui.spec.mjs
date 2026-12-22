import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function setup(page, route) {
  const controls = await installNativeMock(page);
  controls.systemItems = [
    { id: 'page:overview', page: 'overview', name: '系统概览' },
    { id: 'page:collector', page: 'collector', name: '流程开发' },
    { id: 'page:users', page: 'users', name: '用户管理' },
    { id: 'page:agent', page: 'agent', name: 'AI 助手', hidden: true },
  ];
  if (route === 'resource:daily-menu') {
    const report = controls.configs.get('daily-report');
    report.body = { source: { datasetId: 'rights-db', table: '权益明细' }, canSearch: true, fields: [
      { fieldName: '地市', labelName: '地市', isShow: true, searchType: '文本精确匹配' },
      { fieldName: '金额', labelName: '金额', isShow: true, searchType: '数字范围' },
    ] };
  }
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.__copiedAgentMessage = value; } } });
    const log = JSON.parse(sessionStorage.getItem('agent-test-log') || '{}');
    window.__agentCalls = [];
    let resolveTool;
    window.__rightdataTestAgent = async (command, args, callbacks) => {
      window.__agentCalls.push({ command, args });
      if (command === 'agent_threads') return Object.entries(log).map(([id, chat]) => ({ id, title: chat[0].text }));
      if (command === 'agent_messages') return log[args.threadId] || [];
      if (command === 'agent_tool_result') { resolveTool(args.result); return; }
      if (command !== 'agent_send') return;
      const { text, page, threadId } = args.request;
      const send = callbacks.get(args.progress.id);
      const chat = log[threadId] ??= [];
      chat.push({ role: 'user', text });
      if (text.startsWith('增量回复')) {
        const userId = chat.length;
        chat[userId - 1].id = userId;
        const reply = { id: userId + 1, role: 'assistant', text: '回复第' + (userId + 1) / 2 + '轮' };
        chat.push(reply);
        const stale = text.endsWith('不同步');
        if (stale) chat.splice(-2, 0, { id: 99, role: 'assistant', text: '其他窗口留下的记录' });
        return { thread: { id: threadId, title: chat[0].text }, previousId: stale ? 99 : userId - 1 || null, userId, reply };
      }
      if (['测试三条 SQL', '2026-12-08', '保存验证流程', '前一天测试渠道日报', '按顺序连接本机查询'].includes(text)) {
        const finish = reply => { chat.push({ role: 'assistant', text: reply }); sessionStorage.setItem('agent-test-log', JSON.stringify(log)); };
        if (text === '测试三条 SQL') { finish('请确认有数据的测试账期。'); return; }
        let index = 0;
        const call = (name, args, approve = false) => new Promise(resolve => {
          resolveTool = resolve;
          send({ index, message: { type: 'tool', id: `tool-${index}`, approve, name, args } });
          index++;
        });
        if (text === '保存验证流程') {
          const saved = await call('save_workflow', {}, true);
          finish(saved.message);
          return;
        }
        if (text === '按顺序连接本机查询') {
          const config = { path: 'fixture.sqlite', databaseType: 'sqlite', sql: 'SELECT 1' };
          const wrong = await call('draft_workflow', { nodes: [{ id: 'read', kind: 'source', config }] });
          if (wrong.ok || wrong.retryable !== false || !wrong.message.includes('databasePath')) { finish('来源校验失败'); return; }
          const writeConfig = { datasetId: 'rights-db', table: '权益明细', mode: 'period-replace', periodField: '账期' };
          const conflict = await call('draft_workflow', { nodes: [{ id: 'out', kind: 'write', config: { writeConfig, mode: 'replace' } }] });
          if (conflict.ok || !conflict.message.includes('冲突')) { finish('冲突的写入方式未被拦截'); return; }
          const missingMode = await call('draft_workflow', { nodes: [{ id: 'out', kind: 'write', config: { periodField: '账期' } }] });
          if (missingMode.ok || !missingMode.message.includes('period-replace')) { finish('写入方式缺失'); return; }
          const draft = await call('draft_workflow', { nodes: [
            { id: 'read', kind: 'sql', config }, { id: 'out', kind: 'write', label: '保留目标', config: { writeConfig } },
          ] });
          if (!draft.ok || draft.edges !== 3) { finish(draft.message); return; }
          const patch = await call('draft_workflow', { nodes: [{ id: 'read', kind: 'sql', config: { sql: 'SELECT 2' } }] });
          if (!patch.ok || patch.edges !== 3) { finish(patch.message); return; }
          const unknown = await call('draft_workflow', { nodes: [{ id: 'extra', kind: 'sql', config }] });
          if (unknown.ok) { finish('遗漏连线'); return; }
          const tested = await call('test_workflow', { datePreset: 'yesterday', nodeIds: ['read'] });
          finish(tested.ok ? '已修正本机查询。' : tested.message);
          return;
        }
        if (text === '前一天测试渠道日报') {
          const legacy = await call('inspect_workflow', { table: '权益明细' });
          const target = await call('find_workflow_target', { table: '权益明细', connection: '权益业务库' });
          if (!legacy.ok || !legacy.matches.some(match => match.name === '权益业务库') ||
            !target.ok || !target.complete || target.matches.length !== 1 || target.matches[0].writeConfig.table !== '权益明细') {
            finish('目标核对失败'); return;
          }
          const draft = await call('draft_workflow', { name: '渠道日报', dacp: { dsName: 'DACP_TEST', dsSchema: 'test' },
            nodes: [{ id: 'start', kind: 'start' }, { id: 'source', kind: 'source', config: { sql: 'SELECT 999 AS city_id' } }, { id: 'write', kind: 'write' }, { id: 'end', kind: 'end' }],
            edges: [{ source: 'start', target: 'source' }, { source: 'source', target: 'write' }, { source: 'write', target: 'end' }] });
          const tested = draft.ok && await call('test_workflow', { datePreset: 'yesterday', nodeIds: ['source'] });
          finish(tested?.ok ? '已完成前一天的取数测试。' : '没有完成取数测试');
          return;
        }
        const ids = ['sql-all', 'sql-cities', 'sql-staff'];
        const nodes = [{ id: 'start', kind: 'start' }, ...ids.map(id => ({ id, kind: 'sql', label: id, config: { sql: 'SELECT 999 AS city_id' } })), { id: 'end', kind: 'end' }];
        const edges = ids.flatMap(id => [{ source: 'start', target: id, sourceHandle: 'out', targetHandle: 'in' }, { source: id, target: 'end', sourceHandle: 'out', targetHandle: 'in' }]);
        const rejected = await call('draft_workflow', { name: '三条 SQL 核对', nodes, edges: edges.slice(0, 2) });
        if (rejected.ok || !rejected.message.includes('sql-cities')) { finish('漏线校验失败'); return; }
        const draft = await call('draft_workflow', { name: '三条 SQL 核对', nodes, edges });
        if (!draft.ok || draft.edges !== 6) { finish(draft.message); return; }
        const patch = await call('draft_workflow', { nodes: [{ id: ids[1], kind: 'sql', label: '修订节点' }] });
        if (!patch.ok || patch.edges !== 6 || patch.nodes.length !== 5) { finish('修改节点损坏分支'); return; }
        const limited = await call('test_workflow', { date: text, nodeIds: ids, check: { nodeId: ids[0], field: 'city_id', value: 999 } });
        if (!limited.ok || !limited.message.includes('仅核对了 sql-all')) { finish('核对范围不明确'); return; }
        const tested = await call('test_workflow', { date: text, datePreset: '', nodeIds: ids,
          check: { field: 'city_id', value: 999, groupBy: ' ', nodeId: '', expectedGroups: null, sumFields: null } });
        finish(tested.ok && tested.steps.length === 3 && tested.steps.every(step => step.check.matchedRows === 1) ? '三个 SQL 节点均有 999 合计行。' : tested.message);
        return;
      }
      if (page.route === 'resource:daily-menu') {
        const reading = { id: 'read', label: '读取当前报表', status: 'running' };
        send({ index: 0, message: { type: 'activity', activity: reading } });
        await new Promise(resolve => { window.__completeAgentReport = resolve; });
        const activities = [{ ...reading, status: 'succeeded', detail: '权益日常明细 · 匹配 4 条' }, {
          id: 'group', label: '统计报表数据', status: 'succeeded', detail: '已统计 4 条', report: {
            route: page.route, applied: page.details.report.applied, result: {
              report: '权益日常明细', totalRows: 4, analyzedRows: 4, complete: true,
              fields: [{ name: '地市', label: '地市', canFilter: true }], groupBy: '地市',
              groups: [{ group: '贵阳', rowCount: 1, filterValue: '贵阳' }],
            },
          },
        }];
        activities.forEach((activity, index) => send({ index: index + 1, message: { type: 'activity', activity } }));
        chat.push({ role: 'assistant', text: '分组统计完成。', activities });
        sessionStorage.setItem('agent-test-log', JSON.stringify(log));
        return;
      }
      const tools = {
        collector: { name: 'draft_workflow', args: {
          name: '每日入库草稿',
          nodes: [{ id: 'start', kind: 'start' }, { id: 'read', kind: 'source', label: '读取账期数据' }, { id: 'end', kind: 'end' }],
          edges: [{ source: 'start', target: 'read' }, { source: 'read', target: 'end' }],
        } },
        users: { name: 'prefill_user', args: { username: 'test-analyst', displayName: '测试分析员', password: 'discard-this-value' } },
      };
      const response = new Promise(resolve => { resolveTool = resolve; });
      if (text === '等待页面切换') await new Promise(resolve => { window.__sendDelayedAgentTool = resolve; });
      send({ index: 0, message: { type: 'tool', id: 'tool-1', approve: false, ...tools[page.route] } });
      const result = await response;
      const reply = result.ok ? '已准备好草稿。' : result.message;
      send({ index: 1, message: { type: 'delta', text: reply } });
      chat.push({ role: 'assistant', text: reply });
      sessionStorage.setItem('agent-test-log', JSON.stringify(log));
    };
  });
  await page.goto('/#' + route);
  await expect(page.getByRole('button', { name: '打开 AI 助手' })).toBeVisible();
  if (route === 'collector') await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible();
  await expect(page.locator('.app-header').getByRole('button', { name: '打开 AI 助手' })).toBeInViewport();
  const width = await page.locator('main.app-content').evaluate(element => element.getBoundingClientRect().width);
  await page.getByRole('button', { name: '打开 AI 助手' }).click();
  await expect(page.getByRole('menuitem', { name: 'AI 助手' })).toHaveCount(0);
  return { controls, width, panel: page.getByRole('complementary', { name: 'AI 助手' }) };
}

async function message(panel, text) {
  const input = panel.getByPlaceholder('给 AI 助手发消息');
  await input.fill(text);
  await input.press('Enter');
}

test('用已提交的增量更新对话，历史不一致时重新加载', async ({ page }) => {
  const { panel } = await setup(page, 'collector');
  await message(panel, '增量回复一');
  await expect(panel.getByText('回复第1轮')).toBeVisible();
  await message(panel, '增量回复二');
  await expect(panel.getByText('回复第2轮')).toBeVisible();
  const reads = () => page.evaluate(() => window.__agentCalls.filter(call => call.command === 'agent_messages').length);
  expect(await reads()).toBe(0);
  await message(panel, '增量回复不同步');
  await expect(panel.getByText('其他窗口留下的记录')).toBeVisible();
  await expect(panel.getByText('回复第3轮')).toBeVisible();
  expect(await reads()).toBe(1);
});

test('等用户补账期后修复漏线并测试三个 SQL，保存需要确认，聊天可复制', async ({ page }) => {
  const { controls, panel } = await setup(page, 'collector');
  await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible();
  await message(panel, '测试三条 SQL');
  await expect(panel.getByText('请确认有数据的测试账期。')).toBeVisible();
  await panel.getByRole('button', { name: '复制消息' }).last().click();
  expect(await page.evaluate(() => window.__copiedAgentMessage)).toBe('请确认有数据的测试账期。');
  await expect(panel.getByRole('button', { name: '新建聊天' })).toBeEnabled();
  await message(panel, '2026-12-08');
  await expect(panel.getByText('三个 SQL 节点均有 999 合计行。')).toBeVisible();
  const request = await page.evaluate(() => window.__lastAgentPreview);
  expect(request.agent.check).toEqual({ field: 'city_id', value: 999 });
  expect(request.agent.datePreset).toBeUndefined();
  await expect(page.locator('.react-flow__edge')).toHaveCount(6);
  await expect(panel.getByRole('button', { name: '新建聊天' })).toBeEnabled();
  await message(panel, '保存验证流程');
  await expect(panel.getByText('保存当前流程？')).toBeVisible();
  expect(controls.collectorJobs.size).toBe(0);
  await panel.getByRole('button', { name: '确认保存', exact: true }).click();
  await expect.poll(() => controls.collectorJobs.size).toBe(1);
});

test('拦截本机和集市混用，单链自动连线，局部修改保留上下游配置', async ({ page }) => {
  const { panel } = await setup(page, 'collector');
  await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible();
  await message(panel, '按顺序连接本机查询');
  await expect(panel.getByText('已修正本机查询。')).toBeVisible();
  const { flow } = await page.evaluate(() => window.__lastAgentPreview);
  expect(flow.nodes.map(node => node.id)).toEqual(['start', 'read', 'out', 'end']);
  expect(flow.nodes[1].data.config).toEqual({ databasePath: 'fixture.sqlite', databaseType: 'sqlite', sql: 'SELECT 2' });
  expect(flow.nodes[2].data.label).toBe('保留目标');
  expect(flow.nodes[2].data.config).toEqual({ datasetId: 'rights-db', table: '权益明细', mode: 'period-replace', periodField: '账期' });
  expect(flow.edges.map(edge => [edge.source, edge.target])).toEqual([['start','read'],['read','out'],['out','end']]);
  await expect(page.locator('.react-flow__edge')).toHaveCount(3);
});

test('先查现有表，目标尚未绑定时也按昨天做只读取数测试', async ({ page }) => {
  const { controls, panel } = await setup(page, 'collector');
  await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible();
  await message(panel, '前一天测试渠道日报');
  await expect(panel.getByText('已完成前一天的取数测试。')).toBeVisible();
  const request = await page.evaluate(() => window.__lastAgentPreview);
  expect(request.agent.datePreset).toBe('yesterday');
  expect(request.date).toBeUndefined();
  expect(request.flow.dacp).toMatchObject({ dsName: 'DACP_TEST', dsSchema: 'test' });
  expect(controls.collectorJobs.size).toBe(0);
});

test('记录报表分析过程并从历史结果把分组条件带回报表', async ({ page }) => {
  const { controls, panel } = await setup(page, 'resource:daily-menu');
  await expect(page.locator('main').getByText('贵阳', { exact: true })).toBeVisible();
  await message(panel, '按地市统计权益数据');
  await expect(panel.getByText('读取当前报表', { exact: true })).toBeVisible();
  await page.waitForFunction(() => typeof window.__completeAgentReport === 'function');
  await page.evaluate(() => window.__completeAgentReport());
  await expect(panel.getByText('分组统计完成。')).toBeVisible();
  await page.reload();
  await expect(page.locator('main').getByText('贵阳', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '打开 AI 助手' }).click();
  await panel.getByRole('button', { name: '新聊天' }).click();
  await page.getByText('按地市统计权益数据', { exact: true }).click();
  await panel.getByRole('button', { name: '筛选地市：贵阳' }).click();
  await expect(page.locator('main').getByText('地市 · 贵阳', { exact: true })).toBeVisible();
  await expect.poll(() => controls.requests.filter(item => item.path === '/api/v1/resources/daily-report/execute').at(-1)?.body.filters)
    .toEqual([{ field: '地市', op: 'eq', value: '贵阳' }]);
});

test('在流程开发画布生成草稿并从会话列表恢复聊天', async ({ page }) => {
  const { controls, panel, width } = await setup(page, 'collector');
  await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible();
  await message(panel, '生成流程草稿');
  await expect(page.getByLabel('流程名称')).toHaveValue('每日入库草稿');
  await expect(page.getByTestId('rf__node-read').getByText('读取账期数据', { exact: true })).toBeVisible();
  await expect(panel.getByText('已准备好草稿。')).toBeVisible();
  await expect.poll(() => page.locator('main.app-content').evaluate(element => element.getBoundingClientRect().width)).toBe(width);
  await panel.getByRole('button', { name: '收起 AI 助手' }).click();
  await expect(panel).toHaveCount(0);
  await page.getByRole('button', { name: '打开 AI 助手' }).click();
  await expect(panel.getByText('已准备好草稿。')).toBeVisible();
  expect(controls.requests.some(call => call.command === 'collector_job_save')).toBe(false);
  await page.reload();
  await page.getByRole('button', { name: '打开 AI 助手' }).click();
  await panel.getByRole('button', { name: '新聊天' }).click();
  await page.getByText('生成流程草稿', { exact: true }).click();
  await expect(panel.getByText('已准备好草稿。')).toBeVisible();
});

test('预填用户资料，密码保持为空，提交前不会创建用户', async ({ page }) => {
  const { controls, panel } = await setup(page, 'users');
  await expect(page.getByRole('button', { name: /新建用户/ })).toBeVisible();
  await message(panel, '添加测试分析员');
  const form = page.getByRole('dialog', { name: '新建用户' });
  await expect(form.getByLabel('账号', { exact: true })).toHaveValue('test-analyst');
  await expect(form.getByLabel('初始密码')).toHaveValue('');
  expect(controls.requests.some(call => call.path === '/api/v1/users' && call.method === 'POST')).toBe(false);
  await form.getByLabel('初始密码').fill('only-test-1234');
  await form.getByRole('button', { name: '保存' }).click();
  await expect(page.getByText('test-analyst', { exact: true })).toBeVisible();
});

test('切换到其他页面后拒绝过期画布操作', async ({ page }) => {
  const { panel } = await setup(page, 'collector');
  await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible();
  await message(panel, '等待页面切换');
  await page.waitForFunction(() => typeof window.__sendDelayedAgentTool === 'function');
  await page.evaluate(() => { window.location.hash = '#overview'; });
  await expect(panel.getByText('系统概览', { exact: true })).toBeVisible();
  await page.evaluate(() => window.__sendDelayedAgentTool());
  await expect(panel.getByText('页面或草稿已变更，请在当前页面重新发送请求')).toBeVisible();
});

test('只有授权角色能打开助手，重新登录后按最新授权展示', async ({ page }) => {
  const control = await installNativeMock(page, { menuIds: ['page:overview','page:data'], permissions: ['data.read'] });
  control.systemItems = [{ id: 'page:overview', page: 'overview', name: '系统概览' }];
  await page.goto('/#overview');
  const refresh = page.getByRole('button', { name: '刷新权限和菜单' });
  await expect(refresh).toHaveCount(0);
  await expect(page.getByRole('button', { name: '打开 AI 助手' })).toHaveCount(0);
  control.systemItems.push({ id: 'page:agent', page: 'agent', name: 'AI 助手', hidden: true });
  await page.reload();
  await page.getByRole('button', { name: '打开 AI 助手' }).click();
  const panel = page.getByRole('complementary', { name: 'AI 助手' });
  await expect(panel).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'AI 助手' })).toHaveCount(0);
  control.systemItems.pop();
  await page.reload();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('button', { name: '打开 AI 助手' })).toHaveCount(0);
});
