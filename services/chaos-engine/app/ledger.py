"""Deterministic SHA-256 hash-chained ledger helpers matching veriledger.v1.json."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence

from app.models import LedgerEvent, LedgerVerifyResponse

GENESIS_HASH: str = "sha256:" + ("0" * 64)


def compute_event_hash(
    *,
    seq: int,
    run_id: str,
    preset_id: str,
    idempotency_key: str,
    trace_id: str,
    verdict: str,
    prev_hash: str,
) -> str:
    """Compute canonical SHA-256 digest matching Python, TypeScript, and Rust verifiers."""
    canonical_payload = json.dumps(
        {
            "seq": seq,
            "run_id": run_id,
            "preset_id": preset_id,
            "idempotency_key": idempotency_key,
            "trace_id": trace_id,
            "verdict": verdict,
            "prev_hash": prev_hash,
        },
        separators=(",", ":"),
        sort_keys=True,
    )
    return "sha256:" + hashlib.sha256(canonical_payload.encode("utf-8")).hexdigest()


def verify_ledger_chain(events: Sequence[LedgerEvent]) -> LedgerVerifyResponse:
    """Walk events seq=1..N and verify prev_hash linkage and canonical event_hash."""
    if not events:
        return LedgerVerifyResponse(
            total_events=0,
            chain_intact=True,
            head_hash=GENESIS_HASH,
            broken_at_seq=None,
        )

    ordered = sorted(events, key=lambda ev: ev.seq)
    expected_prev = GENESIS_HASH
    expected_seq = 1

    for ev in ordered:
        if ev.seq != expected_seq or ev.prev_hash != expected_prev:
            return LedgerVerifyResponse(
                total_events=len(ordered),
                chain_intact=False,
                head_hash=ordered[-1].event_hash,
                broken_at_seq=ev.seq,
            )
        recomputed = compute_event_hash(
            seq=ev.seq,
            run_id=ev.run_id,
            preset_id=ev.preset_id,
            idempotency_key=ev.idempotency_key,
            trace_id=ev.trace_id,
            verdict=ev.verdict,
            prev_hash=ev.prev_hash,
        )
        if ev.event_hash != recomputed:
            return LedgerVerifyResponse(
                total_events=len(ordered),
                chain_intact=False,
                head_hash=ordered[-1].event_hash,
                broken_at_seq=ev.seq,
            )
        expected_prev = ev.event_hash
        expected_seq += 1

    return LedgerVerifyResponse(
        total_events=len(ordered),
        chain_intact=True,
        head_hash=ordered[-1].event_hash,
        broken_at_seq=None,
    )
