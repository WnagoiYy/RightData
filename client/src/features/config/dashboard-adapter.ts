import type { Dashboard, DashboardWidget, DashboardWidgetResult } from './dashboard-types'
import type { DashboardBody, DashboardWidget as LegacyWidget, QueryResult, ResourcePolicy } from './types'
import { createDashboardWidget, dashboardDesignWidth } from './dashboard-utils'
import { dashboardWidgetRows, aggregateDashboardRows, mapDashboardWidgetParams } from './dashboard-model'
import type { Execute, MetricBatch } from './resource-ui'
import { formatError } from './core'

export type DashboardDocument = Dashboard & ResourcePolicy & { editorVersion: 2 }

function previewQuery(dashboard: DashboardDocument) {
  return {
    definitionIds: dashboard.definitionIds,
    filters: dashboard.filters.map(({ key, type, required, defaultValue, options, mappings }) => ({ key, type, required, defaultValue, options, mappings })),
    widgets: dashboard.widgets.filter(widget => widget.type !== 'text').map(widget => {
      const legacy = widget as unknown as LegacyWidget & { orderBy?: unknown }
      const analysis = widget.analysis
      return {
        id: widget.id, type: analysis && ['bar', 'line', 'progress'].includes(widget.type) ? 'analysis' : widget.type,
        source: widget.source, definitionId: widget.definitionId,
        dimension: widget.dimension, measure: widget.measure, aggregation: widget.aggregation,
        limit: widget.limit, filterQuery: widget.filterQuery, orderBy: legacy.orderBy,
        categoryField: legacy.categoryField, valueField: legacy.valueField,
        sortField: legacy.sortField, sortDirection: legacy.sortDirection, parameterBindings: legacy.parameterBindings,
        // Marks are rendered locally; analysis calculations and reference series come from the query.
        analysis: analysis ? {
          version: analysis.version, encoding: analysis.encoding, shelves: analysis.shelves, time: analysis.time,
          calculation: analysis.calculation, sort: analysis.sort, reference: analysis.reference, ranking: analysis.ranking,
        } : undefined,
      }
    }),
  }
}

// Saving can reorder object keys without changing the query.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
}

export function dashboardPreviewQueryKey(dashboard: DashboardDocument): string {
  return canonical(previewQuery(dashboard))
}

// Edits preserve the references of unchanged sources, including wide schemas.
// Only compare changed query fields by value, using the same rules as the worksheet.
export function sameDashboardPreviewQuery(previous: DashboardDocument, next: DashboardDocument) {
  if (previous === next) return true
  const before = previewQuery(previous)
  const after = previewQuery(next)
  const same = (a: unknown, b: unknown) => a === b || canonical(a) === canonical(b)
  return before.widgets.length === after.widgets.length &&
    same(before.definitionIds, after.definitionIds) && same(before.filters, after.filters) &&
    before.widgets.every((widget, index) => {
      const other = after.widgets[index]
      return (Object.keys(widget) as (keyof typeof widget)[]).every(key => same(widget[key], other[key]))
    })
}

// Leave request slots for other users even on a dashboard with 100 widgets.
function dashboardQueue(signal?: AbortSignal) {
  const waiting: (() => void)[] = []
  let active = 0
  return async function schedule<T>(run: () => Promise<T>): Promise<T> {
    if (active < 8) active++
    else await new Promise<void>(resume => waiting.push(resume))
    try {
      // Native requests already sent may still complete. Do not submit stale queued work.
      signal?.throwIfAborted()
      return await run()
    }
    finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

function metricRequests(widgets: DashboardWidget[], params: Record<string, unknown>, schedule: ReturnType<typeof dashboardQueue>, batch?: MetricBatch) {
  const tasks = new Map<string, Promise<Record<string, QueryResult> | undefined>>()
  if (!batch || !Number.isInteger(batch.size) || batch.size < 2) return tasks
  const groups = new Map<string, string[]>()
  for (const widget of widgets) {
    const source = widget.source
    if (!source || widget.definitionId || widget.analysis || (widget.type !== 'kpi' && widget.type !== 'gauge') ||
      widget.aggregation === 'none' || (widget as DashboardWidget & { orderBy?: unknown[] }).orderBy?.length) continue
    const key = JSON.stringify([source.datasetId || source.connectionId, source.database, source.schema, source.table])
    const ids = groups.get(key)
    if (ids) ids.push(widget.id)
    else groups.set(key, [widget.id])
  }
  for (const ids of groups.values()) {
    for (let i = 0; i + 1 < ids.length; i += batch.size) {
      const part = ids.slice(i, i + batch.size)
      const pending = schedule(() => batch.execute(part, params)).catch((error: unknown) => {
        // Only retry individual widgets when the saved queries cannot be
        // combined. Never turn a cancellation or auth error into more calls.
        const code = (error as { code?: string } | null)?.code
        if (code === 'metric_batch_unavailable' || code === 'version_conflict') return undefined
        throw error
      })
      for (const id of part) tasks.set(id, pending)
    }
  }
  return tasks
}

type DashboardQueryOptions = {
  signal?: AbortSignal
  onResult?: (result: DashboardWidgetResult) => void
}

export async function queryDashboardWidgets(
  widgets: DashboardWidget[], params: Record<string, unknown>, execute: Execute, batch?: MetricBatch,
  { signal, onResult }: DashboardQueryOptions = {},
): Promise<Record<string, DashboardWidgetResult>> {
  const schedule = dashboardQueue(signal)
  const metrics = metricRequests(widgets, params, schedule, batch)
  const shared = new Map<string, Promise<QueryResult>>()
  const query = async (widget: DashboardWidget): Promise<DashboardWidgetResult> => {
    try {
      const pending = metrics.get(widget.id)
      if (pending) {
        const items = await pending
        signal?.throwIfAborted()
        if (items && Object.prototype.hasOwnProperty.call(items, widget.id)) return dashboardResult(widget, items[widget.id])
      }
      const values = widget.source ? params : mapDashboardWidgetParams(widget as unknown as LegacyWidget, params)
      const key = widget.source ? `widget:${widget.id}` : JSON.stringify([widget.definitionId, values])
      let task = shared.get(key)
      if (!task) {
        const options = widget.source ? { widgetId: widget.id } : undefined
        task = schedule(() => execute(widget.source ? '' : widget.definitionId ?? '', values, signal ? { ...options, signal } : options))
        shared.set(key, task)
      }
      const result = await task
      signal?.throwIfAborted()
      return dashboardResult(widget, result)
    } catch (cause) { return { widgetId: widget.id, columns: [], rows: [], durationMs: 0, error: formatError(cause, '组件查询失败') } }
  }
  return Object.fromEntries(await Promise.all(widgets.filter(widget => widget.type !== 'text').map(async widget => {
    const result = await query(widget)
    if (!signal?.aborted) onResult?.(result)
    return [widget.id, result] as const
  })))
}
export function dashboardDocument(value: Record<string, unknown>): DashboardDocument {
  const legacy = value as DashboardBody
  const deviceType = value.deviceType === 'tablet' || value.deviceType === 'mobile' ? value.deviceType : 'desktop'
  const widgets = (Array.isArray(value.widgets) ? value.widgets : []).map((raw: Record<string, unknown>, index: number) => {
    const widget = raw as unknown as DashboardWidget
    if (widget.layouts?.lg) return widget.filterQuery ? widget : { ...widget, filterQuery: { logic: 'and' as const, rules: [] } }
    const old = raw as LegacyWidget
    const type = old.type === 'metric' ? 'kpi' : old.type
    const defaults = createDashboardWidget(type, index)
    const next: DashboardWidget = { ...defaults, ...raw, type, dimension: old.categoryField ?? '', measure: old.valueField ?? '', aggregation: old.aggregation ?? 'none', valueFormat: old.valueFormat === 'number' ? 'decimal' : old.valueFormat === 'compact' ? 'auto' : old.valueFormat ?? 'auto', analysis: undefined, layouts: defaults.layouts }
    for (const [previous, current] of [['desktop', 'lg'], ['tablet', 'md'], ['mobile', 'sm']] as const) {
      const layout = old.layouts?.[previous]
      if (layout) next.layouts[current] = { x: layout.x, y: layout.y, w: layout.width, h: layout.height }
    }
    return next
  })
  return { id: '', name: '', description: '', refreshSeconds: 0, showHeader: false, showDuration: false, designHeight: 900, canvasColor: '#f4f7fb', canvasImage: '', filters: (legacy.parameters ?? []).map((parameter, index) => ({ ...parameter, type: parameter.type, id: `filter-${index}`, options: parameter.options ?? [], required: !!parameter.required, mappings: [] })), theme: 'light', version: 0, createdBy: '', updatedBy: '', createdAt: '', updatedAt: '', ...value, enabled: value.enabled === true, definitionIds: legacy.definitionIds ?? [], editorVersion: 2, widgets, deviceType, designWidth: dashboardDesignWidth(deviceType) } as DashboardDocument
}

export function dashboardResult(widget: DashboardWidget, result: QueryResult): DashboardWidgetResult {
  const enriched = result as QueryResult & Partial<DashboardWidgetResult>
  let rows = result.rows
  if (!widget.source && widget.definitionId && widget.type !== 'table') {
    const old = widget as unknown as LegacyWidget
    if (widget.type === 'kpi' || widget.type === 'gauge') rows = [{ value: aggregateDashboardRows(result.rows, old.valueField || result.fields[0]?.name, old.aggregation) }]
    else {
      const selected = dashboardWidgetRows(old, result)
      const category = old.categoryField || result.fields[0]?.name
      const measure = old.valueField || result.fields[1]?.name
      const groups = new Map<string, Record<string, unknown>[]>()
      for (const row of selected) {
        const key = String(row[category] ?? '')
        const group = groups.get(key)
        if (group) group.push(row)
        else groups.set(key, [row])
      }
      rows = [...groups].map(([dimension, values]) => ({ dimension, value: aggregateDashboardRows(values, measure, old.aggregation) }))
    }
  }
  return { legacyResult: !widget.source && widget.definitionId ? result : undefined, widgetId: widget.id, columns: enriched.columns ?? result.fields.map(field => ({ name: field.name, label: widget.source?.fields.find(item => item.fieldName === field.name)?.labelName ?? field.name, type: field.type ?? '' })), rows, durationMs: enriched.durationMs ?? 0, categories: enriched.categories, series: enriched.series, panels: enriched.panels, meta: enriched.meta }
}

