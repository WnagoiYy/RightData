import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Empty, Tooltip } from 'antd'
import { CopyOutlined, DeleteOutlined, InfoCircleOutlined } from '@ant-design/icons'
import { Responsive, useContainerWidth, type Layout, type LayoutItem, type ResponsiveLayouts } from 'react-grid-layout'
import { noCompactor, transformStrategy } from 'react-grid-layout/core'
import type { Dashboard, DashboardBreakpoint, DashboardWidgetType, DashboardWidgetResult } from './dashboard-types'
import { dashboardBreakpoint, dashboardWidgetInitialSize, dashboardCanvasScale, dashboardFitWidthScale, DASHBOARD_BREAKPOINTS, DASHBOARD_COLS, toResponsiveLayouts, widgetCatalog } from './dashboard-utils'
import { DashboardWidgetView } from './DashboardWidgetView'
import 'react-grid-layout/css/styles.css'
import './dashboard-studio.css'
export type DashboardWidgetDrag = { type: DashboardWidgetType; pointerId: number; startX: number; startY: number }
type DashboardCanvasProps = {
  dashboard: Dashboard
  results: Record<string, DashboardWidgetResult>
  loading: boolean
  filterValues?: Record<string, unknown>
  editing?: boolean
  selectedId?: string
  onSelect?: (id: string) => void
  onLayoutsChange?: (layouts: ResponsiveLayouts<DashboardBreakpoint>) => void
  onRemove?: (id: string) => void
  onDuplicate?: (id: string) => void
  showGrid?: boolean
  showRulers?: boolean
  canvasSize?: { width: number; height: number }
  transformScale?: number
  canvasRef?: React.Ref<HTMLDivElement>
  widgetDrag?: DashboardWidgetDrag
  onWidgetDragEnd?: (moved: boolean) => void
  onDropWidget?: (type: DashboardWidgetType, item: LayoutItem, layout: Layout) => void
}

type WidgetHeaderProps = Pick<DashboardCanvasProps, 'editing' | 'onRemove' | 'onDuplicate'> & {
  id: string
  title?: string
  helpText?: string
  duration?: number
}

const WidgetHeader = memo(function WidgetHeader({ id, title, helpText, duration, editing, onRemove, onDuplicate }: WidgetHeaderProps) {
  return (
    <div className={`dashboard-widget-head ${editing ? 'dashboard-widget-handle' : ''}`}>
      <span className="dashboard-widget-heading">
        {title !== undefined && <strong>{title}</strong>}
      </span>
      <span className="dashboard-widget-actions">
        {helpText && <Tooltip title={helpText} overlayClassName="dashboard-help-tooltip"><InfoCircleOutlined className="dashboard-widget-help" /></Tooltip>}
        {duration ? <small>{duration} ms</small> : null}
        {editing && <>
          <Tooltip title="复制"><Button size="small" type="text" icon={<CopyOutlined />} onClick={(event) => { event.stopPropagation(); onDuplicate?.(id) }} /></Tooltip>
          <Tooltip title="删除"><Button size="small" danger type="text" icon={<DeleteOutlined />} onClick={(event) => { event.stopPropagation(); onRemove?.(id) }} /></Tooltip>
        </>}
      </span>
    </div>
  )
})

export function DashboardCanvas({
  dashboard,
  results,
  loading,
  filterValues,
  editing,
  selectedId,
  onSelect,
  onLayoutsChange,
  onRemove,
  onDuplicate,
  showGrid,
  showRulers,
  canvasSize,
  transformScale = 1,
  canvasRef,
  widgetDrag,
  onWidgetDragEnd,
  onDropWidget,
}: DashboardCanvasProps) {
  const { width, containerRef, mounted } = useContainerWidth({ initialWidth: canvasSize?.width ?? 1100 })
  const layouts = useMemo(() => toResponsiveLayouts(dashboard.widgets), [dashboard.widgets])
  const positionStrategy = useMemo(() => ({ ...transformStrategy, scale: transformScale }), [transformScale])
  const [dropPreview, setDropPreview] = useState<{ x: number; y: number; w: number; h: number; left: number; top: number; width: number; height: number }>()
  const rulerOffset = showRulers ? 24 : 0
  const rulerWidth = canvasSize?.width ?? Math.max(0, Math.round(width))
  const rulerHeight = canvasSize?.height ?? 1000
  const horizontalTicks = Array.from({ length: Math.floor(rulerWidth / 100) + 1 }, (_, index) => index * 100)
  const verticalTicks = Array.from({ length: Math.floor(rulerHeight / 100) + 1 }, (_, index) => index * 100)
  const activeBreakpoint = dashboardBreakpoint(dashboard.deviceType)

  useEffect(() => {
    if (!editing || !widgetDrag) { setDropPreview(undefined); return }
    // Pointer dragging stays inside the WebView and is not intercepted by Windows file drops.
    let moved = false
    const previewAt = (event: PointerEvent) => {
      const canvas = containerRef.current
      if (!canvas) return
      const rect = canvas.getBoundingClientRect()
      const hit = document.elementFromPoint(event.clientX, event.clientY)
      if (!hit || !canvas.contains(hit) || event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return
      const scale = Math.max(transformScale, 0.01)
      const canvasWidth = canvasSize?.width ?? Math.max(width, 1)
      const cols = DASHBOARD_COLS[activeBreakpoint]
      const gap = 10
      const padding = 10
      const rowHeight = 46
      const colWidth = (canvasWidth - padding * 2 - gap * (cols - 1)) / cols
      const size = dashboardWidgetInitialSize(widgetDrag.type, dashboard.deviceType)
      const itemWidth = size.w * colWidth + Math.max(0, size.w - 1) * gap
      const itemHeight = size.h * rowHeight + Math.max(0, size.h - 1) * gap
      const pointerX = (event.clientX - rect.left) / scale
      const pointerY = (event.clientY - rect.top) / scale
      const x = Math.max(0, Math.min(cols - size.w, Math.round((pointerX - padding - itemWidth / 2) / (colWidth + gap))))
      let y = Math.max(0, Math.round((pointerY - padding - itemHeight / 2) / (rowHeight + gap)))
      // Keep the preview and saved position in the same free grid space.
      const occupied = layouts[activeBreakpoint] ?? []
      let collision
      while ((collision = occupied.find(item => x < item.x + item.w && x + size.w > item.x && y < item.y + item.h && y + size.h > item.y))) y = collision.y + collision.h
      return {
        x, y, w: size.w, h: size.h,
        left: padding + x * (colWidth + gap),
        top: padding + y * (rowHeight + gap),
        width: itemWidth,
        height: itemHeight,
      }
    }
    const crossedThreshold = (event: PointerEvent) => Math.hypot(event.clientX - widgetDrag.startX, event.clientY - widgetDrag.startY) >= 6
    let frame = 0
    let pointer: PointerEvent
    const preview = () => {
      frame = 0
      const next = previewAt(pointer)
      setDropPreview(current => current?.left === next?.left && current?.top === next?.top &&
        current?.width === next?.width && current?.height === next?.height ? current : next)
    }
    const move = (event: PointerEvent) => {
      if (event.pointerId !== widgetDrag.pointerId) return
      moved ||= crossedThreshold(event)
      if (!moved) return
      event.preventDefault()
      pointer = event
      if (!frame) frame = requestAnimationFrame(preview)
    }
    const finish = (event: PointerEvent) => {
      if (event.pointerId !== widgetDrag.pointerId) return
      moved ||= crossedThreshold(event)
      cancelAnimationFrame(frame)
      const preview = moved ? previewAt(event) : undefined
      if (preview) onDropWidget?.(widgetDrag.type, { i: '__toolbar_drop__', x: preview.x, y: preview.y, w: preview.w, h: preview.h }, layouts[activeBreakpoint] ?? [])
      setDropPreview(undefined)
      onWidgetDragEnd?.(moved)
    }
    const cancel = () => { cancelAnimationFrame(frame); setDropPreview(undefined); onWidgetDragEnd?.(true) }
    const keydown = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); cancel() } }
    window.addEventListener('pointermove', move, { passive: false })
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
    window.addEventListener('keydown', keydown)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('keydown', keydown)
    }
  }, [editing, widgetDrag, onWidgetDragEnd, onDropWidget, transformScale, canvasSize, width, activeBreakpoint, dashboard.deviceType, layouts, containerRef])

  return (
    <div
      ref={canvasRef}
      className={`dashboard-canvas-shell ${showRulers ? 'with-rulers' : ''}`}
      style={{
        width: canvasSize ? canvasSize.width + rulerOffset : '100%',
        minHeight: canvasSize ? canvasSize.height + rulerOffset : '100%',
        paddingTop: rulerOffset,
        paddingLeft: rulerOffset,
      }}
    >
      {showRulers && <>
        <div className="dashboard-ruler-corner" />
        <div className="dashboard-ruler dashboard-ruler-horizontal">{horizontalTicks.map((tick) => <span key={tick} style={{ left: tick }}>{tick}</span>)}</div>
        <div className="dashboard-ruler dashboard-ruler-vertical">{verticalTicks.map((tick) => <span key={tick} style={{ top: tick }}>{tick}</span>)}</div>
      </>}
      <div
        ref={containerRef}
        className={`dashboard-canvas dashboard-theme-${dashboard.theme} ${showGrid ? 'show-grid' : ''}`}
        style={{
          backgroundColor: dashboard.canvasColor,
          width: canvasSize ? canvasSize.width : showRulers ? 'calc(100% - 24px)' : '100%',
          minHeight: canvasSize?.height ?? '100%',
        }}
      >
        {dashboard.canvasImage && <div className="dashboard-canvas-background" style={{ backgroundImage: `url(${JSON.stringify(dashboard.canvasImage)})` }} />}
        {dropPreview && <div className="dashboard-drop-preview" style={{ left: dropPreview.left, top: dropPreview.top, width: dropPreview.width, height: dropPreview.height }} />}
        {!dashboard.widgets.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无组件" style={{ width: 320, marginLeft: 20 }} />}
        {mounted && (
          <Responsive<DashboardBreakpoint>
            width={width}
            style={{ minHeight: canvasSize?.height ?? '100%' }}
            layouts={layouts}
            breakpoints={DASHBOARD_BREAKPOINTS}
            cols={DASHBOARD_COLS}
            rowHeight={46}
            margin={[10, 10]}
            containerPadding={[10, 10]}
            positionStrategy={positionStrategy}
            compactor={noCompactor}
            dragConfig={{ enabled: Boolean(editing), handle: '.dashboard-widget-handle' }}
            resizeConfig={{ enabled: Boolean(editing) }}
            onLayoutChange={(_, allLayouts) => editing && onLayoutsChange?.(allLayouts)}
          >
            {dashboard.widgets.map((widget) => {
              const hideTitle = widget.type === 'kpi' || widget.hideTitle
              const showHeader = Boolean(editing || !hideTitle || widget.helpText || (dashboard.showDuration && results[widget.id]?.durationMs))
              return (
                <div key={widget.id} data-widget-id={widget.id} tabIndex={editing ? 0 : undefined} role={editing ? 'button' : undefined} aria-label={editing ? `布局组件 ${widget.title}` : undefined} className={`dashboard-widget type-${widget.type} ${selectedId === widget.id ? 'is-selected' : ''} ${showHeader ? '' : 'without-header'} ${widget.type === 'text' && widget.textTransparent ? 'is-transparent' : ''}`} onClick={() => onSelect?.(widget.id)} onKeyDown={event => {
                  if (!editing || event.target !== event.currentTarget || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
                  event.preventDefault()
                  const active = layouts[activeBreakpoint] ?? []
                  onLayoutsChange?.({ ...layouts, [activeBreakpoint]: active.map(item => item.i !== widget.id ? item : { ...item, x: Math.min(DASHBOARD_COLS[activeBreakpoint] - item.w, Math.max(0, item.x + (event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0))), y: Math.max(0, item.y + (event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0)) }) })
                }}>
                  <WidgetHeader id={widget.id} editing={editing} onRemove={onRemove} onDuplicate={onDuplicate}
                    title={hideTitle ? undefined : widget.title || widgetCatalog.find(item => item.type === widget.type)?.name}
                    helpText={widget.helpText} duration={dashboard.showDuration ? results[widget.id]?.durationMs : undefined} />
                  <div className="dashboard-widget-body"><DashboardWidgetView widget={widget} result={results[widget.id]} loading={loading && !results[widget.id]} preview={editing} filterValues={widget.type === 'text' ? filterValues : undefined} /></div>
                </div>
              )
            })}
          </Responsive>
        )}
      </div>
    </div>
  )
}

export function ScaledDashboardCanvas({
  designSize,
  showRulers,
  fitWidth,
  ...canvasProps
}: Omit<DashboardCanvasProps, 'canvasSize' | 'transformScale'> & { designSize: { width: number; height: number }; fitWidth?: boolean }) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const rulerOffset = showRulers ? 24 : 0
  const naturalWidth = designSize.width + rulerOffset
  const minimumHeight = designSize.height + rulerOffset
  const [availableWidth, setAvailableWidth] = useState(naturalWidth)
  const [naturalHeight, setNaturalHeight] = useState(minimumHeight)

  useEffect(() => {
    const viewport = viewportRef.current
    const content = contentRef.current
    if (!viewport || !content) return
    const measure = () => {
      setAvailableWidth(Math.max(1, viewport.clientWidth))
      setNaturalHeight(Math.max(minimumHeight, content.scrollHeight))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    observer.observe(content)
    return () => observer.disconnect()
  }, [minimumHeight])

  const scale = fitWidth ? dashboardFitWidthScale(availableWidth, naturalWidth) : dashboardCanvasScale(availableWidth, naturalWidth)
  return (
    <div ref={viewportRef} className={`dashboard-canvas-viewport${fitWidth ? ' is-fit-width' : ''}`}>
      <div className="dashboard-canvas-scale-stage" style={{ width: naturalWidth * scale, height: naturalHeight * scale }}>
        <div
          ref={contentRef}
          className="dashboard-canvas-scale-content"
          style={{ width: naturalWidth, minHeight: minimumHeight, transform: `scale(${scale})` }}
        >
          <DashboardCanvas {...canvasProps} showRulers={showRulers} canvasSize={designSize} transformScale={scale} />
        </div>
      </div>
    </div>
  )
}



