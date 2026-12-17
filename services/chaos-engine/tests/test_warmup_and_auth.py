"""Tests for 202 warmup state machine, X-Origin-Secret guard, W3C traceparent, and webhook auth."""

from __future__ import annotations

import hashlib
import hmac
import json

import httpx
import pytest

from app.config import Settings
from app.main import create_app


def _make_settings(
    *,
    origin_secret: str = "test-origin-secret",
    warmup_cycles: int = 0,
    stripe_secret: str = "whsec_test_local_1234",
) -> Settings:
    return Settings(
        malloc_arena_max="2",
        ring_buffer_max=5000,
        origin_secret=origin_secret,
        database_url=None,
        neon_http_url=None,
        neon_api_key=None,
        sqlite_path=":memory:",
        stripe_test_webhook_secret=stripe_secret,
        warmup_cycles=warmup_cycles,
        otlp_http_endpoint=None,
        otlp_service_name="chaos-engine",
        presets_path=None,
    )


async def test_health_and_origin_secret_guard() -> None:
    app = create_app(_make_settings(origin_secret="secret-xyz"))
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            assert (await client.get("/healthz")).status_code == 200
            assert (await client.get("/readyz")).status_code == 200

            fault_resp = await client.post(
                "/chaos/fault",
                json={
                    "preset": "midflight_crash_reconcile",
                    "fault_mode": "midflight_lease_stall",
                    "delay_ms": 0,
                },
            )
            assert fault_resp.status_code == 200
            assert fault_resp.json() == {
                "injected": True,
                "preset": "midflight_crash_reconcile",
                "fault_mode": "midflight_lease_stall",
                "delay_ms": 0,
            }

            missing = await client.post(
                "/v1/chaos/run",
                json={"preset_id": "preset-http-500-burst", "idempotency_key": "idem-auth-001"},
            )
            assert missing.status_code == 403
            body = missing.json()
            assert body["schema"] == "actguard.v1"
            assert body["error_code"] == "INVALID_ORIGIN_SECRET"
            assert body["code"] == "permission_denied"

            wrong = await client.get(
                "/v1/ledger/verify",
                headers={"X-Origin-Secret": "wrong-secret"},
            )
            assert wrong.status_code == 403

            ok = await client.get(
                "/v1/ledger/verify",
                headers={"X-Origin-Secret": "secret-xyz"},
            )
            assert ok.status_code == 200
            assert ok.json()["chain_intact"] is True


async def test_w3c_traceparent_echo_and_zero_rejection() -> None:
    app = create_app(_make_settings(origin_secret="secret-xyz"))
    valid_tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    all_zero_tp = "00-00000000000000000000000000000000-00f067aa0ba902b7-01"

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.post(
                "/v1/chaos/run",
                headers={"X-Origin-Secret": "secret-xyz", "traceparent": valid_tp},
                json={"preset_id": "preset-http-500-burst", "idempotency_key": "idem-tp-valid-01"},
            )
            assert resp.status_code == 200
            assert resp.headers["traceparent"] == valid_tp
            assert resp.json()["trace_id"] == "4bf92f3577b34da6a3ce929d0e0e4736"

            # All-zero traceparent in header regenerates; in body returns 400 ErrorEnvelope
            bad_body = await client.post(
                "/v1/chaos/run",
                headers={"X-Origin-Secret": "secret-xyz"},
                json={
                    "preset_id": "preset-http-500-burst",
                    "idempotency_key": "idem-tp-zero-02",
                    "traceparent": all_zero_tp,
                },
            )
            assert bad_body.status_code == 400
            assert bad_body.json()["schema"] == "actguard.v1"

            regenerated = await client.get(
                "/v1/ledger/verify",
                headers={"X-Origin-Secret": "secret-xyz", "traceparent": all_zero_tp},
            )
            assert regenerated.status_code == 200
            assert regenerated.headers["traceparent"] != all_zero_tp


async def test_warmup_202_state_machine_and_connect_aliases() -> None:
    app = create_app(_make_settings(origin_secret="secret-xyz", warmup_cycles=2))
    headers = {"X-Origin-Secret": "secret-xyz"}

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            first = await client.post(
                "/v1/chaos/run",
                headers=headers,
                json={
                    "preset_id": "preset-cold-start-202",
                    "idempotency_key": "idem-warmup-001",
                    "simulate_cold_start": True,
                },
            )
            assert first.status_code == 202
            assert first.headers["Retry-After"] == "3"
            assert first.headers["Cache-Control"] == "no-store"
            p1 = first.json()
            assert p1["status"] == "warming_up"
            assert p1["phase"] == "engine_warmup"
            assert p1["retry_after_ms"] == 3000
            assert p1["attempt"] == 1

            # Re-POSTing same key while warming_up does not double-create; stays 202
            dup_post = await client.post(
                "/v1/chaos/run",
                headers=headers,
                json={
                    "preset_id": "preset-cold-start-202",
                    "idempotency_key": "idem-warmup-001",
                    "simulate_cold_start": True,
                },
            )
            assert dup_post.status_code == 202

            # Poll 1 -> still warming_up (attempt 2), no traceparent header supplied
            poll1 = await client.get("/v1/chaos/runs/idem-warmup-001", headers=headers)
            assert poll1.status_code == 202
            assert poll1.json()["attempt"] == 2
            assert poll1.json()["trace_id"] == p1["trace_id"]
            assert poll1.headers["traceparent"][3:35] == p1["trace_id"]

            # Poll 2 via ConnectRPC unary alias -> converges to 200 completed
            poll2 = await client.post(
                "/actguard.v1.ChaosService/GetRun",
                headers=headers,
                json={"idempotency_key": "idem-warmup-001"},
            )
            assert poll2.status_code == 200
            done = poll2.json()
            assert done["status"] == "completed"
            assert done["trace_id"] == p1["trace_id"]
            assert done["traceparent"][3:35] == done["trace_id"]
            assert poll2.headers["traceparent"] == done["traceparent"]
            assert done["oracle_verdict"]["verdict"] == "PASS"
            assert done["spans_recorded"] == 4

            # ConnectRPC VerifyLedger alias
            verify = await client.post(
                "/actguard.v1.ChaosService/VerifyLedger",
                headers=headers,
                json={},
            )
            assert verify.status_code == 200
            assert verify.json()["total_events"] == 1
            assert verify.json()["chain_intact"] is True

            # Missing run returns 404 ErrorEnvelope
            missing = await client.get("/v1/chaos/runs/idem-missing-999", headers=headers)
            assert missing.status_code == 404
            assert missing.json()["error_code"] == "RUN_NOT_FOUND"


async def test_stripe_test_webhook_auth_and_live_secret_rejection() -> None:
    # 1. Valid whsec_test_* secret + valid HMAC signature + idempotent duplicate replay
    app = create_app(
        _make_settings(origin_secret="secret-xyz", stripe_secret="whsec_test_demo_secret")
    )
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            payload = json.dumps({"id": "evt_test_12345678", "type": "invoice.paid"}).encode()
            ts = "1700000000"
            sig = hmac.new(
                b"whsec_test_demo_secret",
                f"{ts}.".encode() + payload,
                hashlib.sha256,
            ).hexdigest()
            headers = {
                "X-Origin-Secret": "secret-xyz",
                "Stripe-Signature": f"t={ts},v1={sig}",
                "Content-Type": "application/json",
            }
            bad_sig = await client.post(
                "/v1/webhooks/stripe-test",
                headers={**headers, "Stripe-Signature": f"t={ts},v1=deadbeef"},
                content=payload,
            )
            assert bad_sig.status_code == 401
            assert bad_sig.json()["error_code"] == "INVALID_STRIPE_SIGNATURE"

            ok1 = await client.post("/v1/webhooks/stripe-test", headers=headers, content=payload)
            assert ok1.status_code == 200
            assert ok1.json()["idempotent_replay"] is False
            assert ok1.json()["oracle_verdict"]["verdict"] == "PASS"

            ok2 = await client.post("/v1/webhooks/stripe-test", headers=headers, content=payload)
            assert ok2.status_code == 200
            assert ok2.json()["idempotent_replay"] is True

            verify = await client.get(
                "/v1/ledger/verify", headers={"X-Origin-Secret": "secret-xyz"}
            )
            assert verify.json()["total_events"] == 1

    # 2. Live secret prefix rejected with 500 config guard
    bad_cfg_app = create_app(
        _make_settings(origin_secret="secret-xyz", stripe_secret="whsec_live_forbidden")
    )
    async with bad_cfg_app.router.lifespan_context(bad_cfg_app):
        transport = httpx.ASGITransport(app=bad_cfg_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.post(
                "/v1/webhooks/stripe-test",
                headers={"X-Origin-Secret": "secret-xyz"},
                json={"id": "evt_test_99999999"},
            )
            assert resp.status_code == 500
            assert resp.json()["error_code"] == "INVALID_WEBHOOK_SECRET_CONFIG"
            assert pytest.approx(500) == resp.status_code


def test_origin_secret_env_precedence(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ORIGIN_SECRET", raising=False)
    monkeypatch.delenv("ACTGUARD_ORIGIN_SECRET", raising=False)
    assert Settings.from_env().origin_secret == "dev-origin-secret-actguard"

    # Consolidated Render container passes ACTGUARD_ORIGIN_SECRET without duplicating ORIGIN_SECRET
    monkeypatch.setenv("ACTGUARD_ORIGIN_SECRET", "consolidated-render-secret")
    assert Settings.from_env().origin_secret == "consolidated-render-secret"

    # Explicit ORIGIN_SECRET takes precedence over ACTGUARD_ORIGIN_SECRET
    monkeypatch.setenv("ORIGIN_SECRET", "explicit-origin-secret")
    assert Settings.from_env().origin_secret == "explicit-origin-secret"

    # Explicit empty ORIGIN_SECRET="" disables auth (matching actguard & veriledger local dev)
    monkeypatch.setenv("ORIGIN_SECRET", "")
    assert Settings.from_env().origin_secret == ""
