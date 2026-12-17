"""Dual-mode persistence: standalone SQLite, PostgreSQL (psycopg), and Neon HTTP SQL."""

from __future__ import annotations

import asyncio
import contextlib
import json
import sqlite3
from abc import ABC, abstractmethod
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast

import httpx
import psycopg

from app.ledger import GENESIS_HASH, compute_event_hash, verify_ledger_chain
from app.models import (
    ChaosRunResponse,
    LedgerEvent,
    LedgerHeadSummary,
    LedgerListResponse,
    LedgerVerifyResponse,
    OracleVerdict,
    OtelSpan,
    PresetId,
    SpanKind,
    SpansListResponse,
    SpanStatusCode,
    VerdictStatus,
    WarmupAcceptedResponse,
)
from app.oracle import evaluate_oracle
from app.simulator import SimulationResult, run_simulation
from app.telemetry import (
    SynthesizedSpan,
    build_traceparent,
    parse_traceparent,
    redact_attributes,
)


class IdempotencyMismatchError(Exception):
    """Raised when an idempotency_key is reused with a different preset_id."""


class RunNotFoundError(Exception):
    """Raised when polling an unknown idempotency_key."""


class ChaosStorage(ABC):
    """Abstract persistence interface for chaos runs, hash-chained ledger, and OTel ring buffer."""

    def __init__(self, ring_buffer_max: int = 5000) -> None:
        self.ring_buffer_max = max(1, min(5000, ring_buffer_max))

    @abstractmethod
    async def init(self) -> None:
        """Initialize schema / connections."""

    @abstractmethod
    async def close(self) -> None:
        """Release connections cleanly."""

    @abstractmethod
    async def start_or_get_run(
        self,
        *,
        preset_id: PresetId,
        idempotency_key: str,
        trace_id: str,
        traceparent: str,
        incoming_parent_span_id: str | None,
        warmup_cycles: int,
        webhook_secret: str,
        captured_headers: dict[str, str] | None = None,
    ) -> ChaosRunResponse | WarmupAcceptedResponse:
        """Execute or resume a run idempotently, enforcing zero double-writes and 409 mismatch."""

    @abstractmethod
    async def poll_run(
        self,
        *,
        idempotency_key: str,
        traceparent: str,
        webhook_secret: str,
    ) -> ChaosRunResponse | WarmupAcceptedResponse:
        """Advance warmup polls or return completed ChaosRunResponse."""

    @abstractmethod
    async def insert_spans(self, spans: Sequence[SynthesizedSpan]) -> int:
        """Batch-insert spans and prune ring buffer to <= ring_buffer_max."""

    @abstractmethod
    async def list_spans(
        self, *, trace_id: str | None = None, limit: int = 100
    ) -> SpansListResponse:
        """Query spans from otel_spans ring buffer."""

    @abstractmethod
    async def list_ledger(self, *, limit: int = 50) -> LedgerListResponse:
        """List ledger events and chain verification status."""

    @abstractmethod
    async def verify_ledger(self) -> LedgerVerifyResponse:
        """Verify entire veriledger_events hash chain."""


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _find_schema_sql() -> str:
    current = Path(__file__).resolve()
    for parent in current.parents:
        candidate = parent / "contracts" / "otel_spans.sql"
        if candidate.is_file():
            return candidate.read_text(encoding="utf-8")
    for fallback in (
        Path("/app/contracts/otel_spans.sql"),
        Path.cwd() / "contracts" / "otel_spans.sql",
    ):
        if fallback.is_file():
            return fallback.read_text(encoding="utf-8")
    raise FileNotFoundError("Could not locate contracts/otel_spans.sql")


_SQLITE_DDL = """
CREATE TABLE IF NOT EXISTS otel_spans (
  ring_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id       TEXT NOT NULL,
  span_id        TEXT NOT NULL,
  parent_span_id TEXT,
  service_name   TEXT NOT NULL,
  span_name      TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('SERVER','CLIENT','INTERNAL','PRODUCER','CONSUMER')),
  status_code    TEXT NOT NULL CHECK (status_code IN ('OK','ERROR','UNSET')),
  start_time_ns  INTEGER NOT NULL,
  duration_ns    INTEGER NOT NULL CHECK (duration_ns >= 0),
  attributes     TEXT NOT NULL DEFAULT '{}',
  created_at     TEXT NOT NULL,
  UNIQUE (trace_id, span_id)
);
CREATE INDEX IF NOT EXISTS idx_otel_spans_trace_start ON otel_spans (trace_id, start_time_ns ASC);
CREATE INDEX IF NOT EXISTS idx_otel_spans_created ON otel_spans (created_at DESC);

CREATE TABLE IF NOT EXISTS veriledger_events (
  seq              INTEGER PRIMARY KEY,
  run_id           TEXT NOT NULL,
  preset_id        TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL UNIQUE,
  trace_id         TEXT NOT NULL,
  verdict          TEXT NOT NULL CHECK (verdict IN ('PASS','FAIL')),
  prev_hash        TEXT NOT NULL,
  event_hash       TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_veriledger_trace ON veriledger_events (trace_id);

CREATE TABLE IF NOT EXISTS chaos_runs (
  idempotency_key  TEXT PRIMARY KEY,
  preset_id        TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('warming_up','completed')),
  polls_remaining  INTEGER NOT NULL DEFAULT 0 CHECK (polls_remaining >= 0),
  attempt          INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  trace_id         TEXT NOT NULL,
  response_json    TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
"""


def _resolve_effective_traceparent(
    incoming_traceparent: str, trace_id: str, sim: SimulationResult
) -> str:
    parsed = parse_traceparent(incoming_traceparent)
    if parsed is not None and parsed[0] == trace_id:
        return incoming_traceparent
    return build_traceparent(trace_id, sim.spans[0].span_id)


def _build_completed_response(
    *,
    sim: SimulationResult,
    oracle_verdict: OracleVerdict,
    trace_id: str,
    traceparent: str,
    ledger_head: LedgerHeadSummary,
) -> ChaosRunResponse:
    return ChaosRunResponse(
        run_id=sim.run_id,
        preset_id=sim.preset_id,
        status="completed",
        idempotent_replay=False,
        trace_id=trace_id,
        traceparent=traceparent,
        fault_injected=sim.fault_injected,
        oracle_verdict=oracle_verdict,
        ledger_head=ledger_head,
        spans_recorded=len(sim.spans),
    )


class SqliteStorage(ChaosStorage):
    """Standalone SQLite storage with BEGIN IMMEDIATE + asyncio.Lock + ring-buffer pruning."""

    def __init__(self, sqlite_path: str = ":memory:", ring_buffer_max: int = 5000) -> None:
        super().__init__(ring_buffer_max=ring_buffer_max)
        self._sqlite_path = sqlite_path
        self._conn: sqlite3.Connection | None = None
        self._lock = asyncio.Lock()

    async def init(self) -> None:
        async with self._lock:
            if self._conn is None:
                self._conn = sqlite3.connect(
                    self._sqlite_path,
                    isolation_level=None,
                    check_same_thread=False,
                )
                self._conn.row_factory = sqlite3.Row
                self._conn.executescript(_SQLITE_DDL)

    async def close(self) -> None:
        async with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    def _require_conn(self) -> sqlite3.Connection:
        if self._conn is None:
            raise RuntimeError("SqliteStorage not initialized")
        return self._conn

    def _fetch_all_ledger_events_sync(self, conn: sqlite3.Connection) -> list[LedgerEvent]:
        rows = conn.execute(
            "SELECT seq, run_id, preset_id, idempotency_key, trace_id, verdict, "
            "prev_hash, event_hash, created_at FROM veriledger_events ORDER BY seq ASC"
        ).fetchall()
        return [
            LedgerEvent(
                seq=int(row["seq"]),
                run_id=str(row["run_id"]),
                preset_id=cast(PresetId, row["preset_id"]),
                idempotency_key=str(row["idempotency_key"]),
                trace_id=str(row["trace_id"]),
                verdict=cast(VerdictStatus, row["verdict"]),
                prev_hash=str(row["prev_hash"]),
                event_hash=str(row["event_hash"]),
                created_at=str(row["created_at"]),
            )
            for row in rows
        ]

    def _insert_spans_sync(
        self, conn: sqlite3.Connection, spans: Sequence[SynthesizedSpan]
    ) -> int:
        now = _now_iso()
        for sp in spans:
            clean_attrs = redact_attributes(sp.attributes)
            conn.execute(
                """
                INSERT OR IGNORE INTO otel_spans
                  (trace_id, span_id, parent_span_id, service_name, span_name, kind,
                   status_code, start_time_ns, duration_ns, attributes, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    sp.trace_id,
                    sp.span_id,
                    sp.parent_span_id,
                    sp.service_name,
                    sp.span_name,
                    sp.kind,
                    sp.status_code,
                    sp.start_time_ns,
                    sp.duration_ns,
                    json.dumps(clean_attrs, separators=(",", ":"), sort_keys=True),
                    now,
                ),
            )
        conn.execute(
            """
            DELETE FROM otel_spans
            WHERE ring_id NOT IN (
              SELECT ring_id FROM otel_spans ORDER BY ring_id DESC LIMIT ?
            )
            """,
            (self.ring_buffer_max,),
        )
        row = conn.execute("SELECT COUNT(*) AS cnt FROM otel_spans").fetchone()
        return int(row["cnt"]) if row is not None else 0

    def _commit_simulation_sync(
        self,
        conn: sqlite3.Connection,
        *,
        preset_id: PresetId,
        idempotency_key: str,
        trace_id: str,
        traceparent: str,
        incoming_parent_span_id: str | None,
        webhook_secret: str,
        captured_headers: dict[str, str] | None,
        update_existing_run: bool,
    ) -> ChaosRunResponse:
        existing_events = self._fetch_all_ledger_events_sync(conn)
        chain_check = verify_ledger_chain(existing_events)
        sim = run_simulation(
            preset_id=preset_id,
            idempotency_key=idempotency_key,
            trace_id=trace_id,
            incoming_parent_span_id=incoming_parent_span_id,
            existing_events=existing_events,
            chain_intact_before=chain_check.chain_intact,
            webhook_secret=webhook_secret,
            captured_headers=captured_headers,
        )
        oracle_verdict = evaluate_oracle(sim.observation)

        if sim.should_commit_ledger:
            if existing_events:
                last_ev = existing_events[-1]
                next_seq = last_ev.seq + 1
                prev_hash = last_ev.event_hash
            else:
                next_seq = 1
                prev_hash = GENESIS_HASH
            event_hash = compute_event_hash(
                seq=next_seq,
                run_id=sim.run_id,
                preset_id=preset_id,
                idempotency_key=idempotency_key,
                trace_id=trace_id,
                verdict=oracle_verdict.verdict,
                prev_hash=prev_hash,
            )
            conn.execute(
                """
                INSERT INTO veriledger_events
                  (seq, run_id, preset_id, idempotency_key, trace_id, verdict,
                   prev_hash, event_hash, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    next_seq,
                    sim.run_id,
                    preset_id,
                    idempotency_key,
                    trace_id,
                    oracle_verdict.verdict,
                    prev_hash,
                    event_hash,
                    _now_iso(),
                ),
            )
            ledger_head = LedgerHeadSummary(
                seq=next_seq, event_hash=event_hash, prev_hash=prev_hash
            )
        elif existing_events:
            last_ev = existing_events[-1]
            ledger_head = LedgerHeadSummary(
                seq=last_ev.seq, event_hash=last_ev.event_hash, prev_hash=last_ev.prev_hash
            )
        else:
            ledger_head = LedgerHeadSummary(
                seq=0, event_hash=GENESIS_HASH, prev_hash=GENESIS_HASH
            )

        self._insert_spans_sync(conn, sim.spans)
        effective_traceparent = _resolve_effective_traceparent(traceparent, trace_id, sim)
        response = _build_completed_response(
            sim=sim,
            oracle_verdict=oracle_verdict,
            trace_id=trace_id,
            traceparent=effective_traceparent,
            ledger_head=ledger_head,
        )
        payload_json = json.dumps(response.model_dump(by_alias=True))
        now = _now_iso()
        if update_existing_run:
            conn.execute(
                """
                UPDATE chaos_runs
                SET status = 'completed', polls_remaining = 0, response_json = ?, updated_at = ?
                WHERE idempotency_key = ?
                """,
                (payload_json, now, idempotency_key),
            )
        else:
            conn.execute(
                """
                INSERT INTO chaos_runs
                  (idempotency_key, preset_id, status, polls_remaining, attempt,
                   trace_id, response_json, created_at, updated_at)
                VALUES (?, ?, 'completed', 0, 1, ?, ?, ?, ?)
                """,
                (idempotency_key, preset_id, trace_id, payload_json, now, now),
            )
        return response

    async def start_or_get_run(
        self,
        *,
        preset_id: PresetId,
        idempotency_key: str,
        trace_id: str,
        traceparent: str,
        incoming_parent_span_id: str | None,
        warmup_cycles: int,
        webhook_secret: str,
        captured_headers: dict[str, str] | None = None,
    ) -> ChaosRunResponse | WarmupAcceptedResponse:
        async with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                existing = conn.execute(
                    "SELECT preset_id, status, attempt, trace_id, response_json "
                    "FROM chaos_runs WHERE idempotency_key = ?",
                    (idempotency_key,),
                ).fetchone()
                if existing is not None:
                    if str(existing["preset_id"]) != preset_id:
                        conn.execute("ROLLBACK")
                        raise IdempotencyMismatchError(
                            f"idempotency_key {idempotency_key} already bound to "
                            f"{existing['preset_id']}"
                        )
                    if str(existing["status"]) == "warming_up":
                        conn.execute("COMMIT")
                        return WarmupAcceptedResponse(
                            status="warming_up",
                            phase="engine_warmup",
                            retry_after_ms=3000,
                            attempt=int(existing["attempt"]),
                            trace_id=str(existing["trace_id"]),
                            idempotency_key=idempotency_key,
                        )
                    cached = ChaosRunResponse.model_validate_json(str(existing["response_json"]))
                    replayed = cached.model_copy(update={"idempotent_replay": True})
                    conn.execute("COMMIT")
                    return replayed

                if warmup_cycles > 0:
                    now = _now_iso()
                    conn.execute(
                        """
                        INSERT INTO chaos_runs
                          (idempotency_key, preset_id, status, polls_remaining, attempt,
                           trace_id, response_json, created_at, updated_at)
                        VALUES (?, ?, 'warming_up', ?, 1, ?, NULL, ?, ?)
                        """,
                        (idempotency_key, preset_id, warmup_cycles, trace_id, now, now),
                    )
                    conn.execute("COMMIT")
                    return WarmupAcceptedResponse(
                        status="warming_up",
                        phase="engine_warmup",
                        retry_after_ms=3000,
                        attempt=1,
                        trace_id=trace_id,
                        idempotency_key=idempotency_key,
                    )

                response = self._commit_simulation_sync(
                    conn,
                    preset_id=preset_id,
                    idempotency_key=idempotency_key,
                    trace_id=trace_id,
                    traceparent=traceparent,
                    incoming_parent_span_id=incoming_parent_span_id,
                    webhook_secret=webhook_secret,
                    captured_headers=captured_headers,
                    update_existing_run=False,
                )
                conn.execute("COMMIT")
                return response
            except Exception:
                with contextlib.suppress(sqlite3.Error):
                    conn.execute("ROLLBACK")
                raise

    async def poll_run(
        self,
        *,
        idempotency_key: str,
        traceparent: str,
        webhook_secret: str,
    ) -> ChaosRunResponse | WarmupAcceptedResponse:
        async with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                row = conn.execute(
                    "SELECT preset_id, status, polls_remaining, attempt, trace_id, response_json "
                    "FROM chaos_runs WHERE idempotency_key = ?",
                    (idempotency_key,),
                ).fetchone()
                if row is None:
                    conn.execute("ROLLBACK")
                    raise RunNotFoundError(f"Unknown idempotency_key: {idempotency_key}")

                if str(row["status"]) == "completed":
                    cached = ChaosRunResponse.model_validate_json(str(row["response_json"]))
                    conn.execute("COMMIT")
                    return cached

                remaining = max(0, int(row["polls_remaining"]) - 1)
                next_attempt = int(row["attempt"]) + 1
                stored_trace_id = str(row["trace_id"])
                stored_preset = cast(PresetId, row["preset_id"])

                if remaining > 0:
                    conn.execute(
                        """
                        UPDATE chaos_runs
                        SET polls_remaining = ?, attempt = ?, updated_at = ?
                        WHERE idempotency_key = ?
                        """,
                        (remaining, next_attempt, _now_iso(), idempotency_key),
                    )
                    conn.execute("COMMIT")
                    return WarmupAcceptedResponse(
                        status="warming_up",
                        phase="engine_warmup",
                        retry_after_ms=3000,
                        attempt=next_attempt,
                        trace_id=stored_trace_id,
                        idempotency_key=idempotency_key,
                    )

                response = self._commit_simulation_sync(
                    conn,
                    preset_id=stored_preset,
                    idempotency_key=idempotency_key,
                    trace_id=stored_trace_id,
                    traceparent=traceparent,
                    incoming_parent_span_id=None,
                    webhook_secret=webhook_secret,
                    captured_headers=None,
                    update_existing_run=True,
                )
                conn.execute("COMMIT")
                return response
            except Exception:
                with contextlib.suppress(sqlite3.Error):
                    conn.execute("ROLLBACK")
                raise

    async def insert_spans(self, spans: Sequence[SynthesizedSpan]) -> int:
        async with self._lock:
            conn = self._require_conn()
            conn.execute("BEGIN IMMEDIATE")
            try:
                total = self._insert_spans_sync(conn, spans)
                conn.execute("COMMIT")
                return total
            except Exception:
                with contextlib.suppress(sqlite3.Error):
                    conn.execute("ROLLBACK")
                raise

    async def list_spans(
        self, *, trace_id: str | None = None, limit: int = 100
    ) -> SpansListResponse:
        async with self._lock:
            conn = self._require_conn()
            total_row = conn.execute("SELECT COUNT(*) AS cnt FROM otel_spans").fetchone()
            total = int(total_row["cnt"]) if total_row is not None else 0
            if trace_id:
                rows = conn.execute(
                    """
                    SELECT ring_id, trace_id, span_id, parent_span_id, service_name,
                           span_name, kind, status_code, start_time_ns, duration_ns, attributes
                    FROM otel_spans
                    WHERE trace_id = ?
                    ORDER BY start_time_ns ASC, ring_id ASC
                    LIMIT ?
                    """,
                    (trace_id, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT ring_id, trace_id, span_id, parent_span_id, service_name,
                           span_name, kind, status_code, start_time_ns, duration_ns, attributes
                    FROM otel_spans
                    ORDER BY ring_id DESC
                    LIMIT ?
                    """,
                    (limit,),
                ).fetchall()

            spans = [
                OtelSpan(
                    ring_id=int(r["ring_id"]),
                    trace_id=str(r["trace_id"]),
                    span_id=str(r["span_id"]),
                    parent_span_id=str(r["parent_span_id"]) if r["parent_span_id"] else None,
                    service_name=str(r["service_name"]),
                    span_name=str(r["span_name"]),
                    kind=cast(SpanKind, r["kind"]),
                    status_code=cast(SpanStatusCode, r["status_code"]),
                    start_time_ns=int(r["start_time_ns"]),
                    duration_ns=int(r["duration_ns"]),
                    attributes=json.loads(str(r["attributes"])),
                )
                for r in rows
            ]
            return SpansListResponse(
                total_in_ring=min(total, self.ring_buffer_max),
                ring_max=5000,
                spans=spans,
            )

    async def list_ledger(self, *, limit: int = 50) -> LedgerListResponse:
        async with self._lock:
            conn = self._require_conn()
            events = self._fetch_all_ledger_events_sync(conn)
            verify = verify_ledger_chain(events)
            sliced = events[-limit:] if limit < len(events) else events
            return LedgerListResponse(
                total_events=verify.total_events,
                chain_intact=verify.chain_intact,
                head_hash=verify.head_hash,
                events=sliced,
            )

    async def verify_ledger(self) -> LedgerVerifyResponse:
        async with self._lock:
            conn = self._require_conn()
            events = self._fetch_all_ledger_events_sync(conn)
            return verify_ledger_chain(events)


class PostgresStorage(ChaosStorage):
    """PostgreSQL / Neon ACID storage using psycopg[binary] and pg_advisory_xact_lock."""

    def __init__(self, database_url: str, ring_buffer_max: int = 5000) -> None:
        super().__init__(ring_buffer_max=ring_buffer_max)
        self._database_url = database_url

    async def init(self) -> None:
        ddl = _find_schema_sql()
        last_err: Exception | None = None
        for attempt in range(20):
            try:
                async with (
                    await psycopg.AsyncConnection.connect(self._database_url) as conn,
                    conn.transaction(),
                ):
                    await conn.execute(
                        "SELECT pg_advisory_xact_lock(hashtext('actguard_schema_init'))"
                    )
                    await conn.execute(ddl)
                return
            except psycopg.OperationalError as exc:
                last_err = exc
                if attempt == 19:
                    break
                await asyncio.sleep(0.5)
        if last_err is not None:
            raise last_err

    async def close(self) -> None:
        return None

    async def _fetch_all_events(self, conn: psycopg.AsyncConnection[Any]) -> list[LedgerEvent]:
        async with conn.cursor() as cur:
            await cur.execute(
                "SELECT seq, run_id, preset_id, idempotency_key, trace_id, verdict, "
                "prev_hash, event_hash, created_at FROM veriledger_events ORDER BY seq ASC"
            )
            rows = await cur.fetchall()
        return [
            LedgerEvent(
                seq=int(r[0]),
                run_id=str(r[1]),
                preset_id=cast(PresetId, r[2]),
                idempotency_key=str(r[3]),
                trace_id=str(r[4]),
                verdict=cast(VerdictStatus, r[5]),
                prev_hash=str(r[6]),
                event_hash=str(r[7]),
                created_at=r[8].isoformat() if hasattr(r[8], "isoformat") else str(r[8]),
            )
            for r in rows
        ]

    async def _insert_spans_tx(
        self, conn: psycopg.AsyncConnection[Any], spans: Sequence[SynthesizedSpan]
    ) -> int:
        async with conn.cursor() as cur:
            for sp in spans:
                clean_attrs = redact_attributes(sp.attributes)
                await cur.execute(
                    """
                    INSERT INTO otel_spans
                      (trace_id, span_id, parent_span_id, service_name, span_name, kind,
                       status_code, start_time_ns, duration_ns, attributes)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                    ON CONFLICT (trace_id, span_id) DO NOTHING
                    """,
                    (
                        sp.trace_id,
                        sp.span_id,
                        sp.parent_span_id,
                        sp.service_name,
                        sp.span_name,
                        sp.kind,
                        sp.status_code,
                        sp.start_time_ns,
                        sp.duration_ns,
                        json.dumps(clean_attrs, separators=(",", ":"), sort_keys=True),
                    ),
                )
            offset_val = max(0, self.ring_buffer_max - 1)
            await cur.execute(
                """
                DELETE FROM otel_spans
                WHERE ring_id < (
                  SELECT ring_id FROM otel_spans ORDER BY ring_id DESC OFFSET %s LIMIT 1
                )
                """,
                (offset_val,),
            )
            await cur.execute("SELECT COUNT(*) FROM otel_spans")
            row = await cur.fetchone()
            return int(row[0]) if row is not None else 0

    async def _commit_simulation_tx(
        self,
        conn: psycopg.AsyncConnection[Any],
        *,
        preset_id: PresetId,
        idempotency_key: str,
        trace_id: str,
        traceparent: str,
        incoming_parent_span_id: str | None,
        webhook_secret: str,
        captured_headers: dict[str, str] | None,
        update_existing_run: bool,
    ) -> ChaosRunResponse:
        await conn.execute("SELECT pg_advisory_xact_lock(hashtext('veriledger_append'))")
        existing_events = await self._fetch_all_events(conn)
        chain_check = verify_ledger_chain(existing_events)
        sim = run_simulation(
            preset_id=preset_id,
            idempotency_key=idempotency_key,
            trace_id=trace_id,
            incoming_parent_span_id=incoming_parent_span_id,
            existing_events=existing_events,
            chain_intact_before=chain_check.chain_intact,
            webhook_secret=webhook_secret,
            captured_headers=captured_headers,
        )
        oracle_verdict = evaluate_oracle(sim.observation)

        if sim.should_commit_ledger:
            if existing_events:
                last_ev = existing_events[-1]
                next_seq = last_ev.seq + 1
                prev_hash = last_ev.event_hash
            else:
                next_seq = 1
                prev_hash = GENESIS_HASH
            event_hash = compute_event_hash(
                seq=next_seq,
                run_id=sim.run_id,
                preset_id=preset_id,
                idempotency_key=idempotency_key,
                trace_id=trace_id,
                verdict=oracle_verdict.verdict,
                prev_hash=prev_hash,
            )
            await conn.execute(
                """
                INSERT INTO veriledger_events
                  (seq, run_id, preset_id, idempotency_key, trace_id, verdict,
                   prev_hash, event_hash)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    next_seq,
                    sim.run_id,
                    preset_id,
                    idempotency_key,
                    trace_id,
                    oracle_verdict.verdict,
                    prev_hash,
                    event_hash,
                ),
            )
            ledger_head = LedgerHeadSummary(
                seq=next_seq, event_hash=event_hash, prev_hash=prev_hash
            )
        elif existing_events:
            last_ev = existing_events[-1]
            ledger_head = LedgerHeadSummary(
                seq=last_ev.seq, event_hash=last_ev.event_hash, prev_hash=last_ev.prev_hash
            )
        else:
            ledger_head = LedgerHeadSummary(
                seq=0, event_hash=GENESIS_HASH, prev_hash=GENESIS_HASH
            )

        await self._insert_spans_tx(conn, sim.spans)
        effective_traceparent = _resolve_effective_traceparent(traceparent, trace_id, sim)
        response = _build_completed_response(
            sim=sim,
            oracle_verdict=oracle_verdict,
            trace_id=trace_id,
            traceparent=effective_traceparent,
            ledger_head=ledger_head,
        )
        payload_json = json.dumps(response.model_dump(by_alias=True))
        if update_existing_run:
            await conn.execute(
                """
                UPDATE chaos_runs
                SET status = 'completed', polls_remaining = 0,
                    response_json = %s::jsonb, updated_at = NOW()
                WHERE idempotency_key = %s
                """,
                (payload_json, idempotency_key),
            )
        else:
            await conn.execute(
                """
                INSERT INTO chaos_runs
                  (idempotency_key, preset_id, status, polls_remaining, attempt,
                   trace_id, response_json)
                VALUES (%s, %s, 'completed', 0, 1, %s, %s::jsonb)
                """,
                (idempotency_key, preset_id, trace_id, payload_json),
            )
        return response

    async def start_or_get_run(
        self,
        *,
        preset_id: PresetId,
        idempotency_key: str,
        trace_id: str,
        traceparent: str,
        incoming_parent_span_id: str | None,
        warmup_cycles: int,
        webhook_secret: str,
        captured_headers: dict[str, str] | None = None,
    ) -> ChaosRunResponse | WarmupAcceptedResponse:
        async with (
            await psycopg.AsyncConnection.connect(self._database_url) as conn,
            conn.transaction(),
        ):
            await conn.execute("SELECT pg_advisory_xact_lock(hashtext('veriledger_append'))")
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT preset_id, status, attempt, trace_id, response_json "
                    "FROM chaos_runs WHERE idempotency_key = %s",
                    (idempotency_key,),
                )
                existing = await cur.fetchone()
            if existing is not None:
                if str(existing[0]) != preset_id:
                    raise IdempotencyMismatchError(
                        f"idempotency_key {idempotency_key} already bound to {existing[0]}"
                    )
                if str(existing[1]) == "warming_up":
                    return WarmupAcceptedResponse(
                        status="warming_up",
                        phase="engine_warmup",
                        retry_after_ms=3000,
                        attempt=int(existing[2]),
                        trace_id=str(existing[3]),
                        idempotency_key=idempotency_key,
                    )
                raw_resp = existing[4]
                cached = (
                    ChaosRunResponse.model_validate(raw_resp)
                    if isinstance(raw_resp, dict)
                    else ChaosRunResponse.model_validate_json(str(raw_resp))
                )
                return cached.model_copy(update={"idempotent_replay": True})

            if warmup_cycles > 0:
                await conn.execute(
                    """
                    INSERT INTO chaos_runs
                      (idempotency_key, preset_id, status, polls_remaining, attempt, trace_id)
                    VALUES (%s, %s, 'warming_up', %s, 1, %s)
                    """,
                    (idempotency_key, preset_id, warmup_cycles, trace_id),
                )
                return WarmupAcceptedResponse(
                    status="warming_up",
                    phase="engine_warmup",
                    retry_after_ms=3000,
                    attempt=1,
                    trace_id=trace_id,
                    idempotency_key=idempotency_key,
                )

            return await self._commit_simulation_tx(
                conn,
                preset_id=preset_id,
                idempotency_key=idempotency_key,
                trace_id=trace_id,
                traceparent=traceparent,
                incoming_parent_span_id=incoming_parent_span_id,
                webhook_secret=webhook_secret,
                captured_headers=captured_headers,
                update_existing_run=False,
            )

    async def poll_run(
        self,
        *,
        idempotency_key: str,
        traceparent: str,
        webhook_secret: str,
    ) -> ChaosRunResponse | WarmupAcceptedResponse:
        async with (
            await psycopg.AsyncConnection.connect(self._database_url) as conn,
            conn.transaction(),
        ):
            await conn.execute("SELECT pg_advisory_xact_lock(hashtext('veriledger_append'))")
            async with conn.cursor() as cur:
                await cur.execute(
                    "SELECT preset_id, status, polls_remaining, attempt, trace_id, "
                    "response_json FROM chaos_runs WHERE idempotency_key = %s",
                    (idempotency_key,),
                )
                row = await cur.fetchone()
            if row is None:
                raise RunNotFoundError(f"Unknown idempotency_key: {idempotency_key}")
            if str(row[1]) == "completed":
                raw_resp = row[5]
                return (
                    ChaosRunResponse.model_validate(raw_resp)
                    if isinstance(raw_resp, dict)
                    else ChaosRunResponse.model_validate_json(str(raw_resp))
                )
            remaining = max(0, int(row[2]) - 1)
            next_attempt = int(row[3]) + 1
            stored_trace_id = str(row[4])
            stored_preset = cast(PresetId, row[0])
            if remaining > 0:
                await conn.execute(
                    """
                    UPDATE chaos_runs
                    SET polls_remaining = %s, attempt = %s, updated_at = NOW()
                    WHERE idempotency_key = %s
                    """,
                    (remaining, next_attempt, idempotency_key),
                )
                return WarmupAcceptedResponse(
                    status="warming_up",
                    phase="engine_warmup",
                    retry_after_ms=3000,
                    attempt=next_attempt,
                    trace_id=stored_trace_id,
                    idempotency_key=idempotency_key,
                )
            return await self._commit_simulation_tx(
                conn,
                preset_id=stored_preset,
                idempotency_key=idempotency_key,
                trace_id=stored_trace_id,
                traceparent=traceparent,
                incoming_parent_span_id=None,
                webhook_secret=webhook_secret,
                captured_headers=None,
                update_existing_run=True,
            )

    async def insert_spans(self, spans: Sequence[SynthesizedSpan]) -> int:
        async with (
            await psycopg.AsyncConnection.connect(self._database_url) as conn,
            conn.transaction(),
        ):
            return await self._insert_spans_tx(conn, spans)

    async def list_spans(
        self, *, trace_id: str | None = None, limit: int = 100
    ) -> SpansListResponse:
        async with (
            await psycopg.AsyncConnection.connect(self._database_url) as conn,
            conn.cursor() as cur,
        ):
            await cur.execute("SELECT COUNT(*) FROM otel_spans")
            cnt_row = await cur.fetchone()
            total = int(cnt_row[0]) if cnt_row is not None else 0
            if trace_id:
                await cur.execute(
                    """
                    SELECT ring_id, trace_id, span_id, parent_span_id, service_name,
                           span_name, kind, status_code, start_time_ns, duration_ns, attributes
                    FROM otel_spans
                    WHERE trace_id = %s
                    ORDER BY start_time_ns ASC, ring_id ASC
                    LIMIT %s
                    """,
                    (trace_id, limit),
                )
            else:
                await cur.execute(
                    """
                    SELECT ring_id, trace_id, span_id, parent_span_id, service_name,
                           span_name, kind, status_code, start_time_ns, duration_ns, attributes
                    FROM otel_spans
                    ORDER BY ring_id DESC
                    LIMIT %s
                    """,
                    (limit,),
                )
            rows = await cur.fetchall()
        spans = [
            OtelSpan(
                ring_id=int(r[0]),
                trace_id=str(r[1]),
                span_id=str(r[2]),
                parent_span_id=str(r[3]) if r[3] else None,
                service_name=str(r[4]),
                span_name=str(r[5]),
                kind=cast(SpanKind, r[6]),
                status_code=cast(SpanStatusCode, r[7]),
                start_time_ns=int(r[8]),
                duration_ns=int(r[9]),
                attributes=r[10] if isinstance(r[10], dict) else json.loads(str(r[10])),
            )
            for r in rows
        ]
        return SpansListResponse(
            total_in_ring=min(total, self.ring_buffer_max),
            ring_max=5000,
            spans=spans,
        )

    async def list_ledger(self, *, limit: int = 50) -> LedgerListResponse:
        async with await psycopg.AsyncConnection.connect(self._database_url) as conn:
            events = await self._fetch_all_events(conn)
        verify = verify_ledger_chain(events)
        sliced = events[-limit:] if limit < len(events) else events
        return LedgerListResponse(
            total_events=verify.total_events,
            chain_intact=verify.chain_intact,
            head_hash=verify.head_hash,
            events=sliced,
        )

    async def verify_ledger(self) -> LedgerVerifyResponse:
        async with await psycopg.AsyncConnection.connect(self._database_url) as conn:
            events = await self._fetch_all_events(conn)
        return verify_ledger_chain(events)


class NeonHttpStorage(ChaosStorage):
    """Pure-HTTP Neon SQL adapter over httpx (zero grpcio, zero TCP pool)."""

    def __init__(
        self,
        neon_http_url: str,
        *,
        neon_api_key: str | None = None,
        ring_buffer_max: int = 5000,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__(ring_buffer_max=ring_buffer_max)
        self._neon_http_url = neon_http_url
        self._neon_api_key = neon_api_key
        self._owns_client = client is None
        headers: dict[str, str] = {"Content-Type": "application/json"}
        if neon_api_key:
            headers["Authorization"] = f"Bearer {neon_api_key}"
        self._client = client or httpx.AsyncClient(headers=headers, timeout=10.0)
        self._lock = asyncio.Lock()

    async def _query(self, sql: str, params: Sequence[Any] = ()) -> list[dict[str, Any]]:
        resp = await self._client.post(
            self._neon_http_url,
            json={"query": sql, "params": list(params)},
        )
        resp.raise_for_status()
        data = resp.json()
        rows = data.get("rows", [])
        return list(rows) if isinstance(rows, list) else []

    async def init(self) -> None:
        return None

    async def close(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def _fetch_all_events(self) -> list[LedgerEvent]:
        rows = await self._query(
            "SELECT seq, run_id, preset_id, idempotency_key, trace_id, verdict, "
            "prev_hash, event_hash, created_at FROM veriledger_events ORDER BY seq ASC"
        )
        return [
            LedgerEvent(
                seq=int(r["seq"]),
                run_id=str(r["run_id"]),
                preset_id=cast(PresetId, r["preset_id"]),
                idempotency_key=str(r["idempotency_key"]),
                trace_id=str(r["trace_id"]),
                verdict=cast(VerdictStatus, r["verdict"]),
                prev_hash=str(r["prev_hash"]),
                event_hash=str(r["event_hash"]),
                created_at=str(r["created_at"]),
            )
            for r in rows
        ]

    async def _insert_spans_locked(self, spans: Sequence[SynthesizedSpan]) -> int:
        for sp in spans:
            clean_attrs = redact_attributes(sp.attributes)
            await self._query(
                """
                INSERT INTO otel_spans
                  (trace_id, span_id, parent_span_id, service_name, span_name, kind,
                   status_code, start_time_ns, duration_ns, attributes)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
                ON CONFLICT (trace_id, span_id) DO NOTHING
                """,
                (
                    sp.trace_id,
                    sp.span_id,
                    sp.parent_span_id,
                    sp.service_name,
                    sp.span_name,
                    sp.kind,
                    sp.status_code,
                    sp.start_time_ns,
                    sp.duration_ns,
                    json.dumps(clean_attrs, separators=(",", ":"), sort_keys=True),
                ),
            )
        offset_val = max(0, self.ring_buffer_max - 1)
        await self._query(
            """
            DELETE FROM otel_spans
            WHERE ring_id < (
              SELECT ring_id FROM otel_spans ORDER BY ring_id DESC OFFSET $1 LIMIT 1
            )
            """,
            (offset_val,),
        )
        cnt_rows = await self._query("SELECT COUNT(*) AS cnt FROM otel_spans")
        return int(cnt_rows[0]["cnt"]) if cnt_rows else 0

    async def insert_spans(self, spans: Sequence[SynthesizedSpan]) -> int:
        async with self._lock:
            return await self._insert_spans_locked(spans)

    async def start_or_get_run(
        self,
        *,
        preset_id: PresetId,
        idempotency_key: str,
        trace_id: str,
        traceparent: str,
        incoming_parent_span_id: str | None,
        warmup_cycles: int,
        webhook_secret: str,
        captured_headers: dict[str, str] | None = None,
    ) -> ChaosRunResponse | WarmupAcceptedResponse:
        async with self._lock:
            rows = await self._query(
                "SELECT preset_id, status, attempt, trace_id, response_json "
                "FROM chaos_runs WHERE idempotency_key = $1",
                (idempotency_key,),
            )
            if rows:
                existing = rows[0]
                if str(existing["preset_id"]) != preset_id:
                    raise IdempotencyMismatchError(
                        f"idempotency_key {idempotency_key} already bound to "
                        f"{existing['preset_id']}"
                    )
                if str(existing["status"]) == "warming_up":
                    return WarmupAcceptedResponse(
                        status="warming_up",
                        phase="engine_warmup",
                        retry_after_ms=3000,
                        attempt=int(existing["attempt"]),
                        trace_id=str(existing["trace_id"]),
                        idempotency_key=idempotency_key,
                    )
                raw_resp = existing["response_json"]
                cached = (
                    ChaosRunResponse.model_validate(raw_resp)
                    if isinstance(raw_resp, dict)
                    else ChaosRunResponse.model_validate_json(str(raw_resp))
                )
                return cached.model_copy(update={"idempotent_replay": True})

            if warmup_cycles > 0:
                await self._query(
                    """
                    INSERT INTO chaos_runs
                      (idempotency_key, preset_id, status, polls_remaining, attempt, trace_id)
                    VALUES ($1, $2, 'warming_up', $3, 1, $4)
                    """,
                    (idempotency_key, preset_id, warmup_cycles, trace_id),
                )
                return WarmupAcceptedResponse(
                    status="warming_up",
                    phase="engine_warmup",
                    retry_after_ms=3000,
                    attempt=1,
                    trace_id=trace_id,
                    idempotency_key=idempotency_key,
                )

            existing_events = await self._fetch_all_events()
            chain_check = verify_ledger_chain(existing_events)
            sim = run_simulation(
                preset_id=preset_id,
                idempotency_key=idempotency_key,
                trace_id=trace_id,
                incoming_parent_span_id=incoming_parent_span_id,
                existing_events=existing_events,
                chain_intact_before=chain_check.chain_intact,
                webhook_secret=webhook_secret,
                captured_headers=captured_headers,
            )
            oracle_verdict = evaluate_oracle(sim.observation)
            if sim.should_commit_ledger:
                next_seq = existing_events[-1].seq + 1 if existing_events else 1
                prev_hash = existing_events[-1].event_hash if existing_events else GENESIS_HASH
                event_hash = compute_event_hash(
                    seq=next_seq,
                    run_id=sim.run_id,
                    preset_id=preset_id,
                    idempotency_key=idempotency_key,
                    trace_id=trace_id,
                    verdict=oracle_verdict.verdict,
                    prev_hash=prev_hash,
                )
                await self._query(
                    """
                    INSERT INTO veriledger_events
                      (seq, run_id, preset_id, idempotency_key, trace_id, verdict,
                       prev_hash, event_hash)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    """,
                    (
                        next_seq,
                        sim.run_id,
                        preset_id,
                        idempotency_key,
                        trace_id,
                        oracle_verdict.verdict,
                        prev_hash,
                        event_hash,
                    ),
                )
                ledger_head = LedgerHeadSummary(
                    seq=next_seq, event_hash=event_hash, prev_hash=prev_hash
                )
            elif existing_events:
                last_ev = existing_events[-1]
                ledger_head = LedgerHeadSummary(
                    seq=last_ev.seq, event_hash=last_ev.event_hash, prev_hash=last_ev.prev_hash
                )
            else:
                ledger_head = LedgerHeadSummary(
                    seq=0, event_hash=GENESIS_HASH, prev_hash=GENESIS_HASH
                )
            await self._insert_spans_locked(sim.spans)
            effective_traceparent = _resolve_effective_traceparent(traceparent, trace_id, sim)
            response = _build_completed_response(
                sim=sim,
                oracle_verdict=oracle_verdict,
                trace_id=trace_id,
                traceparent=effective_traceparent,
                ledger_head=ledger_head,
            )
            await self._query(
                """
                INSERT INTO chaos_runs
                  (idempotency_key, preset_id, status, polls_remaining, attempt,
                   trace_id, response_json)
                VALUES ($1, $2, 'completed', 0, 1, $3, $4::jsonb)
                """,
                (
                    idempotency_key,
                    preset_id,
                    trace_id,
                    json.dumps(response.model_dump(by_alias=True)),
                ),
            )
            return response

    async def poll_run(
        self,
        *,
        idempotency_key: str,
        traceparent: str,
        webhook_secret: str,
    ) -> ChaosRunResponse | WarmupAcceptedResponse:
        async with self._lock:
            rows = await self._query(
                "SELECT preset_id, status, polls_remaining, attempt, trace_id, response_json "
                "FROM chaos_runs WHERE idempotency_key = $1",
                (idempotency_key,),
            )
            if not rows:
                raise RunNotFoundError(f"Unknown idempotency_key: {idempotency_key}")
            row = rows[0]
            if str(row["status"]) == "completed":
                raw_resp = row["response_json"]
                return (
                    ChaosRunResponse.model_validate(raw_resp)
                    if isinstance(raw_resp, dict)
                    else ChaosRunResponse.model_validate_json(str(raw_resp))
                )
            remaining = max(0, int(row["polls_remaining"]) - 1)
            next_attempt = int(row["attempt"]) + 1
            stored_trace_id = str(row["trace_id"])
            stored_preset = cast(PresetId, row["preset_id"])
            if remaining > 0:
                await self._query(
                    """
                    UPDATE chaos_runs
                    SET polls_remaining = $1, attempt = $2, updated_at = NOW()
                    WHERE idempotency_key = $3
                    """,
                    (remaining, next_attempt, idempotency_key),
                )
                return WarmupAcceptedResponse(
                    status="warming_up",
                    phase="engine_warmup",
                    retry_after_ms=3000,
                    attempt=next_attempt,
                    trace_id=stored_trace_id,
                    idempotency_key=idempotency_key,
                )

            existing_events = await self._fetch_all_events()
            chain_check = verify_ledger_chain(existing_events)
            sim = run_simulation(
                preset_id=stored_preset,
                idempotency_key=idempotency_key,
                trace_id=stored_trace_id,
                incoming_parent_span_id=None,
                existing_events=existing_events,
                chain_intact_before=chain_check.chain_intact,
                webhook_secret=webhook_secret,
            )
            oracle_verdict = evaluate_oracle(sim.observation)
            if sim.should_commit_ledger:
                next_seq = existing_events[-1].seq + 1 if existing_events else 1
                prev_hash = existing_events[-1].event_hash if existing_events else GENESIS_HASH
                event_hash = compute_event_hash(
                    seq=next_seq,
                    run_id=sim.run_id,
                    preset_id=stored_preset,
                    idempotency_key=idempotency_key,
                    trace_id=stored_trace_id,
                    verdict=oracle_verdict.verdict,
                    prev_hash=prev_hash,
                )
                await self._query(
                    """
                    INSERT INTO veriledger_events
                      (seq, run_id, preset_id, idempotency_key, trace_id, verdict,
                       prev_hash, event_hash)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    """,
                    (
                        next_seq,
                        sim.run_id,
                        stored_preset,
                        idempotency_key,
                        stored_trace_id,
                        oracle_verdict.verdict,
                        prev_hash,
                        event_hash,
                    ),
                )
                ledger_head = LedgerHeadSummary(
                    seq=next_seq, event_hash=event_hash, prev_hash=prev_hash
                )
            elif existing_events:
                last_ev = existing_events[-1]
                ledger_head = LedgerHeadSummary(
                    seq=last_ev.seq, event_hash=last_ev.event_hash, prev_hash=last_ev.prev_hash
                )
            else:
                ledger_head = LedgerHeadSummary(
                    seq=0, event_hash=GENESIS_HASH, prev_hash=GENESIS_HASH
                )
            await self._insert_spans_locked(sim.spans)
            effective_traceparent = _resolve_effective_traceparent(
                traceparent, stored_trace_id, sim
            )
            response = _build_completed_response(
                sim=sim,
                oracle_verdict=oracle_verdict,
                trace_id=stored_trace_id,
                traceparent=effective_traceparent,
                ledger_head=ledger_head,
            )
            await self._query(
                """
                UPDATE chaos_runs
                SET status = 'completed', polls_remaining = 0,
                    response_json = $1::jsonb, updated_at = NOW()
                WHERE idempotency_key = $2
                """,
                (json.dumps(response.model_dump(by_alias=True)), idempotency_key),
            )
            return response

    async def list_spans(
        self, *, trace_id: str | None = None, limit: int = 100
    ) -> SpansListResponse:
        cnt_rows = await self._query("SELECT COUNT(*) AS cnt FROM otel_spans")
        total = int(cnt_rows[0]["cnt"]) if cnt_rows else 0
        if trace_id:
            rows = await self._query(
                """
                SELECT ring_id, trace_id, span_id, parent_span_id, service_name,
                       span_name, kind, status_code, start_time_ns, duration_ns, attributes
                FROM otel_spans
                WHERE trace_id = $1
                ORDER BY start_time_ns ASC, ring_id ASC
                LIMIT $2
                """,
                (trace_id, limit),
            )
        else:
            rows = await self._query(
                """
                SELECT ring_id, trace_id, span_id, parent_span_id, service_name,
                       span_name, kind, status_code, start_time_ns, duration_ns, attributes
                FROM otel_spans
                ORDER BY ring_id DESC
                LIMIT $1
                """,
                (limit,),
            )
        spans = [
            OtelSpan(
                ring_id=int(r["ring_id"]),
                trace_id=str(r["trace_id"]),
                span_id=str(r["span_id"]),
                parent_span_id=str(r["parent_span_id"]) if r["parent_span_id"] else None,
                service_name=str(r["service_name"]),
                span_name=str(r["span_name"]),
                kind=cast(SpanKind, r["kind"]),
                status_code=cast(SpanStatusCode, r["status_code"]),
                start_time_ns=int(r["start_time_ns"]),
                duration_ns=int(r["duration_ns"]),
                attributes=(
                    r["attributes"]
                    if isinstance(r["attributes"], dict)
                    else json.loads(str(r["attributes"]))
                ),
            )
            for r in rows
        ]
        return SpansListResponse(
            total_in_ring=min(total, self.ring_buffer_max),
            ring_max=5000,
            spans=spans,
        )

    async def list_ledger(self, *, limit: int = 50) -> LedgerListResponse:
        events = await self._fetch_all_events()
        verify = verify_ledger_chain(events)
        sliced = events[-limit:] if limit < len(events) else events
        return LedgerListResponse(
            total_events=verify.total_events,
            chain_intact=verify.chain_intact,
            head_hash=verify.head_hash,
            events=sliced,
        )

    async def verify_ledger(self) -> LedgerVerifyResponse:
        events = await self._fetch_all_events()
        return verify_ledger_chain(events)
