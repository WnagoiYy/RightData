import { Channel } from '@tauri-apps/api/core';
import { ImportWorkspace, type ImportedTarget } from './ImportWorkspace';
import type { SheetPreview } from './import-runtime';
import { dateCell, inferColumnType, inferImportTypes, hasPermission } from './data-utils';
import type { DataField } from './types';
import { TaskLocation } from './TaskLocation';
import { StringPicker } from '../../components/StringPicker';
import { useRef, useState, useCallback, useEffect } from 'react';
import {
  App,
  Button,
  DatePicker,
  Dropdown,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  AutoComplete,
} from 'antd';
import {
  EllipsisOutlined,
  CloudDownloadOutlined,
  DownloadOutlined,
  PlusOutlined,
  ReloadOutlined,
  FolderOpenOutlined,
  ArrowLeftOutlined,
  PlayCircleOutlined,
  CheckCircleOutlined,
  GroupOutlined,
  CloseOutlined,
  FileSearchOutlined,
  EyeOutlined,
  InfoCircleOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { saveLocalFile, native, errorMessage, type Api } from '../../lib/api';
import { WorkspaceTable } from '../../components/WorkspaceTable';
import ScriptSource, { defaultScript, type ScriptConfig } from './ScriptSource';
import SqlEditor from './SqlEditor';
import './development.css';

type Source = ScriptConfig & {
  type: 'file' | 'dacp' | 'sql' | 'script';
  alias: string;
  path: string;
  sheet: string;
  headerRow: number;
  encoding: string;
  delimiter: string;
  sql: string;
  checkSql?: string;
  dsName: string;
  dsSchema: string;
  env: string;
  runEnv: string;
  teamName: string;
  queueName: string;
  limit: number;
  latest?: boolean;
};
type Schedule = {
  enabled: boolean;
  mode: string;
  startAt: string;
  endAt: string;
  intervalMinutes: number;
  expression?: string;
  dateOffsetDays: number;
};
type Job = {
  id: string;
  name: string;
  sources: Source[];
  importMapping?: { source: string; target: string }[];
  sql: string;
  datasetId: string;
  table: string;
  mode: string;
  periodField: string;
  periodFormat: string;
  days: number;
  refreshDays: number;
  addPeriod: boolean;
  schedule: Schedule;
};
type Log = {
  emptyResult?: boolean;
  id: string;
  task: string;
  name: string;
  table: string;
  at: number;
  state: string;
  rows: number;
  error: string;
  day: string;
  ms: number;
};
type RunEvent = { day: string; stage: string } | Pick<Log, 'day' | 'state' | 'rows' | 'error' | 'ms'>;
type RunRecord = Extract<RunEvent, { state: string }>;

function StageElapsed() {
  const [start] = useState(Date.now);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [start]);
  return seconds > 0 ? <span> · {seconds} 秒</span> : null;
}

function RunLog({ stage, entries, inline }: { stage?: string; entries: RunRecord[]; inline?: boolean }) {
  return <div role="log" aria-label="采集日志" style={{ maxHeight: inline ? undefined : '30vh', overflowY: inline ? undefined : 'auto', overflowWrap: 'anywhere' }}>
    {stage && <div>{stage}<StageElapsed key={stage} /></div>}
    {entries.map(entry => <div key={entry.day}>
      {entry.day} · {entry.state === 'succeeded' ? `成功 ${entry.rows} 行` : entry.state === 'waiting' ? '待就绪' : '失败'} · {(entry.ms / 1000).toFixed(1)} 秒
      {entry.error && <div>{entry.error}</div>}
    </div>)}
  </div>;
}

type PeriodRange = [dayjs.Dayjs, dayjs.Dayjs];
type BatchResult = { job: Job; entries: RunRecord[]; message: string };

function BackfillDialog({ tasks, day, close, refresh }: {
  tasks: Job[]; day?: dayjs.Dayjs; close: () => void; refresh: () => Promise<void>;
}) {
  const daily = tasks.find(j => !isMonthly(j) && j.mode !== 'replace');
  const monthly = tasks.some(isMonthly);
  const replace = tasks.filter(j => j.mode === 'replace');
  const endDate = (job?: Job) => day ?? today().add(job?.schedule.dateOffsetDays ?? -1, 'day');
  const [dates, setDates] = useState<PeriodRange>(() => {
    const end = endDate(daily);
    return [day ?? end.subtract((daily?.days || 1) - 1, 'day'), end];
  });
  const [months, setMonths] = useState<PeriodRange>(() => {
    const last = (day ?? today().subtract(1, 'month')).endOf('month');
    return [last, last];
  });
  const [single, setSingle] = useState(() => endDate(replace[0]));
  const [force, setForce] = useState(!!day);
  const [status, setStatus] = useState<'ready' | 'running' | 'stopping' | 'done' | 'stopped'>('ready');
  const [results, setResults] = useState<BatchResult[]>([]);
  const [live, setLive] = useState<{ stage: string; entries: RunRecord[] }>({ stage: '', entries: [] });
  const stopped = useRef(false);
  const started = useRef(false);
  const runId = useRef('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const running = status === 'running' || status === 'stopping';
  const current = tasks[results.length];
  const stop = async () => {
    stopped.current = true;
    setStatus('stopping');
    try {
      await call('cancel', { runId: runId.current });
    } catch (e) {
      setLive(prev => ({ ...prev, stage: errorMessage(e) }));
      setStatus(prev => prev === 'stopping' ? 'running' : prev);
    }
  };
  const start = async () => {
    if (started.current) return;
    started.current = true;
    setStatus('running');
    for (const job of tasks) {
      if (stopped.current || !mounted.current) break;
      const [from, to] = isMonthly(job) ? months : job.mode === 'replace' ? [single, single] : dates;
      const progress = new Channel<RunEvent>();
      let entries: RunRecord[] = [];
      let message = '';
      let finished = false;
      setLive({ stage: '准备采集', entries: [] });
      progress.onmessage = event => {
        if (finished) return;
        if ('stage' in event) setLive({ stage: [event.day, event.stage].filter(Boolean).join(' · '), entries });
        else {
          entries = [event, ...entries];
          setLive({ stage: '', entries });
        }
      };
      try {
        runId.current = crypto.randomUUID();
        const rows = await native<Log[]>('development_command', { progress, request: {
          action: 'run', id: job.id, runId: runId.current, manual: true, force: force && (job.mode === 'partition' || !!day),
          start: from.format('YYYYMMDD'), end: to.format('YYYYMMDD'),
        } });
        entries = rows;
        const count = (state: string) => rows.filter(row => row.state === state).length;
        message = rows.length
          ? `完成 ${count('succeeded')} 个账期，待就绪 ${count('waiting')} 个，失败 ${count('failed')} 个`
          : stopped.current ? '已停止' : '没有需要补齐的账期';
      } catch (e) {
        message = errorMessage(e);
        if (message.includes('已停止采集') || (e as { code?: string })?.code === 'canceled') stopped.current = true;
      } finally {
        finished = true;
      }
      const result = { job, entries, message };
      setResults(previous => [...previous, result]);
    }
    setStatus(stopped.current ? 'stopped' : 'done');
    if (mounted.current) void refresh();
  };
  const title = tasks.length > 1 ? '批量补数 · ' + tasks.length + ' 个任务' : '手动补数 · ' + tasks[0].name;
  const partition = tasks.some(j => j.mode === 'partition');
  return <Modal centered open title={title} onCancel={close} closable={!running} keyboard={!running}
    maskClosable={false} styles={{ body: { maxHeight: '60vh', overflowY: 'auto' } }}
    onOk={start} okText="开始补数"
    footer={status === 'ready' ? undefined : running
      ? <Button danger disabled={status === 'stopping'} onClick={stop}>{status === 'stopping' ? '正在停止' : '停止'}</Button>
      : <Button type="primary" onClick={close}>关闭</Button>}>
    <Space orientation="vertical" style={{ width: '100%' }}>
      {status === 'ready' ? <>
        {tasks.length > 1 && <div style={{ overflowWrap: 'anywhere' }}>{tasks.map(j => j.name).join('、')}</div>}
        {daily && <Space>日期<DatePicker.RangePicker allowClear={false} separator="-" value={dates}
          onChange={v => { if (v?.[0] && v[1]) setDates([v[0], v[1]]); }} /></Space>}
        {monthly && <Space>月份<DatePicker.RangePicker picker="month" format="YYYY-MM" allowClear={false}
          separator="-" value={months} onChange={v => {
            if (v?.[0] && v[1]) setMonths([v[0].endOf('month'), v[1].endOf('month')]);
          }} /></Space>}
        {!!replace.length && <Space>整表覆盖日期<DatePicker allowClear={false} value={single} onChange={value => { if (value) setSingle(value); }} /></Space>}
        {partition && <Space>强制重刷已有账期<Switch aria-label="强制重刷已有账期" checked={force} onChange={setForce} /></Space>}
        {!!replace.length && <div style={{ color: 'var(--ant-color-error, #cf1322)' }}>写入成功后将整表覆盖 {replace.map(j => j.table).join('、')}。</div>}
        {partition && force && <div>写入成功后将替换所选账期的原有数据。</div>}
      </> : <>
        {running && current ? <>
          <strong>{results.length + 1}/{tasks.length} · {current.name}</strong>
          <RunLog inline key={current.id} {...live} />
        </> : <strong>{status === 'stopped' ? `已停止补数，剩余 ${tasks.length - results.length} 个任务未执行` : '补数结束'}</strong>}
        {results.map(({ job, message, entries }) => <div key={job.id}>
          <strong>{job.name}</strong> · {message}
          {!!entries.length && <RunLog inline entries={entries} />}
        </div>)}
      </>}
    </Space>
  </Modal>;
}

type Preview = { cacheKey?: string; rows: Record<string, unknown>[]; columns: string[]; types?: string[] };
type Option = { name: string; datasetId: string };
const call = <T,>(action: string, options: object = {}) =>
  native<T>('development_command', { request: { action, ...options } });
const options = (names: string[]) => names.map((value) => ({ value, label: value }));
const sourceLabels = { dacp: 'DACP', file: '文件直传', sql: '本地 SQL', script: '脚本' };
const checkExamples = {
  dacp: [
    '-- 取消注释后逐条检查，全部大于 0 或为 TRUE 才采集',
    "-- SELECT EXISTS (SELECT 1 FROM gz999.brk_d_psn_base_d WHERE op_time = '${taskid}' LIMIT 1) AS psn_ready;",
    "-- SELECT EXISTS (SELECT 1 FROM gz999.int_10059_d WHERE op_time = '${taskid}' LIMIT 1) AS order_ready;",
    "-- SELECT EXISTS (SELECT 1 FROM gz999.TEMP_HJ_FUNUO_QUANYI_LINGQU_LIST WHERE 创建时间 >= DATE '${taskdate}' AND 创建时间 < DATE '${taskdate}' + 1 LIMIT 1) AS funuo_ready;",
  ].join('\n'),
  sql: [
    '-- 取消注释后检查文件是否到齐',
    "-- SELECT COUNT(*) > 0 FROM glob('D:/data/${taskid}.csv');",
    "-- SELECT COUNT(*) > 0 FROM glob('D:/data/${taskid}.xlsx');",
    "-- SELECT COUNT(*) >= 3 FROM glob('D:/data/${taskid}/*.csv');",
  ].join('\n'),
};
const localExamples = [
  '-- CSV 示例',
  "-- SELECT * FROM read_csv('D:/data/${taskid}.csv', all_varchar=true)",
  '',
  '-- Excel 示例',
  "-- SELECT * FROM read_xlsx('D:/data/${taskid}.xlsx', header=true)",
].join('\n');
const source = (type: Source['type'], alias = 'DACP'): Source => ({
  type,
  alias,
  path: '',
  sheet: '',
  headerRow: 1,
  encoding: 'UTF-8',
  delimiter: '',
  sql:
    type === 'sql'
      ? localExamples
      : type === 'dacp'
        ? "-- SELECT * FROM orders WHERE stat_date = '${taskid}' AND airline = '东方航空';"
        : '',
  ...(type === 'script' ? defaultScript : {}),
  checkSql: type === 'file' || type === 'script' ? undefined : checkExamples[type],
  dsName: 'VERTICA_MKT_9Z999_1',
  dsSchema: 'gz999',
  env: 'prod',
  runEnv: 'METADBS',
  teamName: 'GROUP_MKT_999',
  queueName: '',
  limit: 100000,
});
const fresh = (): Job => ({
  id: '',
  name: '',
  sql: '',
  sources: [],
  datasetId: '',
  table: '',
  mode: 'partition',
  periodField: 'stat_date',
  periodFormat: 'compact',
  days: 10,
  refreshDays: 0,
  addPeriod: false,
  schedule: {
    enabled: true,
    mode: 'daily-until-success',
    startAt: '08:00',
    endAt: '18:00',
    intervalMinutes: 30,
    dateOffsetDays: -1,
  },
});
const jobFields = new Set([...Object.keys(fresh()), 'importMapping']);
function jobDefinition(job: Job): Job {
  return Object.fromEntries(Object.entries(job).filter(([key]) => jobFields.has(key))) as Job;
}
const periodFormats = [
  { value: 'compact', label: 'YYYYMMDD', variable: '${taskid}' },
  { value: 'iso', label: 'YYYY-MM-DD', variable: '${taskdate}' },
  { value: 'month', label: 'YYYYMM', variable: '${taskidyyyymm}' },
];
function formatsFor(field?: DataField) {
  const type = field?.dataType?.toUpperCase() ?? '';
  if (type === 'DATE') return periodFormats.filter((f) => f.value === 'iso');
  if (/^(U?(BIG|HUGE)?INT(EGER|32|64|128)?|DECIMAL|NUMERIC|NUMBER)\b/.test(type))
    return periodFormats.filter((f) => f.value !== 'iso');
  return periodFormats;
}
const today = () => dayjs(Date.now() + 8 * 3600000).subtract(-new Date().getTimezoneOffset(), 'minute');
const isMonthly = (job?: Job) => job?.mode === 'partition' && job.periodFormat === 'month';
const stamp = (log: Log) => new Date(log.at * 1000).toLocaleString('zh-CN', { hour12: false });
const emptyPeriod = (log?: Log) => log?.emptyResult || (log?.state === 'succeeded' && log.rows === 0);
const badge = (log?: Log) =>
  !log ? (
    <Tag>未执行</Tag>
  ) : emptyPeriod(log) ? (
    <Tooltip title={log.error}>
      <Tag color="warning">0 行</Tag>
    </Tooltip>
  ) : log.state === 'waiting' ? (
    <Tooltip title={log.error}>
      <Tag color="warning">待就绪</Tag>
    </Tooltip>
  ) : log.state === 'succeeded' ? (
    <Tag color="success">成功</Tag>
  ) : (
    <Tooltip title={log.error}>
      <Tag color="error">失败</Tag>
    </Tooltip>
  );
function History({ logs, loading }: { logs: Log[]; loading?: boolean }) {
  return (
    <WorkspaceTable<Log>
      loading={loading}
      size="small"
      rowKey="id"
      dataSource={logs}
      pagination={{ pageSize: 50 }}
      scroll={{ x: 950 }}
      columns={[
        { title: '任务名称', dataIndex: 'name', width: 180, ellipsis: true },
        { title: '目标表', dataIndex: 'table', width: 155, ellipsis: true },
        { title: '账期', dataIndex: 'day', width: 110 },
        { title: '状态', width: 84, render: (_, r) => badge(r) },
        { title: '行数', dataIndex: 'rows', width: 85 },
        { title: '耗时', width: 90, render: (_, r) => (r.ms / 1000).toFixed(2) + ' 秒' },
        { title: '执行时间', width: 170, render: (_, r) => stamp(r) },
        { title: '详情', render: (_, r) => r.error || '—' },
      ]}
    />
  );
}
type MonitorTab = 'running' | 'logs' | 'waiting';
type MonitorJob = Pick<Job, 'id' | 'name' | 'table'> & { at: number };
type ActiveJob = MonitorJob & { runId: string; origin: string; day: string; stage: string; stopping: boolean };
type WaitingJob = MonitorJob & { due: boolean };
type Snapshot = { running: ActiveJob | null; logs?: Log[]; waiting?: WaitingJob[] };
const clockTime = (at: number) => new Date(at * 1000).toLocaleTimeString('zh-CN', {
  hour12: false, timeZone: 'Asia/Shanghai',
});

function TaskMonitor({ close }: { close: () => void }) {
  const { message } = App.useApp();
  const [tab, setTab] = useState<MonitorTab>('running');
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [stopping, setStopping] = useState('');
  const refresh = () => setRevision(n => n + 1);
  useEffect(() => {
    let disposed = false;
    let timer: number;
    const update = async () => {
      try {
        const snapshot = await call<Snapshot>('monitor', { tab });
        if (disposed) return;
        setData(snapshot);
        setError('');
      } catch (e) {
        if (!disposed) setError(errorMessage(e));
      } finally {
        if (!disposed) timer = window.setTimeout(update, tab === 'running' ? 3000 : 10000);
      }
    };
    void update();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [tab, revision]);
  const stop = async (runId: string) => {
    setStopping(runId);
    try {
      await call('cancel', { runId });
    } catch (e) {
      void message.error(errorMessage(e));
      setStopping('');
    } finally {
      refresh();
    }
  };
  const active = data?.running;
  const common = [
    { title: '任务名称', dataIndex: 'name', width: 190, ellipsis: true },
    { title: '目标表', dataIndex: 'table', width: 160, ellipsis: true },
  ];
  return <Modal centered open title="任务监控" width={1080} footer={null} onCancel={close}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
      <Segmented<MonitorTab> className="task-location" aria-label="监控分类" value={tab}
        onChange={value => { setTab(value); setData(undefined); setError(''); }}
        options={[
          { value: 'running', label: '正在运行' },
          { value: 'logs', label: '今日记录' },
          { value: 'waiting', label: '等待调度' },
        ]} />
      <Button icon={<ReloadOutlined />} onClick={refresh}>刷新</Button>
    </div>
    <div style={{ display: 'flex', height: '52vh' }}>
      {error ? <div role="alert">{error}</div> : tab === 'logs' ? (
        <History logs={data?.logs ?? []} loading={!data} />
      ) : tab === 'waiting' ? (
        <WorkspaceTable<WaitingJob> key="waiting" size="small" rowKey="id" loading={!data}
          dataSource={data?.waiting ?? []} locale={{ emptyText: '今天没有待调度任务' }}
          pagination={false} scroll={{ x: 630 }} columns={[
            ...common,
            { title: '计划检查时间', render: (_, r) => clockTime(r.at) },
            { title: '状态', render: (_, r) => r.due ? <Tag color="processing">等待调用</Tag> : <Tag>未到时间</Tag> },
          ]} />
      ) : (
        <WorkspaceTable<ActiveJob> key="running" size="small" rowKey="runId" loading={!data}
          dataSource={active ? [active] : []} locale={{ emptyText: '当前没有正在运行的采集任务' }}
          pagination={false} scroll={{ x: 940 }} columns={[
            ...common,
            { title: '触发方式', dataIndex: 'origin', width: 100 },
            { title: '账期', width: 110, render: (_, r) => r.day || '—' },
            { title: '开始时间', width: 100, render: (_, r) => clockTime(r.at) },
            { title: '当前进度', render: (_, r) => r.stopping || stopping === r.runId ? '正在停止' : r.stage },
            { title: '操作', dataIndex: 'runId', width: 84, fixed: 'right', align: 'center', render: (_, r) =>
              <Button danger type="link" size="small" disabled={r.stopping || stopping === r.runId}
                onClick={() => void stop(r.runId)}>停止</Button> },
          ]} />
      )}
    </div>
  </Modal>;
}

export default function Development({ api, logsOnly, agentAllowed, permissions, taskScope }: { api: Api; logsOnly: boolean; agentAllowed?: boolean; permissions?: string[]; taskScope?: string }) {
  const { notification, modal } = App.useApp();
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [scope, setScope] = useState<'local' | 'cloud'>('local');
  const cloud = scope === 'cloud';
  const [fetching, setFetching] = useState(false);
  const generation = useRef(0);
  const [jobs, setJobs] = useState<Job[]>([]),
    [logs, setLogs] = useState<Log[]>([]),
    [draft, setDraft] = useState<Job>(),
    [rename, setRename] = useState<{ index: number; name: string }>(),
    [active, setActive] = useState(0);
  const [search, setSearch] = useState(''),
    [busy, setBusy] = useState(''),
    [preview, setPreview] = useState<Preview>(),
    [date, setDate] = useState(today().subtract(1, 'day'));
  const [history, setHistory] = useState<Job>(),
    [backfill, setBackfill] = useState<{ tasks: Job[]; day?: dayjs.Dayjs }>();
  const [selected, setSelected] = useState<string[]>([]);
  const [connections, setConnections] = useState<Option[]>([]),
    [tables, setTables] = useState<string[]>([]),
    [counts, setCounts] = useState<Record<string, Record<string, number>>>({});
  const fail = useCallback(
    (e: unknown) => notification.error({ title: errorMessage(e), placement: 'bottomRight' }),
    [notification],
  );
  const load = useCallback(async () => {
    const ticket = ++generation.current;
    setFetching(true);
    try {
      if (cloud) {
        const result = await api.request<{ items: Job[] }>('/api/v1/development/jobs');
        if (ticket === generation.current) setJobs(result.items.map(jobDefinition));
        return;
      }
      const history = await call<Log[]>('logs');
      if (ticket !== generation.current) return;
      setLogs(history);
      if (logsOnly) return;
      const items = await call<Job[]>('list');
      if (ticket !== generation.current) return;
      setJobs(items.map(jobDefinition));
      setFetching(false);
      for (const item of items.filter((j) => j.mode === 'partition')) {
        if (ticket !== generation.current) return;
        try {
          const values = await call<Record<string, number>>('counts', { id: item.id });
          setCounts((c) => ({ ...c, [item.id]: values }));
        } catch {
          setCounts((c) => ({ ...c, [item.id]: {} }));
        }
      }
    } catch (e) {
      if (ticket === generation.current) fail(e);
    } finally {
      if (ticket === generation.current) setFetching(false);
    }
  }, [api, cloud, fail, logsOnly]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!draft) return;
    void api
      .request<{ items: Option[] }>('/api/v1/data-connections')
      .then((r) => setConnections(r.items ?? []))
      .catch(fail);
  }, [api, !!draft, fail]);
  useEffect(() => {
    setTables([]);
    if (!draft?.datasetId) return;
    const controller = new AbortController();
    void api
      .request<{ tables: string[] }>(`/api/v1/datasets/${encodeURIComponent(draft.datasetId)}/tables`, {
        signal: controller.signal,
      })
      .then((r) => {
        if (!controller.signal.aborted) setTables(r.tables ?? []);
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e);
      });
    return () => controller.abort();
  }, [api, draft?.datasetId, fail]);
  const [schemaRetry, setSchemaRetry] = useState(0);
  const [schema, setSchema] = useState<{ path: string; fields: DataField[] }>();
  const schemaPath =
    draft?.datasetId && tables.includes(draft.table)
      ? `/api/v1/datasets/${encodeURIComponent(draft.datasetId)}/tables/${encodeURIComponent(draft.table)}/schema`
      : '';
  useEffect(() => {
    setSchema(undefined);
    if (!schemaPath) return;
    const controller = new AbortController();
    api
      .request<{ fields: DataField[] }>(schemaPath, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        const fields = result.fields ?? [];
        setSchema({ path: schemaPath, fields });
        setDraft((current) => {
          if (!current || current.mode !== 'partition') return current;
          const field = fields.find((f) => f.name === current.periodField);
          if (!field) return current.periodField ? { ...current, periodField: '' } : current;
          const formats = formatsFor(field);
          return formats.some((f) => f.value === current.periodFormat)
            ? current
            : { ...current, periodFormat: formats[0].value };
        });
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setSchema({ path: schemaPath, fields: [] });
          fail(error);
        }
      });
    return () => controller.abort();
  }, [api, schemaPath, fail, schemaRetry, draft?.mode]);
  const targetFields = schema?.path === schemaPath ? schema.fields : [];
  const initial = useRef('');
  const upload = useRef<HTMLInputElement>(null);
  const [importData, setImportData] = useState<SheetPreview>();
  const [importBusy, setImportBusy] = useState(false);
  const initialImport = useRef<{date:string; datasetId:string; table:string; rows:number; jobId:string} | undefined>(undefined);
  const previewTicket = useRef(0);
  useEffect(() => {
    const cacheKey = preview?.cacheKey;
    return () => { if (cacheKey) void call('discard_preview', {cacheKey}).catch(() => {}); };
  }, [preview?.cacheKey]);
  useEffect(() => () => { previewTicket.current++; }, []);
  const resetPreview = () => {
    previewTicket.current++;
    setPreview(undefined);
  };
  const edit = (job: Job) => {
    if (
      job.sql.trim() &&
      (!job.sources.length ||
        (job.sources.length === 1 && job.sources[0].type === 'dacp' && !job.sources[0].sql.trim()))
    ) {
      job = { ...job, sources: [{ ...source('sql'), sql: job.sql }], sql: '' };
    }
    initialImport.current = undefined;
    initial.current = JSON.stringify(job);
    setDraft(job);
    setActive(0);
    resetPreview();
    setRename(undefined);
    setDate(today().add(job.schedule.dateOffsetDays, 'day'));
  };
  const perform = async (key: string, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try {
      await work();
    } catch (e) {
      if ((e as { code?: string })?.code === 'development_waiting')
        notification.info({ title: errorMessage(e), placement: 'bottomRight' });
      else if ((e as { code?: string })?.code === 'canceled' || errorMessage(e).includes('已停止采集'))
        notification.info({ title: errorMessage(e), placement: 'bottomRight' });
      else fail(e);
    } finally {
      setBusy('');
    }
  };
  const runNotice = useRef(0);
  const run = (job: Job) =>
    perform(job.id, async () => {
      if (runNotice.current) notification.destroy('development-run-' + runNotice.current);
      const runId = crypto.randomUUID();
      const key = 'development-run-' + ++runNotice.current;
      let stage = '准备采集';
      let stopping = false;
      let dismissed = false;
      let finished = false;
      const entries: RunRecord[] = [];
      const progress = new Channel<RunEvent>();
      const show = () => {
        if (dismissed || finished) return;
        notification.open({
          key, title: job.name + (stopping ? ' · 正在停止' : ' · 正在采集'),
          placement: 'bottomRight', duration: 0,
          description: <RunLog stage={stage} entries={[...entries]} />,
          onClose: () => { dismissed = true; },
          actions: <Button disabled={stopping} onClick={() => {
            stopping = true;
            show();
            void call('cancel', { runId }).catch(error => {
              stopping = false;
              stage = errorMessage(error);
              show();
            });
          }}>停止</Button>,
        });
      };
      progress.onmessage = event => {
        if (finished) return;
        if ('stage' in event) stage = [event.day, event.stage].filter(Boolean).join(' · ');
        else {
          entries.unshift(event);
          entries.length = Math.min(entries.length, 10);
          stage = '';
        }
        show();
      };
      show();
      try {
        const result = await native<Log[]>('development_command', { progress, request: {
          action: 'run', id: job.id, runId, manual: false, force: false,
        } });
        finished = true;
        const failed = result.filter((r) => r.state === 'failed');
        const waiting = result.filter((r) => r.state === 'waiting');
        notification[failed.length ? 'warning' : waiting.length ? 'info' : 'success']({
          key,
          placement: 'bottomRight',
          title: result.length
            ? `完成 ${result.length - failed.length - waiting.length} 个账期，待就绪 ${waiting.length} 个，失败 ${failed.length} 个`
            : '没有需要补齐的账期',
          description: result.length ? <RunLog entries={[...failed, ...waiting, ...result.filter(r => r.state === 'succeeded')].slice(0, 10)} /> : undefined,
          duration: 5,
        });
      } catch (e) {
        finished = true;
        const stopped = errorMessage(e).includes('已停止采集') || (e as { code?: string })?.code === 'canceled';
        notification[stopped ? 'info' : 'error']({
          key, title: errorMessage(e), placement: 'bottomRight', duration: 5,
          description: entries.length ? <RunLog entries={entries} /> : undefined,
        });
      } finally {
        await load();
      }
    });
  const launch = (job: Job) => {
    if (job.mode === 'replace') {
      modal.confirm({
        centered: true,
        title: '覆盖整张目标表？',
        content: job.table + ' 的原有数据将在写入成功后被替换。',
        onOk: () => { void run(job); },
      });
    } else void run(job);
  };
  const save = (job: Job) =>
    perform('save', async () => {
      await call('save', { job, initialImport: draft ? initialImport.current : undefined });
      setDraft(undefined);
      notification.success({ title: '任务已保存', placement: 'bottomRight' });
      await load();
    });
  const filter = (r: { name: string; table: string }) =>
    (r.name + ' ' + r.table).toLowerCase().includes(search.toLowerCase());
  const [bundle, setBundle] = useState<Job[]>([]);
  const importDefinition = async (file: File) => {
    if (file.size > 100 * 1024 * 1024) throw Error('任务文件超过 100 MB');
    const doc = JSON.parse(await file.text());
    if (
      doc?.format === 'rightdata-development-bundle-1' &&
      Array.isArray(doc.jobs) &&
      doc.jobs.length &&
      doc.jobs.every((j: Job) => typeof j?.name === 'string')
    ) {
      setBundle(doc.jobs);
      return;
    }
    if (doc?.format !== 'rightdata-development-1') throw Error('无效的数据开发任务');
    importJob(doc.job);
  };
  const importJob = (definition: Job) => {
    if (
      !Array.isArray(definition?.sources) ||
      typeof definition.name !== 'string' ||
      typeof definition.sql !== 'string' ||
      definition.sources.some(
        (x: Source) => !x || !['file', 'dacp', 'sql', 'script'].includes(x.type) || typeof x.alias !== 'string',
      )
    )
      throw Error('无效的数据开发任务');
    const defaults = fresh();
    edit({
      ...defaults,
      ...jobDefinition(definition),
      id: '',
      datasetId: '',
      schedule: { ...defaults.schedule, ...definition.schedule, enabled: false },
      sources: definition.sources.map((x: Source) => ({ ...source(x.type), ...x, ...(x.type === 'script' ? { variables: [] } : {}) })),
    });
  };
  const exportDefinition = (job: Job) =>
    perform('export', async () => {
      const payload = {
        format: 'rightdata-development-1',
        job: { ...job, id: '', schedule: { ...job.schedule, enabled: false } },
      };
      await saveLocalFile(
        job.name.replace(/[\\/:*?"<>|]/g, '_') + '.json',
        new TextEncoder().encode(JSON.stringify(payload, null, 2)),
      );
      notification.success({ title: '已导出任务', placement: 'bottomRight' });
    });
  const exportAll = () =>
    perform('exportAll', async () => {
      const payload = { format: 'rightdata-development-bundle-1', jobs };
      await saveLocalFile(
        (cloud ? '云端' : '本机') + '数据开发任务-' + dayjs().format('YYYYMMDD-HHmmss') + '.json',
        new TextEncoder().encode(JSON.stringify(payload, null, 2)),
      );
      notification.success({ title: '已导出 ' + jobs.length + ' 个任务', placement: 'bottomRight' });
    });
  const transfer = (job: Job) =>
    perform('transfer', async () => {
      const target = cloud
        ? await call<Job[]>('list')
        : (await api.request<{ items: Job[] }>('/api/v1/development/jobs')).items;
      const previous = target.find((j) => j.id === job.id);
      const copy = async () => {
        if (cloud) await call('save', { job: { ...job, schedule: { ...job.schedule, enabled: false } } });
        else
          await api.request('/api/v1/development/jobs', {
            method: 'POST',
            body: { definition: JSON.stringify(job) },
          });
        notification.success({
          title: cloud ? '已下载到本机，自动调度已关闭' : '已上传到云端',
          placement: 'bottomRight',
        });
      };
      if (!previous) return copy();
      modal.confirm({
        centered: true,
        title: '覆盖' + (cloud ? '本机' : '云端') + '任务“' + previous.name + '”？',
        content: '原任务定义将被替换。' + (cloud ? '下载后自动调度将关闭。' : ''),
        okText: '覆盖',
        onOk: () => perform('transfer', copy),
      });
    });
  const saveChecked = (job: Job) => {
    if (!job.sources.length && !job.sql.trim()) {
      notification.warning({ title: '请添加数据源', placement: 'bottomRight' });
      return;
    }
    if (
      draft &&
      job.mode === 'partition' &&
      (!job.periodField?.trim() || (schemaPath && !targetFields.some((f) => f.name === job.periodField)))
    ) {
      notification.warning({ title: '请选择目标表的账期字段', placement: 'bottomRight' });
      return;
    }
    if (job.schedule.enabled && job.mode === 'replace') {
      modal.confirm({
        centered: true,
        title: '启用整表覆盖？',
        content: '每次自动执行成功后，目标表 ' + job.table + ' 的原有数据将被替换。',
        onOk: () => save(job),
      });
    } else void save(job);
  };
  const visibleJobs = jobs.filter(filter);
  const selectedIds = new Set(selected);
  const checked = visibleJobs.filter(j => selectedIds.has(j.id));
  if (!draft)
    return (
      <div className="workspace-stack dev-workspace">
        <div className="toolbar">
          {!logsOnly && (
            <TaskLocation
              label="任务位置"
              value={scope}
              disabled={!!busy}
              onChange={(value) => {
                if (value !== scope) {
                  setSelected([]);
                  setJobs([]);
                  setSearch('');
                  setScope(value);
                }
              }}
            />
          )}
          <Input.Search
            allowClear
            placeholder="搜索任务名称或目标表"
            style={{ width: 'clamp(160px, calc(100% - 738px), 260px)' }}
            value={search}
            onChange={(e) => { setSelected([]); setSearch(e.target.value); }}
          />
          <span style={{ flex: 1 }} />
          {!logsOnly && !cloud && <Button onClick={() => setMonitorOpen(true)}>任务监控</Button>}
          {!logsOnly && !cloud && (
            <Button disabled={!checked.length || !!busy} onClick={() => setBackfill({ tasks: checked })}>
              批量补数
            </Button>
          )}
          <Button icon={<ReloadOutlined />} onClick={() => void load()}>
            刷新
          </Button>
          {!logsOnly && (
            <Button
              icon={<DownloadOutlined />}
              aria-label="导出全部任务"
              loading={busy === 'exportAll'}
              disabled={!jobs.length || fetching || !!busy}
              onClick={() => void exportAll()}
            >
              导出全部任务
            </Button>
          )}
          {!logsOnly && !cloud && (
            <>
              <input
                hidden
                type="file"
                ref={upload}
                accept=".json"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void perform('import', () => importDefinition(file));
                }}
              />
              <Button onClick={() => upload.current?.click()}>导入任务</Button>
            </>
          )}
          {!logsOnly && !cloud && (
            <Button type="primary" icon={<PlusOutlined />} onClick={() => edit(fresh())}>
              新建任务
            </Button>
          )}
        </div>
        <Modal
          centered
          title="选择导入任务"
          open={bundle.length > 0}
          onCancel={() => setBundle([])}
          footer={null}
        >
          <Space orientation="vertical">
            {bundle.map((job, index) => (
              <Button
                key={index}
                type="link"
                onClick={() =>
                  void perform('import', async () => {
                    importJob(job);
                    setBundle([]);
                  })
                }
              >
                {job.name}
              </Button>
            ))}
          </Space>
        </Modal>
        {logsOnly ? (
          <History logs={logs.filter(filter)} />
        ) : cloud ? (
          <WorkspaceTable<Job>
            size="small"
            rowKey="id"
            loading={fetching}
            dataSource={jobs.filter(filter)}
            pagination={false}
            scroll={{ x: 660 }}
            columns={[
              { title: '任务名称', dataIndex: 'name', ellipsis: true },
              {
                title: '来源',
                render: (_, j) =>
                  [...new Set(j.sources.map((s) => sourceLabels[s.type]))].join(' + ') || '本地 SQL',
              },
              { title: '目标表', dataIndex: 'table', ellipsis: true },
              {
                title: '操作',
                width: 130,
                render: (_, j) => (
                  <Space>
                    <Button
                      type="link"
                      icon={<CloudDownloadOutlined />}
                      disabled={!!busy}
                      onClick={() => void transfer(j)}
                    >
                      下载到本机
                    </Button>
                    <Button type="link" onClick={() => void exportDefinition(j)}>
                      导出任务
                    </Button>
                    <Popconfirm
                      title="删除云端任务？已下载到本机的任务将保留。"
                      onConfirm={() =>
                        perform('delete', async () => {
                          await api.request('/api/v1/development/jobs/' + encodeURIComponent(j.id), {
                            method: 'DELETE',
                          });
                          await load();
                        })
                      }
                    >
                      <Button type="link" danger>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        ) : (
          <WorkspaceTable<Job>
            size="small"
            rowKey="id"
            dataSource={visibleJobs}
            rowSelection={{
              selectedRowKeys: checked.map(j => j.id),
              onChange: keys => setSelected(keys.map(String)),
              columnWidth: 40,
              getCheckboxProps: j => ({ 'aria-label': '选择' + j.name }),
            }}
            pagination={false}
            scroll={{ x: 820 }}
            columns={[
              { title: '任务名称', dataIndex: 'name', ellipsis: true, width: 119 },
              {
                title: '来源',
                ellipsis: true,
                width: 86,
                render: (_, j) =>
                  [...new Set(j.sources.map((s) => sourceLabels[s.type]))].join(' + ') || '本地 SQL',
              },
              { title: '目标表', dataIndex: 'table', ellipsis: true, width: 92 },
              {
                title: '调度',
                ellipsis: true,
                width: 113,
                render: (_, j) =>
                  !j.schedule.enabled
                    ? '手动'
                    : j.schedule.expression || j.schedule.startAt + ' - ' + j.schedule.endAt,
              },
              {
                title: '最近账期',
                width: 163,
                render: (_, j) => (
                  <div className="dev-days">
                    {Array.from({ length: j.periodFormat === 'month' ? 1 : 10 }, (_, i) => {
                      const d = today()
                        .add(j.schedule.dateOffsetDays, 'day')
                        .subtract(j.periodFormat === 'month' ? 0 : 9 - i, 'day');
                      const key = d.format(
                        j.periodFormat === 'month'
                          ? 'YYYYMM'
                          : j.periodFormat === 'iso'
                            ? 'YYYY-MM-DD'
                            : 'YYYYMMDD',
                      );
                      const log = logs.find((l) => l.task === j.id && l.day === key),
                        n = counts[j.id]?.[key];
                      return (
                        <Tooltip
                          key={key}
                          title={
                            key +
                            ' · ' +
                            (log?.error || (emptyPeriod(log) ? '0 行' : (n ?? log?.rows ?? '—') + ' 行')) +
                            (log ? ' · ' + stamp(log) : '')
                          }
                        >
                          <button
                            disabled={!!busy}
                            aria-label={'重新采集 ' + key}
                            data-state={
                              emptyPeriod(log)
                                ? 'empty'
                                : log?.state === 'failed' || log?.state === 'waiting'
                                  ? 'failed'
                                  : n || log?.state === 'succeeded'
                                    ? 'ok'
                                    : ''
                            }
                            onClick={() => setBackfill({ tasks: [j], day: d })}
                          />
                        </Tooltip>
                      );
                    })}
                  </div>
                ),
              },
              {
                title: '最近执行',
                width: 82,
                render: (_, j) =>
                  busy === j.id ? (
                    <Tag color="processing">执行中</Tag>
                  ) : (
                    badge(logs.find((r) => r.task === j.id))
                  ),
              },
              {
                title: '操作',
                width: 132,
                fixed: 'right',
                render: (_, j) => (
                  <Space size={0}>
                    <Button type="link" disabled={!!busy} onClick={() => edit(j)}>
                      编辑
                    </Button>
                    <Button type="link" loading={busy === j.id} disabled={!!busy} onClick={() => launch(j)}>
                      执行
                    </Button>
                    <Button
                      type="link"
                      disabled={!!busy}
                      onClick={() => setBackfill({ tasks: [j] })}
                    >
                      补数
                    </Button>
                    <Dropdown trigger={['click']} menu={{ items: [
                      { key: 'history', label: '执行记录', onClick: () => setHistory(j) },
                      { key: 'schedule', label: j.schedule.enabled ? '停用定时执行' : '启用定时执行',
                        disabled: !!busy, onClick: () => saveChecked({ ...j, schedule: { ...j.schedule, enabled: !j.schedule.enabled } }) },
                      { key: 'copy', label: '复制', disabled: !!busy, onClick: () =>
                        edit({ ...j, id: '', name: j.name + ' 副本', schedule: { ...j.schedule, enabled: false } }) },
                      { key: 'upload', label: '上传到云端', disabled: !!busy, onClick: () => void transfer(j) },
                      { key: 'export', label: '导出任务', onClick: () => exportDefinition(j) },
                      { type: 'divider' },
                      { key: 'delete', label: '删除', danger: true, disabled: !!busy, onClick: () => modal.confirm({
                        centered: true, title: '删除本机任务？已入库数据将保留。', content: j.name,
                        okText: '删除', okButtonProps: { danger: true },
                        onOk: () => perform('delete', async () => {
                          await call('delete', { id: j.id });
                          await load();
                        }),
                      }) },
                    ] }}>
                      <Button type="link" aria-label="更多" icon={<EllipsisOutlined />} />
                    </Dropdown>
                  </Space>
                ),
              },
            ]}
          />
        )}
        {monitorOpen && <TaskMonitor close={() => { setMonitorOpen(false); void load(); }} />}
        {backfill && <BackfillDialog {...backfill} close={() => setBackfill(undefined)} refresh={load} />}
        <Modal
          centered
          width={1080}
          title={history?.name + ' · 执行记录'}
          open={!!history}
          onCancel={() => setHistory(undefined)}
          footer={null}
        >
          <div style={{ display: 'flex', height: '56vh' }}>
            <History logs={logs.filter((l) => l.task === history?.id)} />
          </div>
        </Modal>
      </div>
    );
  const j = draft,
    s = j.sources[active],
    sch = j.schedule;
  const autoPeriod = j.mode === 'partition' && j.addPeriod;
  const orderedTargets = targetFields.filter((field) => !autoPeriod || field.name !== j.periodField);
  const formats = formatsFor(targetFields.find((f) => f.name === j.periodField));
  const format = formats.find((f) => f.value === j.periodFormat) ?? formats[0];
  const patch = (p: Partial<Job>) => {
    if (p.datasetId !== undefined || p.table !== undefined) p.importMapping = undefined;
    if (p.datasetId !== undefined || p.table !== undefined || p.sources || p.sql !== undefined) initialImport.current = undefined;
    setDraft({ ...j, ...p });
    if (p.sources || p.sql !== undefined) resetPreview();
    else if (
      p.table !== undefined ||
      p.datasetId !== undefined ||
      p.addPeriod !== undefined ||
      p.mode
    )
      previewTicket.current++;
  };
  const setSource = (p: Partial<Source>) =>
    patch({ sources: j.sources.map((r, i) => (i === active ? { ...r, ...p } : r)) });
  const schedule = (p: Partial<Schedule>) => patch({ schedule: { ...sch, ...p } });
  const legacy = !!j.sql && active === j.sources.length;
  const selectSource = (index: number) => {
    setActive(index);
    resetPreview();
  };
  const testCheck = () =>
    perform('check', async () => {
      const ticket = previewTicket.current;
      const result = await call<{ ready: boolean; count?: number; reason?: string }>('check', {
        job: { sources: [s] },
        date: date.format('YYYYMMDD'),
      });
      if (ticket !== previewTicket.current) return;
      notification[result.ready && result.count ? 'success' : 'info']({
        title: !result.ready
          ? result.reason
          : result.count
            ? '已通过 ' + result.count + ' 条前置检查'
            : '请先填写检查 SQL 或取消示例注释',
        placement: 'bottomRight',
      });
    });
  const test = (listagg = false) =>
    perform(listagg ? 'listagg' : 'preview', async () => {
      resetPreview();
      const ticket = previewTicket.current;
      const output = await call<Preview>('preview', {
        job: legacy ? j : { ...j, sources: [s], sql: '' },
        date: date.format('YYYYMMDD'),
        listagg,
      });
      if (previewTicket.current !== ticket) return;
      if (!output.columns?.length) output.columns = Object.keys(output.rows?.[0] ?? {});
      const inferred = output.columns.map(name => inferColumnType(output.rows.map(row => row[name]), name));
      setPreview({ ...output, types: inferred });
      if (!output.rows.length)
        notification.info({ title: '查询成功，结果为 0 行', placement: 'bottomRight' });
      if (!j.datasetId || !j.table || (j.sql && !legacy)) return;
      if (!schemaPath) return;
      let fields = targetFields;
      if (!fields.length) {
        const path =
          '/api/v1/datasets/' +
          encodeURIComponent(j.datasetId) +
          '/tables/' +
          encodeURIComponent(j.table) +
          '/schema';
        try {
          fields = (await api.request<{ fields: DataField[] }>(path)).fields ?? [];
        } catch {
          if (ticket === previewTicket.current)
            notification.warning({
              title: '无法核对目标表字段',
              description: '请确认目标表已创建且可读取表结构。',
              placement: 'bottomRight',
            });
          return;
        }
      }
      if (ticket !== previewTicket.current) return;
      const written = j.importMapping?.map(m => m.target) ?? [...output.columns];
      if (j.mode === 'partition' && j.addPeriod && j.periodField) written.push(j.periodField);
      if (written.length !== fields.length) {
        notification.warning({
          title: '字段数量与目标表不一致',
          description:
            '测试结果 ' +
            output.columns.length +
            ' 列，预计写入 ' +
            written.length +
            ' 列，目标表「' +
            j.table +
            '」' +
            fields.length +
            ' 列。',
          placement: 'bottomRight',
        });
      }
    });
  const add = (type: Source['type']) => {
    let index = 1;
    let alias = sourceLabels[type];
    while (j.sources.some((item) => item.alias === alias)) alias = sourceLabels[type] + ++index;
    selectSource(j.sources.length);
    patch({ sources: [...j.sources, source(type, alias)] });
  };
  const remove = (index: number) => {
    const item = j.sources[index];
    const apply = () => {
      setRename(undefined);
      const sources = j.sources.filter((_, i) => i !== index);
      selectSource(
        !item
          ? Math.max(0, sources.length - 1)
          : index < active
            ? active - 1
            : Math.min(active, Math.max(0, sources.length - (j.sql ? 0 : 1))),
      );
      patch(item ? { sources } : { sql: '' });
    };
    if (item && !item.path && !item.sql && !item.checkSql && !item.script) return apply();
    modal.confirm({
      centered: true,
      title: '移除“' + (item?.alias || '合并 SQL') + '”？',
      content: '将移除当前任务中的配置，已入库数据保留。',
      okText: '移除',
      okButtonProps: { danger: true },
      onOk: apply,
    });
  };
  const closeTab = (index: number, name: string) => (
    <button
      type="button"
      className="dev-tab-close"
      aria-label={'移除' + name}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        remove(index);
      }}
    >
      <CloseOutlined />
    </button>
  );
  const finishRename = () => {
    if (!rename) return;
    const alias = rename.name.trim();
    setRename(undefined);
    if (!alias || j.sources.some((item, i) => i !== rename.index && item.alias === alias)) {
      notification.warning({ title: '数据源名称不能为空或重复', placement: 'bottomRight' });
      return;
    }
    patch({ sources: j.sources.map((item, i) => (i === rename.index ? { ...item, alias } : item)) });
  };
  const prepareImport = () => perform('prepare_import', async () => {
    const ticket = previewTicket.current;
    const full = await call<{ columns:string[]; rows:unknown[][]; rowCount:number }>('prepare_import', {
      job:j, date:date.format('YYYYMMDD'), cacheKey:preview?.cacheKey,
    });
    if (ticket !== previewTicket.current) return;
    if (!full.columns?.length || !Array.isArray(full.rows) || full.rowCount !== full.rows.length ||
        full.rows.some(row => !Array.isArray(row) || row.length !== full.columns.length)) {
      throw Error('采集结果不完整，已停止导入');
    }
    const headers = [...full.columns];
    const inferredTypes = inferImportTypes(headers,full.rows);
    if (autoPeriod) {
      const field = j.periodField.trim();
      if (!field || headers.includes(field)) throw Error('请指定不与结果字段重名的自动账期列');
      headers.push(field);
      inferredTypes.push(j.periodFormat === 'iso' ? 'DATE' : 'BIGINT');
      const period = date.format(format.label);
      for (const row of full.rows) row.push(period);
    }
    setImportData({name:j.name || '采集结果',sheetName:j.sources.length>1 ? '全部来源合并结果' : '采集结果',
      headers, rows:full.rows, rowCount:full.rowCount,inferredTypes});
  });
  const finishImport = (target:ImportedTarget) => {
    const { datasetId, table, mappings, rows, jobId } = target;
    const generated = autoPeriod ? mappings.find(m => m.source === j.periodField.trim()) : undefined;
    const period = generated ?? mappings.find(m => m.source === j.periodField || m.target === j.periodField)
      ?? mappings.find(m => /^(stat_date|op_time|taskid|数据日期|账期|数据月份|统计日期|month_id)$/i.test(m.source))
      ?? mappings.find(m => m.dataType === 'DATE');
    const periodFormat = period?.dataType === 'DATE' ? 'iso'
      : period && /月份|month_id/i.test(period.source) ? 'month' : j.periodFormat;
    if (jobId) initialImport.current = {datasetId,table,rows,jobId,date:date.format('YYYYMMDD')};
    setDraft({...j, datasetId, table, name:j.name.trim() ? j.name : table,
      periodField:period?.target ?? '', periodFormat, addPeriod:!!generated,
      importMapping:mappings.filter(m => m !== generated).map(({source,target}) => ({source,target})),
    });
    if (datasetId===j.datasetId) setTables(prev => [...new Set([...prev,table])]);
    setImportData(undefined);
    notification.success({title:jobId ? '已建表并导入 ' + rows.toLocaleString() + ' 行' : '已创建目标表',placement:'bottomRight'});
  };
  return (
    <div className="workspace-stack dev-workspace">
      <div className="toolbar">
        <Button
          icon={<ArrowLeftOutlined />}
          onClick={() =>
            JSON.stringify(j) === initial.current
              ? setDraft(undefined)
              : modal.confirm({
                  centered: true,
                  title: '返回列表并放弃未保存的更改？',
                  onOk: () => setDraft(undefined),
                })
          }
        >
          返回
        </Button>
        <Input
          aria-label="任务名称"
          placeholder="任务名称"
          style={{ width: 220 }}
          value={j.name}
          onChange={(e) => patch({ name: e.target.value })}
        />
        <span style={{ flex: 1 }} />
        <DatePicker
          allowClear={false}
          aria-label="测试账期"
          value={date}
          onChange={(d) => {
            if (d) {
              setDate(d);
              resetPreview();
            }
          }}
        />
        <Button
          type="primary"
          loading={busy === 'save'}
          icon={<SaveOutlined />}
          onClick={() => saveChecked(j)}
        >
          保存
        </Button>
      </div>
      <div className="dev-split">
        {importData && <Modal title="新建表导入" centered open width="min(1100px, 94vw)" footer={null}
          closable={!importBusy} maskClosable={false} keyboard={!importBusy} onCancel={() => setImportData(undefined)}
          styles={{body:{height:'min(68vh, 680px)',overflow:'hidden'}}}>
          <ImportWorkspace api={api} permissions={permissions} taskScope={taskScope} source={{
            data:importData, datasetId:j.datasetId, table:tables.includes(j.table) ? '' : j.table,
            onFinish:finishImport, onBusy:setImportBusy,
          }} />
        </Modal>}
        <section className="dev-body" aria-label="数据源">
          {!j.sources.length && !j.sql ? (
            <Space wrap className="dev-first">
              {Object.entries(sourceLabels).map(([key, label]) => (
                <Button key={key} icon={<PlusOutlined />} aria-label={'添加' + label}
                  onClick={() => add(key as Source['type'])}>{label}</Button>
              ))}
            </Space>
          ) : <Tabs
            type="line"
            size="small"
            tabBarGutter={18}
            activeKey={String(active)}
            onChange={(key) => selectSource(Number(key))}
            tabBarExtraContent={
              <Dropdown
                trigger={['click']}
                menu={{
                  items: Object.entries(sourceLabels).map(([key, label]) => ({ key, label })),
                  onClick: ({ key }) => add(key as Source['type']),
                }}
              >
                <Button aria-label="新增数据源" type="text" icon={<PlusOutlined />} />
              </Dropdown>
            }
            items={[
              ...j.sources.map((item, i) => ({
                key: String(i),
                label:
                  rename?.index === i ? (
                    <Input
                      size="small"
                      autoFocus
                      aria-label="数据源名称"
                      maxLength={60}
                      value={rename.name}
                      onFocus={(e) => {
                        e.stopPropagation();
                        e.target.select();
                      }}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      onBlur={finishRename}
                      onChange={(e) => setRename({ index: i, name: e.target.value })}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Escape') setRename(undefined);
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
                      }}
                    />
                  ) : (
                    <span className="dev-tab-label">
                      <span
                        title={item.alias}
                        className="dev-tab-name"
                        onDoubleClick={() => setRename({ index: i, name: item.alias })}
                      >
                        {item.alias}
                      </span>
                      {closeTab(i, item.alias)}
                    </span>
                  ),
              })),
              ...(j.sql
                ? [
                    {
                      key: String(j.sources.length),
                      label: (
                        <span className="dev-tab-label">
                          合并 SQL{closeTab(j.sources.length, '合并 SQL')}
                        </span>
                      ),
                    },
                  ]
                : []),
            ]}
          />}
          <div className="dev-content">
            {s?.type === 'file' && (
              <div className="dev-grid">
                <label className="dev-wide">
                  文件路径
                  <Space.Compact style={{ width: '100%' }}>
                    <Input
                      placeholder="例如 D:/data/${taskid}.csv 或 D:/data/${taskid}/*.xlsx"
                      value={s.path}
                      onChange={(e) => setSource({ path: e.target.value })}
                    />
                    <Button
                      aria-label="选择文件"
                      icon={<FolderOpenOutlined />}
                      onClick={async () => {
                        try {
                          const path = await native<string | null>('workflow_file_dialog', {
                            kind: 'data-file',
                          });
                          if (path) setSource({ path });
                        } catch (e) {
                          fail(e);
                        }
                      }}
                    />
                    <Tooltip
                      placement="bottomRight"
                      styles={{ root: { pointerEvents: 'none' } }}
                      title="解析测试"
                    >
                      <Button
                        aria-label="解析测试"
                        icon={<FileSearchOutlined />}
                        loading={busy === 'preview'}
                        onClick={() => test()}
                      />
                    </Tooltip>
                  </Space.Compact>
                </label>
                <label>
                  表头行
                  <InputNumber
                    min={1}
                    value={s.headerRow}
                    onChange={(v) => setSource({ headerRow: v ?? 1 })}
                  />
                </label>
                {/\.xlsx?$/i.test(s.path) ? (
                  <label>
                    工作表
                    <Input
                      placeholder="默认首张工作表"
                      value={s.sheet}
                      onChange={(e) => setSource({ sheet: e.target.value })}
                    />
                  </label>
                ) : (
                  <>
                    <label>
                      编码
                      <Select
                        options={options(['UTF-8', 'GBK', 'GB18030'])}
                        value={s.encoding}
                        onChange={(encoding) => setSource({ encoding })}
                      />
                    </label>
                    <label>
                      分隔符
                      <AutoComplete
                        placeholder="默认逗号，TSV 默认制表符"
                        options={options([',', '|', '\\t', ';'])}
                        value={s.delimiter}
                        onChange={(delimiter) => setSource({ delimiter })}
                      />
                    </label>
                    <label>
                      仅最新文件
                      <Switch checked={!!s.latest} onChange={(latest) => setSource({ latest })} />
                    </label>
                  </>
                )}
              </div>
            )}
            {s?.type === 'script' && <ScriptSource key={active} source={s} date={date.format('YYYYMMDD')} change={setSource}
              busy={busy} test={() => void test()} agentAllowed={agentAllowed} />}
            {s && s.type !== 'file' && s.type !== 'script' && (
              <>
                <strong className="dev-sql-heading">前置检查 SQL</strong>
                <div className="dev-sql dev-check">
                  <Tooltip
                    title="测试前置检查"
                    placement="bottomRight"
                    styles={{ root: { pointerEvents: 'none' } }}
                  >
                    <Button
                      className="dev-test"
                      size="small"
                      aria-label="测试前置检查"
                      icon={<CheckCircleOutlined />}
                      loading={busy === 'check'}
                      disabled={!!busy && busy !== 'check'}
                      onClick={() => void testCheck()}
                    />
                  </Tooltip>
                  <SqlEditor
                    key={'check:' + active + ':' + s.type}
                    label="前置检查 SQL"
                    wordWrap="off"
                    value={s.checkSql ?? ''}
                    onChange={(checkSql) => setSource({ checkSql })}
                    onExecute={() => void testCheck()}
                  />
                </div>
                <strong className="dev-sql-heading">采集 SQL</strong>
              </>
            )}
            {(legacy || s?.type === 'dacp' || s?.type === 'sql') && (
              <div className="dev-sql">
                <Space className="dev-test" size={6}>
                  <Tooltip
                    placement="bottomRight"
                    styles={{ root: { pointerEvents: 'none' } }}
                    title={s?.type === 'dacp' ? '测试查询' : '预览结果'}
                  >
                    <Button
                      size="small"
                      aria-label={s?.type === 'dacp' ? '测试查询' : '预览结果'}
                      icon={s?.type === 'dacp' ? <PlayCircleOutlined /> : <EyeOutlined />}
                      loading={busy === 'preview'}
                      disabled={!!busy && busy !== 'preview'}
                      onClick={() => test()}
                    />
                  </Tooltip>
                  {s?.type === 'dacp' && (
                    <Tooltip
                      placement="bottomRight"
                      styles={{ root: { pointerEvents: 'none' } }}
                      title="测试 LISTAGG 查询"
                    >
                      <Button
                        size="small"
                        aria-label="测试 LISTAGG 查询"
                        icon={<GroupOutlined />}
                        loading={busy === 'listagg'}
                        disabled={!!busy && busy !== 'listagg'}
                        onClick={() => test(true)}
                      />
                    </Tooltip>
                  )}
                </Space>
                <SqlEditor
                  key={active + ':' + (s?.type || 'merge')}
                  wordWrap="off"
                  value={legacy ? j.sql : s.sql}
                  onChange={(sql) => (legacy ? patch({ sql: sql || ' ' }) : setSource({ sql }))}
                  onExecute={() => void test()}
                />
              </div>
            )}
          </div>
          {preview && (
            <div className="dev-preview" style={{ height: preview.rows.length < 3 ? 144 : undefined }}>
              {hasPermission(permissions, 'data.write') && hasPermission(permissions, 'schema.manage') && <div className="dev-import-bar"><Button size="small" loading={busy === 'prepare_import'} disabled={!!busy} onClick={prepareImport}>新建表导入</Button></div>}
              <WorkspaceTable
                size="small"
                rowKey={(row) => String(preview.rows.indexOf(row))}
                dataSource={preview.rows}
                pagination={false}
                scroll={{ x: Math.max(600, preview.columns.length * 150) }}
                columns={preview.columns.map((k, index) => ({
                  title: k,
                  dataIndex: k,
                  ellipsis: true,
                  render: (v) => {
                    const type = schemaPath && (!j.sql || legacy)
                      ? orderedTargets[index]?.dataType.toUpperCase()
                      : preview.types?.[index];
                    if (type !== 'DATE' && type !== 'TIMESTAMP') return String(v ?? '');
                    const value = dateCell(v, type);
                    return value === undefined ? <span title="无效日期" style={{ color: '#cf1322' }}>{String(v)}</span> : value ?? '';
                  },
                }))}
              />
            </div>
          )}
        </section>
        <aside className="dev-body dev-rules" aria-label="同步规则">
          <strong>同步规则</strong>
          <div className="dev-content">
            <div className="dev-grid">
              <label>
                目标数据库
                <Select
                  showSearch
                  optionFilterProp="label"
                  value={j.datasetId || undefined}
                  options={connections
                    .filter((c) => c.datasetId)
                    .map((c) => ({ label: c.name, value: c.datasetId }))}
                  aria-label="目标数据库"
                  onChange={(datasetId) =>
                    patch({ datasetId, table: '', periodField: 'stat_date', periodFormat: 'compact' })
                  }
                />
              </label>
              <label>
                目标表
                <AutoComplete
                  options={options(tables)}
                  value={j.table}
                  aria-label="目标表"
                  onChange={(table) => patch({ table, periodField: 'stat_date', periodFormat: 'compact' })}
                  onSelect={(table) => setDraft(current =>
                    current && !current.name.trim() ? { ...current, name: table } : current
                  )}
                  placeholder="选择或输入新表名"
                />
              </label>
              <label>
                写入方式
                <Select
                  options={[
                    { value: 'partition', label: '按日期覆盖' },
                    { value: 'append', label: '追加' },
                    { value: 'replace', label: '整表覆盖' },
                    { value: 'upsert', label: '按主键更新' },
                  ]}
                  value={j.mode}
                  onChange={(mode) => patch({ mode, addPeriod: mode === 'partition' && j.addPeriod })}
                />
              </label>
              {j.mode === 'partition' && (
                <>
                  <label>
                    账期字段
                    {schemaPath && schema?.path === schemaPath && !targetFields.length ? (
                      <Button onClick={() => setSchemaRetry((n) => n + 1)}>重新加载字段</Button>
                    ) : schemaPath ? (
                      <Select
                        showSearch
                        optionFilterProp="label"
                        aria-label="账期字段"
                        placeholder="选择目标表字段"
                        value={targetFields.length ? j.periodField || undefined : undefined}
                        loading={schema?.path !== schemaPath}
                        options={targetFields.map((f) => ({
                          value: f.name,
                          label: f.name + ' · ' + f.dataType,
                        }))}
                        onChange={(periodField) => {
                          const choices = formatsFor(targetFields.find((f) => f.name === periodField));
                          patch({
                            periodField,
                            periodFormat: choices.some((f) => f.value === j.periodFormat)
                              ? j.periodFormat
                              : choices[0].value,
                          });
                        }}
                      />
                    ) : (
                      <AutoComplete
                        aria-label="账期字段"
                        disabled={!j.table}
                        placeholder={j.table ? '选择或输入新字段' : '请先选择目标表'}
                        options={options(preview?.columns ?? [])}
                        value={j.table ? j.periodField : undefined}
                        onChange={(periodField) => patch({ periodField })}
                      />
                    )}
                  </label>
                  <label>
                    <span>
                      账期格式{' '}
                      <Tooltip title={format.variable + ' → ' + date.format(format.label)}>
                        <InfoCircleOutlined tabIndex={0} aria-label="账期示例" />
                      </Tooltip>
                    </span>
                    <Select
                      aria-label="账期格式"
                      disabled={formats.length === 1}
                      options={formats}
                      value={format.value}
                      onChange={(periodFormat) => patch({ periodFormat })}
                    />
                  </label>
                  <label>
                    <span>
                      自动填入账期{' '}
                      <Tooltip title="查询结果或文件里已有账期列时关闭。没有这列时开启，系统会给每行补上本次执行的账期。">
                        <InfoCircleOutlined tabIndex={0} aria-label="账期填入规则" />
                      </Tooltip>
                    </span>
                    <Switch
                      aria-label="自动填入账期"
                      checked={j.addPeriod}
                      onChange={(addPeriod) => patch({ addPeriod })}
                    />
                  </label>
                  <label>
                    补齐最近天数
                    <InputNumber
                      min={1}
                      max={366}
                      value={j.days}
                      onChange={(v) => patch({ days: v ?? 10 })}
                    />
                  </label>
                  <label>
                    强制重刷天数
                    <InputNumber
                      min={0}
                      max={j.days}
                      value={j.refreshDays}
                      onChange={(v) => patch({ refreshDays: v ?? 0 })}
                    />
                  </label>
                </>
              )}
              <label>
                账期偏移（天）
                <InputNumber
                  min={-365}
                  max={0}
                  value={sch.dateOffsetDays}
                  onChange={(v) => schedule({ dateOffsetDays: v ?? -1 })}
                />
              </label>
              <label>
                定时执行
                <Switch
                  aria-label="定时执行"
                  checked={sch.enabled}
                  onChange={(enabled) => schedule({ enabled })}
                />
              </label>
              {sch.enabled && (
                <>
                  <label>
                    执行周期
                    <Select
                      value={sch.mode}
                      options={[
                        { value: 'daily-until-success', label: '每日时段' },
                        { value: 'cron', label: 'Cron' },
                      ]}
                      onChange={(mode) =>
                        schedule({ mode, expression: mode === 'cron' ? '0 8 * * *' : undefined })
                      }
                    />
                  </label>
                  {sch.mode === 'cron' ? (
                    <label>
                      Cron
                      <Input
                        value={sch.expression}
                        onChange={(e) => schedule({ expression: e.target.value })}
                      />
                    </label>
                  ) : (
                    <>
                      <label>
                        开始时间
                        <StringPicker
                          type="time"
                          value={sch.startAt}
                          onChange={(startAt) => schedule({ startAt })}
                        />
                      </label>
                      <label>
                        截止时间
                        <StringPicker
                          type="time"
                          value={sch.endAt}
                          onChange={(endAt) => schedule({ endAt })}
                        />
                      </label>
                      <label>
                        间隔（分钟）
                        <InputNumber
                          min={1}
                          max={1440}
                          value={sch.intervalMinutes}
                          onChange={(v) => schedule({ intervalMinutes: v ?? 30 })}
                        />
                      </label>
                    </>
                  )}
                </>
              )}
            </div>
            {preview && (!j.sql || legacy) && (
              <>
                <Space>
                  <strong>{j.importMapping?.length ? '按字段映射写入' : '按顺序写入'}</strong>

                </Space>
                <div className="dev-grid">
                  {preview.columns.map((k, index) => (
                    <label key={k}>
                      {k}
                      <Input
                        readOnly
                        value={j.importMapping?.length ? j.importMapping.find(m => m.source === k)?.target ?? '不导入' : schemaPath ? orderedTargets[index]?.name ?? '' : k}
                        suffix={schemaPath ? undefined : preview.types?.[index]}
                        placeholder="无对应列"
                      />
                    </label>
                  ))}
                </div>
              </>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
