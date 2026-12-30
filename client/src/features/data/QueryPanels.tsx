import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

type QueryMode = 'structured' | 'sql'

export function QueryPanels({ mode, query, children }: { mode: QueryMode; query: ReactNode; children: ReactNode }) {
  const container = useRef<HTMLDivElement>(null)
  const drag = useRef<{ y: number; height: number } | null>(null)
  const [bounds, setBounds] = useState({ available: 600, width: 900 })
  const [sizes, setSizes] = useState<Partial<Record<QueryMode, number>>>({})
  const divider = mode === 'sql' ? 8 : 12
  useLayoutEffect(() => {
    const element = container.current
    if (!element) return
    const measure = () => setBounds(current => {
      const available = Math.max(0, element.clientHeight - divider)
      const width = element.clientWidth
      return current.available === available && current.width === width ? current : { available, width }
    })
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    return () => observer.disconnect()
  }, [divider])
  const { available, width } = bounds
  const defaultSize = mode === 'sql' ? Math.round(available * .6) : width < 460 ? 184 : width < 620 ? 144 : 112
  const minimum = Math.min(mode === 'sql' ? 112 : 76, Math.floor(available * .35))
  const reservedResult = Math.min(mode === 'sql' ? 192 : 240, Math.max(0, available - minimum))
  const maximum = Math.max(minimum, available - reservedResult)
  const height = Math.max(minimum, Math.min(maximum, sizes[mode] ?? defaultSize))
  const resize = (next: number) => setSizes(current => ({ ...current, [mode]: Math.round(Math.max(minimum, Math.min(maximum, next))) }))
  return <div ref={container} className="rd-query-panels" data-mode={mode} style={{ gridTemplateRows: `${height}px ${divider}px minmax(0, 1fr)` }}>
    <div className="rd-query-input">{query}</div>
    <div
      className="rd-query-resizer"
      role="separator"
      tabIndex={0}
      aria-label="调整查询区高度"
      aria-orientation="horizontal"
      aria-valuemin={minimum}
      aria-valuemax={maximum}
      aria-valuenow={height}
      aria-valuetext={`查询区 ${height} 像素`}
      onPointerDown={event => {
        if (event.button !== 0) return
        event.preventDefault()
        event.currentTarget.focus()
        drag.current = { y: event.clientY, height }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={event => { if (drag.current) resize(drag.current.height + event.clientY - drag.current.y) }}
      onPointerUp={event => {
        drag.current = null
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
      }}
      onPointerCancel={() => { drag.current = null }}
      onLostPointerCapture={() => { drag.current = null }}
      onDoubleClick={() => resize(defaultSize)}
      onKeyDown={event => {
        const step = event.shiftKey ? 40 : 16
        const next = event.key === 'ArrowUp' ? height - step : event.key === 'ArrowDown' ? height + step : event.key === 'Home' ? minimum : event.key === 'End' ? maximum : undefined
        if (next !== undefined) { event.preventDefault(); resize(next) }
      }}
    />
    <div className="rd-query-output">{children}</div>
  </div>
}
