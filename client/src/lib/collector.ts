import { native } from './api';

export type CollectorNodeKind = 'start'|'end'|'source'|'folder'|'python-env'|'python'|'incremental'|'mapping'|'transform'|'condition'|'dedupe'|'write'|'upload'|'comment';
export type CollectorNode = { id: string; type: string; position: { x: number; y: number }; data: Record<string, unknown> };
export type CollectorEdge = { id: string; source: string; target: string; sourceHandle?: string; targetHandle?: string };
export type CollectorSchedule = { enabled: boolean; intervalSeconds?: number; dailyAt?: string; expression?: string };
export type CollectorFlow = { flowVersion: 1; nodes: CollectorNode[]; edges: CollectorEdge[]; schedule?: CollectorSchedule; target?: { datasetId: string; table: string }; writeMode: 'append'|'replace'|'upsert'; uploadPolicy: 'manual'|'enabled' };
export type CollectorJob = { id: string; name: string; source: string; table: string; enabled: boolean; status: string; nextRunAt?: string; flow: CollectorFlow };
export type CollectorRun = { id: string; jobId: string; state: string; rows?: number; files?: number; cursor?: string; error?: string; localResult?: string; uploadState?: string; startedAt?: string; finishedAt?: string };

export const collector = {
  jobs: () => native<{ items: CollectorJob[] }>('collector_job_list'),
  save: (job: Partial<CollectorJob>) => native<CollectorJob>('collector_job_save', { input: job }),
  remove: (id: string) => native<void>('collector_job_delete', { request: { id } }),
  preview: (flow: CollectorFlow) => native<{ columns: string[]; rows: Record<string, unknown>[] }>('collector_preview', { request: { flow } }),
  run: (id: string) => native<{ runId: string }>('collector_run_start', { request: { jobId: id } }),
  pause: (id: string) => native<void>('collector_run_pause', { request: { id } }),
  runs: (jobId?: string) => native<{ items: CollectorRun[] }>('collector_run_list', { request: { jobId } }),
  runtimes: () => native<{ items: { id: string; path: string; version?: string; valid?: boolean }[] }>('collector_runtime_list'),
  pythonSettings: () => native<{ defaultPath: string }>('python_settings_get'),
  savePythonSettings: (defaultPath: string) => native<{ saved: boolean }>('python_settings_save', { input: { defaultPath } }),
  verifyRuntime: (id: string) => native<{ version?: string; dependencies?: string[]; valid: boolean }>('collector_runtime_verify', { request: { id } }),
  upload: (runId: string) => native<{ taskId: string }>('collector_upload_start', { request: { runId } }),
};
