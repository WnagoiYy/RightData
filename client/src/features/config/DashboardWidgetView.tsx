import { onDemand } from '../../components/onDemand'
import { memo } from 'react'
import { Alert, Empty, Progress, Skeleton, Tooltip } from 'antd'
import type { DashboardWidget, DashboardWidgetResult } from './dashboard-types'
import { formatDashboardMetric, formatDashboardValue, interpolateDashboardText } from './dashboard-utils'
import { dashboardChartPalette } from './dashboard-chart-theme'
import { dashboardShelfPlans, dashboardShelves, metricNames } from './dashboard-shelves'
import type { DashboardWidget as LegacyWidget } from './types'

const placeholder = <Skeleton active paragraph={{ rows: 3 }} title={false} />
const DashboardChart = onDemand(async () => (await import('./DashboardChart')).default, placeholder)
const TableWidget = onDemand(async () => (await import('./DashboardTableWidget')).DashboardTableWidget, placeholder)
const LegacyDashboardWidgetView = onDemand(async () => (await import('./DashboardRenderer')).LegacyDashboardWidgetView, placeholder)

// Load the renderers used by this dashboard alongside its data. Capturing
// an image waits for all visible widget types, including older definitions.
export function dashboardWidgetPreload(widgets: DashboardWidget[]) {
  const loaders = new Set<() => Promise<unknown>>()
  for (const widget of widgets) {
    if (!widget.source && widget.definitionId) loaders.add(LegacyDashboardWidgetView.preload)
    else if (widget.type === 'table') loaders.add(TableWidget.preload)
    else if (widget.type === 'pie' || widget.type === 'gauge' ||
      ((widget.type === 'bar' || widget.type === 'line') && widget.analysis?.version === 2)) loaders.add(DashboardChart.preload)
  }
  if (loaders.size) return () => Promise.all(Array.from(loaders, preload => preload()))
}

type Props = {
  widget: DashboardWidget
  result?: DashboardWidgetResult
  loading?: boolean
  preview?: boolean
  filterValues?: Record<string, unknown>
}

function rowsFrom(result?: DashboardWidgetResult) {
  return result?.rows ?? []
}

function numericValue(value: unknown) {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : 0
}

function ProgressWidget({ widget, result }: { widget: DashboardWidget; result?: DashboardWidgetResult }) {
  const rows = rowsFrom(result)
  const analysis = widget.analysis?.version === 2 ? widget.analysis : undefined
  const colors = dashboardChartPalette(widget)
  const rawWidget = { ...widget, analysis: analysis ? { ...analysis, calculation: { ...analysis.calculation, type: 'none' as const } } : undefined }
  return (
    <div className="dashboard-progress-list">
      {rows.map((row, index) => {
        const value = row.value == null ? null : numericValue(row.value)
        const percent = row.progress == null ? null : numericValue(row.progress)
        const changeRate = row.changeRate == null ? null : numericValue(row.changeRate)
        return (
          <div className="dashboard-progress-row" key={`${String(row.dimension)}-${index}`}>
            <div><span title={String(row.dimension)}><i className="dashboard-rank-number">{index + 1}</i>{String(row.dimension ?? '--')}</span><strong>{formatDashboardMetric(value, widget)}</strong></div>
            <Progress percent={Math.max(0, Math.min(100, percent ?? 0))} showInfo={false} strokeColor={colors[(analysis?.sort.series ?? 0) % colors.length]} railColor="#edf1f7" size="small" />
            {analysis && <div className="dashboard-rank-detail"><span>{analysis.ranking.base === 'target' ? '目标完成率' : analysis.ranking.base === 'total' ? '总量占比' : '相对最高值'} {percent == null ? '--' : `${percent.toFixed(1)}%`}</span>{analysis.time.compare && <span className={changeRate == null ? '' : changeRate >= 0 ? 'is-positive' : 'is-negative'} title={`对比值 ${formatDashboardMetric(row.previous, rawWidget)}；增减量 ${formatDashboardMetric(row.change, rawWidget)}`}>{'增长率'} {changeRate == null ? row.previous === 0 ? '不可计算（基期为0）' : '--' : `${changeRate > 0 ? '+' : ''}${(changeRate * 100).toFixed(2)}%`}</span>}</div>}
          </div>
        )
      })}
    </div>
  )
}

function AnalysisMeta({ meta }: { meta: DashboardWidgetResult['meta'] }) {
  const periodText = meta?.periods?.map((period) => `${period.name}：${period.start} 至 ${period.end}`).join('；') ?? ''
  const warnings = meta?.warnings ?? []
  if (!periodText && !warnings.length && !meta?.anchorDate) return null
  return <Tooltip title={<div>{periodText && <p>{periodText}</p>}{warnings.map((warning, index) => <p key={index}>{warning}</p>)}</div>}><footer className="dashboard-analysis-footnote">{meta?.anchorDate ? `截至 ${meta.anchorDate}` : '统计口径'}{warnings.length > 0 ? ` · ${warnings.length} 条口径提示 ⓘ` : ''}</footer></Tooltip>
}

function AnalysisWidget({ widget, result, showMeta = true }: { widget: DashboardWidget; result: DashboardWidgetResult; showMeta?: boolean }) {
  return <div className="dashboard-analysis-widget">
    <div className="dashboard-analysis-plot">{!result.categories?.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="所选周期暂无数据" /> : widget.type === 'progress' ? <ProgressWidget widget={widget} result={result} /> : <DashboardChart widget={widget} result={result} />}</div>
    {showMeta && <AnalysisMeta meta={result.meta} />}
  </div>
}

function ShelfAnalysisWidget({ widget, result }: { widget: DashboardWidget; result: DashboardWidgetResult }) {
  const panels = result.panels ?? []
  const plans = dashboardShelfPlans(dashboardShelves(widget))
  const group = (metricId: string) => {
    const items = panels.filter(panel => panel.metricId === metricId)
    if (!items.length) return null
    const first = items[0]
    const columns = [...new Set(items.map(panel => JSON.stringify(panel.columnHeaders.map(header => header.value))))]
    const rows = [...new Set(items.map(panel => JSON.stringify(panel.rowHeaders.map(header => header.value))))]
    const metricTitle = first.metric.label || widget.source?.fields.find(field => field.fieldName === first.metric.field)?.labelName || first.metric.field || '记录数'
    return <section key={metricId} className="dashboard-metric-block" data-metric-id={metricId}>
      {plans.length > 1 && <header className="dashboard-metric-title">{metricNames[first.metric.aggregation]}（{metricTitle}）</header>}
      <div className="dashboard-facet-grid" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(240px, 1fr))` }}>
        {items.map(panel => {
          const headers = [...panel.rowHeaders, ...panel.columnHeaders]
          const panelWidget = { ...widget, transposeAxes: panel.shelf === 'columns', analysis: { ...widget.analysis!, shelves: undefined, encoding: { ...widget.analysis!.encoding, axis: panel.axis, metric: panel.metric } }, showLegend: widget.showLegend && (plans.length === 1 || (panel.data.series?.length ?? 0) > 1) }
          const panelResult = { ...result, ...panel.data, panels: undefined }
          return <div key={panel.id} className="dashboard-facet" data-panel-id={panel.id} style={{ gridColumn: columns.indexOf(JSON.stringify(panel.columnHeaders.map(header => header.value))) + 1, gridRow: rows.indexOf(JSON.stringify(panel.rowHeaders.map(header => header.value))) + 1 }}>
            {headers.length > 0 && <header className="dashboard-facet-title">{headers.map((header, index) => <span key={`${header.field}-${index}`} title={`${header.label || header.field}：${header.value}`}>{header.value}</span>)}</header>}
            <AnalysisWidget widget={panelWidget} result={panelResult} showMeta={false} />
          </div>
        })}
      </div>
    </section>
  }
  if (panels.length === 1 && plans.length === 1 && !panels[0].rowHeaders.length && !panels[0].columnHeaders.length) {
    const panel = panels[0]
    return <AnalysisWidget widget={{ ...widget, transposeAxes: panel.shelf === 'columns', analysis: { ...widget.analysis!, encoding: { ...widget.analysis!.encoding, axis: panel.axis, metric: panel.metric } } }} result={{ ...result, ...panel.data, panels: undefined }} />
  }
  const warnings = [...new Set(panels.flatMap(panel => panel.data.meta?.warnings ?? []))]
  const meta = { ...result.meta, warnings }
  return <div className="dashboard-shelf-plots"><div className="dashboard-metric-columns">{plans.filter(plan => plan.shelf === 'columns').map(plan => group(plan.metric.id))}</div><div className="dashboard-metric-rows">{plans.filter(plan => plan.shelf === 'rows').map(plan => group(plan.metric.id))}</div><AnalysisMeta meta={meta} /></div>
}

export const DashboardWidgetView = memo(function DashboardWidgetView({ widget, result, loading, preview, filterValues = {} }: Props) {
  if (!widget.source && widget.definitionId) {
    const legacy = { ...widget, type: widget.type === 'kpi' ? 'metric' : widget.type, valueFormat: widget.valueFormat === 'decimal' ? 'number' : widget.valueFormat === 'auto' ? 'compact' : widget.valueFormat } as unknown as LegacyWidget
    return <div className="rd-dashboard-legacy-widget"><LegacyDashboardWidgetView widget={legacy} result={result?.legacyResult} loading={!!loading} style={{ height: '100%', minHeight: 0 }} /></div>
  }
  if (widget.type === 'text') {
    const horizontal = widget.textHorizontalAlign ?? 'left'
    const vertical = widget.textVerticalAlign ?? 'top'
    return <div className="dashboard-text-widget" style={{
      color: widget.textColor ?? '#334155',
      fontSize: widget.textFontSize ?? 14,
      textAlign: horizontal,
      alignItems: horizontal === 'center' ? 'center' : horizontal === 'right' ? 'flex-end' : 'flex-start',
      justifyContent: vertical === 'center' ? 'center' : vertical === 'bottom' ? 'flex-end' : 'flex-start',
    }}>{interpolateDashboardText(widget.text || '暂无说明文字', filterValues)}</div>
  }
  if (['bar', 'line', 'progress'].includes(widget.type) && widget.analysis?.version !== 2 && !widget.definitionId) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={preview ? '请在右侧重置图表配置，重新选择字段' : '请联系看板管理员重新配置图表'} />
  if (loading) return <Skeleton active paragraph={{ rows: 3 }} title={false} />
  if (result?.error) return <Alert type="error" showIcon message="组件查询失败" description={result.error} />
  if (!result && preview) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="配置数据源后点击预览数据" />
  if (['bar', 'line', 'progress'].includes(widget.type) && !widget.definitionId) {
    if (widget.analysis?.version !== 2 && !widget.definitionId) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请重新配置图表字段" />
    return result ? result.panels?.length ? <ShelfAnalysisWidget widget={widget} result={result} /> : <AnalysisWidget widget={widget} result={result} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据" />
  }
  if (!result || rowsFrom(result).length === 0) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据" />
  if (widget.type === 'kpi') {
    const columnLabel = result.columns.find(column => column.name === 'value')?.label
    const fieldLabel = widget.source?.fields.find(field => field.fieldName === widget.measure)?.labelName || widget.measure
    const resultLabel = columnLabel && columnLabel !== 'value' ? columnLabel : fieldLabel || (widget.aggregation === 'count' ? '记录数' : widget.title)
    const metricLabel = widget.metricLabel || resultLabel
    const label = metricLabel ? <span>{metricLabel}</span> : null
    return (
      <div className={`dashboard-kpi label-${widget.metricLabelPosition || 'below'}`}>
        {widget.metricLabelPosition === 'above' && label}
        <strong style={{ color: widget.color }}>{formatDashboardValue(result.rows[0]?.value, widget.valueFormat)}</strong>
        {widget.metricLabelPosition !== 'above' && label}
      </div>
    )
  }
  if (widget.type === 'table') return <TableWidget widget={widget} result={result} />
  return <DashboardChart widget={widget} result={result} />
})
