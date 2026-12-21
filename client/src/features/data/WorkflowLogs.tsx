import { useEffect, useReducer, useRef, useState } from 'react';
import { App, Button, Input, Select, Space, Table, Tag } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { collector, type CollectorRun } from '../../lib/collector';
import { errorMessage } from '../../lib/api';
import { WorkspaceTable } from '../../components/WorkspaceTable';
import { ReportResult } from '../agent/activity';
import { usePageVisible } from '../../lib/page-visibility';

export const workflowStates: Record<string, string> = { idle: '未运行', running: '运行中', succeeded: '成功', failed: '失败', waiting: '等待数据', interrupted: '已中断', skipped: '已跳过' };
const duration = (ms: number) => ms < 1000 ? ms + ' 毫秒' : +(ms / 1000).toFixed(2) + ' 秒';
const time = (value?: number) => value ? new Date(value * 1000).toLocaleString('zh-CN', { hour12: false }) : '—';
const status = (value: string) => <Tag color={value === 'succeeded' ? 'green' : value === 'failed' ? 'red' : value === 'running' ? 'blue' : 'default'}>{workflowStates[value] || value}</Tag>;

export function WorkflowRunDetails({ run }: { run: CollectorRun }) {
  return <Table rowKey="nodeId" size="small" pagination={false} dataSource={run.nodes || []} scroll={{ x: 650 }} columns={[
    { title: '节点', dataIndex: 'label', render: (value, item) => value || item.nodeId },
    { title: '状态', dataIndex: 'state', render: status, width: 100 },
    { title: '行数', dataIndex: 'rowCount', width: 80 },
    { title: '耗时', render: (_, item) => item.durationMs != null ? duration(item.durationMs) : item.finishedAt && item.startedAt ? `${item.finishedAt - item.startedAt} 秒` : '—', width: 90 },
    { title: '结果', render: (_, item) => {
      if (item.error) return item.error;
      if (item.analysis) return `${item.analysis.report} · 已统计 ${item.analysis.analyzedRows} / ${item.analysis.totalRows} 条`;
      if (item.path) return item.path;
      const lastMessage = item.messages?.[item.messages.length - 1];
      if (lastMessage?.startsWith('已切换至')) return lastMessage;
      return item.alreadyCommitted ? '已提交，本次未重复写入' : item.uploadId ? `批次 ${item.uploadId}` : '—';
    } },
  ]} expandable={{ rowExpandable: item => Boolean(item.analysis || item.messages?.length || item.commitKey), expandedRowRender: item => <>
    {item.analysis && <Space orientation="vertical" size="middle">{item.analysis.results.map((result, index) => <ReportResult key={index} result={result} />)}</Space>}
    {(item.messages?.length || item.commitKey) && <pre className="log-details">{[...(item.messages || []), item.commitKey ? `提交凭据：${item.commitKey}` : ''].filter(Boolean).join('\n')}</pre>}
  </> }} />;
}

export default function WorkflowLogs({ jobId }: { jobId?: string }) {
  const visible = usePageVisible();
  const { notification } = App.useApp();
  const [runs, setRuns] = useState<CollectorRun[]>([]);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<{ page: number; pageSize: number; state?: string; query?: string }>({ page: 1, pageSize: 20, query: '' });
  const [total, setTotal] = useState(0);
  const [revision, refresh] = useReducer(n => n + 1, 0);
  const settled = useRef<{ jobId?: string; filters: typeof filters; revision: number } | undefined>(undefined);
  const search = (value: string) => setFilters(old => old.query === value.trim() ? old : { ...old, query: value.trim(), page: 1 });
  useEffect(() => {
    if (query.trim() === filters.query) return;
    const timer = window.setTimeout(() => search(query), 250);
    return () => window.clearTimeout(timer);
  }, [query, filters.query]);
  useEffect(() => {
    if (!visible) return;
    // Only interrupted reads and running jobs need to resume on return.
    const lastRead = settled.current;
    if (lastRead && lastRead.filters === filters && lastRead.jobId === jobId && lastRead.revision === revision) return;
    settled.current = undefined;
    let current = true;
    let timer: number | undefined;
    const load = async (background = false) => {
      if (!current) return;
      if (!background) setBusy(true);
      try {
        const result = await collector.runs(jobId, filters);
        if (!current) return;
        const last = Math.max(1, Math.ceil(result.total / filters.pageSize));
        if (last < filters.page) { setFilters(old => ({ ...old, page: last })); return; }
        setRuns(result.items);
        setTotal(result.total);
        if (result.items.some(item => item.state === 'running')) {
          timer = window.setTimeout(() => void load(true), 5000);
        } else {
          settled.current = { jobId, filters, revision };
        }
      } catch (error) {
        if (current) notification.error({ title: '读取流程日志失败', description: errorMessage(error), placement: 'bottomRight' });
      } finally {
        if (current) setBusy(false);
      }
    };
    queueMicrotask(() => void load());
    return () => { current = false; window.clearTimeout(timer); };
  }, [jobId, filters, revision, visible]);
  return <div className="workspace-stack" style={{ flex: 1 }}>
    <div className="toolbar">
      <Input.Search aria-label="搜索流程日志" placeholder="流程名称、账期" allowClear value={query} onSearch={search} onChange={event => setQuery(event.target.value)} style={{ width: 230 }} />
      <Select aria-label="流程状态" placeholder="全部状态" allowClear value={filters.state} onChange={state => setFilters(old => ({ ...old, page: 1, state }))} style={{ width: 130 }}
        options={Object.entries(workflowStates).map(([value, label]) => ({ value, label }))} />
      <div className="toolbar-spacer" />
      <Button loading={busy} icon={<ReloadOutlined />} onClick={refresh}>刷新</Button>
    </div>
    <WorkspaceTable rowKey="id" size="small" loading={busy} dataSource={runs} scroll={{ x: 800 }} pagination={{
      current: filters.page, pageSize: filters.pageSize, total,
      onChange: (page, pageSize) => setFilters(old => ({ ...old, page, pageSize })),
    }} columns={[
      { title: '流程', dataIndex: 'name', render: (value, item) => value || item.jobId },
      { title: '账期', dataIndex: 'taskdate', width: 110 },
      { title: '开始时间', dataIndex: 'startedAt', render: time, width: 180 },
      { title: '状态', dataIndex: 'state', render: status, width: 100 },
      { title: '写入行数', dataIndex: 'rows', width: 90 },
      { title: '运行结果', dataIndex: 'error', render: value => value || '—' },
    ]} expandable={{ expandedRowRender: run => <WorkflowRunDetails run={run} /> }} />
  </div>;
}
