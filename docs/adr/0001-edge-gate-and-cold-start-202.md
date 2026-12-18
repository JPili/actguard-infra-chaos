# ADR 0001: Edge Gate, Free SQLite Durable Object & Explicit `202` Cold-Start State Machine

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The interactive Chaos & Trace Console (`web/`, static `output: 'export'`) fronts an upstream Python FastAPI chaos engine deployed on scale-to-zero compute (Cloud Run `min_instance_count = 0` or Render free-tier web service). Cold starts on free/zero-idle runtimes regularly take 15-50 seconds. Naive browser `fetch()` requests that hang on a single HTTP connection either hit gateway timeouts, trigger duplicate user retries (risking double-writes or thundering-herd wake storms), or stall the UI without feedback. Simultaneously, public demo traffic must be tightly bounded at the edge without paid Redis/KV add-ons.

## Decision

1. **Cloudflare Workers with Static Assets (`edge/wrangler.jsonc`):** Serve `web/out/` directly from Workers Static Assets (static edge delivery) and route `/api/*` + `/actguard.v1.ChaosService/*` through the Worker entrypoint rather than Pages Functions, enabling native `[[ratelimits]]` and Durable Objects in one deployable unit.
2. **Two-Tier Edge Rate Limiting:**
   - Per-IP native `[[ratelimits]]` (`6 req / 60s / IP`) applied strictly to mutating routes (`POST /api/chaos/*`, `POST /api/webhooks/stripe-test`, `POST /actguard.v1.ChaosService/*`), leaving read/poll routes (`/api/readyz`, `/api/chaos/runs/*`, `/api/spans`, `/api/ledger*`) exempt so polling never self-DDoS triggers `429`.
   - Global Free SQLite `GlobalGateDO` (`30 req / 60s` global cap via `gate_hits` SQLite table).
3. **Single-Flight Render-Wake Latch & Two-Phase `202 Accepted` Contract:**
   - `GlobalGateDO` tracks `wake_state` (`idle | waking | ready`) and holds a single in-flight upstream wake probe (`/readyz` or Render deploy hook).
   - Concurrent callers arriving during `waking` or upstream `engine_warmup` receive an immediate `202 Accepted` (`status: "warming_up"`, `phase: "edge_wake" | "engine_warmup"`, `retry_after_ms: 3000`, `Retry-After: 3`, `Cache-Control: no-store`).
   - `GET /api/chaos/runs/{idempotency_key}` is intercepted with `202 warming_up` while `wake_state === "waking"` so clients never observe spurious `404` responses.
4. **Strict Ingress Guards:** Enforce `Sec-Fetch-Site: same-origin` (with explicit same-host `Origin` fallback for non-browser tests, and HMAC exemption on `/api/webhooks/stripe-test`), `<= 16 KB` body limit before JSON parsing (`413`), `415` strict `application/json`, static preset allowlist, and test-mode-only `whsec_test_*` webhook validation.

## Consequences

- **Positive:** Zero 60s hanging browser `fetch()` calls, bounded upstream wake concurrency (`1` wake probe regardless of burst size), `$0.00/mo` Durable Object cost via Free SQLite DOs, and deterministic client state transitions (`idle -> requesting -> warming_up -> completed | error | cancelled`).
- **Negative:** Requires clients (`web/src/lib/api-client.ts`) and benchmarks (`k6`, `bench_local.py`) to implement explicit `202` polling against `/api/readyz` (for `edge_wake`) or `/api/chaos/runs/{idempotency_key}` (for `engine_warmup`).

## Alternatives Rejected

- **Blocking reverse-proxy timeout extension:** Rejected because browsers/CDNs drop long-held connections unpredictably and concurrent clicks stack cold-start memory spikes.
- **Cloudflare Pages Functions:** Rejected because native `[[ratelimits]]` and SQLite-backed Durable Objects bindings are first-class in Workers with Static Assets (`wrangler.jsonc`) without maintaining separate DO worker deployments.
- **External Redis rate limiter (Upstash/Memorystore):** Rejected due to added network hop, external credential coupling, and non-zero idle cost.
