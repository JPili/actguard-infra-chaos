"""Embedded chDB Q1..Q4 analytics with clickhouse-local and deterministic in-process fallback."""

from __future__ import annotations

import asyncio
import importlib
import json
import logging
import math
import re
import shutil
import tempfile
import time
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, cast

from app.analytics_seed import (
    SEED_PARQUET_FILENAME,
    SeedOtelSpan,
    generate_deterministic_seed_spans,
)
from app.presets import find_contracts_dir

ChdbQueryId = Literal["Q1", "Q2", "Q3", "Q4"]
AnalyticsEngineName = Literal["chdb", "clickhouse-local", "edge-sim"]

SERVICE_NAME_RE = re.compile(r"^[a-zA-Z0-9._-]{0,64}$")
CHDB_COLD_START_TIMEOUT_S = 6.0
CHDB_MAX_DISK_BYTES = 25 * 1024 * 1024
logger = logging.getLogger(__name__)

QUERY_SQL: dict[ChdbQueryId, str] = {
    "Q1": """
        SELECT
            service_name,
            status_code,
            toUInt64(sum(span_count)) AS total_spans,
            round(quantileMerge(0.50)(duration_p50_ns) / 1000000.0, 3) AS p50_ms,
            round(quantileMerge(0.95)(duration_p95_ns) / 1000000.0, 3) AS p95_ms,
            round(quantileMerge(0.99)(duration_p99_ns) / 1000000.0, 3) AS p99_ms
        FROM actguard_latency_p95_1m
        WHERE ({service_name:String} = '' OR service_name = {service_name:String})
        GROUP BY service_name, status_code
        ORDER BY service_name ASC, status_code ASC
        LIMIT 100
        SETTINGS max_memory_usage=512000000, max_execution_time=2
    """.strip(),
    "Q2": """
        SELECT
            formatDateTime(bucket_minute, '%Y-%m-%dT%H:%i:%SZ') AS bucket_minute,
            service_name,
            toUInt64(sum(span_count)) AS total_spans,
            toUInt64(sumIf(span_count, status_code = 'ERROR')) AS error_spans,
            round(quantileMerge(0.95)(duration_p95_ns) / 1000000.0, 3) AS p95_ms
        FROM actguard_latency_p95_1m
        WHERE ({service_name:String} = '' OR service_name = {service_name:String})
        GROUP BY bucket_minute, service_name
        ORDER BY bucket_minute DESC, service_name ASC
        LIMIT 120
        SETTINGS max_memory_usage=512000000, max_execution_time=2
    """.strip(),
    "Q3": """
        SELECT
            service_name,
            name AS span_name,
            status_code,
            toUInt64(count()) AS span_count,
            round(avg(duration_ns) / 1000000.0, 3) AS avg_ms,
            round(quantile(0.95)(duration_ns) / 1000000.0, 3) AS p95_ms,
            round(max(duration_ns) / 1000000.0, 3) AS max_ms
        FROM actguard_otel_spans
        WHERE ({service_name:String} = '' OR service_name = {service_name:String})
        GROUP BY service_name, span_name, status_code
        ORDER BY p95_ms DESC, span_count DESC
        LIMIT 100
        SETTINGS max_memory_usage=512000000, max_execution_time=2
    """.strip(),
    "Q4": """
        SELECT
            service_name,
            JSONExtractString(attributes, 'actguard.preset_id') AS preset_id,
            status_code,
            toUInt64(count()) AS span_count,
            toUInt64(countIf(position(attributes, '[REDACTED]') > 0)) AS redacted_spans
        FROM actguard_otel_spans
        WHERE ({service_name:String} = '' OR service_name = {service_name:String})
        GROUP BY service_name, preset_id, status_code
        ORDER BY span_count DESC, service_name ASC
        LIMIT 100
        SETTINGS max_memory_usage=512000000, max_execution_time=2
    """.strip(),
}


def find_seed_parquet_path() -> Path:
    """Locate bundled contracts/actguard_otel_spans_seed.parquet."""
    contracts_dir = find_contracts_dir()
    candidate = contracts_dir / SEED_PARQUET_FILENAME
    if candidate.is_file():
        return candidate
    fallback = Path("/app/contracts") / SEED_PARQUET_FILENAME
    if fallback.is_file():
        return fallback
    raise FileNotFoundError(f"Could not locate contracts/{SEED_PARQUET_FILENAME}")


def find_clickhouse_ddl_statements() -> list[str]:
    """Load non-comment DDL statements from contracts/clickhouse_otel_sink.sql."""
    contracts_dir = find_contracts_dir()
    ddl_path = contracts_dir / "clickhouse_otel_sink.sql"
    if not ddl_path.is_file():
        ddl_path = Path("/app/contracts/clickhouse_otel_sink.sql")
    raw_lines = [
        line
        for line in ddl_path.read_text(encoding="utf-8").splitlines()
        if not line.lstrip().startswith("--")
    ]
    joined = "\n".join(raw_lines)
    return [stmt.strip() for stmt in joined.split(";") if stmt.strip()]


def _dir_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())


def _parse_json_each_row(raw_output: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in raw_output.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        parsed = json.loads(stripped)
        if isinstance(parsed, dict):
            rows.append(cast(dict[str, Any], parsed))
    return rows


def _validated_seed_parquet_literal() -> str:
    resolved_seed = find_seed_parquet_path().resolve()
    contracts_root = find_contracts_dir().resolve()
    seed_str = str(resolved_seed)
    if (
        not resolved_seed.is_file()
        or resolved_seed.suffix != ".parquet"
        or not resolved_seed.is_relative_to(contracts_root)
        or any(ch in seed_str for ch in ("'", "\\", ";", "\n", "\r"))
    ):
        raise ValueError(f"Invalid Parquet seed path: {seed_str}")
    return f"'{seed_str}'"


def _run_chdb_sync(
    *,
    query_id: ChdbQueryId,
    service_name: str,
    chdb_data_dir: str,
) -> list[dict[str, Any]]:
    """Lazily import chdb, seed /tmp/chdb if empty, and run parameterized JSONEachRow query."""
    if not SERVICE_NAME_RE.match(service_name):
        raise ValueError("service_name must match ^[a-zA-Z0-9._-]{0,64}$")

    # Lazy import inside handler path so --memory=512m standalone-ci never loads chdb at startup.
    chdb_session = importlib.import_module("chdb.session")

    data_path = Path(chdb_data_dir)
    if data_path.exists() and _dir_size_bytes(data_path) > CHDB_MAX_DISK_BYTES:
        shutil.rmtree(data_path, ignore_errors=True)
    data_path.mkdir(parents=True, exist_ok=True)

    seed_literal = _validated_seed_parquet_literal()
    ddl_statements = find_clickhouse_ddl_statements()

    sess = chdb_session.Session(path=str(data_path))
    try:
        for stmt in ddl_statements:
            sess.query(stmt)
        count_raw = str(sess.query("SELECT count() AS cnt FROM actguard_otel_spans", "JSONEachRow"))
        count_rows = _parse_json_each_row(count_raw)
        existing_count = int(count_rows[0].get("cnt", 0)) if count_rows else 0
        if existing_count == 0:
            insert_parts = (
                "INSERT INTO actguard_otel_spans "
                "SELECT trace_id, span_id, parent_span_id, name, service_name, "
                "status_code, attributes, start_time_ns, duration_ns, created_at "
                "FROM file(",
                seed_literal,
                ", Parquet)",
            )
            sess.query("".join(insert_parts))
        sess.query(f"SET param_service_name = '{service_name}'")
        raw_out = str(sess.query(QUERY_SQL[query_id], "JSONEachRow"))
        return _parse_json_each_row(raw_out)
    finally:
        close_fn = getattr(sess, "close", None)
        if callable(close_fn):
            close_fn()


async def _run_clickhouse_local(
    *,
    query_id: ChdbQueryId,
    service_name: str,
) -> list[dict[str, Any]] | None:
    """Execute parameterized Q1..Q4 via clickhouse local binary when installed."""
    ch_bin = shutil.which("clickhouse")
    if not ch_bin:
        return None
    seed_path = str(find_seed_parquet_path())
    ddl_statements = find_clickhouse_ddl_statements()
    insert_stmt = (
        "INSERT INTO actguard_otel_spans "
        "SELECT trace_id, span_id, parent_span_id, name, service_name, "
        "status_code, attributes, start_time_ns, duration_ns, created_at "
        "FROM file({seed_path:String}, Parquet)"
    )
    select_stmt = f"{QUERY_SQL[query_id]} FORMAT JSONEachRow"
    script = ";\n".join([*ddl_statements, insert_stmt, select_stmt]) + ";"

    proc = await asyncio.create_subprocess_exec(
        ch_bin,
        "local",
        "--multiquery",
        f"--param_seed_path={seed_path}",
        f"--param_service_name={service_name}",
        "--query",
        script,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout_bytes, stderr_bytes = await asyncio.wait_for(
        proc.communicate(), timeout=CHDB_COLD_START_TIMEOUT_S
    )
    if proc.returncode != 0:
        err_msg = stderr_bytes.decode("utf-8", errors="replace")
        raise RuntimeError(f"clickhouse local failed ({proc.returncode}): {err_msg[:200]}")
    return _parse_json_each_row(stdout_bytes.decode("utf-8"))


def _linear_quantile_ms(values_ns: list[int], q: float) -> float:
    if not values_ns:
        return 0.0
    ordered = sorted(values_ns)
    if len(ordered) == 1:
        return round(ordered[0] / 1_000_000.0, 3)
    pos = q * (len(ordered) - 1)
    lo = math.floor(pos)
    hi = math.ceil(pos)
    frac = pos - lo
    interp = ordered[lo] + (ordered[hi] - ordered[lo]) * frac
    return round(interp / 1_000_000.0, 3)


def run_edge_sim_query(
    *,
    query_id: ChdbQueryId,
    service_name: str = "",
    spans: list[SeedOtelSpan] | None = None,
) -> list[dict[str, Any]]:
    """Deterministic in-process analytical parity matching Q1..Q4 ClickHouse semantics."""
    all_spans = spans if spans is not None else generate_deterministic_seed_spans(cycles=50)
    filtered = [
        sp for sp in all_spans if not service_name or sp.service_name == service_name
    ]

    if query_id == "Q1":
        grouped: dict[tuple[str, str], list[int]] = defaultdict(list)
        for sp in filtered:
            grouped[(sp.service_name, sp.status_code)].append(sp.duration_ns)
        rows = [
            {
                "service_name": svc,
                "status_code": status,
                "total_spans": len(durs),
                "p50_ms": _linear_quantile_ms(durs, 0.50),
                "p95_ms": _linear_quantile_ms(durs, 0.95),
                "p99_ms": _linear_quantile_ms(durs, 0.99),
            }
            for (svc, status), durs in sorted(grouped.items())
        ]
        return rows[:100]

    if query_id == "Q2":
        q2_groups: dict[tuple[str, str], list[SeedOtelSpan]] = defaultdict(list)
        for sp in filtered:
            dt = datetime.fromtimestamp(sp.created_at_ms / 1000.0, tz=UTC)
            bucket = dt.strftime("%Y-%m-%dT%H:%M:00Z")
            q2_groups[(bucket, sp.service_name)].append(sp)
        q2_rows = [
            {
                "bucket_minute": bucket,
                "service_name": svc,
                "total_spans": len(items),
                "error_spans": sum(1 for item in items if item.status_code == "ERROR"),
                "p95_ms": _linear_quantile_ms([item.duration_ns for item in items], 0.95),
            }
            for (bucket, svc), items in q2_groups.items()
        ]
        q2_rows.sort(key=lambda r: (str(r["bucket_minute"]), str(r["service_name"])))
        # Order bucket_minute DESC, service_name ASC
        q2_rows.sort(key=lambda r: str(r["service_name"]))
        q2_rows.sort(key=lambda r: str(r["bucket_minute"]), reverse=True)
        return q2_rows[:120]

    if query_id == "Q3":
        q3_groups: dict[tuple[str, str, str], list[int]] = defaultdict(list)
        for sp in filtered:
            q3_groups[(sp.service_name, sp.name, sp.status_code)].append(sp.duration_ns)
        q3_rows = [
            {
                "service_name": svc,
                "span_name": name,
                "status_code": status,
                "span_count": len(durs),
                "avg_ms": round(sum(durs) / len(durs) / 1_000_000.0, 3),
                "p95_ms": _linear_quantile_ms(durs, 0.95),
                "max_ms": round(max(durs) / 1_000_000.0, 3),
            }
            for (svc, name, status), durs in q3_groups.items()
        ]
        q3_rows.sort(
            key=lambda r: (
                -float(cast(float, r["p95_ms"])),
                -int(cast(int, r["span_count"])),
            )
        )
        return q3_rows[:100]

    # Q4
    q4_groups: dict[tuple[str, str, str], list[SeedOtelSpan]] = defaultdict(list)
    for sp in filtered:
        attrs = json.loads(sp.attributes)
        preset_id = str(attrs.get("actguard.preset_id", ""))
        q4_groups[(sp.service_name, preset_id, sp.status_code)].append(sp)
    q4_rows = [
        {
            "service_name": svc,
            "preset_id": preset_id,
            "status_code": status,
            "span_count": len(items),
            "redacted_spans": sum(1 for item in items if "[REDACTED]" in item.attributes),
        }
        for (svc, preset_id, status), items in q4_groups.items()
    ]
    q4_rows.sort(
        key=lambda r: (
            -int(cast(int, r["span_count"])),
            str(r["service_name"]),
        )
    )
    return q4_rows[:100]


async def execute_chdb_query(
    *,
    query_id: ChdbQueryId,
    service_name: str = "",
    chdb_data_dir: str | None = None,
) -> tuple[AnalyticsEngineName, float, list[dict[str, Any]]]:
    """Execute Q1..Q4 via chdb (lazy import, <= 6s), clickhouse local, or edge-sim fallback."""
    started = time.perf_counter()
    resolved_dir = chdb_data_dir or str(Path(tempfile.gettempdir()) / "chdb")

    # Tier 1: Embedded chdb (lazy import inside thread worker, <= 6s budget)
    try:
        rows = await asyncio.wait_for(
            asyncio.to_thread(
                _run_chdb_sync,
                query_id=query_id,
                service_name=service_name,
                chdb_data_dir=resolved_dir,
            ),
            timeout=CHDB_COLD_START_TIMEOUT_S,
        )
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return "chdb", elapsed_ms, rows
    except Exception as exc:
        logger.warning("chdb execution unavailable, falling back: %s", exc)

    # Tier 2: Single-binary clickhouse local subprocess
    ch_start = time.perf_counter()
    try:
        ch_rows = await _run_clickhouse_local(
            query_id=query_id,
            service_name=service_name,
        )
        if ch_rows is not None:
            elapsed_ms = round((time.perf_counter() - ch_start) * 1000.0, 2)
            return "clickhouse-local", elapsed_ms, ch_rows
    except Exception as exc:
        logger.warning("clickhouse-local unavailable, falling back to edge-sim: %s", exc)

    # Tier 3: Deterministic in-process analytical parity
    sim_start = time.perf_counter()
    sim_rows = run_edge_sim_query(query_id=query_id, service_name=service_name)
    elapsed_ms = round((time.perf_counter() - sim_start) * 1000.0, 2)
    return "edge-sim", elapsed_ms, sim_rows
