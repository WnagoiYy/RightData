import { Button, Input, Select, Space } from 'antd'
import type { ResourceFilter } from './types'

const operators = [{ value: 'eq', label: '等于' }, { value: 'ne', label: '不等于' }, { value: 'contains', label: '包含' }, { value: 'gt', label: '大于' }, { value: 'gte', label: '大于等于' }, { value: 'lt', label: '小于' }, { value: 'lte', label: '小于等于' }, { value: 'is_null', label: '为空' }, { value: 'is_not_null', label: '不为空' }, { value: 'in', label: '属于' }]
export function ResourceFilterEditor({ value, fields, onChange }: { value: ResourceFilter[]; fields: { value: string; label: string }[]; onChange: (next: ResourceFilter[]) => void }) {
  const update = (index: number, patch: Partial<ResourceFilter>) => onChange(value.map((item, i) => i === index ? { ...item, ...patch } : item))
  return <div className="rd-filter-editor">{value.map((filter, index) => <div key={index} className="rd-filter-row">
    {filter.rules ? <div className="rd-filter-group"><Select aria-label="条件关系" value={filter.logic ?? 'and'} options={[{ value: 'and', label: '全部满足' }, { value: 'or', label: '任一满足' }]} onChange={logic => update(index, { logic })} /><ResourceFilterEditor fields={fields} value={filter.rules} onChange={rules => update(index, { rules })} /></div> : <>
      <Select aria-label="过滤字段" showSearch optionFilterProp="label" placeholder="字段" value={filter.field} options={fields} onChange={field => update(index, { field })} />
      <Select aria-label="过滤运算" value={filter.op ?? 'eq'} options={operators} onChange={op => update(index, { op })} />
      {!['is_null', 'is_not_null'].includes(filter.op ?? '') && (filter.op === 'in' ? <Select aria-label="过滤值" mode="tags" value={(filter.values ?? []).map(String)} onChange={values => update(index, { values })} /> : <Input aria-label="过滤值" value={String(filter.value ?? '')} onChange={event => update(index, { value: event.target.value })} />)}
    </>}
    <Button danger type="text" aria-label="删除过滤条件" onClick={() => onChange(value.filter((_, i) => i !== index))}>删除</Button>
  </div>)}<Space><Button size="small" onClick={() => onChange([...value, { field: fields[0]?.value, op: 'eq', value: '' }])}>添加条件</Button><Button size="small" onClick={() => onChange([...value, { logic: 'or', rules: [{ field: fields[0]?.value, op: 'eq', value: '' }] }])}>添加条件组</Button></Space></div>
}
