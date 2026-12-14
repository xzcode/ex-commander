# Deployment / 部署操作

EX Commander supports a local source build and a version-pinned container image. The default listener is loopback-only. No remote devices are enrolled automatically.

## Requirements

- Linux or macOS with Bash, Docker Engine or Docker Desktop, Docker Compose v2.24.4 or newer (for the image override), and OpenSSL.
- Use a dedicated directory from the exact verified release or commit. Keep the Compose files, scripts and deploy directory together.
- Allow at least the configured memory limits (768 MiB each for the application and MongoDB), plus Docker, OS, proxy and workload headroom.
- Check available ports and disk space. MongoDB has no published port. Do not expose its port or give the controller access to the Docker socket.

The new installer defaults to the project name ex-commander. Existing configurations without an explicit project name retain the original remote-commander project. Use a distinct project and port for another instance. Deploy, doctor, backup, restore and upgrade reject detected Compose containers owned by another working directory. This is a local deployment guard, not a distributed lock.

## 1. Local-only installation

From a trusted source checkout:

```bash
bash scripts/install.sh --source
```

This generates configuration and unique secret files, builds locally, starts containers and waits for their configured health checks. It never overwrites an existing installation. Open http://localhost:3100 and sign in as admin using the generated password in the protected secrets/admin_password file. Change it immediately. Do not paste it into chat or commit it.

To choose a different project and port, or only write the configuration:

```bash
bash scripts/install.sh --source --project commander-lab --port 3110 --configure-only
bash scripts/deploy.sh
```

Configuration-only mode does not contact Docker or start containers. The existing manual workflow of running scripts/init.sh followed by scripts/deploy.sh is supported. Initialization does not rotate existing secrets.

## 2. Published image installation

Use an actual published version or, preferably, its immutable digest. The following example uses a placeholder, not an available image:

```bash
bash scripts/install.sh --image 'ghcr.io/xzcode/ex-commander:<published-version>'
```

Replace the full reference with ghcr.io/xzcode/ex-commander@sha256:<published-digest> to pin an immutable digest.

The compose.image.yaml overlay removes the local build context. It preserves the database, volumes, health checks and credentials. The installer rejects latest. Version tags are not inherently immutable; verify and use the digest for reproducibility. Verify registry visibility and anonymous pull access before relying on a public image.

To switch an existing source deployment to a published image, first back up and then persist these exact settings in .env. Include the TLS overlay at the end if already used:

```dotenv
COMPOSE_FILE=compose.yaml:compose.image.yaml
RCM_IMAGE=ghcr.io/xzcode/ex-commander:<published-version>
```

Run bash scripts/deploy.sh --image. Preserve the existing project name, secret files and database volumes. An image switch is not a new database installation.

## 3. HTTPS access

For dedicated Caddy HTTPS, point your own DNS name at the deployment host and allow inbound TCP 80/443. Ensure those ports are not already in use.

```bash
bash scripts/install.sh --source --tls-domain mcp.example.com
```

For an existing trusted HTTPS reverse proxy, preserve the public host, support WebSocket Upgrade and request streaming, and point the proxy at the local application port:

```bash
bash scripts/install.sh --source --proxy-origin https://mcp.example.com
```

Both options accept the image deployment mode once a verified image is available. Replace the example domain with your actual origin.

For manual configuration, set PUBLIC_URL to the exact HTTPS origin (without a path). Caddy mode requires MCP_DOMAIN and COMPOSE_FILE=compose.yaml:compose.tls.yaml (or compose.yaml:compose.image.yaml:compose.tls.yaml). Behind an existing trusted proxy set REVERSE_PROXY=true without the Caddy overlay. Keep the application port loopback-bound. Never allow direct untrusted access when proxy trust is enabled.

Certificate issuance and external routing must be checked separately; local health checks do not prove that HTTPS works from outside the host.

## 4. Verification and ongoing operations

```bash
docker compose ps
bash scripts/doctor.sh
bash scripts/backup.sh
```

Verify /health/ready at the configured origin. Readiness checks database and controller ownership, not remote-host availability. Verify the public certificate and MCP discovery at the external HTTPS origin, then add explicitly authorized hosts. Confirm SSH fingerprints via a trusted channel and grant execution separately.

Persist COMPOSE_FILE, COMPOSE_PROJECT_NAME and RCM_IMAGE as unquoted settings in .env. Do not override them inconsistently in the shell. Deployment scripts read these settings as data rather than shell code. The default health-wait timeout is 180 seconds; set RCM_WAIT_TIMEOUT to a positive number of seconds to adjust.

## 5. Upgrade and recovery

For an existing image installation, specify an actual verified version or digest:

```bash
bash scripts/upgrade.sh --image 'ghcr.io/xzcode/ex-commander:<next-published-version>'
```

The script pulls the next image first, takes an encrypted backup using the current configuration, preserves the prior configuration in .env.previous, and atomically changes the image reference. It waits for health checks. On failure it stops the controller and preserves the backup and prior configuration. It does not automatically downgrade a potentially migrated database. Preserve backups and master/backup keys separately. Copy .env.previous to protected storage if retaining multiple historical configurations.

For source deployments: back up, check out an exact verified commit or tag without changing .env, secret files, project name or volumes, then run bash scripts/deploy.sh. Never run two controllers against the same database.

For recovery, inspect the failure and schema compatibility. Stop the controller, restore the previous configuration/image when appropriate, and use the matching pre-upgrade backup if schema or data changes require it. See [Migration and recovery](MIGRATION.md). Do not blindly delete volumes or treat image downgrade as a database rollback.

## 6. Container publication

A version tag matching package.json triggers a separate publication workflow. It requires a successful verification run on that exact commit from master. Linux amd64 and arm64 images are built and smoke-tested for module imports and distribution files before GHCR publication. The workflow records a version tag and the immutable digest. It does not create a latest tag.

Architecture smoke tests do not establish physical-device compatibility, full arm64 integration or MongoDB availability on every ARM processor. Before the first release, review distribution licenses and verify the GHCR package is publicly readable. No release or prebuilt image is implied by adding the workflow.

## 中文简要说明

新安装直接执行 bash scripts/install.sh --source；已有部署仍使用 scripts/deploy.sh。安装脚本不会覆盖原配置。独立实例应使用不同的项目名及端口。

镜像发布后，可传入经过验证的版本或 digest 安装。切换及升级必须保留原项目名、数据库卷和密钥。镜像升级先下载、后备份、再切换；健康检查失败时停止控制器，不自动降级数据库。

HTTPS 可使用 --tls-domain（独立 Caddy）或 --proxy-origin（现有可信反向代理）。请自行完成 DNS、证书和防火墙核验。默认仅监听本地端口，不要将数据库暴露到公网。
