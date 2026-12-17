import { GlobalGateDO } from "./global-gate-do";
import {
  createUpstreamTimeoutSignal,
  generateSpanId,
  isDisallowedWorkerOrigin,
  jsonError,
  MAX_BODY_BYTES,
  parseAndValidatePresetBody,
  readBoundedBody,
  redactHeaders,
  resolveEngineBaseUrl,
  resolveTraceContext,
  UPSTREAM_FETCH_TIMEOUT_MS,
  validateJsonContentType,
  validateSameOriginGuard,
  verifyStripeTestWebhookSignature,
} from "./guards";
import { runKafkaHeartbeat, type KafkaHeartbeatEnv } from "./kafka-heartbeat";

export { GlobalGateDO, runKafkaHeartbeat };

export interface EdgeEnv extends KafkaHeartbeatEnv {
  ASSETS?: Fetcher;
  CHAOS_RATE_LIMITER: RateLimit;
  GLOBAL_GATE: DurableObjectNamespace;
  ENGINE_BASE_URL?: string;
  ORIGIN_SECRET?: string;
  STRIPE_TEST_WEBHOOK_SECRET?: string;
  NEON_HTTP_URL?: string;
  NEON_DATABASE_URL?: string;
  NEON_API_KEY?: string;
  DATABASE_URL?: string;
  RENDER_DEPLOY_HOOK_URL?: string;
  UPSTREAM_WARMUP_MS?: string;
  EDGE_PROBE_BUDGET_MS?: string;
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
}

export interface EdgeSpanRecord {
  trace_id: string;
  span_id: string;
  parent_span_id: string;
  service_name: "actguard-edge";
  name: "edge.ingress" | "edge.gate.wake" | "edge.webhook.verify";
  status_code: "OK" | "ERROR";
  start_time_ns: string;
  duration_ns: string;
  attributes: {
    "span.kind": "SERVER";
    "http.method": string;
    "http.route": string;
    "http.status_code": number;
    "http.request.headers": Record<string, string>;
  };
}

interface NeonHttpConfig {
  endpoint: string;
  headers: Record<string, string>;
}

interface LedgerRow {
  seq: number;
  run_id: string;
  preset_id: string;
  idempotency_key: string;
  trace_id: string;
  verdict: string;
  prev_hash: string;
  event_hash: string;
  created_at: string;
}

const READ_CACHE_CONTROL = "public, max-age=15, stale-while-revalidate=60";
const GENESIS_HASH = `sha256:${"0".repeat(64)}`;
const STRIPPED_UPSTREAM_HEADERS: readonly string[] = [
  "server",
  "x-powered-by",
  "x-render-origin-server",
  "via",
  "x-origin-secret",
  "set-cookie",
];

export function applySecurityHeaders(
  response: Response,
  isApiOrHealth: boolean,
): Response {
  const headers = new Headers(response.headers);
  for (const h of STRIPPED_UPSTREAM_HEADERS) {
    headers.delete(h);
  }
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set(
    "Strict-Transport-Security",
    "max-age=63072000; includeSubDomains; preload",
  );

  if (isApiOrHealth) {
    headers.set("Content-Security-Policy", "default-src 'none'");
    if (!headers.has("cache-control")) {
      headers.set("Cache-Control", "no-store");
    }
  } else {
    const ct = headers.get("Content-Type") ?? "";
    if (ct.includes("text/html") || !headers.has("Content-Security-Policy")) {
      headers.set(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; connect-src 'self'",
      );
    }
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function buildEdgeSpan(
  spanName: EdgeSpanRecord["name"],
  traceId: string,
  parentSpanId: string | null,
  method: string,
  route: string,
  statusCode: number,
  requestHeaders: Headers,
  startMs: number,
): EdgeSpanRecord {
  const startNs = BigInt(startMs) * 1_000_000n;
  const durationNs = BigInt(Math.max(0, Math.round((Date.now() - startMs) * 1_000_000)));
  return {
    trace_id: traceId,
    span_id: generateSpanId(),
    parent_span_id: parentSpanId ?? "",
    service_name: "actguard-edge",
    name: spanName,
    status_code: statusCode >= 500 ? "ERROR" : "OK",
    start_time_ns: startNs.toString(),
    duration_ns: durationNs.toString(),
    attributes: {
      "span.kind": "SERVER",
      "http.method": method,
      "http.route": route,
      "http.status_code": statusCode,
      "http.request.headers": redactHeaders(requestHeaders),
    },
  };
}

function getClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) {
    return cfIp;
  }
  const xff = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff) {
    return xff;
  }
  return "local";
}

function getGlobalGateStub(env: EdgeEnv): DurableObjectStub {
  const id = env.GLOBAL_GATE.idFromName("global-chaos-gate");
  return env.GLOBAL_GATE.get(id);
}

function unconfiguredOriginResponse(traceparent: string): Response {
  return jsonError(
    503,
    "UPSTREAM_UNCONFIGURED",
    "failed_precondition",
    "Upstream ENGINE_BASE_URL is unset or points to a non-routable loopback/IP origin",
    traceparent,
  );
}

function isWarmupStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

async function triggerWarmup202(
  env: EdgeEnv,
  traceparent: string,
  idempotencyKey?: string,
): Promise<Response> {
  const gateStub = getGlobalGateStub(env);
  const wakeResp = await gateStub.fetch("https://gate.internal/gate/mark-waking", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      traceparent,
    },
    body: JSON.stringify({
      traceparent,
      idempotency_key: idempotencyKey,
    }),
  });
  return withTraceAndCacheHeaders(wakeResp, traceparent, "no-store");
}

export function resolveOtlpTracesUrl(rawEndpoint: string | undefined): string | null {
  const trimmed = rawEndpoint?.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return null;
  }
  const candidate = trimmed.endsWith("/v1/traces") ? trimmed : `${trimmed}/v1/traces`;
  return isDisallowedWorkerOrigin(candidate) ? null : candidate;
}

function emitEdgeSpanIfConfigured(
  span: EdgeSpanRecord,
  env: EdgeEnv,
  ctx: ExecutionContext,
): void {
  const otlpUrl = resolveOtlpTracesUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  if (!otlpUrl) {
    return;
  }
  const promise = fetch(otlpUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: createUpstreamTimeoutSignal(1500),
    body: JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: span.service_name } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: span.trace_id,
                  spanId: span.span_id,
                  parentSpanId: span.parent_span_id || undefined,
                  name: span.name,
                  startTimeUnixNano: span.start_time_ns,
                  endTimeUnixNano: (
                    BigInt(span.start_time_ns) + BigInt(span.duration_ns)
                  ).toString(),
                  attributes: Object.entries(span.attributes).map(([key, value]) => ({
                    key,
                    value: {
                      stringValue: typeof value === "string" ? value : JSON.stringify(value),
                    },
                  })),
                },
              ],
            },
          ],
        },
      ],
    }),
  }).catch(() => undefined);
  ctx.waitUntil(promise);
}

function withTraceAndCacheHeaders(
  response: Response,
  traceparent: string,
  cacheControl?: string,
): Response {
  const headers = new Headers(response.headers);
  headers.set("traceparent", traceparent);
  if (response.status === 202) {
    headers.set("cache-control", "no-store");
  } else if (cacheControl) {
    headers.set("cache-control", cacheControl);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function buildNormalizedCacheRequest(request: Request): Request {
  const url = new URL(request.url);
  const sorted = new URLSearchParams(
    Array.from(url.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b)),
  );
  url.search = sorted.toString();
  return new Request(url.toString(), { method: "GET" });
}

function getDefaultCache(): Cache | null {
  try {
    if (typeof caches !== "undefined" && caches && "default" in caches) {
      return (caches as unknown as { default: Cache }).default;
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveNeonHttpConfig(env: EdgeEnv): NeonHttpConfig | null {
  const raw = env.NEON_HTTP_URL?.trim();
  if (!raw) {
    return null;
  }

  const headers: Record<string, string> = {};
  const apiKey = env.NEON_API_KEY?.trim();
  if (apiKey) {
    headers["authorization"] = `Bearer ${apiKey}`;
  }

  if (raw.startsWith("postgres://") || raw.startsWith("postgresql://")) {
    try {
      const parsed = new URL(raw);
      const endpoint = `https://${parsed.hostname}/sql`;
      if (isDisallowedWorkerOrigin(endpoint)) {
        return null;
      }
      headers["Neon-Connection-String"] = raw;
      return { endpoint, headers };
    } catch {
      return null;
    }
  }

  if (isDisallowedWorkerOrigin(raw)) {
    return null;
  }

  const connStr = env.NEON_DATABASE_URL?.trim() || env.DATABASE_URL?.trim();
  if (connStr) {
    headers["Neon-Connection-String"] = connStr;
  }
  return { endpoint: raw, headers };
}

async function queryNeonHttp(
  config: NeonHttpConfig,
  query: string,
  params: unknown[],
): Promise<Record<string, unknown>[]> {
  const resp = await fetch(config.endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Neon-Array-Mode": "false",
      "Neon-Raw-Text-Output": "false",
      ...config.headers,
    },
    body: JSON.stringify({ query, params }),
    signal: createUpstreamTimeoutSignal(UPSTREAM_FETCH_TIMEOUT_MS),
  });
  if (!resp.ok) {
    throw new Error(`Neon HTTP query failed with status ${resp.status}`);
  }
  const data = (await resp.json()) as { rows?: Record<string, unknown>[] };
  return Array.isArray(data.rows) ? data.rows : [];
}

function parseLimitParam(raw: string | null, defaultLimit: number, maxLimit = 200): number {
  const parsed = Number(raw ?? defaultLimit);
  return Number.isInteger(parsed) ? Math.min(maxLimit, Math.max(1, parsed)) : defaultLimit;
}

function normalizeLedgerRow(row: Record<string, unknown>): LedgerRow {
  return {
    seq: Number(row.seq),
    run_id: String(row.run_id ?? ""),
    preset_id: String(row.preset_id ?? ""),
    idempotency_key: String(row.idempotency_key ?? ""),
    trace_id: String(row.trace_id ?? ""),
    verdict: String(row.verdict ?? ""),
    prev_hash: String(row.prev_hash ?? ""),
    event_hash: String(row.event_hash ?? ""),
    created_at: String(row.created_at ?? ""),
  };
}

/**
 * Computes canonical veriledger.v1 SHA-256 digest matching Python, TypeScript, and Rust verifiers:
 * sorted_fields = ["idempotency_key", "preset_id", "prev_hash", "run_id", "seq", "trace_id", "verdict"].
 */
export async function computeCanonicalLedgerHash(ev: Omit<LedgerRow, "event_hash" | "created_at">): Promise<string> {
  const canonicalJson = JSON.stringify({
    idempotency_key: ev.idempotency_key,
    preset_id: ev.preset_id,
    prev_hash: ev.prev_hash,
    run_id: ev.run_id,
    seq: ev.seq,
    trace_id: ev.trace_id,
    verdict: ev.verdict,
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return `sha256:${hex}`;
}

async function verifyFullLedgerChain(rows: LedgerRow[]): Promise<{
  schema: "veriledger.v1";
  total_events: number;
  chain_intact: boolean;
  head_hash: string;
  broken_at_seq: number | null;
}> {
  if (rows.length === 0) {
    return {
      schema: "veriledger.v1",
      total_events: 0,
      chain_intact: true,
      head_hash: GENESIS_HASH,
      broken_at_seq: null,
    };
  }
  const ordered = [...rows].sort((a, b) => a.seq - b.seq);
  const headHash = ordered[ordered.length - 1]?.event_hash ?? GENESIS_HASH;
  let expectedPrev = GENESIS_HASH;
  let expectedSeq = 1;

  for (const ev of ordered) {
    if (ev.seq !== expectedSeq || ev.prev_hash !== expectedPrev) {
      return {
        schema: "veriledger.v1",
        total_events: ordered.length,
        chain_intact: false,
        head_hash: headHash,
        broken_at_seq: ev.seq,
      };
    }
    const recomputed = await computeCanonicalLedgerHash(ev);
    if (ev.event_hash !== recomputed) {
      return {
        schema: "veriledger.v1",
        total_events: ordered.length,
        chain_intact: false,
        head_hash: headHash,
        broken_at_seq: ev.seq,
      };
    }
    expectedPrev = ev.event_hash;
    expectedSeq += 1;
  }

  return {
    schema: "veriledger.v1",
    total_events: ordered.length,
    chain_intact: true,
    head_hash: headHash,
    broken_at_seq: null,
  };
}

function checkWindowLinkage(orderedEvents: LedgerRow[]): boolean {
  for (let i = 0; i < orderedEvents.length; i += 1) {
    const ev = orderedEvents[i]!;
    if (i === 0) {
      if (ev.seq === 1 && ev.prev_hash !== GENESIS_HASH) {
        return false;
      }
      continue;
    }
    const prev = orderedEvents[i - 1]!;
    if (ev.seq !== prev.seq + 1 || ev.prev_hash !== prev.event_hash) {
      return false;
    }
  }
  return true;
}

async function queryNeonSpansPayload(
  neon: NeonHttpConfig,
  traceFilter: string,
  limit: number,
): Promise<{
  schema: "actguard.v1";
  total_in_ring: number;
  ring_max: 5000;
  spans: Record<string, unknown>[];
}> {
  const rows = traceFilter
    ? await queryNeonHttp(
        neon,
        "SELECT seq_id::text AS seq_id, trace_id, span_id, parent_span_id, service_name, name, status_code, start_time_ns::text AS start_time_ns, duration_ns::text AS duration_ns, attributes FROM otel_spans WHERE trace_id = $1 ORDER BY start_time_ns ASC, seq_id ASC LIMIT $2",
        [traceFilter, limit],
      )
    : await queryNeonHttp(
        neon,
        "SELECT seq_id::text AS seq_id, trace_id, span_id, parent_span_id, service_name, name, status_code, start_time_ns::text AS start_time_ns, duration_ns::text AS duration_ns, attributes FROM otel_spans ORDER BY seq_id DESC LIMIT $1",
        [limit],
      );
  const countRows = await queryNeonHttp(
    neon,
    "SELECT COUNT(*)::int AS total FROM otel_spans",
    [],
  );
  const totalInRing = Number(countRows[0]?.total ?? rows.length);
  return {
    schema: "actguard.v1",
    total_in_ring: totalInRing,
    ring_max: 5000,
    spans: rows,
  };
}

async function queryNeonLedgerPayload(
  neon: NeonHttpConfig,
  limit: number,
): Promise<{
  schema: "veriledger.v1";
  total_events: number;
  chain_intact: boolean;
  head_hash: string;
  events: LedgerRow[];
}> {
  const descRows = await queryNeonHttp(
    neon,
    "SELECT seq, run_id, preset_id, idempotency_key, trace_id, verdict, prev_hash, event_hash, created_at FROM veriledger_events ORDER BY seq DESC LIMIT $1",
    [limit],
  );
  const countRows = await queryNeonHttp(
    neon,
    "SELECT COUNT(*)::int AS total FROM veriledger_events",
    [],
  );
  const orderedEvents = [...descRows].reverse().map(normalizeLedgerRow);
  const totalEvents = Number(countRows[0]?.total ?? orderedEvents.length);
  const headHash =
    orderedEvents.length > 0
      ? orderedEvents[orderedEvents.length - 1]!.event_hash
      : GENESIS_HASH;
  return {
    schema: "veriledger.v1",
    total_events: totalEvents,
    chain_intact: checkWindowLinkage(orderedEvents),
    head_hash: headHash,
    events: orderedEvents,
  };
}

async function handleCachedReadRoute(
  request: Request,
  env: EdgeEnv,
  ctx: ExecutionContext,
  traceparent: string,
  kind: "spans" | "ledger",
): Promise<Response> {
  const url = new URL(request.url);
  const cache = getDefaultCache();
  const cacheKey = buildNormalizedCacheRequest(request);

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return withTraceAndCacheHeaders(cached, traceparent, READ_CACHE_CONTROL);
    }
  }

  let upstreamResp: Response | null = null;
  const neonConfig = resolveNeonHttpConfig(env);
  let neonFailed = false;

  if (neonConfig) {
    try {
      const limit = parseLimitParam(
        url.searchParams.get("limit"),
        kind === "spans" ? 100 : 50,
      );
      const payload =
        kind === "spans"
          ? await queryNeonSpansPayload(
              neonConfig,
              url.searchParams.get("trace_id")?.trim() ?? "",
              limit,
            )
          : await queryNeonLedgerPayload(neonConfig, limit);

      upstreamResp = new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": READ_CACHE_CONTROL,
        },
      });
    } catch {
      neonFailed = true;
    }
  }

  if (!upstreamResp) {
    const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
    if (!engineBase) {
      return neonFailed
        ? jsonError(
            502,
            "NEON_HTTP_ERROR",
            "internal",
            "Failed to query Neon HTTP read endpoint",
            traceparent,
          )
        : unconfiguredOriginResponse(traceparent);
    }
    const upstreamPath = kind === "spans" ? "/v1/spans" : "/v1/ledger";
    const upstreamUrl = `${engineBase}${upstreamPath}${url.search}`;
    const headers = new Headers({
      accept: "application/json",
      traceparent,
    });
    if (env.ORIGIN_SECRET) {
      headers.set("x-origin-secret", env.ORIGIN_SECRET);
    }
    try {
      upstreamResp = await fetch(upstreamUrl, {
        method: "GET",
        headers,
        signal: createUpstreamTimeoutSignal(UPSTREAM_FETCH_TIMEOUT_MS),
      });
    } catch {
      return triggerWarmup202(env, traceparent, `idem-edge-${kind}`);
    }
    if (isWarmupStatus(upstreamResp.status)) {
      return triggerWarmup202(env, traceparent, `idem-edge-${kind}`);
    }
  }

  const finalResp = withTraceAndCacheHeaders(
    upstreamResp,
    traceparent,
    upstreamResp.ok ? READ_CACHE_CONTROL : undefined,
  );

  if (cache && upstreamResp.ok) {
    ctx.waitUntil(cache.put(cacheKey, finalResp.clone()));
  }
  return finalResp;
}

async function handleSnapshotRoute(
  request: Request,
  env: EdgeEnv,
  ctx: ExecutionContext,
  traceparent: string,
): Promise<Response> {
  const url = new URL(request.url);
  const cache = getDefaultCache();
  const cacheKey = buildNormalizedCacheRequest(request);

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return withTraceAndCacheHeaders(cached, traceparent, READ_CACHE_CONTROL);
    }
  }

  const traceFilter = url.searchParams.get("trace_id")?.trim() ?? "";
  const spansLimit = parseLimitParam(url.searchParams.get("spans_limit") ?? url.searchParams.get("limit"), 100);
  const ledgerLimit = parseLimitParam(url.searchParams.get("ledger_limit") ?? url.searchParams.get("limit"), 50);

  const neonConfig = resolveNeonHttpConfig(env);
  let snapshotResp: Response | null = null;
  let neonFailed = false;

  if (neonConfig) {
    try {
      const [spans, ledger] = await Promise.all([
        queryNeonSpansPayload(neonConfig, traceFilter, spansLimit),
        queryNeonLedgerPayload(neonConfig, ledgerLimit),
      ]);
      snapshotResp = new Response(
        JSON.stringify({
          schema: "actguard.v1",
          source: "neon_http",
          spans,
          ledger,
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": READ_CACHE_CONTROL,
          },
        },
      );
    } catch {
      neonFailed = true;
    }
  }

  if (!snapshotResp) {
    const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
    if (!engineBase) {
      return neonFailed
        ? jsonError(
            502,
            "NEON_HTTP_ERROR",
            "internal",
            "Failed to query Neon HTTP snapshot endpoint",
            traceparent,
          )
        : unconfiguredOriginResponse(traceparent);
    }
    const spansQuery = new URLSearchParams({ limit: String(spansLimit) });
    if (traceFilter) {
      spansQuery.set("trace_id", traceFilter);
    }
    const ledgerQuery = new URLSearchParams({ limit: String(ledgerLimit) });

    try {
      const [spansResp, ledgerResp] = await Promise.all([
        proxyUpstream(
          `${engineBase}/v1/spans?${spansQuery.toString()}`,
          "GET",
          traceparent,
          env,
        ),
        proxyUpstream(
          `${engineBase}/v1/ledger?${ledgerQuery.toString()}`,
          "GET",
          traceparent,
          env,
        ),
      ]);
      if (isWarmupStatus(spansResp.status) || isWarmupStatus(ledgerResp.status)) {
        return triggerWarmup202(env, traceparent, "idem-edge-snapshot");
      }
      if (!spansResp.ok || !ledgerResp.ok) {
        return jsonError(
          502,
          "UPSTREAM_SNAPSHOT_ERROR",
          "internal",
          "Failed to assemble snapshot from upstream chaos-engine",
          traceparent,
        );
      }
      const [spans, ledger] = await Promise.all([spansResp.json(), ledgerResp.json()]);
      snapshotResp = new Response(
        JSON.stringify({
          schema: "actguard.v1",
          source: "upstream",
          spans,
          ledger,
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": READ_CACHE_CONTROL,
          },
        },
      );
    } catch {
      return triggerWarmup202(env, traceparent, "idem-edge-snapshot");
    }
  }

  const finalResp = withTraceAndCacheHeaders(
    snapshotResp,
    traceparent,
    READ_CACHE_CONTROL,
  );
  if (cache && snapshotResp.ok) {
    ctx.waitUntil(cache.put(cacheKey, finalResp.clone()));
  }
  return finalResp;
}

async function proxyUpstream(
  upstreamUrl: string,
  method: string,
  traceparent: string,
  env: EdgeEnv,
  bodyBytes?: Uint8Array,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const headers = new Headers({
    accept: "application/json",
    traceparent,
  });
  if (env.ORIGIN_SECRET) {
    headers.set("x-origin-secret", env.ORIGIN_SECRET);
  }
  if (bodyBytes !== undefined) {
    headers.set("content-type", "application/json");
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }

  return fetch(upstreamUrl, {
    method,
    headers,
    body: bodyBytes !== undefined ? bodyBytes : undefined,
    signal: createUpstreamTimeoutSignal(UPSTREAM_FETCH_TIMEOUT_MS),
  });
}

async function routeFetch(
  request: Request,
  env: EdgeEnv,
  ctx: ExecutionContext,
): Promise<{ response: Response; isApiOrHealth: boolean }> {
    const startMs = Date.now();
    const url = new URL(request.url);
    const pathname = url.pathname;
    const initialTrace = resolveTraceContext(request.headers.get("traceparent"));

    // Static assets fallback for non-API & non-ConnectRPC traffic
    if (!pathname.startsWith("/api/") && !pathname.startsWith("/actguard.v1.ChaosService/")) {
      if (env.ASSETS) {
        return { response: await env.ASSETS.fetch(request), isApiOrHealth: false };
      }
      return {
        response: jsonError(
          404,
          "NOT_FOUND",
          "not_found",
          `Route not found: ${pathname}`,
          initialTrace.traceparent,
        ),
        isApiOrHealth: true,
      };
    }

    const apiResult = async (): Promise<Response> => {

    // 1. Health & Ready probes (exempt from rate limits)
    if (request.method === "GET" && pathname === "/api/healthz") {
      const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
      if (!engineBase) {
        return unconfiguredOriginResponse(initialTrace.traceparent);
      }
      try {
        const resp = await proxyUpstream(
          `${engineBase}/healthz`,
          "GET",
          initialTrace.traceparent,
          env,
        );
        if (isWarmupStatus(resp.status)) {
          return triggerWarmup202(env, initialTrace.traceparent, "idem-edge-healthz");
        }
        return withTraceAndCacheHeaders(resp, initialTrace.traceparent, "no-store");
      } catch {
        return triggerWarmup202(env, initialTrace.traceparent, "idem-edge-healthz");
      }
    }

    if (request.method === "GET" && pathname === "/api/readyz") {
      if (!resolveEngineBaseUrl(env.ENGINE_BASE_URL)) {
        return unconfiguredOriginResponse(initialTrace.traceparent);
      }
      const gateStub = getGlobalGateStub(env);
      const gateResp = await gateStub.fetch("https://gate.internal/gate/readyz", {
        method: "GET",
        headers: { traceparent: initialTrace.traceparent },
      });
      return withTraceAndCacheHeaders(gateResp, initialTrace.traceparent);
    }

    // 2. Cached Neon HTTP / Upstream read endpoints (0 Render wakes when NEON_HTTP_URL is set)
    if (request.method === "GET" && pathname === "/api/spans") {
      return handleCachedReadRoute(request, env, ctx, initialTrace.traceparent, "spans");
    }

    if (request.method === "GET" && pathname === "/api/ledger") {
      return handleCachedReadRoute(request, env, ctx, initialTrace.traceparent, "ledger");
    }

    if (request.method === "GET" && pathname === "/api/snapshot") {
      return handleSnapshotRoute(request, env, ctx, initialTrace.traceparent);
    }

    if (request.method === "GET" && pathname === "/api/ledger/verify") {
      const neonConfig = resolveNeonHttpConfig(env);
      let neonFailed = false;
      if (neonConfig) {
        try {
          const rows = await queryNeonHttp(
            neonConfig,
            "SELECT seq, run_id, preset_id, idempotency_key, trace_id, verdict, prev_hash, event_hash, created_at FROM veriledger_events ORDER BY seq ASC",
            [],
          );
          const verified = await verifyFullLedgerChain(rows.map(normalizeLedgerRow));
          return withTraceAndCacheHeaders(
            new Response(JSON.stringify(verified), {
              status: 200,
              headers: { "content-type": "application/json; charset=utf-8" },
            }),
            initialTrace.traceparent,
            "no-store",
          );
        } catch {
          neonFailed = true;
        }
      }

      const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
      if (!engineBase) {
        return neonFailed
          ? jsonError(
              502,
              "NEON_HTTP_ERROR",
              "internal",
              "Failed to verify ledger via Neon HTTP endpoint",
              initialTrace.traceparent,
            )
          : unconfiguredOriginResponse(initialTrace.traceparent);
      }
      try {
        const resp = await proxyUpstream(
          `${engineBase}/v1/ledger/verify`,
          "GET",
          initialTrace.traceparent,
          env,
        );
        if (isWarmupStatus(resp.status)) {
          return triggerWarmup202(env, initialTrace.traceparent, "idem-edge-verify");
        }
        return withTraceAndCacheHeaders(resp, initialTrace.traceparent, "no-store");
      } catch {
        return triggerWarmup202(env, initialTrace.traceparent, "idem-edge-verify");
      }
    }

    // 3. Poll endpoint: GET /api/chaos/runs/{idempotency_key} (exempt from rate limit)
    if (request.method === "GET" && pathname.startsWith("/api/chaos/runs/")) {
      const idempotencyKey = decodeURIComponent(
        pathname.slice("/api/chaos/runs/".length),
      );
      if (!idempotencyKey || idempotencyKey.includes("/")) {
        return jsonError(
          400,
          "INVALID_IDEMPOTENCY_KEY",
          "invalid_argument",
          "Invalid idempotency_key path segment",
          initialTrace.traceparent,
        );
      }

      const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
      if (!engineBase) {
        return unconfiguredOriginResponse(initialTrace.traceparent);
      }

      const gateStub = getGlobalGateStub(env);
      const statusResp = await gateStub.fetch(
        `https://gate.internal/gate/run-status?idempotency_key=${encodeURIComponent(idempotencyKey)}`,
        {
          method: "GET",
          headers: { traceparent: initialTrace.traceparent },
        },
      );
      if (statusResp.status === 202) {
        return withTraceAndCacheHeaders(statusResp, initialTrace.traceparent);
      }

      try {
        const resp = await proxyUpstream(
          `${engineBase}/v1/chaos/runs/${encodeURIComponent(idempotencyKey)}`,
          "GET",
          initialTrace.traceparent,
          env,
        );
        if (isWarmupStatus(resp.status)) {
          return triggerWarmup202(env, initialTrace.traceparent, idempotencyKey);
        }
        return withTraceAndCacheHeaders(resp, initialTrace.traceparent, "no-store");
      } catch {
        return triggerWarmup202(env, initialTrace.traceparent, idempotencyKey);
      }
    }

    // 4. Mutating routes
    const isChaosRun = request.method === "POST" && pathname === "/api/chaos/run";
    const isStripeWebhook =
      request.method === "POST" && pathname === "/api/webhooks/stripe-test";
    const isConnectRpc =
      request.method === "POST" && pathname.startsWith("/actguard.v1.ChaosService/");

    if (isChaosRun || isStripeWebhook || isConnectRpc) {
      // Sec-Fetch-Site / Origin check (webhook exempt because HMAC-signed)
      if (!isStripeWebhook) {
        const originErr = validateSameOriginGuard(request, initialTrace.traceparent);
        if (originErr) {
          return originErr;
        }
      }

      // Per-IP native [[ratelimits]] check (6/60s/IP)
      const clientIp = getClientIp(request);
      const rlOutcome = await env.CHAOS_RATE_LIMITER.limit({ key: clientIp });
      if (!rlOutcome.success) {
        return jsonError(
          429,
          "IP_RATE_LIMITED",
          "resource_exhausted",
          "Per-IP rate limit exceeded (6 requests per 60s)",
          initialTrace.traceparent,
          { "retry-after": "60" },
        );
      }

      // Strict JSON Content-Type (415)
      const ctErr = validateJsonContentType(request, initialTrace.traceparent);
      if (ctErr) {
        return ctErr;
      }

      // <= 16 KB body size limit BEFORE JSON.parse
      const bodyRead = await readBoundedBody(
        request,
        initialTrace.traceparent,
        MAX_BODY_BYTES,
      );
      if (!bodyRead.ok) {
        return bodyRead.response;
      }

      // Stripe test webhook verification (whsec_test_* only + HMAC-SHA256)
      if (isStripeWebhook) {
        const sigErr = await verifyStripeTestWebhookSignature(
          bodyRead.text,
          request.headers.get("stripe-signature"),
          env.STRIPE_TEST_WEBHOOK_SECRET,
          initialTrace.traceparent,
        );
        if (sigErr) {
          return sigErr;
        }
      }

      const connectMethod = isConnectRpc
        ? pathname.slice("/actguard.v1.ChaosService/".length)
        : "";
      const requirePresetId =
        isChaosRun || (isConnectRpc && connectMethod === "RunScenario");

      let parsedBody: Record<string, unknown> = {};
      if (isChaosRun || isConnectRpc) {
        const validated = parseAndValidatePresetBody(
          bodyRead.text,
          initialTrace.traceparent,
          requirePresetId,
        );
        if (!validated.ok) {
          return validated.response;
        }
        parsedBody = validated.body;
      } else {
        const validated = parseAndValidatePresetBody(
          bodyRead.text,
          initialTrace.traceparent,
          false,
        );
        if (!validated.ok) {
          return validated.response;
        }
        parsedBody = validated.body;
      }

      const effectiveTrace = resolveTraceContext(
        request.headers.get("traceparent") ??
          (typeof parsedBody.traceparent === "string" ? parsedBody.traceparent : null),
      );

      const idemKey =
        typeof parsedBody.idempotency_key === "string"
          ? parsedBody.idempotency_key
          : undefined;

      // Guard non-loopback/non-IP origin BEFORE waking GlobalGateDO or calling fetch()
      const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
      if (!engineBase) {
        return unconfiguredOriginResponse(effectiveTrace.traceparent);
      }

      // GlobalGateDO: 30/60s global cap + single-flight wake latch
      const gateStub = getGlobalGateStub(env);
      const gateResp = await gateStub.fetch("https://gate.internal/gate/acquire", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          traceparent: effectiveTrace.traceparent,
        },
        body: JSON.stringify({
          traceparent: effectiveTrace.traceparent,
          idempotency_key: idemKey,
        }),
      });

      if (gateResp.status !== 200) {
        const spanName = gateResp.status === 202 ? "edge.gate.wake" : "edge.ingress";
        const span = buildEdgeSpan(
          spanName,
          effectiveTrace.traceId,
          effectiveTrace.parentSpanId,
          request.method,
          pathname,
          gateResp.status,
          request.headers,
          startMs,
        );
        emitEdgeSpanIfConfigured(span, env, ctx);
        return withTraceAndCacheHeaders(gateResp, effectiveTrace.traceparent);
      }

      const upstreamPath = isChaosRun
        ? "/v1/chaos/run"
        : isStripeWebhook
          ? "/v1/webhooks/stripe-test"
          : `/actguard.v1.ChaosService/${connectMethod}`;

      const extraHeaders: Record<string, string> = {};
      if (isStripeWebhook) {
        const sig = request.headers.get("stripe-signature");
        if (sig) {
          extraHeaders["stripe-signature"] = sig;
        }
      }

      let upstreamResp: Response;
      try {
        upstreamResp = await proxyUpstream(
          `${engineBase}${upstreamPath}`,
          "POST",
          effectiveTrace.traceparent,
          env,
          bodyRead.bytes,
          extraHeaders,
        );
      } catch {
        return triggerWarmup202(env, effectiveTrace.traceparent, idemKey);
      }

      if (isWarmupStatus(upstreamResp.status)) {
        return triggerWarmup202(env, effectiveTrace.traceparent, idemKey);
      }

      const span = buildEdgeSpan(
        isStripeWebhook ? "edge.webhook.verify" : "edge.ingress",
        effectiveTrace.traceId,
        effectiveTrace.parentSpanId,
        request.method,
        pathname,
        upstreamResp.status,
        request.headers,
        startMs,
      );
      emitEdgeSpanIfConfigured(span, env, ctx);

      return withTraceAndCacheHeaders(upstreamResp, effectiveTrace.traceparent);
    }

    return jsonError(
      404,
      "NOT_FOUND",
      "not_found",
      `Unsupported edge API route: ${request.method} ${pathname}`,
      initialTrace.traceparent,
    );
    };

    return { response: await apiResult(), isApiOrHealth: true };
}

export default {
  async fetch(
    request: Request,
    env: EdgeEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const { response, isApiOrHealth } = await routeFetch(request, env, ctx);
    return applySecurityHeaders(response, isApiOrHealth);
  },

  // Exported for standalone deployments that opt in via Wrangler triggers.
  // In the 3-repo suite, JPili/actguard owns the sole 0 */12 * * * cron schedule.
  async scheduled(
    _controller: ScheduledController,
    env: EdgeEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(runKafkaHeartbeat(env));
  },
} satisfies ExportedHandler<EdgeEnv>;
