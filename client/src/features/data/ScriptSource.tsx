import { useEffect, useRef, useState } from 'react';
import { App, Button, Dropdown, Select, Space, Tooltip } from 'antd';
import { PlayCircleOutlined, RobotOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { native, errorMessage } from '../../lib/api';
import { useAgentPage } from '../agent/page-actions';
import SqlEditor from './SqlEditor';
import reportJs from './examples/report.js?raw';
import reportPy from './examples/report.py?raw';

type Language = 'javascript' | 'python';
export type ScriptConfig = { language?: Language; script?: string; variables?: string[] };

const examples = {
  dates: {
    label: '账期变量',
    javascript: `function main(ctx) {
  // ctx.env.KEY 读取已选择的环境变量
  return [{ 账期: ctx.taskid, 日期: ctx.taskdate, 月份: ctx.month_id,
            月初: ctx.d_taskid, 月末: ctx.taskid_endday }];
}`,
    python: `def main(ctx):
    # ctx['env']['KEY'] 读取已选择的环境变量
    return [{'账期': ctx['taskid'], '日期': ctx['taskdate'], '月份': ctx['month_id'],
             '月初': ctx['d_taskid'], '月末': ctx['taskid_endday']}]`,
  },
  json: {
    label: 'HTTP 查询 JSON',
    javascript: `function main(ctx) {
  const data = http.get(ctx.env.API_URL + '?date=' + ctx.taskdate, {
    headers: { Authorization: 'Bearer ' + ctx.env.API_TOKEN }
  });
  return data.rows;
}`,
    python: `def main(ctx):
    env = ctx['env']
    data = http.get(env['API_URL'] + '?date=' + ctx['taskdate'], {
        'headers': {'Authorization': 'Bearer ' + env['API_TOKEN']}
    })
    return data['rows']`,
  },
  csv: {
    label: '下载 CSV',
    javascript: `function main(ctx) {
  const text = http.download(ctx.env.CSV_URL);
  return csv.parse(text);
}`,
    python: `def main(ctx):
    text = http.download(ctx['env']['CSV_URL'])
    return csv.parse(text)`,
  },
  report: { label: '报表服务 · 异步导出 XLSX', javascript: reportJs, python: reportPy },
};
export const defaultScript = { language: 'javascript', script: examples.dates.javascript, variables: [] } as const satisfies ScriptConfig;

export default function ScriptSource({ source, change, busy, test, agentAllowed, date }: {
  date: string; source: ScriptConfig; change: (config: ScriptConfig) => void; busy: string; test: () => void; agentAllowed?: boolean;
}) {
  const { modal, notification } = App.useApp();
  const [names, setNames] = useState<string[]>([]);
  const { language = 'javascript', script = '', variables = [] } = source;
  const insert = useRef<((text: string) => void) | undefined>(undefined);
  const [dates, setDates] = useState<Record<string, string>>({});
  useEffect(() => {
    let active = true;
    setDates({});
    void native<Record<string, string>>('development_command', { request: { action: 'script_dates', date } })
      .then(data => { if (active) setDates(data); })
      .catch(error => { if (active) notification.error({ title: '读取账期失败', description: errorMessage(error) }); });
    return () => { active = false; };
  }, [date, notification]);
  useAgentPage('development', { snapshot: () => ({ sourceType: 'script', language, variables, dates }) });
  useEffect(() => {
    let active = true;
    void native<string[]>('app_environment_list').then(items => {
      if (active) setNames(items);
    }).catch(error => {
      if (active) notification.error({ title: '读取环境变量失败', description: errorMessage(error), placement: 'bottomRight' });
    });
    return () => { active = false; };
  }, [notification]);
  const current = Object.values(examples).find(item => item[language].trim() === script.trim());
  const replace = (next: Language, example: typeof examples[keyof typeof examples]) => {
    const apply = () => change({ language: next, script: example[next] });
    if (script.trim() && !current) modal.confirm({
      centered: true, title: '替换当前脚本？', content: '当前脚本内容将被示例覆盖。', okText: '替换', onOk: apply,
    });
    else apply();
  };
  return <>
    <Space wrap size={8}>
      <Select aria-label="脚本语言" style={{ width: 144 }} value={language}
        options={[{ value: 'javascript', label: 'QuickJS' }, { value: 'python', label: '本机 Python' }]}
        onChange={next => replace(next, current ?? examples.dates)} />
      <Select mode="multiple" allowClear showSearch maxTagCount="responsive" style={{ width: 210 }}
        aria-label="环境变量" placeholder="选择环境变量" value={variables}
        options={names.map(value => ({ value }))} onChange={variables => change({ variables })} />
      <Select aria-label="插入账期变量" placeholder="账期变量" showSearch value={null} style={{ width: 110 }}
        popupMatchSelectWidth={310} options={Object.entries(dates).map(([value, day]) => ({ value, label: value + ' · ' + day }))}
        onSelect={name => insert.current?.("ctx['" + name + "']")} />
      <Dropdown trigger={['click']} menu={{
        items: Object.entries(examples).map(([key, item]) => ({ key, label: item.label })),
        onClick: ({ key }) => replace(language, examples[key as keyof typeof examples]),
      }}><Button>示例</Button></Dropdown>
      {agentAllowed && <Button icon={<RobotOutlined />} onClick={() => window.dispatchEvent(new Event('rd-script-assistant'))}>AI 生成</Button>}
      <Tooltip title="系统设置中配置变量和 Python 路径。脚本可读取所选变量并发起网络请求，本机 Python 还可访问本地文件。只运行可信脚本。">
        <InfoCircleOutlined aria-label="脚本权限" tabIndex={0} />
      </Tooltip>
    </Space>
    <div className="dev-sql">
      <Space className="dev-test"><Tooltip title="测试脚本">
        <Button size="small" aria-label="测试脚本" icon={<PlayCircleOutlined />} onClick={test}
          loading={busy === 'preview'} disabled={!!busy && busy !== 'preview'} />
      </Tooltip></Space>
      <SqlEditor insertRef={insert} key={language} language={language} wordWrap="off" label="采集脚本编辑器"
        value={script} onChange={script => change({ script })} onExecute={() => { if (!busy) test(); }} />
    </div>
  </>;
}
