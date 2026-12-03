export const permissionNames: Record<string, string> = {
  '*': '实例管理员', 'data.read': '数据查询', 'data.write': '数据写入', 'data.export': '数据导出',
  'schema.manage': '表结构管理', 'sql.execute': 'SQL 执行', 'datasets.manage': '数据库与连接管理',
  'datasets.password': '数据库密码', 'datasets.download': '数据库下载', 'files.read': '文件读取',
  'files.write': '文件管理', 'jobs.read': '任务查看', 'jobs.cancel': '任务取消', 'config.read': '查询定义读取',
  'config.write': '配置管理', 'resources.read': '报表看板查看', 'docs.read': '接口文档',
  'logs.read': '系统日志', 'users.manage': '用户授权', 'system.manage': '系统运维',
};
