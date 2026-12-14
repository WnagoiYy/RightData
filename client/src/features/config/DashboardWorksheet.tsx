import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Dropdown, Empty, Input, Select, Tabs } from 'antd'
import { ArrowLeftOutlined, DownOutlined, ReloadOutlined, SearchOutlined, SettingOutlined, SwapOutlined, CalendarOutlined } from '@ant-design/icons'
import type { ConfigApi, ReportField } from './types'
import type { DashboardWidget, DashboardWidgetResult } from './dashboard-types'
import type { Execute } from './resource-ui'
import { dashboardPreviewQueryKey, queryDashboardWidgets, type DashboardDocument } from './dashboard-adapter'
import { dashboardFilterDefaults } from './dashboard-utils'
import { assignDashboardField, dashboardShelves, dashboardShelfPlans, isNumericDashboardField, swapDashboardShelves, withDashboardShelves, type DashboardShelf as ShelfName } from './dashboard-shelves'
import { DashboardSourcePanel } from './DashboardSourcePanel'
import { DashboardAnalysisPanel } from './DashboardAnalysisPanel'
import { DashboardWidgetView } from './DashboardWidgetView'
import { DashboardShelf, writeDashboardFieldDrag } from './DashboardShelf'
import { ResourceFilterEditor } from './ResourceFilterEditor'

type Props = { api: ConfigApi; widget: DashboardWidget; document: DashboardDocument; execute: Execute; onChange: (patch: Partial<DashboardWidget>) => void; onClose: () => void; onResult: (result: DashboardWidgetResult) => void }

export function DashboardWorksheet({ api, widget, document, execute, onChange, onClose, onResult }: Props) {
  const [search, setSearch] = useState('')
  const [settings, setSettings] = useState(false)
  const [result, setResult] = useState<DashboardWidgetResult>()
  const [loading, setLoading] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const current = useRef({ execute, onResult, widget, document })
  current.current = { execute, onResult, widget, document }
  const a = widget.analysis!
  const fields = widget.source?.fields ?? []
  const shelves = dashboardShelves(widget)
  const plans = dashboardShelfPlans(shelves)
  const ready = Boolean(widget.source?.table && plans.length && plans.every(plan => plan.axis && (plan.metric.aggregation === 'count' || plan.metric.field)))
  const queryKey = useMemo(() => dashboardPreviewQueryKey({ ...document, widgets: [widget] }), [document, widget])
  useEffect(() => {
    let active = true
    setResult(undefined)
    setLoading(ready)
    if (!ready) return
    const timer = setTimeout(async () => {
      const snapshot = current.current
      const results = await queryDashboardWidgets([snapshot.widget], dashboardFilterDefaults(snapshot.document.filters), snapshot.execute)
      if (active) {
        const next = results[snapshot.widget.id]
        setResult(next)
        setLoading(false)
        snapshot.onResult(next)
      }
    }, 400)
    return () => { active = false; clearTimeout(timer) }
  }, [queryKey, ready, refresh])

  const assign = (field: ReportField | null, shelf: ShelfName) => onChange(assignDashboardField(widget, field, shelf))
  const label = (name: string) => fields.find(field => field.fieldName === name)?.labelName || name
  const metricShelf = plans[0]?.shelf ?? (widget.type === 'progress' || widget.transposeAxes ? 'columns' : 'rows')
  const axisShelf = metricShelf === 'columns' ? 'rows' : 'columns'
  const selectedFields = [...shelves.columns, ...shelves.rows].map(item => item.field).concat(a.encoding.series.field)
  const visible = fields.filter(field => `${field.labelName} ${field.fieldName}`.toLowerCase().includes(search.toLowerCase()))
  const fieldRow = (field: ReportField | null) => {
    const numeric = !field || isNumericDashboardField(field)
    const name = field ? label(field.fieldName) : '记录数'
    return <div key={field?.fieldName ?? '__count'} className={`worksheet-field ${numeric ? 'is-measure' : 'is-dimension'} ${field && selectedFields.includes(field.fieldName) ? 'is-used' : ''}`} draggable onDragStart={event => writeDashboardFieldDrag(event, { field: field?.fieldName ?? null })}>
      <button type="button" aria-label={`添加字段 ${name}`} title={field ? `${field.fieldName} · ${field.dataType}` : name} onClick={() => assign(field, numeric ? metricShelf : axisShelf)}>
        <span className="worksheet-field-symbol">{numeric ? '#' : /DATE|TIME/i.test(field!.dataType) ? '◷' : 'Abc'}</span><span>{name}</span>
      </button>
      <Dropdown trigger={['click']} menu={{ items: [{ key: 'columns', label: '放入列' }, { key: 'rows', label: '放入行' }, ...(field ? [{ key: 'color', label: '放入颜色' }] : [])], onClick: ({ key }) => assign(field, key as ShelfName) }}>
        <Button type="text" size="small" aria-label={`${name}放置位置`} icon={<DownOutlined />} />
      </Dropdown>
    </div>
  }
  const dateField = fields.find(field => field.fieldName === a.time.field) ?? fields.find(field => /DATE|TIME/i.test(field.dataType))
  const dateView = (aligned: boolean) => {
    if (!dateField) return
    let next = { ...widget, ...assignDashboardField(widget, dateField, axisShelf, 'axis') }
    const nextShelves = structuredClone(dashboardShelves(widget))
    const existing = [...nextShelves.columns, ...nextShelves.rows].find(item => item.role === 'dimension' && item.field === dateField.fieldName)
    if (existing) {
      existing.transform = aligned ? 'dayOfMonth' : 'date'
      existing.grain = 'day'
      nextShelves.columns = nextShelves.columns.filter(item => item.id !== existing.id)
      nextShelves.rows = nextShelves.rows.filter(item => item.id !== existing.id)
      nextShelves[axisShelf].push(existing)
      next = { ...widget, ...withDashboardShelves(widget, nextShelves) }
    } else {
      const added = dashboardShelves(next)
      const item = added[axisShelf][added[axisShelf].length - 1]!
      item.transform = aligned ? 'dayOfMonth' : 'date'
      next = { ...next, ...withDashboardShelves(next, added) }
    }
    const analysis = next.analysis!
    analysis.time = { ...analysis.time, field: dateField.fieldName, range: 'relative', count: 3, unit: 'month', anchor: 'latest', endMode: 'anchor', compare: false }
    analysis.encoding.series = { ...analysis.encoding.series, field: aligned ? dateField.fieldName : '', transform: aligned ? 'month' : 'value', values: [], limit: Math.max(3, analysis.encoding.series.limit) }
    analysis.sort = { ...analysis.sort, by: 'axis', direction: 'asc', take: 'first', limit: Math.max(100, analysis.sort.limit), series: 0 }
    if (['difference', 'percentDifference'].includes(analysis.calculation.type)) analysis.calculation = { type: 'none', reset: 'none' }
    onChange({ analysis, type: 'line', transposeAxes: next.transposeAxes })
  }

  return <div className="dashboard-worksheet">
    <div className="worksheet-toolbar">
      <Button aria-label="返回看板" icon={<ArrowLeftOutlined />} onClick={onClose}>返回看板</Button>
      <Input aria-label="图表标题" value={widget.title} onChange={event => onChange({ title: event.target.value })} />
      <Select aria-label="图形类型" value={widget.type} options={[{ value: 'bar', label: '柱状图' }, { value: 'line', label: '折线图' }, { value: 'progress', label: '进度排行' }]} onChange={type => onChange({ type })} />
      <Button aria-label="交换行列" icon={<SwapOutlined />} onClick={() => onChange(swapDashboardShelves(widget))}>交换行列</Button>
      {dateField && <Dropdown trigger={['click']} menu={{ items: [{ key: 'continuous', label: '最新三个月 · 每日趋势' }, { key: 'aligned', label: '最新三个月 · 按月对齐' }], onClick: ({ key }) => dateView(key === 'aligned') }}><Button aria-label="日期视图" icon={<CalendarOutlined />}>日期视图<DownOutlined /></Button></Dropdown>}
      <div className="toolbar-spacer" />
      <Button aria-label="刷新图表" disabled={!ready} loading={loading} icon={<ReloadOutlined />} onClick={() => setRefresh(value => value + 1)} />
      <Button aria-label="设置" type={settings ? 'primary' : 'default'} icon={<SettingOutlined />} onClick={() => setSettings(value => !value)}>设置</Button>
    </div>
    <div className={`worksheet-workspace ${settings ? 'has-settings' : ''}`}>
      <aside className="worksheet-fields">
        <DashboardSourcePanel api={api} widget={widget} onChange={onChange} />
        <Input aria-label="搜索字段" placeholder="搜索字段" prefix={<SearchOutlined />} value={search} onChange={event => setSearch(event.target.value)} allowClear />
        <div className="worksheet-field-list">
          <header>维度</header>{visible.filter(field => !isNumericDashboardField(field)).map(fieldRow)}
          <header>指标</header>{visible.filter(isNumericDashboardField).map(fieldRow)}{!search && fieldRow(null)}
          {!visible.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={fields.length ? '没有匹配字段' : '选择数据表后添加字段'} />}
        </div>
      </aside>
      <main className="worksheet-center">
        <div className="worksheet-shelves">{(['columns', 'rows', 'color'] as const).map(shelf => <DashboardShelf key={shelf} widget={widget} shelf={shelf} onChange={onChange} />)}</div>
        <div className="worksheet-preview">{ready ? <DashboardWidgetView widget={widget} result={result} loading={loading} preview /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择分类字段和汇总指标" />}</div>
      </main>
      {settings && <aside className="worksheet-settings"><Tabs items={[
        { key: 'analysis', label: '分析与样式', children: <div className="dashboard-property-form"><DashboardAnalysisPanel widget={widget} fields={fields} onChange={onChange} showFields={false} collapsible /></div> },
        { key: 'filters', label: '筛选', children: <ResourceFilterEditor fields={fields.map(field => ({ value: field.fieldName, label: label(field.fieldName) }))} value={widget.filterQuery?.rules?.length || widget.filterQuery?.field ? [widget.filterQuery] : []} onChange={rules => onChange({ filterQuery: rules.length === 1 && rules[0].rules ? rules[0] : { logic: 'and', rules } })} /> },
      ]} /></aside>}
    </div>
  </div>
}

