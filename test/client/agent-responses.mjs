import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

// Only the test process sees the configured credential. The isolated WebView
// gets a temporary relay key, never a copy of the user's key.
export function liveResponses() {
  const key = process.env.RIGHTDATA_TEST_AGENT_LIVE_KEY;
  const url = process.env.RIGHTDATA_TEST_AGENT_LIVE_URL;
  const token = randomUUID();
  const errors = [];
  const usage = { requests: 0, bytes: 0, reported: 0, inputTokens: 0, outputTokens: 0 };
  async function handle(req, res) {
    if (!url || !key || req.method !== 'POST' || req.url !== '/live/v1/responses'
      || req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(403).end();
      return;
    }
    try {
      const raw = Buffer.concat(await Array.fromAsync(req));
      usage.requests++;
      usage.bytes += raw.length;
      const upstream = await fetch(url.replace(/\/$/, '') + '/responses', {
        method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: raw, redirect: 'error',
      });
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
      if (!upstream.ok || !upstream.body) {
        const error = (await upstream.text()).replaceAll(key, '[redacted]');
        errors.push('HTTP ' + upstream.status + ' ' + error.slice(0, 500));
        res.end(error);
        return;
      }
      if (process.env.RIGHTDATA_TEST_AGENT_TRACE) summarizeTools(JSON.parse(raw).input);
      const stream = Readable.fromWeb(upstream.body);
      let partial = '';
      const trace = Boolean(process.env.RIGHTDATA_TEST_AGENT_TRACE);
      let lastEvent, received = 0;
      stream.on('data', chunk => {
        received += chunk.length;
        const lines = (partial + chunk.toString()).split('\n');
        partial = lines.pop();
        for (const line of lines) {
          if (trace && line.startsWith('data:') && line.includes('"type"')) {
            try {
              const event = JSON.parse(line.slice(5));
              lastEvent = event.type;
              if (event.type === 'response.output_item.done') console.log('模型输出', event.item.name || event.item.type);
            } catch { /* Partial upstream event. */ }
          }
          if (!line.startsWith('data:') || !line.includes('response.completed')) continue;
          try {
            const data = JSON.parse(line.slice(5)).response?.usage;
            if (data) {
              usage.reported++;
              usage.inputTokens += data.input_tokens ?? 0;
              usage.outputTokens += data.output_tokens ?? 0;
            }
          } catch { /* Some compatible endpoints omit usage. */ }
        }
      });
      if (trace) stream.on('close', () => console.log('模型流结束', lastEvent, received));
      res.on('close', () => stream.destroy());
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch (error) {
      errors.push(String(error).replaceAll(key, '[redacted]').slice(0, 500));
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  }
  return { handle, token, usage, errors };
}

function summarizeTools(items) {
  if (!Array.isArray(items)) return;
  const parse = text => {
    try { return typeof text === 'string' ? JSON.parse(text) : text; }
    catch { return null; }
  };
  const call = items.findLast(item => item.type === 'function_call');
  const output = items.findLast(item => item.type === 'function_call_output');
  if (!call && !output) return;
  const args = parse(call?.arguments);
  const result = parse(output?.output);
  // Keep fixtures, SQL, tokens, path names and row samples out of the log.
  console.log('工具', JSON.stringify({
    name: call?.name, args: typeof args === 'object' ? Object.keys(args ?? {}) : typeof args,
    nodes: Array.isArray(args?.nodes) ? args.nodes.map(n => [n.id, n.kind, Object.keys(n.config ?? {}), n.config?.sql?.length,
      n.config?.writeConfig && Object.keys(n.config.writeConfig)]) : undefined,
    checkNode: args?.check?.nodeId, groupBy: args?.check?.groupBy, sums: args?.check?.sumFields?.length,
    ok: result?.ok, message: result?.message?.slice(0, 180),
    steps: Array.isArray(result?.steps) ? result.steps.map(s => [s.nodeId, s.state, s.reason?.slice(0, 150), s.check?.passed]) : undefined,
  }));
}
