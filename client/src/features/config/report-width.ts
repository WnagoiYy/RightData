// Cache natural widths only. A percentage limit is resolved again on resize.
const widths = new Map<string, number>()
let pen: CanvasRenderingContext2D | null | undefined
let family: string

export function reportSizer(enabled: boolean | undefined, report: unknown, rows?: Record<string, unknown>[]) {
  const prefix = 'rd:report-width:2:' + JSON.stringify(report) + ':'
  return (maximum: number, field: string, title: string, format: unknown, display: (value: unknown) => string, extra = 0) => {
    if (enabled === false) return maximum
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
    return Math.min(maximum, natural)
  }
}
