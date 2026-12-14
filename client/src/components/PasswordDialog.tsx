import { Form, Input, Modal } from 'antd';

export type PasswordValues = { oldPassword: string; newPassword: string; confirmPassword: string };

type Props = {
  busy: boolean;
  onCancel: () => void;
  onSubmit: (values: PasswordValues) => void;
};

export default function PasswordDialog({ busy, onCancel, onSubmit }: Props) {
  const [form] = Form.useForm<PasswordValues>();
  return <Modal title="修改密码" open centered onCancel={onCancel} onOk={() => form.submit()} confirmLoading={busy}>
    <Form form={form} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }} onFinish={onSubmit}>
      <Form.Item name="oldPassword" label="当前密码" rules={[{ required: true }]}>
        <Input.Password autoComplete="current-password" />
      </Form.Item>
      <Form.Item name="newPassword" label="新密码" rules={[{ required: true }, { min: 12, message: '至少 12 个字符' }]}>
        <Input.Password autoComplete="new-password" />
      </Form.Item>
      <Form.Item name="confirmPassword" label="确认新密码" dependencies={['newPassword']} rules={[
        { required: true },
        ({ getFieldValue }) => ({ validator: (_, value) => !value || value === getFieldValue('newPassword')
          ? Promise.resolve() : Promise.reject(new Error('两次密码不一致')) }),
      ]}>
        <Input.Password autoComplete="new-password" />
      </Form.Item>
    </Form>
  </Modal>;
}
