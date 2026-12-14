import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ResourceHeaderTarget } from '../../lib/resource-header'
import { Button, ConfigProvider, Dropdown, Popover, message } from 'antd'
import { DownloadOutlined, DownOutlined, FilterOutlined, ReloadOutlined, FullscreenExitOutlined, FullscreenOutlined } from '@ant-design/icons'
import { saveLocalFile } from '../../lib/api'
import { formatError } from './core'
import type { ImageFormat } from './resource-ui'

function exportFileName(name: string, format: ImageFormat): string {
  const safeName = name.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/g, '').slice(0, 80) || 'rightdata'
  return `${safeName}.${format === 'jpeg' ? 'jpg' : 'png'}`
}

function dataUrlBytes(dataUrl: string): Uint8Array {
  const separator = dataUrl.indexOf(',')
  if (separator < 0) throw new Error('图片数据无效')
  const metadata = dataUrl.slice(0, separator)
  const payload = dataUrl.slice(separator + 1)
  if (!metadata.includes(';base64')) return new TextEncoder().encode(decodeURIComponent(payload))
  const binary = atob(payload)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export function ImageExportButtons({ name, capture, disabled = false }: { name: string; disabled?: boolean; capture: (format: ImageFormat) => Promise<string> }) {
  const [exporting, setExporting] = useState<ImageFormat>()
  const saving = useRef(false)
  const save = async (format: ImageFormat) => {
    if (disabled || saving.current) return
    saving.current = true
    setExporting(format)
    try {
      const dataUrl = await capture(format)
      await saveLocalFile(exportFileName(name, format), dataUrlBytes(dataUrl))
      message.success('图片已保存')
    } catch (cause) {
      if (typeof cause === 'object' && cause && 'code' in cause && cause.code === 'canceled') message.info('已取消保存')
      else message.error(formatError(cause, '图片导出失败'))
    } finally {
      saving.current = false
      setExporting(undefined)
    }
  }
  return <Dropdown trigger={['click']} disabled={disabled || !!exporting} getPopupContainer={trigger => trigger.parentElement!}
    menu={{ items: [{ key: 'png', label: 'PNG' }, { key: 'jpeg', label: 'JPEG' }],
      onClick: ({ key }) => void save(key as ImageFormat) }}>
    <Button type="text" aria-label="导出" title="导出" disabled={disabled} icon={<DownloadOutlined />} loading={!!exporting}><span className="resource-action-label">导出 <DownOutlined /></span></Button>
  </Dropdown>
}

const ScreenPresentation = createContext(false)
export function useScreenPresentation() { return useContext(ScreenPresentation) }
const FullscreenAction = createContext<React.ReactNode>(null)

export function ResourceViewActions({ children, onRefresh, loading, filters }: {
  children: React.ReactNode
  onRefresh: () => void
  loading?: boolean
  filters?: React.ReactNode
}) {
  const fullscreen = useContext(FullscreenAction)
  const target = useContext(ResourceHeaderTarget)
  const actions = <div className="rd-resource-toolbar-actions">
    {filters && <Popover trigger="click" placement="bottomRight" getPopupContainer={trigger => trigger.parentElement!}
      content={<ConfigProvider getPopupContainer={trigger => trigger?.parentElement ?? document.body}><div className="resource-action-filters">{filters}</div></ConfigProvider>}>
      <Button type="text" icon={<FilterOutlined />} aria-label="筛选条件" title="筛选条件" />
    </Popover>}
    <Button type="text" icon={<ReloadOutlined />} aria-label="刷新数据" title="刷新数据" loading={loading} onClick={onRefresh}><span className="resource-action-label">刷新数据</span></Button>
    {children}{fullscreen}
  </div>
  return target ? createPortal(actions, target) : actions
}

export function ResourceFullscreen({ children, screen = false, actions }: { children: React.ReactNode; screen?: boolean; actions?: React.ReactNode }) {
  const header = useContext(ResourceHeaderTarget)
  const root = useRef<HTMLDivElement>(null)
  const [fullscreen, setFullscreen] = useState(false)
  useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement === root.current)
    document.addEventListener('fullscreenchange', update)
    return () => document.removeEventListener('fullscreenchange', update)
  }, [])
  useEffect(() => {
    if (!fullscreen) return
    const leaveOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && document.fullscreenElement === root.current) void document.exitFullscreen().catch(() => undefined)
    }
    window.addEventListener('keydown', leaveOnEscape)
    return () => window.removeEventListener('keydown', leaveOnEscape)
  }, [fullscreen])
  const toggle = async () => {
    try {
      if (document.fullscreenElement === root.current) await document.exitFullscreen()
      else {
        if (!root.current?.requestFullscreen) throw new Error('当前环境不支持全屏')
        await root.current.requestFullscreen()
      }
    } catch (cause) {
      message.error(formatError(cause, '全屏切换失败'))
    }
  }
  const fullscreenButton = <Button type={screen ? 'default' : 'text'} size={screen ? 'small' : 'middle'} title={fullscreen ? '退出全屏' : '进入全屏'} aria-label={fullscreen ? '退出全屏' : '进入全屏'} icon={fullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />} onClick={() => void toggle()}>{screen ? null : <span className="resource-action-label">{fullscreen ? '退出全屏' : '全屏'}</span>}</Button>
  return <div ref={root} className={`rd-resource-fullscreen${screen ? ' rd-screen-presentation' : ''}`}>
    {screen && <div className="rd-resource-fullscreen-actions">
      {actions}
      {fullscreenButton}
    </div>}
    <ResourceHeaderTarget.Provider value={fullscreen ? null : header}><FullscreenAction.Provider value={screen ? null : fullscreenButton}><ScreenPresentation.Provider value={screen}>{children}</ScreenPresentation.Provider></FullscreenAction.Provider></ResourceHeaderTarget.Provider>
  </div>
}

export async function captureElement(element: HTMLElement | null, format: ImageFormat, backgroundColor: string): Promise<string> {
  if (!element) throw new Error('图片内容尚未就绪')
  const { toJpeg, toPng } = await import('html-to-image')
  const options = { cacheBust: true, pixelRatio: Math.min(window.devicePixelRatio || 1, 2), backgroundColor }
  return format === 'jpeg' ? toJpeg(element, { ...options, quality: 0.92 }) : toPng(element, options)
}
