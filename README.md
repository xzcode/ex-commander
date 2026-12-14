# EX Commander

Self-hosted remote computer management for AI agents and human operators.

[简体中文](README.zh-CN.md) · [Architecture](docs/ARCHITECTURE.md) · [Deployment](docs/DEPLOYMENT.md) · [MCP tools](docs/MCP_TOOLS.md) · [Security](SECURITY.md) · [Roadmap](docs/ROADMAP.md)

> Pre-release source snapshot. Public build, deployment and cross-platform client verification are separate acceptance gates.

## Features

- Multi-host SSH/SFTP, reverse SSH and native outbound Agent transports.
- Web console with interactive terminal, file management, editor and progressive search.
- Explicit per-host read, write and execution grants, personal tokens, OAuth with PKCE and opt-in dynamic registration.
- Streamable HTTP MCP and local stdio bridge, audit metadata and encrypted backups.
- Authorized Linux/macOS/Windows device pairing; native mode does not need inbound SSH.
- Chunked and provider-reference uploads with administrator-configurable whole-file limits (default 5 GB), and image tool results.
- Optional Linux root Agent enrollment, disabled by default for normal pairing.

## Start with Docker Compose

Prerequisites: Docker Engine, Docker Compose, OpenSSL. Use a trusted checkout and review the security guidance.

```bash
bash scripts/install.sh --source
```

The default origin is http://localhost:3100. The bootstrap username is `admin`; the generated password is in the protected deployment file `secrets/admin_password`. Never commit secrets. For remote access configure your own HTTPS origin in `.env` and consult [Deployment](docs/DEPLOYMENT.md). Keep MongoDB private.

## Connect authorized devices

Add SSH credentials, verify the remote SSH host key, configure allowed roots and grant only the required capabilities. For outbound native agents use the console's single-use pairing invitation, with explicit device-owner consent and administrator confirmation.

See [Native Agent](docs/NATIVE_AGENT.md), [Quick pairing](docs/QUICK_PAIRING.md), [Agent lifecycle](docs/AGENT_AUTOSTART.md) and [Reverse SSH agent](docs/AGENT_MODE.md).

## Connect MCP clients

Use your own `https://mcp.example.com/mcp` endpoint (replace the example domain). Authenticate with a scoped bearer token or configured OAuth client. See [MCP tools](docs/MCP_TOOLS.md) and [ChatGPT OAuth guide](docs/CHATGPT_OAUTH_DCR.md). Specific client compatibility must be tested independently.

## Development

Node.js 22.16+.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Integration tests require disposable, explicitly configured fixtures. Never point them at production. The CI workflow checks code, fixtures, browser behavior and backup/restore.

## Security

This project is for devices you own or are explicitly authorized to manage. An exec grant is shell authority as the configured OS account, not a directory sandbox. Root execution requires separate opt-in. Protect secrets, use TLS and least-privileged accounts. See [security boundaries](docs/SECURITY.md) and [migration and backup](docs/MIGRATION.md).

This source snapshot is not a claim of production readiness or cross-platform verification.

## License / 许可证

Apache-2.0 — see [LICENSE](LICENSE). Third-party dependencies retain their own licenses.

See [branding and localization](docs/BRANDING.md) and [third-party dependency notices](docs/DEPENDENCIES.md).

See the [deployment guide](docs/DEPLOYMENT.md) for image mode, HTTPS, independent instances and backup-before-upgrade. Prebuilt images require a separately verified tagged publication.

## Portable Agent packages

The portable Agent bundle includes a private Node.js runtime and local pairing, diagnostics and lifecycle commands. Packages are built for Linux, macOS and Windows on x64/arm64 after a verified release tag. See [Agent bundles](docs/AGENT_BUNDLES.md) for the release gate, command reference and platform limitations. No published archive is implied by this documentation.
