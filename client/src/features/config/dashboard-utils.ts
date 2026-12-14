import type { Layout, ResponsiveLayouts } from 'react-grid-layout'
import { createId } from './core'
const createUuid = () => createId('widget')
import type {
  DashboardAnalysis,
  DashboardBreakpoint,
  DashboardDeviceType,
  DashboardFilter,
  DashboardFilterRequest,
  DashboardValueFormat,
  DashboardWidget,
  DashboardWidgetType,
} from './dashboard-types'

export const DASHBOARD_BREAKPOINTS = { lg: 1180, md: 760, sm: 0 } as const
export const DASHBOARD_COLS = { lg: 12, md: 8, sm: 4 } as const

export const MIN_READABLE_DASHBOARD_SCALE = 0.75

const DASHBOARD_ROW_HEIGHT = 46
const DASHBOARD_ROW_GAP = 10
const DASHBOARD_CANVAS_PADDING = 10
const DASHBOARD_CANVAS_BOTTOM_SPACE = 20
export const MIN_DASHBOARD_HEIGHT = 900
export const DASHBOARD_DESIGN_WIDTHS: Record<DashboardDeviceType, number> = { desktop: 1600, tablet: 800, mobile: 390 }

export function dashboardDesignWidth(deviceType: DashboardDeviceType): number {
  return DASHBOARD_DESIGN_WIDTHS[deviceType] ?? DASHBOARD_DESIGN_WIDTHS.desktop
}

export function dashboardBreakpoint(deviceType: DashboardDeviceType): DashboardBreakpoint {
  if (deviceType === 'mobile') return 'sm'
  if (deviceType === 'tablet') return 'md'
  return 'lg'
}

export function normalizeDashboardDeviceType(deviceType?: string): DashboardDeviceType {
  if (deviceType === 'mobile' || deviceType === 'tablet') return deviceType
  return 'desktop'
}

export function normalizeDashboardLayouts(widgets: DashboardWidget[], deviceType: DashboardDeviceType): DashboardWidget[] {
  if (widgets.length === 0) return widgets
  const isLegacySingleColumn = deviceType === 'mobile' && widgets.every((widget) => {
    const layout = widget.layouts.sm
    return layout?.x === 0 && layout.w === 1 && layout.maxW === undefined
  })
  return widgets.map((widget) => {
    const layouts = widget.type === 'kpi'
      ? {
          ...widget.layouts,
          lg: { ...widget.layouts.lg, minW: 1, minH: 1, maxW: 4 },
          md: { ...widget.layouts.md, minW: 1, minH: 1, maxW: 4 },
          sm: { ...widget.layouts.sm, minW: 1, minH: 1, maxW: 4 },
        }
      : widget.layouts
    return {
      ...widget,
      layouts: isLegacySingleColumn
        ? { ...layouts, sm: { ...layouts.sm, x: 0, w: 4, minW: 1, maxW: 4 } }
        : layouts,
    }
  })
}

export function dashboardAutoHeight(widgets: DashboardWidget[], breakpoint: DashboardBreakpoint = 'lg'): number {
  const bottomRow = widgets.reduce((maximum, widget) => {
    const layout = widget.layouts[breakpoint] ?? widget.layouts.lg ?? widget.layouts.sm
    if (!layout) return maximum
    return Math.max(maximum, layout.y + layout.h)
  }, 0)
  if (!bottomRow) return MIN_DASHBOARD_HEIGHT
  const contentHeight = bottomRow * DASHBOARD_ROW_HEIGHT
    + Math.max(0, bottomRow - 1) * DASHBOARD_ROW_GAP
    + DASHBOARD_CANVAS_PADDING * 2
    + DASHBOARD_CANVAS_BOTTOM_SPACE
  return Math.max(MIN_DASHBOARD_HEIGHT, Math.ceil(contentHeight / 20) * 20)
}

export function dashboardCanvasScale(
  availableWidth: number,
  designWidth: number,
  minimumScale = MIN_READABLE_DASHBOARD_SCALE,
): number {
  if (!Number.isFinite(availableWidth) || !Number.isFinite(designWidth) || availableWidth <= 0 || designWidth <= 0) return 1
  const readableFloor = Number.isFinite(minimumScale) ? Math.min(1, Math.max(0.2, minimumScale)) : MIN_READABLE_DASHBOARD_SCALE
  return Math.min(1, Math.max(readableFloor, availableWidth / designWidth))
}

export function dashboardFitWidthScale(availableWidth: number, designWidth: number): number {
  if (!Number.isFinite(availableWidth) || !Number.isFinite(designWidth) || availableWidth <= 0 || designWidth <= 0) return 1
  return Math.min(4, Math.max(0.2, availableWidth / designWidth))
}

export const widgetCatalog: Array<{
  type: DashboardWidgetType
  name: string
  description: string
  size: [number, number]
}> = [
  { type: 'kpi', name: '指标卡', description: '突出展示单个核心指标', size: [2, 2] },
  { type: 'bar', name: '柱状图', description: '分类数据横向比较', size: [6, 5] },
  { type: 'line', name: '折线图', description: '展示时间或序列趋势', size: [6, 5] },
  { type: 'pie', name: '饼图', description: '展示分类占比构成', size: [5, 5] },
  { type: 'gauge', name: '仪表盘', description: '展示目标或完成水平', size: [4, 4] },
  { type: 'progress', name: '进度排行', description: '按分类展示进度排名', size: [5, 3] },
  { type: 'table', name: '明细表格', description: '展示数据表字段与明细', size: [12, 6] },
  { type: 'text', name: '文本说明', description: '标题、说明和口径备注', size: [6, 3] },
]

export function dashboardWidgetInitialSize(type: DashboardWidgetType, deviceType: DashboardDeviceType): { w: number; h: number } {
  const definition = widgetCatalog.find((item) => item.type === type) ?? widgetCatalog[0]
  if (deviceType === 'mobile') return { w: type === 'kpi' ? 2 : 4, h: definition.size[1] }
  if (deviceType === 'tablet') return { w: Math.min(definition.size[0], DASHBOARD_COLS.md), h: definition.size[1] }
  return { w: definition.size[0], h: definition.size[1] }
}

function defaultLayouts(index: number, width: number, height: number): DashboardWidget['layouts'] {
  const lgX = (index * 3) % 12
  const lgY = Math.floor(index / 4) * height
  const mdWidth = Math.min(width, 8)
  return {
    lg: { x: Math.min(lgX, 12 - width), y: lgY, w: width, h: height, minW: Math.min(2, width), minH: 2 },
    md: { x: 0, y: index * height, w: mdWidth, h: height, minW: Math.min(2, mdWidth), minH: 2 },
    sm: { x: 0, y: index * height, w: 4, h: height, minW: 1, maxW: 4, minH: 2 },
  }
}

export function createDashboardWidget(type: DashboardWidgetType, index: number): DashboardWidget {
  const definition = widgetCatalog.find((item) => item.type === type) ?? widgetCatalog[0]
  return {
    id: `w_${createUuid().replace(/-/g, '')}`,
    type,
    title: definition.name,
    hideTitle: type === 'kpi',
    metricLabel: '',
    metricLabelPosition: 'below',
    helpText: '',
    reportId: '',
    analysis: ['bar', 'line', 'progress'].includes(type) ? createDashboardAnalysis() : undefined,
    dimension: '',
    measure: '',
    aggregation: 'count',
    limit: type === 'table' ? 100 : 20,
    valueFormat: 'auto',
    columnFormats: {},
    columnWidths: {},
    gaugeMax: 100,
    color: '#2563eb',
    showLegend: true,
    legendPosition: ['bar', 'line'].includes(type) ? 'top' : 'bottom',
    text: '',
    textTransparent: false,
    textFontSize: 24,
    textColor: '#334155',
    textHorizontalAlign: 'left',
    textVerticalAlign: 'top',
    filterQuery: { logic: 'and', rules: [] },
    layouts: (() => {
      const layouts = defaultLayouts(index, definition.size[0], definition.size[1])
      if (type === 'kpi') {
        layouts.lg.minW = 1
        layouts.lg.minH = 1
        layouts.lg.maxW = 4
        layouts.md.minW = 1
        layouts.md.minH = 1
        layouts.md.maxW = 4
        layouts.sm.w = 2
        layouts.sm.minW = 1
        layouts.sm.minH = 1
      }
      return layouts
    })(),
  }
}

export function createDashboardFilter(index: number): DashboardFilter {
  return {
    id: `f_${createUuid().replace(/-/g, '')}`,
    key: `filter${index + 1}`,
    label: `筛选条件 ${index + 1}`,
    type: 'text',
    required: false,
    defaultValue: '',
    options: [],
    mappings: [],
  }
}

export function toResponsiveLayouts(widgets: DashboardWidget[]): ResponsiveLayouts<DashboardBreakpoint> {
  return (['lg', 'md', 'sm'] as const).reduce((layouts, breakpoint) => {
    layouts[breakpoint] = widgets.map((widget) => ({ i: widget.id, ...widget.layouts[breakpoint] }))
    return layouts
  }, {} as ResponsiveLayouts<DashboardBreakpoint>)
}

export function applyResponsiveLayouts(
  widgets: DashboardWidget[],
  layouts: ResponsiveLayouts<DashboardBreakpoint>,
): DashboardWidget[] {
  const byBreakpoint = (['lg', 'md', 'sm'] as const).reduce((result, breakpoint) => {
    result[breakpoint] = new Map((layouts[breakpoint] ?? []).map((item) => [item.i, item]))
    return result
  }, {} as Record<DashboardBreakpoint, Map<string, Layout[number]>>)
  let changed = false
  const next = widgets.map(widget => {
    let layouts = widget.layouts
    for (const breakpoint of ['lg', 'md', 'sm'] as const) {
      const layout = byBreakpoint[breakpoint].get(widget.id)
      if (!layout) continue
      const current = layouts[breakpoint]
      const { x, y, w, h, minW, minH, maxW, maxH } = layout
      if (current && current.x === x && current.y === y && current.w === w && current.h === h &&
        current.minW === minW && current.minH === minH && current.maxW === maxW && current.maxH === maxH) continue
      if (layouts === widget.layouts) layouts = { ...layouts }
      layouts[breakpoint] = { x, y, w, h, minW, minH, maxW, maxH }
    }
    if (layouts === widget.layouts) return widget
    changed = true
    return { ...widget, layouts }
  })
  return changed ? next : widgets
}

export function dashboardFilterDefaults(filters: DashboardFilter[]): Record<string, unknown> {
  return Object.fromEntries(filters.map((filter) => [filter.key, filter.defaultValue ?? (filter.type === 'multiSelect' ? [] : '')]))
}

export function toDashboardFilterRequests(
  filters: DashboardFilter[],
  values: Record<string, unknown>,
): DashboardFilterRequest[] {
  return filters.map((filter) => {
    const value = values[filter.key]
    if (filter.type === 'dateRange' && Array.isArray(value)) {
      return { key: filter.key, value: value[0], endValue: value[1] }
    }
    return { key: filter.key, value }
  })
}

// Reuse the two fixed locale formats across cells and chart labels.
const dashboardDecimals = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const dashboardNumbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })

export function formatDashboardValue(value: unknown, format: DashboardWidget['valueFormat'] = 'auto'): string {
  if (value === undefined || value === null || value === '') return '--'
  if (format === 'raw') return typeof value === 'object' ? JSON.stringify(value) : String(value)
  const numeric = typeof value === 'number' ? value : Number(value)
  if (Number.isFinite(numeric)) {
    if (format === 'percent') return `${(numeric * 100).toFixed(2).replace(/\.?0+$/, '')}%`
    if (format === 'integer') return Math.round(numeric).toLocaleString('zh-CN')
    if (format === 'decimal') return dashboardDecimals.format(numeric)
    return dashboardNumbers.format(numeric)
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

export function interpolateDashboardText(text: string, values: Record<string, unknown> = {}): string {
  return text.replace(/\{\{\s*([A-Za-z][A-Za-z0-9_-]*)\s*\}\}/g, (_, key: string) => {
    const value = values[key]
    if (value === undefined || value === null) return ''
    if (Array.isArray(value)) return value.map((item) => String(item ?? '')).join(' ~ ')
    return typeof value === 'object' ? JSON.stringify(value) : String(value)
  })
}

export function dashboardColumnFormat(widget: DashboardWidget, field: string): DashboardValueFormat {
  return widget.columnFormats?.[field] ?? 'raw'
}

export function dashboardColumnWidths(widget: DashboardWidget, fields: string[]): Record<string, number> {
  const configured = widget.columnWidths ?? {}
  const missing = fields.filter((field) => configured[field] === undefined)
  const used = fields.reduce((sum, field) => sum + (configured[field] ?? 0), 0)
  const remaining = Math.max(0, Math.round((100 - used) * 100))
  const base = missing.length ? Math.floor(remaining / missing.length) : 0
  const remainder = missing.length ? remaining % missing.length : 0
  let index = 0
  return Object.fromEntries(fields.map((field) => [field, configured[field] ?? (base + (index++ < remainder ? 1 : 0)) / 100]))
}

export function validDashboardColumnWidths(widths: Record<string, number> = {}): boolean {
  const values = Object.values(widths)
  return values.every((width) => Number.isFinite(width) && width > 0 && width <= 100)
    && values.reduce((sum, width) => sum + width, 0) <= 100 + 1e-8
}

export function createDashboardAnalysis(): DashboardAnalysis {
  return {
    version: 2,
    encoding: {
      axis: { field: '', transform: 'value', grain: 'day' },
      metric: { field: '', aggregation: 'count', label: '' },
      series: { field: '', transform: 'value', values: [], limit: 8 },
    },
    time: { field: '', format: 'date', range: 'all', unit: 'month', count: 1, anchor: 'latest', anchorDate: '', start: '', end: '', endMode: 'anchor', compare: false, compareUnit: 'month', offset: 1 },
    calculation: { type: 'none', reset: 'none' },
    sort: { by: 'axis', direction: 'asc', take: 'first', limit: 100, series: 0 },
    reference: { type: 'none', series: 0, window: 7, excludePartial: true, value: 0, label: '' },
    marks: { labels: 'auto', smooth: true, area: 'auto', unit: '', divisor: 1, colors: [] },
    ranking: { base: 'max', target: 100 },
  }
}

export function formatDashboardMetric(value: unknown, widget: Pick<DashboardWidget, 'analysis' | 'valueFormat'>): string {
  if (value === undefined || value === null || value === '') return '--'
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return '--'
  const marks = widget.analysis?.version === 2 ? widget.analysis.marks : undefined
  if (widget.analysis?.version === 2 && widget.analysis.calculation.type === 'percentDifference') return formatDashboardValue(numeric, 'percent')
  return formatDashboardValue(numeric / (marks?.divisor || 1), widget.valueFormat) + (marks?.unit ?? '')
}

export function resetDashboardAnalysisFields(analysis?: DashboardAnalysis): DashboardAnalysis {
  const next = analysis?.version === 2 ? structuredClone(analysis) : createDashboardAnalysis()
  next.encoding.axis.field = ''
  delete next.shelves
  next.encoding.metric.field = ''
  next.encoding.metric.label = ''
  next.encoding.series = { ...next.encoding.series, field: '', transform: 'value', values: [] }
  next.time.field = ''
  next.sort.series = 0
  next.reference.series = 0
  return next
}


