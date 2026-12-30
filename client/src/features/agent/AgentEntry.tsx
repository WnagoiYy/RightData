import { lazy, Suspense, useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Button, Tooltip } from 'antd';
import { RobotOutlined } from '@ant-design/icons';
import type { AgentPanelProps } from './AgentPanel';
import './agent.css';

const loadPanel = () => import('./AgentPanel');
const AgentPanel = lazy(loadPanel);
const warmPanel = () => { void loadPanel().catch(() => {}); };

export default function AgentEntry({ launchTarget: header, hideLauncher, ...props }: AgentPanelProps & { hideLauncher: boolean; launchTarget: HTMLSpanElement | null }) {
  // After the first open, keep the conversation and any running tool call mounted.
  const [visibility, setVisibility] = useState<'initial' | 'open' | 'minimized'>('initial');
  useEffect(() => {
    if (hideLauncher || props.route !== 'development') return;
    const open = () => setVisibility('open');
    window.addEventListener('rd-script-assistant', open);
    return () => window.removeEventListener('rd-script-assistant', open);
  }, [hideLauncher, props.route]);
  const button = <Tooltip title="打开 AI 助手"><Button className="rd-agent-launch" type="text"
    shape="circle" icon={<RobotOutlined />} aria-label="打开 AI 助手"
    onMouseEnter={warmPanel} onFocus={warmPanel} loading={visibility === 'open'} onClick={() => setVisibility('open')} /></Tooltip>;
  const launcher = !hideLauncher && header ? createPortal(button, header) : null;
  if (visibility === 'initial') return launcher;
  return <>
    {visibility === 'minimized' && launcher}
    <Suspense fallback={launcher}><AgentPanel {...props} open={!hideLauncher && visibility === 'open'} onClose={() => setVisibility('minimized')} /></Suspense>
  </>;
}
