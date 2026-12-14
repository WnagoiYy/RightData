import { useEffect, useMemo, useRef, useState } from 'react'
import { Table } from 'antd'
import type { DashboardWidget, DashboardWidgetResult } from './dashboard-types'
import { dashboardColumnFormat, dashboardColumnWidths, formatDashboardValue } from './dashboard-utils'

export function DashboardTableWidget({ widget, result }: { widget: DashboardWidget; result?: DashboardWidgetResult }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [bodyHeight, setBodyHeight] = useState(120)
  const dataSource = useMemo(() => (result?.rows ?? []).map((row, index) => ({ ...row, __dashboardRowKey: String(index) })), [result])
  const { columns, totalWidth } = useMemo(() => {
    const fields = result?.columns ?? []
    const widths = dashboardColumnWidths(widget, fields.map(column => column.name))
    const totalWidth = Object.values(widths).reduce((sum, width) => sum + width, 0)
    const columns = fields.map(column => {
      const format = dashboardColumnFormat(widget, column.name)
      return {
        title: column.label || column.name,
        dataIndex: column.name,
        key: column.name,
        width: `${(widths[column.name] / (totalWidth || 100)) * 100}%`,
        ellipsis: true,
        render: (value: unknown) => formatDashboardValue(value, format),
      }
    })
    return { columns, totalWidth }
  }, [widget, result?.columns])
  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const update = () => setBodyHeight(Math.max(40, Math.floor(element.clientHeight - 38)))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return <div ref={containerRef} className="dashboard-table-widget"><Table style={{ width: `${totalWidth}%` }} tableLayout="fixed" size="small" rowKey="__dashboardRowKey" columns={columns} dataSource={dataSource} pagination={false} scroll={{ y: bodyHeight }} /></div>
}
