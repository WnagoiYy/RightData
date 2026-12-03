import type { QueryResult, ResourceFilter } from './types'
import type { ReportField } from './types'

export type DashboardSource = {
  datasetId: string
  connectionId: string
  database: string
  schema: string
  table: string
  fields: ReportField[]
  legacyFilter?: string
}

export type DashboardAnalysis = {
  version: 2
  shelves?: DashboardShelves
  encoding: {
    axis: { field: string; transform: 'value' | 'date' | 'dayOfMonth' | 'monthOfYear'; grain: DashboardTimeUnit }
    metric: { field: string; aggregation: 'count' | 'sum' | 'avg' | 'min' | 'max'; label: string }
    series: { field: string; transform: 'value' | 'month' | 'year'; values: string[]; limit: number }
  }
  time: {
    field: string
    format: 'date' | 'yyyymmdd'
    range: 'all' | 'relative' | 'fixed'
    unit: DashboardTimeUnit
    count: number
    anchor: 'latest' | 'today' | 'fixed'
    anchorDate: string
    start: string
    end: string
    endMode: 'anchor' | 'periodEnd'
    compare: boolean
    compareUnit: DashboardTimeUnit
    offset: number
  }
  calculation: { type: 'none' | 'runningTotal' | 'difference' | 'percentDifference'; reset: 'none' | 'month' | 'year' }
  sort: { by: 'axis' | 'value' | 'change' | 'rate'; direction: 'asc' | 'desc'; take?: 'first' | 'last'; limit: number; series: number }
  reference: { type: 'none' | 'average' | 'moving' | 'constant'; series: number; window: number; excludePartial: boolean; value: number; label: string }
  marks: { labels: 'auto' | 'none' | 'all'; smooth: boolean; area: 'auto' | 'none' | 'fill'; unit: string; divisor: number; colors: string[] }
  ranking: { base: 'max' | 'total' | 'target'; target: number }
}

export type DashboardShelfField = {
  id: string
  role: 'dimension' | 'metric'
  field: string
  transform: DashboardAnalysis['encoding']['axis']['transform']
  grain: DashboardTimeUnit
  aggregation: DashboardAnalysis['encoding']['metric']['aggregation']
  label: string
}
export type DashboardShelves = { columns: DashboardShelfField[]; rows: DashboardShelfField[] }
export type DashboardPanel = {
  id: string
  metricId: string
  metric: DashboardAnalysis['encoding']['metric']
  shelf: 'columns' | 'rows'
  axis: DashboardAnalysis['encoding']['axis']
  rowHeaders: { field: string; label: string; value: string }[]
  columnHeaders: { field: string; label: string; value: string }[]
  data: Pick<DashboardWidgetResult, 'categories' | 'series' | 'rows' | 'meta'>
}

export type DashboardTimeUnit = 'day' | 'week' | 'month' | 'year'

export type DashboardSeries = {
  key: string
  name: string
  values: (number | null)[]
  dates?: string[]
  auxiliary?: boolean
  dashed?: boolean
  comparison?: boolean
}

export type DashboardWidgetType = 'kpi' | 'bar' | 'line' | 'pie' | 'gauge' | 'progress' | 'table' | 'text'
export type DashboardFilterType = 'text' | 'number' | 'date' | 'dateRange' | 'select' | 'multiSelect'
export type DashboardBreakpoint = 'lg' | 'md' | 'sm'
export type DashboardDeviceType = 'desktop' | 'tablet' | 'mobile'
export type DashboardValueFormat = 'auto' | 'raw' | 'integer' | 'decimal' | 'percent'
export type DashboardLegendPosition = 'top' | 'bottom' | 'left' | 'right'

export type DashboardLayout = {
  x: number
  y: number
  w: number
  h: number
  minW?: number
  minH?: number
  maxW?: number
  maxH?: number
}

export type DashboardFilterMapping = { widgetId: string; field: string; binding?: 'filter' | 'anchor' }

export type DashboardFilter = {
  id: string
  key: string
  label: string
  type: DashboardFilterType
  required: boolean
  defaultValue?: unknown
  options: string[]
  mappings: DashboardFilterMapping[]
}

export type DashboardWidget = {
  decimalPlaces?: number
  id: string
  type: DashboardWidgetType
  title: string
  hideTitle: boolean
  metricLabel: string
  metricLabelPosition: 'above' | 'below'
  helpText: string
  reportId: string
  definitionId?: string
  source?: DashboardSource
  analysis?: DashboardAnalysis
  dimension: string
  measure: string
  aggregation: 'none' | 'count' | 'sum' | 'avg' | 'min' | 'max'
  limit: number
  valueFormat: DashboardValueFormat
  columnFormats?: Record<string, DashboardValueFormat>
  columnWidths?: Record<string, number>
  gaugeMax?: number
  color: string
  showLegend: boolean
  transposeAxes?: boolean
  legendPosition?: DashboardLegendPosition
  text: string
  textTransparent?: boolean
  textFontSize?: number
  textColor?: string
  textHorizontalAlign?: 'left' | 'center' | 'right'
  textVerticalAlign?: 'top' | 'center' | 'bottom'
  filterQuery?: ResourceFilter
  layouts: Record<DashboardBreakpoint, DashboardLayout>
}

export type Dashboard = {
  id: string
  name: string
  description: string
  enabled: boolean
  refreshSeconds: number
  showHeader: boolean
  showDuration: boolean
  deviceType: DashboardDeviceType
  designWidth: number
  designHeight: number
  theme: 'light' | 'dark'
  canvasColor: string
  canvasImage: string
  filters: DashboardFilter[]
  widgets: DashboardWidget[]
  version: number
  expectedVersion?: number
  createdBy: string
  updatedBy: string
  createdAt: string
  updatedAt: string
}

export type DashboardDataColumn = { name: string; label: string; type: string }
export type DashboardWidgetResult = {
  panels?: DashboardPanel[]
  legacyResult?: QueryResult
  widgetId: string
  columns: DashboardDataColumn[]
  rows: Record<string, unknown>[]
  error?: string
  durationMs: number
  categories?: string[]
  series?: DashboardSeries[]
  meta?: {
    anchorDate?: string
    dataStart?: string
    dataEnd?: string
    periods?: { name: string; start: string; end: string }[]
    warnings?: string[]
  }
}

export type DashboardQueryResponse = {
  results: Record<string, DashboardWidgetResult>
  executedAt: string
}

export type DashboardFilterRequest = { key: string; value: unknown; endValue?: unknown }


