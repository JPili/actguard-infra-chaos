"""Loader for canonical preset definitions in contracts/presets.v1.json."""

from __future__ import annotations

import json
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import cast

from app.models import PresetId, SpanKind, SpanStatusCode, VerdictStatus


@dataclass(frozen=True, slots=True)
class ExpectedAssertionSpec:
    """Expected assertion metadata from presets.v1.json."""

    name: str
    expected: str


@dataclass(frozen=True, slots=True)
class ExpectedSpanSpec:
    """Expected span template metadata from presets.v1.json."""

    name: str
    service_name: str
    kind: SpanKind
    status_code: SpanStatusCode


@dataclass(frozen=True, slots=True)
class PresetDefinition:
    """Canonical preset definition loaded from contracts/presets.v1.json."""

    preset_id: PresetId
    title: str
    fault_kind: str
    description: str
    expected_verdict: VerdictStatus
    expected_assertions: tuple[ExpectedAssertionSpec, ...]
    expected_spans: tuple[ExpectedSpanSpec, ...]


def find_contracts_dir() -> Path:
    """Locate the repository contracts/ directory relative to this module."""
    current = Path(__file__).resolve()
    for parent in current.parents:
        candidate = parent / "contracts"
        if (candidate / "presets.v1.json").is_file():
            return candidate
    raise FileNotFoundError("Could not locate contracts/presets.v1.json")


def _default_presets_path() -> Path:
    """Locate contracts/presets.v1.json, falling back to packaged app/presets.v1.json."""
    try:
        return find_contracts_dir() / "presets.v1.json"
    except FileNotFoundError:
        bundled = Path(__file__).resolve().with_name("presets.v1.json")
        if bundled.is_file():
            return bundled
        raise


@lru_cache(maxsize=4)
def load_presets(presets_path: str | None = None) -> dict[str, PresetDefinition]:
    """Load and index all 5 presets from contracts/presets.v1.json or packaged fallback."""
    path = Path(presets_path) if presets_path else _default_presets_path()
    raw = json.loads(path.read_text(encoding="utf-8"))
    if raw.get("schema") != "actguard.presets.v1":
        raise ValueError(f"Unexpected presets schema: {raw.get('schema')}")

    result: dict[str, PresetDefinition] = {}
    for item in raw.get("presets", []):
        assertions = tuple(
            ExpectedAssertionSpec(name=a["name"], expected=a["expected"])
            for a in item["expected_assertions"]
        )
        spans = tuple(
            ExpectedSpanSpec(
                name=s["name"],
                service_name=s["service_name"],
                kind=cast(SpanKind, s["kind"]),
                status_code=cast(SpanStatusCode, s["status_code"]),
            )
            for s in item["expected_spans"]
        )
        preset = PresetDefinition(
            preset_id=cast(PresetId, item["preset_id"]),
            title=item["title"],
            fault_kind=item["fault_kind"],
            description=item["description"],
            expected_verdict=cast(VerdictStatus, item["expected_verdict"]),
            expected_assertions=assertions,
            expected_spans=spans,
        )
        result[preset.preset_id] = preset
    return result


def get_preset(preset_id: str, presets_path: str | None = None) -> PresetDefinition | None:
    """Return a single PresetDefinition by ID, or None if unknown."""
    return load_presets(presets_path).get(preset_id)


def list_presets(presets_path: str | None = None) -> list[PresetDefinition]:
    """Return all presets in contract order."""
    return list(load_presets(presets_path).values())


PRESET_IDS: frozenset[str] = frozenset(load_presets().keys())
