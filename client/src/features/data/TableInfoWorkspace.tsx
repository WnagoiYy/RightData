import { useEffect, useState } from 'react';
import { Button, Input, Modal, Select, Table, type TableColumnsType } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { Failure, dateTime } from '../../components/Feedback';
import { FilterField } from '../../components/FilterField';
import { WorkspaceTable } from '../../components/WorkspaceTable';
import { usePageVisible } from '../../lib/page-visibility';
import type { DataApi } from './types';

type TableInfo = {
  datasetId: string;
  databaseFile: string;
  schemaName: string;
  tableName: string;
  comment: string;
  createdAt: string | null;
};

type TableField = {
  name: string;
  comment: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
  unique: boolean;
};

const tableLabel = ({ tableName, schemaName }: TableInfo) => schemaName === 'main' ? tableName : `${schemaName}.${tableName}`;
const remark = (value: string) => value || '—';
const yesNo = (value: boolean) => value ? '是' : '否';

const fieldColumns: TableColumnsType<TableField> = [
  { title: '字段名', dataIndex: 'name', width: 160, ellipsis: true },
  { title: '备注名', dataIndex: 'comment', width: 180, ellipsis: true, render: remark },
  { title: '字段类型', dataIndex: 'dataType', width: 150, ellipsis: true },
  { title: '是否可空', dataIndex: 'nullable', width: 84, align: 'center', render: yesNo },
  { title: '默认值', dataIndex: 'defaultValue', width: 180, ellipsis: true, render: value => value ?? '—' },
  { title: '主键', dataIndex: 'primaryKey', width: 64, align: 'center', render: yesNo },
  { title: '唯一', dataIndex: 'unique', width: 64, align: 'center', render: yesNo },
];

function TableStructure({ api, table }: { api: DataApi; table: TableInfo }) {
  const [fields, setFields] = useState<TableField[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const { datasetId, schemaName, tableName } = table;
  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    setError(undefined);
    const query = new URLSearchParams({ datasetId, schemaName, tableName });
    void api.request<{ fields: TableField[] }>(`/api/v1/table-info/fields?${query}`, { signal: request.signal })
      .then(result => { if (!request.signal.aborted) setFields(result.fields); })
      .catch(cause => { if (!request.signal.aborted) setError(cause); })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [api, datasetId, schemaName, tableName, revision]);
  return <>
    <Failure error={error} retry={() => setRevision(value => value + 1)} />
    <Table rowKey="name" size="small" columns={fieldColumns} dataSource={fields} loading={loading}
      pagination={false} scroll={{ x: 882, y: 'min(52vh, 480px)' }} locale={{ emptyText: error ? '读取表结构失败' : '暂无字段' }} />
  </>;
}

export default function TableInfoWorkspace({ api }: { api: DataApi }) {
  const active = usePageVisible();
  const [tables, setTables] = useState<TableInfo[]>([]);
  const [selected, setSelected] = useState<TableInfo>();
  const [database, setDatabase] = useState<string>();
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    setLoading(true);
    setError(undefined);
    void api.request<{ items: TableInfo[] }>('/api/v1/table-info', { signal: request.signal })
      .then(result => { if (!request.signal.aborted) setTables(result.items); })
      .catch(cause => { if (!request.signal.aborted) setError(cause); })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [active, api, revision]);

  const databaseOptions = [...new Map(tables.map(table => [table.datasetId, table.databaseFile]))]
    .map(([value, label]) => ({ value, label }));
  const keyword = search.trim().toLowerCase();
  const visible = tables.filter(table => (!database || table.datasetId === database)
    && (!keyword || [tableLabel(table), table.comment].some(value => value.toLowerCase().includes(keyword))));

  return <div className="workspace-stack">
    <div className="toolbar">
      <FilterField label="数据库文件"><Select aria-label="数据库文件" placeholder="全部数据库" allowClear showSearch
        optionFilterProp="label" options={databaseOptions} value={database} onChange={setDatabase} style={{ width: 190 }} /></FilterField>
      <FilterField label="数据表"><Input.Search className="search-input" aria-label="查找数据表" placeholder="查找表名或备注"
        allowClear value={search} onChange={event => setSearch(event.target.value)} /></FilterField>
      <div className="toolbar-spacer" />
      <Button icon={<ReloadOutlined />} loading={loading} onClick={refresh}>刷新</Button>
    </div>
    <Failure error={error} retry={refresh} />
    <WorkspaceTable rowKey={table => JSON.stringify([table.datasetId, table.schemaName, table.tableName])} size="small"
      loading={loading} dataSource={visible} scroll={{ x: 840 }} pagination={{ pageSize: 20, showSizeChanger: true, showTotal: total => `共 ${total} 张表` }}
      locale={{ emptyText: '暂无数据表' }} columns={[
        { title: '数据库文件', dataIndex: 'databaseFile', width: 200, ellipsis: true },
        { title: '数据表表名', width: 220, ellipsis: true, render: (_, table) => tableLabel(table) },
        { title: '数据表备注', dataIndex: 'comment', ellipsis: true, render: remark },
        { title: '创建时间', dataIndex: 'createdAt', width: 168, ellipsis: true, render: value => dateTime(value ?? undefined) },
        { title: '操作', width: 112, align: 'center', fixed: 'right', render: (_, table) => <Button type="link" size="small" onClick={() => setSelected(table)}>查看表结构</Button> },
      ]} />
    {selected && <Modal open title={`表结构 · ${tableLabel(selected)}`} width={960}
      onCancel={() => setSelected(undefined)} footer={<Button onClick={() => setSelected(undefined)}>关闭</Button>}>
      <TableStructure api={api} table={selected} />
    </Modal>}
  </div>;
}
