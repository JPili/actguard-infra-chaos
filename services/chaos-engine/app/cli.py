"""Standalone offline CLI for deterministic chaos, RLVR, and ledger checks."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from pydantic import ValidationError

from app import __version__
from app.ledger import GENESIS_HASH, compute_event_hash, verify_ledger_chain
from app.models import LedgerEvent, PresetId
from app.oracle import evaluate_oracle
from app.presets import PresetDefinition, get_preset, list_presets
from app.rlvr import run_rlvr_eval
from app.simulator import run_simulation

SCHEMA_VERSION = "actguard.chaos_guard.v1"
_MAX_SEED = 2_147_483_647
_MAX_CASES = 200


def _deterministic_ids(seed: int, preset_id: PresetId, index: int) -> tuple[str, str]:
    idem_digest = hashlib.sha256(f"{seed}:{preset_id}:idem".encode()).hexdigest()[:12]
    idempotency_key = f"cli-{seed}-{index:02d}-{idem_digest}"
    trace_id = hashlib.sha256(f"{seed}:{preset_id}:trace".encode()).hexdigest()[:32]
    if trace_id == "0" * 32:
        trace_id = "1" + ("0" * 31)
    return idempotency_key, trace_id


def _emit_error(message: str, fmt: str) -> None:
    if fmt == "json":
        payload = {
            "schema": SCHEMA_VERSION,
            "version": __version__,
            "passed": False,
            "error": message,
        }
        print(json.dumps(payload, separators=(",", ":")))
    else:
        print(f"ERROR: {message}", file=sys.stderr)


def _format_run_text(report: dict[str, Any]) -> str:
    lines: list[str] = [
        f"chaos-guard {report['version']} (seed={report['seed']}, cases={report['cases']})"
    ]
    for p in report["presets"]:
        status = "PASS" if p["passed"] else "FAIL"
        lines.append(
            f"  [{status}] preset={p['preset_id']} verdict={p['verdict']} "
            f"spans={p['spans_recorded']}"
        )
    for r in report["rlvr"]:
        lines.append(
            f"  [RLVR] preset={r['preset_id']} reward={r['reward']} "
            f"({r['passed_cases']}/{r['total_cases']})"
        )
    lv = report["ledger_verify"]
    lines.append(
        f"  [LEDGER] total_events={lv['total_events']} "
        f"chain_intact={lv['chain_intact']} head_hash={lv['head_hash']}"
    )
    lines.append(f"OVERALL: {'PASS' if report['passed'] else 'FAIL'}")
    return "\n".join(lines)


def _cmd_run(args: argparse.Namespace) -> int:
    fmt: str = str(args.format)
    preset_arg: str = str(args.preset)
    seed: int = int(args.seed)
    cases: int = int(args.cases)

    if seed < 0 or seed > _MAX_SEED:
        _emit_error(f"--seed must be between 0 and {_MAX_SEED}", fmt)
        return 2
    if cases < 1 or cases > _MAX_CASES:
        _emit_error(f"--cases must be between 1 and {_MAX_CASES}", fmt)
        return 2

    selected: list[PresetDefinition]
    if preset_arg == "all":
        selected = list_presets()
    else:
        found = get_preset(preset_arg)
        if found is None:
            _emit_error(f"Unknown preset_id: {preset_arg}", fmt)
            return 2
        selected = [found]

    events: list[LedgerEvent] = []
    preset_results: list[dict[str, Any]] = []
    rlvr_results: list[dict[str, Any]] = []

    for idx, spec in enumerate(selected, start=1):
        idempotency_key, trace_id = _deterministic_ids(seed, spec.preset_id, idx)
        chain_before = verify_ledger_chain(events)
        sim = run_simulation(
            preset_id=spec.preset_id,
            idempotency_key=idempotency_key,
            trace_id=trace_id,
            incoming_parent_span_id=None,
            existing_events=events,
            chain_intact_before=chain_before.chain_intact,
        )
        verdict = evaluate_oracle(sim.observation)
        preset_passed = verdict.verdict == spec.expected_verdict and all(
            a.passed for a in verdict.assertions
        )

        if sim.should_commit_ledger:
            prev_hash = events[-1].event_hash if events else GENESIS_HASH
            next_seq = (events[-1].seq + 1) if events else 1
            ev_hash = compute_event_hash(
                seq=next_seq,
                run_id=sim.run_id,
                preset_id=spec.preset_id,
                idempotency_key=idempotency_key,
                trace_id=trace_id,
                verdict=verdict.verdict,
                prev_hash=prev_hash,
            )
            events.append(
                LedgerEvent(
                    seq=next_seq,
                    run_id=sim.run_id,
                    preset_id=spec.preset_id,
                    idempotency_key=idempotency_key,
                    trace_id=trace_id,
                    verdict=verdict.verdict,
                    prev_hash=prev_hash,
                    event_hash=ev_hash,
                    created_at="2026-12-26T00:00:00+00:00",
                )
            )

        preset_results.append(
            {
                "preset_id": spec.preset_id,
                "run_id": sim.run_id,
                "passed": preset_passed,
                "verdict": verdict.verdict,
                "spans_recorded": len(sim.spans),
                "should_commit_ledger": sim.should_commit_ledger,
                "assertions": [a.model_dump() for a in verdict.assertions],
            }
        )

        rlvr_res = run_rlvr_eval(preset_id=spec.preset_id, seed=seed, cases=cases)
        rlvr_results.append(
            {
                "preset_id": spec.preset_id,
                **rlvr_res.model_dump(exclude_none=True),
            }
        )

    ledger_verify = verify_ledger_chain(events)
    all_presets_ok = all(bool(item["passed"]) for item in preset_results)
    all_rlvr_ok = all(int(item["reward"]) == 1 for item in rlvr_results)
    overall_passed = all_presets_ok and all_rlvr_ok and ledger_verify.chain_intact

    report: dict[str, Any] = {
        "schema": SCHEMA_VERSION,
        "version": __version__,
        "passed": overall_passed,
        "seed": seed,
        "cases": cases,
        "presets": preset_results,
        "rlvr": rlvr_results,
        "ledger_verify": ledger_verify.model_dump(by_alias=True),
    }

    if fmt == "json":
        print(json.dumps(report, separators=(",", ":")))
    else:
        print(_format_run_text(report))

    return 0 if overall_passed else 1


def _cmd_verify(args: argparse.Namespace) -> int:
    fmt: str = str(args.format)
    ledger_arg: str = str(args.ledger)

    try:
        raw_text = (
            sys.stdin.read()
            if ledger_arg == "-"
            else Path(ledger_arg).read_text(encoding="utf-8")
        )
    except (OSError, UnicodeDecodeError) as exc:
        _emit_error(f"Failed to read ledger from {ledger_arg}: {exc}", fmt)
        return 2

    try:
        parsed: Any = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        _emit_error(f"Malformed ledger JSON: {exc}", fmt)
        return 2

    raw_events: Any
    if isinstance(parsed, dict) and isinstance(parsed.get("events"), list):
        raw_events = parsed["events"]
    elif isinstance(parsed, list):
        raw_events = parsed
    else:
        _emit_error("Ledger JSON must be a list of events or an object with 'events'", fmt)
        return 2

    try:
        events = [LedgerEvent.model_validate(item) for item in raw_events]
    except ValidationError as exc:
        _emit_error(f"Invalid ledger event schema: {exc.errors()[0]['msg']}", fmt)
        return 2

    verify_resp = verify_ledger_chain(events)
    passed = verify_resp.chain_intact
    report: dict[str, Any] = {
        "schema": SCHEMA_VERSION,
        "version": __version__,
        "passed": passed,
        "ledger_verify": verify_resp.model_dump(by_alias=True),
    }

    if fmt == "json":
        print(json.dumps(report, separators=(",", ":")))
    else:
        status = "PASS" if passed else "FAIL"
        broken = (
            f" broken_at_seq={verify_resp.broken_at_seq}"
            if verify_resp.broken_at_seq is not None
            else ""
        )
        print(
            f"LEDGER VERIFY [{status}]: total_events={verify_resp.total_events} "
            f"chain_intact={verify_resp.chain_intact} head_hash={verify_resp.head_hash}{broken}"
        )

    return 0 if passed else 1


def _cmd_list_presets(args: argparse.Namespace) -> int:
    fmt: str = str(args.format)
    presets = list_presets()
    items = [
        {
            "preset_id": p.preset_id,
            "title": p.title,
            "fault_kind": p.fault_kind,
            "description": p.description,
            "expected_verdict": p.expected_verdict,
        }
        for p in presets
    ]
    if fmt == "json":
        payload = {
            "schema": SCHEMA_VERSION,
            "version": __version__,
            "presets": items,
        }
        print(json.dumps(payload, separators=(",", ":")))
    else:
        for p in presets:
            print(f"{p.preset_id} ({p.expected_verdict}): {p.title}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    """Build argument parser for chaos-guard CLI."""
    parser = argparse.ArgumentParser(
        prog="chaos-guard",
        description=(
            "Offline deterministic chaos simulator, exogenous RLVR evaluator, "
            "and SHA-256 ledger verifier."
        ),
    )
    parser.add_argument(
        "--version",
        action="version",
        version=f"%(prog)s {__version__}",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    run_parser = subparsers.add_parser(
        "run",
        help="Run deterministic chaos presets, RLVR evals, and ledger verification",
    )
    run_parser.add_argument(
        "--preset",
        default="all",
        help="Preset ID to execute or 'all' (default: all)",
    )
    run_parser.add_argument(
        "--seed",
        type=int,
        default=42,
        help="Deterministic Hypothesis PRNG seed (default: 42)",
    )
    run_parser.add_argument(
        "--cases",
        type=int,
        default=10,
        help="Hypothesis RLVR property cases per preset (1..200, default: 10)",
    )
    run_parser.add_argument(
        "--format",
        choices=("json", "text"),
        default="text",
        help="Output format (default: text)",
    )
    run_parser.set_defaults(handler=_cmd_run)

    verify_parser = subparsers.add_parser(
        "verify",
        help="Verify SHA-256 hash-chain integrity of a JSON ledger export",
    )
    verify_parser.add_argument(
        "--ledger",
        required=True,
        help="Path to JSON ledger file or '-' for stdin",
    )
    verify_parser.add_argument(
        "--format",
        choices=("json", "text"),
        default="text",
        help="Output format (default: text)",
    )
    verify_parser.set_defaults(handler=_cmd_verify)

    list_parser = subparsers.add_parser(
        "list-presets",
        help="List all deterministic chaos presets",
    )
    list_parser.add_argument(
        "--format",
        choices=("json", "text"),
        default="text",
        help="Output format (default: text)",
    )
    list_parser.set_defaults(handler=_cmd_list_presets)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entrypoint returning deterministic exit codes (0=pass, 1=fail, 2=bad input)."""
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    handler = args.handler
    return int(handler(args))


if __name__ == "__main__":
    raise SystemExit(main())
