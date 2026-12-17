import { GlobalGateDO } from "./global-gate-do";
import {
  generateSpanId,
  jsonError,
  MAX_BODY_BYTES,
  parseAndValidatePresetBody,
  readBoundedBody,
  redactHeaders,
  resolveTraceContext,
  validateJsonContentType,
  validateSameOriginGuard,
  verifyStripeTestWebhookSignature,
} from "./guards";
import { runKafkaHeartbeat, type KafkaHeartbeatEnv } from "./kafka-heartbeat";

export { GlobalGateDO };

export interface EdgeEnv extends KafkaHeartbeatEnv {
  ASSETS?: Fetcher;
  CHAOS_RATE_LIMITER: RateLimit;
  GLOBAL_GATE: DurableObjectNamespace;
  ENGINE_BASE_URL?: string;
  ORIGIN_SECRET?: string;
  STRIPE_TEST_WEBHOOK_SECRET?: string;
  NEON_HTTP_URL?: string;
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

const READ_CACHE_CONTROL = "public, max-age=15, stale-while-revalidate=60";

export function applySecurityHeaders(
  response: Response,
  isApiOrHealth: boolean,
): Response {
  const headers = new Headers(response.headers);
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
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; connect-src 'self'",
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

function getEngineBaseUrl(env: EdgeEnv): string {
  return (env.ENGINE_BASE_URL ?? "http://127.0.0.1:8000").replace(/\/+$/, "");
}

function getGlobalGateStub(env: EdgeEnv): DurableObjectStub {
  const id = env.GLOBAL_GATE.idFromName("global-chaos-gate");
  return env.GLOBAL_GATE.get(id);
}

export function resolveOtlpTracesUrl(rawEndpoint: string | undefined): string | null {
  const trimmed = rawEndpoint?.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return null;
  }
  return trimmed.endsWith("/v1/traces") ? trimmed : `${trimmed}/v1/traces`;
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

async function queryNeonHttp(
  neonHttpUrl: string,
  query: string,
  params: unknown[],
): Promise<Record<string, unknown>[]> {
  const resp = await fetch(neonHttpUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, params }),
  });
  if (!resp.ok) {
    throw new Error(`Neon HTTP query failed with status ${resp.status}`);
  }
  const data = (await resp.json()) as { rows?: Record<string, unknown>[] };
  return Array.isArray(data.rows) ? data.rows : [];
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

  let upstreamResp: Response;

  if (env.NEON_HTTP_URL?.trim()) {
    try {
      const neonUrl = env.NEON_HTTP_URL.trim();
      const rawLimit = Number(url.searchParams.get("limit") ?? (kind === "spans" ? 100 : 50));
      const limit = Number.isInteger(rawLimit)
        ? Math.min(200, Math.max(1, rawLimit))
        : kind === "spans"
          ? 100
          : 50;

      if (kind === "spans") {
        const traceFilter = url.searchParams.get("trace_id")?.trim() ?? "";
        const rows = traceFilter
          ? await queryNeonHttp(
              neonUrl,
              "SELECT seq_id::text AS seq_id, trace_id, span_id, parent_span_id, service_name, name, status_code, start_time_ns::text AS start_time_ns, duration_ns::text AS duration_ns, attributes FROM otel_spans WHERE trace_id = $1 ORDER BY start_time_ns ASC, seq_id ASC LIMIT $2",
              [traceFilter, limit],
            )
          : await queryNeonHttp(
              neonUrl,
              "SELECT seq_id::text AS seq_id, trace_id, span_id, parent_span_id, service_name, name, status_code, start_time_ns::text AS start_time_ns, duration_ns::text AS duration_ns, attributes FROM otel_spans ORDER BY seq_id DESC LIMIT $1",
              [limit],
            );
        const countRows = await queryNeonHttp(
          neonUrl,
          "SELECT COUNT(*)::int AS total FROM otel_spans",
          [],
        );
        const totalInRing = Number(countRows[0]?.total ?? rows.length);
        upstreamResp = new Response(
          JSON.stringify({
            schema: "actguard.v1",
            total_in_ring: totalInRing,
            ring_max: 5000,
            spans: rows,
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": READ_CACHE_CONTROL,
            },
          },
        );
      } else {
        const descRows = await queryNeonHttp(
          neonUrl,
          "SELECT seq, run_id, preset_id, idempotency_key, trace_id, verdict, prev_hash, event_hash, created_at FROM veriledger_events ORDER BY seq DESC LIMIT $1",
          [limit],
        );
        const countRows = await queryNeonHttp(
          neonUrl,
          "SELECT COUNT(*)::int AS total FROM veriledger_events",
          [],
        );
        const orderedEvents = [...descRows].reverse();
        const totalEvents = Number(countRows[0]?.total ?? orderedEvents.length);
        const genesisHash = `sha256:${"0".repeat(64)}`;
        const headHash =
          orderedEvents.length > 0
            ? String(orderedEvents[orderedEvents.length - 1]?.event_hash ?? genesisHash)
            : genesisHash;
        upstreamResp = new Response(
          JSON.stringify({
            schema: "veriledger.v1",
            total_events: totalEvents,
            chain_intact: true,
            head_hash: headHash,
            events: orderedEvents,
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": READ_CACHE_CONTROL,
            },
          },
        );
      }
    } catch {
      return jsonError(
        502,
        "NEON_HTTP_ERROR",
        "internal",
        "Failed to query Neon HTTP read endpoint",
        traceparent,
      );
    }
  } else {
    const upstreamPath = kind === "spans" ? "/v1/spans" : "/v1/ledger";
    const upstreamUrl = `${getEngineBaseUrl(env)}${upstreamPath}${url.search}`;
    const headers = new Headers({
      accept: "application/json",
      traceparent,
    });
    if (env.ORIGIN_SECRET) {
      headers.set("x-origin-secret", env.ORIGIN_SECRET);
    }
    try {
      upstreamResp = await fetch(upstreamUrl, { method: "GET", headers });
    } catch {
      return jsonError(
        502,
        "UPSTREAM_UNREACHABLE",
        "internal",
        "Upstream chaos-engine is unreachable",
        traceparent,
      );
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
      try {
        const resp = await fetch(`${getEngineBaseUrl(env)}/healthz`, {
          method: "GET",
          headers: { accept: "application/json", traceparent: initialTrace.traceparent },
        });
        return withTraceAndCacheHeaders(resp, initialTrace.traceparent);
      } catch {
        return jsonError(
          503,
          "UPSTREAM_UNHEALTHY",
          "internal",
          "Chaos engine health check failed",
          initialTrace.traceparent,
        );
      }
    }

    if (request.method === "GET" && pathname === "/api/readyz") {
      const gateStub = getGlobalGateStub(env);
      const gateResp = await gateStub.fetch("https://gate.internal/gate/readyz", {
        method: "GET",
        headers: { traceparent: initialTrace.traceparent },
      });
      return withTraceAndCacheHeaders(gateResp, initialTrace.traceparent);
    }

    // 2. Cached Neon HTTP / Upstream read endpoints
    if (request.method === "GET" && pathname === "/api/spans") {
      return handleCachedReadRoute(request, env, ctx, initialTrace.traceparent, "spans");
    }

    if (request.method === "GET" && pathname === "/api/ledger") {
      return handleCachedReadRoute(request, env, ctx, initialTrace.traceparent, "ledger");
    }

    if (request.method === "GET" && pathname === "/api/ledger/verify") {
      try {
        const resp = await proxyUpstream(
          `${getEngineBaseUrl(env)}/v1/ledger/verify`,
          "GET",
          initialTrace.traceparent,
          env,
        );
        return withTraceAndCacheHeaders(resp, initialTrace.traceparent, "no-store");
      } catch {
        return jsonError(
          502,
          "UPSTREAM_UNREACHABLE",
          "internal",
          "Upstream chaos-engine is unreachable",
          initialTrace.traceparent,
        );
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
          `${getEngineBaseUrl(env)}/v1/chaos/runs/${encodeURIComponent(idempotencyKey)}`,
          "GET",
          initialTrace.traceparent,
          env,
        );
        return withTraceAndCacheHeaders(resp, initialTrace.traceparent, "no-store");
      } catch {
        const wakeResp = await gateStub.fetch("https://gate.internal/gate/mark-waking", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            traceparent: initialTrace.traceparent,
          },
          body: JSON.stringify({ idempotency_key: idempotencyKey }),
        });
        return withTraceAndCacheHeaders(wakeResp, initialTrace.traceparent);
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
          `${getEngineBaseUrl(env)}${upstreamPath}`,
          "POST",
          effectiveTrace.traceparent,
          env,
          bodyRead.bytes,
          extraHeaders,
        );
      } catch {
        const wakeResp = await gateStub.fetch("https://gate.internal/gate/mark-waking", {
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
        return withTraceAndCacheHeaders(wakeResp, effectiveTrace.traceparent);
      }

      if (
        upstreamResp.status === 502 ||
        upstreamResp.status === 503 ||
        upstreamResp.status === 504
      ) {
        const wakeResp = await gateStub.fetch("https://gate.internal/gate/mark-waking", {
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
        return withTraceAndCacheHeaders(wakeResp, effectiveTrace.traceparent);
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

  async scheduled(
    _controller: ScheduledController,
    env: EdgeEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(runKafkaHeartbeat(env));
  },
} satisfies ExportedHandler<EdgeEnv>;
