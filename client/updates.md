# 客户端更新发布

支持 Windows x64、macOS Apple Silicon 和 macOS Intel。Mac 各架构同时发布首次安装用的 `.dmg` 和自动更新用的 `.app.tar.gz`。客户端按平台与架构选包，稳定版本采用三段 SemVer。

## Windows 后台升级

客户端先按版本查找本地完整安装包。文件大小、SHA-256 和发布签名全部符合当前清单才复用。安装前客户端和系统服务还会分别验签。

系统服务验签后，客户端在当前桌面会话中启动随程序编译的 Rust 重启助手。助手从进程句柄取得客户端路径并发出就绪信号，客户端才确认安装并退出。就绪等待每次最多 7 秒，最多两次，安装确认只发送一次。助手等待目标版本和 RightDataNetwork 服务就绪，再以原用户身份启动客户端。安装器仍使用 service-lifecycle.ps1 管理系统服务。

排查时对照 `%APPDATA%\com.rightdata.client\updates\update.log` 和 `%ProgramData%\RightData\network\upgrade.log`。客户端依次记录 `cache_verified`（命中缓存时）、`service_verified`、`native_restart_ready`、`install_handoff` 和 `service_update_restarted`。服务端的 `verified` 仅代表验签通过，`install` 表示安装器已启动。

## 更新源与回退

正式客户端在登录前检查公网镜像，镜像不可用时回退到 GitHub Releases，发现新版后下载、验签并自动安装。登录后的手动检查顺序为 `https://39.106.128.14/rightdata-updates/current/`、当前业务服务、GitHub Releases。Mac 自动更新清单名为 `latest-auto-macos-arm64.json` 和 `latest-auto-macos-x64.json`。来源明确返回 `204` 或不高于当前版本的有效清单时结束检查。连接失败、超时、404/408/410/429/5xx 会进入下一来源。默认镜像路径尚未上线时，OpenResty 回传的 HTML 也视为镜像不可用。401/403、普通 400、错误 JSON 清单、目标不符、摘要和签名失败均不回退。

旧服务端仅支持 Windows 更新。macOS 请求收到其明确的 `400 unsupported_update_target` 时，视为该来源不支持当前平台并继续回退；其他 400 仍报错。这项兼容不需要更改或重启旧服务端。

外部请求使用独立匿名客户端，不发送业务 Token、Cookie 或代理凭据。普通公网源禁止重定向，安装包必须与清单同源 HTTPS。GitHub 清单来自同一仓库 Releases，允许 HTTPS 重定向到该仓库的 releases 路径以及 GitHub 的 `release-assets.githubusercontent.com`、`objects.githubusercontent.com`，最多五次。安装包 URL 必须固定到同仓库 `releases/download/v<version>/<fileName>`，不能指向其他仓库或 latest 别名。

镜像或业务服务下载不可用时，从 GitHub 重新取得清单。只有版本、字节数、SHA-256、签名全部与原清单一致才重新下载。部分文件会丢弃。

## 构建配置

Rust 编译时读取以下变量，运行时修改无效：

- `RIGHTDATA_UPDATE_PUBLIC_KEY`：可选覆盖内置 `client/update-public-key.pub`，支持 Minisign 公钥文本或单行 Base64。无效密钥会禁止下载和安装。
- `RIGHTDATA_PUBLIC_UPDATE_URL`：可选覆盖默认公网 HTTPS 清单。自动追加 `platform`、`arch`、`currentVersion`。未设置或为空时使用默认镜像。
- `RIGHTDATA_GITHUB_REPOSITORY`：默认 `WnagoiYy/RightData`。

GitHub Actions 的同名仓库变量可为官方包覆盖默认镜像。

## 发布与签名

发布工作流见 [部署说明](../deploy/github/README.md)。最终安装包使用独立 Ed25519 发布密钥生成 Minisign 预哈希签名，客户端流式验证大小、SHA-256 和签名，并在启动安装前再次校验文件。发布私钥只保存在本机排除目录和 GitHub Actions 的 `RIGHTDATA_UPDATE_SIGNING_KEY` Secret，公钥随源码和客户端发布。

macOS 的 ad-hoc 代码签名与更新包的发布签名用途不同：前者用于应用包结构与运行，后者验证更新包来自同一发布身份。ad-hoc 不包含 Apple Developer ID，也不意味着已经公证或自动获得 Gatekeeper 信任。

每个 Release 提供安装包、`.minisig` 和 `latest-<platform>-<arch>.json`。清单示例：

```json
{
  "id": "github-0-1-1-macos-arm64",
  "version": "0.1.1",
  "platform": "macos",
  "arch": "arm64",
  "signature": "<完整 Minisign 文本>",
  "sha256": "<64 位十六进制摘要>",
  "size": 12345678,
  "fileName": "RightData-0.1.1-macos-arm64.dmg",
  "downloadUrl": "https://github.com/WnagoiYy/RightData/releases/download/v0.1.1/RightData-0.1.1-macos-arm64.dmg"
}
```

内网发布相同安装包时，仍使用 `/api/v1/client-updates/<id>/download`。目前旧服务端只接受 Windows x64，Mac 使用上述兼容回退；不要求改动正在运行的服务端。

## 用户安装

Windows 和 Mac 启动更新使用同一条通知显示进度。Windows 由 NSIS 安装并重新打开客户端。Mac 在可写的安装目录旁验证并暂存新应用，退出旧进程后替换并重新打开客户端。旧应用先保留，直到新进程完成启动。启动命令失败时恢复旧应用，启动未获确认时保留旧应用并记录日志。Mac 内测可沿用 ad-hoc 签名，是否允许打开取决于公司设备的 Gatekeeper 策略。

Mac 日志在 `~/Library/Application Support/com.rightdata.client/updates/update.log`，超过 1 MiB 的旧日志轮转到 `update.previous.log`。日志记录当前版本、检查来源、失败代码、验签结果以及替换和重启结果。遇到 `restart_not_confirmed_previous_bundle_retained` 时，旧应用保存在安装目录旁的 `.rightdata-update-<日志中的 id>/previous.app`。

原生单元测试和 CI 构建不能替代目标电脑上的首次安装、覆盖升级、系统登录启动与卸载验收。
