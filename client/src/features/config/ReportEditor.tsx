import { WorkspaceTable } from '../../components/WorkspaceTable'
import { missingReportRules, type ReportSchemaDiff } from './report-schema'
import { ReportDataPermissionEditor } from './ReportDataPermissionEditor'
import { Failure } from '../../components/Feedback'
import { useEffect, useRef, useState } from 'react'
import { App, Button, Checkbox, Empty, Input, InputNumber, Modal, Radio, Select, Space, Switch, Tabs, Tag, Tooltip, type TableColumnsType } from 'antd'
import { SyncOutlined, AlignCenterOutlined, AlignLeftOutlined, AlignRightOutlined } from '@ant-design/icons'
import { defaultReportUnit, isNumericField, normalizedReportSearch, reportExample, reportSearchTypes, reportShowTypes, reportUnitOptions } from './report-format'
import { LegacyReportEditor, LegacyReportSortEditor, type ReportEditorProps } from './LegacyReportEditor'
import { SourcePicker, type SourceField } from './SourcePicker'
import { ResourceFilterEditor } from './ResourceFilterEditor'
import { formatError } from './core'
import type { ReportBody, ReportField, ResourceSource } from './types'

function fieldFromColumn(column: SourceField): ReportField {
  const type = column.dataType.toUpperCase()
  const showType = type.includes('TIMESTAMP') ? '日期时间' : type === 'DATE' ? '日期' : type === 'BOOLEAN' ? '复选' : /INT/.test(type) ? '整数' : /DECIMAL|NUMERIC|DOUBLE|FLOAT|REAL/.test(type) ? '小数' : '文本'
  return { isShow: true, fieldName: column.name, labelName: column.name, width: 140, widthUnit: 'px', align: 'left', dataType: column.dataType, showType, unitFormat: defaultReportUnit(showType), searchType: '无', searchFunc: '精确', editType: '文本', canAdd: false, canEdit: false, canSummary: false }
}

export function ReportEditor(props: ReportEditorProps) {
  const { api, value, resources, onChange } = props
  const { message } = App.useApp()
  const [review, setReview] = useState<{ original: ReportBody; next: ReportBody; details: string[] }>()
  const [activeTab, setActiveTab] = useState('basic')
  const [sourceLoading, setSourceLoading] = useState(false)
  const [sourceError, setSourceError] = useState('')
  const sequence = useRef(0)
  const currentValue = useRef(value)
  currentValue.current = value
  useEffect(() => () => { sequence.current++ }, [])
  const fields = value.fields ?? []
  const canAdd = value.canAdd, canEdit = value.canEdit, canSearch = value.canSearch !== false, canDrillDown = value.canDrillDown, useSummary = value.useSummary
  const drillDownReportId = value.drillDownReportId
  const drillTarget = resources.find(item => item.id === drillDownReportId)?.body as ReportBody | undefined
  const drillFields = drillTarget?.canSearch !== false ? (drillTarget?.fields ?? []).filter(field => field.searchType && field.searchType !== '无') : []
  const patchField = (index: number, patch: Partial<ReportField>) => onChange({ ...value, fields: fields.map((field, i) => i === index ? { ...field, ...patch } : field) })
  const changeSource = (source: ResourceSource) => {
    const change = async () => {
      const current = ++sequence.current
      setSourceError('')
      if (!source.table) { onChange({ ...value, source, fields: [], primaryDefinitionId: '', definitionIds: [], maintenance: undefined }); return }
      setSourceLoading(true)
      try {
        const result = await api.request<{ fields: SourceField[] }>(`/api/v1/datasets/${encodeURIComponent(source.datasetId)}/tables/${encodeURIComponent(source.table)}/schema`)
        if (current === sequence.current) onChange({ ...currentValue.current, source, fields: result.fields.map(fieldFromColumn), primaryDefinitionId: '', definitionIds: [], maintenance: undefined, fixedFilters: [], sortRules: [], dataPermission: currentValue.current.dataPermission && { ...currentValue.current.dataPermission, rules: [] } })
      } catch (cause) { if (current === sequence.current) setSourceError(formatError(cause, '读取字段失败')) }
      finally { if (current === sequence.current) setSourceLoading(false) }
    }
    if (fields.length || value.primaryDefinitionId) Modal.confirm({ title: '切换数据来源？', content: '将重新读取字段，并清空固定过滤和默认排序。', okText: '切换', cancelText: '取消', onOk: change })
    else void change()
  }

  const syncSchema = async () => {
    if (!value.source?.table || sourceLoading) return
    const current = ++sequence.current
    setSourceError('')
    setSourceLoading(true)
    try {
      const diff = await api.request<ReportSchemaDiff>('/api/v1/configs/report/schema-sync', {
        method: 'POST',
        body: { datasetId: value.source.datasetId, table: value.source.table,
          fields: fields.map(field => ({ name: field.fieldName, dataType: field.dataType })) },
      })
      if (current !== sequence.current) return
      const report = currentValue.current
      if (report.source?.datasetId !== value.source.datasetId || report.source?.table !== value.source.table || report.fields !== value.fields) {
        message.warning('报表字段已更改，请重新同步')
        return
      }
      if (!diff.added.length && !diff.removed.length && !diff.changed.length) {
        message.info('表结构已是最新')
        return
      }
      const changes = new Map(diff.changed.map(column => [column.name, column.dataType]))
      const removed = new Set(diff.removed)
      const details: string[] = []
      if (diff.removed.length) details.push('从报表移除字段：' + diff.removed.join('、'))
      const kept = fields.filter(field => !removed.has(field.fieldName)).map(field => {
        const dataType = changes.get(field.fieldName)
        if (!dataType) return field
        const disableSummary = field.canSummary && !isNumericField({ dataType })
        details.push(field.fieldName + '：' + (field.dataType || '未指定') + ' → ' + dataType + (disableSummary ? '（取消汇总）' : ''))
        return { ...field, dataType, ...(disableSummary ? { canSummary: false } : {}) }
      })
      const added = diff.added.map(column => ({ ...fieldFromColumn(column), isShow: false }))
      const next = { ...report, fields: [...kept, ...added] }
      if (added.length) details.push('新增字段（默认隐藏）：' + diff.added.map(item => item.name).join('、'))
      const missing = missingReportRules(next)
      if (missing.length) details.push('以下配置将保留，请在保存前重新选择字段：' + missing.join('、'))
      if (diff.removed.length || diff.changed.length || missing.length) {
        setReview({ original: report, next, details })
      } else {
        onChange(next)
        setActiveTab('display')
        message.success('已追加 ' + added.length + ' 个字段，默认隐藏')
      }
    } catch (cause) {
      if (current === sequence.current) message.error(formatError(cause, '同步表结构失败'))
    } finally {
      if (current === sequence.current) setSourceLoading(false)
    }
  }

  const displayColumns: TableColumnsType<ReportField> = [
    { title: '显示', width: 60, align: 'center', render: (_, field, index) => <Checkbox aria-label={`${field.fieldName} 显示`} checked={field.isShow} onChange={e => patchField(index, { isShow: e.target.checked })} /> },
    { title: '字段名', dataIndex: 'fieldName', width: 160, ellipsis: true },
    { title: '数据类型', dataIndex: 'dataType', width: 130, ellipsis: true, render: value => <Tag>{value}</Tag> },
    { title: '显示名称', width: 170, render: (_, field, index) => <Input aria-label={`${field.fieldName} 显示名称`} value={field.labelName} onChange={e => patchField(index, { labelName: e.target.value })} /> },
    { title: '显示类型', width: 125, render: (_, field, index) => <Select aria-label={`${field.fieldName} 显示类型`} value={field.showType} options={reportShowTypes.map(value => ({ value, label: value }))} onChange={value => patchField(index, { showType: value, unitFormat: defaultReportUnit(value) })} /> },
    { title: '单位格式', width: 166, render: (_, field, index) => <Select aria-label={`${field.fieldName} 单位格式`} placeholder="—" disabled={!reportUnitOptions(field.showType).length} value={field.unitFormat || undefined} options={reportUnitOptions(field.showType)} onChange={value => patchField(index, { unitFormat: value })} /> },
    { title: '列宽', width: 170, render: (_, field, index) => <Space.Compact className="report-width-control"><InputNumber aria-label={`${field.fieldName} 列宽`} value={field.width} min={field.widthUnit === '%' ? 1 : 40} max={field.widthUnit === '%' ? 100 : 2000} precision={field.widthUnit === '%' ? 1 : 0} onChange={value => patchField(index, { width: value ?? (field.widthUnit === '%' ? 10 : 140) })} /><Select aria-label={`${field.fieldName} 列宽单位`} value={field.widthUnit || 'px'} options={[{ label: 'px', value: 'px' }, { label: '%', value: '%' }]} onChange={value => patchField(index, { widthUnit: value, width: value === '%' ? 10 : 140 })} /></Space.Compact> },
    { title: '对齐', width: 136, align: 'center', render: (_, field, index) => <Radio.Group className="report-align-control" aria-label={`${field.fieldName} 对齐`} value={field.align} onChange={e => patchField(index, { align: e.target.value })}>{[{ value: 'left', label: '左对齐', icon: <AlignLeftOutlined /> }, { value: 'center', label: '居中', icon: <AlignCenterOutlined /> }, { value: 'right', label: '右对齐', icon: <AlignRightOutlined /> }].map(option => <Tooltip key={option.value} title={option.label}><Radio.Button value={option.value} aria-label={`${field.fieldName} ${option.label}`}>{option.icon}</Radio.Button></Tooltip>)}</Radio.Group> },
    { title: '效果示例', width: 145, render: (_, field) => <span className="report-format-example">{reportExample(field)}</span> },
  ]
  const queryColumns: TableColumnsType<ReportField> = [
    { title: '字段', width: 210, render: (_, field) => <div className="report-field-identity"><span>{field.fieldName}</span><small>{field.labelName}</small></div> },
    { title: '数据类型', dataIndex: 'dataType', width: 140, render: value => <Tag>{value}</Tag> },
    { title: '查询类型', width: 190, render: (_, field, index) => <Select virtual={false} aria-label={`${field.fieldName} 查询类型`} disabled={!canSearch} value={field.searchType} options={reportSearchTypes.map(value => ({ value, label: value }))} onChange={value => {
      patchField(index, normalizedReportSearch({ searchType: value, searchFunc: '' }))
    }} /> },
    { title: '可新增', width: 90, align: 'center', render: (_, field, index) => <Tooltip title={!canAdd ? '请先开启“允许新增”' : ''}><Checkbox aria-label={`${field.fieldName} 可新增`} disabled={!canAdd} checked={field.canAdd} onChange={e => patchField(index, { canAdd: e.target.checked })} /></Tooltip> },
    { title: '可编辑', width: 90, align: 'center', render: (_, field, index) => <Tooltip title={!canEdit ? '请先开启“允许编辑”' : ''}><Checkbox aria-label={`${field.fieldName} 可编辑`} disabled={!canEdit} checked={field.canEdit} onChange={e => patchField(index, { canEdit: e.target.checked })} /></Tooltip> },
    { title: '编辑类型', width: 120, render: (_, field, index) => <Select aria-label={`${field.fieldName} 编辑类型`} disabled={!field.canAdd && !field.canEdit} value={field.editType || '文本'} options={['文本', '数字', '日期', '日期时间', '下拉选项'].map(value => ({ value, label: value }))} onChange={editType => patchField(index, { editType })} /> },
    { title: '默认值 / 选项', width: 200, render: (_, field, index) => field.searchType === '下拉选项' || field.editType === '下拉选项' ? <Select aria-label={`${field.fieldName} 选项`} mode="tags" placeholder="输入选项后按回车" tokenSeparators={[',', '，', '\n', '\r']} value={Array.isArray(field.defaultData) ? field.defaultData as string[] : typeof field.defaultData === 'string' ? field.defaultData.split(/[,，\n]/).filter(Boolean) : []} onChange={(values: string[]) => patchField(index, { defaultData: [...new Set(values.map(v => v.trim()).filter(Boolean))] })} /> : <Input aria-label={`${field.fieldName} 默认值`} disabled={!field.canAdd} value={String(field.defaultData ?? '')} onChange={e => patchField(index, { defaultData: e.target.value })} /> },
    { title: '可汇总', width: 90, align: 'center', render: (_, field, index) => <Tooltip title={!isNumericField(field) ? '只有数值字段可汇总' : !useSummary ? '请先开启“启用汇总”' : ''}><Checkbox aria-label={`${field.fieldName} 可汇总`} disabled={!useSummary || !isNumericField(field)} checked={field.canSummary} onChange={e => patchField(index, { canSummary: e.target.checked })} /></Tooltip> },
	...(canDrillDown ? [{ title: '关联下钻', width: 230, render: (_: unknown, field: ReportField, index: number) => <Select aria-label={`${field.fieldName} 关联下钻`} allowClear showSearch optionFilterProp="label" placeholder={drillDownReportId ? '选择目标筛选字段' : '请先选择下钻报表'} disabled={!drillDownReportId} value={field.drillDownField || undefined} options={drillFields.map(target => ({ value: target.fieldName, label: `${target.labelName || target.fieldName}（${target.fieldName}）`, disabled: fields.some((other, i) => i !== index && other.drillDownField === target.fieldName) }))} onChange={value => patchField(index, { drillDownField: value || '' })} /> }] : []),
  ]

  const legacy = !value.source && !!(value.primaryDefinitionId || value.definitionIds?.length)
  const fieldOptions = fields.map(field => ({ value: field.fieldName, label: field.labelName || field.fieldName }))
  return <div className="rd-report-editor">
    <Modal centered title="确认同步表结构" open={!!review} okText="应用到草稿" cancelText="取消" onCancel={() => setReview(undefined)} onOk={() => {
      if (!review) return
      setReview(undefined)
      if (review.original !== value) { message.warning('报表已更改，请重新同步'); return }
      onChange(review.next)
      setActiveTab(missingReportRules(review.next).length ? 'other' : 'display')
    }}>
      <div style={{ maxHeight: '50vh', overflow: 'auto', overflowWrap: 'anywhere' }}>
        {review?.details.map((line, index) => <p key={index}>{line}</p>)}
      </div>
    </Modal>
    <Tabs tabBarExtraContent={!legacy && <Button icon={<SyncOutlined />} disabled={!value.source?.table} loading={sourceLoading} onClick={syncSchema}>同步表结构</Button>} activeKey={activeTab} onChange={setActiveTab} items={[
      { key: 'basic', label: '基础信息' },
      { key: 'display', label: '字段显示' },
      { key: 'query', label: '查询与编辑' },
      { key: 'other', label: '其他设置' },
    ]} />
    <Failure error={sourceError} />
    <div hidden={activeTab !== 'basic'} className="rd-report-basic">
      <div><SourcePicker api={api} value={value.source} disabled={sourceLoading} onChange={changeSource} />
        <label className="rd-config-field"><span>每页条数</span><Select value={value.pageSize ?? 50} options={[20, 50, 100, 200].map(size => ({ value: size, label: String(size) }))} onChange={pageSize => onChange({ ...value, pageSize })} /></label>
      </div>
      <div className="rd-report-capabilities">{([{ key: 'canDownload', label: '允许下载', fallback: true }, { key: 'canSearch', label: '允许查询', fallback: true }, { key: 'canDrillDown', label: '允许下钻' }, { key: 'canAdd', label: '允许新增' }, { key: 'canEdit', label: '允许编辑' }, { key: 'canDelete', label: '允许删除' }, { key: 'useSummary', label: '启用汇总' }, { key: 'autoColumnWidth', label: '自适应列宽', fallback: true }] as const).map(item => <label key={item.key} className="rd-config-field"><span>{item.label}</span><Switch aria-label={item.label} checked={value[item.key] ?? ('fallback' in item ? item.fallback : false)} onChange={checked => onChange({ ...value, [item.key]: checked })} /></label>)}</div>
      {legacy && <div className="rd-config-field-wide"><LegacyReportEditor {...props} /></div>}
    </div>
    {(activeTab === 'display' || activeTab === 'query') && <div className="rd-report-field-panel">
      {activeTab === 'query' && canDrillDown && <label className="rd-config-field rd-report-drill-target"><span>下钻报表</span><Select aria-label="下钻报表" allowClear showSearch optionFilterProp="label" value={drillDownReportId || undefined} options={resources.filter(item => item.kind === 'report' && item.body.enabled && (item.body as ReportBody).canSearch !== false && ((item.body as ReportBody).fields ?? []).some(field => field.searchType !== '无')).map(item => ({ value: item.id, label: item.name }))} onChange={id => onChange({ ...value, drillDownReportId: id, fields: fields.map(field => ({ ...field, drillDownField: '' })) })} /></label>}
      <WorkspaceTable<ReportField> key={activeTab} className="rd-report-fields" tableLayout="fixed" rowKey="fieldName" size="small" dataSource={fields} columns={activeTab === 'display' ? displayColumns : queryColumns} pagination={false} scroll={{ x: activeTab === 'display' ? 1220 : canDrillDown ? 1280 : 1050 }} locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请在基础信息中选择数据表" /> }} />
    </div>}
    {activeTab === 'other' && (legacy
      ? <LegacyReportSortEditor value={value} onChange={onChange} />
      : !value.source?.table || !fields.length
        ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请在基础信息中选择数据表" />
        : <div className="rd-report-other">
          <div>
            <label className="rd-report-sort"><span>默认排序</span><Select aria-label="默认排序" mode="multiple" allowClear showSearch optionFilterProp="label" placeholder="选择排序字段" value={value.sortRules ?? []} options={fieldOptions.flatMap(field => [{ value: `${field.value} asc`, label: `${field.label} ↑` }, { value: `${field.value} desc`, label: `${field.label} ↓` }])} onChange={sortRules => onChange({ ...value, sortRules })} /></label>
            <section><strong>固定过滤</strong><ResourceFilterEditor fields={fieldOptions} value={value.fixedFilters ?? []} onChange={fixedFilters => onChange({ ...value, fixedFilters })} /></section>
          </div>
          <ReportDataPermissionEditor api={api} value={value} onChange={onChange} />
        </div>)}
  </div>
}
