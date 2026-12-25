"""Tests for the offline chaos-guard CLI entrypoint."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from app import __version__
from app.cli import main as cli_main
from app.ledger import GENESIS_HASH, compute_event_hash


def _run_cli_subprocess(
    args: list[str], stdin_text: str | None = None
) -> subprocess.CompletedProcess[str]:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    service_dir = Path(__file__).resolve().parents[1]
    return subprocess.run(  # noqa: S603
        [sys.executable, "-B", "-m", "app.cli", *args],
        cwd=str(service_dir),
        env=env,
        input=stdin_text,
        text=True,
        capture_output=True,
        check=False,
    )


def test_cli_run_all_presets_json_and_offline_zero_env() -> None:
    proc = _run_cli_subprocess(
        ["run", "--preset", "all", "--seed", "42", "--cases", "5", "--format", "json"]
    )
    assert proc.returncode == 0, f"stderr={proc.stderr} stdout={proc.stdout}"
    data = json.loads(proc.stdout)
    assert data["schema"] == "actguard.chaos_guard.v1"
    assert data["version"] == __version__
    assert data["passed"] is True
    assert len(data["presets"]) == 5
    assert all(item["passed"] is True for item in data["presets"])
    assert len(data["rlvr"]) == 5
    assert all(item["reward"] == 1 and item["passed_cases"] == 5 for item in data["rlvr"])
    assert data["ledger_verify"]["schema"] == "veriledger.v1"
    assert data["ledger_verify"]["total_events"] == 3
    assert data["ledger_verify"]["chain_intact"] is True


def test_cli_run_single_preset_and_list_presets() -> None:
    rc_list = cli_main(["list-presets", "--format", "json"])
    assert rc_list == 0

    proc = _run_cli_subprocess(
        [
            "run",
            "--preset",
            "preset-http-500-burst",
            "--seed",
            "7",
            "--cases",
            "3",
            "--format",
            "json",
        ]
    )
    assert proc.returncode == 0
    data = json.loads(proc.stdout)
    assert data["passed"] is True
    assert len(data["presets"]) == 1
    assert data["presets"][0]["preset_id"] == "preset-http-500-burst"
    assert data["ledger_verify"]["total_events"] == 1
    assert data["ledger_verify"]["chain_intact"] is True


def test_cli_verify_valid_and_tampered_ledger(tmp_path: Path) -> None:
    ev_hash = compute_event_hash(
        seq=1,
        run_id="run-cli-0001",
        preset_id="preset-http-500-burst",
        idempotency_key="idem-cli-verify-01",
        trace_id="a" * 32,
        verdict="PASS",
        prev_hash=GENESIS_HASH,
    )
    valid_payload = {
        "events": [
            {
                "seq": 1,
                "run_id": "run-cli-0001",
                "preset_id": "preset-http-500-burst",
                "idempotency_key": "idem-cli-verify-01",
                "trace_id": "a" * 32,
                "verdict": "PASS",
                "prev_hash": GENESIS_HASH,
                "event_hash": ev_hash,
                "created_at": "2026-12-26T00:00:00+00:00",
            }
        ]
    }
    valid_file = tmp_path / "valid_ledger.json"
    valid_file.write_text(json.dumps(valid_payload), encoding="utf-8")

    proc_ok = _run_cli_subprocess(["verify", "--ledger", str(valid_file), "--format", "json"])
    assert proc_ok.returncode == 0
    ok_json = json.loads(proc_ok.stdout)
    assert ok_json["passed"] is True
    assert ok_json["ledger_verify"]["chain_intact"] is True

    # Tampered ledger -> exit 1
    tampered_payload = {
        "events": [
            {
                **valid_payload["events"][0],
                "verdict": "FAIL",
            }
        ]
    }
    tampered_file = tmp_path / "tampered_ledger.json"
    tampered_file.write_text(json.dumps(tampered_payload), encoding="utf-8")

    proc_tampered = _run_cli_subprocess(
        ["verify", "--ledger", str(tampered_file), "--format", "json"]
    )
    assert proc_tampered.returncode == 1
    tampered_json = json.loads(proc_tampered.stdout)
    assert tampered_json["passed"] is False
    assert tampered_json["ledger_verify"]["chain_intact"] is False
    assert tampered_json["ledger_verify"]["broken_at_seq"] == 1

    # Stdin '-' verification
    proc_stdin = _run_cli_subprocess(
        ["verify", "--ledger", "-", "--format", "json"],
        stdin_text=json.dumps(valid_payload),
    )
    assert proc_stdin.returncode == 0


def test_cli_invalid_args_and_bad_files_exit_2(tmp_path: Path) -> None:
    bad_preset = _run_cli_subprocess(["run", "--preset", "preset-unknown", "--format", "json"])
    assert bad_preset.returncode == 2
    assert json.loads(bad_preset.stdout)["passed"] is False

    bad_cases = _run_cli_subprocess(["run", "--cases", "0", "--format", "json"])
    assert bad_cases.returncode == 2

    missing_file = _run_cli_subprocess(
        ["verify", "--ledger", str(tmp_path / "missing.json"), "--format", "json"]
    )
    assert missing_file.returncode == 2

    malformed = tmp_path / "bad.json"
    malformed.write_text("{not-json", encoding="utf-8")
    bad_json = _run_cli_subprocess(["verify", "--ledger", str(malformed), "--format", "json"])
    assert bad_json.returncode == 2

    unknown_flag = _run_cli_subprocess(["--unknown-flag"])
    assert unknown_flag.returncode == 2

    version_proc = _run_cli_subprocess(["--version"])
    assert version_proc.returncode == 0
    assert __version__ in version_proc.stdout
