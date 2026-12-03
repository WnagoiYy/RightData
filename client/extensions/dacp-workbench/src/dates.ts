// Port of dacp-jdbc-poc/DateVariables.java. All calculations use civil UTC dates;
// the default date alone is determined in Asia/Shanghai.
const DAY = 86400000;
const pad = (n: number, length = 2) => String(n).padStart(length, '0');
function make(y: number, m: number, d: number) {
  const v = new Date(0); v.setUTCFullYear(y, m - 1, d); v.setUTCHours(0, 0, 0, 0); return v;
}
const iso = (d: Date) => `${pad(d.getUTCFullYear(),4)}-${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())}`;
const compact = (d: Date) => iso(d).replaceAll('-', '');
const month = (d: Date) => compact(d).slice(0,6);
const year = (d: Date) => pad(d.getUTCFullYear(),4);
const days = (d: Date, n: number) => new Date(d.getTime() + n * DAY);
function months(d: Date, n: number) {
  const start = make(d.getUTCFullYear(), d.getUTCMonth() + 1 + n, 1);
  const last = make(start.getUTCFullYear(), start.getUTCMonth()+2, 0).getUTCDate();
  return make(start.getUTCFullYear(), start.getUTCMonth()+1, Math.min(d.getUTCDate(),last));
}
export function parseDate(value: string) {
  const s=value.trim();
  const match=/^(\d{4})(?:-?(\d{2})-?(\d{2}))$/.exec(s) || /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(s) || /^(\d{4})-(\d{2})-(\d{2}) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?$/.exec(s);
  if (!match) throw new Error('日期无效，请使用 YYYYMMDD 或 YYYY-MM-DD');
  const y=Number(match[1]),m=Number(match[2]),d=Number(match[3]),date=make(y,m,d);
  if(y<1||y>9999||date.getUTCFullYear()!==y||date.getUTCMonth()+1!==m||date.getUTCDate()!==d) throw new Error('日期不存在');
  return date;
}
export function defaultDate(now=new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
  const get=(type:string)=>parts.find(p=>p.type===type)!.value;
  return iso(days(parseDate(`${get('year')}-${get('month')}-${get('day')}`),-1));
}
export function dateValues(input: string): Record<string,string> {
  const d=parseDate(input), start=make(d.getUTCFullYear(),d.getUTCMonth()+1,1),end=days(months(start,1),-1);
  const yesterday=days(d,-1),tomorrow=days(d,1),lastYear=months(d,-12);
  const quarter=make(d.getUTCFullYear(),Math.floor(d.getUTCMonth()/3)*3+1,1),previousQuarterEnd=days(quarter,-1);
  const v:Record<string,string>={};
  const put=(value:string,names:string)=>names.split(' ').forEach(n=>{if(n in v)throw new Error(`重复变量 ${n}`);v[n]=value;});
  const monday=days(d,-((d.getUTCDay()+6)%7)),thursday=days(monday,3);
  const firstThursday=make(thursday.getUTCFullYear(),1,4);
  const firstMonday=days(firstThursday,-((firstThursday.getUTCDay()+6)%7));
  put(compact(d),'taskid');put(iso(d),'taskdate');put(month(d),'taskidyyyymm month_id');put(iso(d).slice(0,7),'taskid_yyyymm');
  put(year(d),'yyyy');put(pad(d.getUTCMonth()+1),'mm');put(pad(d.getUTCDate()),'dd');put(String(end.getUTCDate()),'days');
  put(String(Math.round((monday.getTime()-firstMonday.getTime())/DAY/7)+1),'weeks');put(iso(monday),'Monday');
  put('DWD','dwd');put('/d2_data1/aiapp/wqs/log','logpath');put('','hh');
  put(iso(start),'d_taskid');put(compact(start),'dtaskid');put(iso(end),'taskid_endday');put(compact(end),'ldtaskid');
  put(iso(months(start,1)),'aftermonth_beginday');put(compact(months(start,1)),'aftermonthbeginday');put(month(months(start,1)),'aftermonthyyyymm');
  for(let i=1;i<=12;i++){const last=days(months(start,-(i-1)),-1),p=`last${i===1?'':i}month`;put(iso(last),`${p}_endday`);put(compact(last),`${p}endday`);}
  put(compact(yesterday),'pdtaskid preday');put(iso(yesterday),'pd_taskid');put(month(yesterday),'pdyyyymm');put(year(yesterday),'pdyyyy');
  for(let i=2;i<=8;i++){put(compact(days(d,-i)),`p${i}dtaskid`);if(i===2||(i>=4&&i<=6))put(iso(days(d,-i)),`p${i}d_taskid`);}
  put(month(days(d,-2)),'p2dyyyymm');put(compact(days(d,-30)),'p30d_taskid');put(compact(tomorrow),'ntaskday today');put(iso(tomorrow),'curday');
  put(compact(months(d,-1)),'mtaskday permrateday');put(iso(months(d,-1)),'m_taskday');put(iso(months(d,-1)).slice(0,7),'p_taskid');
  put(pad(months(d,-1).getUTCMonth()+1),'pmm');put(year(days(start,-1)),'lastmonth_year');
  for(let i=1;i<=4;i++)put(month(months(d,-i)),`${'p'.repeat(i)}taskid`);
  for(const i of [2,3])put(iso(months(start,-i)),`last${i}month_beginday`);
  for(const i of [2,3,6])put(year(months(d,-i)),`first${i}month_year`);
  put(iso(months(d,-2)),'p2m_taskid');put(compact(months(d,-2)),'p2m_taskid_day');put(iso(months(d,-3)),'last3month_taskid');
  put(month(months(d,-5)),'last5month');put(iso(months(d,-6)),'last6month_taskid first6month_day');put(compact(months(d,-6)),'p6month_day');
  put(month(months(d,3)),'nnntaskid');put(iso(months(d,6)),'last6month_day');put(compact(months(d,6)),'last6monthday');
  put(compact(lastYear),'lytaskday ytask_day predrateday');put(iso(lastYear),'lytask_day ly_taskday');put(month(lastYear),'ytask_mon lytaskid');
  put(iso(lastYear).slice(0,7),'ly_taskmonth');put(year(lastYear),'pyyyy');put(month(months(d,-24)),'l2ytaskday');
  put(iso(months(yesterday,-12)),'ply_taskday');put(month(months(yesterday,-12)),'plytaskid');put(compact(months(tomorrow,-1)),'premonthday');put(compact(months(tomorrow,-12)),'preyearday');
  put(iso(quarter),'q_taskid');put(month(quarter),'q_taskidyyyymm');put(String(Math.floor(d.getUTCMonth()/3)+1),'quarter_num');
  put(iso(days(months(quarter,3),-1)),'q_lastdate');put(iso(months(quarter,3)),'xjd_firstday');
  put(iso(previousQuarterEnd),'lq_lastdate');put(month(previousQuarterEnd),'lq_lastdate_ym');put(year(previousQuarterEnd),'lq_lastdate_y');return v;
}
export function commentDate(sql:string):string|undefined {
  let result:string|undefined;
  for(let i=0;i<sql.length;){
    const c=sql[i]!;
    if("'\"`".includes(c)){i++;let closed=false;while(i<sql.length){if(sql[i++]===c){if(sql[i]===c){i++;continue;}closed=true;break;}}if(!closed)throw new Error('SQL 引号未闭合');continue;}
    let comment:string;
    if(sql.startsWith('--',i)){let end=sql.indexOf('\n',i+2);if(end<0)end=sql.length;comment=sql.slice(i+2,end).trim();i=end;}
    else if(sql.startsWith('/*',i)){const end=sql.indexOf('*/',i+2);if(end<0)throw new Error('SQL 注释未闭合');comment=sql.slice(i+2,end).trim();i=end+2;}
    else {i++;continue;}
    if(!/^@taskid/i.test(comment))continue;
    const match=/^@taskid\s*=\s*(.+)$/i.exec(comment);
    if(!match)throw new Error('日期注释格式应为 /*@taskid=20260929*/');
    if(result)throw new Error('一条 SQL 只能指定一个 @taskid 日期注释');result=iso(parseDate(match[1]!));
  }return result;
}
export function expandDates(sql:string,selectedDate='',now=new Date()) {
  const effectiveDate=commentDate(sql)||selectedDate||defaultDate(now),values=dateValues(effectiveDate);
  const expanded=sql.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,(_,name:string)=>{
    if(!(name in values))throw new Error(`未定义日期变量：${name}（区分大小写）`);return values[name]!;
  });
  if(expanded.includes('${'))throw new Error('变量格式应为 ${变量名}，不支持内联表达式');
  return {sql:expanded,date:effectiveDate,values};
}
