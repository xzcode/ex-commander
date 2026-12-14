# EX Commander

面向 AI Agent 与人工运维的自托管远程计算机管理平台。

[English](README.md) · [架构](docs/ARCHITECTURE.md) · [部署](docs/DEPLOYMENT.md) · [MCP 工具](docs/MCP_TOOLS.md) · [安全](SECURITY.md) · [路线图](docs/ROADMAP.md)

> 预发布源码。公开版本的构建、部署和跨平台兼容性须分别验收。

## 核心功能

- 多主机 SSH/SFTP、反向 SSH 和出站 Native Agent。
- Web 管理后台、交互式终端、文件浏览、编辑和搜索。
- 主机级读写/执行授权、个人令牌、OAuth/PKCE、可选动态客户端注册。
- Streamable HTTP MCP、stdio 桥接、审计及加密备份。
- Linux/macOS/Windows 设备授权配对，原生模式无需入站 SSH。
- 分块及附件引用上传，单文件上限默认 5 GB、管理员可配置，支持 MCP 图片返回。
- Linux root Agent 独立显式启用，普通配对默认不使用 root。

## Docker Compose 安装

需要 Docker Engine、Docker Compose 和 OpenSSL。请先阅读安全文档，并使用可信源码。

```bash
bash scripts/install.sh --source
```

默认入口为 http://localhost:3100。初始账户为 `admin`，随机生成的密码位于受保护的 `secrets/admin_password` 文件中。不要提交密钥或密码。对外访问需要配置自己的 HTTPS 域名，详见[部署文档](docs/DEPLOYMENT.md)，不要暴露 MongoDB。

## 接入设备与 MCP

SSH 模式需要配置可信主机指纹、凭据及授权目录。原生 Agent 使用后台生成的单次邀请，须设备所有者明确同意且管理员确认。参见[原生 Agent](docs/NATIVE_AGENT.md)、[快速配对](docs/QUICK_PAIRING.md)和[Agent 生命周期](docs/AGENT_AUTOSTART.md)。

MCP 使用自己部署的 HTTPS 入口，例如 `https://mcp.example.com/mcp`（替换为自己的域名）。通过限定权限的个人令牌或 OAuth 认证。参见[MCP 工具](docs/MCP_TOOLS.md)和[OAuth 指南](docs/CHATGPT_OAUTH_DCR.md)。

## 开发

需要 Node.js 22.16+。

```bash
npm ci
npm run typecheck
npm run build
npm test
```

集成测试仅允许显式配置的临时测试环境，不得连接生产服务。

## 安全

仅操作自己拥有或取得明确授权的设备。exec 授权代表对应系统账户的 Shell 权限，不是目录沙箱。root 必须单独显式授权。请使用最小权限账户、TLS 和受保护的密钥。参见[安全边界](docs/SECURITY.md)及[迁移与备份](docs/MIGRATION.md)。

预发布源码不代表生产就绪或所有平台均已验证。

## License / 许可证

Apache-2.0 — see [LICENSE](LICENSE). Third-party dependencies retain their own licenses.

参见[品牌与语言](docs/BRANDING.md)和[第三方依赖许可声明](docs/DEPENDENCIES.md)。

镜像安装、HTTPS、独立多实例与升级前备份请见[部署指南](docs/DEPLOYMENT.md)。预构建镜像须经过标签发行验证后才能提供。

## 便携 Agent 安装包

便携 Agent 包内含独立 Node.js 运行时，支持本地配对、诊断、自启动管理及显式更新。Linux、macOS、Windows 的 x64/arm64 归档包在验证后的版本标签发行流程中构建。详见[便携 Agent 说明](docs/AGENT_BUNDLES.md)。当前文档不代表安装包已经公开发布。
