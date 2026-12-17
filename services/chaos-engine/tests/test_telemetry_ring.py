"""Tests for <= 5,000-row ring buffer, header redaction, Neon HTTP, and zero grpcio."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import httpx

from app.config import Settings
from app.main import create_app
from app.storage import NeonHttpStorage, SqliteStorage
from app.telemetry import REDACTED_VALUE, PureHttpOtlpEmitter, SynthesizedSpan, redact_headers


def test_header_redaction_case_insensitive_and_nested() -> None:
    raw = {
        "Authorization": "Bearer super-secret-jwt",
        "COOKIE": "session=abc",
        "Set-Cookie": "id=xyz",
        "X-Origin-Secret": "origin-123",
        "Stripe-Signature": "t=1,v1=deadbeef",
        "X-API-Key": "ak_live_999",
        "http.request.header.authorization": "Bearer nested",
        "x-safe-header": "keep-me",
        "nested": {"Authorization": "Bearer deep", "ok": 42},
    }
    redacted = redact_headers(raw)
    assert redacted["Authorization"] == REDACTED_VALUE
    assert redacted["COOKIE"] == REDACTED_VALUE
    assert redacted["Set-Cookie"] == REDACTED_VALUE
    assert redacted["X-Origin-Secret"] == REDACTED_VALUE
    assert redacted["Stripe-Signature"] == REDACTED_VALUE
    assert redacted["X-API-Key"] == REDACTED_VALUE
    assert redacted["http.request.header.authorization"] == REDACTED_VALUE
    assert redacted["x-safe-header"] == "keep-me"
    assert redacted["nested"]["Authorization"] == REDACTED_VALUE
    assert redacted["nested"]["ok"] == 42


async def test_ring_buffer_evicts_above_5000_rows() -> None:
    store = SqliteStorage(sqlite_path=":memory:", ring_buffer_max=5000)
    await store.init()
    try:
        trace_id = "c" * 32
        batch: list[SynthesizedSpan] = [
            SynthesizedSpan(
                trace_id=trace_id,
                span_id=f"{i:016x}",
                parent_span_id=None,
                service_name="chaos-engine",
                span_name=f"span.{i}",
                kind="INTERNAL",
                status_code="OK",
                start_time_ns=1_700_000_000_000_000_000 + i,
                duration_ns=100,
                attributes={"authorization": "Bearer leak-attempt", "seq": i},
            )
            for i in range(1, 5251)
        ]
        total = await store.insert_spans(batch)
        assert total == 5000

        listed = await store.list_spans(limit=10)
        assert listed.total_in_ring == 5000
        assert listed.ring_max == 5000
        # Newest spans retained (5250..5241), oldest 1..250 evicted
        assert listed.spans[0].seq_id == "5250"
        assert listed.spans[0].attributes["authorization"] == REDACTED_VALUE
    finally:
        await store.close()


async def test_tamper_reject_probe_stores_redacted_headers() -> None:
    settings = Settings(
        malloc_arena_max="2",
        ring_buffer_max=5000,
        origin_secret="secret-redaction",
        database_url=None,
        neon_http_url=None,
        neon_api_key=None,
        sqlite_path=":memory:",
        stripe_test_webhook_secret="whsec_test_redaction",
        warmup_cycles=0,
        otlp_http_endpoint=None,
        otlp_service_name="chaos-engine",
        presets_path=None,
    )
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.post(
                "/v1/chaos/run",
                headers={
                    "X-Origin-Secret": "secret-redaction",
                    "Authorization": "Bearer should-be-scrubbed",
                },
                json={
                    "preset_id": "preset-tamper-reject",
                    "idempotency_key": "idem-redact-probe-01",
                },
            )
            assert resp.status_code == 200
            tid = resp.json()["trace_id"]
            spans = (
                await client.get(
                    f"/v1/spans?trace_id={tid}&limit=20",
                    headers={"X-Origin-Secret": "secret-redaction"},
                )
            ).json()["spans"]
            serialized = json.dumps(spans)
            assert "should-be-scrubbed" not in serialized
            assert "secret-redaction" not in serialized
            assert REDACTED_VALUE in serialized


async def test_neon_http_storage_mock_adapter() -> None:
    queries: list[str] = []
    inserted_spans = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal inserted_spans
        body = json.loads(request.content.decode("utf-8"))
        sql = body["query"]
        queries.append(sql)
        if "FROM chaos_engine_runs" in sql:
            return httpx.Response(200, json={"rows": []})
        if "FROM veriledger_events" in sql:
            return httpx.Response(200, json={"rows": []})
        if "INSERT INTO otel_spans" in sql:
            inserted_spans += 1
            return httpx.Response(200, json={"rows": []})
        if "SELECT COUNT(*) AS cnt FROM otel_spans" in sql:
            return httpx.Response(200, json={"rows": [{"cnt": min(inserted_spans, 5000)}]})
        return httpx.Response(200, json={"rows": []})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    store = NeonHttpStorage("https://neon.example.invalid/sql", client=client)
    try:
        count = await store.insert_spans(
            [
                SynthesizedSpan(
                    trace_id="d" * 32,
                    span_id="1" * 16,
                    parent_span_id=None,
                    service_name="chaos-engine",
                    span_name="neon.test",
                    kind="INTERNAL",
                    status_code="OK",
                    start_time_ns=100,
                    duration_ns=50,
                    attributes={"x-api-key": "secret-key"},
                )
            ]
        )
        assert count == 1
        assert any("DELETE FROM otel_spans" in q for q in queries)

        queries.clear()
        inserted_spans = 0
        trace_id = "e" * 32
        run_resp = await store.start_or_get_run(
            preset_id="preset-http-500-burst",
            idempotency_key="idem-neon-run-01",
            trace_id=trace_id,
            traceparent=f"00-{trace_id}-{'2' * 16}-01",
            incoming_parent_span_id=None,
            warmup_cycles=0,
            webhook_secret="whsec_test_neon",
        )
        assert run_resp.status == "completed"
        assert run_resp.spans_recorded == 6
        assert inserted_spans == 6
        assert any("INSERT INTO otel_spans" in q for q in queries)
        assert any("DELETE FROM otel_spans" in q for q in queries)
        assert any("INSERT INTO veriledger_events" in q for q in queries)
        assert any("INSERT INTO chaos_engine_runs" in q for q in queries)

        verify = await store.verify_ledger()
        assert verify.chain_intact is True
        assert verify.total_events == 0
    finally:
        await client.aclose()


def test_zero_grpcio_dependency_and_pure_http_otlp_emitter() -> None:
    pyproject = (
        Path(__file__).resolve().parents[1] / "pyproject.toml"
    ).read_text(encoding="utf-8")
    assert "grpcio" not in pyproject.lower()
    assert "opentelemetry-exporter-otlp-proto-http" in pyproject
    assert "grpc" not in sys.modules

    emitter = PureHttpOtlpEmitter(endpoint="http://127.0.0.1:4318")
    assert emitter.enabled is True
    emitter.shutdown()
