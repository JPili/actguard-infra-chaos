"""Verify Pydantic v2 models and presets.py stay strictly aligned with contracts/*."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

import app.presets as presets_mod
from app.models import (
    ChaosRunRequest,
    ChaosRunResponse,
    ErrorEnvelope,
    FaultInjected,
    LedgerEvent,
    LedgerHeadSummary,
    LedgerListResponse,
    LedgerVerifyResponse,
    OracleAssertion,
    OracleVerdict,
    OtelSpan,
    SpansListResponse,
    WarmupAcceptedResponse,
)
from app.presets import PRESET_IDS, find_contracts_dir, list_presets


def test_contracts_json_valid_and_synced() -> None:
    contracts_dir = find_contracts_dir()
    actguard_schema = json.loads((contracts_dir / "actguard.v1.json").read_text(encoding="utf-8"))
    veriledger_schema = json.loads(
        (contracts_dir / "veriledger.v1.json").read_text(encoding="utf-8")
    )
    presets_doc = json.loads((contracts_dir / "presets.v1.json").read_text(encoding="utf-8"))
    sql_text = (contracts_dir / "otel_spans.sql").read_text(encoding="utf-8")

    # Verify all 5 presets match between contracts/presets.v1.json, actguard.v1.json, and presets.py
    contract_preset_ids = [p["preset_id"] for p in presets_doc["presets"]]
    assert len(contract_preset_ids) == 5
    assert set(contract_preset_ids) == set(PRESET_IDS)
    assert set(actguard_schema["$defs"]["PresetId"]["enum"]) == set(PRESET_IDS)
    assert set(veriledger_schema["$defs"]["LedgerEvent"]["properties"]["preset_id"]["enum"]) == set(
        PRESET_IDS
    )

    loaded_presets = list_presets()
    assert len(loaded_presets) == 5

    # Verify bundled app/presets.v1.json matches contracts/presets.v1.json and fallback works
    bundled_path = Path(presets_mod.__file__).resolve().with_name("presets.v1.json")
    assert bundled_path.is_file()
    assert bundled_path.read_text(encoding="utf-8") == (
        contracts_dir / "presets.v1.json"
    ).read_text(encoding="utf-8")
    for raw_p, loaded_p in zip(presets_doc["presets"], loaded_presets, strict=True):
        assert raw_p["preset_id"] == loaded_p.preset_id
        assert raw_p["fault_kind"] == loaded_p.fault_kind
        assert raw_p["expected_verdict"] == loaded_p.expected_verdict
        assert len(raw_p["expected_spans"]) == len(loaded_p.expected_spans)
        assert [a["name"] for a in raw_p["expected_assertions"]] == [
            a.name for a in loaded_p.expected_assertions
        ]

    # Verify SQL DDL matches Repo 1 canonical otel_spans / outbox_events / chaos_runs schemas
    assert "CREATE TABLE IF NOT EXISTS otel_spans" in sql_text
    assert "CREATE UNIQUE INDEX IF NOT EXISTS uq_otel_spans_trace_span" in sql_text
    assert "CREATE TABLE IF NOT EXISTS outbox_events" in sql_text
    assert "CREATE TABLE IF NOT EXISTS chaos_runs" in sql_text
    assert "CREATE TABLE IF NOT EXISTS chaos_engine_runs" in sql_text
    assert "CREATE TABLE IF NOT EXISTS veriledger_events" in sql_text
    assert "enforce_otel_spans_ring_buffer" in sql_text
    assert "OFFSET 5000" in sql_text

    # Verify frozen Repo 1 proto contracts are mirrored under contracts/proto/
    actguard_proto = (contracts_dir / "proto" / "actguard" / "v1" / "actguard.proto").read_text(
        encoding="utf-8"
    )
    veriledger_proto = (
        contracts_dir / "proto" / "veriledger" / "v1" / "veriledger.proto"
    ).read_text(encoding="utf-8")
    assert "service ActGuardService" in actguard_proto
    assert "service VeriLedgerService" in veriledger_proto
    assert "rpc RecordJournalEntry" in veriledger_proto


def test_pydantic_models_serialize_exact_contract_fields() -> None:
    contracts_dir = find_contracts_dir()
    actguard_schema = json.loads((contracts_dir / "actguard.v1.json").read_text(encoding="utf-8"))
    veriledger_schema = json.loads(
        (contracts_dir / "veriledger.v1.json").read_text(encoding="utf-8")
    )

    req = ChaosRunRequest(
        preset_id="preset-http-500-burst",
        idempotency_key="idem-sync-12345678",
        traceparent="00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    )
    assert req.target_mode == "standalone_simulator"

    warmup = WarmupAcceptedResponse(
        attempt=1,
        trace_id="4bf92f3577b34da6a3ce929d0e0e4736",
        idempotency_key="idem-sync-12345678",
    )
    assert set(warmup.model_dump().keys()) == set(
        actguard_schema["$defs"]["WarmupAcceptedResponse"]["required"]
    )

    err = ErrorEnvelope(
        error_code="UNKNOWN_PRESET",
        code="invalid_argument",
        message="Unknown preset_id",
        trace_id="4bf92f3577b34da6a3ce929d0e0e4736",
    )
    assert set(err.model_dump(by_alias=True).keys()) == set(
        actguard_schema["$defs"]["ErrorEnvelope"]["required"]
    )

    span = OtelSpan(
        seq_id="1",
        trace_id="4bf92f3577b34da6a3ce929d0e0e4736",
        span_id="00f067aa0ba902b7",
        parent_span_id="",
        name="engine.chaos.run",
        service_name="chaos-engine",
        status_code="OK",
        start_time_ns="1700000000000000000",
        duration_ns="1000",
        attributes={"span.kind": "SERVER"},
    )
    assert set(span.model_dump().keys()) == set(actguard_schema["$defs"]["OtelSpan"]["required"])

    spans_list = SpansListResponse(total_in_ring=1, spans=[span])
    assert set(spans_list.model_dump(by_alias=True).keys()) == set(
        actguard_schema["$defs"]["SpansListResponse"]["required"]
    )

    digest = "sha256:" + ("a" * 64)
    ev = LedgerEvent(
        seq=1,
        run_id="run-123456",
        preset_id="preset-http-500-burst",
        idempotency_key="idem-sync-12345678",
        trace_id="4bf92f3577b34da6a3ce929d0e0e4736",
        verdict="PASS",
        prev_hash="sha256:" + ("0" * 64),
        event_hash=digest,
        created_at="2026-12-16T00:00:00+00:00",
    )
    assert set(ev.model_dump().keys()) == set(veriledger_schema["$defs"]["LedgerEvent"]["required"])

    ledger_list = LedgerListResponse(
        total_events=1, chain_intact=True, head_hash=digest, events=[ev]
    )
    assert set(ledger_list.model_dump(by_alias=True).keys()) == set(
        veriledger_schema["$defs"]["LedgerListResponse"]["required"]
    )

    verify_resp = LedgerVerifyResponse(total_events=1, chain_intact=True, head_hash=digest)
    assert set(veriledger_schema["$defs"]["LedgerVerifyResponse"]["required"]).issubset(
        set(verify_resp.model_dump(by_alias=True).keys())
    )

    run_resp = ChaosRunResponse(
        run_id="run-123456",
        preset_id="preset-http-500-burst",
        idempotent_replay=False,
        trace_id="4bf92f3577b34da6a3ce929d0e0e4736",
        traceparent="00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        fault_injected=FaultInjected(kind="http_500_burst"),
        oracle_verdict=OracleVerdict(
            verdict="PASS",
            assertions=[
                OracleAssertion(
                    name="bounded_retry_recovery",
                    passed=True,
                    expected="<= 4 attempts",
                    actual="4 attempts",
                )
            ],
        ),
        ledger_head=LedgerHeadSummary(
            seq=1, event_hash=digest, prev_hash="sha256:" + ("0" * 64)
        ),
        spans_recorded=6,
    )
    assert set(run_resp.model_dump(by_alias=True).keys()) == set(
        actguard_schema["$defs"]["ChaosRunResponse"]["required"]
    )
    assert re.match(r"^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$", run_resp.traceparent)
    assert Path(contracts_dir / "actguard.v1.json").is_file()


def test_presets_bundled_fallback_when_contracts_absent(monkeypatch: pytest.MonkeyPatch) -> None:
    def _missing_contracts() -> Path:
        raise FileNotFoundError("contracts absent in wheel")

    monkeypatch.setattr(presets_mod, "find_contracts_dir", _missing_contracts)
    presets_mod.load_presets.cache_clear()
    try:
        fallback_presets = presets_mod.list_presets()
        assert len(fallback_presets) == 5
        assert {p.preset_id for p in fallback_presets} == set(PRESET_IDS)
    finally:
        presets_mod.load_presets.cache_clear()
