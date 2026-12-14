import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Empty, Popover, Skeleton } from 'antd'
import { Failure } from '../../components/Feedback'
import { FilterOutlined } from '@ant-design/icons'
import { native } from '../../lib/api'
import { BulletinFrame } from './BulletinFrame'
import { formatError, isAccessRevoked, resourcePath } from './core'
import { onDemand } from '../../components/onDemand'
import { parameterDefaults } from './parameter-defaults'
import type { RendererProps } from './resource-ui'
import type { ScreenBody, SharedConfig } from './types'

const ResourceParameterBar = onDemand(async () => (await import('./resource-ui')).ResourceParameterBar, <Skeleton.Input active />)

type PreparedScreen = { resourceId: string; version: string; entryHtml: string; baseUrl: string; cacheHit: boolean; sha256: string }
const release = (screen?: PreparedScreen) => { if (screen) void native('screen_release', { request: { baseUrl: screen.baseUrl } }).catch(() => {}) }
const unavailable = (cause: unknown) => isAccessRevoked(cause) || (typeof cause === 'object' && cause !== null && 'status' in cause && cause.status === 404)

export function ScreenRenderer({ resource, body, params, onParamsChange, execute, api, preview }: RendererProps & { body: ScreenBody }) {
  const [prepared, setPrepared] = useState<PreparedScreen>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const current = useRef<PreparedScreen | undefined>(undefined)
  const pending = useRef(false)
  const requestSequence = useRef(0)
  const assetRetries = useRef(0)
  const version = preview ? resource.previewVersion : undefined
  const resourceId = resource.id
  const viewport = useRef<HTMLDivElement>(null)
  const [canvas, setCanvas] = useState({ width: 1280, height: 800, scale: 1 })
  const visibleScreen = prepared?.resourceId === resourceId && (!preview || prepared.version === version) ? prepared : undefined

  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (!width || !height) return
      // Keep the desktop composition and scale uniformly, while matching the
      // available aspect ratio so the canvas fills the stage without gutters.
      const scale = Math.min(width / 1280, height / 800)
      setCanvas({ width: width / scale, height: height / scale, scale })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const clear = useCallback(() => {
    release(current.current)
    current.current = undefined
    setPrepared(undefined)
  }, [])

  const prepare = useCallback(async (recoveringAssets = false, preferCache = false) => {
    if (preview && !version) return
    if (!recoveringAssets) assetRetries.current = 0
    const sequence = ++requestSequence.current
    pending.current = true
    setLoading(true); setError('')
    try {
      const result = await native<PreparedScreen>('screen_prepare', { request: { resourceId, version, preview: preview === true, preferCache } })
      if (sequence !== requestSequence.current) { release(result); return }
      const old = current.current
      current.current = result
      setPrepared(result)
      release(old)
    } catch (cause) {
      if (sequence !== requestSequence.current) return
      if (unavailable(cause)) clear()
      setError(formatError(cause, '大屏加载失败'))
    } finally {
      if (sequence === requestSequence.current) { pending.current = false; setLoading(false) }
    }
  }, [clear, preview, resourceId, version])

  const recoverAssets = (baseUrl: string) => {
    if (current.current?.baseUrl !== baseUrl) return
    clear()
    if (assetRetries.current >= 2) {
      setLoading(false)
      setError('大屏资源加载失败，请重试')
      return
    }
    assetRetries.current += 1
    void prepare(true)
  }

  useEffect(() => {
    const parameters = body.parameters ?? []
    if (parameters.length && Object.keys(params).length === 0) onParamsChange(parameterDefaults(parameters))
  }, [body.parameters, onParamsChange, params])

  useEffect(() => {
    const controller = new AbortController()
    const check = async () => {
      if (preview || !api || pending.current || !current.current || controller.signal.aborted) return
      const sequence = requestSequence.current
      try {
        const latest = await api.request<SharedConfig>(resourcePath(resourceId), { signal: controller.signal })
        if (!controller.signal.aborted && sequence === requestSequence.current) {
          if (!latest.publishedVersion?.version || latest.body.enabled === false) {
            requestSequence.current += 1; clear(); setLoading(false); setError(latest.body.enabled === false ? '大屏已停用' : '大屏尚未发布')
          } else if (current.current && (latest.publishedVersion.version !== current.current.version || latest.publishedVersion.sha256 !== current.current.sha256)) {
            await prepare()
          }
        }
      } catch (cause) {
        if (!controller.signal.aborted && sequence === requestSequence.current && unavailable(cause)) { requestSequence.current += 1; clear(); setLoading(false); setError(formatError(cause, '大屏访问权限已失效')) }
      }
    }
    clear(); setError('')
    void prepare(false, !preview).then(() => { if (!controller.signal.aborted) void check() })
    return () => {
      controller.abort()
      requestSequence.current += 1; pending.current = false; release(current.current); current.current = undefined
    }
  }, [api, clear, prepare, preview, resourceId])

  return <div className="rd-screen-runtime" ref={viewport}>
    {(body.parameters ?? []).length ? <Popover trigger="click" getPopupContainer={trigger => trigger.closest('.rd-screen-presentation') as HTMLElement || document.body} content={<ResourceParameterBar parameters={body.parameters ?? []} value={params} onChange={onParamsChange} onSubmit={() => void prepare()} loading={loading} />}><Button className="rd-screen-parameters" size="small" icon={<FilterOutlined />} aria-label="大屏参数" title="大屏参数" /></Popover> : null}
    <Failure error={error} retry={() => void prepare()} />
    {visibleScreen ? <BulletinFrame key={visibleScreen.baseUrl} title="数据大屏" className="rd-screen-frame" style={{ width: canvas.width, height: canvas.height, transform: `scale(${canvas.scale})` }} body={{ ...body, html: visibleScreen.entryHtml }} baseUrl={visibleScreen.baseUrl} params={params} execute={execute} onAssetError={() => recoverAssets(visibleScreen.baseUrl)} /> : <div className="rd-screen-placeholder">{loading ? <Skeleton active /> : !error ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={preview && !version ? '选择资源版本进行预览' : '大屏尚未加载'} /> : null}</div>}
  </div>
}
