#!/usr/bin/env bash
set -euo pipefail

# OS-level defense-in-depth TTL failsafe (175m < 180m GCE max_run_duration DELETE)
shutdown -h +175 "ActGuard ephemeral benchmark 175-minute OS failsafe" || true

export DEBIAN_FRONTEND=noninteractive
export PYTHONDONTWRITEBYTECODE=1

apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  gnupg \
  jq \
  lsb-release \
  python3 \
  python3-venv

# Install Docker Engine + Compose v2 from Debian/Docker official repository
if ! command -v docker >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg
  echo \
    "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian \
    $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io docker-compose-plugin
fi

# Create non-root benchmark operator user with docker group membership (zero secrets)
if ! id -u bench >/dev/null 2>&1; then
  useradd -m -s /bin/bash bench
fi
usermod -aG docker bench

install -d -m 0755 -o bench -g bench /opt/actguard-bench
echo "PYTHONDONTWRITEBYTECODE=1" > /etc/profile.d/actguard-bench.sh
chmod 0644 /etc/profile.d/actguard-bench.sh
