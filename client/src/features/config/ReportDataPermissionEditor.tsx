import { useEffect, useState } from 'react'
import { Button, Empty, Radio, Select, Space, Switch, Tooltip } from 'antd'
import { DeleteOutlined, InfoCircleOutlined, PlusOutlined } from '@ant-design/icons'
import { profileGroups } from '../admin/user-profile'
import type { ConfigApi, ReportBody } from './types'

const userFields = [{ value: 'username', label: '账号' }, ...profileGroups.flatMap(group => group.fields.map(({ key, label }) => ({ value: key, label })))]
type Policy = NonNullable<ReportBody['dataPermission']>
type Props = { api: ConfigApi; value: ReportBody; onChange: (next: ReportBody) => void }

function ExemptionValues({ api, field, index, values, onChange }: {
  api: ConfigApi; field: string; index: number; values: string[]; onChange: (values: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!open) return
    let current = true
    setLoading(true)
    setFailed(false)
    api.request<{ values: string[] }>('/api/v1/report-profile-options', { query: { field } })
      .then(result => { if (current) setOptions(result.values) })
      .catch(() => { if (current) setFailed(true) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [api, field, open])
  return <Select mode="tags" aria-label={`免过滤固定值 ${index + 1}`} placeholder="选择或输入，回车添加"
    value={values} loading={loading} onOpenChange={setOpen} options={options.map(value => ({ value, label: value }))}
    notFoundContent={loading ? '加载中…' : failed ? '加载失败，可手动输入' : '暂无可选值，可手动输入'}
    onChange={(next: string[]) => onChange([...new Set(next.map(v => v.trim()).filter(Boolean))])} />
}

export function ReportDataPermissionEditor({ api, value, onChange }: Props) {
  const fields = value.fields ?? []
  const policy: Policy = value.dataPermission ?? { enabled: false, logic: 'and', rules: [] }
  const { rules = [], exemptions = [] } = policy
  const update = (patch: Partial<Policy>) => onChange({ ...value, dataPermission: { ...policy, ...patch } })
  const nextRule = () => ({ field: '', userField: 'company' })
  if (!value.source?.table || !fields.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请在基础信息中选择数据表" />
  return <div className="rd-data-permission">
    <Space><strong>启用数据权限</strong><Switch aria-label="启用数据权限" checked={policy.enabled} onChange={enabled => update({ enabled, rules: enabled && !rules.length ? [nextRule()] : rules })} /></Space>
    {policy.enabled && <>
      <section>
        <Space wrap>
          <strong>字段关联</strong>
          <Tooltip title="新增时自动写入当前用户的关联值，编辑时不可修改。"><InfoCircleOutlined tabIndex={0} aria-label="关联字段写入规则" /></Tooltip>
          <Radio.Group aria-label="匹配方式" value={policy.logic ?? 'and'} onChange={e => update({ logic: e.target.value })} options={[{ label: '全部满足', value: 'and' }, { label: '任一满足', value: 'or' }]} />
          <Button size="small" icon={<PlusOutlined />} disabled={rules.length >= Math.min(16, fields.length)} onClick={() => update({ rules: [...rules, nextRule()] })}>添加规则</Button>
        </Space>
        {rules.map((rule, i) => {
          const patch = (change: Partial<typeof rule>) => update({ rules: rules.map((r, j) => j === i ? { ...r, ...change } : r) })
          return <div className="rd-binding-row" key={i}>
            <Select aria-label={`报表字段 ${i+1}`} showSearch optionFilterProp="label" value={rule.field || undefined} placeholder="报表字段" options={fields.map(f => ({ value: f.fieldName, label: f.labelName && f.labelName !== f.fieldName ? `${f.labelName}（${f.fieldName}）` : f.fieldName, disabled: rules.some((r,j) => j !== i && r.field === f.fieldName) }))} onChange={field => patch({ field })} />
            <span>等于</span>
            <Select aria-label={`用户字段 ${i+1}`} value={rule.userField} options={userFields} onChange={userField => patch({ userField })} />
            <Button type="text" danger disabled={rules.length === 1} aria-label={`删除规则 ${i+1}`} icon={<DeleteOutlined />} onClick={() => update({ rules: rules.filter((_, j) => i !== j) })} />
          </div>
        })}
      </section>
      <section>
        <Space wrap><strong>免过滤</strong><Tooltip title="用户资料命中任一固定值即可查看全部符合固定过滤的数据，新增仍按本人资料写入。"><InfoCircleOutlined tabIndex={0} aria-label="免过滤范围" /></Tooltip>
          <Button size="small" icon={<PlusOutlined />} onClick={() => update({ exemptions: [...exemptions, { userField: 'company', values: [] }] })}>添加免过滤条件</Button>
        </Space>
        {exemptions.map((item, i) => {
          const patch = (change: Partial<typeof item>) => update({ exemptions: exemptions.map((e, j) => j === i ? { ...e, ...change } : e) })
          return <div className="rd-binding-row" key={i}>
            <Select aria-label={`免过滤用户字段 ${i+1}`} value={item.userField} options={userFields} onChange={userField => patch({ userField, values: [] })} />
            <span>属于</span>
            <ExemptionValues key={item.userField} api={api} field={item.userField} index={i} values={item.values} onChange={values => patch({ values })} />
            <Button type="text" danger aria-label={`删除免过滤条件 ${i+1}`} icon={<DeleteOutlined />} onClick={() => update({ exemptions: exemptions.filter((_, j) => i !== j) })} />
          </div>
        })}
      </section>
    </>}
  </div>
}
