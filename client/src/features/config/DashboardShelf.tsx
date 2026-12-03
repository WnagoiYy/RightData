import { useState } from 'react'
import { Button, Input, InputNumber, Popover, Select, Space } from 'antd'
import { ArrowLeftOutlined, ArrowRightOutlined, CloseOutlined, DownOutlined, HolderOutlined } from '@ant-design/icons'
import type { DashboardShelfField, DashboardWidget } from './dashboard-types'
import type { ReportField } from './types'
import { assignDashboardField, dashboardShelves, isNumericDashboardField, metricNames, moveDashboardField, removeDashboardField, updateDashboardField, type DashboardShelf as ShelfName } from './dashboard-shelves'

export const dashboardFieldMime = 'application/x-rightdata-field'
export type DashboardFieldDrag = { field?: string | null; id?: string }
export function writeDashboardFieldDrag(event: React.DragEvent, value: DashboardFieldDrag) {
  event.dataTransfer.setData(dashboardFieldMime, JSON.stringify(value))
  event.dataTransfer.effectAllowed = value.id ? 'move' : 'copy'
}

type Props = { widget: DashboardWidget; shelf: ShelfName; onChange: (patch: Partial<DashboardWidget>) => void }
export function DashboardShelf({ widget, shelf, onChange }: Props) {
  const [insertion, setInsertion] = useState<number>()
  const fields = widget.source?.fields ?? []
  const a = widget.analysis!
  const shelves = dashboardShelves(widget)
  const items = shelf === 'color' ? [] : shelves[shelf]
  const title = shelf === 'columns' ? '列' : shelf === 'rows' ? '行' : '颜色'
  const label = (field: string) => fields.find(item => item.fieldName === field)?.labelName || field || '记录数'
  const add = (field: ReportField | null, index?: number) => onChange(assignDashboardField(widget, field, shelf, undefined, index))
  const position = (event: React.DragEvent<HTMLDivElement>) => {
    const pills = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-shelf-field]')]
    const before = pills.findIndex(element => {
      const box = element.getBoundingClientRect()
      return event.clientY < box.top || event.clientY <= box.bottom && event.clientX < box.left + box.width / 2
    })
    return before < 0 ? items.length : before
  }
  const drop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    const index = insertion ?? position(event)
    setInsertion(undefined)
    try {
      const data = JSON.parse(event.dataTransfer.getData(dashboardFieldMime)) as DashboardFieldDrag
      if (data.id && shelf !== 'color') { onChange(moveDashboardField(widget, data.id, shelf, index)); return }
      const name = data.id ? [...shelves.columns, ...shelves.rows].find(item => item.id === data.id)?.field : data.field
      const field = fields.find(item => item.fieldName === name)
      if (field || name === null && shelf !== 'color') add(field ?? null, index)
    } catch { /* External drags do not create fields. */ }
  }
  const updateItem = (id: string, patch: Partial<DashboardShelfField>) => onChange(updateDashboardField(widget, id, patch))
  const itemOptions = (item: DashboardShelfField, index: number) => {
    const numeric = fields.some(field => field.fieldName === item.field && isNumericDashboardField(field))
    const grainValue = item.transform === 'date' ? `date:${item.grain}` : item.transform
    return <div className="worksheet-pill-options">
      {item.field && <label>用作<Select aria-label="字段用途" value={item.role} options={[{ value: 'dimension', label: '维度' }, { value: 'metric', label: '指标' }]} onChange={role => updateItem(item.id, { role, transform: 'value', aggregation: numeric ? 'sum' : 'count' })} /></label>}
      {item.role === 'metric' ? <>
        <label>汇总方式<Select aria-label="指标聚合" value={item.aggregation} options={Object.entries(metricNames).map(([value, label]) => ({ value, label, disabled: value !== 'count' && !numeric }))} onChange={aggregation => updateItem(item.id, { aggregation })} /></label>
        <label>显示名称<Input aria-label="指标名称" value={item.label} maxLength={80} onChange={event => updateItem(item.id, { label: event.target.value })} /></label>
      </> : <label>字段处理<Select aria-label="日期粒度" value={grainValue} options={[
        { value: 'value', label: '原始值' }, { value: 'date:day', label: '连续日期 · 日' }, { value: 'date:week', label: '连续日期 · 周' }, { value: 'date:month', label: '连续日期 · 月' }, { value: 'date:year', label: '连续日期 · 年' }, { value: 'dayOfMonth', label: '日期部分 · 日（1–31）' }, { value: 'monthOfYear', label: '日期部分 · 月（1–12）' },
      ]} onChange={value => updateItem(item.id, value.startsWith('date:') ? { transform: 'date', grain: value.split(':')[1] as DashboardShelfField['grain'] } : { transform: value as DashboardShelfField['transform'], grain: value === 'monthOfYear' ? 'month' : 'day' })} /></label>}
      <Space.Compact block>
        <Button aria-label="字段前移" icon={<ArrowLeftOutlined />} disabled={index === 0} onClick={() => shelf !== 'color' && onChange(moveDashboardField(widget, item.id, shelf, index - 1))}>前移</Button>
        <Button aria-label="字段后移" icon={<ArrowRightOutlined />} disabled={index === items.length - 1} onClick={() => shelf !== 'color' && onChange(moveDashboardField(widget, item.id, shelf, index + 2))}>后移</Button>
        <Button onClick={() => { const target = shelf === 'columns' ? 'rows' : 'columns'; onChange(moveDashboardField(widget, item.id, target, shelves[target].length)) }}>移到{ shelf === 'columns' ? '行' : '列' }</Button>
      </Space.Compact>
    </div>
  }
  const color = a.encoding.series
  const updateColor = (patch: Partial<typeof color>) => onChange({ analysis: { ...a, encoding: { ...a.encoding, series: { ...color, ...patch } }, sort: { ...a.sort, series: 0 }, reference: { ...a.reference, series: 0 }, ...(patch.transform && patch.transform !== 'value' ? { time: { ...a.time, field: color.field } } : {}) } })
  const colorOptions = <div className="worksheet-pill-options">
    <label>分组方式<Select aria-label="颜色分组方式" value={color.transform} options={[{ value: 'value', label: '原始值' }, { value: 'month', label: '日期 · 年月' }, { value: 'year', label: '日期 · 年份' }]} onChange={transform => updateColor({ transform, values: [] })} /></label>
    <label>系列上限<InputNumber aria-label="颜色系列上限" min={1} max={24} value={color.limit} onChange={limit => updateColor({ limit: limit ?? 8 })} /></label>
    <label>指定系列值<Select aria-label="指定颜色系列" mode="tags" maxCount={24} value={color.values} onChange={values => updateColor({ values })} /></label>
  </div>
  const grainLabels = { day: '日', week: '周', month: '月', year: '年' }
  return <div className={`worksheet-shelf ${insertion !== undefined ? 'is-over' : ''}`} data-shelf={shelf}
    onDragOver={event => { if (event.dataTransfer.types.includes(dashboardFieldMime)) { event.preventDefault(); setInsertion(position(event)) } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setInsertion(undefined) }} onDrop={drop}>
    <span className="worksheet-shelf-label">{title}</span>
    <div className="worksheet-shelf-items">
      {items.map((item, index) => {
        const name = item.role === 'metric' ? `${metricNames[item.aggregation]}(${label(item.field)})` : `${label(item.field)}${item.transform === 'date' ? ` · ${grainLabels[item.grain]}` : item.transform === 'dayOfMonth' ? ' · 日' : item.transform === 'monthOfYear' ? ' · 月' : ''}`
        return <div key={item.id} data-shelf-field={item.id} className={`worksheet-pill ${item.role === 'metric' ? 'is-measure' : 'is-dimension'} ${insertion === index ? 'insert-before' : ''}`} draggable onDragStart={event => writeDashboardFieldDrag(event, { id: item.id })} onDragEnd={() => setInsertion(undefined)}>
          <Popover trigger="click" placement="bottomLeft" content={itemOptions(item, index)}>
            <button type="button" aria-label={`${title}字段设置 ${name}`} onKeyDown={event => {
              if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') && shelf !== 'color') { event.preventDefault(); onChange(moveDashboardField(widget, item.id, shelf, event.key === 'ArrowLeft' ? index - 1 : index + 2)) }
            }}><HolderOutlined className="worksheet-drag-handle" />{name}<DownOutlined /></button>
          </Popover>
          <Button type="text" size="small" aria-label={`移除${title}字段 ${name}`} icon={<CloseOutlined />} onClick={() => onChange(removeDashboardField(widget, item.id))} />
        </div>
      })}
      {insertion === items.length && insertion > 0 && <span className="worksheet-insert-marker" />}
      {shelf === 'color' && color.field && <div className="worksheet-pill is-dimension"><Popover trigger="click" placement="bottomLeft" content={colorOptions}><button type="button" aria-label="颜色设置">{label(color.field)}{color.transform === 'month' ? ' · 年月' : color.transform === 'year' ? ' · 年份' : ''}<DownOutlined /></button></Popover><Button type="text" size="small" aria-label="移除颜色字段" icon={<CloseOutlined />} onClick={() => onChange(assignDashboardField(widget, null, 'color'))} /></div>}
      <Select aria-label={`添加${title}字段`} className="worksheet-shelf-select" showSearch optionFilterProp="label" value={null} placeholder={shelf === 'color' && color.field ? '替换字段' : '+ 添加字段'} variant="borderless" options={[...fields.map(field => ({ value: field.fieldName, label: label(field.fieldName) })), ...(shelf !== 'color' ? [{ value: '\u0000count', label: '记录数' }] : [])]} onChange={name => add(name === '\u0000count' ? null : fields.find(field => field.fieldName === name)!)} />
    </div>
  </div>
}
