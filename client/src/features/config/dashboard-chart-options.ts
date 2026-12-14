import { graphic, type EChartsCoreOption } from 'echarts/core'
import type { DashboardWidget, DashboardWidgetResult } from './dashboard-types'
import { formatDashboardMetric, formatDashboardValue } from './dashboard-utils'
import { dashboardChartPalette, dashboardChartTheme as theme } from './dashboard-chart-theme'

export function dashboardLabelIndices(values: (number | null)[], labels: 'auto' | 'none' | 'all', type: string, width: number, seriesCount: number): Set<number> {
  const valid = values.flatMap((value, index) => value == null ? [] : [index])
  if (labels === 'none' || !valid.length) return new Set()
  if (labels === 'all') return new Set(valid)
  const budget = Math.max(1, Math.floor(Math.max(60, width - 90) / (70 * Math.max(1, seriesCount))))
  if (valid.length <= budget) return new Set(valid)
  // Dense lines communicate shape; only their latest observed value is annotated.
  if (type === 'line') return new Set([valid[valid.length - 1]])
  const step = Math.ceil(valid.length / budget)
  return new Set(valid.filter((_, index) => index % step === 0))
}

type ChartSettings = Pick<DashboardWidget, 'analysis' | 'type' | 'transposeAxes' | 'legendPosition' | 'showLegend' | 'valueFormat' | 'color'>

export function dashboardAnalysisOption(widget: ChartSettings, result: DashboardWidgetResult, size: { width: number; height: number }): EChartsCoreOption {
  const analysis = widget.analysis
  if (analysis?.version !== 2) return {}
  const series = result.series ?? []
  const categories = result.categories ?? []
  const marks = analysis.marks
  const horizontal = widget.transposeAxes === true && widget.type !== 'progress'
  const compact = size.width < 520 || size.height < 260
  const ratio = analysis.calculation.type === 'percentDifference'
  const divisor = ratio ? 1 : marks.divisor || 1
  const colors = dashboardChartPalette(widget)
  const mainCount = Math.max(1, series.filter(item => !item.auxiliary).length)
  const position = widget.legendPosition ?? 'bottom'
  const verticalLegend = widget.showLegend && (position === 'left' || position === 'right')
  const legendWidth = verticalLegend ? Math.min(150, Math.max(90, size.width * .2)) : 0
  const plotWidth = size.width - legendWidth
  const formatAxis = (value: string) => {
    if (analysis.encoding.axis.transform !== 'date') return value
    switch (analysis.encoding.axis.grain) {
      case 'year': return value.slice(0, 4)
      case 'month': return value.slice(0, 7)
      default: return value.slice(5)
    }
  }
  const labelWidth = Math.max(28, Math.min(130, (plotWidth - 65) / Math.max(1, Math.min(categories.length, 12)) - 8))
  const labelPlans = series.map(item => dashboardLabelIndices(item.values, item.auxiliary ? 'none' : marks.labels, item.auxiliary ? 'line' : widget.type, plotWidth, mainCount))
  if (widget.type === 'line' && marks.labels === 'auto') {
    // Reserve space across series as well as within each series. Close endpoints
    // should not collide merely because each curve has only one remaining label.
    const bounds = series.flatMap(item => item.values).reduce<[number, number]>((range, value) => value == null ? range : [Math.min(range[0], value), Math.max(range[1], value)], [0, 0])
    const span = bounds[1] - bounds[0] || 1
    const height = Math.max(20, size.height - (widget.showLegend && !verticalLegend ? 100 : 68))
    const occupied: { x: number; y: number; width: number; height: number }[] = []
    series.forEach((item, seriesIndex) => {
      for (const index of labelPlans[seriesIndex]) {
        const value = item.values[index]
        if (value == null) continue
        const text = formatDashboardMetric(value, widget)
        const width = Array.from(text).reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 1 : .65), 0) * (compact ? 10 : 12) + 12
        const box = { x: index / Math.max(1, categories.length - 1) * Math.max(40, plotWidth - 80) - width / 2, y: (bounds[1] - value) / span * height, width, height: compact ? 22 : 26 }
        const overlaps = occupied.some(other => box.x < other.x + other.width && box.x + box.width > other.x && box.y < other.y + other.height && box.y + box.height > other.y)
        if (overlaps) labelPlans[seriesIndex].delete(index)
        else occupied.push(box)
      }
    })
  }
  const option: EChartsCoreOption = {
    animationDuration: 250,
    color: colors,
    grid: {
      left: (compact ? 8 : 16) + (position === 'left' ? legendWidth : 0),
      right: (compact ? 8 : 16) + (position === 'right' ? legendWidth : 0),
      top: widget.showLegend && position === 'top' ? 38 : 22,
      bottom: widget.showLegend && position === 'bottom' ? 40 : 14,
      containLabel: true,
    },
    legend: {
      show: widget.showLegend, type: 'scroll', orient: verticalLegend ? 'vertical' : 'horizontal',
      top: position === 'bottom' ? undefined : verticalLegend ? 'middle' : 0,
      bottom: position === 'bottom' ? 0 : undefined,
      left: position === 'left' ? 0 : position === 'right' ? undefined : 'center', right: position === 'right' ? 0 : undefined,
      width: verticalLegend ? legendWidth - 8 : Math.max(40, size.width - 32),
      textStyle: { color: theme.text, fontSize: compact ? 10 : 12, width: verticalLegend ? legendWidth - 40 : undefined, overflow: 'truncate' },
      itemWidth: 20, itemHeight: 8,
    },
    tooltip: {
      trigger: 'axis', confine: true, renderMode: 'richText',
      formatter: (input: unknown) => {
        const items = (Array.isArray(input) ? input : [input]) as { dataIndex: number }[]
        const index = items[0]?.dataIndex ?? 0
        const lines = [formatAxis(categories[index] ?? '')]
        for (const item of series.slice(0, 16)) {
          const date = item.dates?.[index]
          lines.push(`${item.name}${date ? ` (${date})` : ''}：${formatDashboardMetric(item.values[index], widget)}`)
        }
        if (series.length > 16) lines.push(`另有 ${series.length - 16} 条系列，可通过图例查看`)
        const primaryCount = series.filter(item => !item.auxiliary && !item.comparison).length
        if (analysis.time.compare && analysis.calculation.type === 'none' && primaryCount === 1) {
          const current = series[0]?.values[index]
          const previous = series.find(item => item.comparison)?.values[index]
          if (current != null && previous != null) {
            const delta = current - previous
            lines.push(`差值：${delta > 0 ? '+' : ''}${formatDashboardMetric(delta, widget)}`)
            lines.push(`增长率：${previous === 0 ? '不可计算（对比值为 0）' : `${((delta / previous) * 100).toFixed(2)}%`}`)
          } else lines.push('缺少对比数据，未计算增长率')
        }
        return lines.join('\n')
      },
    },
    xAxis: {
      type: 'category', data: categories, boundaryGap: widget.type === 'bar',
      axisTick: { show: false }, axisLine: { lineStyle: { color: theme.axis } },
      axisLabel: { color: theme.text, fontSize: compact ? 10 : 12, hideOverlap: true, interval: 'auto', width: labelWidth, overflow: 'truncate', formatter: formatAxis },
    },
    yAxis: {
      type: 'value', name: ratio ? '' : marks.unit, nameTextStyle: { color: theme.muted },
      axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: theme.muted, fontSize: compact ? 10 : 12, formatter: (value: number) => formatDashboardValue(value, ratio ? 'percent' : widget.valueFormat) },
      splitLine: { lineStyle: { type: 'dashed', color: theme.grid } },
    },
    series: series.map((item, index) => {
      const color = item.auxiliary ? theme.reference : colors[index % colors.length]
      const type = item.auxiliary ? 'line' : widget.type as 'bar' | 'line'
      const shown = labelPlans[index]
      const area = !item.auxiliary && type === 'line' && marks.area !== 'none'
      const faint = marks.area === 'auto' && mainCount > 1
      return {
        name: item.name, type,
        data: item.values.map(value => value == null ? null : value / divisor),
        connectNulls: false, smooth: item.auxiliary ? false : marks.smooth,
        showSymbol: !item.auxiliary && categories.length <= 100,
        symbol: item.auxiliary ? 'none' : 'emptyCircle', symbolSize: compact ? 5 : theme.symbolSize,
        barMaxWidth: theme.barWidth, barGap: '20%',
        itemStyle: { color, borderRadius: type === 'bar' ? horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0] : undefined },
        lineStyle: { color, width: item.auxiliary ? 2 : theme.lineWidth, type: item.dashed ? 'dashed' : 'solid' },
        areaStyle: area ? { color: new graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: `${color}${faint ? '16' : '55'}` }, { offset: 1, color: `${color}${faint ? '02' : '08'}` }]) } : undefined,
        label: {
          show: shown.size > 0, position: horizontal ? 'right' : 'top', distance: 7, fontSize: compact ? 10 : 12, color: theme.text,
          formatter: (params: unknown) => { const { dataIndex } = params as { dataIndex: number }; return shown.has(dataIndex) ? formatDashboardMetric(item.values[dataIndex], widget) : '' },
        },
        labelLayout: { hideOverlap: true }, emphasis: { focus: 'series' },
      }
    }),
  }
  if (horizontal) {
    const category = option.xAxis
    option.xAxis = option.yAxis
    option.yAxis = { ...category as object, inverse: true }
  }
  return option
}

