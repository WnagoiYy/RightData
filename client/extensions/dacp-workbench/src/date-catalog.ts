import {dateValues} from './dates.ts';
import {dateVariableDescriptions} from './date-labels.ts';

export {dateVariableDescriptions};
export const DATE_EXAMPLE_BASE='2026-10-17';

export function dateVariableReference(base=DATE_EXAMPLE_BASE){
  const values=dateValues(base),meanings=dateVariableDescriptions();
  if(Object.keys(values).length!==Object.keys(meanings).length||Object.keys(values).some(name=>!meanings[name]))throw new Error('日期变量说明与替换函数不一致');
  return Object.entries(values).map(([name,value])=>({name,meaning:meanings[name]!,value}));
}

export const DATE_PROMPT_START='【扩展日期变量说明开始】';
export const DATE_PROMPT_END='【扩展日期变量说明结束】';
export const DATE_VARIABLE_PROMPT=[
  DATE_PROMPT_START,
  '仅在用户要求日期变量版、动态日期或保留已有变量时使用本节占位符；用户明确指定固定日期时，不擅自改成变量。输出 SQL 保留 ${变量名} 原样，由扩展在执行前替换，不自行展开为示例日期。变量名区分大小写，只使用下表支持的名称；不支持 ${taskid-1} 等内联表达式。',
  '所有相对日期都相对于有效基准日，优先级为 SQL 中的 /*@taskid=YYYYMMDD*/ 或 -- @taskid=YYYYMMDD 注释 > 日期变量设置中的固定基准日 > 北京时间昨天。下表 2026-10-17 仅为说明用例，不代表当前实际基准日；用户未要求时，不把此示例日期或固定 @taskid 注释写进生成的 SQL。',
  '增减月份/年份采用对应日，目标月份没有该日时取目标月最后一天。例如 2026-03-31 往前一个月为 2026-02-28。所有替换值都是文本，扩展不会自动添加 SQL 引号或类型转换。字符串需加单引号，DATE/TIMESTAMP 字段应明确使用 TO_DATE 等合适转换。时间戳按月筛选优先使用“>= 月初、< 下月初”，避免遗漏月末当天的数据。',
  '注意历史别名的真实含义：today 是基准日加一天，last6month_day / last6monthday 实际往后六个月，first6month_day 不是月初，hh 是空字符串。以本表为准，不根据英文名称猜测。',
  `完整变量清单：基准日 ${DATE_EXAMPLE_BASE}。每行格式：变量 | 含义/格式 | 替换结果（双引号用于标明文本边界，不属于替换值；"" 代表空字符串）。`,
  ...dateVariableReference().map(({name,meaning,value})=>'${'+name+'} | '+meaning+' | '+JSON.stringify(value)),
  'SQL 示例（order_detail 和 create_date 仅为演示表/字段，实际生成时必须使用用户提供的真实名称）：',
  "SELECT * FROM order_detail WHERE create_date >= TO_DATE('${d_taskid}', 'YYYY-MM-DD') AND create_date < TO_DATE('${aftermonth_beginday}', 'YYYY-MM-DD');",
  '以 2026-10-17 为基准，执行前替换为：',
  "SELECT * FROM order_detail WHERE create_date >= TO_DATE('2026-10-01', 'YYYY-MM-DD') AND create_date < TO_DATE('2026-11-01', 'YYYY-MM-DD');",
  DATE_PROMPT_END,
].join('\n');

export function withDateVariablePrompt(prompt:string){
  const start=prompt.indexOf(DATE_PROMPT_START),end=prompt.indexOf(DATE_PROMPT_END,start);
  if(start>=0&&end>=start)return prompt.slice(0,start)+DATE_VARIABLE_PROMPT+prompt.slice(end+DATE_PROMPT_END.length);
  return prompt.trimEnd()+'\n\n'+DATE_VARIABLE_PROMPT;
}
