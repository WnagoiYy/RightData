from urllib.parse import quote

def main(ctx):
    env = ctx['env']
    if not env.get('REPORT_URL') or not env.get('REPORT_TOKEN'):
        raise ValueError('请在系统设置中配置并在脚本中选择 REPORT_URL 和 REPORT_TOKEN')
    base = env['REPORT_URL'].rstrip('/')
    options = {
        'headers': {'Authorization': 'Bearer ' + env['REPORT_TOKEN']},
        'caPem': env.get('REPORT_CA_PEM'),  # 使用系统信任的证书时可以不选
    }
    report_id = '8892619'
    reports = http.get(base + '/api/reports', options)
    if not any(str(r['id']) == report_id and r['status'] == 'ok' for r in reports):
        raise ValueError('报表不存在或未授权')
    job = http.post(base + '/api/reports/export', {
        'id': report_id, 'mode': 'day', 'day': ctx['taskdate'], 'cycle': '日', 'format': 'xlsx'
    }, options)['job']
    if not job:
        raise ValueError('未返回任务编号')
    for _ in range(150):
        sleep(2000)
        jobs = http.get(base + '/api/reports/jobs', options)
        item = next((r for r in jobs if r['id'] == job), {})
        if item.get('status') == 'failed':
            raise ValueError(item.get('err') or '导出失败')
        if item.get('status') == 'done':
            result = http.xlsx(base + '/api/reports/download?id=' + quote(job), options)
            if len(result['rows']) != int(item['rows']):
                raise ValueError('下载行数与任务不一致')
            return result
    raise TimeoutError('等待导出超时')
