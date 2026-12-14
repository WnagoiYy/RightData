import { useMemo, useState } from 'react';
import { Button, Modal } from 'antd';
import { CodeOutlined, FullscreenOutlined, TableOutlined } from '@ant-design/icons';
import type { TestStep } from '../../lib/collector';

const labels = { running:'运行中', succeeded:'成功', skipped:'已跳过', waiting:'条件未满足', failed:'失败' };

function readSample(sample?: string) {
  if (!sample) return;
  let data: { rows?: Record<string, unknown>[]; columns?: string[]; truncated?: boolean } | null;
  try { data = JSON.parse(sample); }
  catch { return; }
  const rows = data?.rows;
  if (!Array.isArray(rows) || !rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) return;
  const headers = Array.isArray(data?.columns) ? data.columns.filter(name => typeof name === 'string') : [];
  const columns = [...new Set([...headers, ...rows.flatMap(row => Object.keys(row))])];
  if (!columns.length) return;
  return { rows, columns, truncated: data?.truncated === true };
}

function SampleTable({ rows, columns }: NonNullable<ReturnType<typeof readSample>>) {
  return <table aria-label="节点输出样本">
    <thead><tr>{columns.map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
    <tbody>{!rows.length && <tr><td colSpan={columns.length}>无数据</td></tr>}{rows.map((row, i) => <tr key={i}>{columns.map(name => {
      const cell = Object.prototype.hasOwnProperty.call(row, name) ? row[name] : undefined;
      return <td key={name} className={cell == null ? 'is-null' : typeof cell === 'number' ? 'is-number' : ''}>
        {cell === undefined ? '—' : cell === null ? 'NULL' : cell === '' ? '""' : typeof cell === 'object' ? JSON.stringify(cell) : String(cell)}
      </td>;
    })}</tr>)}</tbody>
  </table>;
}

export default function WorkflowStepOutput({ step, date, label }: { step: TestStep; date: string; label: string }) {
  const [open, setOpen] = useState(false);
  const detail = step.detail;
  const sample = detail?.sample;
  const table = useMemo(() => readSample(sample), [sample]);
  const [raw, setRaw] = useState(false);
  const heading = table ? [
    detail?.rowCount != null ? '共 ' + detail.rowCount.toLocaleString('zh-CN') + ' 行' : '节点输出',
    table.rows.length && table.rows.length < (detail?.rowCount ?? 0) ? '前 ' + table.rows.length + ' 行' : '',
    table.truncated ? '内容已截短' : '',
  ].filter(Boolean).join(' · ') : '节点输出';
  const viewLabel = raw ? '查看表格' : '查看 JSON';
  const switchView = table && <Button type="text" size="small" aria-label={viewLabel} title={viewLabel}
    icon={raw ? <TableOutlined /> : <CodeOutlined />} onClick={() => setRaw(v => !v)} />;
  const content = table && !raw ? <div className="workflow-sample-table" tabIndex={0}><SampleTable {...table} /></div> : <pre>{sample}</pre>;
  return <section className="workflow-step-output" aria-label="测试结果">
    <div className="workflow-sample-heading">
      <strong>{['测试', date, labels[step.state]].filter(Boolean).join(' · ')}</strong>
      {sample && step.state === 'succeeded' && <div>{switchView}<Button type="text" size="small" aria-label="放大节点输出" title="放大节点输出" icon={<FullscreenOutlined />} onClick={() => setOpen(true)} /></div>}
    </div>
    {detail?.error && <p>{detail.error}</p>}
    {detail?.writePreflight?.filter(check => !check.ok).map(check => <p key={check.nodeId}>{check.error}</p>)}
    {step.state === 'skipped' && <p>{detail?.reason || '测试时跳过此操作'}</p>}
    {step.state === 'succeeded' && <>
      {detail?.route && <p>{detail.route}</p>}
      <p>{heading}</p>{content}
      {detail?.check && <>
        <p>{detail.check.field} = {String(detail.check.value)} · {detail.check.matchedRows} 行</p>
        {detail.check.groups?.map(group => <p key={group.name}>{group.name} · 合计 {group.totalRows} 行 · 明细 {group.detailRows} 行 · {group.passed ? '一致' : '核对失败'}{group.mismatches.length ? `（${group.mismatches.map(item => item.field).join('、')}）` : ''}</p>)}
        {Boolean(detail.check.ungroupedRows) && <p>{detail.check.ungroupedRows} 行缺少分组</p>}
        <pre>{detail.check.sample}</pre>
      </>}
    </>}
    {open && sample && <Modal open centered title={<div className="workflow-editor-modal-title">{label + ' · ' + heading}{switchView}</div>} width="min(1120px, 94vw)" footer={null} onCancel={() => setOpen(false)}>
      <div className="workflow-sample-modal">{content}</div>
    </Modal>}
  </section>;
}
