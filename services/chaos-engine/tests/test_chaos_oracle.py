"""Tests for all 5 presets, exogenous deterministic oracle, and SHA-256 ledger integrity."""

from __future__ import annotations

import httpx

from app.config import Settings
from app.ledger import compute_event_hash, verify_ledger_chain
from app.main import create_app
from app.models import LedgerEvent


def _settings() -> Settings:
    return Settings(
        malloc_arena_max="2",
        ring_buffer_max=5000,
        origin_secret="secret-oracle",
        database_url=None,
        neon_http_url=None,
        neon_api_key=None,
        sqlite_path=":memory:",
        stripe_test_webhook_secret="whsec_test_oracle_demo",
        warmup_cycles=0,
        otlp_http_endpoint=None,
        otlp_service_name="chaos-engine",
        presets_path=None,
    )


async def test_all_five_presets_oracle_and_span_counts() -> None:
    expected_counts = {
        "preset-http-500-burst": 6,
        "preset-cold-start-202": 4,
        "preset-duplicate-webhook": 4,
        "preset-timeout-circuit": 4,
        "preset-tamper-reject": 3,
    }
    app = create_app(_settings())
    headers = {"X-Origin-Secret": "secret-oracle"}

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for idx, (preset_id, expected_span_count) in enumerate(
                expected_counts.items(), start=1
            ):
                resp = await client.post(
                    "/v1/chaos/run",
                    headers=headers,
                    json={
                        "preset_id": preset_id,
                        "idempotency_key": f"idem-preset-{idx:02d}-abcd",
                    },
                )
                assert resp.status_code == 200
                data = resp.json()
                assert data["schema"] == "actguard.v1"
                assert data["status"] == "completed"
                assert data["idempotent_replay"] is False
                assert data["oracle_verdict"]["verdict"] == "PASS"
                assert data["oracle_verdict"]["oracle_mode"] == "exogenous_deterministic"
                assert all(a["passed"] is True for a in data["oracle_verdict"]["assertions"])
                assert data["spans_recorded"] == expected_span_count

                spans_resp = await client.get(
                    f"/v1/spans?trace_id={data['trace_id']}&limit=50",
                    headers=headers,
                )
                assert spans_resp.status_code == 200
                assert len(spans_resp.json()["spans"]) == expected_span_count

            # Presets 1, 2, 3 commit ledger entries (total 3); presets 4, 5 commit 0
            ledger_resp = await client.get("/v1/ledger?limit=50", headers=headers)
            assert ledger_resp.status_code == 200
            ledger_data = ledger_resp.json()
            assert ledger_data["schema"] == "veriledger.v1"
            assert ledger_data["total_events"] == 3
            assert ledger_data["chain_intact"] is True

            verify_resp = await client.get("/v1/ledger/verify", headers=headers)
            assert verify_resp.status_code == 200
            assert verify_resp.json()["total_events"] == 3
            assert verify_resp.json()["chain_intact"] is True


async def test_idempotency_zero_double_write_and_409_mismatch_and_400_unknown() -> None:
    app = create_app(_settings())
    headers = {"X-Origin-Secret": "secret-oracle"}

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            first = await client.post(
                "/v1/chaos/run",
                headers=headers,
                json={
                    "preset_id": "preset-http-500-burst",
                    "idempotency_key": "idem-dedup-key-01",
                },
            )
            assert first.status_code == 200
            assert first.json()["idempotent_replay"] is False
            first_head = first.json()["ledger_head"]

            replay = await client.post(
                "/actguard.v1.ChaosService/RunScenario",
                headers=headers,
                json={
                    "preset_id": "preset-http-500-burst",
                    "idempotency_key": "idem-dedup-key-01",
                },
            )
            assert replay.status_code == 200
            assert replay.json()["idempotent_replay"] is True
            assert replay.json()["ledger_head"] == first_head

            # Verify ledger still has exactly 1 row
            verify = await client.get("/v1/ledger/verify", headers=headers)
            assert verify.json()["total_events"] == 1

            # Reusing same idempotency_key with different preset -> 409 IDEMPOTENCY_KEY_MISMATCH
            mismatch = await client.post(
                "/v1/chaos/run",
                headers=headers,
                json={
                    "preset_id": "preset-cold-start-202",
                    "idempotency_key": "idem-dedup-key-01",
                },
            )
            assert mismatch.status_code == 409
            assert mismatch.json()["error_code"] == "IDEMPOTENCY_KEY_MISMATCH"

            # Unknown preset -> 400 UNKNOWN_PRESET
            unknown = await client.post(
                "/v1/chaos/run",
                headers=headers,
                json={
                    "preset_id": "preset-does-not-exist",
                    "idempotency_key": "idem-unknown-01",
                },
            )
            assert unknown.status_code == 400
            assert unknown.json()["error_code"] == "UNKNOWN_PRESET"


def test_ledger_tamper_detection() -> None:
    genesis = "sha256:" + ("0" * 64)
    h1 = compute_event_hash(
        seq=1,
        run_id="run-0001",
        preset_id="preset-http-500-burst",
        idempotency_key="idem-chain-01",
        trace_id="a" * 32,
        verdict="PASS",
        prev_hash=genesis,
    )
    h2 = compute_event_hash(
        seq=2,
        run_id="run-0002",
        preset_id="preset-cold-start-202",
        idempotency_key="idem-chain-02",
        trace_id="b" * 32,
        verdict="PASS",
        prev_hash=h1,
    )
    ev1 = LedgerEvent(
        seq=1,
        run_id="run-0001",
        preset_id="preset-http-500-burst",
        idempotency_key="idem-chain-01",
        trace_id="a" * 32,
        verdict="PASS",
        prev_hash=genesis,
        event_hash=h1,
        created_at="2026-12-16T00:00:00+00:00",
    )
    ev2 = LedgerEvent(
        seq=2,
        run_id="run-0002",
        preset_id="preset-cold-start-202",
        idempotency_key="idem-chain-02",
        trace_id="b" * 32,
        verdict="PASS",
        prev_hash=h1,
        event_hash=h2,
        created_at="2026-12-16T00:00:01+00:00",
    )
    assert verify_ledger_chain([ev1, ev2]).chain_intact is True

    tampered = ev2.model_copy(update={"verdict": "FAIL"})
    broken = verify_ledger_chain([ev1, tampered])
    assert broken.chain_intact is False
    assert broken.broken_at_seq == 2
