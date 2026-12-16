"""Exogenous deterministic non-LLM oracle evaluator."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from app.models import OracleAssertion, OracleVerdict, PresetId
from app.telemetry import REDACTED_VALUE, SENSITIVE_HEADER_KEYS, SynthesizedSpan


@dataclass(frozen=True, slots=True)
class SimulationObservation:
    """Measured outputs from a scenario execution supplied to the exogenous oracle."""

    preset_id: PresetId
    attempts: int
    recovered: bool
    ledger_commits_for_key: int
    chain_intact: bool
    warmup_retry_after_ms: int | None
    wake_cycles: int
    idempotent_replay_verified: bool
    max_call_duration_ms: int
    circuit_state: str
    orphan_writes: int
    internal_reject_status: int | None
    tamper_detected: bool
    spans: Sequence[SynthesizedSpan]


def _all_sensitive_headers_redacted(spans: Sequence[SynthesizedSpan]) -> bool:
    """Verify no span attribute contains an unredacted sensitive header value."""
    found_any_sensitive = False
    for span in spans:
        stack: list[dict[str, object]] = [dict(span.attributes)]
        while stack:
            current = stack.pop()
            for key, value in current.items():
                lowered = key.strip().lower()
                is_sensitive = lowered in SENSITIVE_HEADER_KEYS or any(
                    lowered.startswith(prefix) and lowered[len(prefix) :] in SENSITIVE_HEADER_KEYS
                    for prefix in ("http.request.header.", "http.response.header.", "header.")
                )
                if is_sensitive:
                    found_any_sensitive = True
                    if value != REDACTED_VALUE:
                        return False
                elif isinstance(value, dict):
                    stack.append(value)
    return found_any_sensitive


def evaluate_oracle(obs: SimulationObservation) -> OracleVerdict:
    """Evaluate deterministic invariant assertions for the given preset observation."""
    assertions: list[OracleAssertion] = []

    if obs.preset_id == "preset-http-500-burst":
        assertions = [
            OracleAssertion(
                name="bounded_retry_recovery",
                passed=(obs.recovered and obs.attempts <= 4),
                expected="<= 4 attempts",
                actual=f"{obs.attempts} attempts",
            ),
            OracleAssertion(
                name="zero_double_write",
                passed=(obs.ledger_commits_for_key == 1),
                expected="1 committed ledger entry",
                actual=f"{obs.ledger_commits_for_key} committed ledger entry",
            ),
            OracleAssertion(
                name="ledger_chain_valid",
                passed=obs.chain_intact,
                expected="chain_intact=true",
                actual=f"chain_intact={str(obs.chain_intact).lower()}",
            ),
        ]
    elif obs.preset_id == "preset-cold-start-202":
        assertions = [
            OracleAssertion(
                name="non_blocking_202_contract",
                passed=(obs.warmup_retry_after_ms == 3000),
                expected="HTTP 202 retry_after_ms=3000",
                actual=f"HTTP 202 retry_after_ms={obs.warmup_retry_after_ms}",
            ),
            OracleAssertion(
                name="single_flight_dedup",
                passed=(obs.wake_cycles == 1),
                expected="1 wake cycle",
                actual=f"{obs.wake_cycles} wake cycle",
            ),
            OracleAssertion(
                name="ledger_chain_valid",
                passed=obs.chain_intact,
                expected="chain_intact=true",
                actual=f"chain_intact={str(obs.chain_intact).lower()}",
            ),
        ]
    elif obs.preset_id == "preset-duplicate-webhook":
        redacted_ok = _all_sensitive_headers_redacted(obs.spans)
        assertions = [
            OracleAssertion(
                name="zero_double_write",
                passed=(obs.ledger_commits_for_key == 1),
                expected="commits == 1",
                actual=f"commits == {obs.ledger_commits_for_key}",
            ),
            OracleAssertion(
                name="idempotent_replay_true",
                passed=obs.idempotent_replay_verified,
                expected="idempotent_replay=true",
                actual=f"idempotent_replay={str(obs.idempotent_replay_verified).lower()}",
            ),
            OracleAssertion(
                name="header_redaction_verified",
                passed=redacted_ok,
                expected=REDACTED_VALUE,
                actual=REDACTED_VALUE if redacted_ok else "UNREDACTED_OR_MISSING",
            ),
        ]
    elif obs.preset_id == "preset-timeout-circuit":
        assertions = [
            OracleAssertion(
                name="deadline_enforced",
                passed=(obs.max_call_duration_ms <= 1600),
                expected="<= 1600ms",
                actual=f"{obs.max_call_duration_ms}ms",
            ),
            OracleAssertion(
                name="circuit_breaker_open",
                passed=(obs.circuit_state == "OPEN"),
                expected="circuit_state=OPEN",
                actual=f"circuit_state={obs.circuit_state}",
            ),
            OracleAssertion(
                name="zero_orphan_writes",
                passed=(obs.orphan_writes == 0),
                expected="0 orphan writes",
                actual=f"{obs.orphan_writes} orphan writes",
            ),
        ]
    elif obs.preset_id == "preset-tamper-reject":
        redacted_ok = _all_sensitive_headers_redacted(obs.spans)
        assertions = [
            OracleAssertion(
                name="tamper_detected_rejected",
                passed=(obs.tamper_detected and obs.internal_reject_status in (400, 422)),
                expected="internal 400/422 rejected",
                actual=f"internal {obs.internal_reject_status} rejected",
            ),
            OracleAssertion(
                name="sensitive_headers_redacted",
                passed=redacted_ok,
                expected=REDACTED_VALUE,
                actual=REDACTED_VALUE if redacted_ok else "UNREDACTED_OR_MISSING",
            ),
            OracleAssertion(
                name="ledger_chain_unbroken",
                passed=obs.chain_intact,
                expected="chain_intact=true",
                actual=f"chain_intact={str(obs.chain_intact).lower()}",
            ),
        ]

    verdict: str = "PASS" if all(a.passed for a in assertions) else "FAIL"
    return OracleVerdict(
        verdict="PASS" if verdict == "PASS" else "FAIL",
        oracle_mode="exogenous_deterministic",
        assertions=assertions,
    )
