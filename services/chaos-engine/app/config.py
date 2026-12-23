"""Environment configuration for the ActGuard chaos engine."""

from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass
from pathlib import Path

DEFAULT_DEV_ORIGIN_SECRET = "-".join(("dev", "origin", "secret", "actguard"))
DEFAULT_DEV_STRIPE_TEST_SECRET = "_".join(("whsec", "test", "actguard", "local", "demo"))


@dataclass(frozen=True, slots=True)
class Settings:
    """Immutable runtime configuration loaded from environment variables."""

    malloc_arena_max: str
    ring_buffer_max: int
    origin_secret: str
    database_url: str | None
    neon_http_url: str | None
    neon_api_key: str | None
    sqlite_path: str
    stripe_test_webhook_secret: str
    warmup_cycles: int
    otlp_http_endpoint: str | None
    otlp_service_name: str
    presets_path: str | None
    chdb_data_dir: str = str(Path(tempfile.gettempdir()) / "chdb")

    @classmethod
    def from_env(cls) -> Settings:
        """Load settings from process environment variables."""
        ring_max_raw = os.getenv("RING_BUFFER_MAX", "5000")
        ring_buffer_max = max(1, min(5000, int(ring_max_raw)))
        warmup_raw = os.getenv("WARMUP_CYCLES", "0")
        warmup_cycles = max(0, int(warmup_raw))

        # Precedence: explicit ORIGIN_SECRET (including "" to disable) -> ACTGUARD_ORIGIN_SECRET
        # -> standalone dev default.
        if "ORIGIN_SECRET" in os.environ:
            origin_secret = os.environ["ORIGIN_SECRET"]
        elif "ACTGUARD_ORIGIN_SECRET" in os.environ:
            origin_secret = os.environ["ACTGUARD_ORIGIN_SECRET"]
        else:
            origin_secret = DEFAULT_DEV_ORIGIN_SECRET

        database_url = os.getenv("DATABASE_URL") or None
        neon_http_url = os.getenv("NEON_HTTP_URL") or None
        neon_api_key = os.getenv("NEON_API_KEY") or None
        sqlite_path = os.getenv("SQLITE_PATH", ":memory:")
        stripe_secret = os.getenv("STRIPE_TEST_WEBHOOK_SECRET", DEFAULT_DEV_STRIPE_TEST_SECRET)
        otlp_http_endpoint = os.getenv("OTLP_HTTP_ENDPOINT") or os.getenv(
            "OTEL_EXPORTER_OTLP_ENDPOINT"
        )
        otlp_service_name = os.getenv("OTEL_SERVICE_NAME", "chaos-engine")
        presets_path = os.getenv("ACTGUARD_PRESETS_PATH") or None
        chdb_data_dir = os.getenv(
            "CHDB_DATA_DIR", str(Path(tempfile.gettempdir()) / "chdb")
        )

        return cls(
            malloc_arena_max=os.getenv("MALLOC_ARENA_MAX", "2"),
            ring_buffer_max=ring_buffer_max,
            origin_secret=origin_secret,
            database_url=database_url,
            neon_http_url=neon_http_url,
            neon_api_key=neon_api_key,
            sqlite_path=sqlite_path,
            stripe_test_webhook_secret=stripe_secret,
            warmup_cycles=warmup_cycles,
            otlp_http_endpoint=otlp_http_endpoint,
            otlp_service_name=otlp_service_name,
            presets_path=presets_path,
            chdb_data_dir=chdb_data_dir,
        )
