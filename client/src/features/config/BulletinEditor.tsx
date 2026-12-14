import { Failure } from '../../components/Feedback'
import { useEffect, useRef, useState } from 'react'
import { onDemand } from '../../components/onDemand'
import { Button, Input, message, Select, Space, Splitter, Table, Modal, Tag, Segmented } from 'antd'
import { formatError } from './core'
import { BulletinDataSources } from './BulletinDataSources'
import { BulletinParameters } from './BulletinParameters'
import { BulletinFrame } from './BulletinFrame'
import { useBulletinParameters } from './useBulletinParameters'
import { ResourceParameterBar, parameterDefaults } from './resource-ui'
import type { BulletinSourceEditorHandle } from './BulletinSourceEditor'
import type { BulletinBody, ConfigApi, ExecuteOptions, QueryResult, SharedConfig } from './types'
const BULLETIN_ASSET_LIMIT = 256 * 1024
const BULLETIN_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const LazyBulletinSourceEditor = onDemand(
  async () => (await import('./BulletinSourceEditor')).BulletinSourceEditor,
  <div className="rd-config-editor-loading">正在加载源码编辑器…</div>,
)
function escapeHtmlAttribute(value: string) { return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
export function BulletinEditor({ api, value, definitions, params, execute, onChange, onSave, panel, onPanelChange }: {
  api: ConfigApi
  value: BulletinBody
  definitions: SharedConfig[]
  params: Record<string, unknown>
  execute: (definitionId: string, params: Record<string, unknown>, options?: ExecuteOptions) => Promise<QueryResult>
  onChange: (value: BulletinBody) => void
  onSave: () => void
  panel?: 'sources' | 'parameters' | 'settings'
  onPanelChange: (panel?: 'sources' | 'parameters' | 'settings') => void
}) {
  const [previewHtml, setPreviewHtml] = useState(value.html || '')
  const [previewWidth, setPreviewWidth] = useState('100%')
  const [localParams, setLocalParams] = useState<Record<string, unknown>>(() => ({ ...parameterDefaults(value.parameters ?? []), ...params }))
  const [revision, setRevision] = useState(0)
  const dynamic = useBulletinParameters(value, localParams, execute)
  useEffect(() => { const timer = window.setTimeout(() => setPreviewHtml(value.html || ''), 350); return () => window.clearTimeout(timer) }, [value.html])
  useEffect(() => { setLocalParams(current => ({ ...parameterDefaults(value.parameters ?? []), ...current })) }, [value.parameters])
  const assetInput = useRef<HTMLInputElement>(null)
  const sourceEditor = useRef<BulletinSourceEditorHandle>(null)
  const sourceTestSequence = useRef(0)
  const [sourceReady, setSourceReady] = useState(false)
  const [formatting, setFormatting] = useState(false)
  const [testingSource, setTestingSource] = useState(false)
  const [testDefinitionId, setTestDefinitionId] = useState(value.definitionIds?.[0] ?? '')
  const [sourceResult, setSourceResult] = useState<QueryResult>()
  const [sourceError, setSourceError] = useState('')
  const definitionNames = new Map(definitions.map((item) => [item.id, item.name]))
  const boundDefinitions = (value.definitionIds ?? []).map((id) => ({ id, name: definitionNames.get(id) ?? id }))

  useEffect(() => {
    sourceTestSequence.current += 1
    if (!(value.definitionIds ?? []).includes(testDefinitionId)) setTestDefinitionId(value.definitionIds?.[0] ?? '')
    setSourceResult(undefined)
    setSourceError('')
    setTestingSource(false)
  }, [localParams, testDefinitionId, value.definitionIds])
  useEffect(() => () => { sourceTestSequence.current += 1 }, [])

  const formatSource = async () => {
    if (!sourceEditor.current) return
    setFormatting(true)
    try {
      const result = await sourceEditor.current.format()
      if (result === 'stale') message.warning('源码在格式化期间已更新，请重试')
      else message[result === 'changed' ? 'success' : 'info'](result === 'changed' ? 'HTML、CSS 和 JavaScript 已格式化' : '当前源码已经是规范格式')
    } catch (cause) {
      message.error(formatError(cause, '源码格式化失败'))
    } finally {
      setFormatting(false)
    }
  }

  const testSource = async () => {
    if (!testDefinitionId) return
    const sequence = ++sourceTestSequence.current
    setTestingSource(true)
    setSourceError('')
    setSourceResult(undefined)
    try {
      const result = await execute(testDefinitionId, localParams)
      if (sequence === sourceTestSequence.current) setSourceResult(result)
    } catch (cause) {
      if (sequence !== sourceTestSequence.current) return
      const error = formatError(cause, '数据源测试失败')
      setSourceError(error)
      message.error(error)
    } finally {
      if (sequence === sourceTestSequence.current) setTestingSource(false)
    }
  }

  const addImageAsset = async (file?: File) => {
    if (!file) return
    if (!BULLETIN_IMAGE_TYPES.has(file.type)) { message.warning('仅支持 PNG、JPEG、WebP 或 GIF 图片'); return }
    if (file.size > BULLETIN_ASSET_LIMIT) { message.warning('图片素材不能超过 256 KiB'); return }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('图片读取失败'))
        reader.onerror = () => reject(reader.error ?? new Error('图片读取失败'))
        reader.readAsDataURL(file)
      })
      const tag = `<img src="${dataUrl}" alt="${escapeHtmlAttribute(file.name)}">`
      const html = `${value.html ?? ''}${tag}`
      if (JSON.stringify({ ...value, html }).length > 900_000) { message.warning('插入后配置接近服务端 1 MiB 限制，请压缩图片'); return }
      if (!sourceEditor.current?.insertText(tag)) { message.warning('源码编辑器尚未就绪'); return }
      message.success('图片素材已插入光标位置')
    } catch (cause) {
      message.error(formatError(cause, '图片素材读取失败'))
    } finally {
      if (assetInput.current) assetInput.current.value = ''
    }
  }
  const legacySources = <div className="rd-config-form-grid">
    <div className="rd-config-source-test rd-config-field-wide">
      <div className="rd-config-section-head"><strong>数据源测试</strong><Space.Compact><Select aria-label="测试数据源" value={testDefinitionId || undefined} placeholder="选择已绑定查询" options={boundDefinitions.map((item) => ({ value: item.id, label: item.name }))} onChange={setTestDefinitionId} /><Button aria-label="测试" loading={testingSource} disabled={!testDefinitionId} onClick={() => void testSource()}>测试</Button></Space.Compact></div>
      <Failure error={sourceError} />
      {sourceResult ? <div className="rd-config-source-result"><Tag color="success">{sourceResult.total} 条</Tag><Table size="small" pagination={false} scroll={{ x: true, y: 180 }} rowKey="__key" dataSource={sourceResult.rows.map((row, index) => ({ ...row, __key: index }))} columns={sourceResult.fields.map((field) => ({ title: field.name, dataIndex: field.name, ellipsis: true, render: (cell: unknown) => cell == null ? '' : typeof cell === 'object' ? JSON.stringify(cell) : String(cell) }))} /></div> : null}
    </div>
  </div>
  const code = <div className="rd-bulletin-code">
    <div className="rd-config-source rd-config-field-wide">
      <div className="rd-config-section-head"><strong>HTML / CSS / JavaScript</strong><Space size={4}><Button size="small" onClick={() => setRevision(current => current + 1)}>刷新预览</Button><Button size="small" loading={formatting} disabled={!sourceReady} onClick={() => void formatSource()}>格式化</Button><Button size="small" disabled={!sourceReady} onClick={() => assetInput.current?.click()}>插入图片</Button><input ref={assetInput} hidden type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(event) => void addImageAsset(event.target.files?.[0])} /></Space></div>
      <div className="rd-config-bulletin-source"><LazyBulletinSourceEditor ref={sourceEditor} value={value.html ?? ''} definitions={[...boundDefinitions, ...(value.dataSources ?? []).map(source => ({ id: source.key, name: source.name, sourceKey: true }))]} parameterKeys={(value.parameters ?? []).map((item) => item.key)} onChange={(html) => onChange({ ...value, html })} onSave={onSave} onFormatRequest={() => void formatSource()} onReadyChange={setSourceReady} /></div>
    </div>
  </div>
  return <div className="rd-bulletin-editor">
    <Failure error={dynamic.error} />
    {dynamic.parameters.length > 0 && <ResourceParameterBar parameters={dynamic.parameters} value={localParams} onChange={setLocalParams} onSubmit={() => setRevision(current => current + 1)} />}
    <Splitter className="rd-bulletin-splitter">
      <Splitter.Panel defaultSize="50%" min="25%">{code}</Splitter.Panel>
      <Splitter.Panel min="25%"><div className="rd-bulletin-preview-toolbar"><Segmented aria-label="预览宽度" options={[{ value: '375px', label: '375' }, { value: '430px', label: '430' }, { value: '100%', label: '自适应' }]} value={previewWidth} onChange={setPreviewWidth} /></div><div className="rd-bulletin-preview-device" style={{ width: previewWidth, maxWidth: '100%' }}><BulletinFrame key={revision} body={{ ...value, html: previewHtml }} params={localParams} execute={execute} title="通报编辑预览" /></div></Splitter.Panel>
    </Splitter>
    <Modal className="rd-config-modal rd-bulletin-settings-modal" open={!!panel} title={panel === 'sources' ? '通报数据源' : panel === 'parameters' ? '通报参数' : '通报设置'} width={panel === 'sources' ? 1100 : panel === 'parameters' ? 900 : 600} footer={<Button type="primary" onClick={() => onPanelChange(undefined)}>完成</Button>} onCancel={() => onPanelChange(undefined)}>
      {panel === 'sources' && <>
        <label className="rd-config-field rd-config-field-wide"><span>绑定查询</span><Select aria-label="绑定查询" mode="multiple" allowClear showSearch optionFilterProp="label" value={value.definitionIds ?? []} options={definitions.map(item => ({ value: item.id, label: item.name }))} onChange={definitionIds => onChange({ ...value, definitionIds })} /></label>
        <BulletinDataSources api={api} value={value.dataSources ?? []} parameters={value.parameters ?? []} params={localParams} execute={execute} onChange={dataSources => onChange({ ...value, dataSources })} />
        {boundDefinitions.length > 0 && legacySources}
      </>}
      {panel === 'parameters' && <BulletinParameters value={value.parameters ?? []} sources={value.dataSources ?? []} onChange={parameters => onChange({ ...value, parameters })} />}
      {panel === 'settings' && <label className="rd-config-field"><span>简介</span><Input.TextArea aria-label="简介" rows={4} value={value.description} onChange={event => onChange({ ...value, description: event.target.value })} /></label>}
    </Modal>
  </div>
}
