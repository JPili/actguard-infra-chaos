"""Strict Pydantic v2 models matching actguard.v1.json and veriledger.v1.json."""

from __future__ import annotations

import re
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

PresetId = Literal[
    "preset-http-500-burst",
    "preset-cold-start-202",
    "preset-duplicate-webhook",
    "preset-timeout-circuit",
    "preset-tamper-reject",
]

SpanKind = Literal["SERVER", "CLIENT", "INTERNAL", "PRODUCER", "CONSUMER"]
SpanStatusCode = Literal["OK", "ERROR", "UNSET"]
VerdictStatus = Literal["PASS", "FAIL"]
ErrorCodeCategory = Literal[
    "invalid_argument",
    "already_exists",
    "permission_denied",
    "unauthenticated",
    "resource_exhausted",
    "not_found",
    "failed_precondition",
    "internal",
]

IDEMPOTENCY_KEY_PATTERN = r"^[a-zA-Z0-9_-]{8,64}$"
TRACE_ID_PATTERN = r"^[0-9a-f]{32}$"
SPAN_ID_PATTERN = r"^[0-9a-f]{16}$"
TRACEPARENT_PATTERN = r"^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$"
SHA256_DIGEST_PATTERN = r"^sha256:[0-9a-f]{64}$"

IdempotencyKeyStr = Annotated[str, Field(pattern=IDEMPOTENCY_KEY_PATTERN)]
TraceIdStr = Annotated[str, Field(pattern=TRACE_ID_PATTERN)]
SpanIdStr = Annotated[str, Field(pattern=SPAN_ID_PATTERN)]
TraceparentStr = Annotated[str, Field(pattern=TRACEPARENT_PATTERN)]
Sha256DigestStr = Annotated[str, Field(pattern=SHA256_DIGEST_PATTERN)]

_TRACEPARENT_RE = re.compile(TRACEPARENT_PATTERN)


class ChaosRunRequest(BaseModel):
    """POST /v1/chaos/run and /actguard.v1.ChaosService/RunScenario payload."""

    model_config = ConfigDict(extra="forbid")

    preset_id: PresetId
    idempotency_key: IdempotencyKeyStr
    target_mode: Literal["standalone_simulator"] = "standalone_simulator"
    simulate_cold_start: bool = False
    traceparent: TraceparentStr | None = None

    @field_validator("traceparent")
    @classmethod
    def _reject_all_zero_traceparent(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not _TRACEPARENT_RE.match(value):
            raise ValueError("Invalid W3C traceparent format")
        _, trace_id, span_id, _ = value.split("-")
        if trace_id == "0" * 32 or span_id == "0" * 16:
            raise ValueError("W3C traceparent cannot have all-zero trace_id or parent_id")
        return value


class ConnectGetRunRequest(BaseModel):
    """POST /actguard.v1.ChaosService/GetRun payload."""

    model_config = ConfigDict(extra="forbid")

    idempotency_key: IdempotencyKeyStr


class ConnectListSpansRequest(BaseModel):
    """POST /actguard.v1.ChaosService/ListSpans payload."""

    model_config = ConfigDict(extra="forbid")

    trace_id: TraceIdStr | None = None
    limit: int = Field(default=100, ge=1, le=200)


class ConnectEmptyRequest(BaseModel):
    """POST /actguard.v1.ChaosService/VerifyLedger payload."""

    model_config = ConfigDict(extra="forbid")


class WarmupAcceptedResponse(BaseModel):
    """202 Accepted cold-start response."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["warming_up"] = "warming_up"
    phase: Literal["edge_wake", "engine_warmup"] = "engine_warmup"
    retry_after_ms: Literal[3000] = 3000
    attempt: int = Field(ge=1)
    trace_id: TraceIdStr
    idempotency_key: IdempotencyKeyStr


class OracleAssertion(BaseModel):
    """Single deterministic invariant assertion."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1)
    passed: bool
    expected: str
    actual: str


class OracleVerdict(BaseModel):
    """Exogenous deterministic oracle evaluation result."""

    model_config = ConfigDict(extra="forbid")

    verdict: VerdictStatus
    oracle_mode: Literal["exogenous_deterministic"] = "exogenous_deterministic"
    assertions: list[OracleAssertion] = Field(min_length=1)


class LedgerHeadSummary(BaseModel):
    """Summary of the latest hash-chained ledger head."""

    model_config = ConfigDict(extra="forbid")

    seq: int = Field(ge=0)
    event_hash: Sha256DigestStr
    prev_hash: Sha256DigestStr


class FaultInjected(BaseModel):
    """Structured fault summary emitted by simulator."""

    model_config = ConfigDict(extra="allow")

    kind: str


class ChaosRunResponse(BaseModel):
    """200 OK completed chaos run payload."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: Literal["actguard.v1"] = Field(default="actguard.v1", alias="schema")
    run_id: str = Field(min_length=4)
    preset_id: PresetId
    status: Literal["completed"] = "completed"
    idempotent_replay: bool
    trace_id: TraceIdStr
    traceparent: TraceparentStr
    fault_injected: FaultInjected
    oracle_verdict: OracleVerdict
    ledger_head: LedgerHeadSummary
    spans_recorded: int = Field(ge=1)


class ChaosFaultRequest(BaseModel):
    """POST /chaos/fault payload matching Repo 1 (JPili/actguard) chaos_worker contract."""

    model_config = ConfigDict(extra="allow")

    preset: str = "unknown"
    fault_mode: str = "midflight_lease_stall"
    delay_ms: int = 10


class ChaosFaultResponse(BaseModel):
    """POST /chaos/fault response matching Repo 1 chaos_worker contract."""

    model_config = ConfigDict(extra="forbid")

    injected: Literal[True] = True
    preset: str
    fault_mode: str
    delay_ms: int = Field(ge=0, le=200)


class OtelSpan(BaseModel):
    """Single W3C OpenTelemetry span row aligned to Repo 1 actguard.proto & otel_spans DDL."""

    model_config = ConfigDict(extra="forbid")

    seq_id: Annotated[str, Field(pattern=r"^[1-9][0-9]*$")]
    trace_id: TraceIdStr
    span_id: SpanIdStr
    parent_span_id: Annotated[str, Field(pattern=r"^(|[0-9a-f]{16})$")] = ""
    name: str = Field(min_length=1)
    service_name: str = Field(min_length=1)
    status_code: SpanStatusCode
    start_time_ns: Annotated[str, Field(pattern=r"^[0-9]+$")]
    duration_ns: Annotated[str, Field(pattern=r"^[0-9]+$")]
    attributes: dict[str, Any] = Field(default_factory=dict)


class SpansListResponse(BaseModel):
    """GET /v1/spans response."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: Literal["actguard.v1"] = Field(default="actguard.v1", alias="schema")
    total_in_ring: int = Field(ge=0, le=5000)
    ring_max: Literal[5000] = 5000
    spans: list[OtelSpan]


class ErrorEnvelope(BaseModel):
    """Unified 4xx/5xx error envelope across REST and ConnectRPC aliases."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: Literal["actguard.v1"] = Field(default="actguard.v1", alias="schema")
    error_code: str = Field(min_length=1)
    code: ErrorCodeCategory
    message: str = Field(min_length=1)
    trace_id: TraceIdStr


class LedgerEvent(BaseModel):
    """Single hash-chained event in veriledger_events."""

    model_config = ConfigDict(extra="forbid")

    seq: int = Field(ge=1)
    run_id: str = Field(min_length=4)
    preset_id: PresetId
    idempotency_key: IdempotencyKeyStr
    trace_id: TraceIdStr
    verdict: VerdictStatus
    prev_hash: Sha256DigestStr
    event_hash: Sha256DigestStr
    created_at: str = Field(min_length=1)


class LedgerListResponse(BaseModel):
    """GET /v1/ledger response."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: Literal["veriledger.v1"] = Field(default="veriledger.v1", alias="schema")
    total_events: int = Field(ge=0)
    chain_intact: bool
    head_hash: Sha256DigestStr
    events: list[LedgerEvent]


class LedgerVerifyResponse(BaseModel):
    """GET /v1/ledger/verify and /actguard.v1.ChaosService/VerifyLedger response."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: Literal["veriledger.v1"] = Field(default="veriledger.v1", alias="schema")
    total_events: int = Field(ge=0)
    chain_intact: bool
    head_hash: Sha256DigestStr
    broken_at_seq: int | None = Field(default=None, ge=1)


ChdbQueryId = Literal["Q1", "Q2", "Q3", "Q4"]
AnalyticsEngineName = Literal["chdb", "clickhouse-local", "edge-sim"]


class ChdbAnalyticsResponse(BaseModel):
    """GET /v1/analytics/chdb analytical response."""

    model_config = ConfigDict(extra="forbid")

    query: ChdbQueryId
    engine: AnalyticsEngineName
    elapsed_ms: float = Field(ge=0.0)
    rows: list[dict[str, Any]]


class RlvrEvalRequest(BaseModel):
    """POST /v1/evals/rlvr request payload."""

    model_config = ConfigDict(extra="forbid")

    preset_id: PresetId
    seed: int = Field(default=42, ge=0, le=2_147_483_647)
    cases: int = Field(default=25, ge=1, le=200)


class RlvrEvalResponse(BaseModel):
    """POST /v1/evals/rlvr binary oracle reward payload."""

    model_config = ConfigDict(extra="forbid")

    reward: Literal[0, 1]
    passed_cases: int = Field(ge=0)
    total_cases: int = Field(ge=1)
    failed_invariant: str | None = None
    trace_diff: dict[str, Any] | None = None
