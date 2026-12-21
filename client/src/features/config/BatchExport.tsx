import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Checkbox, Empty, InputNumber, Modal, Space, Spin } from 'antd'
import { api, errorMessage } from '../../lib/api'
import { resourceLabel, type DynamicMenu } from '../../lib/navigation'
import { resourceExecutePath, resourcePath } from './core'
import { reportFieldFilters, ReportSearchControl, searchSizeClasses } from './SourceReportRenderer'
import { resourceParameterFields, parameterDefaults, type Execute } from './resource-ui'
import type { ReportBody, ReportField, SharedConfig, ResourceParameter } from './types'
import { exportBatch } from './batch-export'
import './config.css'

type Choice = { checked: boolean; values: Record<string, unknown>; schema: string }
type Preferences = { rows: Record<string, Choice>; maxRows: number }
type Row = { id: string; name: string; version: number; fields: ReportField[]; parameters?: ResourceParameter[]; schema: string; disabled?: string }
type Props = { menus: DynamicMenu[]; scope: string; open: boolean; onClose: () => void; onBusy: (busy: boolean) => void }

function restore(key: string): Preferences {
  try {
    const data = JSON.parse(localStorage.getItem(key) || 'null')
    if (data?.rows && typeof data.rows === 'object' && Number.isInteger(data.maxRows)) return data
  } catch { /* Storage may be unavailable. */ }
  return { rows: {}, maxRows: 100000 }
}

function choiceFor(row: Row, saved?: Choice): Choice {
  return saved?.schema === row.schema && saved.values ? saved : { checked: false, values: row.parameters ? parameterDefaults(row.parameters) : {}, schema: row.schema }
}

const FilterRow = memo(function FilterRow({ row, saved, change }: {
  row: Row; saved?: Choice; change: (id: string, choice: Choice) => void
}) {
  const choice = choiceFor(row, saved)
  const execute = useCallback<Execute>((_, params, options) => {
    const { signal, ...rest } = options ?? {}
    return api.request(resourceExecutePath(row.id), { method: 'POST', body: { params, ...rest }, signal })
  }, [row.id])
  const params = row.parameters && resourceParameterFields(row.parameters, choice.values, values => change(row.id, { ...choice, values }))
  return <tr>
    <td><Checkbox aria-label={row.name} disabled={!!row.disabled} checked={!row.disabled && choice.checked}
      onChange={e => change(row.id, { ...choice, checked: e.target.checked })} /></td>
    <td title={row.name}>{row.name}</td>
    <td><div className="batch-filters">
      {row.disabled || (params?.length ? params.map(f => <label className={'rd-config-param ' + (f.sizeClass || '')} key={f.key}><span>{f.label}</span>{f.control}</label>) : row.fields.length ? row.fields.map(field =>
        <label className={'rd-config-param ' + (searchSizeClasses[field.searchType] || '')} key={field.fieldName}>
          <span>{field.labelName || field.fieldName}</span>
          <ReportSearchControl field={field} execute={execute} value={choice.values[field.fieldName]}
            onChange={value => change(row.id, { ...choice, values: { ...choice.values, [field.fieldName]: value } })} />
        </label>) : '—')}
    </div></td>
  </tr>
})

export default function BatchExport({ menus, scope, open, onClose, onBusy }: Props) {
  const { notification, message } = App.useApp()
  const storageKey = 'rightdata:batch-export:v1:' + scope
  const [prefs, setPrefs] = useState(() => restore(storageKey))
  const [maxRows, setMaxRows] = useState<number | null>(prefs.maxRows)
  const [rows, setRows] = useState<Row[]>()
  const [retry, setRetry] = useState(0)
  const run = useRef<AbortController | undefined>(undefined)
  const mounted = useRef(true)
  const key = 'batch-export-' + scope
  const reports = useMemo(() => {
    const unique = new Map<string, DynamicMenu>()
    for (const m of menus) {
      if (m.resourceKind === 'report' && m.resourceId && !m.hidden && !unique.has(m.resourceId)) unique.set(m.resourceId, m)
    }
    return Array.from(unique)
  }, [menus])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (run.current) { run.current.abort(); notification.destroy(key) }
    }
  }, [notification, key])
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const { signal } = controller
    setRows(undefined)
    const result: Row[] = []
    let next = 0
    async function load() {
      while (!signal.aborted && next < reports.length) {
        const index = next++
        const [id, menu] = reports[index]
        const name = resourceLabel(menu)
        try {
          const report = await api.request<SharedConfig<ReportBody>>(resourcePath(id), { signal })
          const body = report.body
          const fields = body.canSearch === false ? [] : (body.fields || []).filter(f => f.searchType && f.searchType !== '无')
          const parameters = body.source ? undefined : body.parameters || []
          const schema = JSON.stringify(parameters ? ['params', ...parameters.map(p => [p.key, p.type])] : fields.map(f => [f.fieldName, f.searchType, f.dataType]))
          const disabled = body.canDownload === false || (body.source && !body.canDownload) ? '未开放下载'
            : !body.source && !(body.primaryDefinitionId || body.definitionIds?.length) ? '未配置数据源' : undefined
          result[index] = { id, name, fields, parameters, schema, version: report.version, disabled }
        } catch {
          result[index] = { id, name, fields: [], schema: '', version: 0, disabled: '加载失败' }
        }
      }
    }
    void Promise.all(Array.from({length: Math.min(4, reports.length)}, load)).then(() => {
      if (!signal.aborted) setRows(result)
    })
    return () => controller.abort()
  }, [open, reports, retry])
  const change = useCallback((id: string, choice: Choice) => {
    setPrefs(old => ({ ...old, rows: { ...old.rows, [id]: choice } }))
  }, [])
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(prefs)) }
    catch { void message.warning({key:'batch-preferences',content:'无法在本机保存批量导出设置'}) }
  }, [storageKey, prefs, message])
  const selected = (rows || []).filter(row => !row.disabled && choiceFor(row, prefs.rows[row.id]).checked)
  const valid = maxRows !== null && Number.isInteger(maxRows) && maxRows >= 1 && maxRows <= 1048575
  const submit = async () => {
    if (run.current || !selected.length || !valid) return
    const controller = new AbortController()
    run.current = controller
    onBusy(true)
    onClose()
    const progress = (description: string, cancelable: boolean) => notification.open({
      key, title: '正在批量导出', description, duration: 0,
      actions: cancelable && <Button size="small" onClick={() => controller.abort()}>取消导出</Button>,
    })
    try {
      const items = selected.map(row => ({ id: row.id, name: row.name, version: row.version,
        parameters: row.parameters ? prefs.rows[row.id].values : undefined,
        filters: reportFieldFilters(row.fields, prefs.rows[row.id].values) }))
      const outcome = await exportBatch(items, maxRows, controller.signal, progress,
        () => { if (mounted.current) notification.warning({title:'部分导出结果记录失败'}) })
      if (!mounted.current) return
      if (outcome === 'canceled') notification.info({key, title:'已取消导出', duration: 4})
      else notification.success({key, title:`已保存 Excel，共 ${items.length} 张工作表`, duration: 5})
    } catch (error) {
      if (mounted.current) notification.error({key, title:'批量导出失败', description:errorMessage(error), duration: 6})
    } finally {
      run.current = undefined
      if (mounted.current) onBusy(false)
    }
  }
  return <Modal centered title="批量导出" width={1160} open={open} onCancel={onClose} className="batch-export"
    footer={<div className="batch-footer">
      <Space><label htmlFor="batch-limit">每张报表最大导出行数</label>
        <InputNumber id="batch-limit" min={1} max={1048575} precision={0} value={maxRows} status={valid ? undefined : 'error'}
          onChange={value => { setMaxRows(value); if (value) setPrefs(old => ({...old, maxRows:value})) }} />
      </Space>
      <Space>
        {rows?.some(row => !row.version) && <Button onClick={() => setRetry(n => n + 1)}>重新加载</Button>}
        <Button onClick={onClose}>取消</Button>
        <Button type="primary" disabled={!selected.length || !valid} onClick={submit}>确认导出</Button>
      </Space>
    </div>}>
    {!rows ? <div className="page-loading"><Spin /></div> : !rows.length ? <Empty description="暂无可见报表" /> :
      <div className="batch-scroll"><table aria-label="批量导出报表">
        <thead><tr><th>选择</th><th>报表名称</th><th>筛选条件</th></tr></thead>
        <tbody>{rows.map(row => <FilterRow row={row} key={row.id} saved={prefs.rows[row.id]} change={change} />)}</tbody>
      </table></div>}
  </Modal>
}
