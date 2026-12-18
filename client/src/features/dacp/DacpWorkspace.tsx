import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AccountOverlay } from '../../lib/page-visibility';
import { App, Button, Empty } from 'antd';
import { errorMessage, native } from '../../lib/api';
import './dacp.css';

type DacpBounds = { x: number; y: number; width: number; height: number };

export default function DacpWorkspace({ active = true, onSettings }: { active?: boolean; onSettings: () => void }) {
  const { notification } = App.useApp();
  const [credentialVersion, setCredentialVersion] = useState(0);
  const [expired, setExpired] = useState(false);
  const expiredRef = useRef(false);
  const [embedded, setEmbedded] = useState(false);
  const covered = useContext(AccountOverlay);
  const hostRef = useRef<HTMLDivElement>(null);
  const embeddedRef = useRef(false);
  const openingRef = useRef(false);
  const resizeFrame = useRef<number | undefined>(undefined);
  const lastBounds = useRef<DacpBounds | undefined>(undefined);

  const readBounds = useCallback((): DacpBounds | undefined => {
    const host = hostRef.current;
    if (!host) return undefined;
    const rect = host.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return undefined;
    return {
      x: Math.max(0, Math.round(rect.left * 100) / 100),
      y: Math.max(0, Math.round(rect.top * 100) / 100),
      width: Math.round(rect.width * 100) / 100,
      height: Math.round(rect.height * 100) / 100,
    };
  }, []);

  const resize = useCallback(async (bounds = readBounds()) => {
    if (!embeddedRef.current || !bounds) return;
    const previous = lastBounds.current;
    if (previous && Object.keys(bounds).every(key => previous[key as keyof DacpBounds] === bounds[key as keyof DacpBounds])) return;
    lastBounds.current = bounds;
    try {
      await native('dacp_resize', { bounds });
    } catch {
      // The native page may be closing while the route changes.
    }
  }, [readBounds]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!embeddedRef.current || resizeFrame.current !== undefined) return;
      resizeFrame.current = window.requestAnimationFrame(() => {
        resizeFrame.current = undefined;
        void resize();
      });
    });
    observer.observe(host);
    return () => {
      observer.disconnect();
      if (resizeFrame.current !== undefined) window.cancelAnimationFrame(resizeFrame.current);
    };
  }, [resize]);

  useEffect(() => {
    if (!embedded) return;
    const visible = active && !covered;
    void native('dacp_set_visible', { visible }).catch(() => {});
    if (!visible) return;
    lastBounds.current = undefined;
    void resize();
  }, [active, covered, embedded, resize]);

  useEffect(() => {
    if (!active || expired || embedded || openingRef.current || embeddedRef.current) return;
    let alive = true;
    let frame: number | undefined;
    openingRef.current = true;
    const open = async () => {
      if (!alive) return;
      const bounds = readBounds();
      if (!bounds) {
        frame = window.requestAnimationFrame(() => void open());
        return;
      }
      try {
        await native('dacp_open', { request: { bounds } });
        if (expiredRef.current) return;
        if (!alive) {
          void native('dacp_close').catch(() => {});
          return;
        }
        embeddedRef.current = true;
        lastBounds.current = bounds;
        setEmbedded(true);
        void resize(bounds);
      } catch (error) {
        if (alive && !expiredRef.current) notification.error({ key: 'dacp-login', title: errorMessage(error), placement: 'bottomRight' });
      } finally {
        if (alive) openingRef.current = false;
      }
    };
    frame = window.requestAnimationFrame(() => void open());
    return () => {
      alive = false;
      openingRef.current = false;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [active, expired, embedded, credentialVersion, notification, readBounds, resize]);

  useEffect(() => {
    const expire = () => {
      expiredRef.current = true;
      embeddedRef.current = false;
      setExpired(true);
      setEmbedded(false);
    };
    const reset = () => {
      expiredRef.current = false;
      setExpired(false);
      notification.destroy('dacp-login');
      embeddedRef.current = false;
      setEmbedded(false);
      setCredentialVersion(value => value + 1);
    };
    window.addEventListener('rightdata:dacp-credential', reset);
    window.addEventListener('rightdata:dacp-expired', expire);
    return () => {
      window.removeEventListener('rightdata:dacp-credential', reset);
      window.removeEventListener('rightdata:dacp-expired', expire);
    };
  }, [notification]);

  useEffect(() => () => {
    if (!embeddedRef.current) return;
    embeddedRef.current = false;
    if (resizeFrame.current !== undefined) window.cancelAnimationFrame(resizeFrame.current);
    void native('dacp_close').catch(() => {});
  }, []);

  return <div className={`dacp-workspace${active ? ' is-active' : ''}`}>
    <div ref={hostRef} className={`dacp-embed-host${embedded ? ' is-open' : ''}`} aria-label="DACP查询内容区">
      {expired && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="DACP 登录已失效">
        <Button type="primary" onClick={onSettings}>更新 DACP 凭证</Button>
      </Empty>}
    </div>
  </div>;
}
