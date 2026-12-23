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
  postgresql-client \
  python3 \
  python3-venv

# Install k6 v0.55.0 binary for reproducible multi-service load testing
if ! command -v k6 >/dev/null 2>&1; then
  curl -fsSL https://github.com/grafana/k6/releases/download/v0.55.0/k6-v0.55.0-linux-amd64.tar.gz \
    | tar -xz --strip-components=1 -C /usr/local/bin k6-v0.55.0-linux-amd64/k6
  chmod 0755 /usr/local/bin/k6
fi

# Install ClickHouse client CLI via official ClickHouse apt repository for parity checks
if ! command -v clickhouse-client >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://packages.clickhouse.com/rpm/lts/repodata/repomd.xml.key \
    | gpg --dearmor -o /etc/apt/keyrings/clickhouse-keyring.gpg
  chmod a+r /etc/apt/keyrings/clickhouse-keyring.gpg
  echo "deb [signed-by=/etc/apt/keyrings/clickhouse-keyring.gpg] https://packages.clickhouse.com/deb stable main" \
    > /etc/apt/sources.list.d/clickhouse.list
  apt-get update -y
  apt-get install -y --no-install-recommends clickhouse-client
fi

# Create non-root benchmark runner user (zero secrets)
if ! id -u bench >/dev/null 2>&1; then
  useradd -m -s /bin/bash bench
fi

install -d -m 0755 -o bench -g bench /opt/actguard-bench
echo "PYTHONDONTWRITEBYTECODE=1" > /etc/profile.d/actguard-bench.sh
chmod 0644 /etc/profile.d/actguard-bench.sh
