import { DatePicker, Input, InputNumber, Select } from 'antd'
import dayjs from 'dayjs'
import type { DashboardFilter } from './dashboard-types'
export function DashboardFilterControl({ filter, value, onChange }: { filter: DashboardFilter; value: unknown; onChange: (value: unknown) => void }) {
  const common = { size: 'middle' as const, className: 'dashboard-filter-control' }
  return <label className="dashboard-filter-item"><span>{filter.label}{filter.required && <em>*</em>}</span>{(() => {
    if (filter.type === 'number') return <InputNumber {...common} value={typeof value === 'number' ? value : undefined} placeholder="请输入" onChange={onChange} />
    if (filter.type === 'date') return <DatePicker {...common} value={value ? dayjs(String(value)) : null} onChange={(date) => onChange(date?.format('YYYY-MM-DD') ?? '')} />
    if (filter.type === 'dateRange') {
      const range = Array.isArray(value) && value.length === 2 ? [dayjs(String(value[0])), dayjs(String(value[1]))] as [dayjs.Dayjs, dayjs.Dayjs] : null
      return <DatePicker.RangePicker separator="-" {...common} value={range} onChange={(dates) => onChange(dates ? [dates[0]?.format('YYYY-MM-DD'), dates[1]?.format('YYYY-MM-DD')] : [])} />
    }
    if (filter.type === 'select' || filter.type === 'multiSelect') return <Select {...common} allowClear mode={filter.type === 'multiSelect' ? 'multiple' : undefined} value={value as string | string[] | undefined} placeholder="请选择" options={filter.options.map((option) => ({ value: option, label: option }))} onChange={onChange} />
    return <Input {...common} allowClear value={String(value ?? '')} placeholder="请输入" onChange={(event) => onChange(event.target.value)} />
  })()}</label>
}


