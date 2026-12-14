import { Channel } from '@tauri-apps/api/core';
import { native } from './api';
import type { ReportAnalysisResult } from '../features/agent/activity';

export type CollectorNodeKind = 'start'|'end'|'source'|'system-source'|'spreadsheet-source'|'text-source'|'json-source'|'python'|'condition'|'merge-rows'|'write'|'comment'|'sql'|'excel'|'excel-write'|'report-analysis';
export type AgentWorkflowTest = { date?: string; datePreset?: 'yesterday'; nodeIds?: string[]; probeDacp?: boolean; check?: {
  field: string; value: string | number | boolean; nodeId?: string; groupBy?: string; expectedGroups?: string[]; sumFields?: string[];
} };
export type TestStep = {nodeId: string; state: 'running'|'succeeded'|'waiting'|'failed'|'skipped'; detail?: {reason?: string; route?: string; sample?: string; rowCount?: number; error?: string;
  writePreflight?: { nodeId: string; label?: string; ok: boolean; error?: string | null }[];
  check?: { field: string; value: unknown; matchedRows: number; sample?: string; passed?: boolean; ungroupedRows?: number;
    groups?: { name: string; detailRows: number; totalRows: number; passed: boolean; mismatches: { field: string; total: string | null; detailSum: string | null }[] }[] } }};
export type CollectorNode = { id: string; type: string; position: { x: number; y: number }; data: Record<string, unknown> };
export type CollectorEdge = { id: string; source: string; target: string; sourceHandle?: string; targetHandle?: string };
export type CollectorSchedule = { enabled: boolean; intervalSeconds?: number; dailyAt?: string; expression?: string; mode?: string; startAt?: string; endAt?: string; intervalMinutes?: number; timezone?: string; dateOffsetDays?: number };
export type CollectorFlow = { flowVersion: 1; dacp?: Record<string,string>; nodes: CollectorNode[]; edges: CollectorEdge[]; schedule?: CollectorSchedule; target?: { datasetId: string; table: string }; writeMode: 'append'|'replace'|'upsert'; uploadPolicy: 'manual'|'enabled' };
export type CollectorJob = { id: string; name: string; source: string; table: string; enabled: boolean; status: string; scope?: 'local'|'cloud'; nextRunAt?: number | null; configurationError?: string; flow: CollectorFlow };
export type CollectorNodeRun = { nodeId: string; durationMs?: number; label?: string; state: string; rowCount?: number; startedAt?: number; finishedAt?: number; error?: string; path?: string; uploadId?: string; commitKey?: string; alreadyCommitted?: boolean; messages?: string[];
  analysis?: { report: string; totalRows: number; analyzedRows: number; complete: boolean; results: ReportAnalysisResult[] } };
export type CollectorRun = { id: string; jobId: string; name?: string; taskdate?: string; state: string; rows?: number; error?: string; startedAt?: number; finishedAt?: number; nodes?: CollectorNodeRun[] };

export const collector = {
  jobs: (scope: 'local'|'cloud' = 'local') => native<{ items: CollectorJob[] }>('collector_job_list', { request: { scope } }),
  transfer: (request: { action: 'sync'|'download'|'import'|'export'; id?: string; text?: string }) => native<CollectorJob & { text?: string }>('collector_job_transfer', { request }),
  save: (job: Partial<CollectorJob>) => native<CollectorJob>('collector_job_save', { input: job }),
  remove: (id: string) => native<void>('collector_job_delete', { request: { id } }),
  preview: (flow: CollectorFlow, date: string | undefined, onStep: (step: TestStep) => void, agent?: AgentWorkflowTest) => {
    const progress = new Channel<TestStep>();
    progress.onmessage = onStep;
    return native<{taskdate: string; steps?: TestStep[]}>('collector_preview', { request: { flow, date, agent }, progress });
  },
  run: (id: string, date?: string) => native<{ runId: string; state: string }>('collector_run_start', { request: { jobId: id, date, summaryOnly: true } }),
  pause: (id: string) => native<void>('collector_run_pause', { request: { id } }),
  runs: (jobId?: string, options?: { page: number; pageSize: number; state?: string; query?: string }) =>
    native<{ items: CollectorRun[]; total: number }>('collector_run_list', { request: { jobId, ...options } }),
  chooseFile: (kind: CollectorNodeKind) => native<string | null>('workflow_file_dialog', { kind }),
  runtimes: () => native<{ items: { id: string; path: string; version?: string; valid?: boolean }[] }>('collector_runtime_list'),
  pythonSettings: () => native<{ defaultPath: string }>('python_settings_get'),
  savePythonSettings: (defaultPath: string) => native<{ saved: boolean }>('python_settings_save', { input: { defaultPath } }),
  verifyRuntime: (id: string) => native<{ version?: string; dependencies?: string[]; valid: boolean }>('collector_runtime_verify', { request: { id } }),
  upload: (runId: string) => native<{ taskId: string }>('collector_upload_start', { request: { runId } }),
};
