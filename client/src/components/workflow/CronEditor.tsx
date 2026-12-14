import { useState } from 'react';
import { Button, Input, InputNumber, Popover, Radio, Select, Tabs } from 'antd';

const fields = [
  { name: '分钟', min: 0, max: 59 }, { name: '小时', min: 0, max: 23 },
  { name: '日', min: 1, max: 31 }, { name: '月', min: 1, max: 12 }, { name: '周', min: 0, max: 6 },
];
const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

export function validCron(expression: string) {
  const parts = expression.trim().split(/\s+/);
  return parts.length === 5 && parts.every((part, i) => part.split(',').every(value => {
    const { min, max } = fields[i];
    const upper = i === 4 ? 7 : max;
    if (value === '*') return true;
    if (/^\*\/\d+$/.test(value)) return +value.slice(2) > 0 && +value.slice(2) <= upper - min + 1;
    if (/^\d+$/.test(value)) return +value >= min && +value <= upper;
    const range = value.match(/^(\d+)-(\d+)$/);
    return !!range && +range[1] >= min && +range[2] <= upper && +range[1] <= +range[2];
  }));
}

export function nextCronRuns(expression: string, now = Date.now()): number[] {
  if (!validCron(expression)) return [];
  const parts = expression.trim().split(/\s+/);
  const sets = parts.map((part, index) => {
    const { min, max } = fields[index];
    const result = new Set<number>();
    for (const item of part.split(',')) {
      if (item === '*' || item.startsWith('*/')) {
        for (let n = min; n <= max; n += item === '*' ? 1 : +item.slice(2)) result.add(n);
      } else if (item.includes('-')) {
        const [start, end] = item.split('-').map(Number);
        for (let n = start; n <= end; n++) result.add(index === 4 && n === 7 ? 0 : n);
      } else result.add(index === 4 && +item === 7 ? 0 : +item);
    }
    return result;
  });
  const offset = 8 * 3600_000;
  const day = new Date(now + offset);
  day.setUTCHours(0, 0, 0, 0);
  const dates: number[] = [];
  for (let index = 0; index < 366 * 32; index++, day.setUTCDate(day.getUTCDate() + 1)) {
    if (!sets[3].has(day.getUTCMonth() + 1)) continue;
    const dom = sets[2].has(day.getUTCDate()), dow = sets[4].has(day.getUTCDay());
    if (!(parts[2] !== '*' && parts[4] !== '*' ? dom || dow : dom && dow)) continue;
    for (const hour of [...sets[1]].sort((a, b) => a - b)) for (const minute of [...sets[0]].sort((a, b) => a - b)) {
      const date = day.getTime() - offset + hour * 3600_000 + minute * 60_000;
      if (date > now) dates.push(date);
      if (dates.length === 5) return dates;
    }
  }
  return dates;
}

export default function CronEditor({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [tab, setTab] = useState('0');
  const [upcoming, setUpcoming] = useState<number[]>([]);
  const parts = value.trim().split(/\s+/);
  const index = Number(tab);
  const field = fields[index];
  const current = parts.length === 5 ? parts[index] : '*';
  const mode = current === '*' ? 'every' : current.startsWith('*/') ? 'step' : current.includes('-') ? 'range' : 'values';
  const update = (next: string) => { const nextParts = parts.length === 5 ? [...parts] : ['*', '*', '*', '*', '*']; nextParts[index] = next; onChange(nextParts.join(' ')); };
  const range = current.split('-').map(Number);
  return <div className="cron-editor">
    <Tabs size="small" activeKey={tab} onChange={setTab} items={fields.map((item, i) => ({ key: String(i), label: item.name }))} />
    <Radio.Group aria-label={`${field.name}规则`} value={mode} onChange={event => update(({ every: '*', step: '*/1', range: `${field.min}-${field.max}`, values: String(field.min) } as Record<string, string>)[event.target.value])}>
      <Radio value="every">每{field.name}</Radio><Radio value="step">间隔</Radio><Radio value="range">范围</Radio><Radio value="values">指定</Radio>
    </Radio.Group>
    {mode === 'step' && <label className="workflow-field"><span>间隔{field.name}数</span><InputNumber min={1} max={field.max - field.min + 1} value={Number(current.slice(2))} onChange={step => update(`*/${step || 1}`)} /></label>}
    {mode === 'range' && <div className="workflow-field-grid"><label className="workflow-field"><span>起始{field.name}</span><InputNumber min={field.min} max={field.max} value={range[0]} onChange={start => update(`${start ?? field.min}-${Math.max(start ?? field.min, range[1])}`)} /></label><label className="workflow-field"><span>结束{field.name}</span><InputNumber min={range[0]} max={field.max} value={range[1]} onChange={end => update(`${range[0]}-${end ?? field.max}`)} /></label></div>}
    {mode === 'values' && <label className="workflow-field"><span>指定{field.name}</span><Select mode="multiple" aria-label={`指定${field.name}`} value={current.split(',').map(Number)} options={Array.from({ length: field.max - field.min + 1 }, (_, i) => ({ value: field.min + i, label: index === 4 ? weekdays[field.min + i] : String(field.min + i) }))} onChange={values => update(values.length ? values.sort((a, b) => a - b).join(',') : '*')} /></label>}
    <label className="workflow-field"><span title="分 时 日 月 周；北京时间，精度为分钟">Cron 表达式</span><Input aria-label="Cron 表达式" value={value} status={validCron(value) ? undefined : 'error'} onChange={event => onChange(event.target.value)} /></label>
    {!validCron(value) && <span role="alert">请输入有效的五段 Cron 表达式</span>}
    <Popover trigger="click" title="最近 5 次运行时间 · 北京时间" content={upcoming.length ? upcoming.map(date => <div key={date}>{new Date(date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}</div>) : '没有匹配时间'}><Button size="small" type="link" disabled={!validCron(value)} onClick={() => setUpcoming(nextCronRuns(value))}>查看运行时间</Button></Popover>
  </div>;
}
