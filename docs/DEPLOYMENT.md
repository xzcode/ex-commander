# Deployment / 部署操作

## Preconditions

Use a dedicated checkout/directory. Docker Compose and OpenSSL must be installed. Check out an exact validated commit or release. The repository's dependency lockfile must be present. This project does not install Docker or change a host firewall automatically.

A new deployment creates its own `remote-commander` Compose project. Existing services are not stopped or reused. Check ports before selecting the optional HTTPS stack; do not take ports 80/443 from an existing proxy without planning integration.

## Configuration

Run `bash scripts/init.sh`. It generates missing secrets only and refuses empty files. Configure `.env` with PUBLIC_URL. It must be exactly the public origin, with no path. For local-only use, the default is http://localhost:3100.

For HTTPS:

```dotenv
COMPOSE_FILE=compose.yaml:compose.tls.yaml
MCP_DOMAIN=mcp.example.com
PUBLIC_URL=https://mcp.example.com
```

Point DNS at the intended deployment host, allow the HTTPS proxy's ports, then run `bash scripts/deploy.sh --tls`. Caddy obtains certificates; successful acquisition still needs verification in the actual network. Keep COMPOSE_FILE in `.env` so backup and restore restart the same stack settings.

For an existing trusted reverse proxy, forward the public host unchanged, support WebSocket Upgrade, preserve POST request bodies, and use the loopback application port. Set PUBLIC_URL to that external HTTPS origin and REVERSE_PROXY=true. Do not enable proxy trust with direct untrusted access to the backend.

## Verification

```bash
docker compose ps
bash scripts/doctor.sh
```

Check `/health/ready` at the configured origin; it checks database connectivity and controller ownership, not remote SSH hosts. Log in using the protected bootstrap password file, change the password in the profile page, add credentials, verify the host fingerprint through a trusted channel, and use the explicit connection-check button.

No remote host is silently enrolled. Adding a host does not imply its SSH fingerprint is trustworthy. The terminal checkbox is separate from read/write grants.

## Development mode

Run `npm ci`, generate protected master/admin secret files, provide a local MongoDB, and start the backend and Vite in separate terminals. Set backend PUBLIC_URL=http://localhost:5173 for Vite proxy requests; backend still listens on 3100. Do not use development servers as public production endpoints.

## Upgrade and rollback

Back up first. Preserve `.env`, secrets and backup storage. Use a pinned application version/commit, build, and run Compose up with the same project and overlays. Only one controller can own a given database.

Schema version 1 creates indexes idempotently. Unknown schema versions are rejected. A future migration may not be reversible: image rollback alone does not roll back database changes. Restore the matching pre-upgrade backup when needed.

## Resource model

The example limits the application and MongoDB containers to 768 MiB each; allow additional host/OS/proxy headroom and verify actual workload. These are deployment limits, not measured capacity promises. Active terminal output is bounded in memory. The built-in backup plaintext ceiling is 512 MiB and restore uses a private temporary file; adapt capacity before larger workloads.

The UI is served by the application container, so no separate frontend service or CDN is required. MongoDB credentials are not sent to the browser and MongoDB has no published port.
