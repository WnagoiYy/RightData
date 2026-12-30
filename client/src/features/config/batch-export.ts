import { createExportStamp, saveStamped } from '../data/export-stamp'
import { api, errorMessage } from '../../lib/api'
import { excelDownloadLimit } from '../data/ExcelExportNotice'
import { stableOperation, settleOperation } from '../data/data-utils'
import type { DataJob, ExportJobReceipt } from '../data/types'
import type { ExportSheet } from '../data/export-utils'
import { mappedQueryParams } from './ReportRenderer'
import { reportExportAvailability, reportExportColumns, exportCell } from './report-export'
import type { QueryResult, ReportBody, SharedConfig, ResourceFilter } from './types'
import { resourcePath } from './core'

export type BatchItem = { id: string; name: string; version: number; filters: ResourceFilter[]; parameters?: Record<string, unknown> }

async function definitionSheet(item: BatchItem, maxRows: number, signal: AbortSignal): Promise<ExportSheet> {
  const path = resourcePath(item.id)
  const { body, version } = await api.request<SharedConfig<ReportBody>>(path, { signal })
  const definitionId = body.primaryDefinitionId || body.definitionIds?.[0]
  if (!definitionId || body.source || version !== item.version || body.canDownload === false) throw new Error('报表配置已变化，请重新选择')
  const params = mappedQueryParams(item.parameters ?? {}, body.parameterBindings)
  const data = await api.request<QueryResult>(path + '/execute', { method: 'POST', body: { definitionId, params }, signal })
  const availability = reportExportAvailability(data)
  if (!availability.available) throw new Error(availability.message)
  const columns = reportExportColumns(data, body.columns)
  if (!columns.length) throw new Error('报表没有可导出的显示列')
  return { name: item.name, cells: [
    columns.map(c => c.title || c.key),
    ...data.rows.slice(0, maxRows).map(row => columns.map(c => exportCell(row[c.key]))),
  ] }
}

async function download(item: BatchItem, maxRows: number, signal: AbortSignal, jobs: string[]) {
  const body = { version: item.version, filters: item.filters, maxRows, clientMaxBytes: excelDownloadLimit }
  const operation = stableOperation('batch-export', { resourceId: item.id, ...body })
  const receipt = await api.request<ExportJobReceipt>(resourcePath(item.id) + '/export-jobs', {
    method: 'POST', body, idempotencyKey: operation.key,
  })
  settleOperation(operation)
  const path = '/api/v1/jobs/' + encodeURIComponent(receipt.jobId)
  jobs.push(receipt.jobId)
  let state = receipt.state
  let wait = receipt.canWait
  try {
    while (state !== 'succeeded') {
      signal.throwIfAborted()
      if (!wait && state !== 'failed' && state !== 'expired' && state !== 'canceled') await new Promise(resolve => setTimeout(resolve, 850))
      signal.throwIfAborted()
      const job = await api.request<DataJob>(path, { signal, query: wait ? { waitMs: '1000' } : undefined })
      wait = false
      state = job.state
      if (state === 'failed' || state === 'expired' || state === 'canceled') throw new Error(job.error || '导出任务未完成')
    }
    signal.throwIfAborted()
    return await api.readDownload(path + '/download', excelDownloadLimit)
  } finally {
    if (signal.aborted && (state === 'queued' || state === 'running')) {
      await api.request(path + '/cancel', { method: 'POST' }).catch(() => undefined)
    }
  }
}

export async function exportBatch(items: BatchItem[], maxRows: number, signal: AbortSignal,
  progress: (text: string, cancelable: boolean) => void, onRecordError: () => void) {
  const jobs: string[] = []
  const sheets: ExportSheet[] = []
  let outcome: 'success' | 'failed' | 'canceled' = 'failed'
  try {
    for (const item of items) {
      signal.throwIfAborted()
      progress(`${sheets.length + 1}/${items.length} · ${item.name}`, true)
      try {
        sheets.push(item.parameters ? await definitionSheet(item, maxRows, signal)
          : { name: item.name, bytes: await download(item, maxRows, signal, jobs) })
      } catch (error) {
        throw new Error(item.name + '：' + errorMessage(error))
      }
    }
    signal.throwIfAborted()
    progress('正在合并工作表', true)
    const { batchWorkbookBytes } = await import('../data/export-runtime')
    const stamp = createExportStamp(items.map(item => item.name).join('、'))
    const bytes = await batchWorkbookBytes(sheets, maxRows, stamp, signal)
    signal.throwIfAborted()
    progress('正在保存 Excel', false)
    await saveStamped(stamp, () => api.saveFile('批量导出.xlsx', bytes), onRecordError)
    outcome = 'success'
    return outcome
  } catch (error) {
    if (signal.aborted || (error as { code?: string })?.code === 'canceled') {
      outcome = 'canceled'
      return outcome
    }
    throw error
  } finally {
    const records = await Promise.allSettled(jobs.map(id => api.recordExportEvent(id, outcome)))
    if (records.some(r => r.status === 'rejected')) onRecordError()
  }
}
