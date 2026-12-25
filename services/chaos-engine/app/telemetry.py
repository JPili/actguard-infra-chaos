"""Pure-HTTP OTLP telemetry, W3C traceparent handling, and mandatory header redaction."""

from __future__ import annotations

import logging
import re
import secrets
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace import SpanContext, Status, StatusCode
from opentelemetry.trace import SpanKind as OTelSpanKind

from app.models import SpanKind, SpanStatusCode

logger = logging.getLogger(__name__)

REDACTED_VALUE = "[REDACTED]"
SENSITIVE_HEADER_KEYS: frozenset[str] = frozenset(
    {
        "authorization",
        "cookie",
        "set-cookie",
        "x-origin-secret",
        "stripe-signature",
        "x-api-key",
    }
)

_TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")
_ZERO_TRACE_ID = "0" * 32
_ZERO_SPAN_ID = "0" * 16


@dataclass(frozen=True, slots=True)
class SynthesizedSpan:
    """In-memory span record ready for ring-buffer persistence and OTLP export."""

    trace_id: str
    span_id: str
    parent_span_id: str | None
    service_name: str
    span_name: str
    kind: SpanKind
    status_code: SpanStatusCode
    start_time_ns: int
    duration_ns: int
    attributes: dict[str, Any]


def generate_trace_id() -> str:
    """Generate a non-zero 32-char lowercase hex W3C trace ID."""
    while True:
        candidate = secrets.token_hex(16)
        if candidate != _ZERO_TRACE_ID:
            return candidate


def generate_span_id() -> str:
    """Generate a non-zero 16-char lowercase hex W3C span ID."""
    while True:
        candidate = secrets.token_hex(8)
        if candidate != _ZERO_SPAN_ID:
            return candidate


def parse_traceparent(value: str | None) -> tuple[str, str, str] | None:
    """Parse W3C traceparent, returning (trace_id, parent_span_id, flags) or None if invalid."""
    if not value:
        return None
    match = _TRACEPARENT_RE.match(value.strip())
    if not match:
        return None
    trace_id, span_id, flags = match.groups()
    if trace_id == _ZERO_TRACE_ID or span_id == _ZERO_SPAN_ID:
        return None
    return trace_id, span_id, flags


def build_traceparent(trace_id: str, span_id: str, flags: str = "01") -> str:
    """Format a valid W3C traceparent header value."""
    return f"00-{trace_id}-{span_id}-{flags}"


def resolve_traceparent(raw_traceparent: str | None) -> tuple[str, str, str | None]:
    """Return (traceparent_header, trace_id, incoming_parent_span_id)."""
    parsed = parse_traceparent(raw_traceparent)
    if parsed is None:
        trace_id = generate_trace_id()
        root_span_id = generate_span_id()
        return build_traceparent(trace_id, root_span_id, "01"), trace_id, None
    trace_id, parent_span_id, flags = parsed
    return build_traceparent(trace_id, parent_span_id, flags), trace_id, parent_span_id


def _is_sensitive_key(key: str) -> bool:
    lowered = key.strip().lower()
    if lowered in SENSITIVE_HEADER_KEYS:
        return True
    for prefix in ("http.request.header.", "http.response.header.", "header."):
        if lowered.startswith(prefix) and lowered[len(prefix) :] in SENSITIVE_HEADER_KEYS:
            return True
    return False


def redact_headers(headers: Mapping[str, Any]) -> dict[str, Any]:
    """Replace sensitive header values with '[REDACTED]' (case-insensitive)."""
    sanitized: dict[str, Any] = {}
    for key, value in headers.items():
        if _is_sensitive_key(key):
            sanitized[key] = REDACTED_VALUE
        elif isinstance(value, Mapping):
            sanitized[key] = redact_headers(value)
        else:
            sanitized[key] = value
    return sanitized


def redact_attributes(attributes: Mapping[str, Any]) -> dict[str, Any]:
    """Deeply sanitize span attributes so no secret header value ever persists."""
    return redact_headers(attributes)


def _otel_kind(kind: SpanKind) -> OTelSpanKind:
    mapping: dict[SpanKind, OTelSpanKind] = {
        "SERVER": OTelSpanKind.SERVER,
        "CLIENT": OTelSpanKind.CLIENT,
        "INTERNAL": OTelSpanKind.INTERNAL,
        "PRODUCER": OTelSpanKind.PRODUCER,
        "CONSUMER": OTelSpanKind.CONSUMER,
    }
    return mapping[kind]


class PureHttpOtlpEmitter:
    """Pure-HTTP OTLP span emitter using opentelemetry-exporter-otlp-proto-http (zero grpcio)."""

    def __init__(self, endpoint: str | None, service_name: str = "chaos-engine") -> None:
        self._endpoint = endpoint.rstrip("/") if endpoint else None
        self._provider: TracerProvider | None = None
        if self._endpoint:
            otlp_url = (
                self._endpoint
                if self._endpoint.endswith("/v1/traces")
                else f"{self._endpoint}/v1/traces"
            )
            resource = Resource.create({"service.name": service_name})
            provider = TracerProvider(resource=resource)
            exporter = OTLPSpanExporter(endpoint=otlp_url, timeout=3.0)
            provider.add_span_processor(BatchSpanProcessor(exporter))
            self._provider = provider

    @property
    def enabled(self) -> bool:
        """Whether an OTLP HTTP endpoint is configured."""
        return self._provider is not None

    def emit(self, spans: Sequence[SynthesizedSpan]) -> None:
        """Emit synthesized spans via pure-HTTP OTLP when configured (non-blocking)."""
        if self._provider is None or not spans:
            return
        try:
            tracer = self._provider.get_tracer("actguard.chaos_engine", "0.2.0")
            for sp in spans:
                clean_attrs = redact_attributes(sp.attributes)
                flat_attrs: dict[str, str | int | float | bool] = {
                    k: v
                    for k, v in clean_attrs.items()
                    if isinstance(v, (str, int, float, bool))
                }
                otel_span = tracer.start_span(
                    name=sp.span_name,
                    kind=_otel_kind(sp.kind),
                    attributes=flat_attrs,
                    start_time=sp.start_time_ns,
                )
                if sp.status_code == "ERROR":
                    otel_span.set_status(Status(StatusCode.ERROR))
                elif sp.status_code == "OK":
                    otel_span.set_status(Status(StatusCode.OK))
                end_ns = sp.start_time_ns + max(0, sp.duration_ns)
                ctx: SpanContext | None = otel_span.get_span_context()
                _ = ctx
                otel_span.end(end_time=end_ns)
        except Exception as exc:  # pragma: no cover - defensive fail-open telemetry
            logger.warning("OTLP HTTP export skipped: %s", exc)

    def shutdown(self) -> None:
        """Flush and shut down OTLP HTTP exporter."""
        if self._provider is not None:
            try:
                self._provider.force_flush(timeout_millis=1500)
                self._provider.shutdown()
            except Exception as exc:  # pragma: no cover - defensive shutdown
                logger.warning("OTLP shutdown warning: %s", exc)
