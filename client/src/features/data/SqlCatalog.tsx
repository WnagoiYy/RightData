import { App, Button, Empty, Select, Tag } from 'antd'
import { DatabaseOutlined, FieldBinaryOutlined, ReloadOutlined, TableOutlined } from '@ant-design/icons'
import { useEffect, useState } from 'react'
import type { DataApi, DataField, DatasetSummary } from './types'
import { encodePath, errorMessage } from './data-utils'

type Props = {
  api: DataApi
  datasets: DatasetSummary[]
  current: string
  views: string[]
  tables: string[]
  fields: DataField[]
  table: string
  select: (name: string) => void
  refresh: () => void
  insert: (text: string) => void
}

const quote = (name: string) => '"' + name.replace(/"/g, '""') + '"'

export function SqlCatalog(props: Props) {
  const { api, current, datasets, insert } = props
  const { message } = App.useApp()
  const [id, setId] = useState(current)
  const [selected, setSelected] = useState('')
  const [remote, setRemote] = useState<{ views: string[]; tables: string[]; fields: DataField[]; table: string }>()
  const [revision, setRevision] = useState(0)
  const local = current === id
  const dataset = datasets.find(item => item.id === id)
  const prefix = local || !dataset ? '' : quote(dataset.sqlName || dataset.name) + '.'
  useEffect(() => {
    if (local || !id) return
    const request = new AbortController()
    const { signal } = request
    const path = '/api/v1/datasets/' + encodePath(id) + '/tables'
    const load = async () => {
      const list = await api.request<{ views?: string[]; tables?: string[]; selected?: string; fields?: DataField[] }>(path, {
        query: { includeSchema: 'true', preferred: selected }, signal,
      })
      const tables = list.tables ?? []
      const table = list.selected || tables[0] || ''
      const fields = list.fields ?? (table ? (await api.request<{ fields: DataField[] }>(path + '/' + encodePath(table) + '/schema', { signal })).fields : [])
      if (!signal.aborted) setRemote({ tables, table, fields, views: list.views ?? [] })
    }
    void load().catch(error => { if (!signal.aborted) message.error(errorMessage(error)) })
    return () => request.abort()
  }, [api, id, local, message, revision, selected])
  const { tables, fields, table, views } = local ? props : remote ?? { tables: [], fields: [], views: [] as string[], table: '' }
  return <aside className="rd-schema-rail" aria-label="数据对象">
    <div className="rd-rail-heading">
      <Select size="small" style={{ flex: 1, minWidth: 0 }} aria-label="浏览数据库" prefix={<DatabaseOutlined />}
        showSearch optionFilterProp="label" value={id || undefined}
        options={datasets.map(item => ({ value: item.id, label: item.name }))}
        onChange={next => { setRemote(undefined); setId(next); setSelected('') }} />
      <Button type="text" size="small" aria-label="刷新元数据" icon={<ReloadOutlined />} onClick={() => local ? props.refresh() : setRevision(n => n + 1)} />
    </div>
    <div className="rd-table-list">
      {tables.map(name => <button key={name} type="button" className={name === table ? 'active' : ''}
        title={'双击插入 ' + prefix + quote(name)}
        onClick={() => local ? props.select(name) : setSelected(name)} onDoubleClick={() => insert(prefix + quote(name))}>
        <TableOutlined /><span>{name}</span>{views.includes(name) && <Tag>视图</Tag>}
      </button>)}
      {!tables.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据表" />}
    </div>
    <div className="rd-rail-heading rd-fields-heading"><span><FieldBinaryOutlined /> 字段</span><Tag>{fields.length}</Tag></div>
    <div className="rd-field-list">
      {fields.map(field => <button key={field.name} type="button" title={'插入 ' + field.name} onClick={() => insert(quote(field.name))}>
        <FieldBinaryOutlined /><span><b>{field.name}</b><small>{field.dataType}</small></span>
        {field.primaryKey && <Tag color="blue">PK</Tag>}
      </button>)}
    </div>
  </aside>
}
