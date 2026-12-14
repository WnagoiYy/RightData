import { Empty, Skeleton } from 'antd'
import { onDemand } from '../../components/onDemand'
import { ResourceFullscreen, useScreenPresentation } from './ResourcePresentation'
import type { RendererProps } from './resource-ui'
import type { BulletinBody, DashboardBody, ReportBody, ScreenBody } from './types'
import './config.css'

const loading = <div className="rd-config-loading"><Skeleton active /></div>
const ReportRenderer = onDemand(async () => (await import('./ReportRenderer')).ReportRenderer, loading)
const SourceReportRenderer = onDemand(async () => (await import('./SourceReportRenderer')).SourceReportRenderer, loading)
const DashboardRenderer = onDemand(async () => (await import('./DashboardRenderer')).DashboardRenderer, loading)
const StudioDashboardRenderer = onDemand(async () => (await import('./StudioDashboardRenderer')).StudioDashboardRenderer, loading)
const ScreenRenderer = onDemand(async () => (await import('./ScreenRenderer')).ScreenRenderer, loading)
const BulletinRenderer = onDemand(async () => (await import('./BulletinRenderer')).BulletinRenderer, loading)

export function ResourceRenderer(props: RendererProps) {
  const screenPresentation = useScreenPresentation()
  if (props.loading) return loading
  if (props.resource.kind === 'report') return (props.resource.body as ReportBody).source ? <SourceReportRenderer {...props} body={props.resource.body as ReportBody} /> : <ReportRenderer {...props} body={props.resource.body as ReportBody} />
  if (props.resource.kind === 'dashboard') return <ResourceFullscreen>{props.resource.body.editorVersion === 2 ? <StudioDashboardRenderer {...props} /> : <DashboardRenderer {...props} body={props.resource.body as DashboardBody} />}</ResourceFullscreen>
  if (props.resource.kind === 'screen') {
    const screen = <ScreenRenderer {...props} body={props.resource.body as ScreenBody} />
    return screenPresentation ? screen : <ResourceFullscreen screen>{screen}</ResourceFullscreen>
  }
  if (props.resource.kind === 'h5') return <ResourceFullscreen><BulletinRenderer {...props} body={props.resource.body as BulletinBody} /></ResourceFullscreen>
  return <Empty description="不支持的资源类型" />
}

