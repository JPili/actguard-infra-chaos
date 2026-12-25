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
import {
  ALLOWED_ANALYTICS_QUERIES,
  simulateAnalyticsChdb,
  simulateOfflineChaosRun,
  simulateOfflineLedger,
  simulateOfflineSpans,
  simulateRlvrEval,
  type AnalyticsQueryId,
} from "./offline-simulator";

export { GlobalGateDO, runKafkaHeartbeat };

export type DemoRuntime =
  | "live-origin"
  | "edge-fallback"
  | "warming-up"
  | "offline-simulator";
export type FallbackReason =
  | "kv-force"
  | "billing-paused-403"
  | "daily-write-cap"
  | "neon-awake-cap"
  | "origin-unreachable";

export interface EdgeEnv extends KafkaHeartbeatEnv {
  ASSETS?: Fetcher;
  CHAOS_RATE_LIMITER: RateLimit;
  RL_READ_IP?: RateLimit;
  FALLBACK_KV?: KVNamespace;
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
  DAILY_WRITE_QUOTA?: string;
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

interface L1CacheEntry {
  cachedAtMs: number;
  payloadJson: string;
  etag: string;
}

const CACHE_FRESH_MS = 15_000;
const CACHE_SWR_MS = 60_000;
const MAX_L1_ENTRIES = 64;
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

const l1Cache = new Map<string, L1CacheEntry>();

export function resetL1CacheForTests(): void {
  l1Cache.clear();
}

function setL1(key: string, entry: L1CacheEntry): void {
  if (l1Cache.size >= MAX_L1_ENTRIES && !l1Cache.has(key)) {
    const oldest = l1Cache.keys().next().value;
    if (oldest !== undefined) {
      l1Cache.delete(oldest);
    }
  }
  l1Cache.set(key, entry);
}

async function computeEtag(payloadJson: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(payloadJson),
  );
  const bytes = new Uint8Array(digest).subarray(0, 8);
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return `W/"${hex}"`;
}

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
  const durationNs = BigInt(
    Math.max(0, Math.round((Date.now() - startMs) * 1_000_000)),
  );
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

function fallbackJsonResponse(
  payload: unknown,
  traceparent: string,
  reason: FallbackReason,
  runtime: DemoRuntime = "edge-fallback",
  cacheControl = "no-store",
): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      traceparent,
      "X-Demo-Runtime": runtime,
      "X-Fallback-Reason": reason,
    },
  });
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
  const headers = new Headers(wakeResp.headers);
  headers.set("X-Demo-Runtime", "warming-up");
  return withTraceAndCacheHeaders(
    new Response(wakeResp.body, {
      status: wakeResp.status,
      statusText: wakeResp.statusText,
      headers,
    }),
    traceparent,
    "no-store",
  );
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
  runtime?: DemoRuntime,
): Response {
  const headers = new Headers(response.headers);
  headers.set("traceparent", traceparent);
  if (runtime) {
    headers.set("X-Demo-Runtime", runtime);
  } else if (response.status === 202 && !headers.has("X-Demo-Runtime")) {
    headers.set("X-Demo-Runtime", "warming-up");
  }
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

function buildNormalizedCacheKey(request: Request): string {
  const url = new URL(request.url);
  const sorted = new URLSearchParams(
    Array.from(url.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b)),
  );
  const qs = sorted.toString();
  return `${url.pathname}${qs ? `?${qs}` : ""}`;
}

async function getL1L2Cache(env: EdgeEnv, key: string): Promise<L1CacheEntry | null> {
  const mem = l1Cache.get(key);
  if (mem) {
    return mem;
  }
  try {
    const gateStub = getGlobalGateStub(env);
    const resp = await gateStub.fetch(
      `https://gate.internal/gate/cache?key=${encodeURIComponent(key)}`,
      { method: "GET" },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const data = (await resp.json()) as {
      hit?: boolean;
      cached_at_ms?: number;
      payload_json?: string;
      etag?: string;
    };
    if (data.hit && typeof data.payload_json === "string") {
      const entry: L1CacheEntry = {
        cachedAtMs: Number(data.cached_at_ms ?? 0),
        payloadJson: data.payload_json,
        etag: String(data.etag ?? ""),
      };
      setL1(key, entry);
      return entry;
    }
  } catch {
    // Non-fatal L2 read failure.
  }
  return null;
}

async function putL1L2Cache(
  env: EdgeEnv,
  key: string,
  payloadJson: string,
  cachedAtMs = Date.now(),
): Promise<void> {
  const etag = await computeEtag(payloadJson);
  setL1(key, { cachedAtMs, payloadJson, etag });
  try {
    const gateStub = getGlobalGateStub(env);
    const resp = await gateStub.fetch("https://gate.internal/gate/cache", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        key,
        cached_at_ms: cachedAtMs,
        payload_json: payloadJson,
        etag,
      }),
    });
    await resp.body?.cancel().catch(() => {});
  } catch {
    // Non-fatal L2 write failure.
  }
}

async function checkEdgeFallbackState(env: EdgeEnv): Promise<{
  forceFallback: boolean;
  reason?: FallbackReason;
  neonCapped: boolean;
}> {
  try {
    if (env.FALLBACK_KV) {
      const kvVal = await env.FALLBACK_KV.get("FORCE_EDGE_FALLBACK");
      if (kvVal === "true") {
        return { forceFallback: true, reason: "kv-force", neonCapped: false };
      }
    }
  } catch {
    // Non-fatal KV failure.
  }

  try {
    const gateStub = getGlobalGateStub(env);
    const resp = await gateStub.fetch("https://gate.internal/gate/fallback-status", {
      method: "GET",
    });
    if (resp.ok) {
      const status = (await resp.json()) as {
        billing_paused?: boolean;
        origin_unreachable?: boolean;
        neon_capped?: boolean;
      };
      if (status.billing_paused) {
        return {
          forceFallback: true,
          reason: "billing-paused-403",
          neonCapped: Boolean(status.neon_capped),
        };
      }
      if (status.origin_unreachable) {
        return {
          forceFallback: true,
          reason: "origin-unreachable",
          neonCapped: Boolean(status.neon_capped),
        };
      }
      return {
        forceFallback: false,
        neonCapped: Boolean(status.neon_capped),
      };
    }
    await resp.body?.cancel().catch(() => {});
  } catch {
    // Non-fatal DO error.
  }

  return { forceFallback: false, neonCapped: false };
}

async function checkNeonHitAllowed(env: EdgeEnv): Promise<boolean> {
  try {
    const gateStub = getGlobalGateStub(env);
    const resp = await gateStub.fetch("https://gate.internal/gate/neon-hit", {
      method: "POST",
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return true;
    }
    const data = (await resp.json()) as { allowed?: boolean };
    return data.allowed !== false;
  } catch {
    return true;
  }
}

async function recordBillingPaused(env: EdgeEnv, status: number): Promise<void> {
  try {
    const gateStub = getGlobalGateStub(env);
    const resp = await gateStub.fetch("https://gate.internal/gate/billing-pause", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status, reason: "billing-paused-403" }),
    });
    await resp.body?.cancel().catch(() => {});
  } catch {
    // Non-fatal.
  }
}

async function isStructuredAppErrorJson(
  resp: Response,
): Promise<{ isAppError: boolean; bodyText: string }> {
  const ct = (resp.headers.get("Content-Type") ?? "").toLowerCase();
  const bodyText = await resp.text();
  if (!ct.includes("application/json")) {
    return { isAppError: false, bodyText };
  }
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown> | null;
    const hasAppKey =
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (("error" in parsed && Boolean(parsed.error)) ||
        ("error_code" in parsed && Boolean(parsed.error_code)));
    return { isAppError: hasAppKey, bodyText };
  } catch {
    return { isAppError: false, bodyText };
  }
}

async function checkReadRateLimit(
  request: Request,
  env: EdgeEnv,
): Promise<boolean> {
  const clientIp = getClientIp(request);
  if (env.RL_READ_IP) {
    const res = await env.RL_READ_IP.limit({ key: clientIp });
    return res.success;
  }
  try {
    const gateStub = getGlobalGateStub(env);
    const resp = await gateStub.fetch("https://gate.internal/gate/read-limit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ip: clientIp }),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return true;
    }
    const data = (await resp.json()) as { success?: boolean };
    return data.success !== false;
  } catch {
    return true;
  }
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

export async function computeCanonicalLedgerHash(
  ev: Omit<LedgerRow, "event_hash" | "created_at">,
): Promise<string> {
  const canonicalJson = JSON.stringify({
    idempotency_key: ev.idempotency_key,
    preset_id: ev.preset_id,
    prev_hash: ev.prev_hash,
    run_id: ev.run_id,
    seq: ev.seq,
    trace_id: ev.trace_id,
    verdict: ev.verdict,
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalJson),
  );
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

async function fetchCachedReadRouteFresh(
  request: Request,
  env: EdgeEnv,
  traceparent: string,
  kind: "spans" | "ledger",
): Promise<{ response: Response; cacheBody?: string }> {
  const url = new URL(request.url);
  const fb = await checkEdgeFallbackState(env);
  if (fb.forceFallback && fb.reason !== "origin-unreachable") {
    const reason = fb.reason ?? "kv-force";
    return {
      response: fallbackJsonResponse(
        kind === "spans"
          ? simulateOfflineSpans(url.searchParams.get("trace_id") ?? undefined)
          : simulateOfflineLedger(),
        traceparent,
        reason,
        "offline-simulator",
      ),
    };
  }

  let neonRespBody: string | null = null;
  const neonConfig = resolveNeonHttpConfig(env);
  let neonFailed = false;

  if (neonConfig) {
    if (fb.neonCapped || !(await checkNeonHitAllowed(env))) {
      return {
        response: fallbackJsonResponse(
          kind === "spans"
            ? simulateOfflineSpans(url.searchParams.get("trace_id") ?? undefined)
            : simulateOfflineLedger(),
          traceparent,
          "neon-awake-cap",
          "offline-simulator",
        ),
      };
    }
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
      neonRespBody = JSON.stringify(payload);
    } catch {
      neonFailed = true;
    }
  }

  if (neonRespBody !== null) {
    return {
      response: new Response(neonRespBody, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": READ_CACHE_CONTROL,
          traceparent,
          "X-Demo-Runtime": "live-origin",
        },
      }),
      cacheBody: neonRespBody,
    };
  }

  if (fb.forceFallback && fb.reason === "origin-unreachable") {
    return {
      response: fallbackJsonResponse(
        kind === "spans"
          ? simulateOfflineSpans(url.searchParams.get("trace_id") ?? undefined)
          : simulateOfflineLedger(),
        traceparent,
        "origin-unreachable",
        "offline-simulator",
      ),
    };
  }

  const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
  if (!engineBase) {
    return {
      response: neonFailed
        ? jsonError(
            502,
            "NEON_HTTP_ERROR",
            "internal",
            "Failed to query Neon HTTP read endpoint",
            traceparent,
          )
        : unconfiguredOriginResponse(traceparent),
    };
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

  let upstreamResp: Response;
  try {
    upstreamResp = await fetch(upstreamUrl, {
      method: "GET",
      headers,
      signal: createUpstreamTimeoutSignal(UPSTREAM_FETCH_TIMEOUT_MS),
    });
  } catch {
    return { response: await triggerWarmup202(env, traceparent, `idem-edge-${kind}`) };
  }

  if (upstreamResp.status === 402) {
    await upstreamResp.body?.cancel().catch(() => {});
    await recordBillingPaused(env, 402);
    return {
      response: fallbackJsonResponse(
        kind === "spans" ? simulateOfflineSpans() : simulateOfflineLedger(),
        traceparent,
        "billing-paused-403",
        "offline-simulator",
      ),
    };
  }

  if (upstreamResp.status === 403) {
    const check = await isStructuredAppErrorJson(upstreamResp);
    if (!check.isAppError) {
      await recordBillingPaused(env, 403);
      return {
        response: fallbackJsonResponse(
          kind === "spans" ? simulateOfflineSpans() : simulateOfflineLedger(),
          traceparent,
          "billing-paused-403",
          "offline-simulator",
        ),
      };
    }
    return {
      response: withTraceAndCacheHeaders(
        new Response(check.bodyText, {
          status: 403,
          statusText: upstreamResp.statusText,
          headers: upstreamResp.headers,
        }),
        traceparent,
        "no-store",
        "live-origin",
      ),
    };
  }

  if (upstreamResp.status === 404) {
    const bodyText = await upstreamResp.text();
    return {
      response: withTraceAndCacheHeaders(
        new Response(bodyText, {
          status: 404,
          statusText: upstreamResp.statusText,
          headers: upstreamResp.headers,
        }),
        traceparent,
        "no-store",
        "live-origin",
      ),
    };
  }

  if (isWarmupStatus(upstreamResp.status)) {
    await upstreamResp.body?.cancel().catch(() => {});
    return { response: await triggerWarmup202(env, traceparent, `idem-edge-${kind}`) };
  }

  if (upstreamResp.ok) {
    const bodyText = await upstreamResp.text();
    return {
      response: withTraceAndCacheHeaders(
        new Response(bodyText, {
          status: upstreamResp.status,
          headers: upstreamResp.headers,
        }),
        traceparent,
        READ_CACHE_CONTROL,
        "live-origin",
      ),
      cacheBody: bodyText,
    };
  }

  if (upstreamResp.status >= 500) {
    await upstreamResp.body?.cancel().catch(() => {});
    return {
      response: fallbackJsonResponse(
        kind === "spans"
          ? simulateOfflineSpans(url.searchParams.get("trace_id") ?? undefined)
          : simulateOfflineLedger(),
        traceparent,
        "origin-unreachable",
        "offline-simulator",
      ),
    };
  }

  return {
    response: withTraceAndCacheHeaders(upstreamResp, traceparent, undefined, "live-origin"),
  };
}

async function handleCachedReadRoute(
  request: Request,
  env: EdgeEnv,
  ctx: ExecutionContext,
  traceparent: string,
  kind: "spans" | "ledger",
): Promise<Response> {
  const fb = await checkEdgeFallbackState(env);
  if (fb.forceFallback && fb.reason !== "origin-unreachable") {
    const url = new URL(request.url);
    return fallbackJsonResponse(
      kind === "spans"
        ? simulateOfflineSpans(url.searchParams.get("trace_id") ?? undefined)
        : simulateOfflineLedger(),
      traceparent,
      fb.reason ?? "kv-force",
      "offline-simulator",
    );
  }

  const cacheKey = buildNormalizedCacheKey(request);
  const cached = await getL1L2Cache(env, cacheKey);
  if (cached) {
    const ageMs = Math.max(0, Date.now() - cached.cachedAtMs);
    if (ageMs < CACHE_FRESH_MS) {
      return new Response(cached.payloadJson, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": READ_CACHE_CONTROL,
          traceparent,
          "X-Edge-Cache": "HIT",
          "X-Demo-Runtime": "live-origin",
        },
      });
    }
    if (ageMs < CACHE_SWR_MS) {
      ctx.waitUntil(
        (async () => {
          const fresh = await fetchCachedReadRouteFresh(request, env, traceparent, kind);
          if (fresh.cacheBody) {
            await putL1L2Cache(env, cacheKey, fresh.cacheBody);
          }
        })().catch(() => {}),
      );
      return new Response(cached.payloadJson, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": READ_CACHE_CONTROL,
          traceparent,
          "X-Edge-Cache": "STALE",
          "X-Demo-Runtime": "live-origin",
        },
      });
    }
  }

  // Gate origin/Neon fallback reads with generous 60/60s/IP read bucket
  const readAllowed = await checkReadRateLimit(request, env);
  if (!readAllowed) {
    return jsonError(
      429,
      "READ_RATE_LIMITED",
      "resource_exhausted",
      "Per-IP read rate limit exceeded (60 requests per 60s)",
      traceparent,
      { "retry-after": "60" },
    );
  }

  const result = await fetchCachedReadRouteFresh(request, env, traceparent, kind);
  if (result.cacheBody) {
    ctx.waitUntil(putL1L2Cache(env, cacheKey, result.cacheBody));
  }
  return result.response;
}

async function fetchSnapshotFresh(
  request: Request,
  env: EdgeEnv,
  traceparent: string,
): Promise<{ response: Response; cacheBody?: string }> {
  const url = new URL(request.url);
  const fb = await checkEdgeFallbackState(env);
  if (fb.forceFallback && fb.reason !== "origin-unreachable") {
    const reason = fb.reason ?? "kv-force";
    return {
      response: fallbackJsonResponse(
        {
          schema: "actguard.v1",
          source: "offline_simulator",
          spans: simulateOfflineSpans(),
          ledger: simulateOfflineLedger(),
        },
        traceparent,
        reason,
        "offline-simulator",
      ),
    };
  }

  const traceFilter = url.searchParams.get("trace_id")?.trim() ?? "";
  const spansLimit = parseLimitParam(
    url.searchParams.get("spans_limit") ?? url.searchParams.get("limit"),
    100,
  );
  const ledgerLimit = parseLimitParam(
    url.searchParams.get("ledger_limit") ?? url.searchParams.get("limit"),
    50,
  );

  const neonConfig = resolveNeonHttpConfig(env);
  let snapshotBody: string | null = null;
  let neonFailed = false;

  if (neonConfig) {
    if (fb.neonCapped || !(await checkNeonHitAllowed(env))) {
      return {
        response: fallbackJsonResponse(
          {
            schema: "actguard.v1",
            source: "offline_simulator",
            spans: simulateOfflineSpans(traceFilter || undefined, spansLimit),
            ledger: simulateOfflineLedger(),
          },
          traceparent,
          "neon-awake-cap",
          "offline-simulator",
        ),
      };
    }
    try {
      const [spans, ledger] = await Promise.all([
        queryNeonSpansPayload(neonConfig, traceFilter, spansLimit),
        queryNeonLedgerPayload(neonConfig, ledgerLimit),
      ]);
      snapshotBody = JSON.stringify({
        schema: "actguard.v1",
        source: "neon_http",
        spans,
        ledger,
      });
    } catch {
      neonFailed = true;
    }
  }

  if (snapshotBody !== null) {
    return {
      response: new Response(snapshotBody, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": READ_CACHE_CONTROL,
          traceparent,
          "X-Demo-Runtime": "live-origin",
        },
      }),
      cacheBody: snapshotBody,
    };
  }

  if (fb.forceFallback && fb.reason === "origin-unreachable") {
    return {
      response: fallbackJsonResponse(
        {
          schema: "actguard.v1",
          source: "offline_simulator",
          spans: simulateOfflineSpans(traceFilter || undefined, spansLimit),
          ledger: simulateOfflineLedger(),
        },
        traceparent,
        "origin-unreachable",
        "offline-simulator",
      ),
    };
  }

  const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
  if (!engineBase) {
    return {
      response: neonFailed
        ? jsonError(
            502,
            "NEON_HTTP_ERROR",
            "internal",
            "Failed to query Neon HTTP snapshot endpoint",
            traceparent,
          )
        : unconfiguredOriginResponse(traceparent),
    };
  }

  const spansQuery = new URLSearchParams({ limit: String(spansLimit) });
  if (traceFilter) {
    spansQuery.set("trace_id", traceFilter);
  }
  const ledgerQuery = new URLSearchParams({ limit: String(ledgerLimit) });

  try {
    const [spansResp, ledgerResp] = await Promise.all([
      proxyUpstream(`${engineBase}/v1/spans?${spansQuery.toString()}`, "GET", traceparent, env),
      proxyUpstream(`${engineBase}/v1/ledger?${ledgerQuery.toString()}`, "GET", traceparent, env),
    ]);
    if (spansResp.status === 402 || ledgerResp.status === 402) {
      await Promise.all([
        spansResp.body?.cancel().catch(() => {}),
        ledgerResp.body?.cancel().catch(() => {}),
      ]);
      await recordBillingPaused(env, 402);
      return {
        response: fallbackJsonResponse(
          {
            schema: "actguard.v1",
            source: "offline_simulator",
            spans: simulateOfflineSpans(traceFilter || undefined, spansLimit),
            ledger: simulateOfflineLedger(),
          },
          traceparent,
          "billing-paused-403",
          "offline-simulator",
        ),
      };
    }
    if (spansResp.status === 403 || ledgerResp.status === 403) {
      const targetResp = spansResp.status === 403 ? spansResp : ledgerResp;
      const otherResp = targetResp === spansResp ? ledgerResp : spansResp;
      const check = await isStructuredAppErrorJson(targetResp);
      await otherResp.body?.cancel().catch(() => {});
      if (!check.isAppError) {
        await recordBillingPaused(env, 403);
        return {
          response: fallbackJsonResponse(
            {
              schema: "actguard.v1",
              source: "offline_simulator",
              spans: simulateOfflineSpans(traceFilter || undefined, spansLimit),
              ledger: simulateOfflineLedger(),
            },
            traceparent,
            "billing-paused-403",
            "offline-simulator",
          ),
        };
      }
      return {
        response: withTraceAndCacheHeaders(
          new Response(check.bodyText, {
            status: 403,
            statusText: targetResp.statusText,
            headers: targetResp.headers,
          }),
          traceparent,
          "no-store",
          "live-origin",
        ),
      };
    }
    if (spansResp.status === 404 || ledgerResp.status === 404) {
      const targetResp = spansResp.status === 404 ? spansResp : ledgerResp;
      const otherResp = targetResp === spansResp ? ledgerResp : spansResp;
      const bodyText = await targetResp.text();
      await otherResp.body?.cancel().catch(() => {});
      return {
        response: withTraceAndCacheHeaders(
          new Response(bodyText, {
            status: 404,
            statusText: targetResp.statusText,
            headers: targetResp.headers,
          }),
          traceparent,
          "no-store",
          "live-origin",
        ),
      };
    }
    if (isWarmupStatus(spansResp.status) || isWarmupStatus(ledgerResp.status)) {
      await Promise.all([
        spansResp.body?.cancel().catch(() => {}),
        ledgerResp.body?.cancel().catch(() => {}),
      ]);
      return { response: await triggerWarmup202(env, traceparent, "idem-edge-snapshot") };
    }
    if (!spansResp.ok || !ledgerResp.ok) {
      await Promise.all([
        spansResp.body?.cancel().catch(() => {}),
        ledgerResp.body?.cancel().catch(() => {}),
      ]);
      if (spansResp.status >= 500 || ledgerResp.status >= 500) {
        return {
          response: fallbackJsonResponse(
            {
              schema: "actguard.v1",
              source: "offline_simulator",
              spans: simulateOfflineSpans(traceFilter || undefined, spansLimit),
              ledger: simulateOfflineLedger(),
            },
            traceparent,
            "origin-unreachable",
            "offline-simulator",
          ),
        };
      }
      return {
        response: jsonError(
          502,
          "UPSTREAM_SNAPSHOT_ERROR",
          "internal",
          "Failed to assemble snapshot from upstream chaos-engine",
          traceparent,
        ),
      };
    }
    const [spans, ledger] = await Promise.all([spansResp.json(), ledgerResp.json()]);
    const assembled = JSON.stringify({
      schema: "actguard.v1",
      source: "upstream",
      spans,
      ledger,
    });
    return {
      response: new Response(assembled, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": READ_CACHE_CONTROL,
          traceparent,
          "X-Demo-Runtime": "live-origin",
        },
      }),
      cacheBody: assembled,
    };
  } catch {
    return { response: await triggerWarmup202(env, traceparent, "idem-edge-snapshot") };
  }
}

async function handleSnapshotRoute(
  request: Request,
  env: EdgeEnv,
  ctx: ExecutionContext,
  traceparent: string,
): Promise<Response> {
  const fb = await checkEdgeFallbackState(env);
  if (fb.forceFallback && fb.reason !== "origin-unreachable") {
    return fallbackJsonResponse(
      {
        schema: "actguard.v1",
        source: "offline_simulator",
        spans: simulateOfflineSpans(),
        ledger: simulateOfflineLedger(),
      },
      traceparent,
      fb.reason ?? "kv-force",
      "offline-simulator",
    );
  }

  const cacheKey = buildNormalizedCacheKey(request);
  const cached = await getL1L2Cache(env, cacheKey);
  if (cached) {
    const ageMs = Math.max(0, Date.now() - cached.cachedAtMs);
    if (ageMs < CACHE_FRESH_MS) {
      return new Response(cached.payloadJson, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": READ_CACHE_CONTROL,
          traceparent,
          "X-Edge-Cache": "HIT",
          "X-Demo-Runtime": "live-origin",
        },
      });
    }
    if (ageMs < CACHE_SWR_MS) {
      ctx.waitUntil(
        (async () => {
          const fresh = await fetchSnapshotFresh(request, env, traceparent);
          if (fresh.cacheBody) {
            await putL1L2Cache(env, cacheKey, fresh.cacheBody);
          }
        })().catch(() => {}),
      );
      return new Response(cached.payloadJson, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": READ_CACHE_CONTROL,
          traceparent,
          "X-Edge-Cache": "STALE",
          "X-Demo-Runtime": "live-origin",
        },
      });
    }
  }

  const result = await fetchSnapshotFresh(request, env, traceparent);
  if (result.cacheBody) {
    ctx.waitUntil(putL1L2Cache(env, cacheKey, result.cacheBody));
  }
  return result.response;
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

async function handleProxiedOrFallback(
  upstreamUrl: string,
  method: string,
  traceparent: string,
  env: EdgeEnv,
  idemKey: string,
  fallbackFactory: (reason: FallbackReason) => Response,
  bodyBytes?: Uint8Array,
  extraHeaders?: Record<string, string>,
  isHealthProbe = false,
): Promise<Response> {
  let resp: Response;
  try {
    resp = await proxyUpstream(
      upstreamUrl,
      method,
      traceparent,
      env,
      bodyBytes,
      extraHeaders,
    );
  } catch {
    return triggerWarmup202(env, traceparent, idemKey);
  }

  if (resp.status === 402) {
    await resp.body?.cancel().catch(() => {});
    await recordBillingPaused(env, 402);
    return fallbackFactory("billing-paused-403");
  }

  if (resp.status === 403) {
    const check = await isStructuredAppErrorJson(resp);
    if (!check.isAppError) {
      await recordBillingPaused(env, 403);
      return fallbackFactory("billing-paused-403");
    }
    return withTraceAndCacheHeaders(
      new Response(check.bodyText, {
        status: 403,
        statusText: resp.statusText,
        headers: resp.headers,
      }),
      traceparent,
      "no-store",
      "live-origin",
    );
  }

  if (resp.status === 404) {
    const check = await isStructuredAppErrorJson(resp);
    if (isHealthProbe && !check.isAppError) {
      await recordBillingPaused(env, 404);
      return fallbackFactory("billing-paused-403");
    }
    return withTraceAndCacheHeaders(
      new Response(check.bodyText, {
        status: 404,
        statusText: resp.statusText,
        headers: resp.headers,
      }),
      traceparent,
      "no-store",
      "live-origin",
    );
  }

  if (isWarmupStatus(resp.status)) {
    await resp.body?.cancel().catch(() => {});
    return triggerWarmup202(env, traceparent, idemKey);
  }

  if (method === "GET" && resp.status >= 500) {
    await resp.body?.cancel().catch(() => {});
    return fallbackFactory("origin-unreachable");
  }

  return withTraceAndCacheHeaders(resp, traceparent, "no-store", "live-origin");
}

const ALLOWED_CHAOS_RPC_METHODS = new Set([
  "RunScenario",
  "GetRun",
  "ListSpans",
  "VerifyLedger",
]);

const SAFE_CHAOS_RUN_KEY_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function isSafeChaosRunKeySegment(rawSegment: string): boolean {
  if (!SAFE_CHAOS_RUN_KEY_RE.test(rawSegment)) {
    return false;
  }
  try {
    const decoded = decodeURIComponent(rawSegment);
    return SAFE_CHAOS_RUN_KEY_RE.test(decoded);
  } catch {
    return false;
  }
}

function matchAllowedChaosMethods(pathname: string): readonly string[] | null {
  switch (pathname) {
    case "/healthz":
    case "/api/healthz":
    case "/api/readyz":
    case "/api/spans":
    case "/api/ledger":
    case "/api/snapshot":
    case "/api/ledger/verify":
    case "/api/analytics/chdb":
      return ["GET", "HEAD"];
    case "/api/chaos/run":
    case "/api/webhooks/stripe-test":
    case "/api/evals/rlvr":
      return ["POST"];
    default:
      break;
  }
  if (pathname.startsWith("/api/chaos/runs/")) {
    const rawKey = pathname.slice("/api/chaos/runs/".length);
    if (!rawKey.includes("/") && isSafeChaosRunKeySegment(rawKey)) {
      return ["GET", "HEAD"];
    }
    return null;
  }
  if (pathname.startsWith("/actguard.v1.ChaosService/")) {
    const rpcMethod = pathname.slice("/actguard.v1.ChaosService/".length);
    return ALLOWED_CHAOS_RPC_METHODS.has(rpcMethod) ? ["POST"] : null;
  }
  return null;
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

  if (
    pathname !== "/healthz" &&
    !pathname.startsWith("/api/") &&
    !pathname.startsWith("/actguard.v1.ChaosService/")
  ) {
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

  const allowedMethods = matchAllowedChaosMethods(pathname);
  if (!allowedMethods) {
    return {
      response: jsonError(
        404,
        "NOT_FOUND",
        "not_found",
        `Unsupported edge API route: ${request.method} ${pathname}`,
        initialTrace.traceparent,
      ),
      isApiOrHealth: true,
    };
  }
  if (!allowedMethods.includes(request.method)) {
    return {
      response: jsonError(
        405,
        "METHOD_NOT_ALLOWED",
        "invalid_argument",
        `Method ${request.method} not allowed for ${pathname}`,
        initialTrace.traceparent,
        { Allow: allowedMethods.join(", ") },
      ),
      isApiOrHealth: true,
    };
  }

  const isGetOrHead = request.method === "GET" || request.method === "HEAD";

  const apiResult = async (): Promise<Response> => {
    // 1. Health & Ready probes (exempt from rate limits)
    if (isGetOrHead && (pathname === "/healthz" || pathname === "/api/healthz")) {
      const fb = await checkEdgeFallbackState(env);
      if (fb.forceFallback) {
        return fallbackJsonResponse(
          { status: "ok", mode: "offline-simulator", fallback_reason: fb.reason },
          initialTrace.traceparent,
          fb.reason ?? "kv-force",
          "offline-simulator",
        );
      }
      const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
      if (!engineBase) {
        return unconfiguredOriginResponse(initialTrace.traceparent);
      }
      return handleProxiedOrFallback(
        `${engineBase}/readyz`,
        "GET",
        initialTrace.traceparent,
        env,
        "idem-edge-healthz",
        (reason) =>
          fallbackJsonResponse(
            { status: "ok", mode: "offline-simulator", fallback_reason: reason },
            initialTrace.traceparent,
            reason,
            "offline-simulator",
          ),
        undefined,
        undefined,
        true,
      );
    }

    if (isGetOrHead && pathname === "/api/readyz") {
      const fb = await checkEdgeFallbackState(env);
      if (fb.forceFallback) {
        return fallbackJsonResponse(
          { ready: true, wake_state: "ready", mode: "offline-simulator" },
          initialTrace.traceparent,
          fb.reason ?? "kv-force",
          "offline-simulator",
        );
      }
      if (!resolveEngineBaseUrl(env.ENGINE_BASE_URL)) {
        return unconfiguredOriginResponse(initialTrace.traceparent);
      }
      const gateStub = getGlobalGateStub(env);
      const gateResp = await gateStub.fetch("https://gate.internal/gate/readyz", {
        method: "GET",
        headers: { traceparent: initialTrace.traceparent },
      });
      if (gateResp.status === 200) {
        const clone = gateResp.clone();
        const body = (await clone.json().catch(() => ({}))) as {
          billing_paused?: boolean;
          reason?: string;
        };
        if (body.billing_paused) {
          await gateResp.body?.cancel().catch(() => {});
          return fallbackJsonResponse(
            { ready: true, wake_state: "ready", mode: "offline-simulator" },
            initialTrace.traceparent,
            "billing-paused-403",
            "offline-simulator",
          );
        }
      }
      return withTraceAndCacheHeaders(
        gateResp,
        initialTrace.traceparent,
        undefined,
        gateResp.status === 202 ? "warming-up" : "live-origin",
      );
    }

    // 2. Cached Neon HTTP / Upstream read endpoints (0 Render wakes when NEON_HTTP_URL is set)
    if (isGetOrHead && pathname === "/api/spans") {
      return handleCachedReadRoute(request, env, ctx, initialTrace.traceparent, "spans");
    }

    if (isGetOrHead && pathname === "/api/ledger") {
      return handleCachedReadRoute(request, env, ctx, initialTrace.traceparent, "ledger");
    }

    if (isGetOrHead && pathname === "/api/snapshot") {
      return handleSnapshotRoute(request, env, ctx, initialTrace.traceparent);
    }

    if (isGetOrHead && pathname === "/api/ledger/verify") {
      const readAllowed = await checkReadRateLimit(request, env);
      if (!readAllowed) {
        return jsonError(
          429,
          "READ_RATE_LIMITED",
          "resource_exhausted",
          "Per-IP read rate limit exceeded (60 requests per 60s)",
          initialTrace.traceparent,
          { "retry-after": "60" },
        );
      }

      const fb = await checkEdgeFallbackState(env);
      if (fb.forceFallback && fb.reason !== "origin-unreachable") {
        return fallbackJsonResponse(
          {
            schema: "veriledger.v1",
            total_events: 1,
            chain_intact: true,
            head_hash: GENESIS_HASH,
            broken_at_seq: null,
          },
          initialTrace.traceparent,
          fb.reason ?? "kv-force",
          "offline-simulator",
        );
      }

      const neonConfig = resolveNeonHttpConfig(env);
      let neonFailed = false;
      if (neonConfig) {
        if (fb.neonCapped || !(await checkNeonHitAllowed(env))) {
          return fallbackJsonResponse(
            {
              schema: "veriledger.v1",
              total_events: 1,
              chain_intact: true,
              head_hash: GENESIS_HASH,
              broken_at_seq: null,
            },
            initialTrace.traceparent,
            "neon-awake-cap",
            "offline-simulator",
          );
        }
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
            "live-origin",
          );
        } catch {
          neonFailed = true;
        }
      }

      if (fb.forceFallback && fb.reason === "origin-unreachable") {
        return fallbackJsonResponse(
          {
            schema: "veriledger.v1",
            total_events: 1,
            chain_intact: true,
            head_hash: GENESIS_HASH,
            broken_at_seq: null,
          },
          initialTrace.traceparent,
          "origin-unreachable",
          "offline-simulator",
        );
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
      return handleProxiedOrFallback(
        `${engineBase}/v1/ledger/verify`,
        "GET",
        initialTrace.traceparent,
        env,
        "idem-edge-verify",
        (reason) =>
          fallbackJsonResponse(
            {
              schema: "veriledger.v1",
              total_events: 1,
              chain_intact: true,
              head_hash: GENESIS_HASH,
              broken_at_seq: null,
            },
            initialTrace.traceparent,
            reason,
            "offline-simulator",
          ),
      );
    }

    // 2b. Pinned chDB analytics route: GET /api/analytics/chdb -> /v1/analytics/chdb
    if (isGetOrHead && pathname === "/api/analytics/chdb") {
      const readAllowed = await checkReadRateLimit(request, env);
      if (!readAllowed) {
        return jsonError(
          429,
          "READ_RATE_LIMITED",
          "resource_exhausted",
          "Per-IP read rate limit exceeded (60 requests per 60s)",
          initialTrace.traceparent,
          { "retry-after": "60" },
        );
      }

      const qParam = (url.searchParams.get("query") ?? "Q1").trim();
      if (!ALLOWED_ANALYTICS_QUERIES.has(qParam)) {
        return jsonError(
          400,
          "INVALID_CHDB_QUERY",
          "invalid_argument",
          "query must be one of Q1, Q2, Q3, Q4",
          initialTrace.traceparent,
        );
      }
      const queryId = qParam as AnalyticsQueryId;
      const serviceName = url.searchParams.get("service_name") ?? undefined;

      const fb = await checkEdgeFallbackState(env);
      if (fb.forceFallback) {
        return fallbackJsonResponse(
          simulateAnalyticsChdb(queryId, serviceName),
          initialTrace.traceparent,
          fb.reason ?? "kv-force",
          "edge-fallback",
        );
      }

      const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
      if (!engineBase) {
        return unconfiguredOriginResponse(initialTrace.traceparent);
      }

      return handleProxiedOrFallback(
        `${engineBase}/v1/analytics/chdb${url.search}`,
        "GET",
        initialTrace.traceparent,
        env,
        "idem-edge-chdb",
        (reason) =>
          fallbackJsonResponse(
            simulateAnalyticsChdb(queryId, serviceName),
            initialTrace.traceparent,
            reason,
            "edge-fallback",
          ),
      );
    }

    // 3. Poll endpoint: GET /api/chaos/runs/{idempotency_key} (exempt from rate limit)
    if (isGetOrHead && pathname.startsWith("/api/chaos/runs/")) {
      let idempotencyKey = "";
      try {
        idempotencyKey = decodeURIComponent(
          pathname.slice("/api/chaos/runs/".length),
        );
      } catch {
        return jsonError(
          400,
          "INVALID_IDEMPOTENCY_KEY",
          "invalid_argument",
          "Malformed idempotency_key path segment",
          initialTrace.traceparent,
        );
      }
      if (!idempotencyKey || idempotencyKey.includes("/")) {
        return jsonError(
          400,
          "INVALID_IDEMPOTENCY_KEY",
          "invalid_argument",
          "Invalid idempotency_key path segment",
          initialTrace.traceparent,
        );
      }

      const fb = await checkEdgeFallbackState(env);
      if (fb.forceFallback) {
        return fallbackJsonResponse(
          {
            schema: "actguard.v1",
            idempotency_key: idempotencyKey,
            status: "completed",
            verdict: "PASS",
            mode: "offline-simulator",
          },
          initialTrace.traceparent,
          fb.reason ?? "kv-force",
          "offline-simulator",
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
        return withTraceAndCacheHeaders(statusResp, initialTrace.traceparent, undefined, "warming-up");
      }

      return handleProxiedOrFallback(
        `${engineBase}/v1/chaos/runs/${encodeURIComponent(idempotencyKey)}`,
        "GET",
        initialTrace.traceparent,
        env,
        idempotencyKey,
        (reason) =>
          fallbackJsonResponse(
            {
              schema: "actguard.v1",
              idempotency_key: idempotencyKey,
              status: "completed",
              verdict: "PASS",
              mode: "offline-simulator",
            },
            initialTrace.traceparent,
            reason,
            "offline-simulator",
          ),
      );
    }

    // 4. Mutating routes
    const isChaosRun = request.method === "POST" && pathname === "/api/chaos/run";
    const isStripeWebhook =
      request.method === "POST" && pathname === "/api/webhooks/stripe-test";
    const isConnectRpc =
      request.method === "POST" && pathname.startsWith("/actguard.v1.ChaosService/");
    const isRlvrEval = request.method === "POST" && pathname === "/api/evals/rlvr";

    if (isChaosRun || isStripeWebhook || isConnectRpc || isRlvrEval) {
      if (!isStripeWebhook) {
        const originErr = validateSameOriginGuard(request, initialTrace.traceparent);
        if (originErr) {
          return originErr;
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

      if (isStripeWebhook) {
        // Verify Stripe HMAC BEFORE CHAOS_RATE_LIMITER so unsigned floods cannot exhaust RL_IP
        const sigErr = await verifyStripeTestWebhookSignature(
          bodyRead.text,
          request.headers.get("stripe-signature"),
          env.STRIPE_TEST_WEBHOOK_SECRET,
          initialTrace.traceparent,
        );
        if (sigErr) {
          return sigErr;
        }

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
      }

      const connectMethod = isConnectRpc
        ? pathname.slice("/actguard.v1.ChaosService/".length)
        : "";
      const requirePresetId =
        isChaosRun || (isConnectRpc && connectMethod === "RunScenario");

      const validated = parseAndValidatePresetBody(
        bodyRead.text,
        initialTrace.traceparent,
        requirePresetId,
      );
      if (!validated.ok) {
        return validated.response;
      }
      const parsedBody = validated.body;

      if (isRlvrEval && typeof parsedBody.preset_id !== "string") {
        return jsonError(
          400,
          "MISSING_PRESET_ID",
          "invalid_argument",
          "preset_id string is required for RLVR eval",
          initialTrace.traceparent,
        );
      }

      const effectiveTrace = resolveTraceContext(
        request.headers.get("traceparent") ??
          (typeof parsedBody.traceparent === "string" ? parsedBody.traceparent : null),
      );

      const idemKey =
        typeof parsedBody.idempotency_key === "string"
          ? parsedBody.idempotency_key
          : undefined;

      const buildFallbackMutation = (reason: FallbackReason): Response => {
        if (isRlvrEval) {
          return fallbackJsonResponse(
            simulateRlvrEval(
              String(parsedBody.preset_id ?? "preset-http-500-burst"),
              parsedBody.cases,
              parsedBody.seed,
            ),
            effectiveTrace.traceparent,
            reason,
            "edge-fallback",
          );
        }
        if (isStripeWebhook) {
          return fallbackJsonResponse(
            { schema: "actguard.v1", status: "completed", idempotent_replay: false, mode: "offline-simulator" },
            effectiveTrace.traceparent,
            reason,
            "offline-simulator",
          );
        }
        return fallbackJsonResponse(
          simulateOfflineChaosRun(
            String(parsedBody.preset_id ?? "preset-http-500-burst"),
            idemKey,
          ),
          effectiveTrace.traceparent,
          reason,
          "offline-simulator",
        );
      };

      const fb = await checkEdgeFallbackState(env);
      if (fb.forceFallback) {
        return buildFallbackMutation(fb.reason ?? "kv-force");
      }

      // Guard non-loopback/non-IP origin BEFORE waking GlobalGateDO or calling fetch()
      const engineBase = resolveEngineBaseUrl(env.ENGINE_BASE_URL);
      if (!engineBase) {
        return unconfiguredOriginResponse(effectiveTrace.traceparent);
      }

      // GlobalGateDO: 30/60s global cap + 300/UTC-day write quota + single-flight wake latch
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
        return withTraceAndCacheHeaders(
          gateResp,
          effectiveTrace.traceparent,
          undefined,
          gateResp.status === 202 ? "warming-up" : undefined,
        );
      }

      const gateData = (await gateResp.json()) as {
        allowed?: boolean;
        billing_paused?: boolean;
        reason?: string;
      };
      if (gateData.allowed === false) {
        const fbReason: FallbackReason = gateData.billing_paused
          ? "billing-paused-403"
          : "daily-write-cap";
        return buildFallbackMutation(fbReason);
      }

      const upstreamPath = isChaosRun
        ? "/v1/chaos/run"
        : isStripeWebhook
          ? "/v1/webhooks/stripe-test"
          : isRlvrEval
            ? "/v1/evals/rlvr"
            : `/actguard.v1.ChaosService/${connectMethod}`;

      const extraHeaders: Record<string, string> = {};
      if (isStripeWebhook) {
        const sig = request.headers.get("stripe-signature");
        if (sig) {
          extraHeaders["stripe-signature"] = sig;
        }
      }

      const finalResp = await handleProxiedOrFallback(
        `${engineBase}${upstreamPath}`,
        "POST",
        effectiveTrace.traceparent,
        env,
        idemKey ?? "idem-edge-mut",
        buildFallbackMutation,
        bodyRead.bytes,
        extraHeaders,
      );

      const span = buildEdgeSpan(
        isStripeWebhook ? "edge.webhook.verify" : "edge.ingress",
        effectiveTrace.traceId,
        effectiveTrace.parentSpanId,
        request.method,
        pathname,
        finalResp.status,
        request.headers,
        startMs,
      );
      emitEdgeSpanIfConfigured(span, env, ctx);

      return finalResp;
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
    const secured = applySecurityHeaders(response, isApiOrHealth);
    if (request.method === "HEAD") {
      await secured.body?.cancel().catch(() => {});
      return new Response(null, {
        status: secured.status,
        statusText: secured.statusText,
        headers: secured.headers,
      });
    }
    return secured;
  },

  async scheduled(
    _controller: ScheduledController,
    env: EdgeEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(runKafkaHeartbeat(env));
  },
} satisfies ExportedHandler<EdgeEnv>;
