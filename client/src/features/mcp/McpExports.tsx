import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { isTauri } from '@tauri-apps/api/core';
import { App, Button } from 'antd';
import { api, errorMessage, native } from '../../lib/api';
import { ExcelExportNotice } from '../data/ExcelExportNotice';
import type { DataJob } from '../data/types';

type ExportItem = { generation:number; jobId: string; name: string };
const terminal = new Set(['succeeded','failed','canceled','expired']);

function ExportProgress({ item, onSettled }: { item: ExportItem; onSettled: (jobId: string) => void }) {
  const [job, setJob] = useState<DataJob>();
  const [attempt, setAttempt] = useState(0);
  const { notification } = App.useApp();
  const key = 'mcp-export-' + item.jobId;
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const current = await api.request<DataJob>('/api/v1/jobs/'+encodeURIComponent(item.jobId), {signal:controller.signal});
        if (controller.signal.aborted) return;
        setJob(current);
        if (!terminal.has(current.state)) timer=window.setTimeout(refresh, 850);
      } catch (error) {
        if (!controller.signal.aborted) notification.error({key,title:'导出进度读取失败',description:errorMessage(error),actions:<Button onClick={()=>setAttempt(n=>n+1)}>重试</Button>});
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [item.jobId, attempt, notification, key]);
  const deliveryApi = useMemo(() => ({
    ...api,
    saveFile: async (_name: string, bytes: Uint8Array) => {
      await native('mcp_save_export', { jobId:item.jobId, generation:item.generation, bytes:Array.from(bytes) });
    },
  }), [item.jobId, item.generation]);
  return <ExcelExportNotice api={deliveryApi} name={item.name} fileName={item.name.replace(/[<>:"/\\|?*]/g,'-')+'.xlsx'} job={job} revision={1} noticeKey={key} onBusy={ignoreBusy} onSettled={onSettled} />;
}
function ignoreBusy() {}

export function McpExports() {
  const [items, setItems] = useState<ExportItem[]>([]);
  const sequence = useRef(0);
  const { notification } = App.useApp();
  const pull = useCallback(async (completed?: string) => {
    const request = ++sequence.current;
    try {
      const next = await native<ExportItem[]>('mcp_exports', { completed });
      if (sequence.current === request) setItems(next);
    } catch (error) {
      if (sequence.current === request) notification.error({
        key: 'mcp-export-queue', title: '读取导出队列失败', description: errorMessage(error),
        actions: <Button onClick={() => void pull(completed)}>重试</Button>,
      });
    }
  }, [notification]);
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let stop: (()=>void) | undefined;
    void listen('mcp-export-ready', () => { if (active) void pull(); }).then(unlisten => {
      if (!active) { unlisten(); return; }
      stop = unlisten;
      void pull();
    });
    return () => { active = false; sequence.current++; stop?.(); };
  }, [pull]);
  const first = items[0];
  return first ? <ExportProgress key={first.jobId} item={first} onSettled={pull} /> : null;
}

