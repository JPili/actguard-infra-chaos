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
  jq \
  qemu-utils \
  python3 \
  python3-venv

# Verify nested virtualization (/dev/kvm) availability on n2-standard-4
if [ ! -e /dev/kvm ]; then
  echo "WARNING: /dev/kvm device not present on host" >&2
fi

# Install Firecracker v1.10.1 static binary for microVM cold-start isolation benchmarks
if ! command -v firecracker >/dev/null 2>&1; then
  FC_VER="v1.10.1"
  ARCH="$(uname -m)"
  curl -fsSL "https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VER}/firecracker-${FC_VER}-${ARCH}.tgz" \
    -o /tmp/firecracker.tgz
  tar -xzf /tmp/firecracker.tgz -C /tmp
  install -m 0755 "/tmp/release-${FC_VER}-${ARCH}/firecracker-${FC_VER}-${ARCH}" /usr/local/bin/firecracker
  install -m 0755 "/tmp/release-${FC_VER}-${ARCH}/jailer-${FC_VER}-${ARCH}" /usr/local/bin/jailer
  rm -rf /tmp/firecracker.tgz "/tmp/release-${FC_VER}-${ARCH}"
fi

# Create non-root benchmark operator user with kvm group membership when present
if ! id -u bench >/dev/null 2>&1; then
  useradd -m -s /bin/bash bench
fi
if getent group kvm >/dev/null 2>&1; then
  usermod -aG kvm bench
fi

install -d -m 0755 -o bench -g bench /opt/actguard-bench
echo "PYTHONDONTWRITEBYTECODE=1" > /etc/profile.d/actguard-bench.sh
chmod 0644 /etc/profile.d/actguard-bench.sh
