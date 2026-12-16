# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Next.js 15 App Router static export (`output: 'export'`) + TypeScript + CSS custom properties

## Users

Infrastructure engineers, site reliability engineers (SREs), and technical evaluators inspecting ActGuard's deterministic chaos engine, Cloudflare Workers edge gate, and VeriLedger tamper-evident trace and ledger proofs. *(Inferred from `ORIGINAL_REQUEST.md` and `SPEC.md` in an unattended build session.)*

## Product Purpose

Deliver an instant-load (`<50ms` TTFB from Cloudflare Static Assets) Chaos & W3C Trace Waterfall console (`actguard-infra-chaos`) where operators trigger five deterministic non-LLM chaos/eval presets, observe explicit `202 Accepted` cold-start recovery without 60-second browser fetch hangs, verify exogenous oracle assertions and `veriledger.v1` SHA-256 hash chains, drill down into W3C OpenTelemetry spans (`otel_spans`), and inspect the self-hosting Helm, OpenTofu, and Docker manifests that deploy the stack.

## Positioning

Unlike generic APM dashboards or scripted product demos, every action in this console speaks real `actguard.v1` and `veriledger.v1` wire contracts: single-flight `202` edge-wake and engine-warmup polling, strict `idempotency_key` deduplication proving zero double-writes, deterministic OTel header redaction (`[REDACTED]`), and direct side-by-side inspection of the infrastructure manifests that enforce those guarantees.

## Operating Context

Operates in standalone `demo` integrity mode (`target_mode: "standalone_simulator"`). When mounted behind the Cloudflare Workers edge gateway (`edge/`), mutations flow through `POST /api/chaos/run` with `6/60s/IP` native rate limits and `GlobalGateDO` (`30/60s` global cap + single-flight wake latch), while trace and ledger reads (`GET /api/spans`, `GET /api/ledger`) use edge-cached Neon HTTP or SQLite ring-buffer data (`<= 5,000` rows). When opened directly from static `web/out/` without an active backend, the console hydrates immediately with deterministic baseline trace/ledger fixtures, supports offline simulation fallback for all 5 presets, and exposes `?state=default|warming_up|oracle_pass|waterfall_inspect` hooks for deterministic verification across desktop (`1440px`) and mobile (`390px`) viewports.

## Capabilities and Constraints

- **Five Canonical Presets (`contracts/presets.v1.json`):** `preset-http-500-burst`, `preset-cold-start-202`, `preset-duplicate-webhook`, `preset-timeout-circuit`, and `preset-tamper-reject`.
- **Explicit `202` Warm-Up State Machine:** Handles both `phase: "edge_wake"` (polls `/api/readyz` then replays `POST /api/chaos/run` once) and `phase: "engine_warmup"` (polls `/api/chaos/runs/{idempotency_key}`) with `retry_after_ms: 3000`, `AbortController` (`8s` per-hop timeout, max `10` attempts), `aria-live="polite"` status banner, and user cancellation.
- **Idempotent Replay Verification:** Exposes active `idempotency_key` and a dedicated replay control proving `idempotent_replay: true` with `0` additional ledger writes.
- **Static & Offline Constraints:** Strict `output: 'export'` static bundle; zero remote font requests (`fonts.googleapis.com` prohibited); zero LLM calls; `target_mode` locked to `standalone_simulator`; zero external credential requirements; full keyboard navigation (`Tab`, `Enter`, arrow/button focus rings).
- **Inferred Scope Note:** Specific user workflow phrasing and layout emphasis were inferred from `ORIGINAL_REQUEST.md`, `SPEC.md`, and `contracts/*.json` without an interactive user interview due to unattended execution.

## Evidence on Hand

- `contracts/actguard.v1.json`, `contracts/veriledger.v1.json`, `contracts/presets.v1.json`, and `contracts/otel_spans.sql` (canonical wire schemas, 5 presets, and `<= 5,000`-row ring buffer DDL).
- `services/chaos-engine/` (FastAPI + Pydantic v2 exogenous chaos engine, simulator, deterministic oracle, SHA-256 ledger, pure-HTTP OTLP emitter).
- `edge/` (Cloudflare Workers gateway, Free SQLite `GlobalGateDO`, `Sec-Fetch-Site` / `415` / `<= 16 KB` guards, header redaction, Neon read cache, 12h Aiven Kafka heartbeat).
- `README.md` and `docs/adr/0001..0004`.
- **Pending M4 Evidence (Explicit Absence):** `charts/actguard/`, `infra/gcp/`, `infra/aws/`, and `docker/` are authored in Milestone 4 and synced via `make sync-manifests`. Until M4 completes, `web/public/manifests/index.json` provides a verified initial manifest catalog and preview snippets aligned with `SPEC.md` §5 without inventing live cluster benchmarks or external deploy URLs.

## Product Principles

1. **Contract-Exact Transparency:** Display real `actguard.v1` and `veriledger.v1` fields, assertion outcomes, SHA-256 chain links, and `[REDACTED]` headers without decorative abstraction.
2. **Non-Blocking Cold-Start Honesty:** Never mask cold starts behind frozen spinners; make `202` retry timing, attempt counts, and cancellation immediately actionable.
3. **Signal-First Traceability:** Present nanosecond timings, trace/span IDs, and digest hashes in tabular monospace (`tabular-nums`) with parent-child causality immediately visible.
4. **Zero-Dependency Static Resilience:** Ship a lean, keyboard-accessible static export (`<50ms` TTFB, zero remote fonts, zero heavy UI kits) that works cleanly online or offline.
