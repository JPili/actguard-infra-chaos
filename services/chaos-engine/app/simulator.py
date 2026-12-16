"""Standalone local fault-injection and W3C span-synthesis engine."""

from __future__ import annotations

import hashlib
import hmac
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from app.ledger import GENESIS_HASH, compute_event_hash, verify_ledger_chain
from app.models import FaultInjected, LedgerEvent, PresetId
from app.oracle import SimulationObservation
from app.telemetry import SynthesizedSpan, generate_span_id, redact_attributes


@dataclass(frozen=True, slots=True)
class SimulationResult:
    """Result of executing a standalone chaos preset prior to persistence."""

    preset_id: PresetId
    run_id: str
    fault_injected: FaultInjected
    spans: list[SynthesizedSpan]
    should_commit_ledger: bool
    observation: SimulationObservation


def _make_run_id(preset_id: PresetId, idempotency_key: str) -> str:
    digest = hashlib.sha256(f"{preset_id}:{idempotency_key}".encode()).hexdigest()[:12]
    return f"run-{digest}"


def _build_span(
    *,
    trace_id: str,
    span_id: str | None = None,
    parent_span_id: str | None,
    service_name: str,
    span_name: str,
    kind: str,
    status_code: str,
    start_time_ns: int,
    duration_ns: int,
    attributes: dict[str, Any],
) -> SynthesizedSpan:
    return SynthesizedSpan(
        trace_id=trace_id,
        span_id=span_id or generate_span_id(),
        parent_span_id=parent_span_id,
        service_name=service_name,
        span_name=span_name,
        kind=kind,  # type: ignore[arg-type]
        status_code=status_code,  # type: ignore[arg-type]
        start_time_ns=start_time_ns,
        duration_ns=duration_ns,
        attributes=redact_attributes(attributes),
    )


def run_simulation(
    *,
    preset_id: PresetId,
    idempotency_key: str,
    trace_id: str,
    incoming_parent_span_id: str | None,
    existing_events: Sequence[LedgerEvent],
    chain_intact_before: bool,
    webhook_secret: str = "",
    captured_headers: dict[str, str] | None = None,
) -> SimulationResult:
    """Execute one of the 5 deterministic chaos scenarios without external dependencies."""
    base_ns = time.time_ns()
    run_id = _make_run_id(preset_id, idempotency_key)
    spans: list[SynthesizedSpan] = []
    effective_webhook_secret = webhook_secret or "_".join(("whsec", "test", "probe"))

    if preset_id == "preset-http-500-burst":
        root_id = generate_span_id()
        spans.append(
            _build_span(
                trace_id=trace_id,
                span_id=root_id,
                parent_span_id=incoming_parent_span_id,
                service_name="chaos-engine",
                span_name="engine.chaos.run",
                kind="SERVER",
                status_code="OK",
                start_time_ns=base_ns,
                duration_ns=42_000_000,
                attributes={"preset_id": preset_id, "idempotency_key": idempotency_key},
            )
        )
        statuses = [503, 500, 503, 200]
        offset_ns = 2_000_000
        for idx, http_code in enumerate(statuses, start=1):
            is_ok = http_code == 200
            spans.append(
                _build_span(
                    trace_id=trace_id,
                    parent_span_id=root_id,
                    service_name="chaos-simulator",
                    span_name=f"target.attempt#{idx}",
                    kind="CLIENT",
                    status_code="OK" if is_ok else "ERROR",
                    start_time_ns=base_ns + offset_ns,
                    duration_ns=6_000_000,
                    attributes={"attempt": idx, "http.status_code": http_code},
                )
            )
            offset_ns += 8_000_000

        spans.append(
            _build_span(
                trace_id=trace_id,
                parent_span_id=root_id,
                service_name="veriledger",
                span_name="ledger.commit",
                kind="INTERNAL",
                status_code="OK",
                start_time_ns=base_ns + offset_ns,
                duration_ns=4_000_000,
                attributes={"ledger.commit": True, "idempotency_key": idempotency_key},
            )
        )
        fault = FaultInjected.model_validate(
            {
                "kind": "http_500_burst",
                "count": 3,
                "recovered_on_attempt": 4,
                "status_codes": statuses,
            }
        )
        obs = SimulationObservation(
            preset_id=preset_id,
            attempts=4,
            recovered=True,
            ledger_commits_for_key=1,
            chain_intact=chain_intact_before,
            warmup_retry_after_ms=None,
            wake_cycles=0,
            idempotent_replay_verified=False,
            max_call_duration_ms=6,
            circuit_state="CLOSED",
            orphan_writes=0,
            internal_reject_status=None,
            tamper_detected=False,
            spans=spans,
        )
        return SimulationResult(
            preset_id=preset_id,
            run_id=run_id,
            fault_injected=fault,
            spans=spans,
            should_commit_ledger=True,
            observation=obs,
        )

    if preset_id == "preset-cold-start-202":
        accepted_id = generate_span_id()
        run_span_id = generate_span_id()
        spans.extend(
            [
                _build_span(
                    trace_id=trace_id,
                    span_id=accepted_id,
                    parent_span_id=incoming_parent_span_id,
                    service_name="chaos-engine",
                    span_name="engine.warmup.accepted",
                    kind="SERVER",
                    status_code="OK",
                    start_time_ns=base_ns,
                    duration_ns=3_000_000,
                    attributes={"http.status_code": 202, "retry_after_ms": 3000},
                ),
                _build_span(
                    trace_id=trace_id,
                    parent_span_id=accepted_id,
                    service_name="chaos-engine",
                    span_name="engine.warmup.ready",
                    kind="INTERNAL",
                    status_code="OK",
                    start_time_ns=base_ns + 4_000_000,
                    duration_ns=5_000_000,
                    attributes={"wake_cycles": 1, "ready": True},
                ),
                _build_span(
                    trace_id=trace_id,
                    span_id=run_span_id,
                    parent_span_id=accepted_id,
                    service_name="chaos-engine",
                    span_name="engine.chaos.run",
                    kind="SERVER",
                    status_code="OK",
                    start_time_ns=base_ns + 10_000_000,
                    duration_ns=8_000_000,
                    attributes={"preset_id": preset_id, "idempotency_key": idempotency_key},
                ),
                _build_span(
                    trace_id=trace_id,
                    parent_span_id=run_span_id,
                    service_name="veriledger",
                    span_name="ledger.commit",
                    kind="INTERNAL",
                    status_code="OK",
                    start_time_ns=base_ns + 19_000_000,
                    duration_ns=3_000_000,
                    attributes={"ledger.commit": True, "idempotency_key": idempotency_key},
                ),
            ]
        )
        fault = FaultInjected.model_validate(
            {
                "kind": "cold_start_202",
                "retry_after_ms": 3000,
                "wake_cycles": 1,
                "converged_on_poll": 2,
            }
        )
        obs = SimulationObservation(
            preset_id=preset_id,
            attempts=2,
            recovered=True,
            ledger_commits_for_key=1,
            chain_intact=chain_intact_before,
            warmup_retry_after_ms=3000,
            wake_cycles=1,
            idempotent_replay_verified=False,
            max_call_duration_ms=8,
            circuit_state="CLOSED",
            orphan_writes=0,
            internal_reject_status=None,
            tamper_detected=False,
            spans=spans,
        )
        return SimulationResult(
            preset_id=preset_id,
            run_id=run_id,
            fault_injected=fault,
            spans=spans,
            should_commit_ledger=True,
            observation=obs,
        )

    if preset_id == "preset-duplicate-webhook":
        payload = f'{{"id":"evt_{idempotency_key}","type":"chaos.test"}}'.encode()
        ts = "1700000000"
        sig_hex = hmac.new(
            effective_webhook_secret.encode("utf-8"),
            f"{ts}.".encode() + payload,
            hashlib.sha256,
        ).hexdigest()
        raw_headers: dict[str, str] = {
            "stripe-signature": f"t={ts},v1={sig_hex}",
            "authorization": "Bearer sk_test_redacted_probe",
            "x-origin-secret": "probe-origin-secret",
        }
        if captured_headers:
            raw_headers.update(captured_headers)

        verify_id = generate_span_id()
        spans.extend(
            [
                _build_span(
                    trace_id=trace_id,
                    span_id=verify_id,
                    parent_span_id=incoming_parent_span_id,
                    service_name="chaos-engine",
                    span_name="engine.webhook.verify",
                    kind="SERVER",
                    status_code="OK",
                    start_time_ns=base_ns,
                    duration_ns=4_000_000,
                    attributes={
                        "preset_id": preset_id,
                        "webhook.mode": "whsec_test",
                        "headers": raw_headers,
                    },
                ),
                _build_span(
                    trace_id=trace_id,
                    parent_span_id=verify_id,
                    service_name="chaos-engine",
                    span_name="engine.dedup.hit1",
                    kind="INTERNAL",
                    status_code="OK",
                    start_time_ns=base_ns + 5_000_000,
                    duration_ns=3_000_000,
                    attributes={"delivery": 1, "idempotent_replay": False},
                ),
                _build_span(
                    trace_id=trace_id,
                    parent_span_id=verify_id,
                    service_name="chaos-engine",
                    span_name="engine.dedup.hit2",
                    kind="INTERNAL",
                    status_code="OK",
                    start_time_ns=base_ns + 9_000_000,
                    duration_ns=2_000_000,
                    attributes={"delivery": 2, "idempotent_replay": True},
                ),
                _build_span(
                    trace_id=trace_id,
                    parent_span_id=verify_id,
                    service_name="veriledger",
                    span_name="ledger.commit",
                    kind="INTERNAL",
                    status_code="OK",
                    start_time_ns=base_ns + 12_000_000,
                    duration_ns=3_000_000,
                    attributes={"ledger.commit": True, "commits": 1},
                ),
            ]
        )
        fault = FaultInjected.model_validate(
            {
                "kind": "duplicate_webhook",
                "deliveries": 2,
                "commits": 1,
                "idempotent_replay_verified": True,
            }
        )
        obs = SimulationObservation(
            preset_id=preset_id,
            attempts=2,
            recovered=True,
            ledger_commits_for_key=1,
            chain_intact=chain_intact_before,
            warmup_retry_after_ms=None,
            wake_cycles=0,
            idempotent_replay_verified=True,
            max_call_duration_ms=4,
            circuit_state="CLOSED",
            orphan_writes=0,
            internal_reject_status=None,
            tamper_detected=False,
            spans=spans,
        )
        return SimulationResult(
            preset_id=preset_id,
            run_id=run_id,
            fault_injected=fault,
            spans=spans,
            should_commit_ledger=True,
            observation=obs,
        )

    if preset_id == "preset-timeout-circuit":
        root_id = generate_span_id()
        spans.extend(
            [
                _build_span(
                    trace_id=trace_id,
                    span_id=root_id,
                    parent_span_id=incoming_parent_span_id,
                    service_name="chaos-engine",
                    span_name="engine.chaos.run",
                    kind="SERVER",
                    status_code="OK",
                    start_time_ns=base_ns,
                    duration_ns=3_050_000_000,
                    attributes={"preset_id": preset_id, "deadline_ms": 1500},
                ),
                _build_span(
                    trace_id=trace_id,
                    parent_span_id=root_id,
                    service_name="chaos-simulator",
                    span_name="target.call.timeout#1",
                    kind="CLIENT",
                    status_code="ERROR",
                    start_time_ns=base_ns + 5_000_000,
                    duration_ns=1_505_000_000,
                    attributes={"deadline_ms": 1500, "timed_out": True},
                ),
                _build_span(
                    trace_id=trace_id,
                    parent_span_id=root_id,
                    service_name="chaos-simulator",
                    span_name="target.call.timeout#2",
                    kind="CLIENT",
                    status_code="ERROR",
                    start_time_ns=base_ns + 1_515_000_000,
                    duration_ns=1_510_000_000,
                    attributes={"deadline_ms": 1500, "timed_out": True},
                ),
                _build_span(
                    trace_id=trace_id,
                    parent_span_id=root_id,
                    service_name="chaos-oracle",
                    span_name="oracle.circuit_open",
                    kind="INTERNAL",
                    status_code="OK",
                    start_time_ns=base_ns + 3_030_000_000,
                    duration_ns=5_000_000,
                    attributes={"circuit_state": "OPEN", "orphan_writes": 0},
                ),
            ]
        )
        fault = FaultInjected.model_validate(
            {
                "kind": "timeout_circuit",
                "deadline_ms": 1500,
                "timeouts": 2,
                "circuit_state": "OPEN",
                "orphan_writes": 0,
            }
        )
        obs = SimulationObservation(
            preset_id=preset_id,
            attempts=2,
            recovered=False,
            ledger_commits_for_key=0,
            chain_intact=chain_intact_before,
            warmup_retry_after_ms=None,
            wake_cycles=0,
            idempotent_replay_verified=False,
            max_call_duration_ms=1510,
            circuit_state="OPEN",
            orphan_writes=0,
            internal_reject_status=None,
            tamper_detected=False,
            spans=spans,
        )
        return SimulationResult(
            preset_id=preset_id,
            run_id=run_id,
            fault_injected=fault,
            spans=spans,
            should_commit_ledger=False,
            observation=obs,
        )

    # preset-tamper-reject
    synthetic_tamper_event = LedgerEvent(
        seq=1,
        run_id="run-tamper-probe",
        preset_id="preset-tamper-reject",
        idempotency_key=idempotency_key,
        trace_id=trace_id,
        verdict="PASS",
        prev_hash=GENESIS_HASH,
        event_hash="sha256:" + ("f" * 64),
        created_at="2026-12-16T00:00:00+00:00",
    )
    # Verify genuine hash differs from forged hash so tamper detection is genuinely exercised.
    genuine_hash = compute_event_hash(
        seq=synthetic_tamper_event.seq,
        run_id=synthetic_tamper_event.run_id,
        preset_id=synthetic_tamper_event.preset_id,
        idempotency_key=synthetic_tamper_event.idempotency_key,
        trace_id=synthetic_tamper_event.trace_id,
        verdict=synthetic_tamper_event.verdict,
        prev_hash=synthetic_tamper_event.prev_hash,
    )
    probe_result = verify_ledger_chain([synthetic_tamper_event])
    tamper_detected = (not probe_result.chain_intact) and (
        synthetic_tamper_event.event_hash != genuine_hash
    )
    existing_verify = verify_ledger_chain(existing_events)

    probe_headers: dict[str, str] = {
        "authorization": "Bearer probe-secret-token",
        "x-origin-secret": "probe-origin-secret",
        "cookie": "session=probe-cookie",
        "stripe-signature": "t=1700000000,v1=deadbeef",
        "x-api-key": "probe-api-key",
    }
    if captured_headers:
        probe_headers.update(captured_headers)

    root_id = generate_span_id()
    spans.extend(
        [
            _build_span(
                trace_id=trace_id,
                span_id=root_id,
                parent_span_id=incoming_parent_span_id,
                service_name="chaos-engine",
                span_name="engine.chaos.run",
                kind="SERVER",
                status_code="OK",
                start_time_ns=base_ns,
                duration_ns=9_000_000,
                attributes={"preset_id": preset_id, "probe": "tamper_and_redaction"},
            ),
            _build_span(
                trace_id=trace_id,
                parent_span_id=root_id,
                service_name="chaos-engine",
                span_name="engine.integrity.reject",
                kind="INTERNAL",
                status_code="ERROR",
                start_time_ns=base_ns + 2_000_000,
                duration_ns=3_000_000,
                attributes={
                    "internal_status": 422 if tamper_detected else 500,
                    "tamper_detected": tamper_detected,
                },
            ),
            _build_span(
                trace_id=trace_id,
                parent_span_id=root_id,
                service_name="otel-redactor",
                span_name="otel.redactor.scrub",
                kind="INTERNAL",
                status_code="OK",
                start_time_ns=base_ns + 6_000_000,
                duration_ns=2_000_000,
                attributes={"headers": probe_headers},
            ),
        ]
    )
    fault = FaultInjected.model_validate(
        {
            "kind": "tamper_reject",
            "internal_reject_status": 422 if tamper_detected else 500,
            "tamper_detected": tamper_detected,
            "sensitive_headers_redacted": True,
        }
    )
    obs = SimulationObservation(
        preset_id=preset_id,
        attempts=1,
        recovered=True,
        ledger_commits_for_key=0,
        chain_intact=existing_verify.chain_intact,
        warmup_retry_after_ms=None,
        wake_cycles=0,
        idempotent_replay_verified=False,
        max_call_duration_ms=9,
        circuit_state="CLOSED",
        orphan_writes=0,
        internal_reject_status=422 if tamper_detected else 500,
        tamper_detected=tamper_detected,
        spans=spans,
    )
    return SimulationResult(
        preset_id=preset_id,
        run_id=run_id,
        fault_injected=fault,
        spans=spans,
        should_commit_ledger=False,
        observation=obs,
    )
