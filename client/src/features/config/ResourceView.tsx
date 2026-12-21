import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Skeleton, Tag } from 'antd'
import { Failure } from '../../components/Feedback'
import { useAgentPage } from '../agent/page-actions'
import type { AppliedReport, ReportDrill } from '../agent/activity'
import { usePageVisible } from '../../lib/page-visibility'
import { formatError, isAccessRevoked, resourceExecutePath, resourcePath } from './core'
import { ResourceRenderer } from './ResourceRenderer'
import type { ExecuteOptions, QueryResult, ReportBody, ResourceFilter, ResourceViewProps, SharedConfig } from './types'

type ResourceFrame = {
  resourceId: string; params: Record<string, unknown>; filters?: ResourceFilter[]
  orderBy?: ExecuteOptions['orderBy']
  analysis?: { key: string; label: string; filters: ResourceFilter[]; orderBy?: ExecuteOptions['orderBy'] }
}
const MAX_DRILL_DEPTH = 8

export function ResourceView({ api, resourceId, permissions, params: controlledParams, onParamsChange, onBack, className, agentRoute }: ResourceViewProps) {
  const [stack, setStack] = useState<ResourceFrame[]>(() => [{ resourceId, params: controlledParams ?? {} }])
  const [resource, setResource] = useState<SharedConfig>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const loadSequence = useRef(0)
  const executionController = useRef(new AbortController())
  const reportExecution = useRef(0)
  const appliedReport = useRef<{ frame: string; report: AppliedReport } | undefined>(undefined)
  const legacyParamsAtQuery = useRef('')
  const active = usePageVisible()
  const current = stack[stack.length - 1]
  const currentResourceId = current?.resourceId ?? resourceId
  const frame = current?.analysis?.key ?? `${currentResourceId}:${stack.length}`
  const activeFrame = useRef(frame)
  activeFrame.current = frame
  const rootControlled = stack.length === 1 && controlledParams !== undefined
  const params = rootControlled ? controlledParams : (current?.params ?? {})
  const paramsKey = JSON.stringify(params)

  useEffect(() => {
    setStack([{ resourceId, params: controlledParams ?? {} }])
  }, [resourceId])

  const changeParams = (next: Record<string, unknown>) => {
    setStack((items) => items.map((item, index) => index === items.length - 1 ? { ...item, params: next } : item))
    if (stack.length === 1) onParamsChange?.(next)
  }

  const load = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++loadSequence.current
    reportExecution.current++
    appliedReport.current = undefined
    setResource(undefined); setLoading(true); setError('')
    try {
      const next = await api.request<SharedConfig>(resourcePath(currentResourceId), { signal })
      if (sequence === loadSequence.current) setResource(next)
    } catch (cause) {
      if (sequence === loadSequence.current && !(cause instanceof DOMException && cause.name === 'AbortError')) setError(formatError(cause, '资源加载失败'))
    } finally {
      if (sequence === loadSequence.current) setLoading(false)
    }
  }, [api, currentResourceId])

  useEffect(() => {
    const controller = new AbortController()
    executionController.current = new AbortController()
    queueMicrotask(() => { if (!controller.signal.aborted) void load(controller.signal) })
    return () => { controller.abort(); executionController.current.abort(); loadSequence.current++; reportExecution.current++; appliedReport.current = undefined }
  }, [load])

  const execute = useCallback(async (definitionId: string, values: Record<string, unknown>, options?: ExecuteOptions) => {
    const requestResourceId = currentResourceId
    if (activeFrame.current !== frame) throw new DOMException('已离开此资源', 'AbortError')
    const { signal, ...query } = options ?? {}
    const body = { definitionId: definitionId || undefined, params: values, ...query }
    const frameSignal = executionController.current.signal
    const combined = signal ? new AbortController() : undefined
    const abort = () => combined?.abort()
    if (combined) {
      if (signal?.aborted || frameSignal.aborted) abort()
      else {
        signal?.addEventListener('abort', abort, { once: true })
        frameSignal.addEventListener('abort', abort, { once: true })
      }
    }
    const report = !options?.optionField && resource?.id === requestResourceId && resource.kind === 'report' ? resource : undefined
    const sequence = report ? ++reportExecution.current : 0
    if (report) {
      appliedReport.current = undefined
      if (definitionId) legacyParamsAtQuery.current = paramsKey
    }
    try {
      const result = await api.request<QueryResult>(resourceExecutePath(requestResourceId), { method: 'POST', body, signal: combined?.signal ?? frameSignal })
      if (report && activeFrame.current === frame && sequence === reportExecution.current) {
        appliedReport.current = {
          frame,
          report: {
            resourceId: report.id, version: report.version,
            query: structuredClone({ definitionId: body.definitionId, params: body.params, filters: body.filters, orderBy: body.orderBy }),
          },
        }
      }
      return result
    } catch (cause) {
      if (activeFrame.current === frame && isAccessRevoked(cause)) { setResource(undefined); setError(formatError(cause, '当前会话或资源权限已失效')) }
      throw cause
    } finally {
      if (combined) {
        signal?.removeEventListener('abort', abort)
        frameSignal.removeEventListener('abort', abort)
      }
    }
  }, [api, currentResourceId, resource, paramsKey, frame])

  const metricBatch = resource?.kind === 'dashboard' && resource.metricBatchSize ? {
    size: resource.metricBatchSize,
    execute: async (widgetIds: string[], values: Record<string, unknown>) => {
      if (activeFrame.current !== frame) throw new DOMException('已离开此资源', 'AbortError')
      try {
        const result = await api.request<{ items: Record<string, QueryResult> }>(`${resourcePath(currentResourceId)}/metrics`, {
          method: 'POST', body: { version: resource.version, widgetIds, params: values }, signal: executionController.current.signal,
        })
        return result.items
      } catch (cause) {
        if (activeFrame.current === frame && isAccessRevoked(cause)) { setResource(undefined); setError(formatError(cause, '当前会话或资源权限已失效')) }
        throw cause
      }
    },
  } : undefined

  useAgentPage(agentRoute ?? '', active && agentRoute && resource?.kind === 'report' && resource.id === currentResourceId ? {
    snapshot: () => {
      const applied = appliedReport.current?.frame === frame ? appliedReport.current.report : undefined
      const matches = applied?.resourceId === resource.id && applied.version === resource.version
        && (!applied.query.definitionId || legacyParamsAtQuery.current === paramsKey)
      return { report: { name: resource.name, applied: matches ? applied : undefined } }
    },
    apply: (name, args) => {
      if (name !== 'drill_analysis_result') return { ok: false, message: '当前页面不支持该操作' }
      const { applied, field, value } = args as ReportDrill
      const body = resource.body as ReportBody
      if (!body.source || applied.resourceId !== resource.id || applied.version !== resource.version || applied.query.definitionId) {
        return { ok: false, message: '报表或版本已变更，请在当前报表重新分析' }
      }
      const column = body.fields?.find(item => item.fieldName === field && item.isShow && item.searchType && item.searchType !== '无')
      if (!column || body.canSearch === false) return { ok: false, message: '该报表字段未开放筛选' }
      const filter: ResourceFilter = value === null ? { field, op: 'is_null' } : { field, op: 'eq', value }
      const analysis = { key: crypto.randomUUID(), label: `${column.labelName || field} · ${value ?? '空值'}`,
        filters: [...(applied.query.filters ?? []), filter], orderBy: applied.query.orderBy }
      const previous = appliedReport.current?.frame === frame ? appliedReport.current.report.query : undefined
      setStack(items => {
        const parent = items[items.length - 1]
        const base = items.slice(0, -1)
        if (!parent.analysis) base.push(previous ? { ...parent, filters: previous.filters, orderBy: previous.orderBy } : parent)
        return [...base.slice(-(MAX_DRILL_DEPTH - 1)), { resourceId: resource.id, params: {}, analysis }]
      })
      return { ok: true }
    },
  } : undefined)

  const drill = (targetResourceId: string, targetParams: Record<string, unknown>, filters?: ResourceFilter[]) => {
    if (!targetResourceId) return
    setStack((items) => [...items.slice(Math.max(0, items.length - MAX_DRILL_DEPTH + 1)), { resourceId: targetResourceId, params: targetParams, filters }])
  }
  const back = () => {
    if (stack.length > 1) setStack((items) => items.slice(0, -1))
    else onBack?.()
  }
  const showBack = stack.length > 1 || !!onBack

  if (loading) return <div className={`rd-resource-view rd-config-loading${className ? ` ${className}` : ''}`}><Skeleton active /></div>
  if (error || !resource) return <>{showBack ? <Button onClick={back}>返回</Button> : null}<Failure error={error || '资源不存在'} retry={() => void load()} /></>
  return <section className={`rd-resource-view${resource.kind === 'report' ? ' rd-report-view' : ''}${className ? ` ${className}` : ''}`}>
    {showBack ? <div className="rd-resource-back"><Button type="text" onClick={back}>返回</Button><span>{resource.name}</span>{current?.analysis && <Tag>{current.analysis.label}</Tag>}</div> : null}
    <ResourceRenderer key={frame} resource={resource} params={params} initialFilters={current?.filters} analysisFilters={current?.analysis?.filters} initialOrderBy={current?.analysis?.orderBy ?? current?.orderBy} onParamsChange={changeParams} execute={execute} metricBatch={metricBatch} api={api} permissions={permissions} preview={false} onDrill={drill} />
  </section>
}

export default ResourceView

