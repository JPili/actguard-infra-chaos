"""Deterministic OTel span seed generator aligned with contracts/clickhouse_otel_sink.sql."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Final

SEED_BASE_EPOCH_MS: Final[int] = 1_797_940_800_000  # 2026-12-22T12:00:00Z
SEED_MAX_SPANS: Final[int] = 5000
SEED_PARQUET_FILENAME: Final[str] = "actguard_otel_spans_seed.parquet"


@dataclass(frozen=True, slots=True)
class SeedOtelSpan:
    """Single deterministic row matching contracts/clickhouse_otel_sink.sql actguard_otel_spans."""

    trace_id: str
    span_id: str
    parent_span_id: str
    name: str
    service_name: str
    status_code: str
    attributes: str
    start_time_ns: int
    duration_ns: int
    created_at_ms: int


def _det_hex(label: str, length: int) -> str:
    digest = hashlib.sha256(label.encode("utf-8")).hexdigest()
    return digest[:length]


def generate_deterministic_seed_spans(cycles: int = 50) -> list[SeedOtelSpan]:
    """Generate <= 5,000 deterministic spans matching actguard_otel_spans DDL."""
    clamped_cycles = max(1, min(200, cycles))
    rows: list[SeedOtelSpan] = []

    templates: tuple[
        tuple[str, tuple[tuple[str, str, str, int, bool], ...]],
        ...,
    ] = (
        (
            "preset-http-500-burst",
            (
                ("edge.ingress", "actguard-edge", "OK", 18_500_000, True),
                ("engine.chaos.run", "chaos-engine", "OK", 14_200_000, True),
                ("target.attempt#1", "chaos-simulator", "ERROR", 6_100_000, False),
                ("target.attempt#2", "chaos-simulator", "ERROR", 6_800_000, False),
                ("target.attempt#3", "chaos-simulator", "ERROR", 7_300_000, False),
                ("target.attempt#4", "chaos-simulator", "OK", 4_900_000, False),
                ("ledger.commit", "veriledger", "OK", 3_200_000, True),
            ),
        ),
        (
            "preset-cold-start-202",
            (
                ("edge.gate.wake", "actguard-edge", "OK", 22_000_000, True),
                ("engine.warmup.accepted", "chaos-engine", "OK", 3_400_000, False),
                ("engine.warmup.ready", "chaos-engine", "OK", 5_500_000, False),
                ("engine.chaos.run", "chaos-engine", "OK", 8_200_000, False),
                ("ledger.commit", "veriledger", "OK", 2_900_000, False),
            ),
        ),
        (
            "preset-duplicate-webhook",
            (
                ("edge.webhook.verify", "actguard-edge", "OK", 11_400_000, True),
                ("engine.webhook.verify", "chaos-engine", "OK", 4_600_000, True),
                ("engine.dedup.hit1", "chaos-engine", "OK", 2_800_000, False),
                ("engine.dedup.hit2", "chaos-engine", "OK", 1_900_000, False),
                ("ledger.commit", "veriledger", "OK", 3_100_000, False),
            ),
        ),
        (
            "preset-timeout-circuit",
            (
                ("edge.ingress", "actguard-edge", "OK", 42_000_000, True),
                ("engine.chaos.run", "chaos-engine", "OK", 38_000_000, False),
                ("target.call.timeout#1", "chaos-simulator", "ERROR", 150_500_000, False),
                ("target.call.timeout#2", "chaos-simulator", "ERROR", 151_200_000, False),
                ("oracle.circuit_open", "chaos-oracle", "OK", 4_100_000, False),
            ),
        ),
        (
            "preset-tamper-reject",
            (
                ("edge.ingress", "actguard-edge", "OK", 9_800_000, True),
                ("engine.chaos.run", "chaos-engine", "OK", 7_500_000, False),
                ("engine.integrity.reject", "chaos-engine", "ERROR", 3_300_000, False),
                ("otel.redactor.scrub", "otel-redactor", "OK", 2_100_000, True),
            ),
        ),
    )

    for cycle in range(clamped_cycles):
        minute_bucket = cycle % 6
        bucket_offset_ms = minute_bucket * 60_000 + (cycle // 6) * 1_500
        jitter_factor = 1.0 + ((cycle * 7) % 19) * 0.04

        for preset_idx, (preset_id, span_specs) in enumerate(templates):
            trace_id = _det_hex(f"seed-trace:{cycle}:{preset_id}", 32)
            root_span_id = _det_hex(f"seed-span:{cycle}:{preset_id}:0", 16)
            trace_start_ms = SEED_BASE_EPOCH_MS + bucket_offset_ms + preset_idx * 120
            offset_ns = 0

            for span_idx, (span_name, service_name, status_code, base_dur_ns, has_redacted) in (
                enumerate(span_specs)
            ):
                if len(rows) >= SEED_MAX_SPANS:
                    return rows
                span_id = (
                    root_span_id
                    if span_idx == 0
                    else _det_hex(f"seed-span:{cycle}:{preset_id}:{span_idx}", 16)
                )
                parent_span_id = "" if span_idx == 0 else root_span_id
                duration_ns = int(base_dur_ns * jitter_factor) + span_idx * 50_000
                start_ns = trace_start_ms * 1_000_000 + offset_ns
                attrs: dict[str, object] = {
                    "actguard.preset_id": preset_id,
                    "actguard.cycle": cycle,
                }
                if has_redacted:
                    attrs["http.request.header.authorization"] = "[REDACTED]"
                if status_code == "ERROR":
                    attrs["error.captured"] = True

                rows.append(
                    SeedOtelSpan(
                        trace_id=trace_id,
                        span_id=span_id,
                        parent_span_id=parent_span_id,
                        name=span_name,
                        service_name=service_name,
                        status_code=status_code,
                        attributes=json.dumps(attrs, separators=(",", ":"), sort_keys=True),
                        start_time_ns=start_ns,
                        duration_ns=duration_ns,
                        created_at_ms=trace_start_ms,
                    )
                )
                offset_ns += max(1_000_000, duration_ns // 4)

    return rows
