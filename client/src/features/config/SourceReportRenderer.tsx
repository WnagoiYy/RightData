import { reportSizer, useReportViewport } from './report-width'
import { useEventCallback } from '../../lib/use-event-callback'
import { Failure } from '../../components/Feedback'
import { ReportFullExport } from './ReportFullExport'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Checkbox, DatePicker, Empty, Input, InputNumber, message, Modal, Popconfirm, Select, Space, Switch, Table, Tag } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import dayjs from 'dayjs'
import { stableOperation, settleOperation } from '../data/data-utils'
import { formatError } from './core'
import { formatReportValue, reportColumnWidth } from './report-format'
import { pageSum, ReportExportButtons, ReportHeaderLabel } from './ReportRenderer'
import { ReportFilterBar } from './ReportFilterBar'
import type { RendererProps } from './resource-ui'
import { WorkspaceTable } from '../../components/WorkspaceTable'
import type { ExecuteOptions, QueryResult, ReportBody, ReportField, ResourceFilter } from './types'

function configuredOrder(rules: ReportBody['sortRules']): ExecuteOptions['orderBy'] {
  if (!rules?.length) return undefined
  return rules.map(rule => {
    const text = rule.trim()
    const suffix = /\s+(asc|desc)$/i.exec(text)
    return {
      field: suffix ? text.slice(0, suffix.index) : text,
      direction: suffix?.[1].toLowerCase() === 'desc' ? 'desc' : 'asc',
    }
  })
}

export function reportFieldFilters(fields: ReportField[], values: Record<string, unknown>): ResourceFilter[] {
  return fields.flatMap<ResourceFilter>(field => {
    const value = values[field.fieldName]
    if (value === '' || value === null || value === undefined || (Array.isArray(value) && !value.length) || field.searchType === '无') return []
    const period = field.searchType.startsWith('年份') ? 'year' : field.searchType.startsWith('月份') ? 'month' : undefined
    if (period && /^(DATE|TIMESTAMP)/i.test(field.dataType ?? '')) {
      const [from, to] = Array.isArray(value) ? value : [value, value]
      if (!from || !to) return []
      return [{ logic: 'and', rules: [
        { field: field.fieldName, op: 'gte', value: dayjs(String(from)).startOf(period).format('YYYY-MM-DD') },
        { field: field.fieldName, op: 'lt', value: dayjs(String(to)).startOf(period).add(1, period).format('YYYY-MM-DD') },
      ] }]
    }
    if (field.searchType.includes('范围') && Array.isArray(value)) {
      return [{ logic: 'and' as const, rules: [...(value[0] !== '' && value[0] != null ? [{ field: field.fieldName, op: 'gte', value: value[0] }] : []), ...(value[1] !== '' && value[1] != null ? [{ field: field.fieldName, op: 'lte', value: value[1] }] : [])] }]
    }
    return [{ field: field.fieldName, op: field.searchType === '文本模糊匹配' ? 'contains' : 'eq', value }]
  })
}

type SearchProps = { field: ReportField; value: unknown; onChange: (value: unknown) => void }

function AutoOptions({ field, value, onChange, execute }: SearchProps & { execute: RendererProps['execute'] }) {
  const [open, setOpen] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [loading, setLoading] = useState(false)
  const [options, setOptions] = useState<{ label: string; value: string }[]>([])
  const name = field.fieldName
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    let active = true
    setLoading(true)
    setOptions([])
    const timer = window.setTimeout(async () => {
      try {
        const result = await execute('', {}, { signal: controller.signal, optionField: name, optionSearch: keyword })
        if (active) setOptions(result.rows.flatMap(row => {
          const raw = row[result.fields?.[0]?.name ?? name] ?? row[name]
          return raw == null ? [] : [{ label: String(raw), value: String(raw) }]
        }))
      } catch (error) {
        if (active) void message.error(formatError(error, '读取下拉选项失败'))
      } finally {
        if (active) setLoading(false)
      }
    }, keyword ? 250 : 0)
    return () => { active = false; controller.abort(); window.clearTimeout(timer) }
  }, [execute, name, open, keyword])
  return <Select aria-label={field.labelName} allowClear showSearch filterOption={false} loading={loading}
    onOpenChange={next => { setOpen(next); if (!next) setKeyword('') }} onSearch={setKeyword}
    options={options} value={value as string | undefined} onChange={onChange} />
}

function SearchControl({ field, value, onChange }: SearchProps) {
  if (field.searchType.startsWith('年份') || field.searchType.startsWith('月份')) {
    const picker = field.searchType.startsWith('年份') ? 'year' : 'month'
    const format = picker === 'year' ? 'YYYY' : 'YYYYMM'
    if (field.searchType.includes('范围')) return <DatePicker.RangePicker picker={picker} separator="-" aria-label={field.labelName}
      value={Array.isArray(value) && value[0] && value[1] ? [dayjs(String(value[0])), dayjs(String(value[1]))] : null}
      onChange={dates => onChange(dates?.map(date => date?.format(format)))} />
    return <DatePicker picker={picker} aria-label={field.labelName} value={value ? dayjs(String(value)) : null} onChange={date => onChange(date?.format(format))} />
  }
  if (field.searchType.includes('日期')) {
    const time = field.searchType.includes('时间')
    if (field.searchType.includes('范围')) return <DatePicker.RangePicker separator="-" aria-label={field.labelName} showTime={time} value={Array.isArray(value) && value[0] && value[1] ? [dayjs(String(value[0])), dayjs(String(value[1]))] : null} onChange={(_, text) => onChange(text)} />
    return <DatePicker aria-label={field.labelName} showTime={time} value={value ? dayjs(String(value)) : null} onChange={(_, text) => onChange(text)} />
  }
  if (field.searchType === '数字范围') return <div className="rd-number-range" role="group" aria-label={field.labelName}><InputNumber placeholder="最小值" stringMode aria-label={`${field.labelName} 起始值`} value={Array.isArray(value) ? value[0] : undefined} onChange={next => onChange([next, Array.isArray(value) ? value[1] : null])} /><span className="rd-range-separator" aria-hidden="true">-</span><InputNumber placeholder="最大值" stringMode aria-label={`${field.labelName} 结束值`} value={Array.isArray(value) ? value[1] : undefined} onChange={next => onChange([Array.isArray(value) ? value[0] : null, next])} /></div>
  if (field.searchType === '数字') return <InputNumber stringMode aria-label={field.labelName} value={value as string | undefined} onChange={onChange} />
  if (field.searchType === '下拉选项') return <Select aria-label={field.labelName} allowClear showSearch value={value as string | undefined} options={(Array.isArray(field.defaultData) ? field.defaultData : typeof field.defaultData === 'string' ? field.defaultData.split(/[,，\n]/).filter(Boolean) : []).map(option => ({ value: String(option), label: String(option) }))} onChange={onChange} />
  return <Input aria-label={field.labelName} allowClear value={String(value ?? '')} onChange={event => onChange(event.target.value)} />
}

export function ReportSearchControl({ execute, ...props }: SearchProps & { execute: RendererProps['execute'] }) {
  return props.field.searchType === '下拉选项(自动读取)' ? <AutoOptions {...props} execute={execute} /> : <SearchControl {...props} />
}

export const searchSizeClasses: Record<string, string> = {
  年份范围: 'rd-param-date-range',
  月份范围: 'rd-param-date-range',
  数字范围: 'rd-param-number-range',
  日期时间范围: 'rd-param-datetime-range',
  日期范围: 'rd-param-date-range',
  日期时间: 'rd-param-datetime',
}

export function SourceReportRenderer({ resource, body, params, initialFilters, analysisFilters, initialOrderBy, onParamsChange, execute, api, permissions, preview, onDrill }: RendererProps & { body: ReportBody }) {
  const [snapshot, setSnapshot] = useState<{ key: string; data: QueryResult; page: number; pageSize: number }>()
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [revision, setRevision] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(body.pageSize ?? 50)
  const [filters, setFilters] = useState<ResourceFilter[]>(() => initialFilters ?? reportFieldFilters(body.fields ?? [], params))
  const defaultOrder = useMemo(() => configuredOrder(body.sortRules), [body.sortRules])
  const [manualOrder, setSorts] = useState<ExecuteOptions['orderBy']>(initialOrderBy)
  // undefined follows the report configuration; [] explicitly clears all sorting.
  const sorts = manualOrder ?? defaultOrder
  const [edit, setEdit] = useState<{ action: 'insert' | 'update'; token?: string; values: Record<string, unknown> }>()
  const [mutating, setMutating] = useState(false)
  const executor = useRef(execute)
  executor.current = execute
  const fields = body.fields ?? []
  const activeFilters = useMemo(() => analysisFilters ? [...analysisFilters, ...filters] : filters, [analysisFilters, filters])
  // Keep the previous page and its pager together until the next response commits.
  const queryKey = useMemo(() => JSON.stringify([resource.id, body, activeFilters, sorts, revision]), [resource.id, body, activeFilters, sorts, revision])
  const displayed = snapshot?.key === queryKey ? snapshot : undefined
  const result = displayed?.data
  const bound = (field: ReportField) => Object.prototype.hasOwnProperty.call(result?.boundValues ?? {}, field.fieldName)
  const visible = fields.filter(field => field.isShow)
  const { surface, availableWidth, bodyWidth } = useReportViewport(body.autoColumnWidth !== false || visible.some(field => field.widthUnit === '%'))
  const searchFields = body.canSearch !== false ? fields.filter(field => field.searchType && field.searchType !== '无') : []
  const canExportAll = body.canDownload !== false && !preview && !!api && (permissions?.includes('*') || permissions?.includes('data.export'))
  const canWrite = !preview && !!api
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    setLoading(true); setError('')
    const load = async () => {
      try {
        const data = await executor.current('', {}, { signal: controller.signal, visibleOnly: true, filters: activeFilters, orderBy: sorts, clearSort: sorts?.length === 0, offset: (page - 1) * pageSize, limit: pageSize })
        if (active) setSnapshot({ key: queryKey, data, page, pageSize })
      } catch (cause) {
        if (active) setError(formatError(cause, '报表查询失败'))
      } finally {
        if (active) { setLoading(false); setSubmitted(false) }
      }
    }
    void load()
    return () => { active = false; controller.abort() }
  }, [queryKey, page, pageSize])

  const originalParams = useRef(JSON.stringify(params))
  const search = (nextFilters: ResourceFilter[], manual = false) => {
    setSubmitted(manual)
    setFilters(nextFilters)
    setSorts(undefined)
    setPage(1)
    setRevision(current => current + 1)
  }
  const submit = () => search(initialFilters && JSON.stringify(params) === originalParams.current ? initialFilters : reportFieldFilters(fields, params), true)
  const mutate = useEventCallback(async (action: 'insert' | 'update' | 'delete', token?: string) => {
    if (!api || !canWrite || mutating) return
    const writable = fields.filter(field => !bound(field) && (action === 'insert' ? field.canAdd : field.canEdit))
    const values = action === 'delete' ? undefined : Object.fromEntries(writable.filter(field => edit?.values[field.fieldName] !== undefined).map(field => [field.fieldName, edit!.values[field.fieldName]]))
    const payload = { version: resource.version, operations: [{ action, rowToken: token, values }] }
    const operation = stableOperation(`report-${action}`, { resourceId: resource.id, body: payload })
    setMutating(true)
    try {
      await api.request(`/api/v1/resources/${encodeURIComponent(resource.id)}/records:mutate`, { method: 'POST', body: payload, idempotencyKey: operation.key })
      settleOperation(operation); setEdit(undefined); setRevision(current => current + 1); message.success('记录已保存')
    } catch (cause) { message.error(formatError(cause, '记录操作失败')) }
    finally { setMutating(false) }
  })
  const drill = useEventCallback(async (rowToken?: string) => {
    if (!api || !rowToken || !onDrill || preview) return
    try {
      const response = await api.request<{ resourceId: string; params: Record<string, unknown>; filters: ResourceFilter[] }>(`/api/v1/resources/${encodeURIComponent(resource.id)}/drilldown`, { method: 'POST', body: { rowToken } })
      onDrill(response.resourceId, response.params, response.filters)
    } catch (cause) { message.error(formatError(cause, '下钻失败')) }
  })
  const canDrill = !!(body.canDrillDown && !preview && onDrill)
  const canEdit = body.canEdit && fields.some(field => field.canEdit && !bound(field))
  // Draft filter and edit values do not change the last submitted result.
  const table = useMemo(() => {
    const { size, fill } = reportSizer(body.autoColumnWidth, [resource.id, body.source], result?.rows)
    const columns: ColumnsType<Record<string, unknown>> = visible.map(field => ({
      key: field.fieldName, dataIndex: field.fieldName, title: <ReportHeaderLabel label={field.labelName} />, align: field.align,
      width: size(Math.round(reportColumnWidth(field, availableWidth)), field.fieldName, field.labelName,
        [field.dataType, field.showType, field.unitFormat],
        value => field.showType === '复选' ? '' : field.showType === '标签' ? String(value ?? '') : formatReportValue(value, field),
        (field.showType === '标签' ? 24 : 0) + (canDrill && field.drillDownField ? 16 : 0)), ellipsis: true,
      showSorterTooltip: { title: field.labelName, placement: 'bottom' },
      sorter: true, sortOrder: sorts?.find(sort => sort.field === field.fieldName)?.direction === 'asc' ? 'ascend' : sorts?.find(sort => sort.field === field.fieldName)?.direction === 'desc' ? 'descend' : null,
      render: (value, _row, index) => {
        const display = field.showType === '复选' ? <Checkbox checked={value === true || value === 1 || value === 'true'} disabled /> : field.showType === '标签' ? <Tag>{String(value ?? '')}</Tag> : formatReportValue(value, field)
        return canDrill && field.drillDownField ? <Button size="small" type="link" onClick={() => void drill(result?.rowTokens?.[index])}>{display}</Button> : display
      },
    }))
    if (canWrite && (body.canEdit || body.canDelete)) columns.push({ key: '__actions', title: '操作', width: 120, fixed: 'right', render: (_, row, index) => <Space size={0}>
      {canEdit && <Button size="small" type="link" disabled={!result?.rowTokens?.[index] || mutating} onClick={() => setEdit({ action: 'update', token: result?.rowTokens?.[index], values: Object.fromEntries(fields.filter(field => field.canEdit).map(field => [field.fieldName, row[field.fieldName]])) })}>编辑</Button>}
      {body.canDelete && <Popconfirm title="删除这条记录？" okText="删除" cancelText="取消" onConfirm={() => mutate('delete', result?.rowTokens?.[index])}><Button size="small" type="link" danger disabled={!result?.rowTokens?.[index] || mutating}>删除</Button></Popconfirm>}
    </Space> })
    fill(columns, bodyWidth)
    return <div className="rd-config-data-surface" ref={surface}><WorkspaceTable size="small" rowKey={(_, index) => String(index)} columns={columns} dataSource={result?.rows ?? []} loading={loading} locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据" /> }} tableLayout="fixed" scroll={{ x: columns.reduce((total, column) => total + Number(column.width), 0) }} pagination={{ current: displayed?.page ?? page, pageSize: displayed?.pageSize ?? pageSize, total: result?.total ?? 0, showSizeChanger: true, showTotal: total => `共 ${total} 条` }} onChange={(pagination, _, sorter, extra) => {
        setSubmitted(false)
        if (extra.action === 'paginate') { setPage(pagination.current ?? 1); setPageSize(pagination.pageSize ?? 50) }
        else if (extra.action === 'sort') { setPage(1); setSorts((Array.isArray(sorter) ? sorter : [sorter]).filter(item => item.order).map(item => ({ field: String(item.field), direction: item.order === 'ascend' ? 'asc' : 'desc' }))) }
      }} summary={currentRows => body.useSummary && currentRows.length > 0 && visible.some(field => field.canSummary) ? <Table.Summary.Row>{visible.map((field, index) => <Table.Summary.Cell key={field.fieldName} index={index}>{field.canSummary ? `合计：${pageSum(currentRows, field)}` : ''}</Table.Summary.Cell>)}{columns.length > visible.length && <Table.Summary.Cell index={visible.length} />}</Table.Summary.Row> : null} /></div>
  }, [body, resource.id, availableWidth, bodyWidth, sorts, displayed, result, loading, page, pageSize, canWrite, canEdit, canDrill, mutating, mutate, drill])
  return <div className="rd-config-runtime rd-report-runtime" data-auto-width={body.autoColumnWidth !== false}>
    <ReportFilterBar fields={searchFields.map(field => ({
      key: field.fieldName,
      label: field.labelName,
      sizeClass: searchSizeClasses[field.searchType],
      control: <ReportSearchControl execute={execute} field={field} value={params[field.fieldName]} onChange={value => onParamsChange({ ...params, [field.fieldName]: value })} />,
    }))} actions={<>
      {searchFields.length > 0 && <Button onClick={() => { onParamsChange({}); search([]) }}>重置</Button>}
      <Button type="primary" aria-label={searchFields.length ? '查询' : '刷新数据'} aria-busy={submitted} loading={submitted} onClick={submit}>{searchFields.length ? '查询' : '刷新数据'}</Button>
      {canWrite && body.canAdd && fields.some(field => field.canAdd || bound(field)) && <Button disabled={!!body.dataPermission?.enabled && !result?.boundValues} onClick={() => setEdit({ action: 'insert', values: Object.fromEntries(fields.filter(field => field.canAdd && field.defaultData !== undefined && field.searchType !== '下拉选项' && field.editType !== '下拉选项').map(field => [field.fieldName, field.defaultData])) })}>新增记录</Button>}
      {canExportAll && api ? <ReportFullExport api={api} resourceId={resource.id} version={resource.version} name={resource.name} options={{ filters: activeFilters, orderBy: sorts }} /> : body.canDownload !== false && (preview || !api) ? <ReportExportButtons name={resource.name} result={result} configuredColumns={visible.map(field => ({ key: field.fieldName, title: field.labelName }))} /> : null}
    </>} />
    <Failure error={error} retry={() => setRevision(current => current + 1)} />
    {table}
    <Modal className="rd-config-modal" open={!!edit} title={edit?.action === 'insert' ? '新增记录' : '编辑记录'} okText="保存" cancelText="取消" confirmLoading={mutating} onCancel={() => !mutating && setEdit(undefined)} onOk={() => edit && void mutate(edit.action, edit.token)}>
      <div className="rd-config-form-grid">{fields.filter(field => edit?.action === 'insert' ? field.canAdd || (bound(field) && field.isShow) : field.canEdit && (!bound(field) || field.isShow)).map(field => <label className="rd-config-field" key={field.fieldName}><span>{field.labelName}</span>{bound(field) ? <Input readOnly value={edit?.action === 'insert' ? result?.boundValues?.[field.fieldName] : String(edit?.values[field.fieldName] ?? '')} /> : field.dataType === 'BOOLEAN' ? <Switch checked={edit?.values[field.fieldName] === true || edit?.values[field.fieldName] === 1 || edit?.values[field.fieldName] === 'true'} onChange={value => setEdit(current => current && { ...current, values: { ...current.values, [field.fieldName]: value } })} /> : <SearchControl field={{ ...field, searchType: field.editType || '文本' }} value={edit?.values[field.fieldName]} onChange={value => setEdit(current => current && { ...current, values: { ...current.values, [field.fieldName]: value } })} />}</label>)}</div>
    </Modal>
  </div>
}



