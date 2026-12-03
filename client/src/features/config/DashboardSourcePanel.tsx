import { Failure } from '../../components/Feedback'
import { useEffect, useRef, useState } from 'react'
import { Modal } from 'antd'
import type { ConfigApi, ReportField, ResourceSource } from './types'
import type { DashboardWidget } from './dashboard-types'
import { resetDashboardAnalysisFields } from './dashboard-utils'
import { SourcePicker, type SourceField } from './SourcePicker'
import { formatError } from './core'

export function DashboardSourcePanel({ api, widget, onChange }: { api: ConfigApi; widget: DashboardWidget; onChange: (patch: Partial<DashboardWidget>) => void }) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const sequence = useRef(0)
  useEffect(() => { sequence.current++; setLoading(false); setError(''); return () => { sequence.current++ } }, [widget.id])
  const change = (source: ResourceSource) => {
    const load = async () => {
      const current = ++sequence.current
      setLoading(true); setError('')
      try {
        const columns = source.table ? (await api.request<{ fields: SourceField[] }>(`/api/v1/datasets/${encodeURIComponent(source.datasetId)}/tables/${encodeURIComponent(source.table)}/schema`)).fields : []
        const fields: ReportField[] = columns.map(column => ({ fieldName: column.name, labelName: column.name, dataType: column.dataType, isShow: true, width: 140, align: 'left', showType: '文本', searchType: '无', searchFunc: '精确', editType: '文本', canAdd: false, canEdit: false }))
        if (sequence.current === current) onChange({ source: { ...source, connectionId: source.datasetId, database: '', schema: 'main', fields }, definitionId: undefined, reportId: '', dimension: '', measure: '', aggregation: 'count', columnFormats: {}, columnWidths: {}, filterQuery: { logic: 'and', rules: [] }, analysis: ['bar', 'line', 'progress'].includes(widget.type) ? resetDashboardAnalysisFields(widget.analysis) : undefined })
      } catch (cause) { if (sequence.current === current) setError(formatError(cause, '读取字段失败')) }
      finally { if (sequence.current === current) setLoading(false) }
    }
    if (widget.source?.fields.length) Modal.confirm({ title: '切换组件来源？', content: '字段映射和筛选条件将重置。', okText: '切换', cancelText: '取消', onOk: load })
    else void load()
  }
  return <section className="dashboard-config-section"><header><strong>数据源</strong></header><SourcePicker api={api} disabled={loading} value={widget.source} onChange={change} /><Failure error={error} /></section>
}

