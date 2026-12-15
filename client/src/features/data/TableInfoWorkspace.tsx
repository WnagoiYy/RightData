import { useEffect, useState } from 'react';
import { Button, Input, Modal, Table, type TableColumnsType } from 'antd';
import '../../components/resource-browser.css';
import { DatabaseOutlined, MenuFoldOutlined, MenuUnfoldOutlined, ReloadOutlined } from '@ant-design/icons';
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

const tableLabel = ({ tableName, schemaName }: TableInfo) =>
  schemaName === 'main' ? tableName : `${schemaName}.${tableName}`;
const remark = (value: string) => value || '—';
const yesNo = (value: boolean) => (value ? '是' : '否');

const fieldColumns: TableColumnsType<TableField> = [
  { title: '字段名', dataIndex: 'name', width: 160, ellipsis: true },
  { title: '备注名', dataIndex: 'comment', width: 180, ellipsis: true, render: remark },
  { title: '字段类型', dataIndex: 'dataType', width: 150, ellipsis: true },
  { title: '是否可空', dataIndex: 'nullable', width: 84, align: 'center', render: yesNo },
  { title: '默认值', dataIndex: 'defaultValue', width: 180, ellipsis: true, render: (value) => value ?? '—' },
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
    void api
      .request<{ fields: TableField[] }>(`/api/v1/table-info/fields?${query}`, { signal: request.signal })
      .then((result) => {
        if (!request.signal.aborted) setFields(result.fields);
      })
      .catch((cause) => {
        if (!request.signal.aborted) setError(cause);
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [api, datasetId, schemaName, tableName, revision]);
  return (
    <>
      <Failure error={error} retry={() => setRevision((value) => value + 1)} />
      <Table
        rowKey="name"
        size="small"
        columns={fieldColumns}
        dataSource={fields}
        loading={loading}
        pagination={false}
        scroll={{ x: 882, y: 'auto' }}
        locale={{ emptyText: error ? '读取表结构失败' : '暂无字段' }}
      />
    </>
  );
}

export default function TableInfoWorkspace({ api }: { api: DataApi }) {
  const active = usePageVisible();
  const [tables, setTables] = useState<TableInfo[]>([]);
  const [selected, setSelected] = useState<TableInfo>();
  const [databases, setDatabases] = useState<{ id: string; name: string; file: string; count: number }[]>([]);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(50);
  const [total, setTotal] = useState(0);
  const [keyword, setKeyword] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [database, setDatabase] = useState<string>();
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);
  const choose = (id?: string) => {
    setDatabase(id);
    setPage(1);
  };
  useEffect(() => {
    const timer = setTimeout(() => {
      setKeyword(search.trim());
      setPage(1);
    }, 200);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    setLoading(true);
    setError(undefined);
    void api
      .request<{ items: TableInfo[]; databases: typeof databases; total: number }>('/api/v1/table-info', {
        signal: request.signal,
        query: { datasetId: database || '', page: String(page), size: String(size), search: keyword },
      })
      .then((result) => {
        if (!request.signal.aborted) {
          setTables(result.items);
          setTotal(result.total);
          setDatabases(result.databases);
          if (database && !result.databases.some((d) => d.id === database)) choose();
          else if (page > 1 && !result.items.length) setPage(1);
        }
      })
      .catch((cause) => {
        if (!request.signal.aborted) setError(cause);
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [active, api, revision, database, page, size, keyword]);

  return (
    <div className="workspace-stack">
      <div className="toolbar">
        <Button
          type="text"
          aria-label={collapsed ? '展开数据库' : '收起数据库'}
          icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
          onClick={() => setCollapsed(!collapsed)}
        />
        <Button type="text" onClick={() => choose()}>
          {database ? databases.find((db) => db.id === database)?.name : '全部数据库'}
        </Button>
        <FilterField label="数据表">
          <Input.Search
            className="search-input"
            aria-label="查找数据表"
            placeholder="查找表名或备注"
            allowClear
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </FilterField>
        <div className="toolbar-spacer" />
        <Button icon={<ReloadOutlined />} loading={loading} onClick={refresh}>
          刷新
        </Button>
      </div>
      <Failure error={error} retry={refresh} />
      <div className="rb-main">
        {!collapsed && (
          <aside style={{ width: 225, overflow: 'auto' }}>
            <Button type="text" className={!database ? 'active' : ''} onClick={() => choose()}>
              全部数据库 ({databases.reduce((n, db) => n + db.count, 0)})
            </Button>
            {databases.map((db) => (
              <Button
                type="text"
                key={db.id}
                title={db.file}
                className={database === db.id ? 'active' : ''}
                icon={<DatabaseOutlined />}
                onClick={() => choose(db.id)}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{db.name}</span>({db.count})
              </Button>
            ))}
          </aside>
        )}
        <WorkspaceTable
          key={database}
          rowKey={(table) => JSON.stringify([table.datasetId, table.schemaName, table.tableName])}
          size="small"
          loading={loading}
          dataSource={tables}
          scroll={{ x: 840 }}
          pagination={{
            current: page,
            total,
            hideOnSinglePage: total <= 20,
            pageSize: size,
            onChange: (p, s) => {
              setPage(s === size ? p : 1);
              setSize(s);
            },
            pageSizeOptions: [20, 50, 100, 200],
            showSizeChanger: true,
            showTotal: (total) => `共 ${total} 张表`,
          }}
          locale={{ emptyText: '暂无数据表' }}
          columns={[
            { title: '数据库文件', dataIndex: 'databaseFile', width: 200, ellipsis: true },
            { title: '数据表表名', width: 220, ellipsis: true, render: (_, table) => tableLabel(table) },
            { title: '数据表备注', dataIndex: 'comment', ellipsis: true, render: remark },
            {
              title: '创建时间',
              dataIndex: 'createdAt',
              width: 168,
              ellipsis: true,
              render: (value) => dateTime(value ?? undefined),
            },
            {
              title: '操作',
              width: 112,
              align: 'center',
              fixed: 'right',
              render: (_, table) => (
                <Button type="link" size="small" onClick={() => setSelected(table)}>
                  查看表结构
                </Button>
              ),
            },
          ]}
        />
      </div>
      {selected && (
        <Modal
          open
          title={`表结构 · ${tableLabel(selected)}`}
          width={960}
          className="table-structure-modal"
          onCancel={() => setSelected(undefined)}
          footer={null}
        >
          <TableStructure api={api} table={selected} />
        </Modal>
      )}
    </div>
  );
}
