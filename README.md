# ActGuard Infra & Chaos (`actguard-infra-chaos`)

[![CI](https://github.com/JPili/actguard-infra-chaos/actions/workflows/ci.yml/badge.svg)](https://github.com/JPili/actguard-infra-chaos/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

Infrastructure kit, deterministic exogenous chaos and RLVR evaluation engine, embedded `chDB` OTel analytics (`Q1..Q4`) paired with signed ClickHouse local OTel Parquet benchmarks (`69,917` spans in `27.9 ms`), signed Cloud Run Job `NVIDIA L4` RLVR benchmarks (`Qwen2.5-1.5B-Instruct`, `31.57 ms` p50 TTFT / `33.67 tok/s`), hardened 3-node multi-silicon OpenTofu benchmark topology (`U4`), Cloudflare Workers edge gateway (`OfflineChaosSimulator`), and static W3C Trace Waterfall console on Google Cloud Run (`actguard-chaos-eval`, `min=0`) for the **ActGuard Distributed Suite**.

**Live Sandbox (zero-login):** https://actguard-infra-chaos-edge.basespan.workers.dev

All local execution, tests, and UI flows run in **standalone `demo` mode** (`standalone_simulator` + in-memory/SQLite ring buffer + analytical fallback) with zero external cloud, database, Kafka, or LLM credentials required.

---

## ActGuard Distributed Suite

| Repository | Role | Core Stack | Live Edge Console |
| :--- | :--- | :--- | :--- |
| [`JPili/actguard`](https://github.com/JPili/actguard) | Policy Engine, Durable Outbox, `wazero` WASI, Temporal Replayer, `suite-core` PID 1 & Sole `12h` Suite Cron | Go 1.27, PostgreSQL/Neon, Managed Serverless Kafka (`ntail.io`), Cloudflare Workers + `GlobalGateDO` | [actguard-console.basespan.workers.dev](https://actguard-console.basespan.workers.dev) |
| [`JPili/veriledger`](https://github.com/JPili/veriledger) | Cryptographic SHA-256 / Merkle Audit Ledger, Kani/WASM Verifier (`127 KB`), ClickHouse Sink CI, ISO 20022/USDC Tie-Out & `U5` Cron | Rust Cargo workspace (static musl + WASM), Tonic gRPC + Axum REST, Cloudflare Workers | [veriledger-edge.basespan.workers.dev](https://veriledger-edge.basespan.workers.dev) |
| **[`JPili/actguard-infra-chaos`](https://github.com/JPili/actguard-infra-chaos)** | Exogenous Chaos/RLVR Engine, Embedded `chDB` `Q1..Q4`, Signed ClickHouse Local & L4 Benchmarks, `chaos-eval` Target, Helm v3, GCP/AWS/U4 OpenTofu & Trace Bench | Python 3.12 FastAPI (`chDB`, Hypothesis RLVR, `0` `grpcio`), Helm v3, OpenTofu 1.8+, `kind`, `k6`, Cloud Run, Cloudflare Workers | [actguard-infra-chaos-edge.basespan.workers.dev](https://actguard-infra-chaos-edge.basespan.workers.dev) |
| [`JPili/turnbench-rtc`](https://github.com/JPili/turnbench-rtc) | Real-Time WebRTC Loopback, `AudioWorklet` Barge-In Probe, Bounded Queue Lab, LiveKit `45s` TTL Gate & Signed L4 Voice Benchmarks | Next.js 15, TypeScript 5.7, WebRTC, LiveKit SFU, Cloud Run Job NVIDIA L4, Cloudflare Workers | [turnbench-rtc.basespan.workers.dev](https://turnbench-rtc.basespan.workers.dev) |

---

## System Topology

```text
+-----------------------------------------------------------------------------+
|  Browser (Static Next.js 15 Console - output: 'export', static edge)        |
|  - Chaos Presets & 202 Warm-Up FSM  - Embedded chDB Q1..Q4 Analytics Lab   |
|  - Hypothesis RLVR Binary Grader    - Clickable W3C Trace Waterfall         |
|  - Signed U4 / U2a-CRJ Artifact Explorer (SHA-256 verified)                 |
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
|  - render-consolidated: <=512 MB pod |   +----------------------------------+
+--------------------------------------+
                   |
   +---------------+---------------+-------------------+
   v               v               v                   v
Helm v3 Chart   Zero-Idle GCP/AWS  U4 3-Node OpenTofu  chDB OTel Sink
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

| Path | Purpose |
| :--- | :--- |
| `contracts/` | Canonical JSON Schemas (`actguard.v1.json`, `veriledger.v1.json`, `presets.v1.json`), `otel_spans.sql`, ClickHouse sink DDL (`clickhouse_otel_sink.sql`), and bounded OTel Parquet seed (`actguard_otel_spans_seed.parquet`, `<= 5,000` spans). |
| `docs/adr/` | Five ADRs covering Edge Gate/202, pure-HTTP OTLP ring buffer, dual-cloud zero-idle OpenTofu, exogenous oracle/ledger design, and `chDB`/RLVR/`U4`/edge fallback. |
| `services/chaos-engine/` | FastAPI + Pydantic v2 chaos simulator, exogenous oracle, Hypothesis RLVR binary grader (`rlvr.py`), lazy-imported `chDB` `Q1..Q4` analytics (`chdb_analytics.py`), SHA-256 ledger, pure-HTTP OTLP (`0` `grpcio`), and dual-mode storage. |
| `edge/` | Cloudflare Workers gateway (`wrangler.jsonc`), `GlobalGateDO`, `OfflineChaosSimulator` (`offline-simulator.ts`), L1/L2 cache, `402/403/404` fail-fast, direct Neon HTTPS reads, and standalone `kafka-heartbeat.ts`. |
| `web/` | Static Next.js (`output: 'export'`) Chaos, `chDB`/`RLVR`, and W3C Trace Waterfall Console with `202` warm-up FSM, runtime pill, and Artifact Explorer. |
| `charts/actguard/` | Helm v3 chart (`PDB`, `HPA`, default-deny `NetworkPolicy`, non-root `readOnlyRootFilesystem`, OTel Collector). |
| `infra/gcp/`, `infra/aws/`, `infra/gcp-benchmark/` | Modular OpenTofu 1.8+ IaC: `$0/mo` zero-idle GCP & AWS stacks plus the ephemeral `U4` 3-node multi-silicon benchmark (`c3-standard-4` `GVNIC` + `n2-standard-4` `/dev/kvm` Firecracker + `e2-standard-4`) with `tests/*.tftest.hcl`. |
| `docker/` | Multi-target `Dockerfile`: `chaos-eval` (`PORT=8080`, `chDB` + `chaos-engine`, `0` GHCR pulls), `standalone-ci` (`PORT=8000`, Go supervisor + Rust verifier), and `render-consolidated` (`<= 512 MB`). |
| `benchmarks/` | `k6` load/pod-kill chaos scripts, offline Python benchmark (`bench_local.py`), and signed `U4` / `U2a-CRJ` evidence (`benchmarks/signed/` + `sha256sums.txt`). |
| `.github/workflows/ci.yml` | Full CI matrix: Python (`pytest`, `chDB`, `RLVR`, `mypy`, `ruff`, `bandit`), Edge/Web/Playwright, hygiene gates, Helm/OpenTofu/Checkov/TFLint, `trivy@v0.36.0`, 3-node `kind` pod-kill, and `gitleaks`. |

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
- **Optional Consolidated 1-Container Target (`render-consolidated`, `<= 512 MB`):**
  `docker build -f docker/Dockerfile -t actguard-consolidated:latest .`
- **Docker Compose (local sandbox):** `docker compose -f docker/docker-compose.yml up --build`
- **Helm (`kind` 3-node chaos overlay):** `helm upgrade --install actguard charts/actguard -f charts/actguard/values-kind.yaml`
- **Cloudflare Workers + Static Assets:** `cd web && npm run build && cd ../edge && npx wrangler deploy`
  *(Configure `ENGINE_BASE_URL`, `ORIGIN_SECRET`, and `NEON_HTTP_URL` via `wrangler secret put`; never set loopback `127.0.0.1`.)*
- **OpenTofu Validation (`infra/gcp`, `infra/aws`, `infra/gcp-benchmark`):** `tofu init -backend=false && tofu test`

---

## Verification Matrix

| Layer | Local Verification | Delegated to GitHub Actions (`ci.yml`) |
| :--- | :--- | :--- |
| `services/chaos-engine/` | `pytest` (including `chDB` `Q1..Q4` & `RLVR`), `ruff check`, `mypy`, `bandit -r`, zero-`grpcio` check | Same + live `chdb` package + container `512m / 0.1 vCPU` soak |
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
