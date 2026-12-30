import { createExportStamp, saveStamped } from '../data/export-stamp'
import { SqlCatalog } from './SqlCatalog'
import { useDataCatalog } from './use-data-catalog'
import { WorkspaceTable } from '../../components/WorkspaceTable';
import { FilterField } from '../../components/FilterField';
import {
  App,
  Button,
  Checkbox,
  Empty,
  Form,
  Input,
  Modal,
  Pagination,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import {
  ApiOutlined,
  BarsOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  FieldBinaryOutlined,
  FilterOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  TableOutlined,
  ToolOutlined,
} from '@ant-design/icons'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DATA_TYPES,
  FILTER_OPERATORS,
  coerceFilterValue,
  createIdempotencyKey,
  encodePath,
  errorMessage,
  formatCell,
  hasPermission,
  parseEditorValue,
  settleOperation,
  stableOperation,
  stableRowFilter,
} from './data-utils'
import type {
  DataFeatureProps,
  DataField,
  DataFilter,
  DataJob,
  ExportJobReceipt,
  FieldDefinition,
  FilterOperator,
  MutationResult,
  QueryResult,
  JobState,
} from './types'
import { DataJobHistory, useRecoverableJob } from './job-recovery'
import { ExcelExportNotice, excelDownloadLimit } from './ExcelExportNotice'
import { QueryPanels } from './QueryPanels'
import './data-workspace.css'

const SqlEditor = lazy(() => import('./SqlEditor'))

type QueryMode = 'structured' | 'sql'

type FilterDraft = {
  id: string
  field: string
  operator: FilterOperator
  value: string
}

type SchemaAction =
  | { kind: 'add' }
  | { kind: 'rename'; field: DataField }
  | { kind: 'alter'; field: DataField }
  | null

type DraftField = FieldDefinition & { key: string }

const typeOptions = DATA_TYPES.map((value) => ({ value, label: value }))
const terminalJobStates = new Set<JobState>(['succeeded', 'failed', 'canceled', 'expired'])

function makeDraftField(index = 0): DraftField {
  return {
    key: `${Date.now()}-${Math.random()}-${index}`,
    name: index === 0 ? 'id' : '',
    dataType: index === 0 ? 'BIGINT' : 'VARCHAR',
    nullable: index !== 0,
    primaryKey: index === 0,
    unique: false,
  }
}

function filterFromDraft(draft: FilterDraft, fields: DataField[]): DataFilter | null {
  if (!draft.field) return null
  const operator = FILTER_OPERATORS.find((item) => item.value === draft.operator)
  if (operator?.unary) return { field: draft.field, op: draft.operator }
  const field = fields.find((item) => item.name === draft.field)
  if (operator?.multiple) {
    const values = draft.value.split(',').map((value) => value.trim()).filter(Boolean)
      .map((value) => coerceFilterValue(value, field))
    if (!values.length) return null
    return { field: draft.field, op: draft.operator, values }
  }
  if (draft.value === '') return null
  return { field: draft.field, op: draft.operator, value: coerceFilterValue(draft.value, field) }
}

function RecordFields({ fields }: { fields: DataField[] }) {
  return <>
    {fields.map((field) => (
      <Form.Item
        key={field.name}
        name={field.name}
        label={<span>{field.name} <small>{field.dataType}</small></span>}
        rules={[{ required: !field.nullable && field.default === undefined, message: `请输入 ${field.name}` }]}
      >
        {field.dataType === 'BOOLEAN'
          ? <Select allowClear options={[{ value: true, label: 'true' }, { value: false, label: 'false' }]} />
          : <Input allowClear placeholder={field.nullable ? '留空写入 NULL' : undefined} />}
      </Form.Item>
    ))}
  </>
}

function exportResultLabel(value: unknown): string | undefined {
  if (typeof value === 'string') {
    try {
      return exportResultLabel(JSON.parse(value) as unknown)
    } catch {
      return undefined
    }
  }
  if (!value || typeof value !== 'object') return undefined
  const name = (value as { name?: unknown }).name
  if (typeof name !== 'string' || !name.trim()) return undefined
  return name.replace(/\.ndjson$/i, '')
}

function queryColumnWidth(field: DataField, rows: Record<string, unknown>[]) {
  const textWidth = (text: string, ascii: number, wide: number) => Array.from(text.slice(0, 100)).reduce((width, char) => width + (char.charCodeAt(0) < 128 ? ascii : wide), 0)
  const headerWidth = Math.max(textWidth(field.name, 8, 14), textWidth(field.dataType, 6, 11)) + 28
  const contentWidth = rows.slice(0, 32).reduce((width, row) => Math.max(width, textWidth(formatCell(row[field.name]), 8, 14) + 28), 0)
  return Math.ceil(Math.max(96, Math.min(240, Math.max(headerWidth, contentWidth))))
}

export function DataWorkspace({ api, permissions, taskScope }: DataFeatureProps) {
  const { message, notification, modal } = App.useApp()
  const [queryMode, setQueryMode] = useState<QueryMode>('structured')
  const [selectedFields, setSelectedFields] = useState<string[]>([])
  const [filterLogic, setFilterLogic] = useState<'and' | 'or'>('and')
  const [filters, setFilters] = useState<FilterDraft[]>([])
  const [orderField, setOrderField] = useState('')
  const [orderDirection, setOrderDirection] = useState<'ASC' | 'DESC'>('ASC')
  const insertSQL = useRef<((text: string) => void) | undefined>(undefined)
  const selectedSQL = useRef<(() => string | undefined) | undefined>(undefined)
  const [sql, setSql] = useState('')
  const [result, setResult] = useState<QueryResult | null>(null)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [loading, setLoading] = useState(false)
  const [recordOpen, setRecordOpen] = useState(false)
  const [editingRow, setEditingRow] = useState<Record<string, unknown> | null>(null)
  const [recordSaving, setRecordSaving] = useState(false)
  const [schemaOpen, setSchemaOpen] = useState(false)
  const [schemaAction, setSchemaAction] = useState<SchemaAction>(null)
  const [schemaSaving, setSchemaSaving] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [createTableName, setCreateTableName] = useState('')
  const [draftFields, setDraftFields] = useState<DraftField[]>([makeDraftField()])
  const [exportFileBase, setExportFileBase] = useState('')
  const [exportSaving, setExportSaving] = useState(false)
  const [exportSubmitting, setExportSubmitting] = useState(false)
  const exportSubmittingRef = useRef(false)
  const [resultAction, setResultAction] = useState<'copy' | 'export'>()
  const resultBusy = useRef(false)
  const [recordForm] = Form.useForm<Record<string, unknown>>()
  const [schemaForm] = Form.useForm<{ name: string; dataType: string; nullable: boolean; default?: string }>()

  const canRead = hasPermission(permissions, 'data.read')
  const { datasets, datasetId, setDatasetId, tables, views, tableName, setTableName, fields, metaLoading, refreshSchema, refreshTables } =
    useDataCatalog(api, canRead)
  const isView = views.includes(tableName)
  const canWrite = !isView && hasPermission(permissions, 'data.write')
  const canSchema = hasPermission(permissions, 'schema.manage')
  const canSQL = hasPermission(permissions, 'sql.execute')
  const canExport = hasPermission(permissions, 'data.export')
  const canReadExportJobs = canExport || hasPermission(permissions, 'jobs.read')
  const reportJobError = useCallback((value: string) => { message.error(value) }, [message])
  const resolveExportLabel = useCallback((job: DataJob) => exportResultLabel(job.result), [])
  const applyExportReference = useCallback((_job: DataJob, reference: { label: string }) => {
    setExportFileBase(reference.label)
  }, [])
  const {
    job: exportJob,
    references: exportJobReferences,
    activeReference: activeExportReference,
    noticeRevision: exportNoticeRevision,
    rememberSubmitted: rememberSubmittedExport,
  } = useRecoverableJob({
    api,
    canReadJobs: canReadExportJobs,
    kind: 'export',
    taskScope,
    fallbackLabel: '导出任务',
    onError: reportJobError,
    onRecovered: applyExportReference,
    resolveLabel: resolveExportLabel,
  })

  const tableBasePath = datasetId && tableName
    ? `/api/v1/datasets/${encodePath(datasetId)}/tables/${encodePath(tableName)}`
    : ''

  const queryScope = queryMode === 'sql' ? datasetId : tableBasePath
  const pendingQuery = useRef<AbortController | undefined>(undefined)
  const activeTable = useRef(tableBasePath)
  activeTable.current = tableBasePath

  useEffect(() => {
    setLoading(false)
    setResult(null)
    setFilters([])
    setPage(1)
    return () => pendingQuery.current?.abort()
  }, [queryMode, queryScope])

  useEffect(() => {
    if (!tableName || !fields.length) return
    const names = new Set(fields.map(field => field.name))
    setSelectedFields(current => current.filter(name => names.has(name)))
    setOrderField(current => names.has(current) ? current : '')
    setSql(current => current || `SELECT * FROM "${tableName.replace(/"/g, '""')}" LIMIT 100`)
  }, [fields, tableName])

  const buildStructuredFilters = useCallback((): DataFilter[] => {
    const rules = filters.map((filter) => filterFromDraft(filter, fields)).filter((filter): filter is DataFilter => Boolean(filter))
    if (rules.length <= 1) return rules
    return [{ logic: filterLogic, rules }]
  }, [fields, filterLogic, filters])

  const requestRows = useCallback(async (path: string, body: unknown, targetPage: number, size?: number) => {
    if (!tableBasePath || activeTable.current !== tableBasePath) return
    pendingQuery.current?.abort()
    const controller = new AbortController()
    pendingQuery.current = controller
    const { signal } = controller
    setLoading(true)
    try {
      const response = await api.request<QueryResult>(path, { method: 'POST', body, signal })
      if (signal.aborted || activeTable.current !== tableBasePath) return
      setResult(response)
      setPage(targetPage)
      if (size !== undefined) setPageSize(size)
    } catch (error) {
      if (!signal.aborted) message.error(errorMessage(error))
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [api, message, tableBasePath])

  const runStructuredQuery = useCallback((targetPage = page, targetPageSize = pageSize) =>
    requestRows(`${tableBasePath}/query`, {
      fields: selectedFields,
      filters: buildStructuredFilters(),
      orderBy: orderField ? [{ field: orderField, direction: orderDirection }] : [],
      limit: targetPageSize,
      offset: (targetPage - 1) * targetPageSize,
    }, targetPage, targetPageSize),
  [buildStructuredFilters, orderDirection, orderField, page, pageSize, requestRows, selectedFields, tableBasePath])

  const runSqlQuery = useCallback(async () => {
    const statement = selectedSQL.current?.() ?? sql
    if (!datasetId || loading) return
    if (!statement.trim()) {
      message.warning('选中内容为空，请重新选择 SQL')
      return
    }
    pendingQuery.current?.abort()
    const controller = new AbortController()
    pendingQuery.current = controller
    const { signal } = controller
    const path = '/api/v1/datasets/' + encodePath(datasetId) + '/sql:execute'
    setLoading(true)
    try {
      type Response = QueryResult & { confirm?: boolean; changed?: boolean }
      let response = await api.request<Response>(path, { method: 'POST', body: { sql: statement }, signal })
      if (signal.aborted) return
      if (response.confirm) {
        const ok = await modal.confirm({
          title: '确认执行写入或结构变更？',
          content: <><p>将修改「{datasets.find(item => item.id === datasetId)?.name}」中的数据或结构，删除和覆盖操作无法撤销。</p>
            <pre style={{ maxHeight: '32vh', overflow: 'auto', whiteSpace: 'pre-wrap' }}>{statement}</pre></>,
          centered: true, okText: '确认执行', cancelText: '取消', okButtonProps: { danger: true },
        })
        if (!ok || signal.aborted) return
        const operation = stableOperation('sql', { datasetId, sql: statement, taskScope })
        response = await api.request<Response>(path, { method: 'POST', body: { sql: statement, confirm: true }, idempotencyKey: operation.key, signal })
        settleOperation(operation)
      }
      if (signal.aborted) return
      setResult(response)
      if (response.changed) {
        message.success('SQL 执行成功')
        void refreshTables()
      }
    } catch (error) {
      if (!signal.aborted) message.error(errorMessage(error))
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [api, datasetId, datasets, loading, message, modal, refreshTables, sql, taskScope])

  const runQuery = useCallback(() => queryMode === 'structured' ? runStructuredQuery(1, pageSize) : runSqlQuery(), [pageSize, queryMode, runSqlQuery, runStructuredQuery])

  const saveResult = async (action: 'copy' | 'export') => {
    if (!canExport || !result?.rows.length || loading || resultBusy.current) return
    resultBusy.current = true
    setResultAction(action)
    try {
      const names = result.fields.map(field => field.name)
      const cells = [names, ...result.rows.map(row => names.map(name => {
        const value = row[name]
        return value == null ? null : typeof value === 'number' || typeof value === 'boolean' ? value : formatCell(value)
      }))]
      if (action === 'copy') {
        const escape = (value: unknown) => {
          const text = String(value ?? '')
          const safe = /^\s*[=+@-]/.test(text) && !/^[+-]?\d+(\.\d+)?$/.test(text) ? "'" + text : text
          return /["\t\r\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe
        }
        await navigator.clipboard.writeText(cells.map(row => row.map(escape).join('\t')).join('\r\n'))
        message.success(`已复制 ${result.rows.length} 条数据`)
      } else {
        const { batchWorkbookBytes } = await import('./export-runtime')
        const stamp = createExportStamp('查询结果')
        const bytes = await batchWorkbookBytes([{ name: '查询结果', cells }], result.rows.length, stamp)
        await saveStamped(stamp, () => api.saveFile('查询结果.xlsx', bytes), () => notification.warning({ title: '导出编号同步失败' }))
        notification.success({ title: 'Excel 已保存' })
      }
    } catch (cause) {
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'canceled') notification.info({ title: '已取消保存' })
      else notification.error({ title: action === 'copy' ? '复制失败' : '导出失败', description: errorMessage(cause) })
    } finally {
      resultBusy.current = false
      setResultAction(undefined)
    }
  }

  const submitExport = async () => {
    if (!datasetId || !tableName || exportSubmittingRef.current || exportSaving || (exportJob && !terminalJobStates.has(exportJob.state))) return
    const body = {
      clientMaxBytes: excelDownloadLimit,
      datasetId,
      table: tableName,
      fields: selectedFields.length ? selectedFields : fields.map((field) => field.name),
      filters: buildStructuredFilters(),
      orderBy: orderField ? [{ field: orderField, direction: orderDirection }] : [],
    }
    const operation = stableOperation('export-job', body)
    exportSubmittingRef.current = true
    setExportSubmitting(true)
    try {
      const created = await api.request<ExportJobReceipt>('/api/v1/export-jobs', {
        method: 'POST',
        body,
        idempotencyKey: operation.key,
      })
      const submitted = {
        id: created.jobId,
        canWait: created.canWait,
        kind: 'export',
        datasetId,
        state: created.state,
        progress: { phase: created.state },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        expiresAt: '',
      } satisfies DataJob
      rememberSubmittedExport(submitted, tableName)
      settleOperation(operation)
      // rememberSubmitted starts polling and opens the export notification.
    } catch (error) {
      notification.error({ title: '导出创建失败', description: errorMessage(error) })
    } finally { exportSubmittingRef.current = false; setExportSubmitting(false) }
  }

  const openRecord = (row?: Record<string, unknown>) => {
    setEditingRow(row ?? null)
    setRecordOpen(true)
    recordForm.resetFields()
    if (row) recordForm.setFieldsValue(row)
  }

  const saveRecord = async () => {
    if (!tableBasePath) return
    const values = await recordForm.validateFields()
    const payload = Object.fromEntries(fields.map((field) => [field.name, parseEditorValue(values[field.name], field)]))
    const filter = editingRow ? stableRowFilter(editingRow, fields) : undefined
    if (editingRow && !filter) {
      message.error('当前表没有可用于定位记录的主键或唯一字段')
      return
    }
    setRecordSaving(true)
    const body = { operations: [{ action: editingRow ? 'update' : 'insert', values: payload, filter }] }
    const operation = stableOperation('record', { path: tableBasePath, body })
    try {
      const response = await api.request<MutationResult>(`${tableBasePath}/records:mutate`, {
        method: 'POST',
        idempotencyKey: operation.key,
        body,
      })
      settleOperation(operation)
      message.success(editingRow ? `已更新 ${response.updated} 条记录` : `已新增 ${response.inserted} 条记录`)
      setRecordOpen(false)
      await runStructuredQuery(page, pageSize)
    } catch (error) {
      message.error(errorMessage(error))
    } finally {
      setRecordSaving(false)
    }
  }

  const deleteRecord = async (row: Record<string, unknown>) => {
    if (!tableBasePath) return
    const filter = stableRowFilter(row, fields)
    if (!filter) {
      message.error('当前表没有可用于定位记录的主键或唯一字段')
      return
    }
    const body = { operations: [{ action: 'delete', filter }] }
    const operation = stableOperation('record', { path: tableBasePath, body })
    try {
      const response = await api.request<MutationResult>(`${tableBasePath}/records:mutate`, {
        method: 'POST',
        idempotencyKey: operation.key,
        body,
      })
      settleOperation(operation)
      message.success(`已删除 ${response.deleted} 条记录`)
      await runStructuredQuery(page, pageSize)
    } catch (error) {
      message.error(errorMessage(error))
    }
  }

  const mutateSchema = async (body: Record<string, unknown>, successText: string) => {
    if (!datasetId) return
    setSchemaSaving(true)
    const operation = stableOperation('schema', { datasetId, body })
    try {
      await api.request(`/api/v1/datasets/${encodePath(datasetId)}/schema:mutate`, {
        method: 'POST',
        idempotencyKey: operation.key,
        body,
      })
      settleOperation(operation)
      message.success(successText)
      setSchemaAction(null)
      if (body.action === 'drop_table') await refreshTables()
      else if (body.action === 'create_table') await refreshTables(String(body.table))
      else await refreshSchema()
      return true
    } catch (error) {
      message.error(errorMessage(error))
    } finally {
      setSchemaSaving(false)
    }
  }

  const submitSchemaAction = async () => {
    if (!schemaAction || !tableName) return
    const value = await schemaForm.validateFields()
    if (schemaAction.kind === 'add') {
      await mutateSchema({
        action: 'add_column',
        table: tableName,
        field: { name: value.name, dataType: value.dataType, nullable: value.nullable, default: value.default || undefined },
      }, '字段已新增')
    } else if (schemaAction.kind === 'rename') {
      await mutateSchema({ action: 'rename_column', table: tableName, column: schemaAction.field.name, newName: value.name }, '字段已重命名')
    } else {
      await mutateSchema({ action: 'alter_type', table: tableName, column: schemaAction.field.name, newType: value.dataType }, '字段类型已更新')
    }
  }

  const createTable = async () => {
    const name = createTableName.trim()
    if (!name) {
      message.warning('请输入数据表名称')
      return
    }
    if (draftFields.some((field) => !field.name.trim())) {
      message.warning('字段名不能为空')
      return
    }
    const fieldNames = draftFields.map((field) => field.name.trim().toLocaleLowerCase())
    if (new Set(fieldNames).size !== fieldNames.length) {
      message.warning('字段名不能重复')
      return
    }
    const created = await mutateSchema({
      action: 'create_table',
      table: name,
      fields: draftFields.map(({ key: _key, ...field }) => ({ ...field, name: field.name.trim() })),
    }, '数据表已创建')
    if (!created) return
    setCreateOpen(false)
    setCreateTableName('')
    setDraftFields([makeDraftField()])
  }

  const resultColumns = useMemo<ColumnsType<Record<string, unknown>>>(() => {
    if (!result) return []
    const dataColumns: ColumnsType<Record<string, unknown>> = result.fields.map((field) => ({
      title: <span className="rd-column-heading"><b title={field.name}>{field.name}</b><small title={field.dataType}>{field.dataType}</small></span>,
      dataIndex: field.name,
      key: field.name,
      width: queryColumnWidth(field, result.rows),
      ellipsis: { showTitle: false },
      shouldCellUpdate: (row, previous) => row[field.name] !== previous[field.name],
      render: (value: unknown) => {
        const text = value == null ? 'NULL' : formatCell(value)
        return <span className={`rd-result-cell${value == null ? ' rd-null' : ''}`} title={text}>{text}</span>
      },
    }))
    if (canWrite && queryMode === 'structured') {
      dataColumns.push({
        title: '操作',
        key: 'actions',
        fixed: 'right',
        width: 92,
        render: (_value, row) => <Space size={2}>
          <Tooltip title="编辑记录"><Button type="text" size="small" aria-label="编辑记录" icon={<EditOutlined />} disabled={!stableRowFilter(row, fields)} onClick={() => openRecord(row)} /></Tooltip>
          <Popconfirm title="删除这条记录？" okText="删除" cancelText="取消" onConfirm={() => void deleteRecord(row)}>
            <Tooltip title="删除记录"><Button danger type="text" size="small" aria-label="删除记录" icon={<DeleteOutlined />} disabled={!stableRowFilter(row, fields)} /></Tooltip>
          </Popconfirm>
        </Space>,
      })
    }
    return dataColumns
  }, [canWrite, fields, queryMode, result])

  const resultRowKey = useMemo(() => {
    const keys = new WeakMap<Record<string, unknown>, string>()
    result?.rows.forEach((row, index) => keys.set(row, `${page}-${index}`))
    return (row: Record<string, unknown>) => keys.get(row)!
  }, [result, page])
  const resultWidth = useMemo(() => resultColumns.reduce((total, column) => total + (Number(column.width) || 0), 0), [resultColumns])

  if (!canRead) {
    return <div className="rd-workspace rd-permission-empty"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有数据读取权限" /></div>
  }

  return <section className="rd-workspace rd-data-workspace">
    <div className="rd-toolbar">
      <div className="rd-toolbar-primary">
        <FilterField label="数据集"><Select
          aria-label="数据集"
          showSearch
          optionFilterProp="label"
          value={datasetId || undefined}
          placeholder="选择数据集"
          loading={metaLoading}
          options={datasets.map((item) => ({ value: item.id, label: item.name }))}
          onChange={setDatasetId}
        /></FilterField>
        {queryMode === 'structured' && <FilterField label="数据表"><Select
          aria-label="数据表"
          showSearch
          optionFilterProp="label"
          value={tableName || undefined}
          placeholder="选择数据表"
          loading={metaLoading}
          options={tables.map((name) => ({ value: name, label: name }))}
          onChange={setTableName}
        /></FilterField>}
        <Segmented<QueryMode>
          value={queryMode}
          options={[
            { value: 'structured', label: '条件查询', icon: <FilterOutlined /> },
            { value: 'sql', label: 'SQL', icon: <ApiOutlined />, disabled: !canSQL },
          ]}
          onChange={setQueryMode}
        />
      </div>
      <Space size={6}>
        {canReadExportJobs && <DataJobHistory
          kind="export"
          api={api}
          datasets={datasets}
          taskScope={taskScope}
          references={exportJobReferences}
        />}
        {canSchema && <Button icon={<ToolOutlined />} disabled={!datasetId} onClick={() => setSchemaOpen(true)}>表结构</Button>}
        {canWrite && queryMode === 'structured' && <Button icon={<PlusOutlined />} disabled={!tableName || !fields.length} onClick={() => openRecord()}>新增记录</Button>}
        {canExport && queryMode === 'structured' && <Button icon={<DownloadOutlined />} loading={exportSubmitting || exportSaving || Boolean(exportJob && !terminalJobStates.has(exportJob.state))} disabled={!tableName} onClick={() => void submitExport()}>全量导出</Button>}
        <Button type="primary" icon={<SearchOutlined />} loading={loading} disabled={queryMode === 'sql' ? !datasetId || !sql.trim() : !tableName} onClick={() => void runQuery()}>{queryMode === 'sql' ? '执行' : '查询'}</Button>
      </Space>
    </div>

    <div className="rd-data-grid">
      {queryMode === 'sql' ? <SqlCatalog insert={text => insertSQL.current?.(text)} key={datasetId} api={api} datasets={datasets} current={datasetId} tables={tables} views={views} fields={fields} table={tableName} select={setTableName} refresh={refreshTables} /> : <aside className="rd-schema-rail">
        <div className="rd-rail-heading">
          <span><DatabaseOutlined /> 数据对象</span>
          <Button type="text" size="small" aria-label="刷新元数据" icon={<ReloadOutlined />} onClick={() => void refreshTables()} />
        </div>
        <div className="rd-table-list">
          {tables.map((name) => <button key={name} type="button" className={name === tableName ? 'active' : ''} onClick={() => setTableName(name)}>
            <TableOutlined /><span>{name}</span>{views.includes(name) && <Tag>视图</Tag>}
          </button>)}
          {!tables.length && !metaLoading && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={datasetId ? '暂无可访问的数据表' : '请选择数据集'} />}
        </div>
        <div className="rd-rail-heading rd-fields-heading"><span><FieldBinaryOutlined /> 字段</span><Tag>{fields.length}</Tag></div>
        <div className="rd-field-list">
          {fields.map((field) => <button key={field.name} type="button" onClick={() => setSelectedFields((current) => current.includes(field.name) ? current.filter((name) => name !== field.name) : [...current, field.name])}>
            <Checkbox checked={!selectedFields.length || selectedFields.includes(field.name)} />
            <span><b>{field.name}</b><small>{field.dataType}</small></span>
            {field.primaryKey && <Tag color="blue">PK</Tag>}
          </button>)}
        </div>
      </aside>}

      <main className="rd-query-stage">
        <QueryPanels mode={queryMode} query={queryMode === 'structured' ? <div className="rd-query-builder">
          <div className="rd-query-row">
            <FilterField label="显示字段"><Select mode="multiple" maxTagCount="responsive" value={selectedFields} placeholder="全部字段" options={fields.map((field) => ({ value: field.name, label: field.name }))} onChange={setSelectedFields} /></FilterField>
            <FilterField label="排序"><Select allowClear value={orderField || undefined} placeholder="排序字段" options={fields.map((field) => ({ value: field.name, label: field.name }))} onChange={(value) => setOrderField(value ?? '')} /></FilterField>
            <Segmented value={orderDirection} options={[{ value: 'ASC', label: '升序' }, { value: 'DESC', label: '降序' }]} onChange={setOrderDirection} />
          </div>
          <div className="rd-filter-list">
            {filters.map((filter, index) => {
              const operator = FILTER_OPERATORS.find((item) => item.value === filter.operator)
              return <div className="rd-filter-line" key={filter.id}>
                <span className="rd-filter-join">{index === 0 ? '筛选' : filterLogic === 'and' ? '并且' : '或者'}</span>
                <Select value={filter.field || undefined} placeholder="字段" options={fields.map((field) => ({ value: field.name, label: field.name }))} onChange={(field) => setFilters((items) => items.map((item) => item.id === filter.id ? { ...item, field } : item))} />
                <Select value={filter.operator} options={FILTER_OPERATORS.map(({ value, label }) => ({ value, label }))} onChange={(operator) => setFilters((items) => items.map((item) => item.id === filter.id ? { ...item, operator, value: '' } : item))} />
                {!operator?.unary && <Input value={filter.value} placeholder={operator?.multiple ? '多个值用逗号分隔' : '值'} onChange={(event) => setFilters((items) => items.map((item) => item.id === filter.id ? { ...item, value: event.target.value } : item))} />}
                <Button danger type="text" aria-label="删除筛选条件" icon={<DeleteOutlined />} onClick={() => setFilters((items) => items.filter((item) => item.id !== filter.id))} />
              </div>
            })}
            <Space size={6}>
              <Button type="dashed" size="small" icon={<PlusOutlined />} onClick={() => setFilters((items) => [...items, { id: createIdempotencyKey('filter'), field: fields[0]?.name ?? '', operator: 'eq', value: '' }])}>添加条件</Button>
              {filters.length > 1 && <Segmented size="small" value={filterLogic} options={[{ value: 'and', label: '全部满足' }, { value: 'or', label: '任一满足' }]} onChange={setFilterLogic} />}
            </Space>
          </div>
        </div> : <div className="rd-sql-editor">
          <div className="rd-sql-source"><Suspense fallback={<div className="rd-sql-loading">正在加载编辑器…</div>}><SqlEditor insertRef={insertSQL} selectionRef={selectedSQL} value={sql} onChange={setSql} onExecute={() => { if (!loading) void runSqlQuery() }} /></Suspense></div>
        </div>}
        >



        <ExcelExportNotice api={api} job={exportJob} revision={exportNoticeRevision} name={activeExportReference?.label || exportFileBase || '数据表'} fileName={`${(exportFileBase || '数据').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.xlsx`} onBusy={setExportSaving} />

        <section className="rd-result-panel">
          <div className="rd-result-summary">
            <span><BarsOutlined /> 查询结果</span>
            {result ? <><Tag color="success">已返回</Tag><small>{result.truncated ? '仅显示前 ' : '共 '}{result.total.toLocaleString()} 条</small></> : null}
            {canExport && <Space size={6} style={{ marginInlineStart: 'auto' }}>
              <Button type="text" size="small" icon={<CopyOutlined />} loading={resultAction === 'copy'} disabled={loading || !result?.rows.length || resultAction === 'export'} onClick={() => void saveResult('copy')}>复制</Button>
              <Button type="text" size="small" icon={<DownloadOutlined />} loading={resultAction === 'export'} disabled={loading || !result?.rows.length || resultAction === 'copy'} onClick={() => void saveResult('export')}>{queryMode === 'structured' ? '导出本页' : result?.truncated ? '导出已返回' : '导出'}</Button>
            </Space>}
          </div>
          <div className="rd-result-table">
            <Spin spinning={loading} className="rd-result-loading">
              {result ? <WorkspaceTable<Record<string, unknown>>
                rowKey={resultRowKey}
                size="small"
                virtual
                bordered
                locale={{ emptyText: '暂无查询结果' }}
                pagination={false}
                columns={resultColumns}
                dataSource={result.rows}
                scroll={{ x: resultWidth }}
              /> : <Empty className="rd-query-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description={tableName || queryMode === 'sql' ? '尚未执行查询' : '请选择数据表'} />}
            </Spin>
          </div>
          {result && queryMode === 'structured' && result.total > pageSize && <div className="rd-result-footer">
            <span>第 {page} 页</span>
            <Pagination
              size="small"
              current={page}
              pageSize={pageSize}
              total={result.total}
              showSizeChanger
              pageSizeOptions={[20, 50, 100, 200]}
              showQuickJumper
              onChange={(nextPage, nextSize) => void runStructuredQuery(nextPage, nextSize)}
            />
          </div>}
        </section>
        </QueryPanels>
      </main>
    </div>

    <Modal
      open={recordOpen}
      title={editingRow ? '编辑记录' : '新增记录'}
      okText="保存"
      cancelText="取消"
      confirmLoading={recordSaving}
      width={620}
      onCancel={() => setRecordOpen(false)}
      onOk={() => void saveRecord()}
    >
      <Form form={recordForm} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }} className="rd-record-form"><RecordFields fields={fields} /></Form>
    </Modal>

    <Modal open={schemaOpen} title="表结构" width={800} onCancel={() => setSchemaOpen(false)} footer={<Space><Button type="primary" icon={<PlusOutlined />} disabled={!datasetId} onClick={() => setCreateOpen(true)}>新建表</Button><Button onClick={() => setSchemaOpen(false)}>关闭</Button></Space>} styles={{ body: { maxHeight: '65vh', overflowY: 'auto' } }}>
      {tableName ? <>
        <div className="rd-schema-toolbar">
          <span><b>{tableName}</b><small>{fields.length} 个字段</small></span>
          {isView ? <Tag>视图</Tag> : <Space size={4}>
            <Button size="small" icon={<PlusOutlined />} onClick={() => {
              schemaForm.setFieldsValue({ name: '', dataType: 'VARCHAR', nullable: true, default: '' })
              setSchemaAction({ kind: 'add' })
            }}>新增字段</Button>
            <Popconfirm title="删除当前数据表？" description="表内数据会一并删除。" okText="删除" cancelText="取消" onConfirm={() => void mutateSchema({ action: 'drop_table', table: tableName }, '数据表已删除')}>
              <Button danger size="small" icon={<DeleteOutlined />}>删除表</Button>
            </Popconfirm>
          </Space>}
        </div>
        <Table<DataField>
          rowKey="name"
          size="small"
          pagination={false}
          dataSource={fields}
          columns={[
            { title: '字段', dataIndex: 'name', render: (name, field) => <span className="rd-schema-name"><b>{name}</b>{field.primaryKey && <Tag color="blue">PK</Tag>}{field.unique && <Tag>唯一</Tag>}</span> },
            { title: '类型', dataIndex: 'dataType', width: 160 },
            { title: '可空', dataIndex: 'nullable', width: 64, render: (value) => value ? '是' : '否' },
            { title: '操作', key: 'actions', hidden: isView, fixed:'right', width: 108, render: (_value, field) => <Space size={0}>
              <Tooltip title="重命名"><Button type="link" size="small" icon={<EditOutlined />} onClick={() => {
                schemaForm.setFieldsValue({ name: field.name, dataType: field.dataType, nullable: field.nullable })
                setSchemaAction({ kind: 'rename', field })
              }} /></Tooltip>
              <Tooltip title="修改类型"><Button type="link" size="small" icon={<ToolOutlined />} onClick={() => {
                schemaForm.setFieldsValue({ name: field.name, dataType: field.dataType, nullable: field.nullable })
                setSchemaAction({ kind: 'alter', field })
              }} /></Tooltip>
              <Popconfirm title={`删除字段 ${field.name}？`} okText="删除" cancelText="取消" onConfirm={() => void mutateSchema({ action: 'drop_column', table: tableName, column: field.name }, '字段已删除')}>
                <Button danger type="link" size="small" icon={<DeleteOutlined />} />
              </Popconfirm>
            </Space> },
          ]}
        />
      </> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请选择数据表" />}
    </Modal>

    <Modal open={Boolean(schemaAction)} title={schemaAction?.kind === 'add' ? '新增字段' : schemaAction?.kind === 'rename' ? '重命名字段' : '修改字段类型'} okText="保存" cancelText="取消" confirmLoading={schemaSaving} onCancel={() => setSchemaAction(null)} onOk={() => void submitSchemaAction()}>
      <Form form={schemaForm} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }}>
        {schemaAction?.kind !== 'alter' && <Form.Item name="name" label="字段名" rules={[{ required: true }]}><Input /></Form.Item>}
        {schemaAction?.kind !== 'rename' && <Form.Item name="dataType" label="字段类型" rules={[{ required: true }]}><Select showSearch options={typeOptions} /></Form.Item>}
        {schemaAction?.kind === 'add' && <>
          <Form.Item name="nullable" label="允许空值" valuePropName="checked"><Switch /></Form.Item>
          <Form.Item name="default" label="默认值"><Input allowClear /></Form.Item>
        </>}
      </Form>
    </Modal>

    <Modal open={createOpen} title="新建数据表" okText="创建" cancelText="取消" width={760} confirmLoading={schemaSaving} onCancel={() => setCreateOpen(false)} onOk={() => void createTable()}>
      <Input className="rd-create-table-name" value={createTableName} placeholder="数据表名称" onChange={(event) => setCreateTableName(event.target.value)} />
      <div className="rd-draft-fields">
        {draftFields.map((field, index) => <div key={field.key} className="rd-draft-field-row">
          <Input value={field.name} placeholder="字段名" onChange={(event) => setDraftFields((items) => items.map((item) => item.key === field.key ? { ...item, name: event.target.value } : item))} />
          <Select showSearch value={field.dataType} options={typeOptions} onChange={(dataType) => setDraftFields((items) => items.map((item) => item.key === field.key ? { ...item, dataType } : item))} />
          <Tooltip title="允许空值"><Switch checked={field.nullable} checkedChildren="可空" unCheckedChildren="必填" onChange={(nullable) => setDraftFields((items) => items.map((item) => item.key === field.key ? { ...item, nullable } : item))} /></Tooltip>
          <Checkbox checked={field.primaryKey} onChange={(event) => setDraftFields((items) => items.map((item) => ({ ...item, primaryKey: item.key === field.key ? event.target.checked : false })))}>主键</Checkbox>
          <Button danger type="text" aria-label={`删除第 ${index + 1} 个字段`} icon={<DeleteOutlined />} disabled={draftFields.length === 1} onClick={() => setDraftFields((items) => items.filter((item) => item.key !== field.key))} />
        </div>)}
      </div>
      <Button type="dashed" block icon={<PlusOutlined />} onClick={() => setDraftFields((items) => [...items, makeDraftField(items.length)])}>添加字段</Button>
    </Modal>
  </section>
}
