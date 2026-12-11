# Architecture / 架构

## Data flow

Vue console → authenticated HTTP/WebSocket → shared Operations → SSH/SFTP → explicitly configured owned host.

Agent-mode hosts: remote Agent (Node.js 22+, outbound WSS over the controller's HTTPS origin) → authenticated reverse-tunnel multiplexing → controller AgentHub → the same ssh2 SSH/SFTP implementation → target loopback OpenSSH Server. The Agent does not execute commands itself, accept inbound ports, or bypass pinned host keys and grants.

MCP client → opaque bearer or OAuth token → stateless Streamable HTTP → the same Operations and permission checks.

Local stdio client → stdio bridge → the same remote HTTPS MCP endpoint. The bridge never opens a second database controller.

Native Agent hosts use the same authorization and operation layer over authenticated outbound WSS, but execute authorized filesystem and process operations on the paired device rather than via OpenSSH. Native file roots and execution permissions remain separate boundaries.

## Modules

`domain.ts` defines identities, host schemas and intersected grants. `config.ts` reads deployment settings and protected secret files. `security.ts` handles password hashing, credential encryption, exact edits, fingerprints and path utilities.

`store.ts` owns MongoDB indexes, the single-controller lease and audit insertion. `auth.ts` manages web sessions, personal tokens and current-user authorization. `oauth.ts` implements registered public clients, authorization code + S256 PKCE, explicit consent, resource binding, rotating refresh tokens and replay-family revocation.

`ssh.ts` opens bounded SSH connections with pinned host keys. `files.ts` operates on SFTP paths and uses revision checks before atomic replacements. `processes.ts` keeps SSH channels in memory and records only task metadata in MongoDB. `search.ts` streams bounded SFTP search results; untrusted regular expressions run in disposable worker threads with a deadline.

`operations.ts` defines tool schemas and shared execution. `admin.ts` exposes configuration management only to web administrators. `terminal.ts` uses one-use WebSocket tickets bound to a login session. `mcp.ts` creates an SDK server/transport per HTTP request to avoid cross-client response routing.

## Persistence

MongoDB holds users, hosts, encrypted credentials, hashed tokens, OAuth clients, short-lived grants/sessions, jobs, audit metadata, settings and the controller lease. SSH channels, terminal output buffers, active searches and the encryption master key are not persisted in MongoDB.

TTL indexes clean expired credentials, but authorization explicitly checks expiry; correctness does not depend on TTL cleanup timing. Audit records have no automatic retention purge in this release.

## File integrity

Existing-file replacement requires SHA-256 of the previous contents. Exact edits also require the exact match count. Writes use a sibling temporary file and an atomic rename extension; unsupported overwrite semantics fail without deleting the original. Revisions are optimistic concurrency control, not kernel-level compare-and-swap. Filesystem ownership must prevent untrusted writers from racing these operations.

## Session lifecycle

Ordinary SSH sessions live in the application process and are lost at controller restart. Task metadata is then marked disconnected. Linux durable jobs use a named tmux session created on the remote host. Closing its controller attachment does not kill the durable job. Reattachment must be explicitly requested by the same authorized caller. Backend state never claims a remote durable process stopped solely because its SSH attachment closed.

## Deployment topology

A single Node application serves both the compiled console and the MCP/admin endpoints. MongoDB runs separately on the Compose network with authentication. Caddy is optional; no Kubernetes, Redis, proprietary agent, Docker socket mount or remote browser extension is required. The controller lease is an operational single-instance guard, not a distributed HA/fencing system.
