import { createExportStamp, saveStamped } from '../data/export-stamp'
import { App, Button, Progress } from 'antd'
import { useEffect, useId, useRef } from 'react'
import { errorMessage, jobStateText, parseJobProgress } from './data-utils'
import type { DataApi, DataJob } from './types'

export const excelDownloadLimit = 64 * 1024 * 1024

export function ExcelExportNotice({ api, job, revision, name, fileName, onBusy, onCancel, onSettled, noticeKey }: {
  api: Pick<DataApi, 'readDownload' | 'saveFile' | 'recordExportEvent'>
  job?: DataJob | null
  revision: number
  name: string
  fileName: string
  onBusy: (busy: boolean) => void
  onCancel?: () => void
  onSettled?: (jobId: string) => void
  noticeKey?: string
}) {
  const { notification } = App.useApp()
  const generatedKey = useId()
  const key = noticeKey || generatedKey
  const handled = useRef(new Set<string>())
  const current = useRef('')
  current.current = job && revision > 0 ? `${job.id}:${revision}` : ''
  const mounted = useRef(true)
  const finished = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (!finished.current) notification.destroy(key)
    }
  }, [notification, key])
  useEffect(() => {
    if (!job || revision <= 0) { notification.destroy(key); return }
    const attempt = `${job.id}:${revision}`
    const description = <div data-testid="export-job-status" data-job-id={job.id} data-state={job.state}>{name} · <span>{jobStateText(job.state)}</span>{!['succeeded', 'failed', 'canceled', 'expired'].includes(job.state) && <Progress size="small" percent={parseJobProgress(job.progress).percent} />}</div>
    if (!['succeeded', 'failed', 'canceled', 'expired'].includes(job.state)) {
      notification.open({ key, title: '正在导出 Excel', description, duration: 0, actions: onCancel ? <Button size="small" onClick={onCancel}>取消导出</Button> : undefined })
      return
    }
    if (handled.current.has(attempt)) return
    handled.current.add(attempt)
    if (job.state !== 'succeeded') {
      notification[job.state === 'failed' ? 'error' : 'info']({ key, title: job.state === 'failed' ? '导出失败' : jobStateText(job.state), description: job.error || description, duration: 5 })
      finished.current = !!onSettled
      onSettled?.(job.id)
      return
    }
    onBusy(true)
    notification.open({ key, title: '正在保存 Excel', description, duration: 0 })
    void (async () => {
      let outcome: 'success' | 'failed' | 'canceled' = 'success'
      try {
        const bytes = await api.readDownload(`/api/v1/jobs/${encodeURIComponent(job.id)}/download`, excelDownloadLimit)
        const { workbookBytes } = await import('./export-runtime')
        const stamp = createExportStamp(name)
        const workbook = await workbookBytes(bytes, name, stamp)
        if (onSettled && !mounted.current) return
        await saveStamped(stamp, () => api.saveFile(fileName, workbook), () => notification.warning({ title: '导出编号同步失败' }))
        if (current.current === attempt) notification.success({ key, title: 'Excel 已保存', description, duration: 5 })
      } catch (error) {
        outcome = typeof error === 'object' && error && 'code' in error && error.code === 'canceled' ? 'canceled' : 'failed'
        if (current.current === attempt) notification[outcome === 'canceled' ? 'info' : 'error']({ key, title: outcome === 'canceled' ? '已取消保存' : '导出失败', description: outcome === 'failed' ? errorMessage(error) : undefined, duration: 5 })
      } finally {
        if (!onSettled || mounted.current) {
          try { await api.recordExportEvent?.(job.id, outcome) } catch { notification.warning({ title: '导出结果记录失败' }) }
          finished.current = !!onSettled
          onSettled?.(job.id)
        }
        onBusy(false)
      }
    })()
  }, [api, job, revision, name, fileName, notification, key, onBusy, onCancel, onSettled])
  return null
}
