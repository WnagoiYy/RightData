import { native, unwrap, type NativeResponse } from '../../lib/api'
import { WorkspaceTable } from '../../components/WorkspaceTable'
import {
  App,
  Button,
  Empty,
  Form,
  Input,
  Modal,
  Progress,
  Segmented,
  Space,
  Tag,
  Tooltip,
  Typography,
  Upload,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import type { UploadFile as AntUploadFile } from 'antd/es/upload/interface'
import {
  CloudUploadOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  EyeOutlined,
  FileProtectOutlined,
  HddOutlined,
  LoadingOutlined,
  PlusOutlined,
  ReloadOutlined,
  ClearOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { encodePath, errorMessage, formatBytes, hasPermission, parseJobProgress, jobStateText, settleOperation, stableOperation } from './data-utils'
import type { DataFeatureProps, DataFile, DataJob, JobState } from './types'
import { JobRecoveryControls, useRecoverableJob } from './job-recovery'
import { JobNotice } from './JobNotice'
import './data-workspace.css'

type FileFilter = 'all' | 'business' | 'backup'

const terminalStates = new Set<JobState>(['succeeded', 'failed', 'canceled', 'expired'])

function duckdbName(value: string): string {
  const name = value.trim()
  return name.toLocaleLowerCase().endsWith('.duckdb') ? name : `${name}.duckdb`
}

export function DatabaseWorkspace({ api, permissions, taskScope, userId }: DataFeatureProps & { userId: string }) {
  const { message, modal, notification } = App.useApp()
  const [maintenance, setMaintenance] = useState<{ id: string; action: 'delete' | 'reclaim' } | null>(null)
  const [transfer, setTransfer] = useState<'export' | 'restore' | null>(null)
  const [pendingRestart, setPendingRestart] = useState(false)
  const confirmTransfer = (restore: boolean) => {
    if (transfer) return
    modal.confirm({
      centered: true,
      title: restore ? '上传并恢复全部数据库？' : '导出全部数据库？',
      content: restore
        ? '仅选择可信的 RightData 恢复包。下次重启服务端时将替换全部账号、配置、数据库和关联文件。上传后产生的更改不会保留，所有用户需重新登录。'
        : '恢复包包含系统库、日志库、业务库、关联文件和明文数据库密码。请妥善保管。',
      okText: restore ? '选择恢复包' : '导出',
      cancelText: '取消',
      okButtonProps: { danger: restore },
      onOk: () => { void runTransfer(restore) },
    })
  }

  const runTransfer = async (restore: boolean) => {
    const key = 'database-package'
    const options = { key, placement: 'bottomRight' as const }
    const base = '/api/v1/data-files/package/'
    setTransfer(restore ? 'restore' : 'export')
    try {
      const filePath = restore ? await native<string | null>('pick_database_package') : null
      if (restore && !filePath) {
        notification.info({ ...options, message: '已取消上传' })
        return
      }
      notification.info({ ...options, duration: 0, message: restore ? '正在上传并校验恢复包' : '正在导出数据库' })
      if (restore) {
        unwrap(await native<NativeResponse>('api_upload', { request: { path: base + 'restore', filePath, timeoutMs: 3600000 } }))
        setPendingRestart(true)
        notification.success({ ...options, message: '校验通过，请重启服务端完成恢复', duration: 10 })
      } else {
        const { saved } = await native<{ saved: boolean }>('api_download', { request: {
          path: base + 'download', suggestedName: 'RightData-' + new Date().toISOString().slice(0, 10) + '.zip', timeoutMs: 3600000,
        } })
        if (saved) notification.success({ ...options, message: '恢复包已保存' })
        else notification.info({ ...options, message: '已取消保存' })
      }
    } catch (error) {
      notification.error({ ...options, message: errorMessage(error) })
    } finally {
      setTransfer(null)
    }
  }
  const [files, setFiles] = useState<DataFile[]>([])
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState<FileFilter>('all')
  const [createOpen, setCreateOpen] = useState(false)
  const [createSaving, setCreateSaving] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadFile, setUploadFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [passwordOpen, setPasswordOpen] = useState(false)
  const [revealedPassword, setRevealedPassword] = useState('')
  const [passwordFile, setPasswordFile] = useState<DataFile | null>(null)
  const [passwordLoading, setPasswordLoading] = useState(false)
  const [details,setDetails]=useState<DataFile>()
  const [savingDetails,setSavingDetails]=useState(false)
  const [detailsForm]=Form.useForm()
  const metadataFields=<>
    <Form.Item name="databaseName" label="数据库名称"><Input maxLength={100} /></Form.Item>
    <Form.Item name="remark" label="备注信息"><Input.TextArea maxLength={500} autoSize={{minRows:2,maxRows:4}} /></Form.Item>
  </>
  const [createForm] = Form.useForm<{ name: string; password: string; databaseName?:string; remark?:string }>()
  const [uploadForm] = Form.useForm<{ name: string; password: string; databaseName?:string; remark?:string }>()

  const canManage = hasPermission(permissions, 'datasets.manage')
  const canRevealPassword = permissions?.includes('*')
  const canDownload = permissions?.includes('*')
  const canReadJobs = canManage

  const loadFiles = useCallback(async (signal?: AbortSignal) => {
    if (!canManage) return
    setLoading(true)
    try {
      const response = await api.request<{ items: DataFile[] }>('/api/v1/data-files', { signal })
      setFiles(response.items ?? [])
    } catch (error) {
      if (!signal?.aborted) message.error(errorMessage(error))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [api, canManage, message])
  const reportJobError = useCallback((value: string) => { message.error(value) }, [message])
  const refreshFilesAfterBackup = useCallback((job: DataJob) => {
    if (job.state === 'succeeded') void loadFiles()
  }, [loadFiles])
  const {
    job: backupJob,
    references: backupJobReferences,
    activeId: activeBackupJobId,
    activeReference: activeBackupReference,
    recovering: recoveringBackupJob,
    noticeRevision: backupNoticeRevision,
    recover: refreshBackupJob,
    rememberSubmitted: rememberSubmittedBackup,
  } = useRecoverableJob({
    api,
    canReadJobs,
    kind: 'backup',
    taskScope,
    fallbackLabel: '数据库',
    onError: reportJobError,
    onRecovered: refreshFilesAfterBackup,
  })

  useEffect(() => {
    const controller = new AbortController()
    void loadFiles(controller.signal)
    return () => controller.abort()
  }, [loadFiles])

  const createDatabase = async () => {
    const values = await createForm.validateFields()
    setCreateSaving(true)
    try {
      await api.request('/api/v1/data-files', {
        method: 'POST',
        body: { name: duckdbName(values.name), databaseName:values.databaseName||'',remark:values.remark||'', password: values.password || '' },
      })
      message.success('数据库已创建')
      setCreateOpen(false)
      createForm.resetFields()
      await loadFiles()
    } catch (error) {
      message.error(errorMessage(error))
    } finally {
      setCreateSaving(false)
    }
  }

  const uploadDatabase = async () => {
    if (!uploadFile) {
      message.warning('请选择 DuckDB 文件')
      return
    }
    const values = await uploadForm.validateFields()
    setUploading(true)
    try {
      await api.upload('/api/v1/data-files/upload', uploadFile, {
        fields: { name: duckdbName(values.name), databaseName:values.databaseName||'',remark:values.remark||'', password: values.password },
      })
      message.success('数据库文件已上传')
      setUploadOpen(false)
      setUploadFile(null)
      uploadForm.resetFields()
      await loadFiles()
    } catch (error) {
      message.error(errorMessage(error))
    } finally {
      setUploading(false)
    }
  }

  const revealPassword = async (file: DataFile) => {
    setPasswordFile(file)
    setRevealedPassword('')
    setPasswordOpen(true)
    setPasswordLoading(true)
    try {
      const response = await api.request<{ password: string }>(`/api/v1/data-files/${encodePath(file.id)}/password`)
      setRevealedPassword(response.password)
    } catch (error) {
      message.error(errorMessage(error))
      setPasswordOpen(false)
    } finally {
      setPasswordLoading(false)
    }
  }

  const createBackup = async (file: DataFile) => {
    const operation = stableOperation('backup', { fileId: file.id })
    try {
      const response = await api.request<{ jobId: string; state: JobState }>(`/api/v1/data-files/${encodePath(file.id)}/backups`, {
        method: 'POST',
        idempotencyKey: operation.key,
      })
      settleOperation(operation)
      const submitted = {
        id: response.jobId,
        kind: 'backup',
        datasetId: file.id,
        state: response.state,
        progress: { phase: response.state },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        expiresAt: '',
      } satisfies DataJob
      rememberSubmittedBackup(submitted, file.name)
      if (canReadJobs) await refreshBackupJob(response.jobId)
    } catch (error) {
      message.error(errorMessage(error))
    }
  }

  const downloadDatabase = async (file: DataFile) => {
    try {
      await api.download(`/api/v1/data-files/${encodePath(file.id)}/download`, file.name)
      message.success('数据库文件已保存')
    } catch (error) {
      message.error(errorMessage(error))
    }
  }

  const ownsBusinessFile = (file: DataFile) => !!userId && file.ownerId === userId && file.kind === 'business'
  const maintenanceDisabled = !!maintenance || !!transfer || pendingRestart
  const maintain = async (file: DataFile, action: 'delete' | 'reclaim') => {
    if (maintenanceDisabled || !ownsBusinessFile(file)) return
    const key = 'database-maintenance-' + file.id
    const path = '/api/v1/data-files/' + encodePath(file.id)
    const removing = action === 'delete'
    setMaintenance({ id: file.id, action })
    notification.open({ key, message: removing ? '正在删除数据库' : '正在释放空间', description: file.name, duration: 0, icon: <LoadingOutlined /> })
    try {
      if (removing) {
        await api.request(path, { method: 'DELETE' })
        setFiles(current => current.filter(item => item.id !== file.id))
        notification.success({ key, message: '数据库已删除', description: file.name })
      } else {
        const result = await api.request<{ reclaimedBytes: number }>(path + '/reclaim', { method: 'POST' })
        notification.success({ key, message: result.reclaimedBytes > 0 ? '已释放 ' + formatBytes(result.reclaimedBytes) : '本次未释放磁盘空间', description: file.name })
      }
      await loadFiles()
    } catch (error) {
      notification.error({ key, message: removing ? '删除数据库失败' : '释放空间失败', description: errorMessage(error) })
    } finally {
      setMaintenance(null)
    }
  }

  const confirmDelete = (file: DataFile) => {
    modal.confirm({
      centered: true,
      title: '删除数据库「' + file.name + '」？',
      content: <>
        <p>{file.databaseName && file.databaseName + ' · '}{formatBytes(file.size)} · {new Date(file.createdAt).toLocaleString('zh-CN', { hour12: false })}</p>
        {files.some(item => item.id !== file.id && item.name === file.name) && <p>文件标识 {file.id}</p>}
        将永久删除该文件及全部数据表，依赖它的报表和任务可能无法运行。已有备份保留，此操作不可撤销。
      </>,
      okText: '永久删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => { void maintain(file, 'delete') },
    })
  }

  const visibleFiles = useMemo(() => filter === 'all' ? files : files.filter((file) => file.kind === filter), [files, filter])
  const businessCount = files.filter((file) => file.kind === 'business').length
  const backupCount = files.filter((file) => file.kind === 'backup').length

  const columns: ColumnsType<DataFile> = [
    {
      title: '数据库文件',
      dataIndex: 'name',
      minWidth: 240,
      render: (name, file) => <div className="rd-database-name">
        <span className={`kind-${file.kind}`}>{file.kind === 'backup' ? <FileProtectOutlined /> : <DatabaseOutlined />}</span>
        <span><b>{name}</b><small>{file.id}</small></span>
      </div>,
    },
    {title:'数据库名称',dataIndex:'databaseName',width:160,ellipsis:true,render:v=>v||'—'},
    {title:'备注信息',dataIndex:'remark',width:200,ellipsis:true,render:v=>v||'—'},
    { title: '类型', dataIndex: 'kind', width: 96, render: (kind) => kind === 'backup' ? <Tag color="gold">备份</Tag> : kind === 'system' ? <Tag>系统库</Tag> : <Tag color="blue">业务库</Tag> },
    { title: '大小', dataIndex: 'size', width: 100, align: 'right', render: formatBytes },
    { title: '连接', dataIndex: 'connections', width: 180, render: (connections: DataFile['connections']) => connections.length ? <Space size={[3, 3]} wrap>{connections.map((connection) => <Tag key={connection.id}>{connection.name}</Tag>)}</Space> : <span className="rd-muted">未注册连接</span> },
    { title: '创建时间', dataIndex: 'createdAt', width: 172, render: (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false }) },
    {
      title: '操作',
      key: 'actions',
      fixed: 'right',
      width: 190,
      render: (_value, file) => <Space size={1}>
        <Button type="text" size="small" icon={<EditOutlined/>} onClick={()=>{setDetails(file);detailsForm.setFieldsValue({databaseName:file.databaseName,remark:file.remark})}}>编辑</Button>
        {file.kind === 'business' && <Tooltip title="创建一致性备份"><Button type="text" size="small" icon={<SafetyCertificateOutlined />} disabled={Boolean(backupJob && !terminalStates.has(backupJob.state))} onClick={() => void createBackup(file)}>备份</Button></Tooltip>}
        {canRevealPassword && <Tooltip title="查看数据库密码"><Button type="text" size="small" icon={<EyeOutlined />} onClick={() => void revealPassword(file)}>密码</Button></Tooltip>}
        {canDownload && <Tooltip title="保存数据库文件"><Button type="text" size="small" icon={<DownloadOutlined />} onClick={() => void downloadDatabase(file)}>下载</Button></Tooltip>}
        {ownsBusinessFile(file) && <Button
          icon={<ClearOutlined />} disabled={maintenanceDisabled}
          loading={maintenance?.id === file.id && maintenance.action === 'reclaim'}
          onClick={() => void maintain(file, 'reclaim')}>释放空间</Button>}
        {ownsBusinessFile(file) && <Tooltip title={file.connections.length ? '请先在连接管理中移除关联连接' : '删除数据库'}>
          <Button danger icon={<DeleteOutlined />} disabled={!!file.connections.length || maintenanceDisabled}
            loading={maintenance?.id === file.id && maintenance.action === 'delete'}
            onClick={() => confirmDelete(file)}>删除数据库</Button>
        </Tooltip>}
      </Space>,
    },
  ]

  if (!canManage) {
    return <div className="rd-workspace rd-permission-empty"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有数据库运维权限" /></div>
  }

  const progress = parseJobProgress(backupJob?.progress)
  const uploadList: AntUploadFile[] = uploadFile ? [{ uid: uploadFile.name, name: uploadFile.name, status: 'done', size: uploadFile.size }] : []

  return <section className="rd-workspace rd-database-workspace">
    <div className="rd-toolbar">
      <div className="rd-database-filter">
        <Segmented<FileFilter>
          value={filter}
          options={[
            { value: 'all', label: `全部 ${files.length}` },
            { value: 'business', label: `业务库 ${businessCount}` },
            { value: 'backup', label: `备份 ${backupCount}` },
          ]}
          onChange={setFilter}
        />
      </div>
      <Space size={6} wrap>
        {canReadJobs && <JobRecoveryControls
      kind="backup"
      kindLabel="备份"
      references={backupJobReferences}
      activeId={activeBackupJobId}
      recovering={recoveringBackupJob}
      onRecover={(id, label) => { void refreshBackupJob(id, label) }}
    />}
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void loadFiles()}>刷新</Button>
        {permissions?.includes('*') && <>
          <Button icon={<DownloadOutlined />} loading={transfer === 'export'} disabled={!!transfer || !!maintenance} onClick={() => confirmTransfer(false)}>一键导出</Button>
          <Button icon={<CloudUploadOutlined />} loading={transfer === 'restore'} disabled={maintenanceDisabled} onClick={() => confirmTransfer(true)}>一键上传</Button>
        </>}
        <Button icon={<CloudUploadOutlined />} onClick={() => setUploadOpen(true)}>上传数据库</Button>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>新建数据库</Button>
      </Space>
    </div>



    {backupJob && <JobNotice job={backupJob} revision={backupNoticeRevision}><div className={`rd-job-strip state-${backupJob.state}`} data-testid="backup-job-status" data-state={backupJob.state} data-job-id={backupJob.id}>
      <div className="rd-job-icon">{terminalStates.has(backupJob.state) ? <FileProtectOutlined /> : <LoadingOutlined spin />}</div>
      <div className="rd-job-main">
        <div><b>{activeBackupReference?.label ?? '数据库'} · 备份</b><Tag>{jobStateText(backupJob.state)}</Tag></div>
        <Progress size="small" percent={progress.percent ?? (backupJob.state === 'succeeded' ? 100 : undefined)} status={backupJob.state === 'failed' ? 'exception' : backupJob.state === 'succeeded' ? 'success' : 'active'} />
        {backupJob.error && <small>{backupJob.error}</small>}
      </div>
    </div></JobNotice>}

    <div className="rd-database-table">
      <WorkspaceTable<DataFile>
        rowKey="id"
        size="small"
        loading={loading}
        columns={columns}
        dataSource={visibleFiles}
        pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (total) => `共 ${total} 个文件` }}
        scroll={{ x: 1360 }}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无数据库文件" /> }}
      />
    </div>

    <Modal centered title="编辑数据库信息" open={!!details} confirmLoading={savingDetails} onCancel={()=>setDetails(undefined)} onOk={async()=>{
      if(!details||savingDetails)return
      setSavingDetails(true)
      try{
        await api.request('/api/v1/data-files/'+encodePath(details.id)+'/details',{method:'PATCH',body:detailsForm.getFieldsValue()})
        setDetails(undefined);message.success('数据库信息已保存');await loadFiles()
      }catch(e){message.error(errorMessage(e))}finally{setSavingDetails(false)}
    }}>
      <Form form={detailsForm} labelCol={{flex:'104px'}} wrapperCol={{flex:1}}>{metadataFields}</Form>
    </Modal>
    <Modal open={createOpen} title="新建数据库" okText="创建" cancelText="取消" confirmLoading={createSaving} onCancel={() => setCreateOpen(false)} onOk={() => void createDatabase()}>
      <Form form={createForm} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }} initialValues={{ password: '' }}>
        <Form.Item name="name" label="文件名称" rules={[{ required: true, message: '请输入文件名称' }]} extra="未填写扩展名时自动添加 .duckdb"><Input prefix={<HddOutlined />} placeholder="例如 sales.duckdb" /></Form.Item>
        {metadataFields}
        <Form.Item name="password" label="数据库密码"><Input.Password placeholder="留空时由服务端生成" /></Form.Item>
      </Form>
    </Modal>

    <Modal open={uploadOpen} title="上传数据库" okText="上传" cancelText="取消" confirmLoading={uploading} onCancel={() => { setUploadOpen(false); setUploadFile(null) }} onOk={() => void uploadDatabase()}>
      <Form form={uploadForm} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }}>
        <Form.Item label="DuckDB 文件" required>
          <Upload.Dragger accept=".duckdb" maxCount={1} fileList={uploadList} beforeUpload={(file) => {
            setUploadFile(file)
            uploadForm.setFieldValue('name', file.name)
            return Upload.LIST_IGNORE
          }} onRemove={() => { setUploadFile(null); return true }}>
            <CloudUploadOutlined className="rd-upload-database-icon" />
            <b>选择加密 DuckDB 文件</b>
          </Upload.Dragger>
        </Form.Item>
        <Form.Item name="name" label="保存名称" rules={[{ required: true }]}><Input /></Form.Item>
        {metadataFields}
        <Form.Item name="password" label="数据库密码" rules={[{ required: true, message: '上传已有数据库必须提供密码' }]}><Input.Password /></Form.Item>
      </Form>
    </Modal>

    <Modal open={passwordOpen} title="数据库密码" footer={<Button onClick={() => setPasswordOpen(false)}>关闭</Button>} onCancel={() => setPasswordOpen(false)}>
      <div className="rd-password-view">
        <DatabaseOutlined />
        <span><b>{passwordFile?.name}</b><small>仅在确有运维需要时使用</small></span>
      </div>
      <div className="rd-password-value">
        {passwordLoading ? <LoadingOutlined spin /> : <Typography.Text code copyable={{ icon: [<CopyOutlined key="copy" />, <CopyOutlined key="copied" />] }}>{revealedPassword}</Typography.Text>}
      </div>
    </Modal>
  </section>
}
