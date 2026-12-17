import { Button, Collapse, Modal, Empty, Input, Select, Table, Tag, Tooltip } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { FilterField } from '../../components/FilterField'
import { ReloadOutlined } from '@ant-design/icons'
import { useCallback, useEffect, useRef, useState } from 'react'
import { encodePath, errorMessage, jobStateText, parseJobProgress, parseJobResult } from './data-utils'
import type { DataApi, DataJob, DatasetSummary } from './types'

export type JobReference = {
  jobId: string
  kind: string
  createdAt: string
  label: string
}

const storagePrefix = 'rightdata:job-history:v1:'
const maximumReferences = 20

function storage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

function storageKey(taskScope: string, kind: string): string {
  return `${storagePrefix}${encodeURIComponent(taskScope)}:${encodeURIComponent(kind)}`
}

function validReference(value: unknown): value is JobReference {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<JobReference>
  return typeof item.jobId === 'string' && item.jobId.length > 0 && item.jobId.length <= 128
    && typeof item.kind === 'string' && item.kind.length > 0 && item.kind.length <= 24
    && typeof item.createdAt === 'string' && Number.isFinite(Date.parse(item.createdAt))
    && typeof item.label === 'string' && item.label.length > 0 && item.label.length <= 160
}

export function readJobReferences(taskScope: string | undefined, kind: string): JobReference[] {
  if (!taskScope) return []
  try {
    const encoded = storage()?.getItem(storageKey(taskScope, kind))
    if (!encoded) return []
    const parsed = JSON.parse(encoded) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(validReference).map(compactReference).slice(0, maximumReferences)
  } catch {
    return []
  }
}

function writeJobReferences(taskScope: string | undefined, kind: string, references: JobReference[]): void {
  if (!taskScope) return
  try {
    storage()?.setItem(storageKey(taskScope, kind), JSON.stringify(references.map(compactReference).slice(0, maximumReferences)))
  } catch {
    // In-memory recovery remains available when persistent storage is unavailable.
  }
}

function compactReference(reference: JobReference): JobReference {
  return {
    jobId: reference.jobId.trim().slice(0, 128),
    kind: reference.kind.trim().slice(0, 24),
    createdAt: Number.isFinite(Date.parse(reference.createdAt)) ? reference.createdAt : new Date().toISOString(),
    label: reference.label.trim().slice(0, 160) || reference.kind,
  }
}

function accessStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const value = error as { status?: unknown; code?: unknown }
  if (typeof value.status === 'number') return value.status
  if (value.code === 'job_not_found') return 404
  if (value.code === 'forbidden') return 403
  return undefined
}

type RecoverableJobOptions = {
  api: DataApi
  canReadJobs: boolean
  kind: string
  taskScope?: string
  fallbackLabel: string
  onError(message: string): void
  onRecovered?(job: DataJob, reference: JobReference): void
  resolveLabel?(job: DataJob, reference?: JobReference): string | undefined
}

export function useRecoverableJob({
  api,
  canReadJobs,
  kind,
  taskScope,
  fallbackLabel,
  onError,
  onRecovered,
  resolveLabel,
}: RecoverableJobOptions) {
  const [job, setJobState] = useState<DataJob | null>(null)
  const [references, setReferences] = useState<JobReference[]>([])
  const [activeId, setActiveId] = useState('')
  const [recovering, setRecovering] = useState(false)
  const [noticeRevision, setNoticeRevision] = useState(0)
  const scopeRef = useRef(taskScope)
  const referencesRef = useRef(references)
  const jobRef = useRef<DataJob | null>(null)
  const activeIdRef = useRef('')
  const requestSequenceRef = useRef(0)
  const recoveredRef = useRef(onRecovered)
  const resolveLabelRef = useRef(resolveLabel)

  scopeRef.current = taskScope
  referencesRef.current = references
  recoveredRef.current = onRecovered
  resolveLabelRef.current = resolveLabel

  const setJob = useCallback((next: DataJob | null) => {
    jobRef.current = next
    setJobState(next)
  }, [])

  const replaceReferences = useCallback((next: JobReference[]) => {
    referencesRef.current = next
    setReferences(next)
    writeJobReferences(scopeRef.current, kind, next)
  }, [kind])

  const rememberReference = useCallback((reference: JobReference) => {
    const compact = compactReference(reference)
    const next = [compact, ...referencesRef.current.filter((item) => item.jobId !== compact.jobId)]
      .slice(0, maximumReferences)
    replaceReferences(next)
    return compact
  }, [replaceReferences])

  const forgetReference = useCallback((jobId: string) => {
    replaceReferences(referencesRef.current.filter((item) => item.jobId !== jobId))
  }, [replaceReferences])

  const requestJob = useCallback(async (jobId: string, label: string | undefined, mode: 'select' | 'restore' | 'poll', waitMs = 0, retry = false) => {
    const id = jobId.trim()
    if (!id || !canReadJobs) return
    if (id.length > 128) {
      if (mode !== 'poll') {
        requestSequenceRef.current += 1
        activeIdRef.current = ''
        setActiveId('')
        setJob(null)
      }
      onError('任务 ID 无效')
      return
    }
    if (mode === 'poll' && activeIdRef.current !== id) return
    const requestScope = taskScope
    const requestSequence = ++requestSequenceRef.current
    const preserveCurrent = jobRef.current?.id === id
    if (mode !== 'poll') {
      activeIdRef.current = id
      setActiveId(id)
      if (!preserveCurrent) setJob(null)
      setRecovering(true)
    }
    try {
      const current = await api.request<DataJob>(`/api/v1/jobs/${encodePath(id)}`, waitMs ? { query: { waitMs: String(waitMs) } } : undefined)
      if (scopeRef.current !== requestScope || requestSequenceRef.current !== requestSequence || activeIdRef.current !== id) return
      if (current.kind !== kind) {
        setJob(null)
        activeIdRef.current = ''
        setActiveId('')
        onError('任务类型不匹配')
        return
      }
      const existing = referencesRef.current.find((item) => item.jobId === id)
      const reference = rememberReference({
        jobId: id,
        kind,
        createdAt: existing?.createdAt || current.createdAt || new Date().toISOString(),
        label: label || resolveLabelRef.current?.(current, existing) || existing?.label || fallbackLabel,
      })
      setJob(current)
      if (mode === 'select' || (mode === 'restore' && !['succeeded', 'failed', 'canceled', 'expired'].includes(current.state))) {
        setNoticeRevision(value => value + 1)
      }
      recoveredRef.current?.(current, reference)
    } catch (error) {
      if (scopeRef.current !== requestScope || requestSequenceRef.current !== requestSequence || activeIdRef.current !== id) return
      const status = accessStatus(error)
      if (status === 404 || status === 403) {
        setJob(null)
        activeIdRef.current = ''
        setActiveId('')
        forgetReference(id)
        onError(status === 404 ? '任务不存在' : '无权读取该任务')
      } else {
        if (mode !== 'poll' && !preserveCurrent) {
          activeIdRef.current = ''
          setActiveId('')
        }
        if (!retry) onError(errorMessage(error))
        if (mode === 'poll') return 'retry'
      }
    } finally {
      if (scopeRef.current === requestScope && requestSequenceRef.current === requestSequence) setRecovering(false)
    }
  }, [api, canReadJobs, fallbackLabel, forgetReference, kind, onError, rememberReference, taskScope])

  const recover = useCallback((jobId: string, label?: string) => requestJob(jobId, label, 'select'), [requestJob])

  useEffect(() => {
    requestSequenceRef.current += 1
    activeIdRef.current = ''
    setJob(null)
    setActiveId('')
    setRecovering(false)
    setNoticeRevision(0)
    const next = readJobReferences(taskScope, kind).filter((item) => item.kind === kind)
    referencesRef.current = next
    setReferences(next)
    if (canReadJobs && next[0]) void requestJob(next[0].jobId, next[0].label, 'restore')
    return () => {
      requestSequenceRef.current += 1
      activeIdRef.current = ''
    }
  }, [canReadJobs, kind, requestJob, setJob, taskScope])

  useEffect(() => {
    if (!job || ['succeeded', 'failed', 'canceled', 'expired'].includes(job.state) || !canReadJobs) return
    const interval = document.hidden ? 5000 : 1400
    const waitMs = job.canWait && !document.hidden ? interval : 0
    let disposed = false
    let failures = 0
    const poll = async () => {
      if (disposed || activeIdRef.current !== job.id) return
      const result = await requestJob(job.id, undefined, 'poll', failures ? 0 : waitMs, failures > 0)
      // A failed read leaves job unchanged, so React won't schedule the next check.
      if (!disposed && result === 'retry') {
        timer = window.setTimeout(poll, Math.min(15000, interval * 2 ** failures++))
      }
    }
    let timer = window.setTimeout(poll, waitMs ? 0 : interval)
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [canReadJobs, job, requestJob])

  const rememberSubmitted = useCallback((submitted: DataJob, label: string) => {
    requestSequenceRef.current += 1
    activeIdRef.current = submitted.id
    const reference = rememberReference({
      jobId: submitted.id,
      kind,
      createdAt: submitted.createdAt || new Date().toISOString(),
      label,
    })
    setJob(submitted)
    setActiveId(submitted.id)
    setRecovering(false)
    setNoticeRevision(value => value + 1)
    recoveredRef.current?.(submitted, reference)
  }, [kind, rememberReference, setJob])

  const clearCurrent = useCallback(() => {
    requestSequenceRef.current += 1
    activeIdRef.current = ''
    setJob(null)
    setActiveId('')
    setRecovering(false)
  }, [setJob])

  const acceptCancellation = useCallback((current: DataJob) => {
    if (activeIdRef.current !== current.id) return
    requestSequenceRef.current += 1
    setRecovering(false)
    setJob(current)
  }, [setJob])

  return {
    job,
    acceptCancellation,
    references,
    activeId,
    activeReference: references.find((item) => item.jobId === activeId),
    recovering,
    noticeRevision,
    recover,
    rememberSubmitted,
    clearCurrent,
  }
}

type HistoryStatus = { job?: DataJob; error?: string }
type DataJobHistoryProps = {
  kind: 'import' | 'export'
  api: DataApi
  references: JobReference[]
  datasets: DatasetSummary[]
  taskScope?: string
}

function JobHistoryTable({ kind, api, references, datasets }: DataJobHistoryProps) {
  const kindLabel = kind === 'import' ? '导入' : '导出'
  const [statuses, setStatuses] = useState<Record<string, HistoryStatus>>({})
  const idsKey = JSON.stringify(references.map(item => item.jobId).sort())

  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    setStatuses({})
    const refresh = async (ids: string[]) => {
      const pending = await Promise.all(ids.map(async (id) => {
        try {
          const job = await api.request<DataJob>(`/api/v1/jobs/${encodePath(id)}`, { signal: controller.signal })
          if (controller.signal.aborted) return undefined
          if (job.kind !== kind || job.id !== id) {
            setStatuses(current => ({ ...current, [id]: { error: '任务类型不匹配' } }))
            return undefined
          }
          setStatuses(current => ({ ...current, [id]: { job } }))
          return job.state === 'queued' || job.state === 'running' ? id : undefined
        } catch (error) {
          if (controller.signal.aborted) return undefined
          const status = accessStatus(error)
          setStatuses(current => ({ ...current, [id]: { error: status === 404 ? '任务不存在' : status === 403 ? '无权读取' : '读取失败' } }))
          return status === 404 || status === 403 ? undefined : id
        }
      }))
      const next = pending.filter((id): id is string => Boolean(id))
      if (!controller.signal.aborted && next.length) timer = window.setTimeout(() => { void refresh(next) }, document.hidden ? 5000 : 2000)
    }
    void refresh(JSON.parse(idsKey) as string[])
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [api, idsKey, kind])

  const renderRowCount = (item: JobReference, field: string) => {
    const job = statuses[item.jobId]?.job
    const result = parseJobResult(job?.result)
    const value = result?.[field] ?? (job?.state === 'succeeded' && result ? 0 : undefined)
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value.toLocaleString('zh-CN') : '—'
  }

  const columns: ColumnsType<JobReference> = [
      { title: '数据集', key: 'dataset', width: 165, ellipsis: true, render: (_, item) => {
        const id = statuses[item.jobId]?.job?.datasetId
        return datasets.find(dataset => dataset.id === id)?.name || id || '—'
      } },
      { title: '目标表', dataIndex: 'label', width: 165, ellipsis: true },
      { title: '提交时间', dataIndex: 'createdAt', width: 190, align: 'center', render: (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false }) },
      { title: `${kindLabel}状态`, key: 'status', width: 130, align: 'center', render: (_, item) => {
        const status = statuses[item.jobId]
        if (!status) return <Tag>读取中</Tag>
        if (!status.job) return <Tag color="warning">{status.error}</Tag>
        const { job } = status
        const percent = parseJobProgress(job.progress).percent
        const color = job.state === 'succeeded' ? 'success' : job.state === 'failed' ? 'error' : job.state === 'running' || job.state === 'queued' ? 'processing' : 'default'
        return <Tooltip title={job.error}><Tag color={color}>{jobStateText(job.state)}{job.state === 'running' && typeof percent === 'number' && Number.isFinite(percent) ? ` ${Math.round(Math.max(0, Math.min(100, percent)))}%` : ''}</Tag></Tooltip>
      } },
  ]
  if (kind === 'import') columns.push(
    { title: '新增行数', key: 'inserted', width: 90, align: 'right', render: (_, item) => renderRowCount(item, 'insertedRows') },
    { title: '更新行数', key: 'updated', width: 90, align: 'right', render: (_, item) => renderRowCount(item, 'updatedRows') },
    { title: '跳过行数', key: 'skipped', width: 90, align: 'right', render: (_, item) => renderRowCount(item, 'skippedRows') },
  )
  else columns.push({ title: '导出行数', key: 'total', width: 100, align: 'right', render: (_, item) => renderRowCount(item, 'totalRows') })

  return <Table<JobReference>
    className="rd-job-history-table"
    data-testid={`${kind}-job-recovery`}
    rowKey="jobId"
    size="small"
    bordered
    pagination={false}
    dataSource={[...references].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))}
    locale={{ emptyText: `暂无${kindLabel}记录` }}
    scroll={{ x: kind === 'import' ? 920 : 750, y: 'min(320px, calc(100dvh - 220px))' }}
    columns={columns}
  />
}

export function DataJobHistory({ kind, api, references, datasets, taskScope }: DataJobHistoryProps) {
  const [open, setOpen] = useState(false)
  const kindLabel = kind === 'import' ? '导入' : '导出'
  return <>
    <Button data-testid={`${kind}-job-history`} onClick={() => setOpen(true)}>{kindLabel}记录</Button>
    <Modal title={`${kindLabel}记录`} open={open} onCancel={() => setOpen(false)} width={kind === 'import' ? 1000 : 850} footer={null} destroyOnHidden>
      {open && <JobHistoryTable key={`${taskScope}:${kind}`} kind={kind} api={api} references={references} datasets={datasets} />}
    </Modal>
  </>
}

type JobRecoveryControlsProps = {
  kind: 'backup'
  kindLabel: string
  references: JobReference[]
  activeId: string
  recovering: boolean
  onRecover(jobId: string, label?: string): void
}

export function JobRecoveryControls({ kind, kindLabel, references, activeId, recovering, onRecover }: JobRecoveryControlsProps) {
  const [manualId, setManualId] = useState('')
  const [open, setOpen] = useState(false)
  const submitManual = () => {
    const id = manualId.trim()
    if (!id) return
    onRecover(id)
    setOpen(false)
    setManualId('')
  }
  return <><Button data-testid={`${kind}-job-history`} onClick={() => setOpen(true)}>{kindLabel}记录</Button><Modal title={`${kindLabel}记录`} open={open} onCancel={() => setOpen(false)} width={600} footer={null}><div className="rd-job-recovery" data-testid={`${kind}-job-recovery`}>
    {!references.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`暂无${kindLabel}记录`} />}
    <FilterField label="处理记录">
    <Select
      data-testid={`${kind}-recent-jobs`}
      size="small"
      aria-label={`${kindLabel}最近任务`}
      value={activeId || undefined}
      placeholder="选择记录查看进度"
      loading={recovering}
      options={references.map((item) => ({
        value: item.jobId,
        label: `${item.label} · ${new Date(item.createdAt).toLocaleString('zh-CN', { hour12: false })}`,
      }))}
      onSelect={(id) => { onRecover(id, references.find((item) => item.jobId === id)?.label); setOpen(false) }}
    />
    </FilterField>
    <Collapse ghost items={[{ key: 'lookup', label: '按任务编号查找', children: <FilterField label="任务编号"><Input.Search
      data-testid={`${kind}-job-id`}
      size="small"
      aria-label={`${kindLabel}任务 ID`}
      value={manualId}
      placeholder="输入任务编号"
      enterButton={<span data-testid={`${kind}-job-recover`}>查看进度</span>}
      loading={recovering}
      onChange={(event) => setManualId(event.target.value)}
      onSearch={submitManual}
    /></FilterField> }]} />
    <Button data-testid={`${kind}-job-refresh`} size="small" aria-label={`刷新${kindLabel}任务`} icon={<ReloadOutlined />} disabled={!activeId || recovering} onClick={() => { onRecover(activeId); setOpen(false) }} />
  </div></Modal></>
}
