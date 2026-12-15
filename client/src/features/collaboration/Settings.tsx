import { useEffect, useState } from 'react';
import { App, Button, Form, Card, Select, Spin, Typography } from 'antd';
import { errorMessage, type Api } from '../../lib/api';

export type Policy = {
  reviewers: string[];
  assignees: string[];
  defaultReviewer: string;
  defaultAssignee: string;
  version: number;
};
const path = '/api/v1/collaboration/settings';

function AssignmentForm({ api, kind }: { api: Api; kind: 'tasks' | 'feedback' }) {
  const { notification } = App.useApp();
  const [form] = Form.useForm<Policy>();
  const [people, setPeople] = useState<Record<string, string>>({});
  const [version, setVersion] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [failed, setFailed] = useState(false);
  const title = kind === 'tasks' ? '任务系统' : '问题反馈';
  useEffect(() => {
    if (failed) return;
    const abort = new AbortController();
    api
      .request<{ policy: Policy; people: Record<string, string> }>(path, { query: { kind }, signal: abort.signal })
      .then(({ policy, people }) => {
        if (abort.signal.aborted) return;
        setPeople(people);
        form.setFieldsValue(policy);
        setVersion(policy.version);
        setDirty(!policy.defaultReviewer || !policy.defaultAssignee);
      })
      .catch((e) => {
        if (!abort.signal.aborted) {
          setFailed(true);
          notification.error({ title: errorMessage(e) });
        }
      });
    return () => abort.abort();
  }, [api, form, kind, notification, failed]);
  const options = Object.entries(people)
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
  const save = async (values: Policy) => {
    if (saving || version === undefined) return;
    setSaving(true);
    try {
      await api.request(path, { method: 'POST', body: { kind, policy: { ...values, version } } });
      setVersion(version + 1);
      setDirty(false);
      window.dispatchEvent(new Event('collaboration-settings-changed'));
      notification.success({ title: title + '配置已保存', placement: 'bottomRight' });
    } catch (e) {
      notification.error({ title: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <Spin spinning={version === undefined && !failed}>
      <Form
        form={form}
        name={kind}
        layout="vertical"
        disabled={saving || version === undefined}
        onFinish={save}
        onValuesChange={() => setDirty(true)}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <Typography.Text strong>{title}</Typography.Text>
          {failed ? (
            <Button disabled={false} onClick={() => setFailed(false)}>
              重试
            </Button>
          ) : (
            <Button
              size="small"
              type="primary"
              htmlType="submit"
              aria-label={'保存' + title}
              disabled={!dirty || saving}
              loading={saving}
            >
              保存
            </Button>
          )}
        </div>
        {(
          [
            ['reviewers', 'defaultReviewer', '审核'],
            ['assignees', 'defaultAssignee', '处理'],
          ] as const
        ).map(([group, def, label]) => (
          <div
            key={group}
            style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)', gap: 16 }}
          >
            <Form.Item
              name={group}
              label={label + '人员'}
              rules={[{ required: true, type: 'array', min: 1, message: '请选择' + label + '人员' }]}
              style={{ marginBottom: 12 }}
            >
              <Select
                mode="multiple"
                maxTagCount="responsive"
                optionFilterProp="label"
                options={options}
                placeholder="选择人员"
                onChange={(ids: string[]) => {
                  if (!ids.includes(form.getFieldValue(def)))
                    form.setFieldValue(def, ids.length === 1 ? ids[0] : undefined);
                }}
              />
            </Form.Item>
            <Form.Item noStyle shouldUpdate={(a, b) => a[group] !== b[group]}>
              {() => (
                <Form.Item
                  name={def}
                  label={'默认' + label + '人'}
                  rules={[{ required: true, message: '请选择默认' + label + '人' }]}
                  style={{ marginBottom: 12 }}
                >
                  <Select
                    showSearch
                    optionFilterProp="label"
                    placeholder="请选择"
                    options={options.filter((o) => form.getFieldValue(group)?.includes(o.value))}
                  />
                </Form.Item>
              )}
            </Form.Item>
          </div>
        ))}
      </Form>
    </Spin>
  );
}

export function CollaborationSettings({ api }: { api: Api }) {
  return (
    <section style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 490px), 1fr))', gap: 16, alignItems: 'start', minHeight: 0, overflowY: 'auto' }}>
      <Card size="small"><AssignmentForm api={api} kind="tasks" /></Card>
      <Card size="small"><AssignmentForm api={api} kind="feedback" /></Card>
    </section>
  );
}
