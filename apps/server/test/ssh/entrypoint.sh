#!/bin/sh
set -eu
# Isolated CI fixture only. Dedicated disposable user supports both test-only password and test SSH key; root login denied.
ssh-keygen -A >/dev/null
mkdir -p /home/commander/.ssh
cp /run/test_key.pub /home/commander/.ssh/authorized_keys
chmod 700 /home/commander/.ssh
chmod 600 /home/commander/.ssh/authorized_keys
chown -R commander:commander /home/commander
cat > /etc/ssh/sshd_config <<'EOF'
Port 22
ListenAddress 0.0.0.0
HostKey /etc/ssh/ssh_host_ed25519_key
PermitRootLogin no
PasswordAuthentication yes
KbdInteractiveAuthentication no
PubkeyAuthentication yes
UsePAM no
AllowUsers commander
Subsystem sftp internal-sftp
PidFile /run/sshd.pid
LogLevel ERROR
EOF
exec /usr/sbin/sshd -D -e
