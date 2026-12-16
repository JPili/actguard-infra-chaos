# ActGuard Chaos & VeriLedger Benchmarks

Deterministic load, idempotency replay, cold-start `202` handling, and pod-kill chaos benchmarks for `actguard-infra-chaos`.

## Quick Start (`make bench`)

`make bench` automatically uses `k6` when installed on `$PATH`, and falls back to the zero-dependency offline Python ASGI harness (`benchmarks/bench_local.py`) when `k6` is absent locally:

```bash
make bench
```

Run the offline Python benchmark directly (zero bytecode):

```bash
PYTHONDONTWRITEBYTECODE=1 services/chaos-engine/.venv/bin/python -B benchmarks/bench_local.py
```

## Scripts

| File | Purpose | Target |
|---|---|---|
| `benchmarks/bench_local.py` | Offline ASGI benchmark across all 5 presets + duplicate idempotency replay + `/v1/ledger/verify` | In-process `services/chaos-engine` |
| `benchmarks/k6-chaos-load.js` | `k6` steady load + replay + `202` warm-up polling script | Docker / Compose / local server |
| `benchmarks/k6-kind-pod-kill.js` | `k6` load script executed during 3-node `kind` `kubectl delete pod` chaos | 3-replica Kubernetes + Postgres |

## Thresholds & Invariants

- **Presets Covered:** `preset-http-500-burst`, `preset-cold-start-202`, `preset-duplicate-webhook`, `preset-timeout-circuit`, `preset-tamper-reject`.
- **Idempotency / Zero Double-Write:** Replaying `(preset_id, idempotency_key)` MUST return `idempotent_replay: true` and commit `0` extra `veriledger.v1` rows.
- **Chain Integrity:** `GET /v1/ledger/verify` MUST return `chain_intact: true` before and after pod kills.
- **Latency & Error Budgets (`k6-chaos-load.js`):** `p(95) < 2000ms`, `http_req_failed < 0.05` (with `200` and `202` registered as expected statuses).

## Running `k6` Against Docker Sandbox

```bash
k6 run -e BASE_URL=http://127.0.0.1:8000 -e ORIGIN_SECRET=dev-origin-secret-actguard benchmarks/k6-chaos-load.js
```
