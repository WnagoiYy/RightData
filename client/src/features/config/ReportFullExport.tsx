import { useEffect, useRef, useState } from 'react'
import { App, Button } from 'antd'
import { stableOperation, settleOperation } from '../data/data-utils'
import { ExcelExportNotice, excelDownloadLimit } from '../data/ExcelExportNotice'
import type { DataJob, ExportJobReceipt } from '../data/types'
import { formatError } from './core'
import type { ConfigApi, ExecuteOptions } from './types'

const terminal = new Set(['succeeded', 'failed', 'canceled', 'expired'])
export function ReportFullExport({ api, resourceId, version, name, options }: { api: ConfigApi; resourceId: string; version: number; name: string; options: ExecuteOptions }) {
  const { notification } = App.useApp()
  const [job, setJob] = useState<DataJob>()
  const [submitting, setSubmitting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [revision, setRevision] = useState(0)
  const [retry, setRetry] = useState(0)
  const submittingRef = useRef(false)
  const noticeKey = `report-export-${resourceId}`
  useEffect(() => {
    if (!job || terminal.has(job.state)) return
    const controller = new AbortController()
    const query = job.canWait ? { waitMs: '1000' } : undefined
    const timer = window.setTimeout(() => {
      api.request<DataJob>(`/api/v1/jobs/${encodeURIComponent(job.id)}`, { query, signal: controller.signal }).then(data => { if (!controller.signal.aborted) setJob(data) }).catch(cause => {
        if (!controller.signal.aborted) notification.error({ key: noticeKey, title: '导出进度读取失败', description: formatError(cause), actions: <Button onClick={() => { setJob(current => current ? { ...current } : current); setRetry(value => value + 1) }}>重试</Button> })
      })
    }, query ? 0 : 1000)
    return () => { clearTimeout(timer); controller.abort() }
  }, [api, job, retry, notification, noticeKey])
  const submit = async () => {
    if (submittingRef.current || saving || (job && !terminal.has(job.state))) return
    if (!api.readDownload || !api.saveFile) { notification.error({ title: '当前客户端不支持 Excel 导出' }); return }
    const body = { clientMaxBytes: excelDownloadLimit, version, filters: options.filters, orderBy: options.orderBy, clearSort: options.orderBy?.length === 0 }
    const operation = stableOperation('report-export', { resourceId, ...body })
    submittingRef.current = true; setSubmitting(true)
    try {
      const result = await api.request<ExportJobReceipt>(`/api/v1/resources/${encodeURIComponent(resourceId)}/export-jobs`, { method: 'POST', body, idempotencyKey: operation.key })
      settleOperation(operation)
      setJob({ id: result.jobId, state: result.state, canWait: result.canWait, kind: 'export', datasetId: '', progress: {}, createdAt: '', updatedAt: '', expiresAt: '' })
      setRevision(value => value + 1)
    } catch (cause) { notification.error({ title: '导出创建失败', description: formatError(cause) }) }
    finally { submittingRef.current = false; setSubmitting(false) }
  }
  const cancel = async () => {
    if (!job) return
    try { await api.request(`/api/v1/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST' }); setRetry(value => value + 1) }
    catch (cause) { notification.error({ title: '取消失败', description: formatError(cause) }) }
  }
  const safeName = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').slice(0, 80) || '报表'
  return <><Button loading={submitting || saving || (!!job && !terminal.has(job.state))} onClick={() => void submit()}>导出</Button>{api.readDownload && api.saveFile && <ExcelExportNotice api={api as Required<Pick<ConfigApi, 'readDownload' | 'saveFile'>> & ConfigApi} job={job} revision={revision} name={name} fileName={`${safeName}.xlsx`} onBusy={setSaving} onCancel={() => void cancel()} noticeKey={noticeKey} />}</>
}
