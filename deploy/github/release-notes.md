## v0.1.11

- GitHub Actions 通过 HTTPS 将签名安装包和服务端包同步到公网更新源。镜像验签成功后切换更新清单。
- 主分支预热各平台 Rust 编译缓存。前端和 DACP 扩展在同一次发布中只构建一次。
- 客户端支持 Windows x64、macOS Apple Silicon 和 macOS Intel。服务端包提供 Windows x64、Linux x64 和 Linux ARM64。
