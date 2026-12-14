## v0.1.12

- 正式客户端和独立网络服务改用 HTTPS，内置业务服务信任证书。公网节点仅用于发现和软件下载。
- 新增协作事务，支持系统文档、任务审核、问题反馈和菜单申请。
- 完善 MCP、流程开发和日志管理。

## v0.1.11

- GitHub Actions 通过 HTTPS 将签名安装包和服务端包同步到公网更新源。镜像验签成功后切换更新清单。
- 主分支预热各平台 Rust 编译缓存。前端和 DACP 扩展在同一次发布中只构建一次。
- 客户端支持 Windows x64、macOS Apple Silicon 和 macOS Intel。服务端包提供 Windows x64、Linux x64 和 Linux ARM64。
