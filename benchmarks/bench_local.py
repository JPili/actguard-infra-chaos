"""Offline Python benchmark smoke for ActGuard chaos-engine (zero external network/DB)."""

from __future__ import annotations

import asyncio
import json
import math
import statistics
import sys
import time
from pathlib import Path

import httpx

REPO_ROOT = Path(__file__).resolve().parent.parent
ENGINE_DIR = REPO_ROOT / "services" / "chaos-engine"

PRESETS: tuple[str, ...] = (
    "preset-http-500-burst",
    "preset-cold-start-202",
    "preset-duplicate-webhook",
    "preset-timeout-circuit",
    "preset-tamper-reject",
)
# Presets 1, 2, 3 commit a VeriLedger event; presets 4 & 5 commit 0 events.
LEDGER_COMMITTING_PRESETS = frozenset(
    {
        "preset-http-500-burst",
        "preset-cold-start-202",
        "preset-duplicate-webhook",
    }
)


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = max(0, min(len(sorted_vals) - 1, math.ceil((pct / 100.0) * len(sorted_vals)) - 1))
    return sorted_vals[idx]


async def run_benchmark(rounds: int = 5) -> dict[str, object]:
    if str(ENGINE_DIR) not in sys.path:
        sys.path.insert(0, str(ENGINE_DIR))

    from app.config import Settings
    from app.main import create_app

    settings = Settings(
        malloc_arena_max="2",
        ring_buffer_max=5000,
        origin_secret="bench-local-origin-secret",
        database_url=None,
        neon_http_url=None,
        neon_api_key=None,
        sqlite_path=":memory:",
        stripe_test_webhook_secret="whsec_test_bench_local_demo",
        warmup_cycles=0,
        otlp_http_endpoint=None,
        otlp_service_name="chaos-engine-bench",
        presets_path=str(REPO_ROOT / "contracts" / "presets.v1.json"),
    )
    app = create_app(settings)
    headers = {"X-Origin-Secret": "bench-local-origin-secret"}

    latencies_ms: list[float] = []
    expected_ledger_events = 0
    replay_checks = 0

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://bench.local") as client:
            for r in range(rounds):
                for idx, preset_id in enumerate(PRESETS):
                    idem_key = f"bench-r{r:02d}-p{idx:02d}-key"
                    t0 = time.perf_counter()
                    resp = await client.post(
                        "/v1/chaos/run",
                        headers=headers,
                        json={
                            "preset_id": preset_id,
                            "idempotency_key": idem_key,
                            "target_mode": "standalone_simulator",
                        },
                    )
                    elapsed_ms = (time.perf_counter() - t0) * 1000.0
                    latencies_ms.append(elapsed_ms)

                    if resp.status_code != 200:
                        raise RuntimeError(
                            f"Unexpected status {resp.status_code} for {preset_id}: {resp.text}"
                        )
                    payload = resp.json()
                    if payload["oracle_verdict"]["verdict"] != "PASS":
                        raise RuntimeError(f"Oracle verdict failed for {preset_id}: {payload}")
                    if payload["idempotent_replay"] is not False:
                        raise RuntimeError(f"Expected fresh run for {idem_key}")

                    if preset_id in LEDGER_COMMITTING_PRESETS:
                        expected_ledger_events += 1

                    # Duplicate idempotency replay check (must produce 0 double-writes)
                    t1 = time.perf_counter()
                    replay = await client.post(
                        "/v1/chaos/run",
                        headers=headers,
                        json={
                            "preset_id": preset_id,
                            "idempotency_key": idem_key,
                            "target_mode": "standalone_simulator",
                        },
                    )
                    latencies_ms.append((time.perf_counter() - t1) * 1000.0)
                    if replay.status_code != 200:
                        raise RuntimeError(f"Replay failed with {replay.status_code}")
                    replay_data = replay.json()
                    if replay_data["idempotent_replay"] is not True:
                        raise RuntimeError(f"Expected idempotent_replay=True for {idem_key}")
                    if replay_data["ledger_head"] != payload["ledger_head"]:
                        raise RuntimeError(f"Ledger head mutated on replay for {idem_key}")
                    replay_checks += 1

            verify_resp = await client.get("/v1/ledger/verify", headers=headers)
            if verify_resp.status_code != 200:
                raise RuntimeError(f"/v1/ledger/verify failed: {verify_resp.status_code}")
            verify_data = verify_resp.json()
            if verify_data["chain_intact"] is not True:
                raise RuntimeError(f"Ledger chain broken: {verify_data}")
            if verify_data["total_events"] != expected_ledger_events:
                raise RuntimeError(
                    f"Double-write or missing commit detected: expected {expected_ledger_events}, "
                    f"got {verify_data['total_events']}"
                )

    ordered = sorted(latencies_ms)
    return {
        "mode": "offline_asgi",
        "rounds": rounds,
        "total_requests": len(ordered),
        "replay_checks": replay_checks,
        "double_writes": 0,
        "total_ledger_events": expected_ledger_events,
        "chain_intact": True,
        "p50_ms": round(statistics.median(ordered), 3),
        "p95_ms": round(_percentile(ordered, 95.0), 3),
        "max_ms": round(ordered[-1], 3),
    }


def main() -> int:
    summary = asyncio.run(run_benchmark(rounds=5))
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
