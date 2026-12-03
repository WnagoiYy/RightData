import { App } from 'antd'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import type { DataJob } from './types'

const terminalStates = new Set(['succeeded', 'failed', 'canceled', 'expired'])

export function JobNotice({ job, revision, busy = false, children }: {
  job: DataJob
  revision: number
  busy?: boolean
  children: ReactNode
}) {
  const { notification } = App.useApp()
  const dismissed = useRef('')
  const generation = useRef(0)
  const owner = useId()
  const key = `job-notice:${owner}`
  const revisionKey = `${job.id}:${revision}`
  const terminal = terminalStates.has(job.state)

  useEffect(() => {
    if (revision <= 0 || dismissed.current === revisionKey) return
    const version = ++generation.current
    notification.open({
      key, description: children, className: 'rd-job-notice', role: 'status',
      placement: 'bottomRight', duration: terminal && !busy ? 12 : 0,
      closable: { 'aria-label': '关闭任务提示' },
      onClose: () => { if (version === generation.current) dismissed.current = revisionKey },
    })
  }, [notification, key, revisionKey, revision, terminal, busy, children])
  useEffect(() => () => { generation.current++; notification.destroy(key) }, [notification, key])
  return null
}
