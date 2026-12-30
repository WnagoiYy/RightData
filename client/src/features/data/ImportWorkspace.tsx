import { useDataCatalog } from './use-data-catalog'
import {
  Alert,
  App,
  Button,
  Empty,
  Input,
  Progress,
  Radio,
  Segmented,
  Select,
  Spin,
  Switch,
  Table,
  Tag,
  Upload,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  CloudUploadOutlined,
  FileExcelOutlined,
  LoadingOutlined,
  SwapOutlined,
} from '@ant-design/icons'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DATA_TYPES,
  dateCell,
  numericType,
  importTargetNames,
  encodePath,
  errorMessage,
  formatBytes,
  formatCell,
  hasPermission,
  parseJobProgress,
  parseJobResult,
  jobStateText,
  settleOperation,
  stableOperation,
} from './data-utils'
import { DataJobHistory, useRecoverableJob } from './job-recovery'
import { JobNotice } from './JobNotice'
import { importCsvPayload } from './import-runtime'
import type { ImportSession, SheetPreview } from './import-runtime'
import type {
  DataFeatureProps,
  DataJob,
  ImportMapping,
  JobState,
  UploadReceipt,
} from './types'
import './data-workspace.css'

type ImportTargetMode = 'existing' | 'create'
type ImportMode = 'append' | 'merge' | 'skip_existing' | 'replace_where' | 'replace_all'

const terminalStates = new Set<JobState>(['succeeded', 'failed', 'canceled', 'expired'])

function fileExtension(name: string): string {
  return name.split('.').pop()?.toLocaleLowerCase() ?? ''
}

function usableUpload(receipt: UploadReceipt | null | undefined): receipt is UploadReceipt {
  return Boolean(receipt?.uploadId && Date.parse(receipt.expiresAt) > Date.now() + 60_000)
}

function uploadStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

function cachedUpload(taskScope: string | undefined, fingerprint: string): UploadReceipt | null {
  if (!taskScope) return null
  const key = `rightdata:import-upload:v2:${encodeURIComponent(taskScope)}:${fingerprint}`
  try {
    const encoded = uploadStorage()?.getItem(key)
    if (!encoded) return null
    const receipt = JSON.parse(encoded) as UploadReceipt
    if (usableUpload(receipt) && receipt.sha256.toLocaleLowerCase() === fingerprint) return receipt
    uploadStorage()?.removeItem(key)
  } catch {
    // A fresh upload remains available when persistent storage is unavailable.
  }
  return null
}

function cacheUpload(taskScope: string | undefined, fingerprint: string, receipt: UploadReceipt): void {
  if (!taskScope) return
  try {
    uploadStorage()?.setItem(`rightdata:import-upload:v2:${encodeURIComponent(taskScope)}:${fingerprint}`, JSON.stringify(receipt))
  } catch {
    // The component-level cache still protects retries for this session.
  }
}

export type ImportedTarget = {
  datasetId: string; table: string; mappings: ImportMapping[]; rows: number; jobId?: string
}
export type ResultSource = {
  data: SheetPreview; datasetId: string; table: string
  onFinish: (target: ImportedTarget) => void
  onBusy: (active: boolean) => void
}
export function ImportWorkspace({ api, permissions, taskScope, source }: DataFeatureProps & { source?: ResultSource }) {
  const { message } = App.useApp()
  const [targetMode, setTargetMode] = useState<ImportTargetMode>(source ? 'create' : 'existing')
  const { datasets, datasetId, setDatasetId, tables, tableName, setTableName, fields: targetFields } =
    useDataCatalog(api, true, targetMode === 'existing', source?.datasetId)
  const [newTableName, setNewTableName] = useState(source?.table ?? '')
  const [importMode, setImportMode] = useState<ImportMode>('append')
  const [keyFields, setKeyFields] = useState<string[]>([])
  const [conditionField, setConditionField] = useState('')
  const [conditionValue, setConditionValue] = useState('')
  const [workbook, setWorkbook] = useState<ImportSession | null>(null)
  const [sheetName, setSheetName] = useState('')
  const [parsed, setParsed] = useState<SheetPreview | null>(() => source ? { ...source.data, rows: source.data.rows.slice(0, 50) } : null)
  const [mappings, setMappings] = useState<ImportMapping[]>([])
  const [parsing, setParsing] = useState(false)
  const fileSequence = useRef(0)
  const reader = useRef<AbortController | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const uploadCache = useRef<{ fingerprint: string; receipt: UploadReceipt } | null>(null)

  const canWrite = hasPermission(permissions, 'data.write')
  const canSchema = hasPermission(permissions, 'schema.manage')
  const reportJobError = useCallback((value: string) => { message.error(value) }, [message])
  const {
    job,
    acceptCancellation,
    references: jobReferences,
    activeReference,
    noticeRevision,
    rememberSubmitted,
    clearCurrent: clearJob,
  } = useRecoverableJob({
    api,
    canReadJobs: canWrite,
    kind: 'import',
    taskScope,
    fallbackLabel: '导入任务',
    onError: reportJobError,
  })

  useEffect(() => {
    uploadCache.current = null
  }, [taskScope])

  useEffect(() => {
    if (!parsed) {
      setMappings([])
      return
    }
    const fieldsByName = new Map<string, string>()
    for (const field of targetFields) {
      const key = field.name.toLocaleLowerCase()
      if (!fieldsByName.has(key)) fieldsByName.set(key, field.name)
    }
    const suggested = importTargetNames(parsed.headers)
    // Match the same unique parenthesized headers when retrying an import into a created table.
    const aliases = parsed.headers.map(name => name.replace(/[（(]/g, '_').replace(/[）)]$/g, '').toLowerCase())
    const unique = new Set(aliases)
    setMappings(parsed.headers.map((source, index) => {
      const target = targetMode === 'create'
        ? suggested[index]
        : fieldsByName.get(source.toLocaleLowerCase())
          ?? (unique.size === aliases.length && aliases[index] === suggested[index].toLowerCase()
            ? fieldsByName.get(aliases[index]) : undefined) ?? ''
      return {
        source,
        target,
        dataType: parsed.inferredTypes[index] || 'VARCHAR',
        included: targetMode === 'create' || Boolean(target),
      }
    }))
  // A new file, sheet or target starts fresh mappings instead of reusing another target's choices.
  }, [parsed, targetFields, targetMode])

  useEffect(() => () => {
    fileSequence.current++
    reader.current?.abort()
  }, [])

  const parseSheet = useCallback(async (source: ImportSession, nextSheet: string, sequence = ++fileSequence.current) => {
    setSheetName(nextSheet)
    setParsing(true)
    setParsed(null)
    clearJob()
    try {
      const data = await source.preview(nextSheet)
      if (sequence !== fileSequence.current) return false
      setParsed(data)
      return true
    } catch (error) {
      if (sequence === fileSequence.current) message.error(errorMessage(error))
      return false
    } finally {
      if (sequence === fileSequence.current) setParsing(false)
    }
  }, [clearJob, message])

  const parseFile = async (file: File) => {
    const extension = fileExtension(file.name)
    if (!['csv', 'xlsx', 'xls'].includes(extension)) {
      message.error('请选择 CSV、XLSX 或 XLS 文件')
      return
    }
    const sequence = ++fileSequence.current
    reader.current?.abort()
    const controller = new AbortController()
    reader.current = controller
    setParsing(true)
    setWorkbook(null)
    setParsed(null)
    try {
      const { openImportSession } = await import('./import-runtime')
      if (controller.signal.aborted) return
      const next = await openImportSession(file, controller.signal)
      if (controller.signal.aborted) return
      setWorkbook(next)
      if (await parseSheet(next, next.sheetNames[0], sequence)) message.success(`已解析 ${file.name}`)
    } catch (error) {
      if (sequence === fileSequence.current) message.error(errorMessage(error))
    } finally {
      if (sequence === fileSequence.current) setParsing(false)
    }
  }

  const effectiveMappings = useMemo(() => {
    if (targetMode === 'create') return mappings
    const types = new Map(targetFields.map(field => [field.name, field.dataType.toUpperCase()]))
    return mappings.map(mapping => ({ ...mapping, dataType: types.get(mapping.target) ?? 'VARCHAR' }))
  }, [mappings, targetMode, targetFields])
  const selectedMappings = useMemo(() => mappings.filter((mapping) => mapping.included && mapping.target), [mappings])
  const availableTargetNames = targetMode === 'create' ? selectedMappings.map((mapping) => mapping.target) : targetFields.map((field) => field.name)

  const pending = useRef<ImportedTarget | null>(null)
  const createdSchema = useRef(new Map<string, string>())
  const [locked, setLocked] = useState(false)
  useEffect(() => {
    const active = pending.current
    if (!source || !active || !job || active.jobId !== job.id || !terminalStates.has(job.state)) return
    pending.current = null
    setLocked(false)
    source.onBusy(false)
    if (job.state !== 'succeeded') return
    const rows = Number(parseJobResult(job.result)?.insertedRows)
    if (rows !== active.rows) {
      message.error('实际写入行数与采集结果不一致，请核对新表，勿重复导入')
      setLocked(true)
      return
    }
    source.onFinish(active)
  }, [job, source, message])

  const submitImport = async (schemaOnly = false) => {
    if (!parsed || (!workbook && !source) || !datasetId || submitting || locked) return
    if (source && (!canSchema || !canWrite)) return
    if (source && mappings.some(m => m.included && !m.target.trim())) {
      message.warning('请填写目标字段名')
      return
    }
    const target = targetMode === 'create' ? newTableName.trim() : tableName
    if (!target) {
      message.warning('请选择或输入目标数据表')
      return
    }
    if (targetMode === 'create') {
      if (tables.some(name => name.toLowerCase() === target.toLowerCase())) {
        message.warning(`数据表「${target}」已存在，请选择“导入已有表”或更换表名`)
        return
      }
      const valid = /^[\p{L}_][\p{L}\p{Nd}_]*$/u
      if (new Set(selectedMappings.map(m => m.target.toLowerCase())).size !== selectedMappings.length) {
        message.warning('目标字段名不能重复')
        return
      }
      const bad = selectedMappings.find(m => !valid.test(m.target))
      if (!valid.test(target) || bad) {
        message.warning((!valid.test(target) ? '表名' : `目标字段「${bad?.target}」`) + '只能包含文字、数字和下划线，且不能以数字开头')
        return
      }
    }
    if (!selectedMappings.length) {
      message.warning('至少需要映射一个字段')
      return
    }
    if ((importMode === 'merge' || importMode === 'skip_existing') && !keyFields.length) {
      message.warning('当前导入方式需要选择匹配键')
      return
    }
    if (importMode === 'replace_where' && (!conditionField || conditionValue === '')) {
      message.warning('按条件替换需要填写条件字段和值')
      return
    }
    setSubmitting(true)
    source?.onBusy(true)
    let schemaOperation: ReturnType<typeof stableOperation> | undefined
    try {
      let uploadId = ''
      if (!schemaOnly) {
      const csv = source ? await importCsvPayload(source.data, effectiveMappings) : await workbook!.csv(parsed.sheetName, effectiveMappings)
      const fingerprint = csv.sha256
      let receipt = uploadCache.current?.fingerprint === fingerprint && usableUpload(uploadCache.current.receipt)
        ? uploadCache.current.receipt
        : cachedUpload(taskScope, fingerprint)
      if (!receipt) {
        receipt = await api.upload<UploadReceipt>('/api/v1/uploads', csv, { fields: { purpose: 'import' } })
        if (receipt.sha256.toLocaleLowerCase() !== fingerprint) throw new Error('上传文件校验失败，请重试')
        cacheUpload(taskScope, fingerprint, receipt)
      }
      uploadCache.current = { fingerprint, receipt }
      uploadId = receipt.uploadId
      }
      if (targetMode === 'create') {
        const compositeKey = keyFields.length > 1 ? keyFields : []
        const schemaBody = {
          action: 'create_table',
          table: target,
          fields: selectedMappings.map((mapping) => ({
            name: mapping.target,
            dataType: mapping.dataType,
            nullable: !keyFields.includes(mapping.target),
            primaryKey: keyFields.length === 1 && keyFields[0] === mapping.target,
          })),
          primaryKey: compositeKey,
        }
        schemaOperation = stableOperation('import-table', { datasetId, body: schemaBody })
        const path = `/api/v1/datasets/${encodePath(datasetId)}`
        const schemaKey = JSON.stringify(schemaBody)
        const identity = JSON.stringify([datasetId, target])
        const previousSchema = createdSchema.current.get(identity)
        if (source && previousSchema && previousSchema !== schemaKey) {
          throw new Error('新表已创建，请恢复原字段配置或更换表名')
        }
        if (!source || previousSchema !== schemaKey) try {
          await api.request(path + '/schema:mutate', {
            method: 'POST',
            idempotencyKey: schemaOperation.key,
            body: schemaBody,
          })
          if (source) createdSchema.current.set(identity, schemaKey)
        } catch (error) {
          const catalog = await api.request<{ tables: string[] }>(path + '/tables').catch(() => undefined)
          if (catalog?.tables.some(name => name.toLowerCase() === target.toLowerCase())) {
            throw new Error(`数据表「${target}」已存在，请选择“导入已有表”或更换表名`)
          }
          throw error
        }
      }
      if (schemaOnly && source) {
        if (schemaOperation) settleOperation(schemaOperation)
        source.onFinish({ datasetId, table: target, mappings: selectedMappings, rows: 0 })
        return
      }
      const jobBody = {
        datasetId,
        table: target,
        uploadId,
        mode: importMode,
        columns: selectedMappings.map((mapping) => mapping.target),
        keyFields: importMode === 'merge' || importMode === 'skip_existing' ? keyFields : [],
        condition: importMode === 'replace_where' ? { field: conditionField, op: 'eq', value: conditionValue } : undefined,
      }
      const jobOperation = stableOperation('import-job', jobBody)
      const created = await api.request<{ jobId: string; state: JobState }>('/api/v1/import-jobs', {
        method: 'POST',
        idempotencyKey: jobOperation.key,
        body: jobBody,
      })
      settleOperation(jobOperation)
      if (schemaOperation) settleOperation(schemaOperation)
      const submitted = {
        id: created.jobId,
        kind: 'import',
        datasetId,
        state: created.state,
        canWait: true,
        progress: { phase: created.state },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        expiresAt: uploadCache.current!.receipt.expiresAt,
      } satisfies DataJob
      if (source) {
        pending.current = { datasetId, table: target, mappings: selectedMappings, rows: source.data.rowCount, jobId: created.jobId }
        setLocked(true)
      }
      rememberSubmitted(submitted, target)
    } catch (error) {
      message.error(errorMessage(error))
    } finally {
      setSubmitting(false)
      if (!pending.current) source?.onBusy(false)
    }
  }

  const cancelJob = async () => {
    if (!job) return
    try {
      const canceled = await api.request<DataJob>(`/api/v1/jobs/${encodePath(job.id)}/cancel`, { method: 'POST' })
      acceptCancellation(canceled)
      message.success('已请求取消任务')
    } catch (error) {
      message.error(errorMessage(error))
    }
  }

  const targetOptions = useMemo(() => targetFields.map((field) => ({ value: field.name, label: `${field.name} · ${field.dataType}` })), [targetFields])
  const typeOptions = useMemo(() => DATA_TYPES.map((type) => ({ value: type, label: type })), [])
  const mappingColumns: ColumnsType<ImportMapping> = [
    { title: '导入', dataIndex: 'included', width: 58, render: (value, row) => <Switch size="small" checked={value} onChange={(included) => setMappings((items) => items.map((item) => item.source === row.source ? { ...item, included } : item))} /> },
    { title: '源字段', dataIndex: 'source', ellipsis: true },
    { title: <SwapOutlined />, key: 'arrow', width: 38, align: 'center', render: () => '→' },
    { title: '目标字段', dataIndex: 'target', render: (value, row) => targetMode === 'create'
      ? <Input size="small" value={value} disabled={!row.included} onChange={(event) => setMappings((items) => items.map((item) => item.source === row.source ? { ...item, target: event.target.value } : item))} />
      : <Select size="small" allowClear showSearch optionFilterProp="label" value={value || undefined} disabled={!row.included} options={targetOptions} onChange={(target) => setMappings((items) => items.map((item) => item.source === row.source ? { ...item, target: target ?? '' } : item))} /> },
    ...(targetMode === 'create' ? [{ title: '字段类型', dataIndex: 'dataType', width: 150, render: (value: string, row: ImportMapping) => <Select size="small" showSearch value={value} options={typeOptions} onChange={(dataType) => setMappings((items) => items.map((item) => item.source === row.source ? { ...item, dataType } : item))} /> }] : []),
  ]

  const previewRows = useMemo(() => parsed?.rows.map((row, rowIndex) => ({ ...Object.fromEntries(row.map((value, index) => [String(index), value])), __rightdataClientRowKey: String(rowIndex) })) ?? [], [parsed])
  const previewColumns = useMemo<ColumnsType<Record<string, unknown>>>(() => parsed?.headers.map((header, index) => {
    const mapping = effectiveMappings[index]
    const type = mapping?.included && mapping.target ? mapping.dataType : parsed.inferredTypes[index]
    return {
      title: <span className="rd-column-heading"><b>{header}</b><small>{type}</small></span>,
      dataIndex: String(index),
      key: `${header}-${index}`,
      width: 150,
      ellipsis: true,
      render: (value: unknown) => {
        const converted = type === 'DATE' || type === 'TIMESTAMP' ? dateCell(value, type)
          : numericType(type) && typeof value === 'string' && !value.trim() ? null : value
        if (converted === undefined && value != null) return <span title="无效日期" style={{ color: '#cf1322' }}>{String(value)}</span>
        return converted == null ? <span className="rd-null">NULL</span> : formatCell(converted)
      },
    }
  }) ?? [], [parsed, effectiveMappings])

  if (!canWrite || (source && !canSchema)) {
    return <div className="rd-workspace rd-permission-empty"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有数据写入权限" /></div>
  }

  const progress = parseJobProgress(job?.progress)
  const result = parseJobResult(job?.result)

  return <section className="rd-workspace rd-import-workspace">
    <aside className="rd-import-config" inert={!!source && (submitting || locked)}>
      {!source && <div className="rd-import-target-switch">
        <Segmented<ImportTargetMode>
          block
          value={targetMode}
          options={[{ value: 'existing', label: '导入已有表' }, { value: 'create', label: '新建表导入', disabled: !canSchema }]}
          onChange={(value) => { setTargetMode(value); setKeyFields([]); clearJob() }}
        />
      </div>}
      <label className="rd-control-label">数据集</label>
      <Select showSearch optionFilterProp="label" value={datasetId || undefined} placeholder="选择数据集" options={datasets.map((item) => ({ value: item.id, label: item.name }))} onChange={setDatasetId} />
      {targetMode === 'existing' ? <>
        <label className="rd-control-label">目标表</label>
        <Select showSearch optionFilterProp="label" value={tableName || undefined} placeholder="选择数据表" options={tables.map((name) => ({ value: name, label: name }))} onChange={setTableName} />
      </> : <>
        <label className="rd-control-label">新表名称</label>
        <Input value={newTableName} placeholder="例如 monthly_sales" onChange={(event) => setNewTableName(event.target.value)} />
      </>}

      {source ? <div style={{display:'flex', gap:8, marginTop:'auto', justifyContent:'flex-end'}}>
        <Button disabled={locked || submitting || !datasetId || !selectedMappings.length} onClick={() => void submitImport(true)}>仅建表</Button>
        <Button type="primary" loading={submitting || !!pending.current} disabled={locked || !datasetId || !selectedMappings.length || !parsed?.rowCount}
          onClick={() => void submitImport()}>建表并导入</Button>
      </div> : <>
      <label className="rd-control-label">导入方式</label>
      <Radio.Group className="rd-import-modes" value={importMode} onChange={(event) => setImportMode(event.target.value as ImportMode)}>
        <Radio value="append">追加</Radio>
        <Radio value="merge">按键合并</Radio>
        <Radio value="skip_existing">跳过已有</Radio>
        <Radio value="replace_where">按条件替换</Radio>
        <Radio value="replace_all" disabled={!canSchema}>替换全表</Radio>
      </Radio.Group>

      {(importMode === 'merge' || importMode === 'skip_existing') && <>
        <label className="rd-control-label">匹配键</label>
        <Select mode="multiple" value={keyFields} placeholder="选择唯一字段" options={availableTargetNames.map((name) => ({ value: name, label: name }))} onChange={setKeyFields} />
      </>}
      {importMode === 'replace_where' && <div className="rd-condition-grid">
        <label className="rd-control-label">替换条件</label>
        <Select value={conditionField || undefined} placeholder="字段" options={availableTargetNames.map((name) => ({ value: name, label: name }))} onChange={setConditionField} />
        <Input value={conditionValue} placeholder="等于的值" onChange={(event) => setConditionValue(event.target.value)} />
      </div>}

      <Upload.Dragger
        className="rd-import-drop"
        accept=".csv,.xlsx,.xls"
        showUploadList={false}
        multiple={false}
        beforeUpload={(file) => {
          void parseFile(file)
          return Upload.LIST_IGNORE
        }}
      >
        {parsing ? <LoadingOutlined /> : <CloudUploadOutlined />}
        <b>{parsing ? '正在解析…' : '选择 Excel 或 CSV'}</b>

      </Upload.Dragger>

      {workbook && <div className="rd-import-file">
        <FileExcelOutlined />
        <span><b>{workbook.file.name}</b><small>{formatBytes(workbook.file.size)}{parsed && ` · ${parsed.rowCount.toLocaleString()} 行`}</small></span>
      </div>}
      {workbook && workbook.sheetNames.length > 1 && <Select aria-label="工作表" value={sheetName} options={workbook.sheetNames.map((name) => ({ value: name, label: name }))} onChange={(name) => void parseSheet(workbook, name)} />}

      <Button type="primary" block icon={<CloudUploadOutlined />} loading={submitting} disabled={!parsed || !datasetId || !selectedMappings.length || Boolean(job && !terminalStates.has(job.state))} onClick={() => void submitImport()}>提交导入任务</Button></>}
    </aside>

    <main className="rd-import-stage">
      <div className="rd-import-stage-head">
        <span><b>{parsed ? `${parsed.sheetName} · 字段映射` : '字段映射'}</b>{parsed && <small>{selectedMappings.length}/{parsed.headers.length} 个字段参与导入</small>}</span>
      {!source && <DataJobHistory
        kind="import"
        api={api}
        datasets={datasets}
        taskScope={taskScope}
        references={jobReferences}
      />}</div>



      {job && <JobNotice job={job} revision={noticeRevision}><div className={`rd-job-strip state-${job.state}`} data-testid="import-job-status" data-state={job.state} data-job-id={job.id}>
        <div className="rd-job-icon">{job.state === 'succeeded' ? <CheckCircleOutlined /> : job.state === 'failed' || job.state === 'canceled' || job.state === 'expired' ? <CloseCircleOutlined /> : <LoadingOutlined spin />}</div>
        <div className="rd-job-main">
          <div><b>{activeReference?.label || '导入任务'} · 导入</b><Tag>{jobStateText(job.state)}</Tag></div>
          <Progress size="small" percent={progress.percent ?? (job.state === 'succeeded' ? 100 : undefined)} status={job.state === 'failed' ? 'exception' : job.state === 'succeeded' ? 'success' : 'active'} />
          {job.error && <small>{job.error}</small>}
        </div>
        {result && <div className="rd-job-counts">
          <span>新增 <b>{formatCell(result.insertedRows ?? 0)}</b></span>
          <span>更新 <b>{formatCell(result.updatedRows ?? 0)}</b></span>
          <span>跳过 <b>{formatCell(result.skippedRows ?? 0)}</b></span>
        </div>}
        {!terminalStates.has(job.state) && <Button danger size="small" onClick={() => void cancelJob()}>取消</Button>}
      </div></JobNotice>}

      {!parsed ? <Empty className="rd-import-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择文件后在此预览和映射字段" /> : <Spin spinning={parsing}>
        {targetMode === 'existing' && !targetFields.length && <Alert type="warning" showIcon title="目标表结构尚未加载，暂不能完成字段映射" />}
        <div className="rd-mapping-table" inert={!!source && (submitting || locked)}><Table<ImportMapping> rowKey="source" size="small" bordered pagination={false} columns={mappingColumns} dataSource={mappings} scroll={{ x: 660, y: 236 }} /></div>
        <div className="rd-preview-head"><b>数据预览</b><span>显示前 {Math.min(parsed.rowCount, 50)} 行，共 {parsed.rowCount.toLocaleString()} 行</span></div>
        <Table<Record<string, unknown>>
          className="rd-preview-table"
          rowKey="__rightdataClientRowKey"
          size="small"
          bordered
          pagination={false}
          columns={previewColumns}
          dataSource={previewRows}
          scroll={{ x: Math.max(720, parsed.headers.length * 150), y: 310 }}
        />
      </Spin>}
    </main>
  </section>
}
