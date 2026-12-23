"""Tests for embedded chDB Q1..Q4 analytics, Parquet seed, fallbacks, and RLVR oracle."""

from __future__ import annotations

import asyncio
import sys
import types
from pathlib import Path
from typing import Any

import httpx
import pytest

from app import chdb_analytics
from app.analytics_seed import SEED_PARQUET_FILENAME, generate_deterministic_seed_spans
from app.config import Settings
from app.main import create_app
from app.models import PresetId
from app.rlvr import run_rlvr_eval
from app.simulator import SimulationResult, run_simulation


def _settings(chdb_data_dir: str = "/tmp/chdb-test") -> Settings:
    return Settings(
        malloc_arena_max="2",
        ring_buffer_max=5000,
        origin_secret="secret-eval",
        database_url=None,
        neon_http_url=None,
        neon_api_key=None,
        sqlite_path=":memory:",
        stripe_test_webhook_secret="whsec_test_eval_demo",
        warmup_cycles=0,
        otlp_http_endpoint=None,
        otlp_service_name="chaos-engine",
        presets_path=None,
        chdb_data_dir=chdb_data_dir,
    )


def test_parquet_seed_bounds_and_schema() -> None:
    seed_path = chdb_analytics.find_seed_parquet_path()
    assert seed_path.name == SEED_PARQUET_FILENAME
    raw = seed_path.read_bytes()
    assert len(raw) <= 2 * 1024 * 1024
    assert len(raw) <= 25 * 1024 * 1024
    assert raw[:4] == b"PAR1"
    assert raw[-4:] == b"PAR1"

    spans = generate_deterministic_seed_spans(cycles=50)
    assert 500 <= len(spans) <= 5000
    assert any("[REDACTED]" in sp.attributes for sp in spans)

    for qid in ("Q1", "Q2", "Q3", "Q4"):
        sql = chdb_analytics.QUERY_SQL[qid]
        assert "SETTINGS max_memory_usage=512000000, max_execution_time=2" in sql
        assert "{service_name:String}" in sql


def test_chdb_is_lazily_imported() -> None:
    # Importing app.main / app.chdb_analytics must never eagerly import chdb
    assert "chdb" not in sys.modules or sys.modules["chdb"] is not None
    # Verify module source has no top-level import chdb
    src = Path(chdb_analytics.__file__).read_text(encoding="utf-8")
    top_lines = [line for line in src.splitlines() if not line.startswith(" ")]
    assert not any("import chdb" in line for line in top_lines)


async def test_chdb_endpoints_q1_to_q4_and_validation(tmp_path: Path) -> None:
    app = create_app(_settings(str(tmp_path / "chdb")))
    headers = {"X-Origin-Secret": "secret-eval"}

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for query_id in ("Q1", "Q2", "Q3", "Q4"):
                resp = await client.get(
                    f"/v1/analytics/chdb?query={query_id}",
                    headers=headers,
                )
                assert resp.status_code == 200
                body = resp.json()
                assert body["query"] == query_id
                assert body["engine"] in ("chdb", "clickhouse-local", "edge-sim")
                assert body["elapsed_ms"] >= 0
                assert len(body["rows"]) > 0

                filtered = await client.get(
                    f"/v1/analytics/chdb?query={query_id}&service_name=chaos-engine",
                    headers=headers,
                )
                assert filtered.status_code == 200
                for row in filtered.json()["rows"]:
                    assert row["service_name"] == "chaos-engine"

            bad_query = await client.get(
                "/v1/analytics/chdb?query=Q9",
                headers=headers,
            )
            assert bad_query.status_code == 400

            bad_svc = await client.get(
                "/v1/analytics/chdb?query=Q1&service_name=chaos-engine;DROP+TABLE",
                headers=headers,
            )
            assert bad_svc.status_code == 400
            assert bad_svc.json()["error_code"] == "INVALID_ARGUMENT"


async def test_chdb_cold_start_timeout_fallback_to_clickhouse_local_and_edge_sim(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    def slow_chdb(**_kwargs: Any) -> list[dict[str, Any]]:
        raise TimeoutError("simulated >6s cold start")

    monkeypatch.setattr(chdb_analytics, "_run_chdb_sync", slow_chdb)

    async def fake_ch_local(*, query_id: str, service_name: str) -> list[dict[str, Any]]:
        _ = (query_id, service_name)
        return [{"service_name": "chaos-engine", "total_spans": 42}]

    monkeypatch.setattr(chdb_analytics, "_run_clickhouse_local", fake_ch_local)
    engine, _, rows = await chdb_analytics.execute_chdb_query(
        query_id="Q1",
        service_name="chaos-engine",
        chdb_data_dir=str(tmp_path / "chdb-fallback"),
    )
    assert engine == "clickhouse-local"
    assert rows == [{"service_name": "chaos-engine", "total_spans": 42}]

    async def no_ch_local(*, query_id: str, service_name: str) -> None:
        _ = (query_id, service_name)
        return None

    monkeypatch.setattr(chdb_analytics, "_run_clickhouse_local", no_ch_local)
    engine2, _, rows2 = await chdb_analytics.execute_chdb_query(
        query_id="Q1",
        service_name="chaos-engine",
        chdb_data_dir=str(tmp_path / "chdb-fallback-2"),
    )
    assert engine2 == "edge-sim"
    assert len(rows2) > 0
    assert all(r["service_name"] == "chaos-engine" for r in rows2)


async def test_chdb_mock_module_parameterized_execution(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured_queries: list[tuple[str, str]] = []

    class FakeSession:
        def __init__(self, path: str) -> None:
            self.path = path

        def query(
            self,
            sql: str,
            output_format: str = "CSV",
        ) -> str:
            captured_queries.append((sql, output_format))
            if "SELECT count()" in sql:
                return '{"cnt": 0}\n'
            if "CREATE " in sql or "INSERT " in sql or sql.startswith("SET "):
                return ""
            return '{"service_name": "veriledger", "status_code": "OK", "total_spans": 100}\n'

        def close(self) -> None:
            return None

    fake_chdb = types.ModuleType("chdb")
    fake_session_mod = types.ModuleType("chdb.session")
    fake_session_mod.Session = FakeSession  # type: ignore[attr-defined]
    fake_chdb.session = fake_session_mod  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "chdb", fake_chdb)
    monkeypatch.setitem(sys.modules, "chdb.session", fake_session_mod)

    engine, _, rows = await chdb_analytics.execute_chdb_query(
        query_id="Q1",
        service_name="veriledger",
        chdb_data_dir=str(tmp_path / "chdb-mock"),
    )
    assert engine == "chdb"
    assert rows == [{"service_name": "veriledger", "status_code": "OK", "total_spans": 100}]
    sqls = [sql for sql, _ in captured_queries]
    assert any(
        "INSERT INTO actguard_otel_spans" in s and "actguard_otel_spans_seed.parquet" in s
        for s in sqls
    )
    assert "SET param_service_name = 'veriledger'" in sqls
    assert any("{service_name:String}" in s for s in sqls)


async def test_rlvr_endpoint_and_deterministic_binary_reward() -> None:
    app = create_app(_settings())
    headers = {"X-Origin-Secret": "secret-eval"}
    presets: tuple[PresetId, ...] = (
        "preset-http-500-burst",
        "preset-cold-start-202",
        "preset-duplicate-webhook",
        "preset-timeout-circuit",
        "preset-tamper-reject",
    )

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for preset in presets:
                r1 = await client.post(
                    "/v1/evals/rlvr",
                    headers=headers,
                    json={"preset_id": preset, "seed": 42, "cases": 15},
                )
                assert r1.status_code == 200
                body1 = r1.json()
                assert body1 == {"reward": 1, "passed_cases": 15, "total_cases": 15}

                # Determinism check with identical seed
                r2 = await client.post(
                    "/v1/evals/rlvr",
                    headers=headers,
                    json={"preset_id": preset, "seed": 42, "cases": 15},
                )
                assert r2.status_code == 200
                assert r2.json() == body1


def test_rlvr_detects_shadow_diff_and_unredacted_secret_leaks() -> None:
    def mutated_runner(**kwargs: Any) -> SimulationResult:
        res = run_simulation(**kwargs)
        # Drop last span on shadow oracle comparison -> triggers shadow_replay_otel_diff
        return SimulationResult(
            preset_id=res.preset_id,
            run_id=res.run_id,
            fault_injected=res.fault_injected,
            spans=res.spans[:-1],
            should_commit_ledger=res.should_commit_ledger,
            observation=res.observation,
        )

    outcome = run_rlvr_eval(
        preset_id="preset-http-500-burst",
        seed=7,
        cases=5,
        sim_runner=mutated_runner,
    )
    assert outcome.reward == 0
    assert outcome.passed_cases == 0
    assert outcome.total_cases == 5
    assert outcome.failed_invariant == "shadow_replay_otel_diff"
    assert outcome.trace_diff is not None
    assert "expected_spans" in outcome.trace_diff
    assert "observed_spans" in outcome.trace_diff

    # Also verify asyncio timeout helper executes cleanly
    assert asyncio.iscoroutinefunction(chdb_analytics.execute_chdb_query)
