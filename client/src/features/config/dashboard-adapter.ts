import type { Dashboard, DashboardWidget, DashboardWidgetResult } from './dashboard-types'
import type { DashboardBody, DashboardWidget as LegacyWidget, QueryResult, ResourcePolicy } from './types'
import { createDashboardWidget, dashboardDesignWidth } from './dashboard-utils'
import { dashboardWidgetRows, aggregateDashboardRows, mapDashboardWidgetParams } from './dashboard-model'
import type { Execute } from './resource-ui'
import { formatError } from './core'

export type DashboardDocument = Dashboard & ResourcePolicy & { editorVersion: 2 }

export function dashboardPreviewQueryKey(dashboard: DashboardDocument): string {
  const query = {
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
  // Object identity and JSON key order can change after saving without changing the query.
  return JSON.stringify(query, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
}

export async function queryDashboardWidgets(widgets: DashboardWidget[], params: Record<string, unknown>, execute: Execute): Promise<Record<string, DashboardWidgetResult>> {
  const shared = new Map<string, Promise<QueryResult>>()
  return Object.fromEntries(await Promise.all(widgets.filter(widget => widget.type !== 'text').map(async widget => {
    try {
      const values = widget.source ? params : mapDashboardWidgetParams(widget as unknown as LegacyWidget, params)
      const key = JSON.stringify([widget.source ? widget.id : widget.definitionId, values])
      let task = shared.get(key)
      if (!task) { task = execute(widget.source ? '' : widget.definitionId ?? '', values, widget.source ? { widgetId: widget.id } : undefined); shared.set(key, task) }
      return [widget.id, dashboardResult(widget, await task)] as const
    } catch (cause) { return [widget.id, { widgetId: widget.id, columns: [], rows: [], durationMs: 0, error: formatError(cause, '组件查询失败') }] as const }
  })))
}
export function dashboardDocument(value: Record<string, unknown>): DashboardDocument {
  const legacy = value as DashboardBody
  const deviceType = value.deviceType === 'tablet' || value.deviceType === 'mobile' ? value.deviceType : 'desktop'
  const widgets = (Array.isArray(value.widgets) ? value.widgets : []).map((raw: Record<string, unknown>, index: number) => {
    const widget = raw as unknown as DashboardWidget
    if (widget.layouts?.lg) return { ...widget, filterQuery: widget.filterQuery ?? { logic: 'and', rules: [] } }
    const old = raw as LegacyWidget
    const type = old.type === 'metric' ? 'kpi' : old.type
    const next: DashboardWidget = { ...createDashboardWidget(type, index), ...raw, type, dimension: old.categoryField ?? '', measure: old.valueField ?? '', aggregation: old.aggregation ?? 'none', valueFormat: old.valueFormat === 'number' ? 'decimal' : old.valueFormat === 'compact' ? 'auto' : old.valueFormat ?? 'auto', analysis: undefined, layouts: createDashboardWidget(type, index).layouts }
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
      for (const row of selected) { const key = String(row[category] ?? ''); groups.set(key, [...(groups.get(key) ?? []), row]) }
      rows = [...groups].map(([dimension, values]) => ({ dimension, value: aggregateDashboardRows(values, measure, old.aggregation) }))
    }
  }
  return { legacyResult: !widget.source && widget.definitionId ? result : undefined, widgetId: widget.id, columns: enriched.columns ?? result.fields.map(field => ({ name: field.name, label: widget.source?.fields.find(item => item.fieldName === field.name)?.labelName ?? field.name, type: field.type ?? '' })), rows, durationMs: enriched.durationMs ?? 0, categories: enriched.categories, series: enriched.series, panels: enriched.panels, meta: enriched.meta }
}

