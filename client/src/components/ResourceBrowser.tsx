import { useEffect, useRef, useState, type ReactNode, type DragEvent } from 'react';
import {
  App,
  Button,
  Dropdown,
  Input,
  Modal,
  Select,
  Space,
  Tooltip,
  Tree,
  type MenuProps,
  type TableColumnType,
  type TreeDataNode,
} from 'antd';
import {
  ClockCircleOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderAddOutlined,
  FolderFilled,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  SwapOutlined,
  UserOutlined,
  AppstoreOutlined,
} from '@ant-design/icons';
import { ApiError, errorMessage, hasPermission, type Api, type User } from '../lib/api';
import { dateTime } from './Feedback';
import { WorkspaceTable } from './WorkspaceTable';
import './resource-browser.css';

type Kind = 'knowledge' | 'online-links' | 'files';
type Folder = { id: string; name: string; parent: string; ownerId: string };
type Entry = {
  id: string;
  name: string;
  folderId: string;
  directory: boolean;
  ownerId: string;
  ownerName: string;
  updatedAt: string;
  location: string;
};
type Page<T> = { path: Folder[]; children: Folder[]; items: (T & Entry)[]; total: number; tags?: string[] };
type Operation = { action: 'create' | 'rename' | 'move' | 'moveFolder'; folder?: Folder; ids?: string[] };
const endpoint = '/api/v1/folders';
const shortcuts = [
  { key: 'all', name: '全部资源', icon: <AppstoreOutlined /> },
  { key: 'recent', name: '最近使用', icon: <ClockCircleOutlined /> },
  { key: 'mine', name: '我的创建', icon: <UserOutlined /> },
];
export function recordRecent(api: Api, kind: Kind, id: string) {
  void api.request(endpoint, { method: 'POST', body: { kind, action: 'recent', id } }).catch(() => {});
}

type Props<T> = {
  kind: Kind;
  api: Api;
  user: User;
  revision: number;
  onParent: (id: string) => void;
  create: ReactNode;
  searchLabel: string;
  nameTitle: string;
  nameCell: (item: T) => ReactNode;
  columns?: TableColumnType<T>[];
  actions: (item: T) => ReactNode;
};
export function ResourceBrowser<T extends { id: string }>({
  kind,
  api,
  user,
  revision,
  onParent,
  create,
  searchLabel,
  nameTitle,
  nameCell,
  columns = [],
  actions,
}: Props<T>) {
  const { message, modal } = App.useApp();
  const key = 'rd.folder.' + kind + '.' + user.id;
  const [parent, setParent] = useState(() => localStorage.getItem(key) || '');
  const [scope, setScope] = useState('');
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState<string>();
  const [rating, setRating] = useState<string>();
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(50);
  const [data, setData] = useState<Page<T>>({ children: [], path: [], items: [], total: 0 });
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [branches, setBranches] = useState<Record<string, Folder[]>>({});
  const [expanded, setExpanded] = useState<string[]>(['root']);
  const [checked, setChecked] = useState<string[]>([]);
  const [collapsed, setCollapsed] = useState(false);
  const [width, setWidth] = useState(210);
  const [operation, setOperation] = useState<Operation>();
  const [name, setName] = useState('');
  const [destination, setDestination] = useState('');
  const [saving, setSaving] = useState(false);
  const [context, setContext] = useState<{ x: number; y: number; items: MenuProps['items'] }>();
  const epoch = useRef(0);
  const admin = hasPermission(user.permissions, '*');
  const writable = kind !== 'files' || hasPermission(user.permissions, 'files.write');
  const canMove = (row: Entry) =>
    writable &&
    (row.ownerId === user.id ||
      admin ||
      (!row.directory && kind === 'files' && hasPermission(user.permissions, 'system.manage')));
  const filtered = !!(scope || search || tag || rating);
  const refresh = () => {
    epoch.current++;
    setBranches({});
    setVersion((n) => n + 1);
  };
  function navigate(id: string, mode = '') {
    setParent(id);
    setScope(mode);
    setInput('');
    setSearch('');
    setTag(undefined);
    setRating(undefined);
    setPage(1);
    setChecked([]);
  }
  useEffect(() => {
    onParent(parent);
    localStorage.setItem(key, parent);
  }, [parent, key, onParent]);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(input.trim());
      setPage(1);
    }, 220);
    return () => clearTimeout(timer);
  }, [input]);
  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    setChecked([]);
    const query = {
      kind,
      parent,
      scope,
      search,
      tag: tag || '',
      rating: rating || '0',
      page: String(page),
      size: String(size),
    };
    api
      .request<Page<T>>(endpoint, { query })
      .then((result) => {
        if (cancelled) return;
        if (!result.items.length && page > 1) {
          setPage(1);
          return;
        }
        setData(result);
        setBranches((b) => ({ ...b, [parent]: result.children }));
        setExpanded((keys) => Array.from(new Set([...keys, 'root', ...result.path.map((f) => f.id)])));
      })
      .catch((e) => {
        if (cancelled) return;
        setData({ children: [], path: [], items: [], total: 0 });
        if (parent && e instanceof ApiError && e.code === 'folder_missing') navigate('');
        else message.error(errorMessage(e));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, kind, parent, scope, search, tag, rating, page, size, revision, version, message]);
  const loadChildren = async (id: string) => {
    const current = epoch.current;
    try {
      const result = await api.request<Page<T>>(endpoint, { query: { kind, parent: id, scope: 'tree' } });
      if (epoch.current === current) setBranches((b) => ({ ...b, [id]: result.children }));
    } catch (e) {
      if (epoch.current !== current) return;
      // 展开的未加载节点会触发 Tree 再次请求。失败后等待用户重新展开。
      setExpanded((keys) => keys.filter((key) => key !== (id || 'root')));
      message.error(errorMessage(e));
    }
  };
  useEffect(() => {
    for (const id of ['', ...data.path.map((f) => f.id)]) if (id !== parent && !branches[id]) void loadChildren(id);
  }, [data, version]);
  const mutate = async (body: object) => {
    await api.request(endpoint, { method: 'POST', body: { kind, ...body } });
    refresh();
  };
  const begin = (op: Operation) => {
    setName(op.action === 'rename' ? op.folder!.name : '');
    setDestination('');
    setOperation(op);
  };
  const moving = operation?.action === 'move' || operation?.action === 'moveFolder';
  const submit = async () => {
    if (!operation || saving) return;
    setSaving(true);
    try {
      await mutate({
        action: operation.action,
        id: operation.folder?.id,
        ids: operation.ids,
        name: name.trim(),
        parent: moving ? destination : operation.action === 'create' ? (operation.folder?.id ?? parent) : '',
      });
      setOperation(undefined);
      message.success(moving ? '已移动' : '目录已保存');
    } catch (e) {
      message.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  const remove = (folder: Folder) =>
    modal.confirm({
      title: '删除目录“' + folder.name + '”？',
      content: '删除后无法恢复，仅可删除空目录。',
      okText: '删除',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await mutate({ action: 'delete', id: folder.id });
          if (parent === folder.id) navigate(folder.parent);
          message.success('目录已删除');
        } catch (e) {
          message.error(errorMessage(e));
        }
      },
    });
  function folderMenu(f: Folder) {
    const items: MenuProps['items'] = [{ key: 'open', label: '打开', onClick: () => navigate(f.id) }];
    if (writable)
      items.push({ key: 'new', label: '新建子目录', onClick: () => begin({ action: 'create', folder: f }) });
    if (writable && (admin || f.ownerId === user.id))
      items.push(
        { key: 'rename', label: '重命名', onClick: () => begin({ action: 'rename', folder: f }) },
        { key: 'move', label: '移动到', onClick: () => begin({ action: 'moveFolder', folder: f }) },
        { key: 'delete', label: '删除', danger: true, onClick: () => remove(f) },
      );
    return items;
  }
  const dragging = useRef<Operation | undefined>(undefined);
  const drop = (id: string) => ({
    onDragOver: (e: DragEvent) => {
      if (dragging.current) {
        e.preventDefault();
        e.currentTarget.classList.add('is-drop');
      }
    },
    onDragLeave: (e: DragEvent) => e.currentTarget.classList.remove('is-drop'),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.classList.remove('is-drop');
      const op = dragging.current;
      dragging.current = undefined;
      if (op)
        void mutate({ action: op.action, ids: op.ids, id: op.folder?.id, parent: id })
          .then(() => message.success('已移动'))
          .catch((e) => message.error(errorMessage(e)));
    },
  });
  function nodes(id: string, picker: boolean): TreeDataNode[] {
    const list = id === 'root' ? [{ id: '', name: '根目录', parent: '', ownerId: '' }] : branches[id] || [];
    return list.map((f) => {
      const label = (
        <span className="rb-node" title={f.name} {...(picker ? {} : drop(f.id))}>
          <FolderFilled />
          {f.name}
        </span>
      );
      return {
        key: f.id || 'root',
        title:
          picker || !f.id ? (
            label
          ) : (
            <Dropdown trigger={['contextMenu']} menu={{ items: folderMenu(f) }}>
              {label}
            </Dropdown>
          ),
        disabled: picker && !!f.id && operation?.folder?.id === f.id,
        isLeaf: branches[f.id]?.length === 0,
        children: branches[f.id] ? nodes(f.id, picker) : undefined,
      };
    });
  }
  const tree = (picker = false) => (
    <Tree
      blockNode
      treeData={nodes('root', picker)}
      expandedKeys={expanded}
      selectedKeys={picker ? [destination || 'root'] : scope ? [] : [parent || 'root']}
      onExpand={(keys) => setExpanded(keys.map(String))}
      // 当前目录的子目录由列表请求加载，避免树和列表同时请求及失败后循环加载。
      loadedKeys={Array.from(new Set([...Object.keys(branches), parent]), (id) => id || 'root')}
      loadData={(node) => loadChildren(node.key === 'root' ? '' : String(node.key))}
      onSelect={(_, info) => {
        const id = info.node.key === 'root' ? '' : String(info.node.key);
        if (picker) setDestination(id);
        else navigate(id);
      }}
    />
  );
  const asFolder = (row: Entry): Folder => ({
    id: row.id,
    parent: row.folderId,
    name: row.name,
    ownerId: row.ownerId,
  });
  const moveRow = (row: Entry): Operation =>
    row.directory
      ? { action: 'moveFolder', folder: asFolder(row) }
      : { action: 'move', ids: checked.includes(row.id) ? checked : [row.id] };
  const cols: TableColumnType<T & Entry>[] = [
    {
      title: nameTitle,
      width: kind === 'online-links' ? 210 : 250,
      ellipsis: true,
      render: (_, row) =>
        row.directory ? (
          <Button
            type="link"
            size="small"
            className="rb-folder"
            icon={<FolderFilled />}
            onClick={() => navigate(row.id)}
          >
            {row.name}
          </Button>
        ) : (
          nameCell(row)
        ),
    },
    ...(columns.map((col) => ({
      ...col,
      render: (v: unknown, row: T & Entry, i: number) =>
        row.directory ? null : col.render ? col.render(v, row, i) : v,
    })) as TableColumnType<T & Entry>[]),
    ...(filtered
      ? [
          {
            title: '所在目录',
            width: 140,
            ellipsis: true,
            render: (_: unknown, row: Entry) => (
              <Button type="link" size="small" onClick={() => navigate(row.folderId)}>
                {row.location}
              </Button>
            ),
          },
        ]
      : []),
    { title: '创建人', width: 110, dataIndex: 'ownerName', ellipsis: true },
    { title: '更新时间', width: 165, dataIndex: 'updatedAt', render: dateTime },
    {
      title: '操作',
      width: 144,
      render: (_, row) => (
        <Space>
          {row.directory
            ? canMove(row) && (
                <>
                  <Button
                    type="link"
                    icon={<EditOutlined />}
                    onClick={() => begin({ action: 'rename', folder: asFolder(row) })}
                  >
                    重命名
                  </Button>
                  <Button type="link" danger icon={<DeleteOutlined />} onClick={() => remove(asFolder(row))}>
                    删除
                  </Button>
                </>
              )
            : actions(row)}
          {canMove(row) && (
            <Button type="link" icon={<SwapOutlined />} onClick={() => begin(moveRow(row))}>
              移动到
            </Button>
          )}
        </Space>
      ),
    },
  ];
  return (
    <div className="rb-browser">
      <div className="toolbar">
        <Button
          type="text"
          aria-label={collapsed ? '展开目录' : '收起目录'}
          icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
          onClick={() => setCollapsed(!collapsed)}
        />
        <nav className="rb-crumbs" aria-label="目录路径">
          <button onClick={() => navigate('')}>根目录</button>
          {data.path.map((f) => (
            <button key={f.id} onClick={() => navigate(f.id)}>
              {f.name}
            </button>
          ))}
          {scope && <span>{shortcuts.find((v) => v.key === scope)?.name}</span>}
        </nav>
        <Input.Search
          allowClear
          value={input}
          aria-label={searchLabel}
          placeholder={searchLabel}
          onChange={(e) => setInput(e.target.value)}
          onSearch={(s) => {
            setPage(1);
            setSearch(s.trim());
          }}
          style={{ width: 205 }}
        />
        {kind === 'online-links' && (
          <>
            <Select
              aria-label="筛选标签"
              allowClear
              showSearch
              placeholder="标签"
              value={tag}
              options={data.tags?.map((value) => ({ value, label: value }))}
              onChange={(v) => {
                setTag(v);
                setPage(1);
              }}
              style={{ width: 110 }}
            />
            <Select
              aria-label="筛选星级"
              allowClear
              placeholder="星级"
              value={rating}
              options={[1, 2, 3, 4, 5].map((v) => ({ value: String(v), label: v + ' 星' }))}
              onChange={(v) => {
                setRating(v);
                setPage(1);
              }}
              style={{ width: 90 }}
            />
          </>
        )}
        <div className="toolbar-spacer" />
        {!!checked.length && (
          <Button icon={<SwapOutlined />} onClick={() => begin({ action: 'move', ids: checked })}>
            移动 ({checked.length})
          </Button>
        )}
        <Tooltip title="刷新">
          <Button aria-label="刷新" icon={<ReloadOutlined />} loading={busy} onClick={refresh} />
        </Tooltip>
        {writable && (
          <Button icon={<FolderAddOutlined />} onClick={() => begin({ action: 'create' })}>
            新建目录
          </Button>
        )}
        {create}
      </div>
      <div className="rb-main">
        {!collapsed && (
          <aside style={{ width }}>
            {shortcuts.map((s) => (
              <Button
                type="text"
                key={s.key}
                className={scope === s.key ? 'active' : ''}
                icon={s.icon}
                onClick={() => navigate('', s.key)}
              >
                {s.name}
              </Button>
            ))}
            <div className="rb-tree">{tree()}</div>
            <div
              className="rb-resize"
              role="separator"
              aria-orientation="vertical"
              onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId))
                  setWidth(
                    Math.max(
                      150,
                      Math.min(380, e.clientX - e.currentTarget.parentElement!.getBoundingClientRect().left),
                    ),
                  );
              }}
            />
          </aside>
        )}
        <WorkspaceTable<T & Entry>
          rowKey="id"
          size="small"
          loading={busy}
          dataSource={data.items}
          columns={cols}
          scroll={{ x: cols.reduce((n, col) => n + Number(col.width), 44) }}
          rowSelection={
            writable
              ? {
                  selectedRowKeys: checked,
                  onChange: (keys) => setChecked(keys.map(String)),
                  getCheckboxProps: (row) => ({ disabled: row.directory || !canMove(row) }),
                }
              : undefined
          }
          pagination={{
            current: page,
            pageSize: size,
            total: data.total,
            hideOnSinglePage: data.total <= 20,
            showSizeChanger: true,
            pageSizeOptions: [20, 50, 100, 200],
            showTotal: (n) => '共 ' + n + ' 条',
            onChange: (p, s) => {
              setPage(s === size ? p : 1);
              setSize(s);
            },
          }}
          onRow={(row) => ({
            draggable: canMove(row),
            onDragStart: (e) => {
              dragging.current = moveRow(row);
              e.dataTransfer.setData('text/plain', row.name);
              e.dataTransfer.effectAllowed = 'move';
            },
            onDragEnd: () => {
              dragging.current = undefined;
            },
            ...(row.directory ? drop(row.id) : {}),
            onContextMenu: (e) => {
              e.preventDefault();
              const items: MenuProps['items'] = row.directory
                ? folderMenu(asFolder(row))
                : [
                    { key: 'locate', label: '打开所在目录', onClick: () => navigate(row.folderId) },
                    ...(canMove(row) ? [{ key: 'move', label: '移动到', onClick: () => begin(moveRow(row)) }] : []),
                  ];
              setContext({ x: e.clientX, y: e.clientY, items });
            },
          })}
        />
      </div>
      {context && (
        <Dropdown
          open
          trigger={['click']}
          onOpenChange={() => setContext(undefined)}
          menu={{ items: context.items, onClick: () => setContext(undefined) }}
        >
          <span style={{ position: 'fixed', left: context.x, top: context.y, width: 1, height: 1 }} />
        </Dropdown>
      )}
      <Modal
        centered
        width={420}
        title={moving ? '移动到' : operation?.action === 'rename' ? '重命名目录' : '新建目录'}
        open={!!operation}
        confirmLoading={saving}
        onCancel={() => setOperation(undefined)}
        onOk={() => void submit()}
        okButtonProps={{ disabled: !moving && !name.trim() }}
        destroyOnHidden
      >
        {moving ? (
          <div className="rb-picker">{tree(true)}</div>
        ) : (
          <Input
            aria-label="目录名称"
            placeholder="目录名称"
            autoFocus
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            onPressEnter={() => {
              if (name.trim()) void submit();
            }}
          />
        )}
      </Modal>
    </div>
  );
}
