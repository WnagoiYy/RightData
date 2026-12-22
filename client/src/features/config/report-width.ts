import { useLayoutEffect, useRef, useState } from 'react'

export function useReportViewport(enabled: boolean, mounted = true) {
  const surface = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ availableWidth: 0, bodyWidth: 0 })
  useLayoutEffect(() => {
    const root = surface.current
    const body = root?.querySelector('.ant-table-body')
    if (!enabled || !mounted || !root || !body) return
    const measure = () => {
      const availableWidth = root.clientWidth
      const bodyWidth = body.clientWidth
      if (!bodyWidth) return
      setViewport(old => old.availableWidth === availableWidth && old.bodyWidth === bodyWidth
        ? old : { availableWidth, bodyWidth })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    measure()
    return () => observer.disconnect()
  }, [enabled, mounted])
  return { surface, ...viewport }
}

// Distribute cumulative shares so integer rounding never adds a horizontal scrollbar.
export function distributeWidths(base: number[], natural: number[], available: number) {
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
  const spare = available - sum(base)
  if (spare <= 0 || !base.length) return base
  const deficits = natural.map((width, i) => Math.max(0, width - base[i]))
  const needed = sum(deficits)
  const weights = spare < needed ? deficits : natural
  const total = sum(weights)
  const amount = spare < needed ? spare : spare - needed
  let cumulative = 0
  let allocated = 0
  return base.map((width, i) => {
    cumulative += weights[i]
    const target = Math.round(amount * cumulative / total)
    const share = target - allocated
    allocated = target
    return width + (spare < needed ? 0 : deficits[i]) + share
  })
}

// Cache natural widths only. A percentage limit is resolved again on resize.
const widths = new Map<string, number>()
let pen: CanvasRenderingContext2D | null | undefined
let family: string

export function reportSizer(enabled: boolean | undefined, report: unknown, rows?: Record<string, unknown>[]) {
  const prefix = 'rd:report-width:2:' + JSON.stringify(report) + ':'
  const naturalWidths: number[] = []
  const size = (maximum: number, field: string, title: string, format: unknown, display: (value: unknown) => string, extra = 0) => {
    if (enabled === false) return maximum
    const index = naturalWidths.push(maximum) - 1
    const key = prefix + JSON.stringify([field, title, format, extra])
    let natural = widths.get(key)
    if (!natural) {
      try {
        const saved = Number(sessionStorage.getItem(key))
        if (Number.isSafeInteger(saved) && saved > 0) natural = saved
      } catch { /* Storage may be unavailable in a restricted WebView. */ }
      if (!natural) {
        if (!rows?.length) return maximum
        if (pen === undefined) {
          pen = document.createElement('canvas').getContext('2d')
          family = getComputedStyle(document.body).fontFamily
        }
        if (!pen) return maximum
        // Include cell padding, border, sorter and its gap at the default 13px size.
        pen.font = '600 13px ' + family
        const titleWidth = pen.measureText(title).width
        // Keep short labels intact. Round up to a whole CJK character for odd lengths.
        const heading = titleWidth <= 52 ? titleWidth : Math.ceil(titleWidth / 26) * 13
        let width = Math.max(64, heading + 52)
        pen.font = '13px ' + family
        for (let i = 0; i < Math.min(50, rows.length); i++) {
          const text = display(rows[i][field])
          width = Math.max(width, pen.measureText(text.slice(0, 512)).width + 28 + extra)
        }
        natural = Math.ceil(width)
        try { sessionStorage.setItem(key, String(natural)) } catch { /* Keep the in-memory value. */ }
      }
      widths.set(key, natural)
    }
    naturalWidths[index] = natural
    return Math.min(maximum, natural)
  }
  const fill = (columns: { width?: number | string }[], bodyWidth: number) => {
    if (!naturalWidths.length || !bodyWidth) return
    // Trailing action columns are fixed and never participate in distribution.
    const count = naturalWidths.length
    const reserved = columns.slice(count).reduce((sum, col) => sum + Number(col.width), 0)
    const base = columns.slice(0, count).map(col => Number(col.width))
    const fitted = distributeWidths(base, naturalWidths, bodyWidth - reserved)
    fitted.forEach((width, i) => { columns[i].width = width })
  }
  return { size, fill }
}
