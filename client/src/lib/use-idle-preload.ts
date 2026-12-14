import { useEffect } from 'react';
import { usePageVisible } from './page-visibility';

// Warm bundled code only. A foreground open uses the same promise without
// waiting for idle time. Never issue a business request from this hook.
export function useIdlePreload(preload?: () => Promise<unknown>) {
  const visible = usePageVisible();
  useEffect(() => {
    if (!visible || !preload) return;
    const run = () => { if (!document.hidden) void preload(); };
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(run, { timeout: 1500 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(run, 100);
    return () => window.clearTimeout(timer);
  }, [visible, preload]);
}
