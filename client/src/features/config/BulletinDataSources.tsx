import { Failure } from '../../components/Feedback'
import { useEffect, useRef, useState } from 'react'
import { Button, Empty, Input, InputNumber, Select, Space, Switch, Table } from 'antd'
import { SourcePicker, type SourceField } from './SourcePicker'
import { formatError } from './core'
import type { Execute } from './resource-ui'
import type { BulletinDataSource, ConfigApi, QueryResult, ResourceParameter } from './types'

const emptyVisual = (): BulletinDataSource['visualQuery'] => ({ schema: 'main', table: '', fields: [], filters: [], groupBy: [], orderBy: [] })
export function BulletinDataSources({ api, value, parameters, params, execute, onChange }: { api: ConfigApi; value: BulletinDataSource[]; parameters: ResourceParameter[]; params: Record<string, unknown>; execute: Execute; onChange: (value: BulletinDataSource[]) => void }) {
  const [selected, setSelected] = useState(0)
  const source = value[selected]
  const [fields, setFields] = useState<SourceField[]>([])
  const [result, setResult] = useState<QueryResult>()
  const [error, setError] = useState('')
  const [testing, setTesting] = useState(false)
  const sequence = useRef(0)
  const update = (patch: Partial<BulletinDataSource>) => onChange(value.map((item, index) => index === selected ? { ...item, ...patch } : item))
  const query = source?.visualQuery ?? emptyVisual()
  const updateQuery = (patch: Partial<BulletinDataSource['visualQuery']>) => update({ visualQuery: { ...query, ...patch } })
  useEffect(() => {
    sequence.current++; setResult(undefined); setError(''); setTesting(false)
    return () => { sequence.current++ }
  }, [source, params])
  useEffect(() => {
    setFields([])
    if (!source?.datasetId || !query.table) return
    const controller = new AbortController()
    api.request<{ fields: SourceField[] }>(`/api/v1/datasets/${encodeURIComponent(source.datasetId)}/tables/${encodeURIComponent(query.table)}/schema`, { signal: controller.signal }).then(data => { if (!controller.signal.aborted) setFields(data.fields ?? []) }).catch(cause => { if (!controller.signal.aborted) setError(formatError(cause)) })
    return () => controller.abort()
  }, [api, source?.datasetId, query.table])
  const options = fields.map(field => ({ value: field.name, label: field.name }))
  const test = async () => {
    const current = ++sequence.current; setTesting(true); setResult(undefined); setError('')
    try { const data = await execute('', params, { sourceKey: source.key }); if (current === sequence.current) setResult(data) }
    catch (cause) { if (current === sequence.current) setError(formatError(cause)) }
    finally { if (current === sequence.current) setTesting(false) }
  }
  return <div className="rd-bulletin-sources">
    <div className="rd-config-section-head"><Select aria-label="通报数据源" value={source ? selected : undefined} options={value.map((item, index) => ({ value: index, label: item.name || item.key }))} onChange={setSelected} placeholder="选择数据源" /><Space><Button onClick={() => { let key = `source${value.length + 1}`; while (value.some(item => item.key === key)) key += '_'; onChange([...value, { key, name: '新数据源', datasetId: '', mode: 'visual', sql: '', visualQuery: emptyVisual(), autoRun: true, maxRows: 1000, timeoutSeconds: 15 }]); setSelected(value.length) }}>添加数据源</Button>{source && <Button danger onClick={() => { onChange(value.filter((_, index) => index !== selected)); setSelected(Math.max(0, selected - 1)) }}>删除数据源</Button>}</Space></div>
    {!source ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据源" /> : <>
      <div className="rd-config-form-grid">
        <label className="rd-config-field"><span>数据源标识</span><Input aria-label="数据源标识" value={source.key} onChange={e => update({ key: e.target.value.replace(/[^A-Za-z0-9_]/g, '') })} /></label>
        <label className="rd-config-field"><span>数据源名称</span><Input aria-label="数据源名称" value={source.name} onChange={e => update({ name: e.target.value })} /></label>
        <label className="rd-config-field"><span>查询方式</span><Select aria-label="查询方式" value={source.mode} options={[{ value: 'visual', label: '可视化查询' }, { value: 'sql', label: 'SQL 查询' }]} onChange={mode => update({ mode })} /></label>
        <label className="rd-config-field"><span>自动运行</span><Switch checked={source.autoRun} onChange={autoRun => update({ autoRun })} /></label>
        <label className="rd-config-field"><span>最大行数</span><InputNumber min={1} max={100000} value={source.maxRows} onChange={maxRows => update({ maxRows: maxRows ?? 1000 })} /></label>
        <label className="rd-config-field"><span>超时秒数</span><InputNumber min={1} max={120} value={source.timeoutSeconds} onChange={timeoutSeconds => update({ timeoutSeconds: timeoutSeconds ?? 15 })} /></label>
      </div>
      <SourcePicker api={api} showTable={source.mode === 'visual'} value={{ datasetId: source.datasetId || source.connectionId || '', table: query.table }} onChange={next => update({ datasetId: next.datasetId, connectionId: next.datasetId, visualQuery: { ...emptyVisual(), table: next.table } })} />
      {source.mode === 'sql' ? <label className="rd-config-field rd-config-field-wide"><span>SQL</span><Input.TextArea aria-label="数据源 SQL" className="rd-config-code" rows={10} value={source.sql} onChange={e => update({ sql: e.target.value })} /></label> : <>
        <div className="rd-config-section-head"><strong>查询字段</strong><Button onClick={() => updateQuery({ fields: [...query.fields, { field: fields[0]?.name || '', aggregate: '', alias: '' }] })}>添加字段</Button></div>
        {query.fields.map((field, index) => <div className="rd-bulletin-query-row" key={index}><Select aria-label="查询字段" value={field.field} options={options} onChange={name => updateQuery({ fields: query.fields.map((item, i) => i === index ? { ...item, field: name } : item) })} /><Select aria-label="聚合方式" value={field.aggregate || ''} options={['', 'count', 'sum', 'avg', 'min', 'max', 'count_distinct'].map(value => ({ value, label: ({ '': '明细', count: '计数', sum: '求和', avg: '平均', min: '最小', max: '最大', count_distinct: '去重计数' })[value] }))} onChange={aggregate => updateQuery({ fields: query.fields.map((item, i) => i === index ? { ...item, aggregate } : item) })} /><Input aria-label="字段别名" placeholder="别名" value={field.alias} onChange={e => updateQuery({ fields: query.fields.map((item, i) => i === index ? { ...item, alias: e.target.value } : item) })} /><Button danger onClick={() => updateQuery({ fields: query.fields.filter((_, i) => i !== index) })}>删除</Button></div>)}
        <label className="rd-config-field"><span>分组字段</span><Select mode="multiple" value={query.groupBy} options={options} onChange={groupBy => updateQuery({ groupBy })} /></label>
        <div className="rd-config-section-head"><strong>筛选条件</strong><Button onClick={() => updateQuery({ filters: [...query.filters, { field: fields[0]?.name || '', operator: '=', value: '' }] })}>添加条件</Button></div>
        {query.filters.map((filter, index) => { const patch = (next: Partial<typeof filter>) => updateQuery({ filters: query.filters.map((item, i) => i === index ? { ...item, ...next } : item) }); return <div className="rd-bulletin-query-row" key={index}>
          <Select aria-label="筛选字段" value={filter.field} options={options} onChange={field => patch({ field })} /><Select aria-label="运算符" value={filter.operator} options={['=', '!=', '>', '>=', '<', '<=', 'LIKE', 'IN', 'between', 'is_null', 'is_not_null'].map(value => ({ value, label: value }))} onChange={operator => patch({ operator, value: ['IN', 'between'].includes(operator) ? [] : '' })} />
          <Select aria-label="绑定参数" allowClear placeholder="固定值" value={filter.paramKey || undefined} options={parameters.map(item => ({ value: item.key, label: item.label || item.key }))} onChange={paramKey => patch({ paramKey })} />
          {!filter.paramKey && !filter.operator.includes('null') && (['IN', 'between'].includes(filter.operator) ? <Select mode="tags" aria-label="筛选值" value={Array.isArray(filter.value) ? filter.value as string[] : []} onChange={value => patch({ value })} /> : <Input aria-label="筛选值" value={String(filter.value ?? '')} onChange={e => patch({ value: e.target.value })} />)}<Button danger onClick={() => updateQuery({ filters: query.filters.filter((_, i) => i !== index) })}>删除</Button>
        </div> })}
        <div className="rd-config-section-head"><strong>排序</strong><Button onClick={() => updateQuery({ orderBy: [...query.orderBy, { field: fields[0]?.name || '', direction: 'ASC' }] })}>添加排序</Button></div>
        {query.orderBy.map((sort, index) => <div className="rd-bulletin-query-row" key={index}><Select value={sort.field} options={options} onChange={field => updateQuery({ orderBy: query.orderBy.map((item, i) => i === index ? { ...item, field } : item) })} /><Select value={sort.direction} options={[{ value: 'ASC', label: '升序' }, { value: 'DESC', label: '降序' }]} onChange={direction => updateQuery({ orderBy: query.orderBy.map((item, i) => i === index ? { ...item, direction } : item) })} /><Button danger onClick={() => updateQuery({ orderBy: query.orderBy.filter((_, i) => i !== index) })}>删除</Button></div>)}
      </>}
      <Button type="primary" loading={testing} disabled={!source.datasetId} onClick={() => void test()}>测试数据源</Button>
      <Failure error={error} />
      {result && <Table size="small" rowKey={(_, index) => String(index)} dataSource={result.rows} columns={result.fields.map(field => ({ title: field.name, dataIndex: field.name, render: value => value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value) }))} scroll={{ x: true, y: 260 }} pagination={{ pageSize: 10, showTotal: () => `共 ${result.total} 条` }} />}
    </>}
  </div>
}

