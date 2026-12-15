# dacp 后端部署

- 主机：`dacp-internal` SSH 配置指向 dacp；内网服务为 `http://192.168.3.123:8003`，监听 `0.0.0.0:8003`。
- 根目录：`C:\ProgramData\RightDataServer`。`data` 独立于版本目录，首次启动时初始化数据目录。
- `config.json` 是部署时生成的 GoFrame 配置入口，和版本 ZIP 分离；监听地址、数据目录与凭据由启动脚本注入。
- `RightData-Server` 计划任务以 SYSTEM 身份开机启动；凭据、数据及部署脚本仅 SYSTEM 和本机管理员可读写。
- `credentials.json` 保存初始管理员账号、密码和保护主密钥。不得上传 GitHub；完整恢复时必须保留该文件。服务日志不包含密码。
- Windows 防火墙允许本地子网访问 TCP 8003；文档 Cookie 保持 Secure，桌面业务使用 Bearer Token。

GitHub 发布工作流在 `v*` 标签上执行后端 Go 测试、前端和 Rust 测试，生成三个客户端包及 Windows x64、Linux x64、Linux ARM64 服务端包，全部成功才发布。后端包带离线 DuckDB 扩展、SHA-256 与 Minisign 签名。Windows 包附带所需 MinGW DLL。Linux x64 的安装、依赖和备份说明见 [Linux 部署](linux/README.md)，ARM64 包沿用下文的手机部署结构。

dacp 不直接访问 GitHub。先在联网机器取得同一次 Release 中的后端 ZIP 和 `latest-server-windows-x64.json`，再执行：

```powershell
./deploy/server/deploy-ssh.ps1 -PackageDirectory ./test/artifacts/release-0.1.3
```

部署脚本通过 SSH/SCP 传输，dacp 使用预置公钥验证包、版本和签名，然后停止旧进程、备份静止数据、启动新版本并验证服务名称、API 版本和就绪状态。健康检查失败时保留失败数据并恢复旧版本和备份。相同或更低版本不会重装。备份保留在 `backups`，由管理员按保留策略清理。

本方案的 GitHub 构建发布自动执行；向私网 dacp 的部署需要从可 SSH 访问的机器运行上述命令，不依赖常驻代理或公网入站端口。

正式客户端首次启动默认 `https://192.168.3.30:8003`，debug 测试构建默认 `127.0.0.1:8003`。正式版仅在内置地址变化时统一切换一次，此后保留用户手动设置，直到下一次内置地址变化。

## iQOO U5x（Termux / PRoot Debian）

在 Windows 项目目录运行 `./deploy/server/deploy-u5x.ps1`。脚本通过 Docker 交叉编译当前服务端源码，生成含 DuckDB 2.0.1 离线 `httpfs` 的 Linux ARM64 包。加 `-BuildOnly` 可只构建，产物位于 `test/artifacts/release`。

部署通过 `~/.ssh/rightdata_u5x_config` 中的 `rightdata-u5x-easytier` 别名走 SSH/SCP。脚本验证包的架构和 SHA-256，备份旧发布和启动脚本到手机的 `~/rightdata-mobile/backups/<部署标识>`，沿用 `rightdata-debian` 和现有 `launch.sh` 启动服务。手机本机健康检查失败时，脚本恢复上一份发布。启动日志留在该备份目录。

RightData 客户端连接 `https://192.168.3.30:8003`，节点发现沿用原地址。Windows 部署脚本通过 `https://10.231.1.3:8003/api/probe` 验证 EasyTier 路径。Wi-Fi 访问使用同一局域网内使用 curl --cacert client/platform/rightdata-ca.crt 验证 `https://192.168.3.30:8003/api/probe` 验证。


## 手机 HTTPS

常规发布先执行 `prepare-https.ps1`，核对设备私有 CA 与客户端公钥证书。签发密钥仅保存在手机 `~/rightdata-mobile/tls/issuer.key`，不要上传。8003 仅接受 HTTPS，业务进程监听 127.0.0.1:18003。网关启动时签发 90 天证书，每 12 小时检查，剩余 30 天时自动更换。CA 有效期 10 年，需要提前轮换并更新客户端。若更换网关二进制，在维护窗口重启设备或网关生效。

`fresh-u5x.sh` 仅用于从旧 HTTP 服务全新安装，参数为包摘要、版本、原数据目录的设备号和 inode（stat -c '%d:%i'）。常规升级不调用它。
