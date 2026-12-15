import { ResourceBrowser, recordRecent } from '../../components/ResourceBrowser';
import { useState } from 'react';
import { App, Button, Form, Input, Modal, Popconfirm, Space, Upload } from 'antd';
import { DownloadOutlined, FileOutlined, UploadOutlined } from '@ant-design/icons';
import { errorMessage, hasPermission, type User, type Api } from '../../lib/api';
import { fileSize } from '../../components/Feedback';

type StoredFile = {
  id: string;
  name: string;
  ownerId: string;
  size: number;
  mediaType: string;
  sha256: string;
  updatedAt: string;
};
export function FilesWorkspace({ api, permissions, user }: { user: User; api: Api; permissions: string[] }) {
  const { message } = App.useApp();
  const [folderId, setFolderId] = useState('');
  const [revision, refresh] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [editing, setEditing] = useState<StoredFile>();
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm();
  const writable = hasPermission(permissions, 'files.write');
  const upload = async (file: File) => {
    setUploading(true);
    try {
      await api.upload('/api/v1/files', file, { fields: { folderId } });
      message.success('文件已上传');
      refresh((v) => v + 1);
    } catch (cause) {
      message.error(errorMessage(cause));
    } finally {
      setUploading(false);
    }
  };
  const remove = async (file: StoredFile) => {
    try {
      await api.request(`/api/v1/files/${encodeURIComponent(file.id)}`, { method: 'DELETE' });
      message.success('文件已删除');
      refresh((v) => v + 1);
    } catch (cause) {
      message.error(errorMessage(cause));
    }
  };
  const download = async (file: StoredFile) => {
    try {
      await api.download(`/api/v1/files/${encodeURIComponent(file.id)}/download`, file.name);
      recordRecent(api, 'files', file.id);
      message.success('文件已保存');
    } catch (cause) {
      message.error(errorMessage(cause));
    }
  };
  const rename = async () => {
    if (!editing) return;
    const values = await form.validateFields();
    setSaving(true);
    try {
      await api.request(`/api/v1/files/${encodeURIComponent(editing.id)}`, {
        method: 'PATCH',
        body: { name: values.name },
      });
      setEditing(undefined);
      refresh((v) => v + 1);
    } catch (cause) {
      message.error(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="workspace-stack">
      <ResourceBrowser<StoredFile>
        kind="files"
        api={api}
        user={user}
        revision={revision}
        onParent={setFolderId}
        searchLabel="查找文件"
        nameTitle="文件名称"
        create={
          writable && (
            <Upload
              showUploadList={false}
              beforeUpload={(file) => {
                void upload(file);
                return false;
              }}
            >
              <Button type="primary" icon={<UploadOutlined />} loading={uploading}>
                上传文件
              </Button>
            </Upload>
          )
        }
        nameCell={(item) => (
          <Space>
            <FileOutlined className="muted" />
            {item.name}
          </Space>
        )}
        columns={[
          { title: '类型', dataIndex: 'mediaType', ellipsis: true, width: 145 },
          { title: '大小', dataIndex: 'size', render: fileSize, width: 100 },
        ]}
        actions={(item) => (
          <Space>
            <Button type="link" size="small" icon={<DownloadOutlined />} onClick={() => void download(item)}>
              下载
            </Button>
            {writable && (
              <Button
                type="link"
                size="small"
                onClick={() => {
                  setEditing(item);
                  form.setFieldsValue(item);
                }}
              >
                重命名
              </Button>
            )}
            {writable && (
              <Popconfirm title={`删除“${item.name}”？`} onConfirm={() => remove(item)}>
                <Button type="link" danger size="small">
                  删除
                </Button>
              </Popconfirm>
            )}
          </Space>
        )}
      />
      <Modal
        title="重命名文件"
        open={!!editing}
        onCancel={() => setEditing(undefined)}
        onOk={() => void rename()}
        confirmLoading={saving}
      >
        <Form form={form} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }}>
          <Form.Item name="name" label="文件名" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
