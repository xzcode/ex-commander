# EX Commander

Self-hosted remote computer management for AI agents and human operators.

[简体中文](README.zh-CN.md) · [Roadmap](docs/ROADMAP.md) · [Security](SECURITY.md)

> **Pre-release:** The public repository is being initialized. Source migration, license review, build verification and releases are not yet complete. There is no installable public version at this stage.

## Project scope

- Manage multiple explicitly authorized Linux, macOS and Windows computers.
- Connect via SSH/SFTP or an outbound agent for devices behind NAT.
- Provide MCP tools for terminals, files, search and authorized remote tasks.
- Offer a web administration console, scoped permissions, OAuth and personal access tokens.
- Support self-hosted deployment, audit logs and encrypted backups.

## Security

Only connect systems you own or are authorized to administer. Remote execution has the privileges of the configured OS account and is not a filesystem sandbox. Use least-privileged accounts and explicitly authorize each host and client. Do not expose credentials or private deployment configuration.

## Status

M0: public repository initialization and sanitized source migration. The roadmap is a plan, not a statement of implemented or verified public features.
