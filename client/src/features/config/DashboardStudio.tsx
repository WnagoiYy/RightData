import { useEffect, useMemo, useRef, useState } from 'react'
import { useEventCallback } from '../../lib/use-event-callback'
import { Button, ColorPicker, Empty, InputNumber, message, Segmented, Select, Space, Switch, Tabs, Tooltip } from 'antd'
import { BarChartOutlined, CopyOutlined, DashboardOutlined, DeleteOutlined, FileTextOutlined, FundOutlined, LineChartOutlined, NumberOutlined, PieChartOutlined, ReloadOutlined, TableOutlined } from '@ant-design/icons'
import type { LayoutItem } from 'react-grid-layout'
import { useIdlePreload } from '../../lib/use-idle-preload'
import { dashboardWidgetPreload } from './DashboardWidgetView'
import { useDashboardQuery } from './useDashboardQuery'
import { ScaledDashboardCanvas, type DashboardWidgetDrag } from './DashboardCanvas'
import { SourceCatalog } from './SourcePicker'
import { DashboardWorksheet } from './DashboardWorksheet'
import { WidgetPropertyPanel, FilterPropertyPanel } from './DashboardProperties'
import { applyResponsiveLayouts, createDashboardWidget, dashboardAutoHeight, dashboardBreakpoint, dashboardFilterDefaults, widgetCatalog } from './dashboard-utils'
import { dashboardDocument, sameDashboardPreviewQuery, type DashboardDocument } from './dashboard-adapter'
import { createId } from './core'
import type { ConfigApi } from './types'
import type { Execute } from './resource-ui'
import type { DashboardDeviceType, DashboardWidget, DashboardWidgetType } from './dashboard-types'

const widgetIcons: Record<DashboardWidgetType, React.ReactNode> = {
  kpi: <NumberOutlined />, bar: <BarChartOutlined />, line: <LineChartOutlined />, pie: <PieChartOutlined />,
  gauge: <DashboardOutlined />, progress: <FundOutlined />, table: <TableOutlined />, text: <FileTextOutlined />,
}

type StudioProps = { api: ConfigApi; value: Record<string, unknown>; onChange: (value: Record<string, unknown>) => void; execute: Execute }

export function DashboardStudio(props: StudioProps) {
  return <SourceCatalog api={props.api}><Studio {...props} /></SourceCatalog>
}

function Studio({ api, value, onChange, execute }: StudioProps) {
  const document = useMemo(() => dashboardDocument(value), [value])
  const preloadWidgets = useMemo(() => dashboardWidgetPreload(document.widgets), [document.widgets])
  useIdlePreload(preloadWidgets)
  const filterValues = useMemo(() => dashboardFilterDefaults(document.filters), [document.filters])
  const [selectedId, setSelectedId] = useState(document.widgets[0]?.id ?? '')
  const [editingChart, setEditingChart] = useState(false)
  const [tab, setTab] = useState('widget')
  const { results, setResults, loading, load, reset } = useDashboardQuery()
  const [widgetDrag, setWidgetDrag] = useState<DashboardWidgetDrag>()
  const suppressDragClick = useRef(false)
  const previousDocument = useRef(document)
  useEffect(() => {
    const previous = previousDocument.current
    previousDocument.current = document
    if (!sameDashboardPreviewQuery(previous, document)) reset()
  }, [document, reset])
  const selected = document.widgets.find(widget => widget.id === selectedId)
  const update = (patch: Partial<DashboardDocument>) => onChange({ ...document, ...patch })
  const updateWidget = (patch: Partial<DashboardWidget>) => update({ widgets: document.widgets.map(widget => widget.id === selectedId ? { ...widget, ...patch } : widget) })
  const remove = useEventCallback((id: string) => {
    update({
      widgets: document.widgets.filter(widget => widget.id !== id),
      filters: document.filters.map(filter => ({ ...filter, mappings: filter.mappings.filter(mapping => mapping.widgetId !== id) })),
    })
    if (selectedId === id) setSelectedId('')
  })
  const duplicate = useEventCallback((id: string) => {
    const original = document.widgets.find(widget => widget.id === id)
    if (!original) return
    const widget = structuredClone(original)
    widget.id = createId('widget'); widget.title += ' 副本'
    for (const breakpoint of ['lg', 'md', 'sm'] as const) widget.layouts[breakpoint].y = Math.max(0, ...document.widgets.map(item => item.layouts[breakpoint].y + item.layouts[breakpoint].h))
    update({ widgets: [...document.widgets, widget] }); setSelectedId(widget.id)
  })
  const add = (componentType: DashboardWidgetType, droppedItem?: LayoutItem) => {
    const widget = createDashboardWidget(componentType, document.widgets.length)
    for (const breakpoint of ['lg', 'md', 'sm'] as const) { widget.layouts[breakpoint].x = 0; widget.layouts[breakpoint].y = Math.max(0, ...document.widgets.map(item => item.layouts[breakpoint].y + item.layouts[breakpoint].h)) }
    if (droppedItem) {
      const breakpoint = dashboardBreakpoint(document.deviceType)
      widget.layouts[breakpoint] = { ...widget.layouts[breakpoint], x: droppedItem.x, y: droppedItem.y, w: droppedItem.w, h: droppedItem.h }
    }
    setWidgetDrag(undefined)
    update({ widgets: [...document.widgets, widget] }); setSelectedId(widget.id); setTab('widget')
  }
  const startWidgetDrag = (event: React.PointerEvent<HTMLElement>, type: DashboardWidgetType) => {
    if (event.button !== 0 || !event.isPrimary) return
    suppressDragClick.current = false
    event.currentTarget.setPointerCapture(event.pointerId)
    setWidgetDrag({ type, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY })
  }
  const preview = () => load({
    widgets: document.widgets, params: filterValues, execute, initial: !Object.keys(results).length,
  })
  if (editingChart && selected?.analysis?.version === 2) return <div className="rd-dashboard-studio"><DashboardWorksheet key={selected.id} api={api} widget={selected} document={document} execute={execute} onChange={updateWidget} onClose={() => setEditingChart(false)} onResult={result => setResults(previous => ({ ...previous, [result.widgetId]: result }))} /></div>
  return <div className="rd-dashboard-studio">
    <div className="rd-dashboard-studio-toolbar"><div className="dashboard-component-strip" role="toolbar" aria-label="添加看板组件">{widgetCatalog.map(item => <Tooltip key={item.type} title={`点击添加${item.name}，或拖入画布`}><Button className={widgetDrag?.type === item.type ? 'is-dragging' : ''} type="text" size="small" icon={widgetIcons[item.type]} aria-label={`添加${item.name}`} draggable={false} onDragStart={event => event.preventDefault()} onPointerDown={event => startWidgetDrag(event, item.type)} onClick={event => { if (!suppressDragClick.current || event.detail === 0) add(item.type); suppressDragClick.current = false }} /></Tooltip>)}</div><Segmented aria-label="看板终端" value={document.deviceType} options={[{ value: 'desktop', label: '电脑' }, { value: 'tablet', label: '平板' }, { value: 'mobile', label: '手机' }]} onChange={deviceType => update({ deviceType: deviceType as DashboardDeviceType })} /><div className="toolbar-spacer" /><Button aria-label="预览数据" icon={<ReloadOutlined />} loading={loading} onClick={() => void preview()}>预览数据</Button></div>
    <div className="rd-dashboard-studio-workspace"><div className="dashboard-editor-center"><div className="dashboard-editor-canvas-scroll"><ScaledDashboardCanvas dashboard={document} results={results} loading={loading} filterValues={filterValues} editing selectedId={selectedId} onSelect={id => { setSelectedId(id); setTab('widget') }} onLayoutsChange={layouts => {
      const widgets = applyResponsiveLayouts(document.widgets, layouts)
      if (widgets !== document.widgets) update({ widgets })
    }} onRemove={remove} onDuplicate={duplicate} widgetDrag={widgetDrag} onWidgetDragEnd={moved => { suppressDragClick.current = moved; setWidgetDrag(undefined) }} onDropWidget={add} showGrid designSize={{ width: document.designWidth, height: dashboardAutoHeight(document.widgets, dashboardBreakpoint(document.deviceType)) }} /></div></div>
    <aside className="dashboard-properties"><Tabs activeKey={tab} onChange={setTab} items={[
      { key: 'widget', label: '组件', children: selected ? <><div className="rd-dashboard-selection"><strong>{selected.title}</strong><Space size={0}><Button aria-label="复制组件" size="small" type="text" icon={<CopyOutlined />} onClick={() => duplicate(selected.id)} /><Button aria-label="删除组件" size="small" type="text" danger icon={<DeleteOutlined />} onClick={() => remove(selected.id)} /></Space></div><WidgetPropertyPanel api={api} widget={selected} onChange={updateWidget} onEditChart={selected.analysis?.version === 2 ? () => setEditingChart(true) : undefined} /></> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择或添加组件" /> },
      { key: 'filters', label: '全局筛选', children: <FilterPropertyPanel filters={document.filters} widgets={document.widgets} onChange={filters => {
        const keys = filters.map(filter => filter.key).filter(Boolean)
        if (new Set(keys).size !== keys.length) { message.warning('参数标识不能重复'); return }
        update({ filters })
      }} /> },
      { key: 'canvas', label: '画布', children: <div className="dashboard-property-form"><label><span>主题</span><Select value={document.theme} options={[{ value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }]} onChange={theme => update({ theme, canvasColor: theme === 'dark' ? '#111827' : '#f4f7fb' })} /></label><label><span>背景颜色</span><ColorPicker value={document.canvasColor} showText onChangeComplete={color => update({ canvasColor: color.toHexString() })} /></label><label><span>自动刷新</span><Select value={document.refreshSeconds} options={[{ value: 0, label: '关闭' }, { value: 30, label: '30 秒' }, { value: 60, label: '1 分钟' }, { value: 300, label: '5 分钟' }]} onChange={refreshSeconds => update({ refreshSeconds })} /></label><label><span>显示耗时</span><Switch checked={document.showDuration} onChange={showDuration => update({ showDuration })} /></label>{selected && <><label><span>组件宽度</span><InputNumber aria-label="组件宽度" min={1} max={document.deviceType === 'mobile' ? 4 : document.deviceType === 'tablet' ? 8 : 12} value={selected.layouts[dashboardBreakpoint(document.deviceType)].w} onChange={w => updateWidget({ layouts: { ...selected.layouts, [dashboardBreakpoint(document.deviceType)]: { ...selected.layouts[dashboardBreakpoint(document.deviceType)], w: w ?? 1 } } })} /></label><label><span>组件高度</span><InputNumber aria-label="组件高度" min={1} value={selected.layouts[dashboardBreakpoint(document.deviceType)].h} onChange={h => updateWidget({ layouts: { ...selected.layouts, [dashboardBreakpoint(document.deviceType)]: { ...selected.layouts[dashboardBreakpoint(document.deviceType)], h: h ?? 1 } } })} /></label></>}</div> },
    ]} /></aside></div>
  </div>
}




