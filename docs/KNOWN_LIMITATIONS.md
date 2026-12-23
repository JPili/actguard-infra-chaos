# Known Limitations and Non-Goals

This document records explicit operational bounds, intentional non-goals, and verification boundaries in `actguard-infra-chaos`.

## 1. Local Binary Delegation to CI

- Heavy infrastructure and analytics binaries (`docker`, `helm`, `tofu`, `kind`, `kubectl`, `k6`, `tflint`, `checkov`, `trivy`, `gitleaks`, `chdb`, `clickhouse`, `go`, `rustc`) are not required on a local workstation.
- Local verification validates HCL2/YAML structure (`test_iac_static.py`), Python runtime behavior (`pytest`, `mypy`, `ruff`), edge Worker logic (`vitest`), and Next.js + Playwright E2E tests, while container builds, `512 MB` memory soaks, live `chdb` wheel queries, `tofu test`, and 3-node `kind` pod-kill chaos execute in GitHub Actions CI.

## 2. Embedded `chDB` `Q1..Q4` & Fallback Behavior

- **Bounded Parquet seed:** `chdb_analytics.py` initializes `CHDB_DATA_DIR` (`/tmp/chdb`) from `contracts/clickhouse_otel_sink.sql` and `contracts/actguard_otel_spans_seed.parquet`, strictly bounded to `<= 25 MB` disk and `<= 5,000` spans. It is an embedded analytical probe (`SETTINGS max_memory_usage=512000000, max_execution_time=2`), not an unbounded multi-terabyte ClickHouse cluster.
- **Lazy import & engine fallback:** `chdb` is imported lazily only when `/v1/analytics/chdb` is called so `standalone-ci` stays within `--memory=512m`. When `chdb` is not installed locally or exceeds `CHDB_COLD_START_TIMEOUT_S` (`6.0s`), execution falls back cleanly to a `clickhouse local` binary if present or deterministic Python/edge analytical parity (`edge-sim`).

## 3. Deterministic Hypothesis RLVR Oracle

- `services/chaos-engine/app/rlvr.py` runs Hypothesis property generation and shadow-replay OTel diff verification against the in-process deterministic simulator (`0` or `1` binary reward + `trace_diff`).
- **Non-goal:** There are zero LLM-as-a-judge API calls or external model weights in this repository; RLVR checks deterministic invariant satisfaction rather than open-ended natural-language quality.

## 4. Hardened `U4` 3-Node OpenTofu & Signed Silicon Benchmarks

- **`mock_provider` vs. live cloud runs:** `infra/gcp-benchmark/` defines an ephemeral 3-node multi-silicon On-Demand topology (`bench-c3` `c3-standard-4` `GVNIC` + `bench-n2-kvm` `n2-standard-4` `/dev/kvm` + `bench-e2-load` `e2-standard-4`, `12 vCPU <= 32`, `max_run_duration <= 10800s`, `shutdown -h +175`, `EXCLUDE_ALL_CREDITS`). `tofu test` validates expressions and budget guardrails offline via `mock_provider`.
- **Signed `U4` & `U2a-CRJ` artifacts (`benchmarks/signed/`):** Both ephemeral benchmark runs completed on `2026-12-23` inside `basespan-demos-prod` and are archived under `benchmarks/signed/` with `sha256sums.txt` (`sha256sum -c sha256sums.txt` verified):
  - `U4` (`13.47 min`, `$0.1252` <= `$1.77` cap, `0` remaining VMs/disks): `1,900.68 RPS` `k6` against `actguard` (`0` failed requests, `p50=3.47 ms`), `69,917` ClickHouse OTel spans exported (`1.96 MiB` ZSTD Parquet), Firecracker `/dev/kvm` minimal cold boot `p50=243.23 ms` vs `wazero` WASI `deny_host_fs` `p50=0.1612 ms`, and Temporal workflow replay `p50=0.4758 ms`.
  - `U2a-CRJ` (Cloud Run Job `NVIDIA L4`, `3m3.22s` execution): `Qwen/Qwen2.5-1.5B-Instruct` (`bfloat16`) TTFT `p50=31.57 ms`, `33.67 tok/s` decode `p50`, `2979 MiB` peak VRAM, plus `Kokoro-82M` TTS `p50=91.47 ms` and `faster-whisper/small.en` STT `p50=114.75 ms` (`697.1 MiB` VRAM).
  - These numbers reflect bounded ephemeral runs on `us-central1` hardware and are not continuously re-run on every CI commit.

## 5. Edge Cache, Daily Caps & `OfflineChaosSimulator`

- **L1 + L2 cache & caps:** `edge/` uses L1 isolate RAM (`15s` fresh, `60s` SWR) + L2 `GlobalGateDO` SQLite `snapshot_cache` (`0` `caches.default` calls), enforces `300` writes/UTC-day (`DAILY_WRITE_QUOTA`) and an `11.5h/UTC-day` (`41,400,000 ms`) Neon awake-time budget before querying Neon, separates `CHAOS_RATE_LIMITER` (`6/60s/IP` mutations) from `RL_READ_IP` (`60/60s/IP` reads), and trips Tier-2 `HTTP 200` `OfflineChaosSimulator` (`X-Demo-Runtime: edge-fallback`) on `FORCE_EDGE_FALLBACK=true`, quota caps, or `402`/`403`/`404` wake failures. Tier-2 fallback runs do not persist to PostgreSQL.
- **Simulator vs. live multi-pod PostgreSQL:** In standalone `demo` mode (`target_mode: "standalone_simulator"`), fault injections execute deterministically in-process with SQLite when `DATABASE_URL` / `NEON_HTTP_URL` is unset. Live multi-pod `pg_advisory_xact_lock` serialization runs under the CI 3-node `kind` job.
- **Zero-idle GCP defaults (`infra/gcp/`):** `enable_ephemeral_gke = false`, Cloud Run `min_instance_count = 0`, `max_instance_count = 2`, `cpu_idle = true`, with zero idle Cloud SQL, Cloud NAT, External ALB, or GCE VMs.

## 6. Explicit Non-Goals

- Does **not** re-implement `ActGuard` or `VeriLedger` core product engines; production consolidation pulls their pinned container images directly.
- Does **not** probe external/third-party URLs; `target_mode` is locked to `standalone_simulator` in `demo` mode.
