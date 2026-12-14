import { Button } from 'antd';
import { ThoughtChain } from '@ant-design/x';
import type { ExecuteOptions } from '../config/types';
import './agent.css';

export type AppliedReport = {
  resourceId: string;
  version: number;
  query: ExecuteOptions & { definitionId?: string; params: Record<string, unknown> };
};
type FilterValue = string | number | boolean | null;
type ReportBucket = { rowCount: number; filterValue?: FilterValue; sum?: string };
export type ReportAnalysisResult = {
    report: string;
    totalRows: number;
    analyzedRows: number;
    complete: boolean;
    fields: { name: string; label: string; canFilter?: boolean }[];
    groupBy?: string;
    metric?: string;
    groups?: (ReportBucket & { group: string })[];
    dimensions?: Record<string, { top: (ReportBucket & { value: string })[] }>;
    metrics?: Record<string, { numericCount: number; sum?: string }>;
};
export type ReportArtifact = {
  route: string;
  applied: AppliedReport;
  result: ReportAnalysisResult;
};
export type ReportDrill = { applied: AppliedReport; field: string; value: FilterValue };
export type Activity = { id: string; label: string; status: 'running' | 'succeeded' | 'failed' | 'cancelled'; detail?: string; report?: ReportArtifact };

export function ReportResult({ result, onSelect }: { result: ReportAnalysisResult; onSelect?: (field: string, value: FilterValue) => void }) {
  const fields = new Map(result.fields.map(field => [field.name, field]));
  const groupings = result.groups && result.groupBy
    ? [[result.groupBy, result.groups.map(group => ({ ...group, value: group.group }))] as const]
    : Object.entries(result.dimensions ?? {}).map(([key, group]) => [key, group.top] as const);
  return <div className="rd-agent-report">
    {groupings.map(([key, buckets]) => <div key={key} className="rd-agent-report-group">
      <strong>{fields.get(key)?.label ?? key}</strong>
      <ul className="rd-agent-report-values">{buckets.map((bucket, index) => {
        const { filterValue } = bucket;
        const label = filterValue === null ? '空值' : bucket.value;
        const text = `${label} · ${bucket.rowCount} 条${bucket.sum === undefined ? '' : ` · ${bucket.sum}`}`;
        return <li key={index}>{fields.get(key)?.canFilter && filterValue !== undefined && onSelect
          ? <Button size="small" type="link" onClick={() => onSelect(key, filterValue)} aria-label={`筛选${fields.get(key)?.label ?? key}：${label}`}>{text}</Button>
          : <span>{text}</span>}</li>;
      })}</ul>
    </div>)}
    {!groupings.length && Object.entries(result.metrics ?? {}).slice(0, 5).map(([key, metric]) => metric.sum !== undefined &&
      <div key={key}>{fields.get(key)?.label ?? key}合计 {metric.sum}</div>)}
    {!groupings.length && result.metric && result.groups?.[0]?.sum !== undefined &&
      <div>{fields.get(result.metric)?.label ?? result.metric}合计 {result.groups[0].sum}</div>}
  </div>;
}

export function AgentActivities({ activities, route, onDrill, onSave }: { activities: Activity[]; route: string; onDrill: (drill: ReportDrill) => void; onSave?: (reports: ReportArtifact[]) => void }) {
  const reports = activities.flatMap(activity => activity.status === 'succeeded' && activity.report ? [activity.report] : []);
  return <div className="rd-agent-activities">
    <ThoughtChain items={activities.map(activity => {
      const { report } = activity;
      return {
        key: activity.id, title: activity.label,
        description: activity.detail ?? (activity.status === 'cancelled' ? '已停止' : undefined),
        status: activity.status === 'running' ? 'loading' : activity.status === 'failed' ? 'error' : activity.status === 'succeeded' ? 'success' : 'abort',
        content: report && <ReportResult result={report.result} onSelect={route === report.route ? (field, value) => onDrill({ applied: report.applied, field, value }) : undefined} />,
      };
    })} />
    {!!reports.length && onSave && <Button size="small" onClick={() => onSave(reports)}>保存为流程</Button>}
  </div>;
}
