import { useEffect, useState } from 'react'
import { App, Button, Input, Select, Space } from 'antd'
import { errorMessage } from '../../lib/api'
import { usePageVisible } from '../../lib/page-visibility'
import { WorkspaceTable } from '../../components/WorkspaceTable'
import './config.css'
import type { ConfigApi, ResourceKind } from './types'

type Series = { prefix: string; name: string; kind: ResourceKind; assigned: number; next: string }
type SeriesResponse = { items: Series[] }
const types = { report: '报表', dashboard: '看板', h5: '通报', screen: '大屏' }

function useSeries(api: ConfigApi, path: string, active = true) {
  const { message } = App.useApp()
  const [items, setItems] = useState<Series[]>([])
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!active) return
    const request = new AbortController()
    setLoading(true)
    api.request<SeriesResponse>(path, { signal: request.signal })
      .then(result => { if (!request.signal.aborted) setItems(result.items) })
      .catch(error => { if (!request.signal.aborted) message.error(errorMessage(error)) })
      .finally(() => { if (!request.signal.aborted) setLoading(false) })
    return () => request.abort()
  }, [api, path, revision, message, active])
  return { items, loading, refresh: () => setRevision(n => n + 1) }
}

export function ReportSeriesSelect({ api, value, onChange }: {
  api: ConfigApi; value?: string; onChange: (prefix: string) => void
}) {
  const { items, loading } = useSeries(api, '/api/v1/report-series', usePageVisible())
  const selected = items.find(item => item.prefix === value)
  return <Space size={8}>
    <span><span aria-hidden="true" style={{ color: 'var(--ant-color-error, #ff4d4f)' }}>* </span>编号系列</span>
    <Select aria-label="编号系列" aria-required="true" placeholder="请选择编号系列" style={{ width: 156 }} loading={loading} value={value}
      options={items.map(item => ({ value: item.prefix, label: item.prefix + ' · ' + item.name }))}
      onChange={onChange} />
    {selected && <span className="muted">预计 {selected.next}</span>}
  </Space>
}

export function ResourceSeries({ api, active }: { api: ConfigApi; active: boolean }) {
  const { message } = App.useApp()
  const { items, loading, refresh } = useSeries(api, '/api/v1/resource-series', active)
  const [edit, setEdit] = useState<Series>()
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const save = async () => {
    if (!edit || saving || !name.trim()) return
    setSaving(true)
    try {
      await api.request('/api/v1/resource-series', { method: 'POST', body: {
        prefix: edit.prefix, name: name.trim(), originalName: edit.name,
      } })
      setEdit(undefined)
      refresh()
      message.success('分类名称已保存')
    } catch (error) {
      message.error(errorMessage(error))
      setEdit(undefined)
      refresh()
    } finally { setSaving(false) }
  }
  return <section className="rd-config-workspace">
    <div className="rd-config-table">
      <WorkspaceTable<Series> size="small" rowKey="prefix" dataSource={items} loading={loading} pagination={false}
        scroll={{ x: 690 }} columns={[
          { title: '字母', dataIndex: 'prefix', width: 90, align: 'center' },
          { title: '分类名称', ellipsis: true, render: (_, item) => edit?.prefix === item.prefix
            ? <Input autoFocus aria-label="分类名称" size="small" maxLength={40} style={{ maxWidth: 300 }} value={name}
                disabled={saving} onChange={e => setName(e.target.value)} onPressEnter={save} onKeyDown={e => {
                  if (e.key === 'Escape') setEdit(undefined)
                }} />
            : item.name || <span className="muted">—</span> },
          { title: '适用类型', width: 110, align: 'center', render: (_, item) => types[item.kind] },
          { title: '已分配', dataIndex: 'assigned', width: 100, align: 'center' },
          { title: '下一个编号', width: 120, align: 'center', render: (_, item) => item.name ? item.next : '—' },
          { title: '操作', width: 138, fixed: 'right', align: 'center', render: (_, item) =>
            item.kind !== 'report' || item.prefix === 'R' ? <span className="muted">固定</span> :
            edit?.prefix === item.prefix ? <Space size={0}>
              <Button type="link" size="small" loading={saving} disabled={!name.trim()} onClick={save}>保存</Button>
              <Button type="link" size="small" disabled={saving} onClick={() => setEdit(undefined)}>取消</Button>
            </Space> : <Button type="link" size="small" disabled={!!edit} onClick={() => {
              setEdit(item)
              setName(item.name)
            }}>编辑</Button> },
        ]} />
    </div>
  </section>
}
