# ADR 0002: Pure-HTTP OTLP Export (`Zero grpcio`) & `<= 5,000`-Row Neon Ring Buffer

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The Python chaos engine (`services/chaos-engine/`) runs in constrained single-worker containers (`<= 512 MB` RAM, `0.1 vCPU`, `MALLOC_ARENA_MAX=2`, `uvicorn --workers 1 --loop uvloop`) and serverless targets (Cloud Run / Render). Standard OpenTelemetry Python gRPC exporters pull in `grpcio` (~40+ MB native C++ wheel, multi-threaded C++ polling arenas, build/ABI friction on slim images, and extra memory overhead). Additionally, storing unbounded telemetry spans in free-tier Neon PostgreSQL would eventually exhaust storage quotas.

## Decision

1. **Pure-HTTP OTLP Only (`opentelemetry-exporter-otlp-proto-http`):** Prohibit `grpcio` completely from `services/chaos-engine/pyproject.toml` (enforced via CI and `make lint`). Export OTLP spans over HTTP (`4318`) using `opentelemetry-exporter-otlp-proto-http` / `httpx`.
2. **Dual-Mode Storage with `<= 5,000`-Row `otel_spans` Ring Buffer (`contracts/otel_spans.sql`):**
   - Persist trace spans to `otel_spans` aligned verbatim to Repo 1 (`seq_id`, `trace_id`, `span_id`, `parent_span_id`, `name`, `service_name`, `status_code`, `attributes`, `start_time_ns`, `duration_ns`, `created_at`) with 64-bit decimal-string serialization on the JSON wire (`BigInt`-safe in browsers).
   - Enforce a hard `<= 5,000`-row cap after every batch insert via `enforce_otel_spans_ring_buffer()` (`OFFSET 5000 LIMIT 1`, pruning rows with `seq_id <= cutoff_seq_id`), with identical SQLite eviction in credential-free demo mode.
3. **Mandatory Header Redaction:** Both `edge/` and `services/chaos-engine/` replace values for case-insensitive keys `authorization`, `cookie`, `set-cookie`, `x-origin-secret`, `stripe-signature`, and `x-api-key` with `"[REDACTED]"` before storing span `attributes`.
4. **Edge-Cached Neon HTTP Reads:** `GET /api/spans` and `GET /api/ledger` apply `Cache-Control: public, max-age=15, stale-while-revalidate=60` at the Worker layer.

## Consequences

- **Positive:** Container image stays lean and fast to build, glibc memory fragmentation under `512 MB` stays controlled, trace waterfalls load directly from Neon/SQLite without running a heavy Jaeger/Tempo query stack, and DB disk usage stays permanently bounded.
- **Negative:** Trace retention is capped at the most recent 5,000 spans (sufficient for interactive waterfall inspection and demo bursts, unsuitable for multi-month audit retention, which belongs to `veriledger_events`).

## Alternatives Rejected

- **`opentelemetry-exporter-otlp-proto-grpc` (`grpcio`):** Rejected due to C++ native binary bloat, fork/memory overhead in 512 MB containers, and unnecessary HTTP/2 gRPC complexity for small span batches.
- **Dedicated Tempo/Jaeger + Object Storage cluster:** Rejected because it violates `$0.00/mo` steady-state constraints and adds operational footprint outside the scope of the showcase.
