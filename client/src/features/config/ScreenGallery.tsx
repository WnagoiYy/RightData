import { resourceLabel } from '../../lib/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dropdown, Empty, Spin } from 'antd';
import { SwapOutlined } from '@ant-design/icons';
import type { Api } from '../../lib/api';
import { usePageVisible } from '../../lib/page-visibility';
import { Failure } from '../../components/Feedback';
import { ResourceView } from './ResourceView';
import { ResourceFullscreen } from './ResourcePresentation';
import './config.css';

export type ScreenCatalog = { items: { id: string; name: string; resourceCode?: string }[]; defaultScreenId: string | null; version: number };
export function ScreenGallery({ api, permissions, requestedScreen }: { api: Api; permissions: string[]; requestedScreen?: { current: string | undefined } }) {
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
      setCatalog(current => current && current.version === result.version && current.defaultScreenId === result.defaultScreenId &&
        current.items.length === result.items.length && current.items.every((item, index) =>
          item.id === result.items[index].id && item.name === result.items[index].name && item.resourceCode === result.items[index].resourceCode) ? current : result);
      setError(undefined);
      const requested = requestedScreen?.current;
      if (requestedScreen) requestedScreen.current = undefined;
      if (requested) {
        setSelected(result.items.find(item => item.id === requested)?.id);
        return;
      }
      setSelected(current => current && result.items.some(item => item.id === current) ? current : result.items.find(item => item.id === result.defaultScreenId)?.id || result.items[0]?.id);
    } catch (cause) {
      if (!controller.signal.aborted && request === sequence.current) { setError(cause); setCatalog(undefined); setSelected(undefined); }
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }, [api, requestedScreen]);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    let queued = false;
    // A WebView can signal focus and visibility together, or signal visibility
    // again while already visible. Revalidate once per turn in either case.
    const refreshVisible = () => {
      if (queued || document.hidden) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (active && !document.hidden) void load();
      });
    };
    refreshVisible();
    window.addEventListener('focus', refreshVisible);
    window.addEventListener('rightdata:select-screen', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    const timer = window.setInterval(() => { if (!pending.current) refreshVisible(); }, 15_000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      window.removeEventListener('rightdata:select-screen', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
      active = false;
      sequence.current++; pending.current?.abort(); pending.current = undefined;
    };
  }, [load, permissionKey, visible]);
  return <div className="workspace-stack rd-screen-gallery">
    <Failure error={error} retry={() => void load()} />
    {!catalog && !error ? <Spin /> : catalog && !catalog.items.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可访问的大屏" /> : catalog && <ResourceFullscreen screen actions={catalog.items.length > 1 ? <Dropdown trigger={['click']} getPopupContainer={trigger => trigger.closest('.rd-screen-presentation') as HTMLElement} menu={{ selectable: true, selectedKeys: selected ? [selected] : [], items: catalog.items.map(item => ({ key: item.id, label: resourceLabel(item) })), onClick: ({ key }) => setSelected(key) }}><Button size="small" icon={<SwapOutlined />} aria-label="切换大屏" title="切换大屏" /></Dropdown> : undefined}>
      {selected && <ResourceView key={selected} api={api} resourceId={selected} permissions={permissions} />}
    </ResourceFullscreen>}
  </div>;
}
