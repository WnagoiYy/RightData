import { Failure } from '../../components/Feedback'
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Select } from 'antd'
import { formatError } from './core'
import type { ConfigApi, ResourceSource } from './types'

export type SourceField = { name: string; dataType: string; nullable?: boolean }
type Dataset = { id: string; name: string }

// Keep just the connections and the last table list for one editor. Neither
// query results nor schemas belong here. A rejected read is always retryable.
function createCatalog(api: ConfigApi) {
  let controller = new AbortController()
  let datasets: Promise<Dataset[]> | undefined
  let tables: { id: string; request: Promise<string[]> } | undefined
  return {
    clear() {
      controller.abort()
      controller = new AbortController()
      datasets = undefined
      tables = undefined
    },
    datasets() {
      return datasets ??= api.request<{ datasets: Dataset[] }>('/api/v1/datasets', { signal: controller.signal })
        .then(result => result.datasets ?? [])
        .catch(error => { datasets = undefined; throw error })
    },
    tables(id: string) {
      if (tables?.id === id) return tables.request
      const request = api.request<{ tables: string[] }>(`/api/v1/datasets/${encodeURIComponent(id)}/tables`, { signal: controller.signal })
        .then(result => result.tables ?? [])
        .catch(error => { if (tables?.request === request) tables = undefined; throw error })
      tables = { id, request }
      return request
    },
  }
}

const Catalog = createContext<ReturnType<typeof createCatalog> | null>(null)

function useCatalog(api: ConfigApi, shared?: ReturnType<typeof createCatalog> | null) {
  const catalog = useMemo(() => shared ?? createCatalog(api), [shared, api])
  useEffect(() => { if (!shared) return catalog.clear }, [catalog, shared])
  return catalog
}

export function SourceCatalog({ api, children }: { api: ConfigApi; children: ReactNode }) {
  const catalog = useCatalog(api)
  return <Catalog.Provider value={catalog}>{children}</Catalog.Provider>
}

function useSourceOptions<T>(read: (id: string) => Promise<T[]>, id: string, fallback: string) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ id: string; items: T[]; error?: string }>()
  useEffect(() => {
    if (!id) return
    let active = true
    queueMicrotask(async () => {
      if (!active) return
      try {
        const items = await read(id)
        if (active) setResult({ id, items })
      } catch (cause) {
        if (active) setResult({ id, items: [], error: formatError(cause, fallback) })
      }
    })
    return () => { active = false }
  }, [read, id, attempt, fallback])
  const current = result?.id === id ? result : undefined
  const retry = () => { setResult(undefined); setAttempt(value => value + 1) }
  return { items: current?.items ?? [], loading: !!id && !current, error: current?.error, retry }
}

export function SourcePicker({ api, value, onChange, disabled = false, showTable = true }: { api: ConfigApi; value?: ResourceSource; onChange: (value: ResourceSource) => void; disabled?: boolean; showTable?: boolean }) {
  const catalog = useCatalog(api, useContext(Catalog))
  const datasets = useSourceOptions(catalog.datasets, 'datasets', '数据库加载失败')
  const tables = useSourceOptions(catalog.tables, showTable ? value?.datasetId ?? '' : '', '数据表加载失败')
  return <div className="rd-source-picker">
    <label className="rd-config-field"><span>数据库连接</span><Select aria-label="数据库连接" disabled={disabled} showSearch optionFilterProp="label" placeholder="请选择连接" value={value?.datasetId || undefined} loading={datasets.loading} options={datasets.items.map(item => ({ value: item.id, label: item.name }))} onChange={datasetId => onChange({ datasetId, table: '' })} /></label>
    {showTable && <label className="rd-config-field"><span>数据表</span><Select aria-label="数据表" disabled={disabled || !value?.datasetId} loading={tables.loading} showSearch optionFilterProp="label" placeholder="请选择数据表" value={value?.table || undefined} options={tables.items.map(table => ({ value: table, label: table }))} onChange={table => onChange({ datasetId: value!.datasetId, table })} /></label>}
    <Failure error={datasets.error} retry={datasets.retry} />
    <Failure error={tables.error} retry={tables.retry} />
  </div>
}
