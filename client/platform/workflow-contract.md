# 本机流程接口（2026-12-09）

原生命令仍使用 `collector_job_list/save/delete`、`collector_run_start/list`，实现入口为 `crate::workflow`，MCP 无需绕过原生命令。

- `collector_job_list({request?: {scope: "local" | "cloud"}})`：默认 local。item 带 `scope`，云端不参与本机定时器。
- `collector_job_save({input: {id?,name,source?,table?,enabled,flow}})`：仅保存本机。
- `collector_job_transfer({request: {action: "sync"|"download"|"export"|"import", id?, text?}})`：sync 显式上传定义；download 从云端创建新的本机 ID 并默认禁用；export 返回 text；import 创建新 ID（不覆盖原流程，默认禁用）。
- `collector_run_start({request: {jobId, date?: "YYYY-MM-DD"}})`：运行本机流程。返回 `runId,state,rowCount,outputs`；已成功账期返回 `state: "already_succeeded"`。失败记录可从 run_list 查询。
- `collector_run_list({request?: {jobId?}})`：本机持久化日志，含节点状态、错误、账期。
- `collector_run_pause({request:{id}})`：关闭后续调度，当前运行不强杀。

复制粘贴格式：`{"format":"rightdata-workflow","version":1,"job":{"name":"日报","source":"","table":"","enabled":false,"flow":{...}}}`。兼容直接传 `{name,flow}`。不包含运行记录或凭据。

图结构继续使用 `{flowVersion:1,nodes:[{id,type:"workflow",position:{x,y},data:{kind,label,config:{}}}],edges:[{id,source,target}],schedule,writeMode:"append",uploadPolicy:"manual"}`。必须恰有一个 start/end，只执行从 start 可达且能到 end 的节点；允许分支汇合，按拓扑顺序执行。未连接节点不执行。

重试调度：
```json
{"enabled":true,"mode":"daily-until-success","startAt":"09:00","endAt":"23:00","intervalMinutes":60,"timezone":"Asia/Shanghai","dateOffsetDays":-1}
```
当天首次到达时点执行，失败/缺数到下一时点继续；同一时点不重复触发；全部节点成功才停止当天任务。重启恢复运行记录，入库事务凭据按本机 flow ID + 账期 + 节点 ID 固定，不随运行 ID 变化。修改已成功账期如需重新入库，须显式复制为新流程并审查写入策略。

节点配置：

| kind | config |
|---|---|
| start/end | `{}`；start 输出 taskid(YYYYMMDD)、taskdate(YYYY-MM-DD)、runDate |
| source | 节点配置 SQL 和可选上限 limit。连接名、模式、环境、运行环境、团队及队列统一读取 flow.dacp，账期由本次流程提供。 |
| condition | mode=gate 时判断上游第一行或 Python 输出对象的 field，op 与 value 匹配才继续。mode=filter 时输出匹配行。 |
| python | 使用系统 Python，inputs 定义具名参数，outputs 定义返回字典的键及类型。skipTest 可跳过有副作用的脚本。 |
| system-source | connectionId 指定已登记且可读的数据库连接。mode 为 table 时按 table 分页读取，为 sql 时执行 sql 指定的受控 SELECT。输出 columns、rows、rowCount。 |
| spreadsheet-source | path 指定 XLS 或 XLSX 文件，可选 sheet 和 headerRow（从 1 开始）。 |
| text-source | path 指定 CSV、TSV 或 TXT，可选 delimiter、encoding、header、quoted、trimWhitespace。 |
| json-source | path 指定 JSON 文件，jsonPath 可选择嵌套字段。对象输出一行，数组按元素输出，非对象元素使用 value 列。 |

文件名支持通配符及账期变量。文件节点输出 files、columns、rows、rowCount，pathsOnly 为 true 时仅列出文件。

| 节点 | 配置 |
|---|---|
| sql | `{databasePath:"绝对路径",databaseType:"sqlite"或"duckdb",sql,parameters?:[]}`；输出 rows/columns |
| write | 业务库 `{datasetId:"已登记的数据集ID",table,mode:"append"或"replace"}`，使用业务库上传事务接口：稳定批次键含流程/账期/节点/数据集/表，chunks 带 offset，commit 带 expectedRows 并校验提交行数。已提交批次直接返回且不重复写入。本机库使用 `{databasePath:"绝对路径",databaseType:"sqlite"或"duckdb",table,rows,mode:"append"或"replace"或"upsert",keys?:["账期","渠道","city_id"],createTable?:true}`，数据与幂等记录在同一事务提交 |
| excel | `{templatePath:"绝对路径.xlsx",outputPath:"绝对路径/${taskid}.xlsx",bindings:[{sheet:"看板",cell:"B3",value:"{{query.rows.0.总量}}"}]}`；保留模板其他部件，不覆盖模板，输出 path |
| comment | 不执行 |

引用采用 `{{节点ID.输出名.数组下标.字段}}`，保留对象/数组类型；无法解析则失败。字符串路径/SQL 中 `${...}` 使用同一账期展开。Python 输入也可为 JSON 常量。

业务库写入也支持 `datasetName`。未提供 `datasetId` 时，在当前账号可访问的数据集中按登记名称精确匹配；不存在或同名多项均拒绝执行，不能随机选择数据库。跨机器分享的流程可仅保留登记名称。

Cron 使用五段（分、时、日、月、周），北京时间，支持通配符、间隔、范围和指定值；星期日可写 0 或 7。历史账期补跑的成功记录不会阻止当前目标账期的定时执行。

运行依赖：Python 使用系统设置（未配置时 python）；SQLite/CSV/JSON/Excel 模板无第三方包，DuckDB 文件需对应 Python 环境安装 duckdb。产品日报示例的 Python 节点复用参考项目的 DuckDB CLI，在独立目录执行；Python 需可运行该项目脚本。应用关闭或账号退出时不执行定时任务，下次启动并登录后恢复。

本机 `workflows.journal` 兼容原有逐行全量快照，新记录使用 `journal_version: 2` 增量格式；只追加变化的流程和运行记录，文件达到 4 MiB 且至少为最近快照两倍时合并为一份完整快照。保留全部运行历史，不按数量截断。写入 fsync，未完成的末行忽略并在下次写入前截断；合并先同步临时文件再原子替换，Windows 不先删除旧文件。缓存按路径、文件长度、修改时间校验，未变化时不重新反序列化历史。旧版本程序不支持新增量格式，不应降级写入该日志。
