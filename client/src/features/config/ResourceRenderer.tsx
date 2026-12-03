import { useEffect, useRef, useState } from 'react'
import { Empty, Skeleton } from 'antd'
import { Failure } from '../../components/Feedback'
import { useBulletinParameters } from './useBulletinParameters'
import { BulletinFrame, type BulletinFrameHandle } from './BulletinFrame'
import { ReportRenderer } from './ReportRenderer'
import { SourceReportRenderer } from './SourceReportRenderer'
import { DashboardRenderer } from './DashboardRenderer'
import { StudioDashboardRenderer } from './StudioDashboardRenderer'
import { ScreenRenderer } from './ScreenRenderer'
import { ImageExportButtons, ResourceFullscreen, ResourceViewActions, useScreenPresentation, parameterDefaults, ResourceParameterBar, type RendererProps } from './resource-ui'
import type { BulletinBody, DashboardBody, ReportBody, ScreenBody } from './types'
import './config.css'
export { ResourceParameterBar, ResultTable } from './resource-ui'

function BulletinRenderer({ resource, body, params, onParamsChange, execute }: RendererProps & { body: BulletinBody }) {
  const frame = useRef<BulletinFrameHandle>(null)
  const [revision, setRevision] = useState(0)
  const dynamic = useBulletinParameters(body, params, execute)
  useEffect(() => {
    const parameters = body.parameters ?? []
    if (parameters.length && Object.keys(params).length === 0) onParamsChange(parameterDefaults(parameters))
  }, [body.parameters, onParamsChange, params])
  return <div className="rd-config-runtime rd-bulletin-runtime">
    <Failure error={dynamic.error} />
    <div className="rd-resource-toolbar">
      {dynamic.parameters.length ? <ResourceParameterBar parameters={dynamic.parameters} value={params} onChange={onParamsChange} onSubmit={() => setRevision(current => current + 1)} /> : null}
      <ResourceViewActions><ImageExportButtons name={resource.name} capture={(format) => frame.current?.capture(format) ?? Promise.reject(new Error('通报内容尚未就绪'))} /></ResourceViewActions>
    </div>
    <BulletinFrame key={revision} ref={frame} body={body} params={params} execute={execute} />
  </div>
}

export function ResourceRenderer(props: RendererProps) {
  const screenPresentation = useScreenPresentation()
  if (props.loading) return <div className="rd-config-loading"><Skeleton active /></div>
  if (props.resource.kind === 'report') return (props.resource.body as ReportBody).source ? <SourceReportRenderer {...props} body={props.resource.body as ReportBody} /> : <ReportRenderer {...props} body={props.resource.body as ReportBody} />
  if (props.resource.kind === 'dashboard') return <ResourceFullscreen>{props.resource.body.editorVersion === 2 ? <StudioDashboardRenderer {...props} /> : <DashboardRenderer {...props} body={props.resource.body as DashboardBody} />}</ResourceFullscreen>
  if (props.resource.kind === 'screen') {
    const screen = <ScreenRenderer {...props} body={props.resource.body as ScreenBody} />
    return screenPresentation ? screen : <ResourceFullscreen screen>{screen}</ResourceFullscreen>
  }
  if (props.resource.kind === 'h5') return <ResourceFullscreen><BulletinRenderer {...props} body={props.resource.body as BulletinBody} /></ResourceFullscreen>
  return <Empty description="不支持的资源类型" />
}

