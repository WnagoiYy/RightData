function main(ctx) {
  if (!ctx.env.REPORT_URL || !ctx.env.REPORT_TOKEN)
    throw Error('请在系统设置中配置并在脚本中选择 REPORT_URL 和 REPORT_TOKEN');
  const base = ctx.env.REPORT_URL.replace(/\/+$/, '');
  const options = {
    headers: { Authorization: 'Bearer ' + ctx.env.REPORT_TOKEN },
    caPem: ctx.env.REPORT_CA_PEM, // 使用系统信任的证书时可以不选
  };
  const id = '8892619';
  const reports = http.get(base + '/api/reports', options);
  if (!reports.some(r => String(r.id) === id && r.status === 'ok'))
    throw Error('报表不存在或未授权');
  const { job } = http.post(base + '/api/reports/export',
    { id, mode: 'day', day: ctx.taskdate, cycle: '日', format: 'xlsx' }, options);
  if (!job) throw Error('未返回任务编号');
  for (let i = 0; i < 150; i++) {
    sleep(2000);
    const item = http.get(base + '/api/reports/jobs', options).find(r => r.id === job);
    if (item?.status === 'failed') throw Error(item.err || '导出失败');
    if (item?.status === 'done') {
      const result = http.xlsx(base + '/api/reports/download?id=' + encodeURIComponent(job), options);
      if (result.rows.length !== Number(item.rows)) throw Error('下载行数与任务不一致');
      return result;
    }
  }
  throw Error('等待导出超时');
}
