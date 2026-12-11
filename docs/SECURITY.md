# Security / 安全边界

This service controls machines that its operator owns or is authorized to administer. Treat it as a privileged control plane.

## Identity and permissions

Web sessions use HttpOnly, SameSite=Strict cookies, Secure on HTTPS, independent CSRF tokens, exact Origin checks, and exact Host validation. MCP accepts scoped bearer tokens, not browser cookies. OAuth uses explicit host consent, S256 PKCE, one-time codes, exact redirects, a fixed resource audience and refresh rotation. Dynamic registration is disabled by default.

The effective permission is the intersection of the current user, role, token and host settings. A web administrator does not obtain unbounded MCP permissions: their MCP token still requires explicit grants. Only web administrators can change hosts, credentials or users. Revoking/expiring a token prevents subsequent calls. Browser WebSocket authorization is rechecked on input and on a five-second heartbeat; do not assume revocation removes already received output from a client.

## Raw execution is not a sandbox

An exec grant permits arbitrary shell commands with the remote OS account's privileges. File-root checks apply to SFTP operations only. Command deny lists cannot make arbitrary shell execution safe. Use dedicated accounts, OS filesystem permissions, container/VM separation, and minimal narrowly scoped sudo rules. Never grant exec to an untrusted client expecting it to remain read-only.

There is no per-command human approval engine in this release. Enabling host execution and explicitly granting exec is the authorization boundary. Destructive operations still require appropriate instructions/approval in the AI client; tool annotations are hints, not server-enforced approvals.

## SSH and secrets

Host fingerprints must be pinned through a trusted channel. A mismatch fails closed. First-use host key discovery requires explicit administrator fingerprint confirmation before SSH password authentication. No silent acceptance or bypass-host-check option exists. Credentials are encrypted with AES-256-GCM and credential-ID associated data. The 32-byte master key is stored outside MongoDB. An application compromise can use decrypted credentials while the service is running; database encryption is not protection against a fully compromised controller.

Secret files are mounted from a host directory with mode 0700. Individual files are readable inside the explicitly authorized container mounts to support non-root UIDs; parent directory access protects them on the host. Never make the secrets parent directory public. Docker/host administrators can access these secrets and remain trusted.

## Remote content and audit

Remote files, search results and terminal output are untrusted content, including text that attempts to instruct an AI. The server does not execute instructions found in output. Audit metadata omits raw commands, file bodies, passwords, tokens, stdin and stdout. Commands are represented by a hash; paths and actor names may still contain sensitive information. Audit is recorded before executing an operation. MongoDB administrators can alter audit records: this is not a tamper-proof compliance log.

## File safety and limits

Canonical SFTP paths are checked against authorized roots. Symlink targets outside those roots are denied. This is not a race-free filesystem sandbox: a remote process capable of replacing directories/symlinks may race checks. Protect the underlying account and directories. Atomic replacements do not guarantee preservation of ACLs, ownership of files owned by a different account, extended attributes or arbitrary platform-specific metadata.

Text reads and edits are capped at 4 MiB. Whole-file upload limits are administrator-configurable (default 5 GB); browser downloads are capped at 32 MiB. Inline MCP transfer limits are separate. Searches, outputs, sessions and connections have bounded limits. A disconnected caller's ordinary session can remain active until its configured timeout; use explicit termination when done. Closing a durable tmux attachment does not stop its task.

## Exposure and maintenance

Keep MongoDB private. Application port is loopback-bound by default; expose HTTPS through a trusted reverse proxy. Set REVERSE_PROXY=true only when that proxy is the only path to the application. Do not use wildcard CORS or expose unauthenticated metrics/debug routes. Single-controller maintenance and leases are not a substitute for a consistent offline backup.

Do not mark a build production-ready solely because automated tests pass. Verify the chosen client's OAuth behavior, operating-system adaptation, reverse proxy, certificate, firewall, backups and trusted SSH host fingerprints in the target environment.
