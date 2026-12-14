import { useCallback, useEffect, useRef, useState } from 'react'
import { queryDashboardWidgets } from './dashboard-adapter'
import { dashboardWidgetPreload } from './DashboardWidgetView'
import type { DashboardWidget, DashboardWidgetResult } from './dashboard-types'
import type { Execute, MetricBatch } from './resource-ui'

type Query = {
  widgets: DashboardWidget[]
  params: Record<string, unknown>
  execute: Execute
  metricBatch?: MetricBatch
  initial: boolean
}

export function useDashboardQuery() {
  const [results, setResults] = useState<Record<string, DashboardWidgetResult>>({})
  const [loading, setLoading] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  const reset = useCallback(() => {
    pending.current?.abort()
    setLoading(false)
    setResults(current => Object.keys(current).length ? {} : current)
  }, [])

  const load = useCallback(async ({ widgets, params, execute, metricBatch, initial }: Query) => {
    pending.current?.abort()
    const request = new AbortController()
    pending.current = request
    const { signal } = request
    setLoading(true)

    // Only an empty board can show partial results. Refreshes replace the
    // previous snapshot atomically, even when individual queries finish early.
    const ready = initial ? new Map<string, DashboardWidgetResult>() : undefined
    let timer: number | undefined
    const onResult = ready && ((result: DashboardWidgetResult) => {
      ready.set(result.widgetId, result)
      // Give the first group one frame to arrive, then limit follow-up redraws.
      timer ??= window.setTimeout(() => {
        timer = undefined
        if (!signal.aborted) setResults(Object.fromEntries(ready))
      }, ready.size === 1 ? 16 : 100)
    })
    try {
      const [next] = await Promise.all([
        queryDashboardWidgets(widgets, params, execute, metricBatch, { signal, onResult }),
        dashboardWidgetPreload(widgets)?.(),
      ])
      if (!signal.aborted) setResults(next)
    } finally {
      window.clearTimeout(timer)
      if (pending.current === request) pending.current = null
      if (!signal.aborted) setLoading(false)
    }
  }, [])

  return { results, setResults, loading, load, reset }
}
