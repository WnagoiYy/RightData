import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, message } from 'antd';
import { Failure } from '../../components/Feedback';
import { formatError, idempotencyKey } from './core';
import type { ConfigApi } from './types';

export function DefaultScreenControl({ api, screenId, disabled }: { api: ConfigApi; screenId: string; disabled: boolean }) {
  const [setting, setSetting] = useState<{ screenId?: string; version: number }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  const intent = useRef<{ fingerprint: string; key: string } | undefined>(undefined);
  const load = useCallback(async () => {
    // Configuration access also supports managers without the viewing menu.
    const result = await api.request<{ items: { id: string; version: number; body: { screenId?: string } }[] }>('/api/v1/configs?kind=settings');
    const config = result.items.find(item => item.id === 'system:screen-default');
    if (mounted.current) setSetting({ screenId: config?.body.screenId, version: config?.version ?? 0 });
  }, [api]);
  useEffect(() => { mounted.current = true; void load().catch(cause => { if (mounted.current) setError(formatError(cause, '默认大屏加载失败')); }); return () => { mounted.current = false; }; }, [load]);
  const save = async () => {
    if (!setting || saving || disabled) return;
    const body = { screenId, version: setting.version };
    const fingerprint = JSON.stringify(body);
    if (intent.current?.fingerprint !== fingerprint) intent.current = { fingerprint, key: idempotencyKey('default-screen', screenId) };
    setSaving(true); setError('');
    try {
      const result = await api.request<{ screenId: string; version: number }>('/api/v1/screens/default', { method: 'PUT', body, idempotencyKey: intent.current.key });
      if (mounted.current) { setSetting(result); message.success('默认大屏已更新'); }
    } catch (cause) {
      if (!mounted.current) return;
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'version_conflict') {
        try { await load(); setError('默认大屏已更新，请核对后重试'); } catch (refreshError) { setError(formatError(refreshError, '默认大屏加载失败')); setSetting(undefined); }
      }
      else setError(formatError(cause, '设置默认大屏失败'));
    } finally { if (mounted.current) setSaving(false); }
  };
  return <div className="rd-screen-default-control"><Button size="small" aria-label={setting?.screenId === screenId ? '当前默认大屏' : '设为默认'} aria-busy={saving} loading={saving} disabled={disabled || saving || !setting || setting.screenId === screenId} onClick={() => void save()}>{setting?.screenId === screenId ? '当前默认大屏' : '设为默认'}</Button><Failure error={error} retry={!setting ? () => void load().then(() => setError('')).catch(cause => setError(formatError(cause, '默认大屏加载失败'))) : undefined} /></div>;
}
