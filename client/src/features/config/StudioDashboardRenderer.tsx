import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePageVisible } from '../../lib/page-visibility'
import { Button, Space, message } from 'antd'
import { dashboardDocument, queryDashboardWidgets } from './dashboard-adapter'
import { dashboardAutoHeight, dashboardBreakpoint, dashboardFilterDefaults } from './dashboard-utils'
import { ScaledDashboardCanvas } from './DashboardCanvas'
import { DashboardFilterControl } from './DashboardFilterControl'
import { ImageExportButtons, ResourceViewActions, captureElement, type RendererProps } from './resource-ui'
import type { DashboardWidgetResult } from './dashboard-types'


export function StudioDashboardRenderer({ resource, params, onParamsChange, execute }: RendererProps) {
  const visible = usePageVisible()
  const document = useMemo(() => dashboardDocument(resource.body), [resource.body])
  const [results, setResults] = useState<Record<string, DashboardWidgetResult>>({})
  const [loading, setLoading] = useState(false)
  const sequence = useRef(0)
  const captureRef = useRef<HTMLDivElement>(null)
  const values = { ...dashboardFilterDefaults(document.filters), ...params }
  const current = useRef({ document, execute, values })
  current.current = { document, execute, values }
  const query = useCallback(async () => {
    const { document, values, execute } = current.current
    const missing = document.filters.find(filter => filter.required && (values[filter.key] == null || values[filter.key] === '' || (Array.isArray(values[filter.key]) && !(values[filter.key] as unknown[]).length)))
    if (missing) { message.warning(`请填写${missing.label}`); return }
    const request = ++sequence.current
    setLoading(true)
    const next = await queryDashboardWidgets(document.widgets, values, execute)
    if (request === sequence.current) { setResults(next); setLoading(false) }
  }, [])
  useEffect(() => { void query(); return () => { sequence.current++ } }, [resource.id, resource.version, query])
  useEffect(() => {
    if (!visible || loading || !document.refreshSeconds) return
    const timer = window.setInterval(() => { if (!window.document.hidden) void query() }, Math.max(10, document.refreshSeconds) * 1000)
    return () => window.clearInterval(timer)
  }, [document.refreshSeconds, loading, query, visible])
  return <div className="rd-config-runtime rd-dashboard-runtime">
    <div className="rd-resource-toolbar">
      <div className="dashboard-filterbar">{document.filters.map(filter => <DashboardFilterControl key={filter.id} filter={filter} value={values[filter.key]} onChange={value => onParamsChange({ ...values, [filter.key]: value })} />)}<Space>{document.filters.length > 0 && <Button onClick={() => onParamsChange(dashboardFilterDefaults(document.filters))}>重置</Button>}<Button type="primary" loading={loading} onClick={() => void query()}>{document.filters.length ? '查询' : '刷新数据'}</Button></Space></div>
      <ResourceViewActions><ImageExportButtons name={resource.name} capture={format => captureElement(captureRef.current, format, document.canvasColor)} /></ResourceViewActions>
    </div>
    <div className="dashboard-view-canvas-scroll"><ScaledDashboardCanvas dashboard={document} results={results} loading={loading && !Object.keys(results).length} filterValues={values} designSize={{ width: document.designWidth, height: dashboardAutoHeight(document.widgets, dashboardBreakpoint(document.deviceType)) }} fitWidth canvasRef={captureRef} /></div>
  </div>
}

