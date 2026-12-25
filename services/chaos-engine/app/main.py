"""FastAPI entrypoint for the ActGuard exogenous chaos & telemetry engine."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import re
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Annotated, Any, cast

from fastapi import FastAPI, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.chdb_analytics import SERVICE_NAME_RE, execute_chdb_query
from app.config import Settings
from app.models import (
    ChaosFaultRequest,
    ChaosFaultResponse,
    ChaosRunRequest,
    ChaosRunResponse,
    ChdbAnalyticsResponse,
    ChdbQueryId,
    ConnectEmptyRequest,
    ConnectGetRunRequest,
    ConnectListSpansRequest,
    ErrorCodeCategory,
    ErrorEnvelope,
    RlvrEvalRequest,
    SpanKind,
    WarmupAcceptedResponse,
)
from app.rlvr import run_rlvr_eval
from app.storage import (
    ChaosStorage,
    IdempotencyMismatchError,
    NeonHttpStorage,
    PostgresStorage,
    RunNotFoundError,
    SqliteStorage,
)
from app.telemetry import (
    PureHttpOtlpEmitter,
    SynthesizedSpan,
    build_traceparent,
    generate_span_id,
    parse_traceparent,
    resolve_traceparent,
)

_IDEM_KEY_RE = re.compile(r"^[a-zA-Z0-9_-]{8,64}$")
_TRACE_ID_RE = re.compile(r"^[0-9a-f]{32}$")


class ApiError(Exception):
    """Structured API error rendered as unified actguard.v1 ErrorEnvelope."""

    def __init__(
        self,
        *,
        status_code: int,
        error_code: str,
        code: ErrorCodeCategory,
        message: str,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.error_code = error_code
        self.code = code
        self.message = message


def _create_storage(settings: Settings) -> ChaosStorage:
    if settings.database_url:
        return PostgresStorage(
            settings.database_url, ring_buffer_max=settings.ring_buffer_max
        )
    if settings.neon_http_url:
        return NeonHttpStorage(
            settings.neon_http_url,
            neon_api_key=settings.neon_api_key,
            ring_buffer_max=settings.ring_buffer_max,
        )
    return SqliteStorage(
        sqlite_path=settings.sqlite_path,
        ring_buffer_max=settings.ring_buffer_max,
    )


def _error_response(
    *,
    status_code: int,
    error_code: str,
    code: ErrorCodeCategory,
    message: str,
    trace_id: str,
    traceparent: str,
) -> JSONResponse:
    envelope = ErrorEnvelope(
        error_code=error_code,
        code=code,
        message=message,
        trace_id=trace_id,
    )
    return JSONResponse(
        status_code=status_code,
        content=envelope.model_dump(by_alias=True),
        headers={"traceparent": traceparent},
    )


def _verify_stripe_signature(
    *,
    secret: str,
    signature_header: str | None,
    raw_body: bytes,
) -> bool:
    if not signature_header:
        return False
    timestamp: str | None = None
    v1_sigs: list[str] = []
    for part in signature_header.split(","):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        k = k.strip()
        v = v.strip()
        if k == "t":
            timestamp = v
        elif k == "v1":
            v1_sigs.append(v)
    if not timestamp or not timestamp.isdigit() or not v1_sigs:
        return False
    signed_payload = f"{timestamp}.".encode() + raw_body
    expected = hmac.new(
        secret.encode("utf-8"), signed_payload, hashlib.sha256
    ).hexdigest()
    return any(hmac.compare_digest(expected, candidate) for candidate in v1_sigs)


def create_app(
    settings: Settings | None = None,
    storage_override: ChaosStorage | None = None,
) -> FastAPI:
    """Construct configured FastAPI application instance."""
    cfg = settings or Settings.from_env()
    storage = storage_override or _create_storage(cfg)
    emitter = PureHttpOtlpEmitter(
        endpoint=cfg.otlp_http_endpoint,
        service_name=cfg.otlp_service_name,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        await storage.init()
        try:
            yield
        finally:
            emitter.shutdown()
            await storage.close()

    fastapi_app = FastAPI(
        title="ActGuard Exogenous Chaos Engine",
        version="0.2.0",
        lifespan=lifespan,
    )
    fastapi_app.state.settings = cfg
    fastapi_app.state.storage = storage
    fastapi_app.state.emitter = emitter

    @fastapi_app.middleware("http")
    async def trace_and_origin_middleware(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        tp_header, trace_id, incoming_parent = resolve_traceparent(
            request.headers.get("traceparent")
        )
        request.state.traceparent = tp_header
        request.state.trace_id = trace_id
        request.state.incoming_parent_span_id = incoming_parent

        path = request.url.path
        protected = path.startswith("/v1/") or path.startswith("/actguard.v1.ChaosService/")
        if protected and cfg.origin_secret:
            provided = request.headers.get("x-origin-secret", "")
            if not provided or not hmac.compare_digest(provided, cfg.origin_secret):
                return _error_response(
                    status_code=403,
                    error_code="INVALID_ORIGIN_SECRET",
                    code="permission_denied",
                    message="Missing or invalid X-Origin-Secret header",
                    trace_id=trace_id,
                    traceparent=tp_header,
                )

        response = await call_next(request)
        if "traceparent" not in response.headers:
            response.headers["traceparent"] = tp_header
        return response

    @fastapi_app.exception_handler(ApiError)
    async def handle_api_error(request: Request, exc: ApiError) -> JSONResponse:
        tp, tid, _ = resolve_traceparent(
            getattr(request.state, "traceparent", request.headers.get("traceparent"))
        )
        return _error_response(
            status_code=exc.status_code,
            error_code=exc.error_code,
            code=exc.code,
            message=exc.message,
            trace_id=tid,
            traceparent=tp,
        )

    @fastapi_app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        tp, tid, _ = resolve_traceparent(
            getattr(request.state, "traceparent", request.headers.get("traceparent"))
        )
        error_code = "INVALID_ARGUMENT"
        message = "Invalid request payload"
        for err in exc.errors():
            loc = tuple(str(x) for x in err.get("loc", ()))
            if "preset_id" in loc:
                error_code = "UNKNOWN_PRESET"
                message = f"Unknown or invalid preset_id: {err.get('input', '')}"
                break
            if "target_mode" in loc:
                error_code = "INVALID_TARGET_MODE"
                message = f"Unsupported target_mode: {err.get('input', '')}"
                break
            message = str(err.get("msg", message))
        return _error_response(
            status_code=400,
            error_code=error_code,
            code="invalid_argument",
            message=message,
            trace_id=tid,
            traceparent=tp,
        )

    @fastapi_app.exception_handler(StarletteHTTPException)
    async def handle_http_exception(
        request: Request, exc: StarletteHTTPException
    ) -> JSONResponse:
        tp, tid, _ = resolve_traceparent(
            getattr(request.state, "traceparent", request.headers.get("traceparent"))
        )
        code_map: dict[int, ErrorCodeCategory] = {
            400: "invalid_argument",
            401: "unauthenticated",
            403: "permission_denied",
            404: "not_found",
            409: "already_exists",
            415: "invalid_argument",
            422: "invalid_argument",
            429: "resource_exhausted",
        }
        return _error_response(
            status_code=exc.status_code,
            error_code=f"HTTP_{exc.status_code}",
            code=code_map.get(exc.status_code, "internal"),
            message=str(exc.detail),
            trace_id=tid,
            traceparent=tp,
        )

    async def _maybe_export_otlp(trace_id: str) -> None:
        if not emitter.enabled:
            return
        listed = await storage.list_spans(trace_id=trace_id, limit=50)
        valid_kinds = {"SERVER", "CLIENT", "INTERNAL", "PRODUCER", "CONSUMER"}
        synth = [
            SynthesizedSpan(
                trace_id=s.trace_id,
                span_id=s.span_id,
                parent_span_id=s.parent_span_id or None,
                service_name=s.service_name,
                span_name=s.name,
                kind=cast(
                    SpanKind,
                    s.attributes.get("span.kind")
                    if s.attributes.get("span.kind") in valid_kinds
                    else "INTERNAL",
                ),
                status_code=s.status_code,
                start_time_ns=int(s.start_time_ns),
                duration_ns=int(s.duration_ns),
                attributes=s.attributes,
            )
            for s in listed.spans
        ]
        emitter.emit(synth)

    def _run_to_response(
        result: ChaosRunResponse | WarmupAcceptedResponse, tp: str
    ) -> JSONResponse:
        if isinstance(result, WarmupAcceptedResponse):
            return JSONResponse(
                status_code=202,
                content=result.model_dump(by_alias=True),
                headers={
                    "Retry-After": "3",
                    "Cache-Control": "no-store",
                    "traceparent": tp,
                },
            )
        return JSONResponse(
            status_code=200,
            content=result.model_dump(by_alias=True),
            headers={"traceparent": tp},
        )

    @fastapi_app.get("/healthz")
    async def healthz() -> dict[str, str]:
        return {"status": "ok", "service": "chaos-engine"}

    @fastapi_app.get("/readyz")
    async def readyz() -> dict[str, bool]:
        return {"ready": True}

    @fastapi_app.post("/chaos/fault", response_model=ChaosFaultResponse)
    async def inject_fault(body: ChaosFaultRequest) -> ChaosFaultResponse:
        """Suite-compatible Repo 1 chaos_worker endpoint (127.0.0.1:8082 POST /chaos/fault)."""
        clamped_ms = min(max(int(body.delay_ms), 0), 200)
        if clamped_ms > 0:
            await asyncio.sleep(clamped_ms / 1000.0)
        return ChaosFaultResponse(
            injected=True,
            preset=body.preset,
            fault_mode=body.fault_mode,
            delay_ms=clamped_ms,
        )

    async def _execute_chaos_run(
        request: Request, body: ChaosRunRequest
    ) -> JSONResponse:
        if body.traceparent:
            tp, trace_id, incoming_parent = resolve_traceparent(body.traceparent)
        else:
            tp = str(request.state.traceparent)
            trace_id = str(request.state.trace_id)
            incoming_parent = request.state.incoming_parent_span_id

        warmup_cycles = (
            cfg.warmup_cycles
            if cfg.warmup_cycles > 0
            else (1 if body.simulate_cold_start else 0)
        )
        try:
            result = await storage.start_or_get_run(
                preset_id=body.preset_id,
                idempotency_key=body.idempotency_key,
                trace_id=trace_id,
                traceparent=tp,
                incoming_parent_span_id=incoming_parent,
                warmup_cycles=warmup_cycles,
                webhook_secret=cfg.stripe_test_webhook_secret,
                captured_headers=dict(request.headers),
            )
        except IdempotencyMismatchError as exc:
            raise ApiError(
                status_code=409,
                error_code="IDEMPOTENCY_KEY_MISMATCH",
                code="already_exists",
                message=str(exc),
            ) from exc

        if isinstance(result, ChaosRunResponse) and not result.idempotent_replay:
            await _maybe_export_otlp(result.trace_id)
        return _run_to_response(result, tp)

    @fastapi_app.post("/v1/chaos/run")
    async def run_chaos(request: Request, body: ChaosRunRequest) -> JSONResponse:
        return await _execute_chaos_run(request, body)

    @fastapi_app.post("/actguard.v1.ChaosService/RunScenario")
    async def connect_run_scenario(
        request: Request, body: ChaosRunRequest
    ) -> JSONResponse:
        return await _execute_chaos_run(request, body)

    async def _poll_chaos_run(request: Request, idempotency_key: str) -> JSONResponse:
        if not _IDEM_KEY_RE.match(idempotency_key):
            raise ApiError(
                status_code=400,
                error_code="INVALID_ARGUMENT",
                code="invalid_argument",
                message="Invalid idempotency_key format",
            )
        tp = str(request.state.traceparent)
        try:
            result = await storage.poll_run(
                idempotency_key=idempotency_key,
                traceparent=tp,
                webhook_secret=cfg.stripe_test_webhook_secret,
            )
        except RunNotFoundError as exc:
            raise ApiError(
                status_code=404,
                error_code="RUN_NOT_FOUND",
                code="not_found",
                message=str(exc),
            ) from exc

        if isinstance(result, ChaosRunResponse):
            await _maybe_export_otlp(result.trace_id)
            tp = result.traceparent
        else:
            parsed = parse_traceparent(tp)
            if parsed is None or parsed[0] != result.trace_id:
                tp = build_traceparent(result.trace_id, generate_span_id())
        return _run_to_response(result, tp)

    @fastapi_app.get("/v1/chaos/runs/{idempotency_key}")
    async def get_chaos_run(request: Request, idempotency_key: str) -> JSONResponse:
        return await _poll_chaos_run(request, idempotency_key)

    @fastapi_app.post("/actguard.v1.ChaosService/GetRun")
    async def connect_get_run(
        request: Request, body: ConnectGetRunRequest
    ) -> JSONResponse:
        return await _poll_chaos_run(request, body.idempotency_key)

    @fastapi_app.get("/v1/spans")
    async def list_spans(
        request: Request,
        trace_id: str | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=200),
    ) -> JSONResponse:
        if trace_id is not None and not _TRACE_ID_RE.match(trace_id):
            raise ApiError(
                status_code=400,
                error_code="INVALID_TRACE_ID",
                code="invalid_argument",
                message="trace_id must be 32 lowercase hex characters",
            )
        result = await storage.list_spans(trace_id=trace_id, limit=limit)
        return JSONResponse(
            status_code=200,
            content=result.model_dump(by_alias=True),
            headers={"traceparent": str(request.state.traceparent)},
        )

    @fastapi_app.post("/actguard.v1.ChaosService/ListSpans")
    async def connect_list_spans(
        request: Request, body: ConnectListSpansRequest
    ) -> JSONResponse:
        result = await storage.list_spans(trace_id=body.trace_id, limit=body.limit)
        return JSONResponse(
            status_code=200,
            content=result.model_dump(by_alias=True),
            headers={"traceparent": str(request.state.traceparent)},
        )

    @fastapi_app.get("/v1/ledger")
    async def list_ledger(
        request: Request,
        limit: int = Query(default=50, ge=1, le=2000),
    ) -> JSONResponse:
        result = await storage.list_ledger(limit=limit)
        return JSONResponse(
            status_code=200,
            content=result.model_dump(by_alias=True),
            headers={"traceparent": str(request.state.traceparent)},
        )

    @fastapi_app.get("/v1/ledger/verify")
    async def verify_ledger(request: Request) -> JSONResponse:
        result = await storage.verify_ledger()
        return JSONResponse(
            status_code=200,
            content=result.model_dump(by_alias=True),
            headers={"traceparent": str(request.state.traceparent)},
        )

    @fastapi_app.post("/actguard.v1.ChaosService/VerifyLedger")
    async def connect_verify_ledger(
        request: Request, body: ConnectEmptyRequest | None = None
    ) -> JSONResponse:
        _ = body
        result = await storage.verify_ledger()
        return JSONResponse(
            status_code=200,
            content=result.model_dump(by_alias=True),
            headers={"traceparent": str(request.state.traceparent)},
        )

    @fastapi_app.post("/v1/webhooks/stripe-test")
    async def stripe_test_webhook(request: Request) -> JSONResponse:
        if not cfg.stripe_test_webhook_secret.startswith("whsec_test_"):
            raise ApiError(
                status_code=500,
                error_code="INVALID_WEBHOOK_SECRET_CONFIG",
                code="internal",
                message="STRIPE_TEST_WEBHOOK_SECRET must use whsec_test_ prefix",
            )
        raw_body = await request.body()
        sig_header = request.headers.get("stripe-signature")
        if not _verify_stripe_signature(
            secret=cfg.stripe_test_webhook_secret,
            signature_header=sig_header,
            raw_body=raw_body,
        ):
            raise ApiError(
                status_code=401,
                error_code="INVALID_STRIPE_SIGNATURE",
                code="unauthenticated",
                message="Missing or invalid Stripe-Signature header",
            )
        try:
            payload: dict[str, Any] = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(
                status_code=400,
                error_code="INVALID_ARGUMENT",
                code="invalid_argument",
                message="Webhook payload must be valid JSON",
            ) from exc

        raw_key = (
            payload.get("idempotency_key")
            or payload.get("id")
            or request.headers.get("idempotency-key")
        )
        if not isinstance(raw_key, str) or not _IDEM_KEY_RE.match(raw_key):
            raise ApiError(
                status_code=400,
                error_code="INVALID_ARGUMENT",
                code="invalid_argument",
                message=(
                    "Webhook payload requires id or idempotency_key "
                    "matching ^[a-zA-Z0-9_-]{8,64}$"
                ),
            )

        tp = str(request.state.traceparent)
        trace_id = str(request.state.trace_id)
        incoming_parent = request.state.incoming_parent_span_id

        try:
            result = await storage.start_or_get_run(
                preset_id="preset-duplicate-webhook",
                idempotency_key=raw_key,
                trace_id=trace_id,
                traceparent=tp,
                incoming_parent_span_id=incoming_parent,
                warmup_cycles=0,
                webhook_secret=cfg.stripe_test_webhook_secret,
                captured_headers=dict(request.headers),
            )
        except IdempotencyMismatchError as exc:
            raise ApiError(
                status_code=409,
                error_code="IDEMPOTENCY_KEY_MISMATCH",
                code="already_exists",
                message=str(exc),
            ) from exc

        if isinstance(result, ChaosRunResponse) and not result.idempotent_replay:
            await _maybe_export_otlp(result.trace_id)
        return _run_to_response(result, tp)

    @fastapi_app.get("/v1/analytics/chdb")
    async def query_chdb_analytics(
        request: Request,
        query: Annotated[ChdbQueryId, Query()] = "Q1",
        service_name: Annotated[str, Query()] = "",
    ) -> JSONResponse:
        if not SERVICE_NAME_RE.match(service_name):
            raise ApiError(
                status_code=400,
                error_code="INVALID_ARGUMENT",
                code="invalid_argument",
                message="service_name must match ^[a-zA-Z0-9._-]{0,64}$",
            )
        engine, elapsed_ms, rows = await execute_chdb_query(
            query_id=query,
            service_name=service_name,
            chdb_data_dir=cfg.chdb_data_dir,
        )
        payload = ChdbAnalyticsResponse(
            query=query,
            engine=engine,
            elapsed_ms=elapsed_ms,
            rows=rows,
        )
        return JSONResponse(
            status_code=200,
            content=payload.model_dump(),
            headers={"traceparent": str(request.state.traceparent)},
        )

    @fastapi_app.post("/v1/evals/rlvr")
    async def evaluate_rlvr(request: Request, body: RlvrEvalRequest) -> JSONResponse:
        eval_result = await asyncio.to_thread(
            run_rlvr_eval,
            preset_id=body.preset_id,
            seed=body.seed,
            cases=body.cases,
        )
        return JSONResponse(
            status_code=200,
            content=eval_result.model_dump(exclude_none=True),
            headers={"traceparent": str(request.state.traceparent)},
        )

    return fastapi_app


app = create_app()
