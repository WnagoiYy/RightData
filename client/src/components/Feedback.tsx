import { App, Button } from 'antd';
import { useEffect, useId, useRef, type RefObject } from 'react';
import { errorMessage } from '../lib/api';

type FailureGroup = { owners: Map<string, RefObject<(() => void) | undefined>>; hasRetry: boolean };
const failureGroups = new WeakMap<object, Map<string, FailureGroup>>();

export function Notice({ title, type = 'info', retry }: { title?: string; type?: 'error' | 'warning' | 'info' | 'success'; retry?: () => void }) {
  const { notification } = App.useApp();
  const owner = useId();
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const retryAvailable = Boolean(retry);
  useEffect(() => {
    if (!title) return;
    const key = `feedback:${type}:${title}`;
    let groups = failureGroups.get(notification);
    if (!groups) { groups = new Map(); failureGroups.set(notification, groups); }
    let group = groups.get(key);
    const first = !group;
    if (!group) { group = { owners: new Map(), hasRetry: false }; groups.set(key, group); }
    group.owners.set(owner, retryRef);
    const current = group;
    const hasRetry = [...current.owners.values()].some(ref => Boolean(ref.current));
    if (first || hasRetry !== current.hasRetry) {
      current.hasRetry = hasRetry;
      notification[type]({
        key, title, placement: 'bottomRight', duration: 8,
        actions: hasRetry ? <Button size="small" onClick={() => {
          const callbacks = new Set([...current.owners.values()].map(ref => ref.current));
          callbacks.forEach(callback => callback?.());
        }}>重试</Button> : undefined,
      });
    }
    return () => {
      current.owners.delete(owner);
      if (!current.owners.size) { groups.delete(key); notification.destroy(key); }
    };
  }, [notification, owner, title, type, retryAvailable]);
  return null;
}

// Tauri can briefly report this while a route is switching between the main
// window and an embedded WebView. It is a lifecycle race with no user action
// to take, so it must not become a retry notification.
export function isTransientWebviewLifecycleError(error: unknown) {
  return /current webview is not a WebviewWindow/i.test(errorMessage(error));
}

export function ListLoadFailure({ title, retry }: { title: string; retry: () => void }) {
  return <><span>{title}</span><Button type="link" aria-label="重试" onClick={retry}>重试</Button></>;
}

export function Failure({ error, retry }: { error: unknown; retry?: () => void }) {
  if (error && isTransientWebviewLifecycleError(error)) return null;
  return <Notice type="error" title={error ? errorMessage(error) : ''} retry={retry} />;
}
export function dateTime(value: string | undefined) { return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'; }
export function fileSize(bytes: number) { return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`; }
