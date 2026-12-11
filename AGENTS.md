# Remote Commander development contract

- Scope: this repository only. Do not modify services or files belonging to other projects.
- Product: Desktop Commander-style SSH/SFTP multi-host MCP, MongoDB 8, Vue 3 management UI.
- Implement M1 through M5 before deployment or functional testing. Never describe a scaffold or an unexecuted test as a completed, verified feature.
- Keep MCP and Web operations behind the same authorization and service layer.
- Never commit credentials, SSH private keys, master encryption keys, .env, database dumps or terminal transcripts.
- Fail closed on host-key mismatch, missing grants, expired sessions and unavailable audit storage.
- Arbitrary shell access is an explicit permission, not a directory sandbox. Use OS-level accounts for isolation.
- Do not expose MongoDB or an unauthenticated management endpoint publicly.
- Default README is English; keep README.zh-CN.md and docs/HANDOFF.md current.
- No deployment to existing servers without an explicitly identified target. Compose configuration and release artifacts are not evidence of a live deployment.
