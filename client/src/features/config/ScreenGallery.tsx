import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dropdown, Empty, Spin } from 'antd';
import { SwapOutlined } from '@ant-design/icons';
import type { Api } from '../../lib/api';
import { usePageVisible } from '../../lib/page-visibility';
import { Failure } from '../../components/Feedback';
import { ResourceView } from './ResourceView';
import { ResourceFullscreen } from './resource-ui';
import './config.css';

export type ScreenCatalog = { items: { id: string; name: string }[]; defaultScreenId: string | null; version: number };
export function ScreenGallery({ api, permissions }: { api: Api; permissions: string[] }) {
  const [catalog, setCatalog] = useState<ScreenCatalog>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState<unknown>();
  const sequence = useRef(0);
  const pending = useRef<AbortController | undefined>(undefined);
  const permissionKey = permissions.join('\n');
  const visible = usePageVisible();
  const load = useCallback(async () => {
    const request = ++sequence.current;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    try {
      const result = await api.request<ScreenCatalog>('/api/v1/screens', { signal: controller.signal });
      if (controller.signal.aborted || request !== sequence.current) return;
      setCatalog(result); setError(undefined);
      setSelected(current => current && result.items.some(item => item.id === current) ? current : result.items.find(item => item.id === result.defaultScreenId)?.id || result.items[0]?.id);
    } catch (cause) {
      if (!controller.signal.aborted && request === sequence.current) { setError(cause); setCatalog(undefined); setSelected(undefined); }
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }, [api]);
  useEffect(() => {
    if (!visible) return;
    const refreshVisible = () => { if (document.visibilityState === 'visible') void load(); };
    void load();
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    const timer = window.setInterval(() => { if (!pending.current) refreshVisible(); }, 15_000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
      sequence.current++; pending.current?.abort(); pending.current = undefined;
    };
  }, [load, permissionKey, visible]);
  return <div className="workspace-stack rd-screen-gallery">
    <Failure error={error} retry={() => void load()} />
    {!catalog && !error ? <Spin /> : catalog && !catalog.items.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可访问的大屏" /> : catalog && <ResourceFullscreen screen actions={catalog.items.length > 1 ? <Dropdown trigger={['click']} getPopupContainer={trigger => trigger.closest('.rd-screen-presentation') as HTMLElement} menu={{ selectable: true, selectedKeys: selected ? [selected] : [], items: catalog.items.map(item => ({ key: item.id, label: item.name })), onClick: ({ key }) => setSelected(key) }}><Button size="small" icon={<SwapOutlined />} aria-label="切换大屏" title="切换大屏" /></Dropdown> : undefined}>
      {selected && <ResourceView key={selected} api={api} resourceId={selected} permissions={permissions} />}
    </ResourceFullscreen>}
  </div>;
}
