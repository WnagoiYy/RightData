import { useContext, useEffect, useState } from 'react';
import {
  App,
  Button,
  Checkbox,
  DatePicker,
  Dropdown,
  Empty,
  Input,
  Modal,
  Progress,
  Select,
  Spin,
  Tooltip,
  Upload,
} from 'antd';
import {
  BellOutlined,
  CalendarOutlined,
  CheckCircleFilled,
  CheckCircleOutlined,
  CheckSquareOutlined,
  ClockCircleOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  EllipsisOutlined,
  FlagFilled,
  InboxOutlined,
  MenuUnfoldOutlined,
  PaperClipOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  SearchOutlined,
  SortAscendingOutlined,
  UnorderedListOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { api, ApiError, errorMessage } from '../../lib/api';
import { TodoContext } from './TodoStore';
import { endpoint, inView, quickTodo, reorder, stamp, toggleTask, uid, type Todo } from './todos';
import './todos.css';

const views = [
  { id: 'inbox', name: '收集箱', icon: <InboxOutlined /> },
  { id: 'today', name: '今天', icon: <CalendarOutlined /> },
  { id: 'week', name: '未来七天', icon: <ClockCircleOutlined /> },
  { id: 'all', name: '全部待办', icon: <UnorderedListOutlined /> },
  { id: 'done', name: '已完成', icon: <CheckCircleOutlined /> },
];
const colors = ['#316bee', '#16a083', '#8c63df', '#ed9333', '#dc5373', '#56728c'];
const flags = ['#9aa7ba', '#4385ec', '#ed962c', '#e44848'];
const repeats = [
  ['', '不重复'],
  ['day', '每天'],
  ['week', '每周'],
  ['month', '每月'],
  ['year', '每年'],
];
const sorts = [
  { key: 'manual', label: '手动排序' },
  { key: 'date', label: '截止时间' },
  { key: 'priority', label: '优先级' },
];
function askReminder() {
  if (typeof Notification !== 'undefined' && Notification.permission === 'default')
    void Notification.requestPermission().catch(() => {});
}
function EditText({
  value,
  save,
  label,
  notes = false,
}: {
  value: string;
  save: (v: string) => void;
  label: string;
  notes?: boolean;
}) {
  const [draft, set] = useState(value);
  useEffect(() => set(value), [value]);
  const props = {
    'aria-label': label,
    value: draft,
    placeholder: label,
    variant: 'borderless' as const,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(e.target.value),
    onBlur: () => {
      const v = draft.trim();
      if (!v && !notes) set(value);
      else if (v !== value) save(v);
      else set(value);
    },
  };
  return notes ? (
    <Input.TextArea {...props} maxLength={16000} autoSize={{ minRows: 2, maxRows: 8 }} />
  ) : (
    <Input {...props} maxLength={200} onPressEnter={(e) => e.currentTarget.blur()} />
  );
}

export function PersonalTodos({ active }: { active: boolean }) {
  const { board, error, saving, change, reload, target, select } = useContext(TodoContext)!;
  const { notification, modal } = App.useApp();
  const [view, setView] = useState('today');
  const [sort, setSort] = useState('manual');
  const [search, filter] = useState('');
  const [draft, type] = useState('');
  const [step, stepText] = useState('');
  const [closed, collapse] = useState<string[]>(['已完成']);
  const [editing, edit] = useState<{ id: string; name: string; color: string }>();
  const [now, tick] = useState(() => dayjs());
  const [compactNav, hideNav] = useState(false);
  const [drag, dragging] = useState('');
  useEffect(() => {
    if (!active) return;
    tick(dayjs());
    const timer = setInterval(() => tick(dayjs()), 30000);
    return () => clearInterval(timer);
  }, [active]);
  useEffect(() => {
    stepText('');
  }, [target]);
  const go = (id: string) => {
    setView(id);
    select('');
    filter('');
    type('');
    collapse(id === 'done' ? [] : ['已完成']);
  };
  if (!board)
    return (
      <div className="td-loading">
        {error ? (
          <Empty description={error}>
            <Button onClick={reload}>重试</Button>
          </Empty>
        ) : (
          <Spin />
        )}
      </div>
    );
  const lists = board.lists,
    tasks = board.tasks;
  const nav = [...views, ...lists.map((l) => ({ ...l, icon: <i style={{ background: l.color }} /> }))];
  const current = nav.find((v) => v.id === view) ?? views[0];
  const visible = tasks.filter(
    (t) =>
      inView(t, current.id, now) &&
      (t.title + ' ' + t.note + ' ' + t.steps.map((s) => s.title).join(' '))
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
  if (sort === 'priority') visible.sort((a, b) => b.priority - a.priority);
  if (sort === 'date') visible.sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
  const group = (t: Todo) =>
    t.done
      ? '已完成'
      : t.due && t.due < now.format(stamp)
        ? '逾期'
        : t.due.startsWith(now.format('YYYY-MM-DD'))
          ? '今天'
          : t.due
            ? '即将到期'
            : '无日期';
  const groups = ['逾期', '今天', '即将到期', '无日期', '已完成']
    .map((name) => ({ name, rows: visible.filter((t) => group(t) === name) }))
    .filter((g) => g.rows.length);
  const selected = tasks.find((t) => t.id === target);
  const patch = (id: string, p: Partial<Todo>, upload?: { uploadId: string; data: string }) =>
    change((b) => ({ ...b, tasks: b.tasks.map((t) => (t.id === id ? { ...t, ...p } : t)) }), upload);
  const toggle = (t: Todo) => {
    change((b) => ({ ...b, tasks: toggleTask(b.tasks, t) }));
    if (t.id === target) select('');
  };
  const add = () => {
    if (!draft.trim()) return;
    const t = quickTodo(draft, current.id);
    if (t.remind) askReminder();
    change((b) => ({ ...b, tasks: [t, ...b.tasks] }));
    if (!inView(t, current.id, now)) go('all');
    collapse(closed.filter((c) => c !== group(t)));
    type('');
    filter('');
    select(t.id);
  };
  const saveList = () => {
    if (!editing) return;
    const name = editing.name.trim();
    if (!name || lists.some((l) => l.name === name && l.id !== editing.id) || views.some((v) => v.name === name)) {
      notification.warning({ title: '请输入不重复的清单名称' });
      return;
    }
    const list = { ...editing, id: editing.id || uid(), name };
    change((b) => ({
      ...b,
      lists: editing.id ? b.lists.map((l) => (l.id === list.id ? list : l)) : [...b.lists, list],
    }));
    edit(undefined);
    go(list.id);
  };
  const removeList = (id: string) =>
    modal.confirm({
      title: '删除清单？',
      content: '其中的任务将移至收集箱。',
      okText: '删除',
      okButtonProps: { danger: true },
      onOk: () => {
        change((b) => ({
          ...b,
          lists: b.lists.filter((l) => l.id !== id),
          tasks: b.tasks.map((t) => (t.list === id ? { ...t, list: '' } : t)),
        }));
        if (view === id) go('inbox');
      },
    });
  const download = async (t: Todo) => {
    try {
      const res = await api.request<{ data: string }>(endpoint + '/download', { query: { id: t.id } });
      await api.saveFile(
        t.file,
        Uint8Array.from(atob(res.data), (c) => c.charCodeAt(0)),
      );
      notification.success({ title: '附件已保存' });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'canceled') return;
      notification.error({ title: errorMessage(e) });
    }
  };
  const count = selected?.steps.filter((s) => s.done).length ?? 0;
  const detail = selected && (
    <section className="td-detail" key={selected.id}>
      <div className="td-tools">
        <DatePicker
          aria-label="截止时间"
          placeholder="截止时间"
          showTime={{ format: 'HH:mm' }}
          format={stamp}
          value={selected.due ? dayjs(selected.due) : null}
          onChange={(d) =>
            patch(selected.id, d ? { due: d.format(stamp) } : { due: '', remind: false, repeat: '' })
          }
        />
        <Tooltip title={selected.due ? '到期提醒' : '请先设置截止时间'}>
          <Button
            type="text"
            icon={<BellOutlined />}
            aria-label="到期提醒"
            aria-pressed={selected.remind}
            disabled={!selected.due}
            onClick={() => {
              if (!selected.remind) askReminder();
              patch(selected.id, { remind: !selected.remind });
            }}
          />
        </Tooltip>
        <Dropdown
          trigger={['click']}
          menu={{
            selectable: true,
            selectedKeys: [String(selected.priority)],
            items: ['无优先级', '低优先级', '中优先级', '高优先级'].map((label, i) => ({
              key: String(i),
              label,
              icon: <FlagFilled style={{ color: flags[i] }} />,
            })),
            onClick: ({ key }) => patch(selected.id, { priority: Number(key) }),
          }}
        >
          <Button
            type="text"
            aria-label="优先级"
            icon={<FlagFilled style={{ color: flags[selected.priority] }} />}
          />
        </Dropdown>
        <Button type="text" aria-label="关闭详情" icon={<RightOutlined />} onClick={() => select('')} />
      </div>
      <div className="td-notes">
        <div className="td-title">
          <EditText label="任务名称" value={selected.title} save={(title) => patch(selected.id, { title })} />
        </div>
        <EditText label="添加描述" notes value={selected.note} save={(note) => patch(selected.id, { note })} />
        <div className="td-repeat">
          <SyncOutlined />{' '}
          <Select
            aria-label="重复周期"
            variant="borderless"
            disabled={!selected.due}
            value={selected.repeat}
            options={repeats.map(([value, label]) => ({ value, label }))}
            onChange={(repeat) => patch(selected.id, { repeat })}
          />
        </div>
        <div className="td-steps">
          子任务{' '}
          {selected.steps.length > 0 && (
            <span>
              {count}/{selected.steps.length}
            </span>
          )}
        </div>
        {!!selected.steps.length && (
          <Progress size="small" percent={(100 * count) / selected.steps.length} showInfo={false} />
        )}
        {selected.steps.map((s) => (
          <div key={s.id} className={'td-step' + (s.done ? ' checked' : '')}>
            <Checkbox
              aria-label={'完成子任务 ' + s.title}
              checked={s.done}
              onChange={() =>
                patch(selected.id, {
                  steps: selected.steps.map((a) => (a.id === s.id ? { ...a, done: !a.done } : a)),
                })
              }
            />
            <EditText
              label="子任务名称"
              value={s.title}
              save={(title) =>
                patch(selected.id, { steps: selected.steps.map((a) => (a.id === s.id ? { ...a, title } : a)) })
              }
            />
            <Button
              type="text"
              danger
              size="small"
              aria-label="删除子任务"
              icon={<DeleteOutlined />}
              onClick={() =>
                modal.confirm({
                  title: '删除该子任务？',
                  okText: '删除',
                  okButtonProps: { danger: true },
                  onOk: () => patch(selected.id, { steps: selected.steps.filter((a) => a.id !== s.id) }),
                })
              }
            />
          </div>
        ))}
        <Input
          prefix={<PlusOutlined />}
          placeholder="添加子任务"
          maxLength={200}
          value={step}
          onChange={(e) => stepText(e.target.value)}
          onPressEnter={(e) => {
            if (step.trim() && !e.nativeEvent.isComposing) {
              patch(selected.id, { steps: [...selected.steps, { id: uid(), title: step.trim(), done: false }] });
              stepText('');
            }
          }}
        />
        <div className="td-file">
          {selected.file ? (
            <>
              <Button type="link" icon={<PaperClipOutlined />} onClick={() => download(selected)}>
                {selected.file}
              </Button>
              <Button
                type="text"
                danger
                aria-label="删除附件"
                icon={<DeleteOutlined />}
                onClick={() =>
                  modal.confirm({
                    title: '删除该附件？',
                    okText: '删除',
                    okButtonProps: { danger: true },
                    onOk: () => patch(selected.id, { file: '' }),
                  })
                }
              />
            </>
          ) : (
            <Upload
              showUploadList={false}
              beforeUpload={(file) => {
                if (!file.size || file.size > 5 * 1024 * 1024) {
                  notification.warning({ title: '请选择不超过 5 MB 的非空文件' });
                  return false;
                }
                const reader = new FileReader();
                reader.onload = () =>
                  patch(
                    selected.id,
                    { file: file.name },
                    { uploadId: selected.id, data: String(reader.result).split(',')[1] },
                  );
                reader.onerror = () => notification.error({ title: '附件读取失败' });
                reader.readAsDataURL(file);
                return false;
              }}
            >
              <Button type="text" icon={<PaperClipOutlined />}>
                添加附件
              </Button>
            </Upload>
          )}
        </div>
      </div>
      <footer>
        <Select
          aria-label="所属清单"
          variant="borderless"
          value={selected.list}
          options={[{ value: '', label: '收集箱' }, ...lists.map((l) => ({ value: l.id, label: l.name }))]}
          onChange={(list) => patch(selected.id, { list })}
        />
        <Button
          type="text"
          danger
          icon={<DeleteOutlined />}
          aria-label="删除待办"
          onClick={() =>
            modal.confirm({
              title: '删除该待办？',
              content: '子任务和附件也将一并删除。',
              okText: '删除',
              okButtonProps: { danger: true },
              onOk: () => {
                change((b) => ({ ...b, tasks: b.tasks.filter((t) => t.id !== selected.id) }));
                select('');
              },
            })
          }
        />
      </footer>
    </section>
  );
  return (
    <div className={'td-board' + (compactNav ? ' td-fold' : '') + (selected ? ' td-open' : '')}>
      <aside>
        <strong>我的任务</strong>
        {nav.map((v, i) => {
          const n = tasks.filter((t) => inView(t, v.id, now) && (v.id === 'done' || !t.done)).length;
          return (
            <div key={v.id}>
              {i === views.length && (
                <div className="td-list-head">
                  清单
                  <Button
                    type="text"
                    aria-label="新建清单"
                    icon={<PlusOutlined />}
                    onClick={() => edit({ id: '', name: '', color: colors[lists.length % colors.length] })}
                  />
                </div>
              )}
              <div
                className={'td-nav' + (current.id === v.id ? ' active' : '')}
                onDragOver={(e) => {
                  if (drag && (i === 0 || i >= views.length)) e.preventDefault();
                }}
                onDrop={() => {
                  if (drag && (i === 0 || i >= views.length)) patch(drag, { list: i ? v.id : '' });
                }}
              >
                <button onClick={() => go(v.id)}>
                  {v.icon}
                  <span>{v.name}</span>
                  <small>{n || ''}</small>
                </button>
                {i >= views.length && (
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        { key: 'edit', label: '编辑', icon: <EditOutlined /> },
                        { key: 'remove', label: '删除', danger: true, icon: <DeleteOutlined /> },
                      ],
                      onClick: ({ key }) => (key === 'edit' ? edit(lists[i - views.length]) : removeList(v.id)),
                    }}
                  >
                    <Button type="text" size="small" aria-label={'管理' + v.name} icon={<EllipsisOutlined />} />
                  </Dropdown>
                )}
              </div>
            </div>
          );
        })}
        {!lists.length && (
          <div className="td-list-head">
            清单
            <Button
              type="text"
              aria-label="新建清单"
              icon={<PlusOutlined />}
              onClick={() => edit({ id: '', name: '', color: colors[0] })}
            />
          </div>
        )}
      </aside>
      <main>
        <header>
          <Button
            type="text"
            size="small"
            aria-label="切换清单栏"
            icon={<MenuUnfoldOutlined />}
            onClick={() => {
              if (selected) select('');
              else hideNav(!compactNav);
            }}
          />
          <strong>{current.name}</strong>
          {current.id === 'today' && (
            <span>
              {now.format('M月D日')} 周{'日一二三四五六'[now.day()]}
            </span>
          )}
          <div className="td-spacer" />
          {saving && <Spin size="small" />}
          <Dropdown
            trigger={['click']}
            menu={{ items: sorts, selectable: true, selectedKeys: [sort], onClick: ({ key }) => setSort(key) }}
          >
            <Button type="text" size="small" icon={<SortAscendingOutlined />}>
              排序
            </Button>
          </Dropdown>
          <Button
            type="text"
            size="small"
            aria-label="刷新待办"
            icon={<ReloadOutlined />}
            onClick={reload}
            disabled={saving}
          />
        </header>
        <div className="td-entry">
          {view !== 'done' && (
            <Input
              prefix={<PlusOutlined />}
              placeholder="添加任务"
              value={draft}
              maxLength={200}
              onChange={(e) => type(e.target.value)}
              onPressEnter={(e) => {
                if (!e.nativeEvent.isComposing) add();
              }}
              suffix={
                draft.trim() ? (
                  <Button type="link" size="small" onClick={add}>
                    添加
                  </Button>
                ) : null
              }
            />
          )}
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索"
            value={search}
            onChange={(e) => filter(e.target.value)}
          />
        </div>
        <div className="td-scroll">
          {!visible.length && (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={search ? '没有匹配的任务' : view === 'done' ? '暂无已完成任务' : '暂无待办'}
            />
          )}
          {groups.map((g) => (
            <section key={g.name}>
              <button
                className="td-group"
                aria-expanded={!closed.includes(g.name)}
                onClick={() =>
                  collapse(closed.includes(g.name) ? closed.filter((n) => n !== g.name) : [...closed, g.name])
                }
              >
                {closed.includes(g.name) ? <RightOutlined /> : <DownOutlined />}
                {g.name} <span>{g.rows.length}</span>
              </button>
              {!closed.includes(g.name) &&
                g.rows.map((t) => (
                  <div
                    key={t.id}
                    draggable
                    onDragStart={(e) => {
                      dragging(t.id);
                      e.dataTransfer.setData('text/plain', t.id);
                    }}
                    onDragEnd={() => dragging('')}
                    onDragOver={(e) => {
                      if (drag && sort === 'manual' && g.rows.some((a) => a.id === drag)) e.preventDefault();
                    }}
                    onDrop={() => {
                      if (drag && sort === 'manual' && g.rows.some((a) => a.id === drag))
                        change((b) => ({ ...b, tasks: reorder(b.tasks, drag, t.id) }));
                    }}
                    className={'td-row' + (t.id === target ? ' active' : '') + (t.done ? ' checked' : '')}
                  >
                    <button
                      className="td-check"
                      aria-label={(t.done ? '恢复 ' : '完成 ') + t.title}
                      onClick={() => toggle(t)}
                    >
                      {t.done ? <CheckCircleFilled /> : <i style={{ borderColor: flags[t.priority] }} />}
                    </button>
                    <button className="td-item" onClick={() => select(t.id)}>
                      <span className="td-name">{t.title}</span>
                      <small>
                        {t.steps.length > 0 && (
                          <>
                            <CheckSquareOutlined />
                            {t.steps.filter((s) => s.done).length}/{t.steps.length}
                          </>
                        )}
                        {t.file && <PaperClipOutlined />}
                        {t.repeat && <SyncOutlined />}
                        {t.remind && <BellOutlined />}
                        {lists.find((l) => l.id === t.list)?.name ?? '收集箱'}
                      </small>
                    </button>
                    {t.due && (
                      <time className={g.name === '逾期' ? 'late' : ''}>
                        {dayjs(t.due).format(t.due.startsWith(now.format('YYYY-MM-DD')) ? 'HH:mm' : 'MM-DD HH:mm')}
                      </time>
                    )}
                    {t.priority > 0 && <FlagFilled style={{ color: flags[t.priority] }} />}
                  </div>
                ))}
            </section>
          ))}
        </div>
      </main>
      {detail}
      <Modal
        centered
        width={380}
        title={editing?.id ? '编辑清单' : '新建清单'}
        open={!!editing}
        onCancel={() => edit(undefined)}
        onOk={saveList}
        okButtonProps={{ disabled: !editing?.name.trim() }}
      >
        {editing && (
          <>
            <Input
              aria-label="清单名称"
              placeholder="清单名称"
              maxLength={40}
              value={editing.name}
              onChange={(e) => edit({ ...editing, name: e.target.value })}
              onPressEnter={saveList}
            />
            <div className="td-colors">
              {colors.map((color, i) => (
                <button
                  key={color}
                  aria-label={['蓝色', '绿色', '紫色', '橙色', '红色', '灰色'][i]}
                  aria-pressed={editing.color === color}
                  style={{ background: color }}
                  onClick={() => edit({ ...editing, color })}
                />
              ))}
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
