import { useEffect, useRef, useState } from 'react'
import { Failure } from '../../components/Feedback'
import { useBulletinParameters } from './useBulletinParameters'
import { BulletinFrame, type BulletinFrameHandle } from './BulletinFrame'
import { ImageExportButtons, ResourceViewActions } from './ResourcePresentation'
import { parameterDefaults, ResourceParameterBar, type RendererProps } from './resource-ui'
import type { BulletinBody } from './types'

export function BulletinRenderer({ resource, body, params, onParamsChange, execute }: RendererProps & { body: BulletinBody }) {
  const frame = useRef<BulletinFrameHandle>(null)
  const [revision, setRevision] = useState(0)
  const dynamic = useBulletinParameters(body, params, execute)
  useEffect(() => {
    const parameters = body.parameters ?? []
    if (parameters.length && Object.keys(params).length === 0) onParamsChange(parameterDefaults(parameters))
  }, [body.parameters, onParamsChange, params])
  return <div className="rd-config-runtime rd-bulletin-runtime">
    <Failure error={dynamic.error} />
    <ResourceViewActions onRefresh={() => setRevision(current => current + 1)} filters={dynamic.parameters.length > 0 && <ResourceParameterBar parameters={dynamic.parameters} value={params} onChange={onParamsChange} onSubmit={() => setRevision(current => current + 1)} />}>
      <ImageExportButtons name={resource.name} capture={(format) => frame.current?.capture(format) ?? Promise.reject(new Error('通报内容尚未就绪'))} />
    </ResourceViewActions>
    <BulletinFrame key={revision} ref={frame} body={body} params={params} execute={execute} />
  </div>
}
