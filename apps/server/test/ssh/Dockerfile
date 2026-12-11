FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server tmux ca-certificates && rm -rf /var/lib/apt/lists/* \
    && useradd -m -s /bin/sh commander && echo 'commander:rcm-ci-password-test-only-2026' | chpasswd && mkdir -p /run/sshd /home/commander/workspace
COPY entrypoint.sh /usr/local/bin/fixture-entrypoint
RUN chmod 755 /usr/local/bin/fixture-entrypoint
EXPOSE 22
ENTRYPOINT ["/usr/local/bin/fixture-entrypoint"]
