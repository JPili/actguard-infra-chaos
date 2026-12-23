# ADR 0005: Embedded `chDB` `Q1..Q4`, Hypothesis RLVR Oracle, Hardened `U4` 3-Node OpenTofu, and Edge `OfflineChaosSimulator`

- **Status:** Accepted
- **Date:** 2026-12-23
- **Scope:** `services/chaos-engine/app/`, `contracts/`, `docker/Dockerfile`, `infra/gcp-benchmark/`, `edge/`, `web/`

## Context

Extending `actguard-infra-chaos` into a unified evaluation and telemetry workbench introduced four requirements:

1. **OLAP span analytics (`Q1..Q4`) without an always-on ClickHouse server:** Evaluators needed interactive ClickHouse rollup queries (`quantileMerge(0.50/0.95/0.99)`, minute buckets, slowest spans, and redaction audits) inside a zero-idle Cloud Run container (`chaos-eval`, `1 vCPU / 2 GiB`) without impacting `standalone-ci`'s `<= 512 MB` memory soak.
2. **Deterministic RLVR reward grading with zero LLM calls:** Chaos policy evaluation needed reproducible `0`/`1` binary rewards with exact OTel span diffs and hash-chain checks.
3. **Hardened multi-silicon ephemeral benchmarking (`U4`):** Benchmarking across Sapphire Rapids (`c3-standard-4`), nested-virtualization Ice Lake (`n2-standard-4` `/dev/kvm`), and loadgen (`e2-standard-4`) required strict `< 3h` TTL deletion, `GVNIC`, and credit-excluded GCP budget filters (`projects/${PROJECT_NUMBER}`).
4. **Edge resilience on `*.workers.dev`:** `caches.default` acts as a no-op on `*.workers.dev`, and upstream billing-pause (`402`/`403`/`404`) or `FALLBACK_KV` states needed immediate `HTTP 200` degradation across chaos runs, `chDB`, and RLVR routes.

## Decision

1. **Lazy-Imported Embedded `chDB` `Q1..Q4` + `chaos-eval` Target:**
   - Bundle `contracts/clickhouse_otel_sink.sql` and `contracts/actguard_otel_spans_seed.parquet` (`<= 25 MB` disk / `<= 5,000` spans).
   - `services/chaos-engine/app/chdb_analytics.py` imports `chdb` lazily only on `GET /v1/analytics/chdb`, enforces parameterized `Q1..Q4` queries with `SETTINGS max_memory_usage=512000000, max_execution_time=2`, and falls back cleanly to `clickhouse local` or deterministic analytical parity (`edge-sim`) if `chdb` is missing or cold-starts past `6.0s`.
   - `docker/Dockerfile` adds `AS chaos-eval` (`PORT=8080`, `uvicorn` 1 worker + `uvloop`, zero GHCR pulls of sibling images) while preserving `standalone-ci` (`PORT=8000`) and `render-consolidated`.

2. **Deterministic Hypothesis RLVR Binary Grader (`services/chaos-engine/app/rlvr.py`):**
   - `POST /v1/evals/rlvr` runs Hypothesis property generation and shadow-replay OTel comparison, asserting span signature parity, exogenous oracle verdict, sensitive-header redaction (`[REDACTED]`), and SHA-256 ledger integrity, returning `{reward: 0 | 1, passed_cases, total_cases, failed_invariant, trace_diff}`.

3. **Hardened `U4` 3-Node OpenTofu (`infra/gcp-benchmark/`):**
   - Provision 3 On-Demand VMs (`12 vCPU <= 32`): `bench-c3` (`c3-standard-4`, `nic_type = "GVNIC"`), `bench-n2-kvm` (`n2-standard-4`, `enable_nested_virtualization = true` for `/dev/kvm` Firecracker v1.10.1), and `bench-e2-load` (`e2-standard-4`).
   - Enforce `automatic_restart = false`, `on_host_maintenance = "TERMINATE"`, `instance_termination_action = "DELETE"`, `max_run_duration <= 10800s`, `shutdown -h +175`, `purpose = "ephemeral-benchmark"`, and `google_billing_budget.benchmark_cap` filtered to `projects/${data.google_project.this.number}` with `credit_types_treatment = "EXCLUDE_ALL_CREDITS"`.

4. **L1/L2 Cache, Read/Mutation Limiters & Tier-2 `OfflineChaosSimulator` (`edge/`):**
   - Replace `caches.default` with L1 isolate RAM (`15s`/`60s`) backed by L2 `GlobalGateDO` SQLite `snapshot_cache`.
   - Enforce `DAILY_WRITE_QUOTA = "300"` and `11.5h/UTC-day` (`41,400,000 ms`) Neon awake tracking before Neon queries, separate `CHAOS_RATE_LIMITER` (`6/60s`) from `RL_READ_IP` (`60/60s`), fail fast on `402`/`403`/`404` wake probes (while preserving structured app-`403` JSON errors on direct proxy), wire `/api/analytics/chdb` + `/api/evals/rlvr`, and serve `OfflineChaosSimulator` `HTTP 200` fallback responses with `X-Demo-Runtime` and `X-Fallback-Reason`.

## Consequences

- **Positive:** Interactive `Q1..Q4` analytics and RLVR evaluation run cleanly in both Cloud Run (`chaos-eval`) and `$0.00` edge fallback mode, `standalone-ci` keeps its `512 MB` memory ceiling, and `U4` benchmarks cannot linger past 3 hours or bypass credit-excluded budget filters.
- **Negative:** Live `chdb` C++ wheel execution and `tofu test` rely on GitHub Actions CI or Cloud Run when those binaries are absent locally, and Tier-2 `OfflineChaosSimulator` executions do not persist across browser sessions.
