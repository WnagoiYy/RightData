import type { DashboardWidget } from './dashboard-types'

// Shared by every cartesian chart and ranking. These are platform visual tokens,
// not colors or geometry encoded by analysis modes.
export const dashboardChartTheme = {
  text: '#526079', muted: '#8190a9', axis: '#dfe6f1', grid: '#e9eef6',
  reference: '#94a3b8', lineWidth: 3, symbolSize: 7, barWidth: 30,
}

export function dashboardChartPalette(widget: Pick<DashboardWidget, 'color' | 'analysis'>): string[] {
  const theme = [widget.color || '#2563eb', '#7c3aed', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#64748b']
  const overrides = widget.analysis?.version === 2 ? widget.analysis.marks.colors : []
  return Array.from({ length: 24 }, (_, index) => {
    if (overrides[index]) return overrides[index]
    const base = theme[index % theme.length]
    if (index < theme.length) return base
    const factor = [.78, 1.15, .62][Math.floor(index / theme.length) - 1]
    return '#' + [1, 3, 5].map(offset => Math.min(255, Math.round(parseInt(base.slice(offset, offset + 2), 16) * factor)).toString(16).padStart(2, '0')).join('')
  })
}

