# ADR 0004: Exogenous Deterministic Oracle & Hash-Chained Idempotent Ledger (`veriledger.v1`)

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Evaluating chaos resilience using an LLM-as-a-judge introduces non-determinism, latency, API key dependencies, and prompt-injection/cost risk. Similarly, executing chaos retries or replaying webhooks across multi-replica pods (e.g. a 3-node `kind` cluster experiencing `kubectl delete pod` mid-load) risks duplicate ledger writes or broken hash chains unless sequence allocation and idempotency checks share an atomic serialization boundary.

## Decision

1. **100% Exogenous Deterministic Oracle (`services/chaos-engine/app/oracle.py`):**
   - Zero LLM SDKs or model calls exist anywhere in the repository.
   - All 5 presets (`contracts/presets.v1.json`) assert concrete, measurable invariants: bounded retry attempt count, exact single ledger commit per `idempotency_key`, deadline enforcement (`<= 1600ms`), circuit-breaker state, SHA-256 chain continuity, and header redaction (`[REDACTED]`).
2. **Hash-Chained Ledger (`contracts/veriledger.v1.json`):**
   - Each committed run produces at most one `LedgerEvent` keyed by `UNIQUE(idempotency_key)`.
   - Replaying the same `(preset_id, idempotency_key)` returns the cached `ChaosRunResponse` with `idempotent_replay: true` and `0` new ledger writes; reusing an `idempotency_key` with a different `preset_id` returns `409 Conflict` (`IDEMPOTENCY_KEY_MISMATCH`).
   - Canonical digest across Python, TypeScript, and the Rust verifier (`docker/verifier/`):
     `sha256:` + hex SHA-256 of compact sorted UTF-8 JSON `{"idempotency_key":...,"preset_id":...,"prev_hash":...,"run_id":...,"seq":...,"trace_id":...,"verdict":...}` with genesis `prev_hash = "sha256:" + ("0" * 64)`.
3. **Dual-Mode Concurrency Control:**
   - **Standalone SQLite mode:** `UNIQUE(idempotency_key)` + `BEGIN IMMEDIATE` + in-process `asyncio.Lock`.
   - **Multi-replica PostgreSQL / Neon mode:** `BEGIN` + `SELECT pg_advisory_xact_lock(hashtext('veriledger_append'))` + `UNIQUE(idempotency_key)`, serializing concurrent `seq` / `prev_hash` appends across Kubernetes pods during pod-kill chaos.

## Consequences

- **Positive:** Identical cryptographic verification across Python, TypeScript, and Rust; 0% LLM variance or API cost; zero double-writes or chain forks under concurrent load and pod kills.
- **Negative:** Advisory-lock serialization bounds raw write throughput on `veriledger_events` to single-writer transaction latency per commit, which is well within chaos-eval traffic rates (`6/60s/IP`, `30/60s` global).

## Alternatives Rejected

- **LLM-based trace grading:** Rejected due to non-determinism, external API key requirements, and inability to run offline in CI.
- **Application-level-only idempotency checks without DB advisory locks:** Rejected because concurrent multi-pod replicas could race between reading `head_hash` and inserting `seq + 1`, breaking the linear SHA-256 chain.
