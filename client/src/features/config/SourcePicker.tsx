import { Failure } from '../../components/Feedback'
import { useEffect, useState } from 'react'
import { Select } from 'antd'
import { formatError } from './core'
import type { ConfigApi, ResourceSource } from './types'

export type SourceField = { name: string; dataType: string; nullable?: boolean }
export function SourcePicker({ api, value, onChange, disabled = false, showTable = true }: { api: ConfigApi; value?: ResourceSource; onChange: (value: ResourceSource) => void; disabled?: boolean; showTable?: boolean }) {
  const [datasets, setDatasets] = useState<{ id: string; name: string }[]>([])
  const [tables, setTables] = useState<string[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    api.request<{ datasets: { id: string; name: string }[] }>('/api/v1/datasets', { signal: controller.signal }).then(result => setDatasets(result.datasets ?? [])).catch(cause => { if (!controller.signal.aborted) setError(formatError(cause, '数据库加载失败')) })
    return () => controller.abort()
  }, [api])
  useEffect(() => {
    setTables([])
    if (!value?.datasetId || !showTable) return
    const controller = new AbortController()
    setLoading(true); setError('')
    api.request<{ tables: string[] }>(`/api/v1/datasets/${encodeURIComponent(value.datasetId)}/tables`, { signal: controller.signal }).then(result => { if (!controller.signal.aborted) setTables(result.tables ?? []) }).catch(cause => { if (!controller.signal.aborted) setError(formatError(cause, '数据表加载失败')) }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [api, value?.datasetId, showTable])
  return <div className="rd-source-picker">
    <label className="rd-config-field"><span>数据库连接</span><Select aria-label="数据库连接" disabled={disabled} showSearch optionFilterProp="label" placeholder="请选择连接" value={value?.datasetId || undefined} options={datasets.map(item => ({ value: item.id, label: item.name }))} onChange={datasetId => onChange({ datasetId, table: '' })} /></label>
    {showTable && <label className="rd-config-field"><span>数据表</span><Select aria-label="数据表" disabled={disabled || !value?.datasetId} loading={loading} showSearch optionFilterProp="label" placeholder="请选择数据表" value={value?.table || undefined} options={tables.map(table => ({ value: table, label: table }))} onChange={table => onChange({ datasetId: value!.datasetId, table })} /></label>}
    <Failure error={error} />
  </div>
}
