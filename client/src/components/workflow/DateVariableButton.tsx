import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Button, Empty, Input, Popover } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { dateVariableDescriptions } from '../../../extensions/dacp-workbench/src/date-labels';

const common = [
  'taskid', 'taskdate', 'pdtaskid', 'pd_taskid', 'taskidyyyymm',
  'd_taskid', 'taskid_endday', 'yyyy', 'mm', 'dd',
];
const meanings = dateVariableDescriptions();
const keys = [...new Set([...common, ...Object.keys(meanings)])].filter(key => meanings[key] && !['logpath','dwd','hh'].includes(key));
const token = (key: string) => '${' + key + '}';

function DateOptions({ onPick }: { onPick: (key: string) => void }) {
  const [query, setQuery] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase().replace(/[\s${}]/g, '');
    if (!term) return keys;
    const matches = keys.filter(key => key.toLowerCase().includes(term) || meanings[key].replace(/\s/g, '').toLowerCase().includes(term));
    return matches.sort((a, b) => Number(b.toLowerCase() === term) - Number(a.toLowerCase() === term));
  }, [query]);
  const navigate = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const options = list.current?.querySelectorAll('button');
    if (!options?.length) return;
    event.preventDefault();
    const active = Array.prototype.indexOf.call(options, document.activeElement);
    const next = event.key === 'ArrowDown' ? active + 1 : active > 0 ? active - 1 : options.length - 1;
    options[next % options.length].focus();
  };
  return <div className="workflow-date-picker" onKeyDown={navigate}>
    <Input size="small" autoFocus prefix={<SearchOutlined />} allowClear aria-label="搜索日期变量" placeholder="变量名或含义"
      value={query} onChange={event => { setQuery(event.target.value); list.current?.scrollTo(0,0); }}
      onPressEnter={event => {
        if (event.nativeEvent.isComposing || !filtered[0]) return;
        // The editor regains focus during selection. Consume Enter before
        // the browser inserts a newline into its newly focused text area.
        event.preventDefault();
        event.stopPropagation();
        onPick(filtered[0]);
      }} />
    <div ref={list} className="workflow-date-list">
      {filtered.map(key => <button type="button" key={key} className="workflow-date-option"
        title={meanings[key]} onClick={() => onPick(key)}>
        <span>{meanings[key].replace(/基准日/g, '账期').replace(/基准月/g, '账期月')}</span><code>{token(key)}</code>
      </button>)}
      {!filtered.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到日期变量" />}
    </div>
  </div>;
}

export default function DateVariableButton({ label, onInsert }: { label: string; onInsert: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  return <Popover trigger="click" placement="bottomRight" open={open} onOpenChange={setOpen}
    destroyOnHidden content={<DateOptions onPick={key => { setOpen(false); onInsert(token(key)); }} />}>
    <Button type="link" size="small" aria-expanded={open} aria-label={'插入' + label + '日期变量'}>日期变量</Button>
  </Popover>;
}
