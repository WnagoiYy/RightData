import { resourceLabel } from '../../lib/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { App, Button, Empty, Spin } from 'antd';
import { AppstoreOutlined, DatabaseOutlined, DesktopOutlined, FileTextOutlined, LockOutlined, NotificationOutlined, ReloadOutlined, TeamOutlined } from '@ant-design/icons';
import type { Api } from '../../lib/api';
import type { DynamicMenu } from '../../lib/navigation';
import { usePageVisible } from '../../lib/page-visibility';
import { Failure } from '../../components/Feedback';
import './overview.css';

const metrics = [
  ['connections', '数据连接', DatabaseOutlined], ['reports', '数据报表', FileTextOutlined],
  ['users', '用户', TeamOutlined], ['dashboards', '看板', AppstoreOutlined],
  ['bulletins', '通报', NotificationOutlined], ['screens', '大屏', DesktopOutlined],
] as const;
const types = {
  report: ['报表', FileTextOutlined], dashboard: ['看板', AppstoreOutlined],
  h5: ['通报', NotificationOutlined], screen: ['大屏', DesktopOutlined],
} as const;
type Day = { date: string; users: number; reports: number };
type Release = { resourceCode?: string; kind: keyof typeof types; name: string; publishedAt: string; menuId?: string; screenId?: string };
type Snapshot = { counts: Record<typeof metrics[number][0], number>; days: Day[]; items: Release[] };
type Props = { api: Api; menus: DynamicMenu[]; preparePage: (route: string) => void; reserveAssistantSpace?: boolean; navigate: (route: string) => void; openScreen: (id: string) => void };

function Trend({ days, metric }: { days: Day[]; metric: 'users' | 'reports' }) {
  const ref = useRef<HTMLDivElement>(null);
  const gradient = useId();
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) setSize({ width, height });
    });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  const bar = metric === 'reports';
  const highest = Math.max(1, ...days.map(day => day[metric]));
  const divisions = Math.min(8, Math.max(3, Math.floor((size.height - 50) / 24)));
  const unit = Math.pow(10, Math.floor(Math.log10(highest / divisions)));
  const step = Math.max(1, ([1, 2, 5, 10].find(n => n * unit >= highest / divisions) ?? 10) * unit);
  const ticks = Math.max(2, Math.ceil(highest * 1.05 / step));
  const left = 16 + String(ticks * step).length * 7;
  const bottom = size.height - 28;
  const width = size.width - left - 18;
  const y = (value: number) => bottom - (bottom - 22) * value / (step * ticks);
  const x = (i: number) => left + width * (i + 0.5) / 7;
  const points = days.map((d, i) => `${x(i)},${y(d[metric])}`).join(' ');
  const barWidth = Math.min(52, width / 11);
  return <div className="ov-plot" ref={ref}>
    {width > 0 && bottom > 22 && days.length > 0 && <svg width="100%" height="100%" role="img" aria-label={days.map(day => day.date + ' ' + day[metric]).join('，')}>
      {Array.from({ length: ticks + 1 }, (_, i) => <g key={i}>
        <line x1={left} x2={left + width} y1={y(i * step)} y2={y(i * step)} stroke="#e6edf8" />
        <text x={left - 9} y={y(i * step) + 4} textAnchor="end">{i * step}</text>
      </g>)}
      {!bar && <>
        <defs><linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".15" /><stop offset="1" stopColor="currentColor" stopOpacity=".015" />
        </linearGradient></defs>
        <polygon points={`${x(0)},${bottom} ${points} ${x(days.length - 1)},${bottom}`} fill={`url(#${gradient})`} />
        <polyline points={points} stroke="currentColor" strokeLinejoin="round" strokeWidth="2.5" fill="none" />
      </>}
      {days.map((day, i) => {
        const value = day[metric], top = y(value);
        const radius = Math.min(4, (bottom - top) / 2);
        return <g key={day.date} transform={`translate(${x(i)} 0)`} textAnchor="middle">
          <title>{day.date}　{value}</title>
          {bar ? <path fill="currentColor" d={`M${-barWidth / 2} ${bottom}V${top + radius}q0 ${-radius} ${radius} ${-radius}h${barWidth - 2 * radius}q${radius} 0 ${radius} ${radius}V${bottom}Z`} />
            : <circle cy={top} r="4" fill="currentColor" stroke="white" strokeWidth="1.5" />}
          <text y={top - 10} className="ov-value">{value}</text>
          <text y={bottom + 20}>{day.date.slice(5)}</text>
        </g>;
      })}
    </svg>}
  </div>;
}

export function Overview({ api, menus, navigate, preparePage, openScreen, reserveAssistantSpace }: Props) {
  const { message } = App.useApp();
  const visible = usePageVisible();
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const reload = () => setRevision(value => value + 1);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const { signal } = controller;
    queueMicrotask(async () => {
      if (signal.aborted) return;
      setLoading(true);
      try {
        const next = await api.request<Snapshot>('/api/v1/overview', { signal });
        if (!signal.aborted) { setData(next); setError(undefined); }
      } catch (cause) {
        if (!signal.aborted) { setData(undefined); setError(cause); }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    });
    return () => controller.abort();
  }, [api, menus, visible, revision]);

  async function open(item: Release) {
    if (item.screenId) return openScreen(item.screenId);
    const menuId = item.menuId;
    if (!menuId) return;
    if (!menus.some(menu => menu.id === menuId)) { message.info('当前登录菜单中没有此资源，请重新登录后查看'); return; }
    navigate('resource:' + menuId);
  }

  return <div className="workspace-stack overview-workspace" data-assistant={reserveAssistantSpace}>
    <Failure error={error} retry={reload} />
    <div className="ov-metrics">{metrics.map(([key, label, Icon]) =>
      <div key={key} className="ov-card ov-stat"><Icon /><div>{label}<strong>{data?.counts[key]?.toLocaleString('zh-CN') ?? '—'}</strong></div></div>)}
    </div>
    <div className="ov-body">
      {(['users', 'reports'] as const).map(metric => {
        const title = metric === 'users' ? '最近七天访问用户数' : '最近七天访问报表次数';
        return <section key={metric} className="ov-card ov-chart">
          <h2>{title}<Button size="small" aria-label={'刷新' + title} icon={<ReloadOutlined />} disabled={loading} onClick={reload} /></h2>
          <Trend days={data?.days ?? []} metric={metric} />
        </section>;
      })}
      <section className="ov-card ov-news">
        <h2>上新</h2>
        <div className="ov-scroll">
          {data?.items.length ? <table aria-label="上新">
            <thead><tr><th>类型</th><th>名称</th><th>上线时间</th></tr></thead>
            <tbody>{data.items.map((item, i) => {
              const [type, Icon] = types[item.kind];
              const { menuId, screenId } = item;
              const name = resourceLabel(item);
              const prepare = () => preparePage(screenId ? 'screens' : 'resource:' + menuId);
              return <tr key={i}>
                <td><Icon />{type}</td>
                <td>{menuId || screenId
                  ? <button type="button" title={name} onMouseEnter={prepare} onFocus={prepare} onClick={() => void open(item)}>{name}</button>
                  : <span className="ov-locked" title={name + '（无访问权限）'}><span>{name}</span><LockOutlined aria-label="无访问权限" /></span>}</td>
                <td><time dateTime={item.publishedAt}>{item.publishedAt.slice(0, 16).replace('T', ' ')}</time></td>
              </tr>;
            })}</tbody>
          </table> : loading ? <Spin /> : !error && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无上新" />}
        </div>
      </section>
    </div>
  </div>;
}
