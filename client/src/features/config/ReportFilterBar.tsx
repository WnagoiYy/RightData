import { DownOutlined, UpOutlined } from '@ant-design/icons'
import { Button, Popover } from 'antd'
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'

type ReportFilter = {
  key: string
  label: ReactNode
  sizeClass?: string
  control: ReactNode
}

function filterClass(field: ReportFilter) {
  return ['rd-config-param', field.sizeClass].filter(Boolean).join(' ')
}

export function ReportFilterBar({ fields, actions }: { fields: ReportFilter[]; actions: ReactNode }) {
  const bar = useRef<HTMLDivElement>(null)
  const buttons = useRef<HTMLDivElement>(null)
  const measure = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const [visibleCount, setVisibleCount] = useState(0)
  const [open, setOpen] = useState(false)

  useLayoutEffect(() => {
    const row = bar.current
    const actionGroup = buttons.current
    const sizingRow = measure.current
    if (!row || !actionGroup || !sizingRow) return
    const fitFields = () => {
      const style = getComputedStyle(row)
      const gap = parseFloat(style.columnGap)
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
      const available = row.clientWidth - padding - actionGroup.getBoundingClientRect().width - gap
      const moreWidth = parseFloat(style.getPropertyValue('--rd-report-more-width'))
      const maxWidth = available - moreWidth - gap
      const fieldBounds = sizingRow.getBoundingClientRect()
      if (fieldBounds.width <= available) {
        setVisibleCount(sizingRow.children.length)
        setOpen(false)
        return
      }
      const firstOverflow = Array.from(sizingRow.children).findIndex(field =>
        field.getBoundingClientRect().right - fieldBounds.left > maxWidth)
      setVisibleCount(firstOverflow)
    }

    fitFields()
    const observer = new ResizeObserver(fitFields)
    observer.observe(row)
    observer.observe(actionGroup)
    observer.observe(sizingRow)
    for (const field of sizingRow.children) observer.observe(field)
    return () => observer.disconnect()
  }, [fields.length])

  const renderField = (field: ReportFilter) => <label className={filterClass(field)} key={field.key}>
    <span>{field.label}</span>{field.control}
  </label>
  const overflow = fields.slice(visibleCount)
  const closeOnEscape = (event: KeyboardEvent) => {
    if (!open || event.key !== 'Escape' || event.defaultPrevented) return
    event.stopPropagation()
    setOpen(false)
    trigger.current?.focus()
  }

  return <div className="rd-config-querybar rd-report-querybar" ref={bar}>
    {/* Measure each label and its configured control width without mounting another input. */}
    <div className="rd-report-filter-measure" aria-hidden="true">
      <div className="rd-report-filter-inline" ref={measure}>
        {fields.map(field => <div className={filterClass(field)} key={field.key}><span>{field.label}</span></div>)}
      </div>
    </div>
    <div className="rd-report-filter-inline">
      {fields.slice(0, visibleCount).map(renderField)}
    </div>
    {overflow.length > 0 && <Popover
      trigger="click"
      placement="bottom"
      arrow={false}
      destroyOnHidden
      open={open}
      afterOpenChange={visible => { if (visible) panel.current?.focus() }}
      onOpenChange={setOpen}
      content={<div ref={panel} id={panelId} role="group" aria-label="更多筛选条件" tabIndex={-1} className="rd-report-filter-panel" onKeyDown={closeOnEscape}>
        {overflow.map(renderField)}
      </div>}
    >
      <Button ref={trigger} className="rd-report-filter-more" title="更多筛选条件" aria-label="更多筛选条件"
        aria-expanded={open} aria-controls={open ? panelId : undefined} icon={open ? <UpOutlined /> : <DownOutlined />} onKeyDown={closeOnEscape} />
    </Popover>}
    <div className="rd-report-filter-actions" ref={buttons} onClickCapture={() => setOpen(false)}>{actions}</div>
  </div>
}
