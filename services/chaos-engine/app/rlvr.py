"""Deterministic Hypothesis property-based & shadow-replay OTel diff RLVR binary oracle."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from hypothesis import HealthCheck, Phase, given
from hypothesis import seed as hyp_seed
from hypothesis import settings as hyp_settings
from hypothesis import strategies as st

from app.config import DEFAULT_DEV_STRIPE_TEST_SECRET
from app.ledger import GENESIS_HASH, compute_event_hash, verify_ledger_chain
from app.models import LedgerEvent, PresetId, RlvrEvalResponse
from app.oracle import evaluate_oracle
from app.presets import get_preset
from app.simulator import SimulationResult, run_simulation
from app.telemetry import REDACTED_VALUE, SENSITIVE_HEADER_KEYS, SynthesizedSpan

_HEX_CHARS = "0123456789abcdef"
_IDEM_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"

SimulationRunner = Callable[..., SimulationResult]


def _find_unredacted_sensitive_header(spans: list[SynthesizedSpan]) -> tuple[str, str] | None:
    for sp in spans:
        stack: list[dict[str, object]] = [dict(sp.attributes)]
        while stack:
            current = stack.pop()
            for key, value in current.items():
                lowered = key.strip().lower()
                is_sensitive = lowered in SENSITIVE_HEADER_KEYS or any(
                    lowered.startswith(prefix)
                    and lowered[len(prefix) :] in SENSITIVE_HEADER_KEYS
                    for prefix in ("http.request.header.", "http.response.header.", "header.")
                )
                if is_sensitive and value != REDACTED_VALUE:
                    return sp.span_name, key
                if isinstance(value, dict):
                    stack.append(value)
    return None


def _check_case_invariants(
    *,
    preset_id: PresetId,
    idempotency_key: str,
    trace_id: str,
    parent_span_id: str | None,
    secret_header_value: str,
    sim_runner: SimulationRunner,
) -> tuple[bool, str | None, dict[str, Any] | None]:
    preset_spec = get_preset(preset_id)
    if preset_spec is None:
        return False, "unknown_preset", {"preset_id": preset_id}

    captured_headers = {
        "authorization": f"Bearer {secret_header_value}",
        "x-origin-secret": secret_header_value,
        "x-api-key": f"ak_{secret_header_value}",
    }

    primary = sim_runner(
        preset_id=preset_id,
        idempotency_key=idempotency_key,
        trace_id=trace_id,
        incoming_parent_span_id=parent_span_id,
        existing_events=[],
        chain_intact_before=True,
        webhook_secret=DEFAULT_DEV_STRIPE_TEST_SECRET,
        captured_headers=captured_headers,
    )
    shadow = sim_runner(
        preset_id=preset_id,
        idempotency_key=idempotency_key,
        trace_id=trace_id,
        incoming_parent_span_id=parent_span_id,
        existing_events=[],
        chain_intact_before=True,
        webhook_secret=DEFAULT_DEV_STRIPE_TEST_SECRET,
        captured_headers=captured_headers,
    )

    # 1. Shadow-replay OTel structure & status diff against contract + shadow execution
    expected_sig = [
        (sp.name, sp.service_name, sp.status_code) for sp in preset_spec.expected_spans
    ]
    primary_sig = [
        (sp.span_name, sp.service_name, sp.status_code) for sp in primary.spans
    ]
    shadow_sig = [
        (sp.span_name, sp.service_name, sp.status_code) for sp in shadow.spans
    ]
    if primary_sig != expected_sig or primary_sig != shadow_sig:
        return (
            False,
            "shadow_replay_otel_diff",
            {
                "preset_id": preset_id,
                "idempotency_key": idempotency_key,
                "expected_spans": [list(item) for item in expected_sig],
                "observed_spans": [list(item) for item in primary_sig],
                "shadow_spans": [list(item) for item in shadow_sig],
            },
        )

    # 2. Exogenous deterministic oracle verdict
    verdict = evaluate_oracle(primary.observation)
    if verdict.verdict != preset_spec.expected_verdict or not all(
        a.passed for a in verdict.assertions
    ):
        failed_assertions = [
            {"name": a.name, "expected": a.expected, "actual": a.actual}
            for a in verdict.assertions
            if not a.passed
        ]
        return (
            False,
            "exogenous_oracle_assertion_failed",
            {
                "preset_id": preset_id,
                "idempotency_key": idempotency_key,
                "failed_assertions": failed_assertions,
            },
        )

    # 3. Header redaction invariant (zero raw secret leakage into OTel attributes)
    leaked = _find_unredacted_sensitive_header(primary.spans)
    if leaked is not None:
        return (
            False,
            "sensitive_header_unredacted",
            {
                "preset_id": preset_id,
                "span_name": leaked[0],
                "header_key": leaked[1],
            },
        )

    # 4. VeriLedger double-write & SHA-256 chain invariant
    if primary.should_commit_ledger:
        ev_hash = compute_event_hash(
            seq=1,
            run_id=primary.run_id,
            preset_id=preset_id,
            idempotency_key=idempotency_key,
            trace_id=trace_id,
            verdict=verdict.verdict,
            prev_hash=GENESIS_HASH,
        )
        ev = LedgerEvent(
            seq=1,
            run_id=primary.run_id,
            preset_id=preset_id,
            idempotency_key=idempotency_key,
            trace_id=trace_id,
            verdict=verdict.verdict,
            prev_hash=GENESIS_HASH,
            event_hash=ev_hash,
            created_at="2026-12-23T00:00:00+00:00",
        )
        chain_check = verify_ledger_chain([ev])
        if not chain_check.chain_intact or primary.observation.ledger_commits_for_key != 1:
            return (
                False,
                "veriledger_chain_or_double_write_violation",
                {
                    "preset_id": preset_id,
                    "chain_intact": chain_check.chain_intact,
                    "commits": primary.observation.ledger_commits_for_key,
                },
            )
    elif primary.observation.orphan_writes != 0 or primary.observation.ledger_commits_for_key != 0:
        return (
            False,
            "non_committing_preset_orphan_write",
            {
                "preset_id": preset_id,
                "orphan_writes": primary.observation.orphan_writes,
                "commits": primary.observation.ledger_commits_for_key,
            },
        )

    # 5. W3C trace continuity & non-negative duration
    for sp in primary.spans:
        if sp.trace_id != trace_id or sp.span_id == "0" * 16 or sp.duration_ns < 0:
            return (
                False,
                "w3c_trace_continuity_violation",
                {
                    "preset_id": preset_id,
                    "expected_trace_id": trace_id,
                    "observed_trace_id": sp.trace_id,
                    "span_id": sp.span_id,
                    "duration_ns": sp.duration_ns,
                },
            )

    return True, None, None


def run_rlvr_eval(
    *,
    preset_id: PresetId,
    seed: int = 42,
    cases: int = 25,
    sim_runner: SimulationRunner = run_simulation,
) -> RlvrEvalResponse:
    """Execute Hypothesis property-based RLVR binary grader with zero LLM calls."""
    clamped_cases = max(1, min(200, cases))
    passed_cases = 0
    executed_cases = 0
    first_failure_invariant: str | None = None
    first_trace_diff: dict[str, Any] | None = None

    idem_strategy = st.text(alphabet=_IDEM_CHARS, min_size=12, max_size=32)
    trace_strategy = st.text(alphabet=_HEX_CHARS, min_size=32, max_size=32).filter(
        lambda val: val != "0" * 32
    )
    parent_strategy = st.one_of(
        st.none(),
        st.text(alphabet=_HEX_CHARS, min_size=16, max_size=16).filter(
            lambda val: val != "0" * 16
        ),
    )
    secret_strategy = st.text(alphabet=_IDEM_CHARS, min_size=8, max_size=24)

    @hyp_seed(seed)
    @hyp_settings(
        max_examples=clamped_cases,
        database=None,
        phases=[Phase.generate],
        deadline=None,
        suppress_health_check=[
            HealthCheck.too_slow,
            HealthCheck.function_scoped_fixture,
            HealthCheck.filter_too_much,
        ],
    )
    @given(
        idempotency_key=idem_strategy,
        trace_id=trace_strategy,
        parent_span_id=parent_strategy,
        secret_val=secret_strategy,
    )
    def _property_case(
        idempotency_key: str,
        trace_id: str,
        parent_span_id: str | None,
        secret_val: str,
    ) -> None:
        nonlocal passed_cases, executed_cases, first_failure_invariant, first_trace_diff
        executed_cases += 1
        ok, invariant, diff = _check_case_invariants(
            preset_id=preset_id,
            idempotency_key=idempotency_key,
            trace_id=trace_id,
            parent_span_id=parent_span_id,
            secret_header_value=secret_val,
            sim_runner=sim_runner,
        )
        if ok:
            passed_cases += 1
        elif first_failure_invariant is None:
            first_failure_invariant = invariant
            first_trace_diff = diff

    _property_case()

    reward: int = 1 if passed_cases == executed_cases and executed_cases > 0 else 0
    return RlvrEvalResponse(
        reward=1 if reward == 1 else 0,
        passed_cases=passed_cases,
        total_cases=executed_cases,
        failed_invariant=first_failure_invariant,
        trace_diff=first_trace_diff,
    )
