import { useEffect, useMemo, useRef } from 'react'
import { usePageVisible } from '../../lib/page-visibility'
import { Button, Skeleton, Space, message } from 'antd'
import { dashboardDocument } from './dashboard-adapter'
import { dashboardAutoHeight, dashboardBreakpoint, dashboardFilterDefaults } from './dashboard-utils'
import { useDashboardQuery } from './useDashboardQuery'
import { useEventCallback } from '../../lib/use-event-callback'
import { ScaledDashboardCanvas } from './DashboardCanvas'
import { onDemand } from '../../components/onDemand'
import { ImageExportButtons, ResourceViewActions, captureElement } from './ResourcePresentation'
import type { RendererProps } from './resource-ui'

const DashboardFilterControl = onDemand(async () => (await import('./DashboardFilterControl')).DashboardFilterControl, <Skeleton.Input active />)

export function StudioDashboardRenderer({ resource, params, onParamsChange, execute, metricBatch }: RendererProps) {
  const visible = usePageVisible()
  const document = useMemo(() => dashboardDocument(resource.body), [resource.body])
  const { results, loading, load, reset } = useDashboardQuery()
  const captureRef = useRef<HTMLDivElement>(null)
  const values = useMemo(() => ({ ...dashboardFilterDefaults(document.filters), ...params }), [document.filters, params])
  const query = useEventCallback((initial: boolean = false) => {
    const missing = document.filters.find(filter => filter.required && (values[filter.key] == null || values[filter.key] === '' || (Array.isArray(values[filter.key]) && !(values[filter.key] as unknown[]).length)))
    if (missing) { message.warning(`请填写${missing.label}`); return }
    return load({ widgets: document.widgets, params: values, execute, metricBatch, initial })
  })
  useEffect(() => {
    reset()
    let active = true
    queueMicrotask(() => { if (active) void query(true) })
    return () => { active = false }
  }, [resource.id, resource.version, query, reset])
  useEffect(() => {
    if (!visible || loading || !document.refreshSeconds) return
    const timer = window.setInterval(() => { if (!window.document.hidden) void query() }, Math.max(10, document.refreshSeconds) * 1000)
    return () => window.clearInterval(timer)
  }, [document.refreshSeconds, loading, query, visible])
  return <div className="rd-config-runtime rd-dashboard-runtime">
    <ResourceViewActions onRefresh={() => void query()} loading={loading} filters={document.filters.length > 0 && (
      <div className="dashboard-filterbar">
        {document.filters.map(filter => <DashboardFilterControl key={filter.id} filter={filter} value={values[filter.key]} onChange={value => onParamsChange({ ...values, [filter.key]: value })} />)}
        <Space>
          <Button onClick={() => onParamsChange(dashboardFilterDefaults(document.filters))}>重置</Button>
          <Button type="primary" loading={loading} onClick={() => void query()}>查询</Button>
        </Space>
      </div>
    )}>
      <ImageExportButtons disabled={loading} name={resource.name} capture={format => captureElement(captureRef.current, format, document.canvasColor)} />
    </ResourceViewActions>
    <div className="dashboard-view-canvas-scroll"><ScaledDashboardCanvas dashboard={document} results={results} loading={loading} filterValues={values} designSize={{ width: document.designWidth, height: dashboardAutoHeight(document.widgets, dashboardBreakpoint(document.deviceType)) }} fitWidth canvasRef={captureRef} /></div>
  </div>
}

