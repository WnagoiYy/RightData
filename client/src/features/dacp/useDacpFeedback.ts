import { useEffect } from 'react';
import { App } from 'antd';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

type Feedback = { key: string; type: 'success' | 'error' | 'info'; message: string };
export function useDacpFeedback() {
  const { notification } = App.useApp();
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    let stop: (() => void) | undefined;
    void listen<Feedback>('dacp-feedback', ({ payload }) => {
      if (!alive || !['info', 'error', 'success'].includes(payload.type)) return;
      if (payload.key === 'dacp-login' && payload.type === 'error') {
        window.dispatchEvent(new Event('rightdata:dacp-expired'));
      }
      notification[payload.type]({ key: payload.key, title: payload.message, placement: 'bottomRight' });
    }).then(unlisten => { if (alive) stop = unlisten; else unlisten(); }).catch(() => {});
    return () => { alive = false; stop?.(); };
  }, [notification]);
}
