# ActGuard Infra & Chaos (`actguard-infra-chaos`)

Production-grade infrastructure kit, deterministic exogenous chaos/eval engine, Cloudflare Workers edge gateway, and static W3C Trace Waterfall console for the **ActGuard Distributed Suite**.

All local execution, tests, and UI flows run in **standalone `demo` mode** (`standalone_simulator` + in-memory/SQLite ring buffer) with zero external cloud, database, Kafka, or LLM credentials required.

---

## ActGuard Distributed Suite (3-Repo Architecture)

| Repository | Role | Core Stack | Live Edge Console |
| :--- | :--- | :--- | :--- |
| [`JPili/actguard`](https://github.com/JPili/actguard) | Policy Engine, Durable Outbox, Consolidated PID 1 Gateway & Sole `12h` Suite Cron | Go 1.27, PostgreSQL/Neon, Aiven Kafka, Cloudflare Workers + `GlobalGateDO` | [actguard-console.basespan.workers.dev](https://actguard-console.basespan.workers.dev) |
| [`JPili/veriledger`](https://github.com/JPili/veriledger) | Cryptographic SHA-256 / Merkle Audit Ledger, gRPC Service & Peppol/ViDA/JP-PINT Validator | Rust (static musl), Tonic gRPC + Axum REST, Neon-to-Kafka Rehydrator, Cloudflare Workers | [veriledger-edge.basespan.workers.dev](https://veriledger-edge.basespan.workers.dev) |
| [`JPili/actguard-infra-chaos`](https://github.com/JPili/actguard-infra-chaos) | Exogenous Chaos/Eval Engine, Consolidated Render Dockerfile, Helm v3, GCP/AWS OpenTofu & W3C Trace Bench | Python 3.12 FastAPI (pure-HTTP OTLP, `0` `grpcio`), Helm v3, OpenTofu 1.8+, `kind`, `k6`, Cloudflare Workers | [actguard-infra-chaos-edge.basespan.workers.dev](https://actguard-infra-chaos-edge.basespan.workers.dev) |

---

## System Topology

```text
+-----------------------------------------------------------------------------+
|  Browser (Static Next.js 15 App Router Console — output: 'export', <50ms)   |
|  - Cross-Console Suite Nav   - 5 Deterministic Presets & 202 Warm-Up FSM    |
|  - Clickable W3C Waterfall   - Helm / OpenTofu / Docker Artifact Explorer   |
+--------------------------------------+--------------------------------------+
                                       | HTTPS (Same-Origin, <=16 KB JSON)
                                       v
+-----------------------------------------------------------------------------+
|  Cloudflare Workers Edge Gateway (edge/)                                    |
|  - Native [[ratelimits]]: 6 req / 60s / IP (mutations only)                 |
|  - GlobalGateDO (Free SQLite DO): 30 req / 60s global cap + single-flight   |
|    Render-wake latch + <=2500ms AbortSignal.timeout -> 202 warming_up       |
|  - Pre-fetch non-loopback / non-IP origin guard (Cloudflare 1003 impossible)|
|  - Guards: Sec-Fetch-Site, 415 strict JSON, preset allowlist, whsec_test_*  |
|  - Direct HTTPS Neon reads (/api/spans, /api/ledger, /api/snapshot,         |
|    /api/ledger/verify) + 15s TTL / 60s SWR Edge Cache (0 Render wakes!)     |
|  - Suite cron delegated solely to JPili/actguard (zero duplicate wakeups)   |
+------------------+-----------------------------------+----------------------+
                   | X-Origin-Secret + traceparent     | Direct HTTPS SQL Read
                   v                                   v
+--------------------------------------+   +----------------------------------+
|  Consolidated 1-Container Render Pod |   |  Neon PostgreSQL (or SQLite sim) |
|  (docker/Dockerfile <=512MB)         |   |  - otel_spans (<= 5,000 ring)    |
|  - PID 1: ghcr.io/jpili/actguard     |-->|  - veriledger_events (SHA-256    |
|  - gRPC/REST: ghcr.io/jpili/veriledger   |    hash chain + advisory lock)   |
|  - Lazy FastAPI chaos-engine (1 wkr, |   +----------------------------------+
|    pure-HTTP OTLP, 0 grpcio, 5m reap)|
+--------------------------------------+
                   |
   +---------------+---------------+-------------------+
   v               v               v                   v
Helm v3 Chart   GCP OpenTofu    AWS OpenTofu       Standalone CI Target
(charts/)       (infra/gcp/)    (infra/aws/)       (--target standalone-ci)
PDB/HPA/NetPol  Cloud Run HTTP2 VPC/IRSA/RDS/      Self-contained Go supervisor
OTel Collector  Zero-idle GKE   MSK/EKS + mock     + Rust verifier + FastAPI
```

```mermaid
flowchart LR
  UI["Static Web Console (web/out)"] -->|Same-Origin JSON| Edge["Cloudflare Worker + GlobalGateDO (edge/)"]
  Edge -->|"2500ms Timeout -> 202 warming_up or Proxy + X-Origin-Secret"| Engine["Consolidated Render Pod (actguard PID 1 + veriledger + lazy chaos-engine)"]
  Edge -->|"Direct HTTPS Neon Read (15s TTL / 60s SWR, 0 Render wakes)"| Neon["Neon Postgres / SQLite Ring Buffer"]
  Engine -->|"Pure-HTTP OTLP + Advisory Lock"| Neon
```

---

## Repository Layout

| Path | Purpose |
| :--- | :--- |
| `contracts/` | Canonical JSON Schemas (`actguard.v1.json`, `veriledger.v1.json`, `presets.v1.json`), mirrored protobuf contracts (`proto/`), and shared-Neon DDL (`otel_spans.sql`). |
| `docs/adr/` | Four Architecture Decision Records covering Edge Gate/202, pure-HTTP OTLP/ring buffer, dual-cloud zero-idle OpenTofu, and exogenous oracle/ledger. |
| `services/chaos-engine/` | FastAPI + Pydantic v2 chaos simulator, exogenous deterministic oracle, SHA-256 hash-chained ledger, pure-HTTP OTLP emitter (`0` `grpcio`), and dual-mode storage. |
| `edge/` | Cloudflare Workers gateway (`wrangler.jsonc`), Free SQLite `GlobalGateDO`, non-loopback/non-IP origin guard, `2500ms` timeout -> `202`, direct Neon HTTP reads (`/api/spans`, `/api/ledger`, `/api/snapshot`, `/api/ledger/verify`), and exported `kafka-heartbeat.ts` (opt-in standalone; `JPili/actguard` owns the suite's sole `12h` cron). |
| `web/` | Static Next.js (`output: 'export'`) Chaos & W3C Trace Waterfall Console with cross-console suite navigation strip, `202` polling state machine, and Artifact Explorer. |
| `charts/actguard/` | Production-hardened Helm v3 chart (`PDB`, `HPA`, default-deny `NetworkPolicy`, non-root `readOnlyRootFilesystem`, OTel Collector). |
| `infra/gcp/` & `infra/aws/` | Modular OpenTofu 1.8+ IaC with zero-idle GCP constraints (`min_instance_count=0`, `max_instance_count=2`, `cpu_idle=true`) and `tests/*.tftest.hcl` using native `mock_provider` assertions. |
| `docker/` | Multi-target `<= 512 MB` `Dockerfile`: default `render-consolidated` target pulling real `ghcr.io/jpili/actguard:latest` + `ghcr.io/jpili/veriledger:latest` + lazy-spawned `chaos-engine`, plus self-contained `--target standalone-ci` (with 5-minute idle child reaper) for `kind-chaos` CI and local `docker-compose.yml`. |
| `benchmarks/` | `k6` load/pod-kill chaos scripts and offline Python benchmark (`bench_local.py`) used by `make bench`. |
| `.github/workflows/ci.yml` | Full CI matrix: Python, Edge/Web/Playwright, design/edge-config hygiene, Helm/OpenTofu/Checkov/TFLint, container soak (`trivy-action@v0.36.0`), 3-node `kind` pod-kill chaos, and `gitleaks-action@v2.3.9`. |

---

## Quickstart

### 1. Standalone Local Mode (Zero Cloud Credentials Required)

```bash
# 1. Initialize lean Python .venv + Node dependencies (skips Playwright Chromium download)
make setup

# 2. Run Python chaos engine, Edge gateway, and Web console unit tests + static build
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

### 3. Docker, Helm & Edge Deployment (CI / Cloud)

- **Consolidated 1-Container Render Image (default target):**
  `docker build -f docker/Dockerfile -t actguard-render:latest .`
- **Self-Contained CI / Local Sandbox (`--target standalone-ci`):**
  `docker build --target standalone-ci -f docker/Dockerfile -t actguard-chaos:ci .`
- **Docker Compose (local sandbox):** `docker compose -f docker/docker-compose.yml up --build`
- **Helm (`kind` 3-node chaos overlay):** `helm upgrade --install actguard charts/actguard -f charts/actguard/values-kind.yaml`
- **Cloudflare Workers + Static Assets:** `cd web && npm run build && cd ../edge && npx wrangler deploy`
  *(Configure `ENGINE_BASE_URL`, `ORIGIN_SECRET`, and `NEON_HTTP_URL` via `wrangler secret put`; never set loopback `127.0.0.1`.)*
- **OpenTofu Validation (`infra/gcp` & `infra/aws`):** `tofu init -backend=false && tofu test`

---

## Verification Matrix

| Layer | Local Verification | Delegated to GitHub Actions (`ci.yml`) |
| :--- | :--- | :--- |
| `services/chaos-engine/` | `pytest`, `ruff check`, `mypy --strict`, `bandit -r`, zero-`grpcio` check | Same + container `512m / 0.1 vCPU` soak |
| `edge/` | `tsc --noEmit --strict`, `vitest run` (Node SQLite/RateLimit shims, 1003 & Neon tests) | Same |
| `web/` | `tsc --noEmit --strict`, `vitest run`, `next build`, Playwright E2E (`/usr/bin/google-chrome`) | Same |
| `charts/actguard/` | Python YAML/schema validation (`test_iac_static.py`) | `helm lint`, `helm template`, 3-node `kind` pod-kill chaos |
| `infra/gcp/` & `infra/aws/` | Python HCL2/structural checks (`test_iac_static.py`) | `tofu test` (`mock_provider`), `tflint`, `checkov` (`soft_fail: false`) |
| `docker/` & `benchmarks/` | Python syntax/Dockerfile/bench checks + `bench_local.py` | Multi-stage build (`--target standalone-ci`), `trivy@v0.36.0`, `k6` load & pod-kill chaos + Rust verifier |
| Repo Hygiene & OPSEC | `make opsec-check` (`0` `__pycache__`/`*.pyc`, `0` OPSEC matches) | `gitleaks-action@v2.3.9` + design/edge-config hygiene gate |

---

## Known Limitations & Non-Goals

- **Local Binary Delegation to CI:** Heavy infrastructure binaries (`docker`, `helm`, `tofu`, `kind`, `kubectl`, `k6`, `tflint`, `checkov`, `trivy`, `gitleaks`, `wrangler`, `go`, `rustc`) are not required on the local workstation; local checks validate structure, schemas, and Python/TypeScript runtime behavior, while binary builds, container soaks, and `kind` cluster chaos execute in GitHub Actions.
- **Simulator vs. Live Cloud Behavior:** In standalone `demo` mode (`target_mode: "standalone_simulator"`), fault injections (`500` bursts, `202` warm-ups, duplicate webhooks, timeouts, tamper probes) execute deterministically in-process and persist to SQLite when `DATABASE_URL` / `NEON_HTTP_URL` is unset. Live multi-pod PostgreSQL `pg_advisory_xact_lock` behavior is verified under the CI 3-node `kind` job.
- **Zero-Idle GCP Constraints:** `infra/gcp/` defaults `enable_ephemeral_gke = false` and Cloud Run `min_instance_count = 0`, `max_instance_count = 2`, `cpu_idle = true` with zero idle Cloud SQL, Cloud NAT, External ALB, or GCE VMs to enforce a `$0.00/mo` steady-state cost floor. Ephemeral Spot GKE bursts are hard-capped at `<= 4h` TTL and `<= $5.00` default (`$8.00` hard cap).
- **Non-Goals:**
  - Does **not** re-implement `ActGuard` or `VeriLedger` core product engines; production consolidation pulls their official GHCR images directly.
  - Does **not** invoke any LLM APIs or agent runtimes; all chaos scenarios and oracle verdicts are 100% exogenous and deterministic.
  - Does **not** probe external/third-party URLs; `target_mode` is locked to `standalone_simulator` in `demo` mode.

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
