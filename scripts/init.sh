#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
command -v openssl >/dev/null || { echo 'openssl is required' >&2; exit 1; }
for path in secrets backups .env; do [[ ! -L "$path" ]] || { echo "Refusing symlink: $path" >&2; exit 1; }; done
mkdir -p secrets backups
chmod 700 secrets backups
for name in master_key mongo_app_password mongo_root_password admin_password backup_passphrase; do
  [[ ! -L "secrets/$name" ]] || { echo "Refusing symlink secret: $name" >&2; exit 1; }
  if [[ ! -e "secrets/$name" ]]; then openssl rand -base64 32 > "secrets/$name"; fi
  [[ -s "secrets/$name" ]] || { echo "Refusing empty secret: $name" >&2; exit 1; }
  # A private parent directory protects host access. Readable file mounts support non-root container UIDs.
  chmod 444 "secrets/$name"
done
uid=$(id -u); gid=$(id -g)
if [[ "$uid" == 0 ]]; then uid=1000; gid=1000; chown "$uid:$gid" backups; fi
if [[ ! -e .env ]]; then
  printf 'COMPOSE_PROJECT_NAME=ex-commander\nCOMPOSE_FILE=compose.yaml\nPUBLIC_URL=http://localhost:3100\nPORT=3100\nRCM_UID=%s\nRCM_GID=%s\nBOOTSTRAP_USERNAME=admin\nOAUTH_REDIRECT_HOSTS=\n' "$uid" "$gid" > .env
fi
printf '%s\n' 'Configuration initialized; nothing deployed.' 'Set PUBLIC_URL before deployment. The initial password is in secrets/admin_password.' 'Protect secrets/master_key and secrets/backup_passphrase separately from database backups.'
