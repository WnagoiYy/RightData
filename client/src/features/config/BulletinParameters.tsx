import { StringPicker } from '../../components/StringPicker';
import { Button, DatePicker, Empty, Input, InputNumber, Select, Switch } from 'antd'
import dayjs from 'dayjs'
import type { BulletinDataSource, ResourceParameter } from './types'

export function BulletinParameters({ value, sources, onChange }: { value: ResourceParameter[]; sources: BulletinDataSource[]; onChange: (value: ResourceParameter[]) => void }) {
  const update = (index: number, patch: Partial<ResourceParameter>) => onChange(value.map((item, i) => i === index ? { ...item, ...patch } : item))
  return <div className="rd-bulletin-parameters">
    <Button onClick={() => { let key = `param${value.length + 1}`; while (value.some(item => item.key === key)) key += '_'; onChange([...value, { key, label: '新参数', type: 'text', optionsMode: 'static', defaultMode: '' }]) }}>添加参数</Button>
    {!value.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无参数" />}
    {value.map((item, index) => <div className="rd-bulletin-parameter" key={index}>
      <div className="rd-config-section-head"><strong>{item.label || item.key}</strong><Button danger type="text" onClick={() => onChange(value.filter((_, i) => i !== index))}>删除参数</Button></div>
      <div className="rd-config-form-grid">
        <label className="rd-config-field"><span>参数标识</span><Input aria-label="参数标识" value={item.key} onChange={e => update(index, { key: e.target.value.replace(/[^A-Za-z0-9_]/g, '') })} /></label>
        <label className="rd-config-field"><span>显示名称</span><Input aria-label="参数名称" value={item.label} onChange={e => update(index, { label: e.target.value })} /></label>
        <label className="rd-config-field"><span>参数类型</span><Select aria-label="参数类型" value={item.type} options={Object.entries({ text: '文本', number: '数字', date: '日期', month: '月份', dateRange: '日期范围', select: '单选', multiSelect: '多选' }).map(([value, label]) => ({ value, label }))} onChange={type => update(index, { type, defaultValue: undefined, defaultMode: '' })} /></label>
        <label className="rd-config-field"><span>必填</span><Switch checked={item.required} onChange={required => update(index, { required })} /></label>
        <label className="rd-config-field"><span>占位文字</span><Input value={item.placeholder} onChange={e => update(index, { placeholder: e.target.value })} /></label>
        <label className="rd-config-field"><span>排序</span><InputNumber value={item.sortOrder ?? index} onChange={sortOrder => update(index, { sortOrder: sortOrder ?? 0 })} /></label>
        {['date', 'month', 'dateRange'].includes(item.type) && <label className="rd-config-field"><span>默认方式</span><Select value={item.defaultMode || ''} options={[{ value: '', label: '固定值' }, { value: 'today', label: '今天' }, { value: 'currentMonth', label: '本月' }]} onChange={defaultMode => update(index, { defaultMode: defaultMode as ResourceParameter['defaultMode'] })} /></label>}
        {!item.defaultMode && <label className="rd-config-field"><span>默认值</span>{item.type === 'number' ? <InputNumber value={item.defaultValue as number} onChange={defaultValue => update(index, { defaultValue })} /> : item.type === 'dateRange' ? <DatePicker.RangePicker separator="-" value={Array.isArray(item.defaultValue) && item.defaultValue.length === 2 && item.defaultValue[0] && item.defaultValue[1] ? [dayjs(String(item.defaultValue[0])), dayjs(String(item.defaultValue[1]))] : null} onChange={(_, dates) => update(index, { defaultValue: dates })} /> : item.type === 'multiSelect' ? <Select mode="tags" value={Array.isArray(item.defaultValue) ? item.defaultValue as string[] : []} options={(item.options ?? []).map(value => ({ value, label: value }))} onChange={defaultValue => update(index, { defaultValue })} /> : item.type === 'date' || item.type === 'month' ? <StringPicker type={item.type} value={String(item.defaultValue ?? '')} onChange={defaultValue => update(index, { defaultValue })} /> : <Input value={String(item.defaultValue ?? '')} onChange={e => update(index, { defaultValue: e.target.value })} />}</label>}
        {['select', 'multiSelect'].includes(item.type) && <>
          <label className="rd-config-field"><span>选项来源</span><Select value={item.optionsMode || 'static'} options={[{ value: 'static', label: '固定选项' }, { value: 'source', label: '数据源' }]} onChange={optionsMode => update(index, { optionsMode })} /></label>
          <label className="rd-config-field"><span>{item.optionsMode === 'source' ? '数据源' : '选项'}</span>{item.optionsMode === 'source' ? <Select value={item.optionsSourceKey} options={sources.map(source => ({ value: source.key, label: source.name }))} onChange={optionsSourceKey => update(index, { optionsSourceKey })} /> : <Select mode="tags" value={item.options ?? []} onChange={options => update(index, { options })} />}</label>
        </>}
      </div>
    </div>)}
  </div>
}

