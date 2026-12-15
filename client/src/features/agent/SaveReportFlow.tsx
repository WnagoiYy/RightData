import { StringPicker } from '../../components/StringPicker';
import { useRef, useState } from 'react';
import { App, Button, Form, Input, Modal, Switch } from 'antd';
import { collector, type CollectorNode } from '../../lib/collector';
import { errorMessage } from '../../lib/api';
import type { ReportArtifact } from './activity';

function analysisSteps(reports: ReportArtifact[]) {
  return [...new Map(reports.map(({ result }) => {
    const args = { groupBy: result.groupBy ?? undefined, metric: result.metric ?? undefined };
    return [JSON.stringify(args), args];
  })).values()];
}

export function SaveReportFlow({ reports, onClose, onOpenWorkflow }: { reports: ReportArtifact[]; onClose: () => void; onOpenWorkflow: () => void }) {
  const { notification } = App.useApp();
  const [form] = Form.useForm<{ name: string; scheduled: boolean; time: string }>();
  const scheduled = Form.useWatch('scheduled', form);
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [id] = useState(() => crypto.randomUUID());
  const first = reports[0];

  const save = async () => {
    if (savingRef.current) return;
    const values = await form.validateFields().catch(() => undefined);
    if (!values || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const [hour, minute] = values.scheduled ? values.time.split(':').map(Number) : [];
      const node = (kind: string, label: string, x: number, config: Record<string, unknown> = {}): CollectorNode => ({
        id: kind, type: 'workflow', position: { x, y: 110 }, data: { kind, label, config },
      });
      const config = { reportName: first.result.report, applied: first.applied, analyses: analysisSteps(reports) };
      await collector.save({ id, name: values.name.trim(), enabled: true, source: 'analysis', table: '', flow: {
        flowVersion: 1, writeMode: 'append', uploadPolicy: 'manual',
        nodes: [node('start', '开始', 80), node('report-analysis', '报表分析', 380, config), node('end', '结束', 680)],
        edges: [{ id: 'start-analysis', source: 'start', target: 'report-analysis' }, { id: 'analysis-end', source: 'report-analysis', target: 'end' }],
        schedule: { enabled: !!values.scheduled, mode: 'cron', expression: values.scheduled ? `${minute} ${hour} * * *` : undefined, dateOffsetDays: 0, timezone: 'Asia/Shanghai' },
      } });
      onClose();
      notification.success({ title: '流程已保存', description: values.scheduled ? `每天 ${values.time} 执行（北京时间）` : undefined,
        actions: <Button size="small" onClick={onOpenWorkflow}>打开流程开发</Button> });
    } catch (error) {
      notification.error({ title: '保存流程失败', description: errorMessage(error) });
    } finally {
      setSaving(false);
      savingRef.current = false;
    }
  };

  return <Modal title="保存为流程" centered open width={420} okText="保存" onOk={() => void save()}
    onCancel={saving ? undefined : onClose} confirmLoading={saving} closable={!saving} cancelButtonProps={{ disabled: saving }}>
    <Form form={form} layout="vertical" initialValues={{ name: `${first.result.report}分析`, scheduled: false, time: '09:00' }} disabled={saving}>
      <Form.Item label="流程名称" name="name" rules={[{ required: true, whitespace: true, message: '请输入流程名称' }]}><Input maxLength={150} /></Form.Item>
      <Form.Item label="每天定时执行" name="scheduled" valuePropName="checked"><Switch aria-label="每天定时执行" /></Form.Item>
      {scheduled && <Form.Item label="执行时间（北京时间）" name="time" rules={[{ required: true, pattern: /^([01]\d|2[0-3]):[0-5]\d$/, message: '请输入有效的执行时间' }]}><StringPicker type="time" /></Form.Item>}
    </Form>
  </Modal>;
}
