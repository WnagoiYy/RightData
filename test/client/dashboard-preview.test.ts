import assert from 'node:assert/strict'
import test from 'node:test'
import { dashboardDocument, dashboardPreviewQueryKey } from '../../client/src/features/config/dashboard-adapter'
import { createDashboardWidget } from '../../client/src/features/config/dashboard-utils'

function sample() {
  const widget = createDashboardWidget('line', 0)
  widget.source = { datasetId: 'db', connectionId: 'db', database: '', schema: 'main', table: 'orders', fields: [] }
  return dashboardDocument({ widgets: [widget], filters: [{ id: 'city', key: 'city', label: '城市', type: 'text', required: false, defaultValue: '贵阳', options: [], mappings: [{ widgetId: widget.id, field: 'city' }] }] })
}

test('图形样式、画布及 JSON 键顺序变化不使预览失效', () => {
  const before = sample()
  const after = structuredClone(before)
  Object.assign(after, { theme: 'dark', canvasColor: '#000000', deviceType: 'mobile', designWidth: 390, showDuration: true })
  const widget = after.widgets[0]
  Object.assign(widget, { title: '新标题', helpText: '指标说明', hideTitle: true, color: '#e11d48', showLegend: false, legendPosition: 'left', valueFormat: 'percent', columnFormats: { value: 'decimal' }, columnWidths: { value: 100 } })
  widget.type = 'bar'
  widget.layouts.lg = { x: 3, y: 5, w: 4, h: 6 }
  widget.analysis!.marks = { labels: 'all', smooth: false, area: 'fill', unit: '万元', divisor: 10000, colors: ['#e11d48'] }
  after.filters[0].label = '地市'
  const reordered = JSON.parse(JSON.stringify(after, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).reverse().map(key => [key, value[key]])) : value))
  assert.equal(dashboardPreviewQueryKey(before), dashboardPreviewQueryKey(reordered))
})

test('数据源、字段、筛选、统计和分析计算改变均使旧预览失效', () => {
  const before = sample()
  const changes: [string, (value: ReturnType<typeof sample>) => void][] = [
    ['数据源', d => { d.widgets[0].source!.datasetId = 'other' }],
    ['表', d => { d.widgets[0].source!.table = 'other' }],
    ['指标字段', d => { d.widgets[0].measure = 'amount' }],
    ['聚合', d => { d.widgets[0].aggregation = 'sum' }],
    ['组件筛选', d => { d.widgets[0].filterQuery = { field: 'city', op: 'eq', value: '遵义' } }],
    ['参数值', d => { d.filters[0].defaultValue = '遵义' }],
    ['参数映射', d => { d.filters[0].mappings[0].field = 'area' }],
    ['分析指标', d => { d.widgets[0].analysis!.encoding.metric.field = 'amount' }],
    ['时间范围', d => { d.widgets[0].analysis!.time.range = 'relative' }],
    ['计算', d => { d.widgets[0].analysis!.calculation.type = 'runningTotal' }],
    ['排序', d => { d.widgets[0].analysis!.sort.direction = 'desc' }],
    ['参考线', d => { d.widgets[0].analysis!.reference.type = 'average' }],
    ['排行基准', d => { d.widgets[0].analysis!.ranking.base = 'total' }],
  ]
  for (const [label, change] of changes) {
    const after = structuredClone(before)
    change(after)
    assert.notEqual(dashboardPreviewQueryKey(before), dashboardPreviewQueryKey(after), label)
  }
})
