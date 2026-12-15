import { useEffect, useState } from 'react';
import { App, Empty, Input, Modal, Spin } from 'antd';
import { api, errorMessage } from '../lib/api';
import { resourceLabel, type DynamicMenu } from '../lib/navigation';
import type { ScreenCatalog } from '../features/config/ScreenGallery';

type Props = {
  menus: DynamicMenu[];
  screens: boolean;
  onClose: () => void;
  onSelect: (menu: DynamicMenu) => void;
};

export function ResourceSearch({ menus, screens, onClose, onSelect }: Props) {
  const { message } = App.useApp();
  const [query, setQuery] = useState('');
  const [catalog, setCatalog] = useState<ScreenCatalog>();
  const [loading, setLoading] = useState(screens);
  useEffect(() => {
    if (!screens) return;
    const request = new AbortController();
    api.request<ScreenCatalog>('/api/v1/screens', { signal: request.signal })
      .then(result => { if (!request.signal.aborted) setCatalog(result); })
      .catch(error => { if (!request.signal.aborted) message.error(errorMessage(error)); })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [screens, message]);

  const keyword = query.trim().replace(/^\[|\]$/g, '').toUpperCase();
  const matches = new Map<string, DynamicMenu>();
  function include(item: DynamicMenu) {
    if (!item.resourceId || matches.has(item.resourceId)) return;
    if (item.resourceCode?.startsWith(keyword) || (!/^[A-Z]\d*$/.test(keyword) && item.name.toUpperCase().includes(keyword))) matches.set(item.resourceId, item);
  }
  if (keyword) {
    menus.forEach(include);
    if (screens) catalog?.items.forEach(screen => include({ ...screen, resourceId: screen.id, resourceKind: 'screen' }));
  }
  const results = [...matches.values()].sort((a, b) =>
    (a.resourceCode || '~').localeCompare(b.resourceCode || '~', 'en', { numeric: true }));
  return <Modal open centered title="搜索资源" footer={null} onCancel={onClose}>
    <Input autoFocus allowClear aria-label="资源编号或名称" placeholder="输入编号或名称" value={query}
      onChange={event => setQuery(event.target.value)} onPressEnter={() => {
        const exact = results.find(item => item.resourceCode === keyword);
        if (exact) onSelect(exact);
        else if (!loading && results.length === 1) onSelect(results[0]);
      }} />
    {keyword && <div className="resource-search-results">
      {results.map(item => <button key={item.resourceId} type="button" onClick={() => onSelect(item)}>
        {resourceLabel(item)}
      </button>)}
      {!results.length && (loading ? <Spin /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到可访问的资源" />)}
    </div>}
  </Modal>;
}
