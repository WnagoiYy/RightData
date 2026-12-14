export function dateVariableDescriptions(){
  const meanings:Record<string,string>={};
  const put=(names:string,meaning:string)=>{for(const name of names.split(' ')){
    if(name in meanings)throw new Error(`重复变量说明 ${name}`);meanings[name]=meaning;
  }};
  put('taskid','基准日，YYYYMMDD');put('taskdate','基准日，YYYY-MM-DD');
  put('taskidyyyymm month_id','基准日所在年月，YYYYMM');put('taskid_yyyymm','基准日所在年月，YYYY-MM');
  put('yyyy','基准日年份，YYYY');put('mm','基准日月份，MM');put('dd','基准日月内日，DD');
  put('days','基准日所在月的总天数');put('weeks','基准日的 ISO 周序号，周一开始，可能属于相邻周历年');put('Monday','基准日所在周的周一，YYYY-MM-DD');
  put('dwd','兼容常量，固定字符串 DWD，不是日期');put('logpath','兼容常量，固定日志路径，不是日期');put('hh','兼容占位符，固定空字符串，不是当前小时');
  put('d_taskid','基准月第一天，YYYY-MM-DD');put('dtaskid','基准月第一天，YYYYMMDD');
  put('taskid_endday','基准月最后一天，YYYY-MM-DD');put('ldtaskid','基准月最后一天，YYYYMMDD');
  put('aftermonth_beginday','基准月的下月第一天，YYYY-MM-DD');put('aftermonthbeginday','基准月的下月第一天，YYYYMMDD');put('aftermonthyyyymm','基准月的下月，YYYYMM');
  for(let i=1;i<=12;i++){
    const prefix=`last${i===1?'':i}month`;
    put(`${prefix}_endday`,`基准月往前 ${i} 个月的月末，YYYY-MM-DD`);
    put(`${prefix}endday`,`基准月往前 ${i} 个月的月末，YYYYMMDD`);
  }
  put('pdtaskid preday','基准日前一天，YYYYMMDD');put('pd_taskid','基准日前一天，YYYY-MM-DD');
  put('pdyyyymm','基准日前一天所在年月，YYYYMM');put('pdyyyy','基准日前一天所在年份，YYYY');
  for(let i=2;i<=8;i++){
    put(`p${i}dtaskid`,`基准日前 ${i} 天，YYYYMMDD`);
    if(i===2||(i>=4&&i<=6))put(`p${i}d_taskid`,`基准日前 ${i} 天，YYYY-MM-DD`);
  }
  put('p2dyyyymm','基准日前两天所在年月，YYYYMM');put('p30d_taskid','基准日前 30 天，YYYYMMDD（名字带下划线，值不带横线）');
  put('ntaskday today','基准日后一天，YYYYMMDD；today 不独立读取系统今天');put('curday','基准日后一天，YYYY-MM-DD');
  put('mtaskday permrateday','基准日往前一个月的对应日，YYYYMMDD');put('m_taskday','基准日往前一个月的对应日，YYYY-MM-DD');
  put('p_taskid','基准日往前一个月所在年月，YYYY-MM');put('pmm','基准日往前一个月的月份，MM');put('lastmonth_year','基准月的上月年份，YYYY');
  for(let i=1;i<=4;i++)put(`${'p'.repeat(i)}taskid`,`基准日往前 ${i} 个月所在年月，YYYYMM`);
  for(const i of [2,3])put(`last${i}month_beginday`,`基准月往前 ${i} 个月的第一天，YYYY-MM-DD`);
  for(const i of [2,3,6])put(`first${i}month_year`,`基准日往前 ${i} 个月所在年份，YYYY`);
  put('p2m_taskid','基准日往前两个月的对应日，YYYY-MM-DD');put('p2m_taskid_day','基准日往前两个月的对应日，YYYYMMDD');
  put('last3month_taskid','基准日往前三个月的对应日，YYYY-MM-DD');put('last5month','基准日往前五个月所在年月，YYYYMM');
  put('last6month_taskid first6month_day','基准日往前六个月的对应日，YYYY-MM-DD；first6month_day 不是月初');
  put('p6month_day','基准日往前六个月的对应日，YYYYMMDD');put('nnntaskid','基准日往后三个月所在年月，YYYYMM');
  put('last6month_day','基准日往后六个月的对应日，YYYY-MM-DD；历史命名虽有 last，实际向后推');
  put('last6monthday','基准日往后六个月的对应日，YYYYMMDD；历史命名虽有 last，实际向后推');
  put('lytaskday ytask_day predrateday','基准日往前一年（12 个月）的对应日，YYYYMMDD');
  put('lytask_day ly_taskday','基准日往前一年（12 个月）的对应日，YYYY-MM-DD');
  put('ytask_mon lytaskid','基准日往前一年所在年月，YYYYMM');put('ly_taskmonth','基准日往前一年所在年月，YYYY-MM');put('pyyyy','基准日往前一年所在年份，YYYY');
  put('l2ytaskday','基准日往前两年（24 个月）所在年月，YYYYMM；不是完整日期');
  put('ply_taskday','先取基准日前一天，再往前一年，YYYY-MM-DD');put('plytaskid','先取基准日前一天，再往前一年所在年月，YYYYMM');
  put('premonthday','先取基准日后一天，再往前一个月，YYYYMMDD');put('preyearday','先取基准日后一天，再往前一年，YYYYMMDD');
  put('q_taskid','基准日所在季度的第一天，YYYY-MM-DD');put('q_taskidyyyymm','基准日所在季度的首月，YYYYMM');put('quarter_num','基准日所在季度序号，1–4');
  put('q_lastdate','基准日所在季度的最后一天，YYYY-MM-DD');put('xjd_firstday','基准日下一季度的第一天，YYYY-MM-DD');
  put('lq_lastdate','基准日上一季度的最后一天，YYYY-MM-DD');put('lq_lastdate_ym','基准日上一季度最后一天所在年月，YYYYMM');put('lq_lastdate_y','基准日上一季度最后一天所在年份，YYYY');
  return meanings;
}
