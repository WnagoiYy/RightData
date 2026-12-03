import assert from 'node:assert/strict'
import test from 'node:test'
import { assignDashboardField, dashboardShelves, dashboardShelfPlans, moveDashboardField, removeDashboardField, swapDashboardShelves, updateDashboardField } from '../../client/src/features/config/dashboard-shelves'
import { createDashboardWidget } from '../../client/src/features/config/dashboard-utils'
import { dashboardAnalysisOption } from '../../client/src/features/config/dashboard-chart-options'
import { dashboardDocument, dashboardPreviewQueryKey } from '../../client/src/features/config/dashboard-adapter'
import type { ReportField } from '../../client/src/features/config/types'

const amount = { fieldName: '金额', dataType: 'DECIMAL' } as ReportField
const city = { fieldName: '地市', dataType: 'VARCHAR' } as ReportField
const product = { fieldName: '产品', dataType: 'VARCHAR' } as ReportField
const channel = { fieldName: '渠道', dataType: 'VARCHAR' } as ReportField

test('行列追加多个维度和指标，排序后保存结构与分组层级一致', () => {
  let widget = createDashboardWidget('bar', 0)
  for (const [field, shelf] of [[city, 'columns'], [product, 'columns'], [channel, 'rows'], [amount, 'rows'], [amount, 'rows']] as const) widget = { ...widget, ...assignDashboardField(widget, field, shelf) }
  const original = structuredClone(dashboardShelves(widget))
  assert.equal(original.columns.length, 2)
  assert.equal(original.rows.length, 3)
  assert.equal(new Set([...original.columns, ...original.rows].map(item => item.id)).size, 5)
  const secondMetric = original.rows[2].id
  widget = { ...widget, ...updateDashboardField(widget, secondMetric, { aggregation: 'avg', label: '平均金额' }) }
  widget = { ...widget, ...moveDashboardField(widget, secondMetric, 'rows', 1) }
  assert.equal(dashboardShelves(widget).rows[1].aggregation, 'avg')
  assert.equal(dashboardShelves(widget).rows[2].aggregation, 'sum')
  assert.equal(dashboardShelfPlans(dashboardShelves(widget))[0].axis?.field, '产品')
  widget = { ...widget, ...moveDashboardField(widget, original.columns[1].id, 'columns', 0) }
  assert.equal(dashboardShelfPlans(dashboardShelves(widget))[0].axis?.field, '地市')
  assert.deepEqual(dashboardDocument({ widgets: [widget] }).widgets[0].analysis?.shelves, widget.analysis?.shelves)
})

test('跨行列移动保留字段身份及聚合，交换行列保留全部字段', () => {
  let widget = createDashboardWidget('line', 0)
  widget = { ...widget, ...assignDashboardField(widget, city, 'columns') }
  widget = { ...widget, ...assignDashboardField(widget, amount, 'rows') }
  const id = dashboardShelves(widget).rows[0].id
  widget = { ...widget, ...updateDashboardField(widget, id, { aggregation: 'avg' }) }
  widget = { ...widget, ...moveDashboardField(widget, id, 'columns', 1) }
  assert.equal(dashboardShelves(widget).rows.length, 0)
  assert.equal(dashboardShelves(widget).columns[1].aggregation, 'avg')
  widget = { ...widget, ...swapDashboardShelves(widget) }
  assert.equal(dashboardShelves(widget).rows[1].id, id)
  assert.equal(dashboardShelves(widget).rows[1].aggregation, 'avg')
})

test('旧记录数图表添加指标时保留原计数，颜色配置不改动行列', () => {
  let widget = createDashboardWidget('bar', 0)
  widget.analysis!.encoding.axis.field = '地市'
  widget = { ...widget, ...assignDashboardField(widget, amount, 'rows') }
  assert.equal(dashboardShelves(widget).rows.length, 2)
  assert.equal(dashboardShelves(widget).rows[0].aggregation, 'count')
  const before = structuredClone(widget.analysis!.shelves)
  widget = { ...widget, ...assignDashboardField(widget, product, 'color') }
  assert.deepEqual(widget.analysis!.shelves, before)
  assert.equal(widget.analysis!.encoding.series.field, '产品')
})

test('删除一个指标不影响同字段的另一个指标，维度可全部移除', () => {
  let widget = createDashboardWidget('bar', 0)
  widget = { ...widget, ...assignDashboardField(widget, city, 'columns') }
  widget = { ...widget, ...assignDashboardField(widget, amount, 'rows') }
  widget = { ...widget, ...assignDashboardField(widget, amount, 'rows') }
  widget = { ...widget, ...removeDashboardField(widget, dashboardShelves(widget).rows[0].id) }
  assert.equal(dashboardShelves(widget).rows.length, 1)
  widget = { ...widget, ...removeDashboardField(widget, dashboardShelves(widget).columns[0].id) }
  assert.equal(dashboardShelfPlans(dashboardShelves(widget))[0].axis, undefined)
})

test('行列层级和聚合改变使预览失效，旧配置换轴仅重绘', () => {
  let widget = createDashboardWidget('bar', 0)
  const result = { widgetId: widget.id, rows: [], columns: [], durationMs: 0, categories: ['贵阳'], series: [{ key: 'a', name: '金额', values: [20] }] }
  const before = dashboardDocument({ widgets: [widget] })
  const after = dashboardDocument({ widgets: [{ ...widget, transposeAxes: true }] })
  assert.equal(dashboardPreviewQueryKey(before), dashboardPreviewQueryKey(after))
  const horizontal = dashboardAnalysisOption(after.widgets[0], result, { width: 800, height: 500 }) as any
  assert.equal(horizontal.yAxis.type, 'category')
  assert.equal(horizontal.xAxis.type, 'value')
  widget = { ...widget, ...assignDashboardField(widget, city, 'columns') }
  widget = { ...widget, ...assignDashboardField(widget, product, 'columns') }
  widget = { ...widget, ...assignDashboardField(widget, amount, 'rows') }
  const key = dashboardPreviewQueryKey(dashboardDocument({ widgets: [widget] }))
  widget = { ...widget, ...moveDashboardField(widget, dashboardShelves(widget).columns[1].id, 'columns', 0) }
  assert.notEqual(dashboardPreviewQueryKey(dashboardDocument({ widgets: [widget] })), key)
})

