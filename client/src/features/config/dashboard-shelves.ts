import type { DashboardShelfField, DashboardShelves, DashboardWidget } from './dashboard-types'
import type { ReportField } from './types'

export type DashboardShelf = 'columns' | 'rows' | 'color'
export const isNumericDashboardField = (field: ReportField) => /INT|DECIMAL|NUMERIC|REAL|DOUBLE|FLOAT/i.test(field.dataType)
export const metricNames = { count: '计数', sum: '求和', avg: '平均', min: '最小', max: '最大' }
const defaultMetricId = 'metric-default'

export function dashboardShelves(widget: DashboardWidget): DashboardShelves {
  const a = widget.analysis
  if (!a) return { columns: [], rows: [] }
  if (a.shelves) return a.shelves
  const axis: DashboardShelfField[] = a.encoding.axis.field ? [{ id: 'dimension-default', role: 'dimension', ...a.encoding.axis, aggregation: 'count', label: '' }] : []
  const metric: DashboardShelfField[] = a.encoding.axis.field || a.encoding.metric.field ? [{ id: defaultMetricId, role: 'metric', ...a.encoding.metric, transform: 'value', grain: 'day' }] : []
  return widget.type === 'progress' || widget.transposeAxes ? { columns: metric, rows: axis } : { columns: axis, rows: metric }
}

export function dashboardShelfPlans(shelves: DashboardShelves) {
  const dimensions = [...shelves.columns, ...shelves.rows].filter(item => item.role === 'dimension')
  return (['columns', 'rows'] as const).flatMap(shelf => shelves[shelf].filter(item => item.role === 'metric').map(metric => {
    const other = shelf === 'columns' ? 'rows' : 'columns'
    const axis = shelves[other].filter(item => item.role === 'dimension').slice(-1)[0] ?? dimensions[dimensions.length - 1]
    return { shelf, metric, axis }
  }))
}

export function withDashboardShelves(widget: DashboardWidget, shelves: DashboardShelves): Partial<DashboardWidget> {
  if (widget.analysis?.version !== 2) return {}
  const a = structuredClone(widget.analysis)
  a.shelves = shelves
  const plan = dashboardShelfPlans(shelves)[0]
  a.encoding.axis = plan?.axis ? { field: plan.axis.field, transform: plan.axis.transform, grain: plan.axis.grain } : { field: '', transform: 'value', grain: 'day' }
  a.encoding.metric = plan ? { field: plan.metric.field, aggregation: plan.metric.aggregation, label: plan.metric.label } : { field: '', aggregation: 'count', label: '' }
  if (plan?.axis && plan.axis.transform !== 'value') a.time.field = plan.axis.field
  else if (!a.time.field) a.time.field = [...shelves.columns, ...shelves.rows].find(item => item.role === 'dimension' && item.transform !== 'value')?.field ?? ''
  const plans = dashboardShelfPlans(shelves)
  if (a.calculation.type === 'runningTotal' && plans.some(item => !item.axis || item.axis.transform === 'value' || !['sum', 'count'].includes(item.metric.aggregation))) a.calculation = { type: 'none', reset: 'none' }
  if (a.reference.type === 'moving' && plans.some(item => !item.axis || item.axis.transform === 'value')) a.reference.type = 'none'
  return { analysis: a, transposeAxes: plan?.shelf === 'columns' }
}

export function assignDashboardField(widget: DashboardWidget, field: ReportField | null, shelf: DashboardShelf, role?: 'axis' | 'metric', index?: number): Partial<DashboardWidget> {
  if (widget.analysis?.version !== 2) return {}
  if (shelf === 'color') {
    const a = structuredClone(widget.analysis)
    a.encoding.series = { ...a.encoding.series, field: field?.fieldName ?? '', transform: 'value', values: [] }
    a.sort.series = 0
    a.reference.series = 0
    return { analysis: a }
  }
  const shelves = structuredClone(dashboardShelves(widget))
  const metric = role ? role === 'metric' : !field || isNumericDashboardField(field)
  const item: DashboardShelfField = {
    id: crypto.randomUUID(), role: metric ? 'metric' : 'dimension', field: field?.fieldName ?? '',
    transform: !metric && field && /DATE|TIME/i.test(field.dataType) ? 'date' : 'value', grain: 'day',
    aggregation: field && isNumericDashboardField(field) ? 'sum' : 'count', label: '',
  }
  shelves[shelf].splice(index ?? shelves[shelf].length, 0, item)
  return withDashboardShelves(widget, shelves)
}

export function moveDashboardField(widget: DashboardWidget, id: string, shelf: 'columns' | 'rows', index: number): Partial<DashboardWidget> {
  const shelves = structuredClone(dashboardShelves(widget))
  const from = shelves.columns.some(item => item.id === id) ? 'columns' : 'rows'
  const previous = shelves[from].findIndex(item => item.id === id)
  if (previous < 0) return {}
  const [item] = shelves[from].splice(previous, 1)
  const position = from === shelf && previous < index ? index - 1 : index
  shelves[shelf].splice(Math.max(0, Math.min(position, shelves[shelf].length)), 0, item)
  return withDashboardShelves(widget, shelves)
}

export function updateDashboardField(widget: DashboardWidget, id: string, patch: Partial<DashboardShelfField>): Partial<DashboardWidget> {
  const shelves = structuredClone(dashboardShelves(widget))
  for (const shelf of ['columns', 'rows'] as const) shelves[shelf] = shelves[shelf].map(item => item.id === id ? { ...item, ...patch, id } : item)
  return withDashboardShelves(widget, shelves)
}

export function removeDashboardField(widget: DashboardWidget, id: string): Partial<DashboardWidget> {
  const shelves = structuredClone(dashboardShelves(widget))
  for (const shelf of ['columns', 'rows'] as const) shelves[shelf] = shelves[shelf].filter(item => item.id !== id)
  return withDashboardShelves(widget, shelves)
}

export function swapDashboardShelves(widget: DashboardWidget): Partial<DashboardWidget> {
  const shelves = dashboardShelves(widget)
  return withDashboardShelves(widget, { columns: shelves.rows, rows: shelves.columns })
}

