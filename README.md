# ActGuard Infra & Chaos (`actguard-infra-chaos`)

[![CI](https://github.com/JPili/actguard-infra-chaos/actions/workflows/ci.yml/badge.svg)](https://github.com/JPili/actguard-infra-chaos/actions/workflows/ci.yml)
[![Action Test](https://github.com/JPili/actguard-infra-chaos/actions/workflows/action-test.yml/badge.svg)](https://github.com/JPili/actguard-infra-chaos/actions/workflows/action-test.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

Infrastructure kit, offline `chaos-guard` CLI and GitHub Action (`JPili/actguard-infra-chaos@v0.2.0`), deterministic exogenous chaos and RLVR evaluation engine, embedded `chDB` OTel analytics (`Q1..Q4`), and static W3C Trace Waterfall console on Google Cloud Run (`actguard-chaos-eval`, `min=0`) for the **ActGuard Distributed Suite**.

This repository also ships signed ClickHouse local OTel Parquet benchmarks (`69,917` spans in `27.9 ms`), signed Cloud Run Job `NVIDIA L4` RLVR benchmarks (`Qwen2.5-1.5B-Instruct`, `31.57 ms` p50 TTFT / `33.67 tok/s`), a hardened 3-node multi-silicon OpenTofu benchmark topology, and a Cloudflare Workers edge gateway (`OfflineChaosSimulator`).

**Live Sandbox (zero-login):** https://actguard-infra-chaos-edge.basespan.workers.dev

![ActGuard Chaos Guard CLI & GitHub Action Demo](docs/assets/chaos-guard-demo.gif)

All local execution, CLI checks, tests, and UI flows run in **standalone `demo` mode** (`standalone_simulator` + in-memory/SQLite ring buffer + analytical fallback) with zero external cloud, database, Kafka, or LLM credentials required.

---

## `chaos-guard` CLI & Reusable GitHub Action (`v0.2.0`)

Run deterministic fault scenarios, Hypothesis RLVR property assertions, and SHA-256 hash-chain verification completely offline in CI or locally:

```bash
# Install chaos-engine locally with zero bytecode artifacts
PYTHONDONTWRITEBYTECODE=1 pip install --no-cache-dir --no-compile ./services/chaos-engine

# Execute all 5 deterministic chaos presets + RLVR + VeriLedger check
PYTHONDONTWRITEBYTECODE=1 chaos-guard run --preset all --seed 42 --cases 10 --format json

# Verify an exported VeriLedger JSON file or stdin stream
chaos-guard verify --ledger ./ledger.json --format json
```

Drop the reusable composite action into any workflow (writes `passed`, `reward`, and `report_json` outputs with zero bytecode left in your workspace):

```yaml
steps:
  - uses: actions/checkout@v4
  - id: chaos
    uses: JPili/actguard-infra-chaos@v0.2.0
    with:
      preset: "all"
      seed: "42"
      cases: "10"
```

---

## ActGuard Distributed Suite

| Repository | Role | Core Stack | Live Edge Console |
| :--- | :--- | :--- | :--- |
| [`JPili/actguard`](https://github.com/JPili/actguard) | Policy Engine, Outbox, `wazero` WASI, Temporal Replayer & `suite-core` | Go 1.27, Postgres/Neon, Kafka, Cloudflare Workers | [actguard-console.basespan.workers.dev](https://actguard-console.basespan.workers.dev) |
| [`JPili/veriledger`](https://github.com/JPili/veriledger) | SHA-256 / Merkle Audit Ledger, Kani/WASM Verifier & USDC Tie-Out | Rust Cargo (musl + WASM), Tonic gRPC, Axum, Workers | [veriledger-edge.basespan.workers.dev](https://veriledger-edge.basespan.workers.dev) |
| **[`JPili/actguard-infra-chaos`](https://github.com/JPili/actguard-infra-chaos)** | `chaos-guard` CLI & Action, Chaos/RLVR Engine, `chDB` `Q1..Q4`, Helm & IaC | Python 3.12 FastAPI, Hypothesis RLVR, Helm, OpenTofu, Workers | [actguard-infra-chaos-edge.basespan.workers.dev](https://actguard-infra-chaos-edge.basespan.workers.dev) |
| [`JPili/turnbench-rtc`](https://github.com/JPili/turnbench-rtc) | WebRTC Loopback, `AudioWorklet` Probe, LiveKit TTL Gate & L4 Voice Bench | Next.js 15, TypeScript 5.7, WebRTC, LiveKit, Workers | [turnbench-rtc.basespan.workers.dev](https://turnbench-rtc.basespan.workers.dev) |

---

## System Topology

```text
+-----------------------------------------------------------------------------+
|  Browser (Static Next.js 15 Console - output: 'export', static edge)        |
|  - Chaos Presets & 202 Warm-Up FSM  - Embedded chDB Q1..Q4 Analytics Lab   |
|  - Hypothesis RLVR Binary Grader    - Clickable W3C Trace Waterfall         |
|  - Signed Multi-Silicon & L4 Benchmark Explorer (SHA-256 verified)          |
+--------------------------------------+--------------------------------------+
                                       | HTTPS (Same-Origin, <=16 KB JSON)
                                       v
+-----------------------------------------------------------------------------+
|  Cloudflare Workers Edge Gateway (edge/)                                    |
|  - Separate rate limits: CHAOS_RATE_LIMITER 6/60s (mutations) vs            |
|    RL_READ_IP 60/60s (reads) + GlobalGateDO 30/60s & 300/UTC-day write cap  |
|  - L1 RAM (15s/60s) + L2 DO SQLite snapshot_cache (zero caches.default)     |
|  - Pre-Neon FALLBACK_KV & 11.5h/UTC-day awake-time check                    |
|  - 402/403/404 wake fail-fast -> Tier-2 HTTP 200 OfflineChaosSimulator      |
|  - Guards: Sec-Fetch-Site, 415 strict JSON, preset allowlist, whsec_test_*  |
+------------------+-----------------------------------+----------------------+
                   | X-Origin-Secret + traceparent     | Direct HTTPS SQL Read
                   v                                   v
+--------------------------------------+   +----------------------------------+
|  chaos-eval / Consolidated Pod       |   |  Neon PostgreSQL (or SQLite sim) |
|  (docker/Dockerfile)                 |   |  - otel_spans (<= 5,000 ring)    |
|  - chaos-eval: FastAPI + chDB + RLVR |-->|  - veriledger_events (SHA-256    |
|  - standalone-ci: Go sup + Rust ver. |   |    hash chain + advisory lock)   |
|  - single-container: <=512 MB pod    |   +----------------------------------+
+--------------------------------------+
                   |
   +---------------+---------------+-------------------+
   v               v               v                   v
Helm v3 Chart   Zero-Idle GCP/AWS  3-Node Bench IaC    chDB OTel Sink
(charts/)       (infra/gcp/, aws/) (infra/gcp-benchmark) (contracts/ Parquet)
PDB/HPA/NetPol  Cloud Run HTTP2    c3 GVNIC + n2 KVM   <= 25 MB / <= 5,000
OTel Collector  Spot GKE opt-in    + e2 loadgen (<=3h) spans Q1..Q4
```

```mermaid
flowchart LR
  UI["Static Web Console (web/out)"] -->|Same-Origin JSON| Edge["Cloudflare Worker + GlobalGateDO (edge/)"]
  Edge -->|"2500ms Timeout -> 202 warming_up or Tier-2 OfflineChaosSimulator (200)"| Engine["FastAPI chaos-eval / Consolidated Pod (chDB Q1..Q4 + RLVR)"]
  Edge -->|"L1/L2 Cache -> Direct HTTPS Neon Read (0 origin wakes)"| Neon["Neon Postgres / SQLite Ring Buffer"]
  Engine -->|"Pure-HTTP OTLP + Advisory Lock"| Neon
```

---

## Repository Layout

### Core Engine, Action & Web

| Path | Purpose |
| :--- | :--- |
| `action.yml` | Composite GitHub Action (`JPili/actguard-infra-chaos@v0.2.0`) running offline `chaos-guard` checks with zero workspace bytecode. |
| `contracts/` | JSON Schemas (`actguard.v1.json`, `veriledger.v1.json`, `presets.v1.json`), `otel_spans.sql`, ClickHouse DDL, and Parquet seed. |
| `services/chaos-engine/` | `chaos-guard` CLI, FastAPI simulator, exogenous oracle, Hypothesis RLVR grader, `chDB` `Q1..Q4`, SHA-256 ledger, and pure-HTTP OTLP. |
| `edge/` | Cloudflare Workers gateway (`wrangler.jsonc`), `GlobalGateDO`, `OfflineChaosSimulator`, L1/L2 cache, Neon HTTPS reads, and `kafka-heartbeat.ts`. |
| `web/` | Static Next.js (`output: 'export'`) Chaos, `chDB`/`RLVR`, and W3C Trace Waterfall Console with `202` warm-up FSM. |

### Infrastructure, IaC & CI

| Path | Purpose |
| :--- | :--- |
| `charts/actguard/` | Helm v3 chart (`PDB`, `HPA`, default-deny `NetworkPolicy`, non-root `readOnlyRootFilesystem`, OTel Collector). |
| `infra/gcp/`, `aws/`, `gcp-benchmark/` | OpenTofu 1.8+ IaC: `$0/mo` zero-idle GCP & AWS stacks plus 3-node multi-silicon benchmark (`c3` + `n2` KVM + `e2`) with `tests/*.tftest.hcl`. |
| `docker/` | Multi-target `Dockerfile`: `chaos-eval` (`PORT=8080`, `chDB`), `standalone-ci` (`PORT=8000`, Go + Rust), and single-container (`<= 512 MB`). |
| `benchmarks/` & `docs/adr/` | `k6` load/pod-kill scripts, `bench_local.py`, signed multi-silicon/L4 evidence (`sha256sums.txt`), and 5 ADRs. |
| `.github/workflows/` | `ci.yml` full validation matrix, `action-test.yml` reusable action smoke test, and `release.yml` offline wheel/sdist + SHA-256 release. |

---

## Quickstart

### 1. Standalone Local Mode (Zero Cloud Credentials Required)

```bash
# 1. Initialize lean Python .venv + Node dependencies (skips Playwright Chromium download)
make setup

# 2. Run Python chaos engine, chDB/RLVR, Edge gateway, and Web console unit tests + static build
make test

# 3. Run strict linters, typechecks, security checks, and OPSEC/bytecode gates
make lint
make typecheck
make security

# 4. Run Playwright E2E tests against web/out using system Chrome
make test-e2e

# 5. Run benchmark (uses k6 if installed, otherwise Python offline harness)
make bench
```

### 2. Running the Chaos Engine Locally

```bash
PYTHONDONTWRITEBYTECODE=1 services/chaos-engine/.venv/bin/python -B -m uvicorn \
  app.main:app --app-dir services/chaos-engine --host 127.0.0.1 --port 8000 --workers 1
```

Query `chDB` analytics (`Q1..Q4`) and run the deterministic Hypothesis RLVR binary grader:

```bash
curl -sS "http://127.0.0.1:8000/v1/analytics/chdb?query=Q1&service_name=chaos-engine"
curl -sS -X POST http://127.0.0.1:8000/v1/evals/rlvr \
  -H 'Content-Type: application/json' \
  -d '{"preset_id":"preset-http-500-burst","seed":42,"cases":10}'
```

### 3. Docker, Helm & Edge Deployment (CI / Cloud)

- **Dedicated Eval Target (`chaos-eval`, `PORT=8080`, zero GHCR pulls):**
  `docker build --target chaos-eval -f docker/Dockerfile -t actguard-chaos-eval:latest .`
- **Self-Contained CI / Local Sandbox (`--target standalone-ci`, `PORT=8000`):**
  `docker build --target standalone-ci -f docker/Dockerfile -t actguard-chaos:ci .`
- **Optional Consolidated 1-Container Target (`<= 512 MB`):**
  `docker build -f docker/Dockerfile -t actguard-consolidated:latest .`
- **Docker Compose (local sandbox):** `docker compose -f docker/docker-compose.yml up --build`
- **Helm (`kind` 3-node chaos overlay):** `helm upgrade --install actguard charts/actguard -f charts/actguard/values-kind.yaml`
- **Cloudflare Workers + Static Assets:** `cd web && npm run build && cd ../edge && npx wrangler deploy`
  *(Configure `ENGINE_BASE_URL`, `ORIGIN_SECRET`, and `NEON_HTTP_URL` via `wrangler secret put`; never set loopback `127.0.0.1`.)*
- **OpenTofu Validation (`infra/gcp`, `infra/aws`, `infra/gcp-benchmark`):** `tofu init -backend=false && tofu test`

---

## Pricing & Team Licensing

Core `chaos-guard`, the exogenous simulator, the `JPili/actguard-infra-chaos@v0.2.0` GitHub Action, and the Apache-2.0 IaC modules remain open source. Managed CI runners, private preset packs, and dedicated chaos/RLVR clusters are available in Pro and Team tiers:

| Tier | Pricing | Included Scope | Intake & Onboarding |
| :--- | :--- | :--- | :--- |
| **Open Source (Apache-2.0)** | `$0` | Offline `chaos-guard` CLI, `v0.2.0` GitHub Action, 5 deterministic presets, Helm/OpenTofu IaC | [GitHub Releases](https://github.com/JPili/actguard-infra-chaos/releases) |
| **Pro** | `$49-$199/mo` | Priority preset packs, hosted ClickHouse/chDB OTel benchmark baselines, private Slack/CI triage | [Open Pro Pilot Request](https://github.com/JPili/actguard-infra-chaos/issues/new?title=Pro+Tier+Onboarding+-+actguard-infra-chaos&labels=commercial-intake) |
| **Team** | `$500-$1.5k/mo` | Custom RLVR invariants for production services, dedicated multi-node `kind`/OpenTofu topology, SLA support | [Open Team Pilot Request](https://github.com/JPili/actguard-infra-chaos/issues/new?title=Team+Pilot+Intake+-+actguard-infra-chaos&labels=commercial-intake) |

Use the repository intake links above to request Pro onboarding or a Team pilot, or start a thread in [GitHub Discussions](https://github.com/JPili/actguard-infra-chaos/discussions).

---

## Verification Matrix

| Layer | Local Verification | Delegated to GitHub Actions (`ci.yml` / `action-test.yml`) |
| :--- | :--- | :--- |
| `services/chaos-engine/` | `pytest` (including `chaos-guard` CLI, `chDB` `Q1..Q4`, & `RLVR`), `ruff check`, `mypy`, `bandit -r`, zero-`grpcio` check | Same + live `chdb` package + container `512m / 0.1 vCPU` soak + `action.yml` check |
| `edge/` | `tsc --noEmit --strict`, `vitest run` (L1/L2 cache, `OfflineChaosSimulator`, 1003 & Neon tests) | Same |
| `web/` | `tsc --noEmit --strict`, `vitest run`, `next build`, Playwright E2E (`/usr/bin/google-chrome`) | Same |
| `charts/actguard/` | Python YAML/schema validation (`test_iac_static.py`) | `helm lint`, `helm template`, 3-node `kind` pod-kill chaos |
| `infra/gcp/`, `aws/`, `gcp-benchmark/` | Python HCL2/structural checks (`test_iac_static.py`) | `tofu test` (`mock_provider`), `tflint`, `checkov` (`soft_fail: false`) |
| `docker/` & `benchmarks/` | Python syntax/Dockerfile/bench checks + `bench_local.py` | Multi-stage builds (`standalone-ci`, `chaos-eval`), `trivy@v0.36.0`, `k6` load & pod-kill chaos |
| Repo Hygiene & OPSEC | `make opsec-check` (`0` `__pycache__`/`*.pyc`, `0` OPSEC matches) | `gitleaks-action@v2.3.9` + design/edge-config hygiene gate |

---

## Further Reading

- [Architecture Decision Records (`docs/adr/`)](docs/adr/0001-edge-gate-and-cold-start-202.md)
- [Known Limitations and Non-Goals (`docs/KNOWN_LIMITATIONS.md`)](docs/KNOWN_LIMITATIONS.md)

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
