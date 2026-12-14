import { useCallback, useEffect, useState } from 'react';
import { App, Button, Input, Modal, Popconfirm, Select, Tag } from 'antd';
import { WorkspaceTable } from '../../components/WorkspaceTable';
import { errorMessage, native } from '../../lib/api';

type Tool = { name: string; group: string; title: string; description: string; allowed: boolean };
type Status = { paired: boolean; tools: Tool[] };

export default function McpWorkspace({ revision }: { revision: number }) {
  const { notification } = App.useApp();
  const [status, setStatus] = useState<Status>();
  const [config, setConfig] = useState('');
  const [group, setGroup] = useState<string>();
  const [query, setQuery] = useState('');
  const [permission, setPermission] = useState<'all' | 'allowed' | 'denied'>('all');
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    try { setStatus(await native<Status>('mcp_status')); }
    catch (error) { setStatus(undefined); notification.error({ title: '读取 MCP 工具失败', description: errorMessage(error) }); }
  }, [notification]);
  useEffect(() => { void refresh(); }, [refresh, revision]);

  async function changePair(enable: boolean) {
    setBusy(true);
    try {
      if (enable) {
        const value = await native('mcp_pair');
        setConfig(JSON.stringify(value, null, 2));
      } else {
        await native('mcp_revoke');
        setConfig('');
        notification.success({ title: '已解除 WorkBuddy 配对' });
      }
      await refresh();
    } catch (error) { notification.error({ title: '配对设置失败', description: errorMessage(error) }); }
    finally { setBusy(false); }
  }
  const visible = status?.tools.filter(tool =>
    (!group || tool.group === group) &&
    (permission === 'all' || tool.allowed === (permission === 'allowed')) &&
    (tool.group + tool.name + tool.title + tool.description).toLowerCase().includes(query.trim().toLowerCase())
  );
  return <div className="workspace-stack">
    <div className="toolbar">
      <Input allowClear aria-label="搜索 MCP 工具" placeholder="工具名称或功能" value={query} onChange={e => setQuery(e.target.value)} style={{ width: 220 }} />
      <Select allowClear placeholder="全部分组" aria-label="MCP 分组" value={group} onChange={setGroup} style={{width:150}} options={[...new Set(status?.tools.map(tool=>tool.group))].map(value=>({value,label:value}))} />
      <Select aria-label="权限筛选" value={permission} onChange={setPermission} options={[{value:'all',label:'全部权限'},{value:'allowed',label:'有权限'},{value:'denied',label:'无权限'}]} />
      <Button onClick={() => void refresh()}>刷新</Button>
      <div className="toolbar-spacer" />
      {status?.paired ? <>
        <Button loading={busy} onClick={() => void changePair(true)}>查看连接配置</Button>
        <Popconfirm title="解除配对后，WorkBuddy 将无法调用本机工具。" onConfirm={() => changePair(false)}><Button danger loading={busy}>解除配对</Button></Popconfirm>
      </> : <Button type="primary" disabled={!status} loading={busy} onClick={() => void changePair(true)}>配对 WorkBuddy</Button>}
    </div>
    <WorkspaceTable<Tool> rowKey="name" size="small" dataSource={visible ?? []} scroll={{x:770}} pagination={{defaultPageSize:50,showSizeChanger:true}} columns={[
      {title:'MCP 分组',dataIndex:'group',width:135},
      {title:'MCP 名称',dataIndex:'name',width:235},
      {title:'业务动作',dataIndex:'title',width:180},
      {title:'功能',dataIndex:'description'},
      {title:'当前权限',dataIndex:'allowed',align:'center',width:100,render:(allowed:boolean)=><Tag color={allowed?'success':undefined}>{allowed?'有权限':'无权限'}</Tag>},
    ]} />
    <Modal centered title="配对 WorkBuddy" open={!!config} onCancel={()=>setConfig('')} footer={<Button type="primary" onClick={async()=>{
      try { await navigator.clipboard.writeText(config); notification.success({title:'配对配置已复制'}); }
      catch { notification.info({title:'请选中配置后复制'}); }
    }}>复制配置</Button>}>
      <p>在 WorkBuddy 的「连接器 → 自定义连接器 → 添加 MCP」中，将 rightdata 加入现有的 mcpServers。保存后返回 MCP 列表，点击「信任」。配置一次即可。切换账号后使用当前账号的权限。</p>
      <Input.TextArea aria-label="WorkBuddy 配对配置" readOnly value={config} autoSize={{minRows:8,maxRows:13}} />
    </Modal>
  </div>;
}

