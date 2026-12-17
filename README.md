# ActGuard Infra & Chaos (`actguard-infra-chaos`)

Principal-grade infrastructure kit, deterministic exogenous chaos/eval engine, Cloudflare Workers edge gateway, and static W3C Trace Waterfall console backing the **ActGuard + VeriLedger + ActGuard Infra/Chaos** capability showcase.

All local execution, tests, and UI flows run in **standalone `demo` mode** (`standalone_simulator` + in-memory/SQLite ring buffer) with zero external cloud, database, Kafka, or LLM credentials required.

**Live Console (zero-login):** https://actguard-infra-chaos-edge.basespan.workers.dev (Cloudflare Workers static edge + `GlobalGateDO` SQLite gate serving the interactive Chaos & W3C Trace Waterfall Console in Standalone Simulator mode plus the 33-manifest Helm, OpenTofu, and Docker Artifact Explorer).

---

## System Topology

```text
+-----------------------------------------------------------------------------+
|  Browser (Static Next.js 15 App Router Console — output: 'export', <50ms)   |
|  - 5 Deterministic Presets   - Explicit 202 Warm-Up State Machine           |
|  - Clickable W3C Waterfall   - Helm / OpenTofu / Docker Artifact Explorer   |
+--------------------------------------+--------------------------------------+
                                       | HTTPS (Same-Origin, <=16 KB JSON)
                                       v
+-----------------------------------------------------------------------------+
|  Cloudflare Workers Edge Gateway (edge/)                                    |
|  - Native [[ratelimits]]: 6 req / 60s / IP (mutations only)                 |
|  - GlobalGateDO (Free SQLite DO): 30 req / 60s global cap + single-flight   |
|    Render-wake latch (returns immediate 202 warming_up, never hangs 60s)    |
|  - Guards: Sec-Fetch-Site, 415 strict JSON, preset allowlist, whsec_test_*  |
|  - OTel header redaction + 15s TTL / 60s SWR Neon HTTP read cache           |
|  - Cron (0 */12 * * *): Cert/port-adaptive Aiven Kafka heartbeat self-heal   |
+------------------+-----------------------------------+----------------------+
                   | X-Origin-Secret + traceparent     | Read cache / SQL HTTP
                   v                                   v
+--------------------------------------+   +----------------------------------+
|  Python Exogenous Chaos Engine       |   |  Neon PostgreSQL (or SQLite sim) |
|  (services/chaos-engine/)            |   |  - otel_spans (<= 5,000 ring)    |
|  - FastAPI + Pydantic v2 + uvloop    |-->|  - veriledger_events (SHA-256    |
|  - Pure-HTTP OTLP (zero grpcio)      |   |    hash chain + advisory lock)   |
|  - 5 Non-LLM Fault/Oracle Presets    |   +----------------------------------+
+--------------------------------------+
                   |
   +---------------+---------------+-------------------+
   v               v               v                   v
Helm v3 Chart   GCP OpenTofu    AWS OpenTofu       Multi-Stage Docker
(charts/)       (infra/gcp/)    (infra/aws/)       (docker/)
PDB/HPA/NetPol  Cloud Run HTTP2 VPC/IRSA/RDS/      Go PID 1 + Rust verifier
OTel Collector  Zero-idle GKE   MSK/EKS + mock     + lazy-spawn FastAPI
```

```mermaid
flowchart LR
  UI["Static Web Console (web/out)"] -->|Same-Origin JSON| Edge["Cloudflare Worker + GlobalGateDO (edge/)"]
  Edge -->|202 warming_up or Proxy + X-Origin-Secret| Engine["FastAPI Chaos Engine (services/chaos-engine/)"]
  Edge -->|15s TTL / 60s SWR Read| Neon["Neon Postgres / SQLite Ring Buffer"]
  Engine -->|Pure-HTTP OTLP + Advisory Lock| Neon
  Cron["12h Scheduled Trigger"] --> Edge
```

---

## Repository Layout

| Path | Purpose |
| :--- | :--- |
| `contracts/` | Canonical JSON Schemas (`actguard.v1.json`, `veriledger.v1.json`, `presets.v1.json`), mirrored Repo 1 protobuf contracts (`proto/`), and shared-Neon DDL (`otel_spans.sql`). |
| `docs/adr/` | Four Architecture Decision Records covering Edge Gate/202, pure-HTTP OTLP/ring buffer, dual-cloud zero-idle OpenTofu, and exogenous oracle/ledger. |
| `services/chaos-engine/` | FastAPI + Pydantic v2 chaos simulator, exogenous deterministic oracle, SHA-256 hash-chained ledger, pure-HTTP OTLP emitter, and dual-mode storage. |
| `edge/` | Cloudflare Workers gateway (`wrangler.jsonc`), Free SQLite `GlobalGateDO`, request guards, header redaction, Neon read cache, and 12h Aiven Kafka heartbeat. |
| `web/` | Static Next.js (`output: 'export'`) Chaos & W3C Trace Waterfall Console with `202` polling state machine and Artifact Explorer. |
| `charts/actguard/` | Production-hardened Helm v3 chart (`PDB`, `HPA`, default-deny `NetworkPolicy`, non-root `readOnlyRootFilesystem`, OTel Collector). |
| `infra/gcp/` & `infra/aws/` | Modular OpenTofu 1.8+ IaC with zero-idle GCP constraints and `tests/*.tftest.hcl` using native `mock_provider` assertions. |
| `docker/` | Consolidated `<= 512 MB / 0.1 vCPU` sandbox (Go PID 1 supervisor + Rust SHA-256 verifier + lazy-spawn FastAPI) and `docker-compose.yml`. |
| `benchmarks/` | `k6` load/pod-kill chaos scripts and offline Python benchmark (`bench_local.py`) used by `make bench`. |
| `.github/workflows/ci.yml` | Full CI matrix: Python, Edge/Web/Playwright, Helm/OpenTofu/Checkov/TFLint, container soak, 3-node `kind` pod-kill chaos, and Gitleaks. |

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

- **Docker Compose:** `docker compose -f docker/docker-compose.yml up --build`
- **Helm (`kind` 3-node chaos overlay):** `helm upgrade --install actguard charts/actguard -f charts/actguard/values-kind.yaml`
- **Cloudflare Workers + Static Assets:** `cd web && npm run build && cd ../edge && npx wrangler deploy`
- **OpenTofu Validation (`infra/gcp` & `infra/aws`):** `tofu init -backend=false && tofu test`

---

## Verification Matrix

| Layer | Local Verification | Delegated to GitHub Actions (`ci.yml`) |
| :--- | :--- | :--- |
| `services/chaos-engine/` | `pytest`, `ruff check`, `mypy --strict`, `bandit -r`, zero-`grpcio` check | Same + container `512m / 0.1 vCPU` soak |
| `edge/` | `tsc --noEmit --strict`, `vitest run` (Node SQLite/RateLimit shims) | Same |
| `web/` | `tsc --noEmit --strict`, `vitest run`, `next build`, Playwright E2E (`/usr/bin/google-chrome`), `impeccable` shots | Same |
| `charts/actguard/` | Python YAML/schema validation (`test_iac_static.py`) | `helm lint`, `helm template`, 3-node `kind` pod-kill chaos |
| `infra/gcp/` & `infra/aws/` | Python HCL2/structural checks (`test_iac_static.py`) | `tofu test` (`mock_provider`), `tflint`, `checkov` (`soft_fail: false`) |
| `docker/` & `benchmarks/` | Python syntax/Dockerfile/bench checks + `bench_local.py` | Multi-stage build, `trivy`, `k6` load & pod-kill chaos + Rust verifier |
| Repo Hygiene & OPSEC | `make opsec-check` (`0` `__pycache__`/`*.pyc`, `0` OPSEC matches) | `gitleaks detect --no-git --config .gitleaks.toml` |

---

## Known Limitations & Non-Goals

- **Local Binary Delegation to CI:** Heavy infrastructure binaries (`docker`, `helm`, `tofu`, `kind`, `kubectl`, `k6`, `tflint`, `checkov`, `trivy`, `gitleaks`, `wrangler`, `go`, `rustc`) are intentionally not required on the local workstation; local checks validate structure, schemas, and Python/TypeScript runtime behavior, while binary builds, container soaks, and `kind` cluster chaos execute in GitHub Actions (`4 vCPU / 16 GB RAM`).
- **Simulator vs. Live Cloud Behavior:** In standalone `demo` mode (`target_mode: "standalone_simulator"`), fault injections (`500` bursts, `202` warm-ups, duplicate webhooks, timeouts, tamper probes) execute deterministically in-process and persist to SQLite when `DATABASE_URL` / `NEON_HTTP_URL` is unset. Live multi-pod PostgreSQL `pg_advisory_xact_lock` behavior is verified under the CI 3-node `kind` job rather than on a single-node workstation.
- **Zero-Idle GCP Constraints:** `infra/gcp/` defaults `enable_ephemeral_gke = false` and Cloud Run `min_instance_count = 0` with zero idle Cloud SQL, Cloud NAT, External ALB, or GCE VMs to enforce a `$0.00/mo` steady-state cost floor. Ephemeral Spot GKE bursts are hard-capped at `<= 4h` TTL and `<= $5.00` default (`$8.00` hard cap).
- **Non-Goals:**
  - Does **not** rebuild `ActGuard` or `VeriLedger` core product engines or import external sibling repositories.
  - Does **not** invoke any LLM APIs or agent runtimes; all chaos scenarios and oracle verdicts are 100% exogenous and deterministic.
  - Does **not** probe external/third-party URLs; `target_mode` is locked to `standalone_simulator` in `demo` mode.

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
