import { createContext, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { App } from 'antd';
import dayjs from 'dayjs';
import { api, errorMessage } from '../../lib/api';
import { endpoint, type Board } from './todos';

type FileBody = { uploadId: string; data: string };
type Store = {
  board?: Board;
  error: string;
  saving: boolean;
  reload: () => void;
  change: (update: (b: Board) => Board, upload?: FileBody) => void;
  target: string;
  select: (id: string) => void;
};
export const TodoContext = createContext<Store | null>(null);

export function TodoProvider({
  enabled,
  userId,
  open,
  children,
}: {
  enabled: boolean;
  userId: string;
  open: () => void;
  children: ReactNode;
}) {
  const { notification } = App.useApp();
  const [board, setBoard] = useState<Board>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [target, select] = useState('');
  const current = useRef<Board | undefined>(undefined);
  const committed = useRef<Board | undefined>(undefined);
  const generation = useRef(0);
  const live = useRef(false);
  const pending = useRef(0);
  const queue = useRef(Promise.resolve());
  const load = useCallback(async () => {
    if (!enabled || pending.current) return;
    const token = ++generation.current;
    try {
      const b = await api.request<Board>(endpoint);
      if (token !== generation.current || !live.current) return;
      if (!Array.isArray(b?.tasks) || !Array.isArray(b?.lists)) throw new Error('当前服务未提供个人待办');
      if (b.version !== current.current?.version) {
        current.current = committed.current = b;
        setBoard(b);
      }
      setError('');
    } catch (e) {
      if (token === generation.current && live.current) setError(errorMessage(e));
    }
  }, [enabled]);
  useEffect(() => {
    if (!enabled) {
      current.current = committed.current = undefined;
      setBoard(undefined);
      select('');
      return;
    }
    live.current = true;
    void load();
    const timer = setInterval(load, 300000);
    return () => {
      live.current = false;
      generation.current++;
      clearInterval(timer);
    };
  }, [enabled, load]);
  const change: Store['change'] = (update, upload) => {
    if (!current.current || !live.current) return;
    if (!pending.current) generation.current++;
    const token = generation.current;
    const next = update(current.current);
    current.current = next;
    setBoard(next);
    pending.current++;
    setSaving(true);
    queue.current = queue.current
      .then(async () => {
        if (!live.current || generation.current !== token) return;
        const { version } = await api.request<{ version: number }>(endpoint, {
          method: 'POST',
          body: {
            board: { ...next, version: committed.current!.version },
            ...upload,
          },
        });
        if (!live.current || token !== generation.current) return;
        committed.current = { ...next, version };
        current.current = { ...current.current!, version };
        setError('');
      })
      .catch((e) => {
        if (!live.current || token !== generation.current) return;
        generation.current++;
        current.current = committed.current;
        setBoard(current.current);
        notification.error({ title: '待办未保存', description: errorMessage(e), placement: 'bottomRight' });
      })
      .finally(() => {
        pending.current--;
        if (!pending.current && live.current) {
          setSaving(false);
          if (token !== generation.current) void load();
        }
      });
  };
  const notified = useRef(new Set<string>());
  useEffect(() => {
    if (!enabled || !board || saving) return;
    const check = () => {
      const now = dayjs();
      for (const task of board.tasks) {
        if (!task.remind || task.done || !task.due || dayjs(task.due).isAfter(now)) continue;
        const key = ['todo', userId, task.id, task.due].join(':');
        if (notified.current.has(key)) continue;
        notified.current.add(key);
        const show = () => {
          select(task.id);
          open();
          notification.destroy(key);
        };
        notification.info({
          key,
          title: '待办提醒',
          description: task.title,
          onClick: show,
          placement: 'bottomRight',
          duration: 10,
        });
        if (document.hidden && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          try {
            const toast = new Notification('个人待办', { body: task.title, tag: key });
            toast.onclick = () => {
              window.focus();
              show();
            };
          } catch {
            /* in-app notification already shown */
          }
        }
      }
    };
    check();
    const timer = setInterval(check, 15000);
    return () => clearInterval(timer);
  }, [board, enabled, saving, notification, open, userId]);
  useEffect(
    () => () => {
      for (const key of notified.current) notification.destroy(key);
    },
    [notification],
  );
  return (
    <TodoContext.Provider value={{ board, error, saving, change, reload: load, target, select }}>
      {children}
    </TodoContext.Provider>
  );
}
