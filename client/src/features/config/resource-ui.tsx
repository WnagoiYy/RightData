import { StringPicker } from '../../components/StringPicker';
import { useMemo } from 'react'
import { Button, DatePicker, Empty, Input, InputNumber, Select, Space, Table } from 'antd'
import dayjs from 'dayjs'
import type { ColumnsType } from 'antd/es/table'
import { ReportFilterBar } from './ReportFilterBar'
import { parameterDefaults } from './parameter-defaults'
export { parameterDefaults } from './parameter-defaults'
import type { ConfigApi, ExecuteOptions, QueryResult, ReportColumn, ResourceFilter, ResourceParameter, SharedConfig } from './types'

export type Execute = (definitionId: string, params: Record<string, unknown>, options?: ExecuteOptions) => Promise<QueryResult>
export type MetricBatch = {
  size: number
  execute: (widgetIds: string[], params: Record<string, unknown>) => Promise<Record<string, QueryResult>>
}
export type ImageFormat = 'png' | 'jpeg'
export type RendererProps = {
  resource: SharedConfig
  params: Record<string, unknown>
  onParamsChange: (params: Record<string, unknown>) => void
  execute: Execute
  metricBatch?: MetricBatch
  loading?: boolean
  api?: ConfigApi
  permissions?: string[]
  preview?: boolean
  initialFilters?: ResourceFilter[]
  analysisFilters?: ResourceFilter[]
  initialOrderBy?: ExecuteOptions['orderBy']
  onDrill?: (resourceId: string, params: Record<string, unknown>, filters?: ResourceFilter[]) => void
}

export function ResourceParameterBar({
  parameters,
  value,
  onChange,
  onSubmit,
  loading,
  actions,
  report = false,
}: {
  parameters: ResourceParameter[]
  value: Record<string, unknown>
  onChange: (value: Record<string, unknown>) => void
  onSubmit: () => void
  loading?: boolean
  actions?: React.ReactNode
  report?: boolean
}) {
  const fields = resourceParameterFields(parameters, value, onChange)
  const buttons = <>
    {fields.length > 0 && <Button onClick={() => onChange(parameterDefaults(parameters))}>重置</Button>}
    <Button type="primary" loading={loading} onClick={onSubmit}>{fields.length ? '查询' : '刷新数据'}</Button>
    {actions}
  </>

  if (report) return <ReportFilterBar fields={fields} actions={buttons} />
  if (!fields.length) return <div className="rd-config-querybar rd-config-querybar-actions">{buttons}</div>
  return <div className="rd-config-querybar">
    <div className="rd-config-params">
      {fields.map(field => <label className={`rd-config-param ${field.sizeClass ?? ''}`} key={field.key}><span>{field.label}</span>{field.control}</label>)}
    </div>
    <Space size={8} className="rd-config-query-actions">{buttons}</Space>
  </div>
}

export function formatCell(value: unknown, column?: ReportColumn): string {
  if (value === null || value === undefined || value === '') return '--'
  if (column?.format === 'number' && typeof value === 'number') return value.toLocaleString('zh-CN')
  if (column?.format === 'percent' && typeof value === 'number') return `${(value * 100).toFixed(2).replace(/\.00$/, '')}%`
  if ((column?.format === 'date' || column?.format === 'datetime') && typeof value === 'string') {
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) return column.format === 'date' ? date.toLocaleDateString('zh-CN') : date.toLocaleString('zh-CN')
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

const cellCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export function compareCellValues(left: unknown, right: unknown): number {
  if (left === right) return 0
  if (left === null || left === undefined) return 1
  if (right === null || right === undefined) return -1
  if (typeof left === 'number' && typeof right === 'number') return left - right
  const leftText = typeof left === 'object' ? JSON.stringify(left) : String(left)
  const rightText = typeof right === 'object' ? JSON.stringify(right) : String(right)
  return cellCollator.compare(leftText, rightText)
}

export function ResultTable({ result, configuredColumns, pageSize = 20 }: { result?: QueryResult; configuredColumns?: ReportColumn[]; pageSize?: number }) {
  const columns = useMemo<ColumnsType<Record<string, unknown>>>(() => {
    if (!result) return []
    const preferred = (configuredColumns ?? []).filter((column) => column.key)
    const source: ReportColumn[] = preferred.length ? preferred : result.fields.map((field) => ({ key: field.name, title: field.name }))
    return source.map((column) => ({
      title: column.title || column.key,
      dataIndex: column.key,
      key: column.key,
      width: column.width,
      ellipsis: true,
      sorter: (left, right) => compareCellValues(left[column.key], right[column.key]),
      render: (value: unknown) => formatCell(value, column),
    }))
  }, [configuredColumns, result])
  if (!result) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="执行查询后显示数据" />
  return <Table
    size="small"
    rowKey={(_, index) => String(index)}
    columns={columns}
    dataSource={result.rows}
    pagination={{ pageSize: Math.max(1, pageSize), hideOnSinglePage: true, showSizeChanger: false, showTotal: (total) => `共 ${total} 条` }}
    scroll={{ x: 'max-content' }}
    summary={(currentRows) => columns.length ? <Table.Summary.Row><Table.Summary.Cell index={0} colSpan={columns.length}>当前页 {currentRows.length} 条 · 已加载 {result.rows.length} 条 · 查询总数 {result.total} 条</Table.Summary.Cell></Table.Summary.Row> : null}
  />
}



export function resourceParameterFields(parameters: ResourceParameter[], value: Record<string, unknown>, onChange: (next: Record<string, unknown>) => void) {
  return [...parameters].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)).map((parameter) => {
    const current = value[parameter.key]
    const set = (next: unknown) => onChange({ ...value, [parameter.key]: next })
    let control
    if (parameter.type === 'number') {
      control = <InputNumber value={typeof current === 'number' ? current : undefined} onChange={set} placeholder="请输入" />
    } else if (parameter.type === 'date' || parameter.type === 'month') {
      control = <StringPicker aria-label={parameter.label || parameter.key} type={parameter.type} value={typeof current === 'string' ? current : ''} onChange={set} />
    } else if (parameter.type === 'dateRange') {
      control = <DatePicker.RangePicker separator="-" value={Array.isArray(current) && current.length === 2 && current[0] && current[1] ? [dayjs(String(current[0])), dayjs(String(current[1]))] : null} onChange={(_, dates) => set(dates)} />
    } else if (parameter.type === 'select' || parameter.type === 'multiSelect') {
      control = <Select allowClear mode={parameter.type === 'multiSelect' ? 'multiple' : undefined} value={current as string | string[] | undefined} options={(parameter.options ?? []).map((option) => ({ label: option, value: option }))} onChange={set} placeholder="请选择" />
    } else {
      control = <Input allowClear value={String(current ?? '')} onChange={(event) => set(event.target.value)} placeholder="请输入" />
    }
    return {
      key: parameter.key,
      label: <>{parameter.label || parameter.key}{parameter.required && <em>*</em>}</>,
      sizeClass: parameter.type === 'dateRange' ? 'rd-param-date-range' : undefined,
      control,
    }
  })
}
