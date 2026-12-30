import { App } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'
import { encodePath, errorMessage } from './data-utils'
import type { DataApi, DataField, DatasetSummary } from './types'

type Tables = { views?: string[]; tables: string[] | null; selected?: string; fields?: DataField[] }
type Directory = { datasets: DatasetSummary[] | null; first?: Tables }
type Selection =
  | { kind: 'initial' }
  | { kind: 'tables'; datasetId: string; preferred?: string }
  | { kind: 'schema'; datasetId: string; table: string }

// One request chain owns the current selection. Optional metadata is used
// only for the response that supplied it, never when revisiting a table.
export function useDataCatalog(api: DataApi, enabled: boolean, withFields = true, preferredDataset = '') {
  const { message } = App.useApp()
  const [datasets, setDatasets] = useState<DatasetSummary[]>([])
  const [datasetId, setDataset] = useState('')
  const [views, setViews] = useState<string[]>([])
  const [tables, setTables] = useState<string[]>([])
  const [tableName, setTable] = useState('')
  const [fields, setFields] = useState<DataField[]>([])
  const [metaLoading, setLoading] = useState(false)
  const pending = useRef<AbortController | undefined>(undefined)
  const wantsSchema = useRef(withFields)
  const active = useRef({ datasetId, tableName })
  active.current = { datasetId, tableName }

  const load = useCallback(async (request: Selection) => {
    pending.current?.abort()
    const controller = pending.current = new AbortController()
    const { signal } = controller
    setLoading(true)
    try {
      let id: string
      let listing: Tables | undefined
      if (request.kind === 'initial') {
        const result = await api.request<Directory>('/api/v1/datasets', {
          query: wantsSchema.current ? { includeFirst: 'true' } : undefined, signal,
        })
        if (signal.aborted) return
        setDatasets(result.datasets ?? [])
        id = result.datasets?.some(item => item.id === preferredDataset) ? preferredDataset : result.datasets?.[0]?.id ?? ''
        listing = result.first
      } else id = request.datasetId

      if (id !== active.current.datasetId) {
        setDataset(id)
        setTables([])
        setViews([])
        setTable('')
        setFields([])
      }
      if (!id) return
      const path = `/api/v1/datasets/${encodePath(id)}/tables`
      let table: string
      if (request.kind === 'schema') {
        table = request.table
      } else {
        const preferred = request.kind === 'tables' ? request.preferred : undefined
        listing ??= await api.request<Tables>(path, {
          query: wantsSchema.current ? { includeSchema: 'true', ...(preferred && { preferred }) } : undefined, signal,
        })
        if (signal.aborted) return
        const names = listing.tables ?? []
        setTables(names)
        setViews(listing.views ?? [])
        table = preferred && names.includes(preferred) ? preferred : names[0] ?? ''
      }
      setTable(table)
      if (table !== active.current.tableName) setFields([])
      if (!table || !wantsSchema.current) return
      const schema = listing?.selected === table && listing.fields
        ? listing
        : await api.request<{ fields: DataField[] }>(`${path}/${encodePath(table)}/schema`, { signal })
      if (!signal.aborted && wantsSchema.current) setFields(schema.fields ?? [])
    } catch (error) {
      if (!signal.aborted) message.error(errorMessage(error))
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [api, message, preferredDataset])

  useEffect(() => {
    if (!enabled) return
    let mounted = true
    queueMicrotask(() => { if (mounted) void load({ kind: 'initial' }) })
    return () => { mounted = false; pending.current?.abort() }
  }, [enabled, load])

  useEffect(() => {
    if (wantsSchema.current === withFields) return
    wantsSchema.current = withFields
    if (!withFields) setFields([])
    else if (enabled && datasetId && tableName) void load({ kind: 'schema', datasetId, table: tableName })
  }, [enabled, withFields, datasetId, tableName, load])

  return {
    datasets, datasetId, tables, views, tableName, fields, metaLoading,
    setDatasetId: (id: string) => { if (id !== datasetId) void load({ kind: 'tables', datasetId: id }) },
    setTableName: (table: string) => { if (table !== tableName) void load({ kind: 'schema', datasetId, table }) },
    refreshTables: (preferred = tableName) => {
      if (datasetId && datasetId === active.current.datasetId) return load({ kind: 'tables', datasetId, preferred })
    },
    refreshSchema: () => {
      if (tableName && datasetId === active.current.datasetId && tableName === active.current.tableName) {
        return load({ kind: 'schema', datasetId, table: tableName })
      }
    },
  }
}
