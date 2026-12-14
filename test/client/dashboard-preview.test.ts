import assert from 'node:assert/strict'
import test from 'node:test'
import { dashboardPreviewBody } from '../../client/src/features/config/core'
import { dashboardDocument, dashboardPreviewQueryKey, sameDashboardPreviewQuery, queryDashboardWidgets } from '../../client/src/features/config/dashboard-adapter'
import { applyResponsiveLayouts, createDashboardWidget, toResponsiveLayouts } from '../../client/src/features/config/dashboard-utils'

function sample() {
  const widget = createDashboardWidget('line', 0)
  widget.source = { datasetId: 'db', connectionId: 'db', database: '', schema: 'main', table: 'orders', fields: [] }
  return dashboardDocument({ widgets: [widget], filters: [{ id: 'city', key: 'city', label: '城市', type: 'text', required: false, defaultValue: '贵阳', options: [], mappings: [{ widgetId: widget.id, field: 'city' }] }] })
}

function metric(id: string, table = 'orders') {
  const widget = createDashboardWidget('kpi', 0)
  widget.id = id
  widget.measure = 'amount'
  widget.aggregation = 'sum'
  widget.source = { datasetId: 'db', connectionId: 'db', database: '', schema: 'main', table, fields: [] }
  return widget
}

const metricResult = (value: string) => ({ fields: [{ name: 'value' }], rows: [{ value }], total: 1 })

test('看板同表指标按服务端上限分批，不同来源、分析组件和单项独立执行', async () => {
  const widgets = [metric('a'), metric('b'), metric('c'), metric('d', 'parts'), metric('e', 'parts'), metric('f')]
  widgets[1].type = 'gauge'
  widgets[5].analysis = createDashboardWidget('line', 0).analysis
  const calls: string[][] = []
  const params = { month: '2026-10' }
  const results = await queryDashboardWidgets(widgets, params, async (_definition, values, options) => {
    assert.deepEqual(values, params)
    calls.push([options!.widgetId!])
    return metricResult(options!.widgetId!)
  }, {
    size: 2,
    async execute(ids, values) {
      assert.deepEqual(values, params)
      calls.push(ids)
      return Object.fromEntries(ids.map(key => [key, metricResult(key)]))
    },
  })
  assert.deepEqual(calls, [['a', 'b'], ['d', 'e'], ['c'], ['f']])
  for (const widget of widgets) assert.deepEqual(results[widget.id].rows, [{ value: widget.id }])
})

test('合并不可用时保留单组件结果，撤权、取消和网络错误不重发', async () => {
  for (const code of ['metric_batch_unavailable', 'version_conflict', 'forbidden', 'unauthenticated', 'AbortError', 'network']) {
    let singles = 0
    const results = await queryDashboardWidgets([metric('a'), metric('b')], {}, async (_, _params, options) => {
      singles++
      if (options?.widgetId === 'b') throw new Error('数据异常')
      return metricResult('1')
    }, { size: 16, execute: async () => { throw Object.assign(new Error(code), { code }) } })
    if (code === 'metric_batch_unavailable' || code === 'version_conflict') {
      assert.equal(singles, 2)
      assert.deepEqual(results.a.rows, [{ value: '1' }])
      assert.ok(results.b.error)
    } else {
      assert.equal(singles, 0)
      assert.ok(results.a.error && results.b.error)
    }
  }
})

test('老版本服务保持单项查询和定义去重，超过 32 个组件也不会同时占满请求槽', async () => {
  const widgets = Array.from({ length: 74 }, (_, i) => metric(String(i)))
  for (const widget of widgets.slice(-2)) {
    widget.source = undefined
    widget.definitionId = '0'
  }
  let running = 0, peak = 0, calls = 0
  const results = await queryDashboardWidgets(widgets, {}, async (_id, _values, options) => {
    calls++
    peak = Math.max(peak, ++running)
    await new Promise(resolve => setTimeout(resolve, 1))
    running--
    return metricResult(options?.widgetId ?? '100')
  })
  assert.equal(peak, 8)
  assert.equal(calls, 73)
  assert.equal(Object.keys(results).length, 74)
  assert.deepEqual(results['0'].rows, [{ value: '0' }])
  assert.deepEqual(results['73'].rows, [{ value: 100 }])
})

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
  assert.equal(sameDashboardPreviewQuery(before, reordered), true)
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
    assert.equal(sameDashboardPreviewQuery(before, after), false, label)
  }
})

test('同一看板仅替换位置发生变化的组件，无变化时保留原数组', () => {
  const widgets = [metric('a'), metric('b')]
  const layouts = toResponsiveLayouts(widgets)
  assert.equal(applyResponsiveLayouts(widgets, layouts), widgets)
  const updated = applyResponsiveLayouts(widgets, { lg: layouts.lg!.map(item => item.i === 'a' ? { ...item, x: item.x + 1, maxW: 3 } : item) })
  assert.notEqual(updated, widgets)
  assert.notEqual(updated[0], widgets[0])
  assert.equal(updated[1], widgets[1])
  assert.equal(updated[0].layouts.md, widgets[0].layouts.md)
  assert.equal(updated[0].layouts.lg.x, widgets[0].layouts.lg.x + 1)
  assert.equal(updated[0].layouts.lg.maxW, 3)
  assert.equal(dashboardDocument({ widgets: updated }).widgets[1], widgets[1])
})

test('取消预览后不再发起排队请求、重试合批或显示迟到结果', async () => {
  for (const batched of [true, false]) {
    const controller = new AbortController()
    const widgets = Array.from({ length: 40 }, (_, index) => metric(String(index)))
    let started = 0, published = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const result = queryDashboardWidgets(widgets, {}, async () => {
      started++
      await gate
      return metricResult('1')
    }, batched ? {
      size: 2,
      async execute() {
        started++
        await gate
        throw Object.assign(new Error('不能合批'), { code: 'metric_batch_unavailable' })
      },
    } : undefined, { signal: controller.signal, onResult: () => published++ })
    assert.equal(started, 8)
    controller.abort()
    release()
    await result
    assert.equal(started, 8)
    assert.equal(published, 0)
  }
})

test('看板改名不读取未变的宽表字段，增删组件仍使预览失效', () => {
  const before = sample()
  const first = before.widgets[0]
  const fields = first.source!.fields
  let reads = 0
  first.source = { ...first.source!, get fields() { reads++; return fields } }
  const renamed = { ...before, widgets: [{ ...first, title: '改名' }, ...before.widgets.slice(1)] }
  assert.equal(sameDashboardPreviewQuery(before, renamed), true)
  assert.equal(reads, 0)
  const removed = { ...before, widgets: before.widgets.slice(1) }
  assert.equal(sameDashboardPreviewQuery(before, removed), false)
  assert.equal(sameDashboardPreviewQuery(removed, before), false)
})

test('单组件预览保留所有参数定义、当前绑定和来源，不修改完整草稿', () => {
  const widgets = [metric('a'), metric('b')]
  const filters = [
    { key: 'region', required: true, mappings: [{ widgetId: 'a', field: 'region' }] },
    { key: 'day', type: 'date', mappings: [{ widgetId: 'a', field: 'day' }, { widgetId: 'b', field: 'day', binding: 'anchor' }] },
  ]
  const body = { editorVersion: 2, widgets, filters, definitionIds: ['shared'], enabled: false }
  const copy = structuredClone(body)
  assert.deepEqual(dashboardPreviewBody(body, 'b'), {
    ...body, widgets: [widgets[1]],
    filters: [{ ...filters[0], mappings: [] }, { ...filters[1], mappings: [filters[1].mappings[1]] }],
  })
  assert.deepEqual(body, copy)
  assert.equal(dashboardPreviewBody(body), body)
  assert.equal(dashboardPreviewBody(body, 'missing'), body)
  const legacy = { ...body, editorVersion: 1 }
  assert.equal(dashboardPreviewBody(legacy, 'a'), legacy)
  const indirect = { ...body, widgets: [widgets[0], { id: 'b', definitionId: 'shared' }] }
  assert.equal(dashboardPreviewBody(indirect, 'b'), indirect)
})
