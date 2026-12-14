import { useCallback, useEffect, useMemo, useRef } from 'react'
import { BarChart, GaugeChart, LineChart, PieChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { init, use as registerECharts, type EChartsCoreOption } from 'echarts/core'
import { CanvasRenderer } from 'echarts/renderers'
import { LabelLayout } from 'echarts/features'
import type { DashboardWidget, DashboardWidgetResult } from './dashboard-types'
import { formatDashboardValue } from './dashboard-utils'
import { dashboardAnalysisOption } from './dashboard-chart-options'
import { dashboardChartPalette } from './dashboard-chart-theme'

registerECharts([BarChart, LineChart, PieChart, GaugeChart, GridComponent, LegendComponent, TooltipComponent, LabelLayout, CanvasRenderer])

type ChartSize = { width: number; height: number }
type OptionFactory = (size: ChartSize) => EChartsCoreOption

function EChart({ optionFactory }: { optionFactory: OptionFactory }) {
  const ref = useRef<HTMLDivElement>(null)
  const factory = useRef(optionFactory)
  const draw = useRef<(() => void) | null>(null)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    let chart: ReturnType<typeof init> | undefined
    let previous: OptionFactory | undefined
    let width = 0, height = 0
    const render = () => {
      const w = element.clientWidth, h = element.clientHeight
      if (!w || !h) return
      const resized = w !== width || h !== height
      if (!resized && previous === factory.current) return
      width = w
      height = h
      if (!chart) {
        chart = init(element, undefined, {
          renderer: 'canvas', width, height,
          devicePixelRatio: Math.min(3, Math.max(2, window.devicePixelRatio || 1)),
        })
      } else if (resized) chart.resize({ width, height })
      previous = factory.current
      chart.setOption(previous({ width, height }), { notMerge: true, lazyUpdate: true })
    }
    draw.current = render
    const observer = new ResizeObserver(render)
    observer.observe(element)
    return () => {
      observer.disconnect()
      chart?.dispose()
      draw.current = null
    }
  }, [])
  useEffect(() => {
    factory.current = optionFactory
    draw.current?.()
  }, [optionFactory])
  return <div ref={ref} className="dashboard-chart" />
}

export default function DashboardChart({ widget, result }: { widget: DashboardWidget; result: DashboardWidgetResult }) {
  const { analysis, type, transposeAxes, legendPosition, showLegend, valueFormat, color } = widget
  const options = useCallback((size: ChartSize) => dashboardAnalysisOption({
    analysis, type, transposeAxes, legendPosition, showLegend, valueFormat, color,
  }, result, size), [analysis, type, transposeAxes, legendPosition, showLegend, valueFormat, color, result])
  if (widget.type === 'line' || widget.type === 'bar') return <EChart optionFactory={options} />
  return <CategoryChart widget={widget} result={result} />
}

function CategoryChart({ widget, result }: { widget: DashboardWidget; result: DashboardWidgetResult }) {
  const labels = useMemo(() => result.rows.map((row) => String(row.dimension ?? '--')), [result])
  const values = useMemo(() => result.rows.map((row) => Number.isFinite(Number(row.value)) ? Number(row.value) : 0), [result])
  const { type, color, analysis, gaugeMax, valueFormat } = widget
  const gaugeLabel = type === 'gauge' ? labels[0] || widget.title : ''
  const palette = useMemo(() => type === 'pie' ? dashboardChartPalette({ color, analysis }) : [], [type, color, analysis])
  const optionFactory = useCallback((size: ChartSize): EChartsCoreOption => {
    const compact = size.width < 520 || size.height < 260
    const textColor = '#526079'
    if (type === 'pie') {
      return {
        tooltip: { trigger: 'item', confine: true },
        series: [{
          type: 'pie',
          radius: compact ? ['38%', '66%'] : ['42%', '72%'],
          center: ['50%', '50%'],
          itemStyle: { borderColor: '#fff', borderWidth: 2 }, label: { show: false },
          data: labels.map((name, index) => ({ name, value: values[index] })),
        }],
        color: palette,
      }
    }
    if (type === 'gauge') {
      const value = values[0] ?? 0
      return {
        series: [{
          type: 'gauge', min: 0, max: gaugeMax && gaugeMax > 0 ? gaugeMax : 100,
          radius: '88%', center: ['50%', '56%'],
          axisLine: { lineStyle: { width: 12, color: [[1, '#e8eef8']] } },
          progress: { show: true, width: 12, itemStyle: { color } },
          axisTick: { show: false }, splitLine: { show: false }, axisLabel: { show: false }, pointer: { show: false },
          detail: { valueAnimation: true, offsetCenter: [0, '8%'], formatter: formatDashboardValue(value, valueFormat), color: '#172554', fontSize: compact ? 22 : 26, fontWeight: 700 },
          title: { show: true, offsetCenter: [0, '48%'], color: textColor, fontSize: compact ? 11 : 13 },
          data: [{ value, name: gaugeLabel }],
        }],
      }
    }
    return {}
  }, [labels, values, type, color, palette, gaugeMax, valueFormat, gaugeLabel])
  const chart = <div className="dashboard-pie-chart-area"><EChart optionFactory={optionFactory} /></div>
  if (widget.type !== 'pie' || !widget.showLegend) return chart

  const legendPosition = widget.legendPosition ?? 'bottom'
  const legend = (
    <div className="dashboard-pie-legend">
      {labels.map((label, index) => (
        <span className="dashboard-pie-legend-item" key={`${label}-${index}`} title={label}>
          <i style={{ backgroundColor: palette[index % palette.length] }} />
          <b>{label}</b>
        </span>
      ))}
    </div>
  )
  return (
    <div className={`dashboard-pie-layout legend-${legendPosition}`}>
      {(legendPosition === 'top' || legendPosition === 'left') && legend}
      {chart}
      {(legendPosition === 'bottom' || legendPosition === 'right') && legend}
    </div>
  )
}
