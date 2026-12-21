import { useMenuExpansion } from '../../components/MenuExpansion'
import { missingReportRules } from './report-schema'
import { ReportSeriesSelect } from './ResourceSeries'
import { groupByParent, isPrimaryPage, menuTableTree } from '../../lib/navigation';
import type { ExecuteOptions } from './types'
import { WorkspaceTable } from '../../components/WorkspaceTable';
import { FilterField } from '../../components/FilterField';
import { Failure, ListLoadFailure } from '../../components/Feedback'
import { isAccessDenied } from '../../lib/api'
import { ActivePage } from '../../lib/page-visibility'
import { useIdlePreload } from '../../lib/use-idle-preload'
import { onDemand } from '../../components/onDemand'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  Cascader,
  Alert,
  App,
  Button,
  Dropdown,
  Modal,
  Empty,
  Input,
  InputNumber,
  message,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Tooltip,
} from 'antd'
import { ArrowLeftOutlined, HolderOutlined, FileTextOutlined, FolderOutlined, HistoryOutlined } from '@ant-design/icons'
import type { ColumnsType } from 'antd/es/table'
import {
  CONFIG_KINDS,
  KIND_LABELS,
  asObject,
  configListPath,
  configPath,
  createId,
  dashboardPreviewBody,
  emptyBody,
  findLatest,
  formatError,
  idempotencyKey,
  isConflict,
  toServerKind,
  toWorkspaceKind,
} from './core'
import './config.css'
import type {
  BulletinBody,
  ConfigListResponse,
  ConfigWorkspaceProps,
  ConfigApi,
  MenuBody,
  QueryDefinitionBody,
  QueryResult,
  ReportBody,
  ResourceParameter,
  ResourcePreviewResponse,
  RoleBody,
  ScreenBody,
  ServerConfigKind,
  SharedConfig,
  WorkspaceKind,
} from './types'

const editorLoading = <div className="page-loading"><Spin /></div>
const ReportEditor = onDemand(async () => (await import('./ReportEditor')).ReportEditor, editorLoading)
const DashboardStudio = onDemand(async () => (await import('./DashboardStudio')).DashboardStudio, editorLoading)
const ScreenPackageEditor = onDemand(async () => (await import('./ScreenPackageEditor')).ScreenPackageEditor, editorLoading)
const BulletinEditor = onDemand(async () => (await import('./BulletinEditor')).BulletinEditor, editorLoading)
const ResourceRenderer = onDemand(async () => (await import('./ResourceRenderer')).ResourceRenderer, editorLoading)

type Draft = SharedConfig<Record<string, unknown>> & { seriesPrefix?: string }

type LocalDraftSnapshot = {
  capturedAt: string
  config: Draft
}

type LocalDraftStore = Record<string, LocalDraftSnapshot[]>

const LOCAL_DRAFT_HISTORY_PREFIX = 'rightdata.config.local-history.v1.'
const LOCAL_DRAFT_HISTORY_COUNT = 6
const LOCAL_DRAFT_HISTORY_LIMIT = 1_500_000

function localDraftStorageKey(scope?: string): string | undefined {
  const value = scope?.trim()
  return value ? `${LOCAL_DRAFT_HISTORY_PREFIX}${encodeURIComponent(value)}` : undefined
}

function readDraftStore(scope?: string): LocalDraftStore {
  const key = localDraftStorageKey(scope)
  if (!key) return {}
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).flatMap(([id, snapshots]) => {
      if (!Array.isArray(snapshots)) return []
      const valid = snapshots.filter((item): item is LocalDraftSnapshot => {
        if (!item || typeof item !== 'object') return false
        const value = item as Partial<LocalDraftSnapshot>
        return typeof value.capturedAt === 'string'
          && !!value.config
          && value.config.id === id
          && typeof value.config.version === 'number'
          && !!value.config.body
          && typeof value.config.body === 'object'
          && !Array.isArray(value.config.body)
      })
      return valid.length ? [[id, valid.slice(0, LOCAL_DRAFT_HISTORY_COUNT)]] : []
    }))
  } catch {
    return {}
  }
}

function localDraftHistory(scope: string | undefined, id: string): LocalDraftSnapshot[] {
  return readDraftStore(scope)[id] ?? []
}

function recordLocalDraft(scope: string | undefined, config: Draft): LocalDraftSnapshot[] {
  const key = localDraftStorageKey(scope)
  if (!key) return []
  try {
    const store = readDraftStore(scope)
    const snapshot = { capturedAt: new Date().toISOString(), config: clone(config) }
    store[config.id] = [snapshot, ...(store[config.id] ?? []).filter((item) => item.config.version !== config.version)]
      .slice(0, LOCAL_DRAFT_HISTORY_COUNT)
    while (JSON.stringify(store).length > LOCAL_DRAFT_HISTORY_LIMIT) {
      const oldest = Object.entries(store)
        .flatMap(([id, snapshots]) => snapshots.map((item, index) => ({ id, index, capturedAt: item.capturedAt })))
        .sort((left, right) => left.capturedAt.localeCompare(right.capturedAt))[0]
      if (!oldest) return []
      store[oldest.id].splice(oldest.index, 1)
      if (!store[oldest.id].length) delete store[oldest.id]
    }
    localStorage.setItem(key, JSON.stringify(store))
    return store[config.id] ?? []
  } catch {
    return []
  }
}

function clearLocalDraftHistory(scope: string | undefined, id: string) {
  const key = localDraftStorageKey(scope)
  if (!key) return
  try {
    const store = readDraftStore(scope)
    delete store[id]
    localStorage.setItem(key, JSON.stringify(store))
  } catch {
    // Local history is optional and must not block shared configuration work.
  }
}


function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function dateText(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false })
}

function kindTag(kind: ServerConfigKind) {
  const workspaceKind = toWorkspaceKind(kind)
  const color = ({ report: 'blue', dashboard: 'purple', screen: 'magenta', menu: 'cyan', bulletin: 'gold', query: 'geekblue', role: 'green', all: 'default' } as const)[workspaceKind]
  return <Tag color={color}>{KIND_LABELS[workspaceKind]}</Tag>
}

function Field({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return <label className={`rd-config-field${wide ? ' rd-config-field-wide' : ''}`}><span>{label}</span>{children}</label>
}

function ParameterEditor({ value, onChange }: { value: ResourceParameter[]; onChange: (value: ResourceParameter[]) => void }) {
  const update = (index: number, patch: Partial<ResourceParameter>) => onChange(value.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item))
  return <div className="rd-config-array-editor">
    <div className="rd-config-section-head"><strong>筛选参数</strong><Button size="small" onClick={() => onChange([...value, { key: `param${value.length + 1}`, label: `参数 ${value.length + 1}`, type: 'text' }])}>添加参数</Button></div>
    {!value.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无筛选参数" /> : value.map((parameter, index) => <div className="rd-config-array-row rd-config-parameter-row" key={`${parameter.key}-${index}`}>
      <Input aria-label="参数标识" value={parameter.key} placeholder="参数标识" onChange={(event) => update(index, { key: event.target.value.replace(/[^A-Za-z0-9_-]/g, '') })} />
      <Input aria-label="参数名称" value={parameter.label} placeholder="显示名称" onChange={(event) => update(index, { label: event.target.value })} />
      <Select aria-label="参数类型" value={parameter.type} options={[
        { value: 'text', label: '文本' }, { value: 'number', label: '数字' }, { value: 'date', label: '日期' }, { value: 'select', label: '单选' }, { value: 'multiSelect', label: '多选' },
      ]} onChange={(type) => update(index, { type })} />
      <Tooltip title="必填"><Switch size="small" checked={parameter.required} onChange={(required) => update(index, { required })} /></Tooltip>
      <Button danger type="text" onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}>删除</Button>
      {(parameter.type === 'select' || parameter.type === 'multiSelect') ? <Select className="rd-config-row-extra" mode="tags" value={parameter.options ?? []} placeholder="输入选项并回车" onChange={(options) => update(index, { options })} /> : null}
    </div>)}
  </div>
}

function boundMenuName(resource: SharedConfig) {
  return resource.resourceCode ? '[' + resource.resourceCode + ']' + resource.name : resource.name
}

function nextMenuOrder(items: SharedConfig[], parentId: string, except?: string) {
  if (!parentId) return 0
  return 1 + Math.max(0, ...items.filter(item => item.kind === 'menu' && item.id !== except && !item.body.hidden && item.body.parentId === parentId).map(item => Number(item.body.order || 0)))
}

function MenuEditor({ id, value, menus, resources, refreshResources, onChange }: { refreshResources: () => void; id: string; value: MenuBody; menus: SharedConfig[]; resources: SharedConfig[]; onChange: (value: MenuBody) => void }) {
  const resource = resources.find((item) => item.id === value.resourceId)
  const children = groupByParent(menus, menu => String(menu.body.parentId || ''))
  const descendants = new Set([id])
  for (const parent of descendants) {
    for (const child of children.get(parent) ?? []) descendants.add(child.id)
  }
  const parents = menus.filter(item => !descendants.has(item.id) && !item.body.resourceId && !item.body.page && (!value.system || item.body.system === true))
  const fixedRoot = value.system && isPrimaryPage(value.page)
  const hasChildren = children.has(id)
  return <div className="rd-config-form-grid">
    <Field label="上级菜单"><Select disabled={value.system && (!value.page || fixedRoot)} allowClear={!value.system} showSearch optionFilterProp="label" placeholder={fixedRoot ? '一级菜单' : undefined} value={fixedRoot ? undefined : value.parentId || undefined} options={parents.map((item) => ({ value: item.id, label: item.name }))} onChange={(parentId) => onChange({ ...value, parentId: parentId ?? '', order: nextMenuOrder(menus, parentId ?? '', id) })} /></Field>
    <Field label="排序"><InputNumber min={-9999} max={9999} value={value.order} onChange={(order) => onChange({ ...value, order: order ?? 0 })} /></Field>
    {!value.system && <Field label="绑定资源" wide><Cascader
      aria-label="绑定资源" onOpenChange={open => { if (open) refreshResources() }} disabled={hasChildren} placeholder="不绑定资源时作为目录" allowClear
      showSearch={{filter:(input,path)=>path.some(option=>String(option.label).toLowerCase().includes(input.toLowerCase()))}}
      value={resource ? [resource.kind,resource.id] : undefined}
      options={[...new Set(resources.map(item=>item.kind))].map(kind=>({
        value:String(kind),label:KIND_LABELS[toWorkspaceKind(kind)],
        children:resources.filter(item=>item.kind===kind).map(item=>({value:item.id,label:boundMenuName(item)+(item.body.enabled===true?'':'（已停用）')}))
      }))}
      onChange={(path) => {
      const resourceId = path?.[1]
      const next = resources.find((item) => item.id === resourceId)
      onChange({ ...value, resourceId: resourceId ?? '', resourceKind: (next?.kind ?? '') as MenuBody['resourceKind'] })
    }} /></Field>}
    {value.enabled && resource && resource.body.enabled !== true && <Alert className="rd-config-field-wide" type="warning" showIcon message="绑定资源已停用，此菜单暂不显示在侧栏" />}
    {!value.system && <><Field label="资源类型"><Input disabled value={resource ? KIND_LABELS[toWorkspaceKind(resource.kind)] : '目录'} /></Field><Field label="隐藏导航入口"><Switch checked={value.hidden === true} onChange={hidden => onChange({ ...value, hidden })} /></Field></>}
  </div>
}

function QueryEditor({ value, onChange }: { value: QueryDefinitionBody; onChange: (value: QueryDefinitionBody) => void }) {
  const [queryText, setQueryText] = useState(() => JSON.stringify(value.query ?? {}, null, 2))
  const [queryError, setQueryError] = useState('')
  useEffect(() => { setQueryText(JSON.stringify(value.query ?? {}, null, 2)); setQueryError('') }, [value.query])
  const applyQuery = () => {
    try { onChange({ ...value, sql: '', query: asObject(JSON.parse(queryText)) }); setQueryError('') } catch { setQueryError('结构化查询必须是 JSON 对象') }
  }
  return <div className="rd-config-form-grid">
    <Field label="数据集标识" wide><Input value={value.datasetId} onChange={(event) => onChange({ ...value, datasetId: event.target.value })} placeholder="受权限控制的数据集 ID" /></Field>
    <Field label="受控 SQL" wide><Input.TextArea className="rd-config-code" rows={10} value={value.sql} onChange={(event) => onChange({ ...value, sql: event.target.value, query: undefined })} placeholder="使用命名参数的 SELECT 查询" /></Field>
    <Field label="结构化查询 JSON" wide><Input.TextArea className="rd-config-code" rows={8} value={queryText} status={queryError ? 'error' : undefined} onChange={(event) => setQueryText(event.target.value)} onBlur={applyQuery} /></Field>
    {queryError ? <Alert className="rd-config-field-wide" type="error" showIcon message={queryError} /> : null}
  </div>
}

function RoleEditor({ value, onChange, builtin }: { builtin: boolean; value: RoleBody; onChange: (value: RoleBody) => void }) {
  return <div className="rd-config-form-grid"><Field label="说明" wide><Input.TextArea rows={3} value={value.description} onChange={(event) => onChange({ ...value, description: event.target.value })} /></Field><Field label="启用"><Switch disabled={builtin} checked={value.enabled !== false} onChange={enabled => onChange({ ...value, enabled })} /></Field></div>
}

function EditorBody({ api, refreshResources, draft, items, definitions, previewParams, executePreview, onChange, onSave, bulletinPanel, onBulletinPanelChange }: {
  api: ConfigApi
  refreshResources: () => void
  draft: Draft
  items: SharedConfig[]
  definitions: SharedConfig[]
  previewParams: Record<string, unknown>
  executePreview: (definitionId: string, params: Record<string, unknown>, options?: ExecuteOptions) => Promise<QueryResult>
  onChange: (body: Record<string, unknown>) => void
  onSave: () => void
  bulletinPanel?: 'sources' | 'parameters' | 'settings'
  onBulletinPanelChange: (panel?: 'sources' | 'parameters' | 'settings') => void
}) {
  const workspaceKind = toWorkspaceKind(draft.kind)
  const resources = useMemo(() => items.filter(item => ['report', 'dashboard', 'h5', 'screen'].includes(item.kind)), [items])
  const menus = useMemo(() => items.filter(item => item.kind === 'menu'), [items])
  const body = draft.body
  if (workspaceKind === 'report') return <ReportEditor api={api} value={body as ReportBody} definitions={definitions} resources={resources} onChange={(value) => onChange(value as unknown as Record<string, unknown>)} />
  if (workspaceKind === 'dashboard') return <DashboardStudio api={api} value={body} execute={executePreview} onChange={onChange} />
  if (workspaceKind === 'screen') return <ParameterEditor value={(body as ScreenBody).parameters ?? []} onChange={(parameters) => onChange({ ...body, parameters })} />
  if (workspaceKind === 'bulletin') return <BulletinEditor panel={bulletinPanel} onPanelChange={onBulletinPanelChange} api={api} value={body as BulletinBody} definitions={definitions} params={previewParams} execute={executePreview} onChange={(value) => onChange(value as unknown as Record<string, unknown>)} onSave={onSave} />
  if (workspaceKind === 'menu') return <MenuEditor refreshResources={refreshResources} id={draft.id} value={body as MenuBody} menus={menus} resources={resources} onChange={(value) => onChange(value as unknown as Record<string, unknown>)} />
  if (workspaceKind === 'query') return <QueryEditor value={body as QueryDefinitionBody} onChange={(value) => onChange(value as unknown as Record<string, unknown>)} />
  return <RoleEditor builtin={draft.id === 'role:administrator'} value={body as RoleBody} onChange={(value) => onChange(value as unknown as Record<string, unknown>)} />
}


export function ConfigWorkspace({ api, kind = 'all', onManageMenus, onManagePermissions, onOpenResource, historyScope, className, emptyExtra }: ConfigWorkspaceProps) {
  const { notification, modal } = App.useApp()
  const active = useContext(ActivePage)
  const [items, setItems] = useState<SharedConfig[]>([])
  const [activeKind, setActiveKind] = useState<WorkspaceKind>(kind)
  const [keyword, setKeyword] = useState('')
  const [loading, setLoading] = useState(false)
  const dragSource = useRef<SharedConfig | undefined>(undefined)
  const [dropTarget, setDropTarget] = useState<string>()
  const [ordering, setOrdering] = useState(false)
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState<Draft>()
  const [dirty, setDirty] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [previewParams, setPreviewParams] = useState<Record<string, unknown>>({})
  const [localHistory, setLocalHistory] = useState<LocalDraftSnapshot[]>([])
  const [screenVersion, setScreenVersion] = useState<string>()
  const [previewOpen, setPreviewOpen] = useState(false)
  const [bulletinPanel, setBulletinPanel] = useState<'sources' | 'parameters' | 'settings'>()

  const editor = activeKind === 'dashboard' ? DashboardStudio : activeKind === 'report' ? ReportEditor
    : activeKind === 'bulletin' ? BulletinEditor : activeKind === 'screen' ? ScreenPackageEditor : undefined
  useIdlePreload(editor?.preload)

  const cleanConfig = (item: SharedConfig): SharedConfig => {
    const body = { ...item.body }; delete body.permissions; if (item.kind === 'menu') delete body.roleIds
    return { ...item, body }
  }
  // Menu, report, screen and bulletin editors also need other kinds for bindings.
  const listPath = configListPath(kind === 'dashboard' || kind === 'role' || kind === 'query' ? kind : undefined)
  const [listError, setListError] = useState<unknown>()
  const listRequest = useRef<AbortController | null>(null)
  const load = useCallback(async () => {
    listRequest.current?.abort()
    const request = new AbortController()
    listRequest.current = request
    setListError(undefined)
    setLoading(true)
    try {
      const result = await api.request<ConfigListResponse>(listPath, { signal: request.signal })
      if (!request.signal.aborted) setItems((result.items ?? []).map(cleanConfig))
    } catch (cause) {
      if (request.signal.aborted) return
      if (isAccessDenied(cause)) setItems([])
      setListError(cause)
    } finally {
      if (!request.signal.aborted) setLoading(false)
    }
  }, [api, listPath])
  const loadWhenVisible = kind !== 'menu' || active
  useEffect(() => {
    if (!loadWhenVisible) return
    let active = true
    queueMicrotask(() => { if (active) void load() })
    return () => { active = false; listRequest.current?.abort() }
  }, [load, loadWhenVisible])
  // A list requested before a write may still contain the previous version.
  const finishWrite = () => {
    listRequest.current?.abort()
    setLoading(false)
  }
  useEffect(() => { setActiveKind(kind) }, [kind])
  useEffect(() => { setLocalHistory(draft ? localDraftHistory(historyScope, draft.id) : []) }, [draft?.id, historyScope])

  const definitions = useMemo(() => items.filter((item) => item.kind === 'query'), [items])
  const menuResources = useMemo(() => activeKind === 'menu' || activeKind === 'all'
    ? new Map(items.map(item => [item.id, item])) : undefined, [activeKind, items])
  const visibleItems = useMemo(() => {
    const query = keyword.trim().toUpperCase()
    const code = query.replace(/^\[|\]$/g, '')
    const byCode = /^[A-Z]\d*$/.test(code)
    return items.filter(item => {
      if (!['report', 'dashboard', 'screen', 'menu', 'h5', 'query', 'role'].includes(item.kind)) return false
      if (activeKind !== 'all' && toWorkspaceKind(item.kind) !== activeKind) return false
      if (item.kind === 'menu' && item.body.hidden === true) return false
      if (item.resourceCode && byCode) return item.resourceCode.startsWith(code)
      return !query || `${item.name} ${item.id}`.toUpperCase().includes(query)
    })
  }, [activeKind, items, keyword])

  const open = (item: SharedConfig) => {
    setBulletinPanel(undefined); setPreviewOpen(false)
    setScreenVersion(undefined)
    setDraft(clone(item) as Draft); setDirty(false); setConflict(false); setPreviewParams({})
  }
  const create = (parentId = '') => {
    setBulletinPanel(undefined); setPreviewOpen(false)
    setScreenVersion(undefined)
    const selected = activeKind === 'all' ? 'report' : activeKind
    const serverKind = toServerKind(selected)
    setDraft({ id: createId(serverKind), kind: serverKind, name: serverKind === 'report' ? '' : `新建${KIND_LABELS[selected]}`, body: { ...emptyBody(selected), ...(serverKind === 'menu' ? { parentId, order: nextMenuOrder(items, parentId) } : {}) } as unknown as Record<string, unknown>, ownerId: '', version: 0, updatedAt: '' })
    setDirty(true); setConflict(false); setPreviewParams({}); setLocalHistory([])
  }
  const duplicate = (item: SharedConfig) => {
    setBulletinPanel(undefined); setPreviewOpen(false); setScreenVersion(undefined)
    const body = clone(item.body); delete body.permissions
    setDraft({ id: createId(item.kind), kind: item.kind, name: item.name.slice(0, 196) + ' 副本', body: { ...body, enabled: false }, ownerId: '', version: 0, updatedAt: '' })
    setDirty(true); setConflict(false); setPreviewParams({}); setLocalHistory([])
  }
  const close = () => {
    if (saving) return
    if (!dirty) { setDraft(undefined); return }
    Modal.confirm({ title: '放弃未保存的修改？', okText: '放弃修改', cancelText: '继续编辑', onOk: () => setDraft(undefined) })
  }
  useEffect(() => {
    if (!dirty || !draft) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty, !!draft])
  useEffect(() => {
    if (!active || !dirty || !draft) return
    const beforeNavigate = (event: Event) => {
      event.preventDefault()
      const proceed = (event as CustomEvent<{ proceed: () => void }>).detail.proceed
      Modal.confirm({
        title: '放弃未保存的修改？', okText: '放弃修改', cancelText: '继续编辑',
        onOk: () => {
          setDraft(undefined)
          setDirty(false)
          setConflict(false)
          proceed()
        },
      })
    }
    window.addEventListener('rightdata:before-navigate', beforeNavigate)
    return () => window.removeEventListener('rightdata:before-navigate', beforeNavigate)
  }, [active, dirty, !!draft])
  const protectedBody = (current: Draft, next: Record<string, unknown>) => current.kind === 'menu' && current.body.system === true
    ? { ...current.body, ...Object.fromEntries(['enabled', 'parentId', 'order'].filter(key => key in next).map(key => [key, next[key]])) }
    : next
  const changeBody = (body: Record<string, unknown>) => {
    setDraft(current => {
      if (!current) return current
      let name = current.name
      if (current.kind === 'report' && !current.version) {
        const previous = (current.body as ReportBody).source?.table
        const table = (body as ReportBody).source?.table
        if (table !== previous && (!name.trim() || name === previous?.slice(0, 200))) name = table?.slice(0, 200) ?? ''
      }
      return { ...current, name, body: protectedBody(current, body) }
    })
    setDirty(true); setConflict(false)
  }
  const changeName = (name: string) => { setDraft((current) => current ? { ...current, name } : current); setDirty(true); setConflict(false) }

  const boundId = draft?.kind === 'menu' ? draft.body.resourceId : undefined
  const boundResource = boundId ? items.find(item => item.id === boundId) : undefined
  const draftName = boundResource ? boundMenuName(boundResource) : draft?.name ?? ''

  const persist = async (version: number) => {
    if (!draft) return
    if (draft.kind === 'report' && !draft.version && !draft.seriesPrefix) { message.warning('请选择编号系列'); return }
    if (!draftName.trim()) { message.warning('请输入配置名称'); return }
    if (draft.kind === 'h5') {
      const body = draft.body as BulletinBody
      const sources = body.dataSources ?? []; const parameters = body.parameters ?? []
      if (sources.some(source => !source.key || !source.datasetId || (source.mode === 'visual' ? !source.visualQuery?.table : !source.sql?.trim())) || new Set(sources.map(source => source.key)).size !== sources.length) { message.warning('请完整填写数据源并使用唯一标识'); return }
      if (parameters.some(parameter => !parameter.key || (parameter.optionsMode === 'source' && !sources.some(source => source.key === parameter.optionsSourceKey))) || new Set(parameters.map(parameter => parameter.key)).size !== parameters.length) { message.warning('请检查参数标识和选项数据源'); return }
    }
    if (draft.kind === 'report' && draft.body.source) {
      const report = draft.body as ReportBody
      if (!report.source?.datasetId || !report.source.table || !report.fields?.some(field => field.isShow)) { message.warning('请选择数据表并至少显示一个字段'); return }
      const missing = missingReportRules(report)
      if (missing.length) { message.warning('请先修正「其他设置」中的失效字段：' + missing.join('、')); return }
      if (report.canDrillDown && (!report.drillDownReportId || !report.fields.some(field => field.drillDownField))) { message.warning('请选择下钻报表并设置关联字段'); return }
    }
    setSaving(true)
    try {
      const saved = await api.request<SharedConfig>(configPath(draft.id), {
        method: 'PUT',
        idempotencyKey: idempotencyKey('save', draft.id),
        body: { kind: draft.kind, name: boundId ? draftName.trim().slice(0, 200) : draftName.trim(), body: cleanConfig(draft).body, version,
          seriesPrefix: draft.kind === 'report' && version === 0 ? draft.seriesPrefix : undefined },
      })
      finishWrite()
      setItems((current) => [saved, ...current.filter((item) => item.id !== saved.id)])
      setDraft(saved.kind === 'menu' ? undefined : clone(saved) as Draft)
      setLocalHistory(recordLocalDraft(historyScope, saved as Draft))
      setDirty(false); setConflict(false)
      const newMenu = saved.kind === 'menu' && !draft.version
      if (newMenu && saved.body.parentId) expansion.setOpen(String(saved.body.parentId), true)
      const go = saved.kind === 'report' ? onManageMenus : newMenu ? onManagePermissions : undefined
      if (go) {
        const target = newMenu ? '菜单权限' : '菜单管理'
        modal.confirm({ centered: true, title: (newMenu ? '菜单已新增' : '报表已保存') + '，是否前往' + target + '？',
          okText: '前往' + target, cancelText: '留在当前页', onOk: go })
      } else message.success('配置已保存')
    } catch (cause) {
      if (isConflict(cause)) setConflict(true)
      else message.error(formatError(cause, '保存失败'))
    } finally { setSaving(false) }
  }
  const loadLatestDraft = async () => {
    if (!draft) return
    try {
      const latestItems = ((await api.request<ConfigListResponse>(listPath)).items ?? []).map(cleanConfig)
      setItems(latestItems)
      const latest = findLatest(latestItems, draft.id)
      if (!latest) { message.warning('服务端已不存在此配置'); return }
      setDraft(clone(latest) as Draft); setLocalHistory(localDraftHistory(historyScope, latest.id)); setDirty(false); setConflict(false); message.success('已加载服务器版本')
    } catch (cause) { message.error(formatError(cause, '加载服务器版本失败')) }
  }
  const overwriteLatest = async () => {
    if (!draft) return
    try {
      const latestItems = (await api.request<ConfigListResponse>(listPath)).items ?? []
      const latest = findLatest(latestItems, draft.id)
      await persist(latest?.version ?? 0)
    } catch (cause) { message.error(formatError(cause, '读取最新版本失败')) }
  }
  const remove = async (item: SharedConfig) => {
    if (item.kind === 'menu' && asObject(item.body).system === true) return
    if (item.kind === 'menu' && items.some(child => child.kind === 'menu' && child.body.parentId === item.id)) { message.warning('请先移除或移动子菜单'); return }
    try {
      await api.request(configPath(item.id, item.version), { method: 'DELETE' })
      finishWrite()
      setItems((current) => current.filter((candidate) => candidate.id !== item.id)); clearLocalDraftHistory(historyScope, item.id); if (draft?.id === item.id) setDraft(undefined); message.success('已删除')
    } catch (cause) { message.error(isConflict(cause) ? '配置已被他人更新，列表已刷新' : formatError(cause, '删除失败')); if (isConflict(cause)) void load() }
  }
  const executePreview = async (definitionId: string, params: Record<string, unknown>, options?: ExecuteOptions): Promise<QueryResult> => {
    if (!draft || !['report', 'dashboard', 'h5', 'screen'].includes(draft.kind)) throw new Error('当前配置不可预览')
    const body = draft.kind === 'dashboard' ? dashboardPreviewBody(draft.body, options?.widgetId) : draft.body
    const { signal, ...query } = options ?? {}
    const result = await api.request<ResourcePreviewResponse>('/api/v1/resources/preview', {
      method: 'POST', signal, body: { id: draft.id, kind: draft.kind, body, definitionId: definitionId || undefined, params, ...query },
    })
    if (!result.data) throw new Error('查询未返回数据')
    return result.data
  }
  const restoreLocalDraft = (snapshot: LocalDraftSnapshot) => {
    setDraft((current) => current ? { ...current, name: snapshot.config.name, body: protectedBody(current, cleanConfig(snapshot.config).body) } : current)
    setDirty(true); setConflict(false); message.success(`已载入本机 V${snapshot.config.version} 内容，保存时仍校验当前服务器版本`)
  }

  const reorderMenu = async (from: SharedConfig, to: SharedConfig) => {
    const parentId = from.body.parentId
    if (!parentId || parentId !== to.body.parentId || from.id === to.id || ordering) return
    const siblings = items.filter(item => item.kind === 'menu' && item.body.parentId === parentId && !item.body.hidden)
      .sort((a, b) => Number(a.body.order || 0) - Number(b.body.order || 0) || a.id.localeCompare(b.id))
    const start = siblings.findIndex(item => item.id === from.id)
    const end = siblings.findIndex(item => item.id === to.id)
    if (start < 0 || end < 0) return
    siblings.splice(end, 0, ...siblings.splice(start, 1))
    setOrdering(true)
    try {
      await api.request('/api/v1/menu-order', { method: 'PUT', idempotencyKey: idempotencyKey('order', String(parentId)),
        body: { parentId, items: siblings.map(({ id, version }) => ({ id, version })) } })
      message.success('菜单顺序已保存')
    } catch (cause) {
      message.error(formatError(cause, '菜单排序失败'))
    } finally {
      await load()
      setOrdering(false)
    }
  }
  const canDrag = (item: SharedConfig) => activeKind === 'menu' && !!item.body.parentId && !keyword.trim() && !ordering && !loading && !(item.body.system && isPrimaryPage(String(item.body.page)))
  const numbered = ['report', 'dashboard', 'bulletin', 'screen', 'all'].includes(activeKind)
  const columns: ColumnsType<SharedConfig> = [
    ...(numbered ? [{ title: '编号', dataIndex: 'resourceCode', width: 88, align: 'center' as const, render: (code?: string) => code || '—' }] : []),
    { title: '名称', dataIndex: 'name', ellipsis: true, className: activeKind === 'menu' ? 'rd-menu-name-cell' : undefined, render: (value, record) => <button className="rd-config-name-button" title={activeKind === 'menu' ? value : undefined} type="button" onClick={() => open(record)}>{record.kind === 'menu' && (record.body.resourceId || record.body.page ? <FileTextOutlined aria-hidden /> : <FolderOutlined aria-hidden />)}<strong>{value}</strong>{record.kind === 'menu' && asObject(record.body).system === true && <small>内置</small>}</button> },
    ...(activeKind === 'menu' ? [{ title: '序号', width: 88, render: (_: unknown, record: SharedConfig) => <Space size={4}>{canDrag(record) && <span draggable className="rd-menu-grip" title="拖动调整同级菜单顺序" aria-label={'拖动排序 ' + record.name} onDragStart={event => { dragSource.current = record; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', record.id) }} onDragEnd={() => { dragSource.current = undefined; setDropTarget(undefined) }}><HolderOutlined /></span>}{Number(record.body.order ?? 0)}</Space> }] : []),
    ...(activeKind === 'all' ? [{ title: '类型', dataIndex: 'kind', width: 100, render: (value: ServerConfigKind) => kindTag(value) }] : []),
    { title: '状态', width: activeKind === 'menu' ? 116 : 86, render: (_, record) => {
      if (record.kind === 'menu' && record.body.enabled === true) {
        if (record.body.resourceId) {
          const resource = menuResources?.get(String(record.body.resourceId))
          if (!resource) return <Tag color="warning">资源不存在</Tag>
          if (resource.body.enabled !== true) return <Tag color="warning">资源已停用</Tag>
        }
      }
      return ['report', 'dashboard', 'h5', 'screen', 'menu', 'role'].includes(record.kind) ? <Tag color={(record.kind === 'role' ? asObject(record.body).enabled !== false : asObject(record.body).enabled === true) ? 'success' : 'default'}>{(record.kind === 'role' ? asObject(record.body).enabled !== false : asObject(record.body).enabled === true) ? '启用' : '停用'}</Tag> : <Tag>有效</Tag>
    } },
    { title: '创建人', dataIndex: 'ownerName', width: 120, ellipsis: true, render: (value, record) => value || record.ownerId || '—' },
    { title: '版本', dataIndex: 'version', width: 72, render: (version) => <span className="rd-config-version">V{version}</span> },
    { title: '更新时间', dataIndex: 'updatedAt', width: 172, render: dateText },
    { title: '操作', width: 224, fixed: 'right', render: (_, record) => <Space size={0}>{record.kind === 'menu' && !record.body.page && !record.body.resourceId && <Button type="link" size="small" onClick={() => create(record.id)}>添加子菜单</Button>}<Button type="link" size="small" onClick={() => open(record)}>编辑</Button>{['report', 'dashboard', 'h5'].includes(record.kind) && <Button type="link" size="small" onClick={() => duplicate(record)}>复制</Button>}{['report', 'dashboard', 'h5'].includes(record.kind) && onOpenResource ? <Button type="link" size="small" onClick={() => onOpenResource(record, {})}>打开</Button> : null}{record.id !== 'role:administrator' && !(record.kind === 'menu' && asObject(record.body).system === true) && <Popconfirm title="确认删除此配置？" onConfirm={() => void remove(record)}><Button danger type="link" size="small">删除</Button></Popconfirm>}</Space> },
  ]

  const menuTree = useMemo(() => activeKind === 'menu'
    ? menuTableTree(items.filter(item => item.kind === 'menu'), item => item.body)
    : undefined, [activeKind, items])
  const expansion = useMenuExpansion(menuTree?.all ?? [], menuTree?.expanded ?? [])
  const tableItems = menuTree && !keyword.trim() ? menuTree.rows : visibleItems
  const isResource = draft && ['report', 'dashboard', 'h5', 'screen'].includes(draft.kind)
  const previewDraft = draft?.kind === 'screen' ? { ...draft, previewVersion: screenVersion } : draft
  const conflictActions = useRef({ loadLatestDraft, overwriteLatest })
  conflictActions.current = { loadLatestDraft, overwriteLatest }
  useEffect(() => {
    if (!conflict) return
    const key = `config-conflict:${draft?.id}`
    notification.warning({ key, title: '服务器版本已更新，本地草稿仍已保留。', placement: 'bottomRight', duration: 0,
      actions: <Space wrap><Button size="small" onClick={() => void conflictActions.current.loadLatestDraft()}>加载服务器版本</Button><Button size="small" type="primary" onClick={() => void conflictActions.current.overwriteLatest()}>用本地草稿覆盖</Button></Space>,
      onClose: () => setConflict(false),
    })
    return () => notification.destroy(key)
  }, [conflict, draft?.id, notification])
  const editorBody = draft ? <>
    {!isResource && <div className="rd-config-identity"><Field label={`${KIND_LABELS[toWorkspaceKind(draft.kind)]}名称`} wide><Input aria-label={`${KIND_LABELS[toWorkspaceKind(draft.kind)]}名称`} value={draftName} readOnly={!!boundId} maxLength={200} onChange={(event) => changeName(event.target.value)} /></Field></div>}
    {draft.kind === 'menu' && <Field label="启用"><Switch checked={draft.body.enabled === true} onChange={enabled => changeBody({ ...draft.body, enabled })} /></Field>}
    <EditorBody refreshResources={load} bulletinPanel={bulletinPanel} onBulletinPanelChange={setBulletinPanel} api={api} draft={draft} items={items} definitions={definitions} previewParams={previewParams} executePreview={executePreview} onChange={changeBody} onSave={() => { if (!saving) void persist(draft.version) }} />
    {draft.kind === 'screen' ? <ScreenPackageEditor api={api} resource={draft} configDirty={dirty} selectedVersion={screenVersion} onSelect={setScreenVersion} onPreview={version => { setScreenVersion(version); setPreviewOpen(true) }} /> : null}
  </> : null

  if (draft && isResource) return <section className="rd-config-workspace rd-config-page-editor" aria-label={`${KIND_LABELS[toWorkspaceKind(draft.kind)]}编辑`}>
    <header className="rd-editor-toolbar">
      <Button aria-label="返回列表" icon={<ArrowLeftOutlined />} onClick={close}>返回列表</Button>
      <label className="rd-editor-name"><span>{KIND_LABELS[toWorkspaceKind(draft.kind)]}名称</span><Input aria-label={`${KIND_LABELS[toWorkspaceKind(draft.kind)]}名称`} value={draft.name} maxLength={200} onChange={(event) => changeName(event.target.value)} /></label>
      {draft.resourceCode && <span className="mono" aria-label="资源编号">[{draft.resourceCode}]</span>}
      {draft.kind === 'report' && !draft.version && <ReportSeriesSelect key={draft.id} api={api} value={draft.seriesPrefix}
        onChange={seriesPrefix => { setDraft({ ...draft, seriesPrefix }); setDirty(true) }} />}
      <label className="rd-editor-enabled"><span>启用</span><Switch aria-label="启用" checked={draft.body.enabled === true} onChange={enabled => changeBody({ ...draft.body, enabled })} /></label>
      {draft.kind === 'screen' && <label className="rd-editor-bindings"><span>绑定查询</span><Select aria-label="绑定查询" mode="multiple" maxTagCount="responsive" allowClear showSearch optionFilterProp="label" value={(draft.body.definitionIds as string[]) ?? []} options={definitions.map(item => ({ value: item.id, label: item.name }))} onChange={definitionIds => changeBody({ ...draft.body, definitionIds })} /></label>}
      {draft.kind === 'h5' && <Space size={8}><Button onClick={() => setBulletinPanel('sources')}>数据源</Button><Button onClick={() => setBulletinPanel('parameters')}>参数</Button><Button onClick={() => setBulletinPanel('settings')}>设置</Button></Space>}
      <div className="toolbar-spacer" />
      {dirty && <Tag color="warning">未保存</Tag>}
      {localHistory.length > 0 && <Dropdown menu={{ items: localHistory.map((snapshot, index) => ({ key: String(index), label: `载入 V${snapshot.config.version} · ${dateText(snapshot.capturedAt)}` })), onClick: ({ key }) => restoreLocalDraft(localHistory[Number(key)]) }}><Button aria-label="保存记录" icon={<HistoryOutlined />}>保存记录</Button></Dropdown>}
      <Button onClick={() => setPreviewOpen(value => !value)}>{previewOpen ? '返回编辑' : '预览'}</Button>
      <Button type="primary" loading={saving} onClick={() => void persist(draft.version)}>保存</Button>
    </header>
    <div className="rd-editor-content" hidden={previewOpen}>{editorBody}</div>
    {previewOpen && previewDraft && <div className="rd-config-preview rd-editor-preview"><div className="rd-config-preview-head"><span>{dirty ? '未保存草稿' : '当前配置'}</span>{onOpenResource && <Button size="small" disabled={draft.kind === 'screen' && !screenVersion} onClick={() => onOpenResource(previewDraft, previewParams)}>独立预览</Button>}</div><ResourceRenderer preview resource={previewDraft} params={previewParams} onParamsChange={setPreviewParams} execute={executePreview} /></div>}
  </section>
  return <section className={`rd-config-workspace${className ? ` ${className}` : ''}`}>
    <div className="toolbar rd-config-toolbar">
      {kind === 'all' ? <Segmented value={activeKind} options={[{ value: 'all', label: '全部' }, ...CONFIG_KINDS.map((value) => ({ value, label: KIND_LABELS[value] }))]} onChange={(value) => setActiveKind(value as WorkspaceKind)} /> : null}
      <FilterField label={numbered ? '编号或名称' : '名称'}><Input.Search className="rd-config-search" aria-label="搜索名称或标识" allowClear value={keyword} placeholder={numbered ? '搜索编号、名称或标识' : '搜索名称或标识'} onChange={(event) => setKeyword(event.target.value)} /></FilterField><div className="toolbar-spacer" />
      <Space size={8}>{menuTree && !keyword.trim() && expansion.toggle}<Button aria-label="刷新" onClick={() => void load()} loading={loading}>刷新</Button><Button type="primary" onClick={() => create()}>{activeKind === 'menu' ? '新增一级菜单' : '新增'}{activeKind === 'menu' ? '' : activeKind === 'all' ? '配置' : KIND_LABELS[activeKind]}</Button></Space>
    </div>
    {active && <Failure error={listError} retry={load} />}
    <div className="rd-config-table"><WorkspaceTable className={activeKind === 'menu' ? 'rd-menu-table' : undefined} rowKey="id" size="small" loading={loading || ordering} columns={columns} dataSource={tableItems}
      onRow={record => !canDrag(record) ? {} : {
        className: dropTarget === record.id ? 'rd-menu-drop' : undefined,
        onDragOver: event => {
          const from = dragSource.current
          if (!from || from.body.parentId !== record.body.parentId || from.id === record.id) { setDropTarget(undefined); return }
          event.preventDefault()
          setDropTarget(record.id)
        },
        onDrop: event => {
          event.preventDefault()
          const from = dragSource.current
          dragSource.current = undefined
          setDropTarget(undefined)
          if (from) void reorderMenu(from, record)
        },
      }} expandable={activeKind === 'menu' ? { indentSize: 24, expandedRowKeys: expansion.expandedRowKeys, onExpandedRowsChange: expansion.onExpandedRowsChange } : undefined} pagination={{ pageSize: 20, showSizeChanger: false, showTotal: (total) => `共 ${total} 项` }} scroll={{ x: 980 }} locale={{ emptyText: listError ? <ListLoadFailure title={activeKind === 'role' ? '角色列表加载失败' : '配置列表加载失败'} retry={load} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无配置">{emptyExtra}</Empty> }} /></div>
    <Modal className="rd-config-modal" open={active && !!draft} width={draft?.kind === 'query' ? 900 : 720} title={draft ? `${draft.version ? '编辑' : '新增'}${KIND_LABELS[toWorkspaceKind(draft.kind)]}` : ''} onCancel={close} okText="保存" cancelText="取消" confirmLoading={saving} okButtonProps={{ 'aria-label': '保存', 'aria-busy': saving }} onOk={() => void persist(draft?.version ?? 0)} styles={{ body: { maxHeight: '70vh', overflowY: 'auto' } }}>
      {editorBody}
    </Modal>
  </section>
}

export default ConfigWorkspace










