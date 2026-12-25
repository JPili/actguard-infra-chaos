import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, {
  buildEdgeSpan,
  computeCanonicalLedgerHash,
  resetL1CacheForTests,
  resolveNeonHttpConfig,
  resolveOtlpTracesUrl,
} from "../src/index";
import {
  computeStripeTestSignatureHeader,
  isDisallowedWorkerOrigin,
  MAX_BODY_BYTES,
  parseTraceparent,
  redactHeaders,
  resolveEngineBaseUrl,
} from "../src/guards";
import { PRESET_CATALOG } from "../src/presets";
import {
  createTestEdgeEnv,
  installMockDefaultCache,
  MockExecutionContext,
} from "./shims";

function makeChaosRequest(
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
  url = "https://actguard.example.com/api/chaos/run",
): Request {
  const merged = new Headers({
    "content-type": "application/json",
    "sec-fetch-site": "same-origin",
    "cf-connecting-ip": "203.0.113.10",
    ...headers,
  });
  return new Request(url, {
    method: "POST",
    headers: merged,
    body,
    // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
    duplex: body instanceof ReadableStream ? "half" : undefined,
  });
}

describe("ActGuard Edge Gateway", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetL1CacheForTests();
    installMockDefaultCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("enforces preset allowlist before calling upstream", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env } = createTestEdgeEnv();
    const ctx = new MockExecutionContext();

    const badResp = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-unknown-evil",
          idempotency_key: "idem-12345678",
        }),
      ),
      env,
      ctx,
    );

    expect(badResp.status).toBe(400);
    const badJson = (await badResp.json()) as { error_code: string; schema: string };
    expect(badJson.schema).toBe("actguard.v1");
    expect(badJson.error_code).toBe("UNKNOWN_PRESET");
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(PRESET_CATALOG.map((p) => p.preset_id)).toEqual([
      "preset-http-500-burst",
      "preset-cold-start-202",
      "preset-duplicate-webhook",
      "preset-timeout-circuit",
      "preset-tamper-reject",
    ]);
  });

  it("enforces 6/60s per-IP rate limit on mutations while keeping polls/reads exempt", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      if (u.includes("/v1/chaos/runs/")) {
        return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ schema: "actguard.v1", status: "completed" }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const { env } = createTestEdgeEnv();
    const ctx = new MockExecutionContext();

    for (let i = 1; i <= 6; i++) {
      const resp = await worker.fetch(
        makeChaosRequest(
          JSON.stringify({
            preset_id: "preset-http-500-burst",
            idempotency_key: `idem-ip-test-${i}`,
          }),
          { "cf-connecting-ip": "198.51.100.7" },
        ),
        env,
        ctx,
      );
      expect(resp.status).toBe(200);
    }

    const blocked = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-http-500-burst",
          idempotency_key: "idem-ip-test-7",
        }),
        { "cf-connecting-ip": "198.51.100.7" },
      ),
      env,
      ctx,
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    const blockedJson = (await blocked.json()) as { error_code: string };
    expect(blockedJson.error_code).toBe("IP_RATE_LIMITED");

    // Different IP still allowed
    const otherIp = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-http-500-burst",
          idempotency_key: "idem-ip-test-other",
        }),
        { "cf-connecting-ip": "198.51.100.8" },
      ),
      env,
      ctx,
    );
    expect(otherIp.status).toBe(200);

    // Poll & readyz routes from exhausted IP remain exempt from 6/60s/IP cap
    const pollResp = await worker.fetch(
      new Request("https://actguard.example.com/api/chaos/runs/idem-ip-test-1", {
        method: "GET",
        headers: { "cf-connecting-ip": "198.51.100.7" },
      }),
      env,
      ctx,
    );
    expect(pollResp.status).toBe(200);

    const readyResp = await worker.fetch(
      new Request("https://actguard.example.com/api/readyz", {
        method: "GET",
        headers: { "cf-connecting-ip": "198.51.100.7" },
      }),
      env,
      ctx,
    );
    expect(readyResp.status).toBe(200);
  });

  it("enforces 30/60s global cap in SQLite GlobalGateDO", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ schema: "actguard.v1", status: "completed" }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const { env } = createTestEdgeEnv();
    const ctx = new MockExecutionContext();

    // Spread 30 requests across 6 distinct IPs (5 per IP < 6/IP limit)
    for (let i = 0; i < 30; i++) {
      const ip = `203.0.113.${10 + Math.floor(i / 5)}`;
      const resp = await worker.fetch(
        makeChaosRequest(
          JSON.stringify({
            preset_id: "preset-http-500-burst",
            idempotency_key: `idem-global-${String(i).padStart(4, "0")}`,
          }),
          { "cf-connecting-ip": ip },
        ),
        env,
        ctx,
      );
      expect(resp.status).toBe(200);
    }

    // 31st request from a brand new IP must trip GlobalGateDO 30/60s cap
    const capped = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-http-500-burst",
          idempotency_key: "idem-global-0031",
        }),
        { "cf-connecting-ip": "203.0.113.250" },
      ),
      env,
      ctx,
    );
    expect(capped.status).toBe(429);
    expect(capped.headers.get("retry-after")).toBe("60");
    const cappedJson = (await capped.json()) as {
      error_code: string;
      limit: number;
      window_s: number;
    };
    expect(cappedJson.error_code).toBe("GLOBAL_RATE_CAP");
    expect(cappedJson.limit).toBe(30);
    expect(cappedJson.window_s).toBe(60);
  });

  it("uses single-flight wake latch on cold start, returns 202 edge_wake, and intercepts run polls", async () => {
    let upstreamReady = false;
    let readyzCount = 0;
    let deployHookCount = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u === "https://api.render.com/deploy/srv-demo?key=test") {
        deployHookCount += 1;
        return new Response("ok", { status: 200 });
      }
      if (u.endsWith("/readyz")) {
        readyzCount += 1;
        if (!upstreamReady) {
          return new Response(JSON.stringify({ ready: false }), { status: 503 });
        }
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      if (u.endsWith("/v1/chaos/run")) {
        return new Response(
          JSON.stringify({
            status: "warming_up",
            phase: "engine_warmup",
            retry_after_ms: 3000,
            attempt: 1,
            trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
            idempotency_key: "idem-wake-0001",
          }),
          {
            status: 202,
            headers: {
              "content-type": "application/json",
              "retry-after": "3",
            },
          },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { env, doCtx } = createTestEdgeEnv({
      RENDER_DEPLOY_HOOK_URL: "https://api.render.com/deploy/srv-demo?key=test",
    });
    const ctx = new MockExecutionContext();

    // 5 concurrent cold-start requests -> only 1 wake probe & 1 deploy hook!
    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        worker.fetch(
          makeChaosRequest(
            JSON.stringify({
              preset_id: "preset-cold-start-202",
              idempotency_key: `idem-wake-000${n}`,
            }),
            { "cf-connecting-ip": `198.51.100.${n}` },
          ),
          env,
          ctx,
        ),
      ),
    );
    await doCtx.flush();

    expect(readyzCount).toBe(1);
    expect(deployHookCount).toBe(1);
    for (const r of responses) {
      expect(r.status).toBe(202);
      expect(r.headers.get("retry-after")).toBe("3");
      expect(r.headers.get("cache-control")).toBe("no-store");
      const body = (await r.json()) as {
        status: string;
        phase: string;
        retry_after_ms: number;
      };
      expect(body.status).toBe("warming_up");
      expect(body.phase).toBe("edge_wake");
      expect(body.retry_after_ms).toBe(3000);
    }

    // While wake_state === "waking", polling GET /api/chaos/runs/{key} must return 202 (never 404)
    const interceptedPoll = await worker.fetch(
      new Request("https://actguard.example.com/api/chaos/runs/idem-wake-0001", {
        method: "GET",
      }),
      env,
      ctx,
    );
    expect(interceptedPoll.status).toBe(202);
    const pollBody = (await interceptedPoll.json()) as { phase: string; idempotency_key: string };
    expect(pollBody.phase).toBe("edge_wake");
    expect(pollBody.idempotency_key).toBe("idem-wake-0001");

    // Upstream becomes ready -> /api/readyz returns 200 and clears edge_wake latch
    upstreamReady = true;
    const readyResp = await worker.fetch(
      new Request("https://actguard.example.com/api/readyz", { method: "GET" }),
      env,
      ctx,
    );
    expect(readyResp.status).toBe(200);
    expect(await readyResp.json()).toEqual({ ready: true, wake_state: "ready" });

    // Next POST passes through to upstream (which may still return 202 engine_warmup)
    const engineWarmupResp = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-cold-start-202",
          idempotency_key: "idem-wake-0001",
        }),
        { "cf-connecting-ip": "198.51.100.99" },
      ),
      env,
      ctx,
    );
    expect(engineWarmupResp.status).toBe(202);
    const engineBody = (await engineWarmupResp.json()) as { phase: string };
    expect(engineBody.phase).toBe("engine_warmup");
  });

  it("rejects non-JSON Content-Type with 415 and enforces 16 KB body cap before JSON.parse", async () => {
    const { env } = createTestEdgeEnv();
    const ctx = new MockExecutionContext();

    const wrongType = await worker.fetch(
      makeChaosRequest("preset_id=preset-http-500-burst", {
        "content-type": "text/plain",
      }),
      env,
      ctx,
    );
    expect(wrongType.status).toBe(415);

    // Oversized Content-Length header rejected immediately
    const bigHeaderReq = makeChaosRequest(
      JSON.stringify({ preset_id: "preset-http-500-burst", idempotency_key: "idem-12345678" }),
      { "content-length": String(MAX_BODY_BYTES + 1) },
    );
    const tooBigByHeader = await worker.fetch(bigHeaderReq, env, ctx);
    expect(tooBigByHeader.status).toBe(413);

    // Streaming malformed body > 16 KB without Content-Length rejected as 413 (not 400 JSON parse error)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(9000).fill(120)); // invalid JSON bytes
        controller.enqueue(new Uint8Array(8000).fill(120));
        controller.close();
      },
    });
    const streamReq = makeChaosRequest(stream, {
      "cf-connecting-ip": "203.0.113.44",
    });
    const tooBigByStream = await worker.fetch(streamReq, env, ctx);
    expect(tooBigByStream.status).toBe(413);

    // Exact 16,384-byte valid JSON payload is accepted (boundary check)
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ schema: "actguard.v1", status: "completed" }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const basePayload = '{"preset_id":"preset-http-500-burst","idempotency_key":"idem-exact-16kb"}';
    const padSpaces = " ".repeat(MAX_BODY_BYTES - basePayload.length);
    const exact16Kb = `${basePayload}${padSpaces}`;
    expect(new TextEncoder().encode(exact16Kb).byteLength).toBe(MAX_BODY_BYTES);
    const exactResp = await worker.fetch(
      makeChaosRequest(exact16Kb, { "cf-connecting-ip": "203.0.113.45" }),
      env,
      ctx,
    );
    expect(exactResp.status).toBe(200);
  });

  it("supports direct NEON_HTTP_URL read queries for /api/spans and /api/ledger", async () => {
    const neonQueries: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u === "https://neon.internal/sql") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { query: string };
        neonQueries.push(parsed.query);
        if (parsed.query.includes("COUNT(*)") && parsed.query.includes("otel_spans")) {
          return new Response(JSON.stringify({ rows: [{ total: 1 }] }), { status: 200 });
        }
        if (parsed.query.includes("COUNT(*)") && parsed.query.includes("veriledger_events")) {
          return new Response(JSON.stringify({ rows: [{ total: 5 }] }), { status: 200 });
        }
        if (parsed.query.includes("otel_spans")) {
          return new Response(
            JSON.stringify({
              rows: [
                {
                  seq_id: "1",
                  trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
                  span_id: "00f067aa0ba902b7",
                  parent_span_id: "",
                  service_name: "chaos-engine",
                  name: "engine.chaos.run",
                  status_code: "OK",
                  start_time_ns: "1700000000000000000",
                  duration_ns: "4200000",
                  attributes: { "span.kind": "SERVER" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        // Simulate ORDER BY seq DESC LIMIT 2 returning newest 2 rows out of 5 total
        return new Response(
          JSON.stringify({
            rows: [
              {
                seq: 5,
                run_id: "run-005",
                preset_id: "preset-tamper-reject",
                idempotency_key: "idem-neon-005",
                trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
                verdict: "PASS",
                prev_hash: "sha256:" + "d".repeat(64),
                event_hash: "sha256:" + "e".repeat(64),
                created_at: "2026-12-16T23:05:00Z",
              },
              {
                seq: 4,
                run_id: "run-004",
                preset_id: "preset-timeout-circuit",
                idempotency_key: "idem-neon-004",
                trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
                verdict: "PASS",
                prev_hash: "sha256:" + "c".repeat(64),
                event_hash: "sha256:" + "d".repeat(64),
                created_at: "2026-12-16T23:04:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const { env } = createTestEdgeEnv({ NEON_HTTP_URL: "https://neon.internal/sql" });
    const ctx = new MockExecutionContext();

    const spansResp = await worker.fetch(
      new Request("https://actguard.example.com/api/spans?trace_id=4bf92f3577b34da6a3ce929d0e0e4736"),
      env,
      ctx,
    );
    expect(spansResp.status).toBe(200);
    expect(spansResp.headers.get("cache-control")).toBe(
      "public, max-age=15, stale-while-revalidate=60",
    );
    const spansJson = (await spansResp.json()) as {
      schema: string;
      total_in_ring: number;
      ring_max: number;
      spans: unknown[];
    };
    expect(spansJson.schema).toBe("actguard.v1");
    expect(spansJson.total_in_ring).toBe(1);
    expect(spansJson.ring_max).toBe(5000);
    expect(spansJson.spans).toHaveLength(1);
    expect(neonQueries.some((q) => q.includes("seq_id::text AS seq_id"))).toBe(true);
    expect(neonQueries.some((q) => q.includes("start_time_ns::text AS start_time_ns"))).toBe(true);
    expect(spansResp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(spansResp.headers.get("x-frame-options")).toBe("DENY");
    expect(spansResp.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(spansResp.headers.get("strict-transport-security")).toContain("max-age=63072000");

    const ledgerResp = await worker.fetch(
      new Request("https://actguard.example.com/api/ledger?limit=2"),
      env,
      ctx,
    );
    expect(ledgerResp.status).toBe(200);
    const ledgerJson = (await ledgerResp.json()) as {
      schema: string;
      total_events: number;
      chain_intact: boolean;
      head_hash: string;
      events: Array<{ seq: number; event_hash: string }>;
    };
    expect(ledgerJson.schema).toBe("veriledger.v1");
    expect(ledgerJson.total_events).toBe(5);
    expect(ledgerJson.chain_intact).toBe(true);
    expect(ledgerJson.head_hash).toBe("sha256:" + "e".repeat(64));
    expect(ledgerJson.events.map((e) => e.seq)).toEqual([4, 5]);
    expect(neonQueries.some((q) => q.includes("ORDER BY seq DESC LIMIT $1"))).toBe(true);
    expect(neonQueries.length).toBe(4);
  });

  it("normalizes OTEL_EXPORTER_OTLP_ENDPOINT with /v1/traces suffix when exporting edge spans", async () => {
    expect(resolveOtlpTracesUrl(undefined)).toBeNull();
    expect(resolveOtlpTracesUrl("  ")).toBeNull();
    expect(resolveOtlpTracesUrl("http://otel-collector:4318")).toBe(
      "http://otel-collector:4318/v1/traces",
    );
    expect(resolveOtlpTracesUrl("http://otel-collector:4318/")).toBe(
      "http://otel-collector:4318/v1/traces",
    );
    expect(resolveOtlpTracesUrl("http://otel-collector:4318/v1/traces")).toBe(
      "http://otel-collector:4318/v1/traces",
    );

    const exportedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.includes("/v1/traces")) {
        exportedUrls.push(u);
        return new Response("{}", { status: 200 });
      }
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ schema: "actguard.v1", status: "completed" }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const { env } = createTestEdgeEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector:4318/",
    });
    const ctx = new MockExecutionContext();

    const resp = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-http-500-burst",
          idempotency_key: "idem-otlp-path-001",
        }),
      ),
      env,
      ctx,
    );
    await ctx.flush();
    expect(resp.status).toBe(200);
    expect(exportedUrls).toEqual(["http://otel-collector:4318/v1/traces"]);
  });

  it("enforces Sec-Fetch-Site / Origin check and injects X-Origin-Secret + traceparent upstream", async () => {
    const capturedHeaders: Record<string, string>[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      const h = new Headers(init?.headers);
      const record: Record<string, string> = {};
      h.forEach((v, k) => {
        record[k] = v;
      });
      capturedHeaders.push(record);
      return new Response(JSON.stringify({ schema: "actguard.v1", status: "completed" }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const { env } = createTestEdgeEnv({ ORIGIN_SECRET: "super-secret-edge-token" });
    const ctx = new MockExecutionContext();

    // cross-site rejected with 403
    const crossSite = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-http-500-burst",
          idempotency_key: "idem-origin-1",
        }),
        { "sec-fetch-site": "cross-site" },
      ),
      env,
      ctx,
    );
    expect(crossSite.status).toBe(403);

    // Mismatched Origin without Sec-Fetch-Site rejected with 403
    const reqBadOrigin = new Request("https://actguard.example.com/api/chaos/run", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.attacker.example",
      },
      body: JSON.stringify({
        preset_id: "preset-http-500-burst",
        idempotency_key: "idem-origin-2",
      }),
    });
    const badOriginResp = await worker.fetch(reqBadOrigin, env, ctx);
    expect(badOriginResp.status).toBe(403);

    // Missing Sec-Fetch-Site and missing Origin rejected with 403
    const reqNoOrigin = new Request("https://actguard.example.com/api/chaos/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        preset_id: "preset-http-500-burst",
        idempotency_key: "idem-origin-missing",
      }),
    });
    expect((await worker.fetch(reqNoOrigin, env, ctx)).status).toBe(403);

    // Sec-Fetch-Site: none allowed + ConnectRPC RunScenario unknown preset rejected with 400
    const badConnectResp = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-bad-connect",
          idempotency_key: "idem-connect-bad",
        }),
        { "sec-fetch-site": "none", "cf-connecting-ip": "203.0.113.78" },
        "https://actguard.example.com/actguard.v1.ChaosService/RunScenario",
      ),
      env,
      ctx,
    );
    expect(badConnectResp.status).toBe(400);

    // Matching Origin without Sec-Fetch-Site succeeds + generates valid traceparent + injects X-Origin-Secret
    const reqGoodOrigin = new Request("https://actguard.example.com/api/chaos/run", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://actguard.example.com",
        "cf-connecting-ip": "203.0.113.77",
      },
      body: JSON.stringify({
        preset_id: "preset-http-500-burst",
        idempotency_key: "idem-origin-3",
      }),
    });
    const goodResp = await worker.fetch(reqGoodOrigin, env, ctx);
    expect(goodResp.status).toBe(200);
    const echoedTraceparent = goodResp.headers.get("traceparent");
    expect(parseTraceparent(echoedTraceparent)).not.toBeNull();
    expect(capturedHeaders.length).toBe(1);
    expect(capturedHeaders[0]?.["x-origin-secret"]).toBe("super-secret-edge-token");
    expect(capturedHeaders[0]?.["traceparent"]).toBe(echoedTraceparent);
  });

  it("redacts sensitive headers in OTel spans and edge span logs", () => {
    const rawHeaders = new Headers({
      Authorization: "Bearer super-secret-jwt",
      Cookie: "session=abc123",
      "Set-Cookie": "sid=xyz; HttpOnly",
      "X-Origin-Secret": "origin-token-999",
      "Stripe-Signature": "t=1700000000,v1=deadbeef",
      "X-API-Key": "ak_live_12345",
      "Content-Type": "application/json",
      "X-Request-Id": "req-42",
    });

    const redacted = redactHeaders(rawHeaders);
    expect(redacted["authorization"]).toBe("[REDACTED]");
    expect(redacted["cookie"]).toBe("[REDACTED]");
    expect(redacted["set-cookie"]).toBe("[REDACTED]");
    expect(redacted["x-origin-secret"]).toBe("[REDACTED]");
    expect(redacted["stripe-signature"]).toBe("[REDACTED]");
    expect(redacted["x-api-key"]).toBe("[REDACTED]");
    expect(redacted["content-type"]).toBe("application/json");
    expect(redacted["x-request-id"]).toBe("req-42");

    const span = buildEdgeSpan(
      "edge.ingress",
      "4bf92f3577b34da6a3ce929d0e0e4736",
      "00f067aa0ba902b7",
      "POST",
      "/api/chaos/run",
      200,
      rawHeaders,
      1_700_000_000_000,
    );
    const serialized = JSON.stringify(span);
    expect(serialized).not.toContain("super-secret-jwt");
    expect(serialized).not.toContain("session=abc123");
    expect(serialized).not.toContain("origin-token-999");
    expect(serialized).not.toContain("deadbeef");
    expect(serialized).not.toContain("ak_live_12345");
    expect(span.attributes["http.request.headers"]["authorization"]).toBe("[REDACTED]");
  });

  it("enforces whsec_test_* only guard and HMAC-SHA256 signature on /api/webhooks/stripe-test", async () => {
    const upstreamUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      upstreamUrls.push(u);
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ schema: "actguard.v1", status: "completed", idempotent_replay: false }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const ctx = new MockExecutionContext();
    const payload = JSON.stringify({
      id: "evt_test_001",
      type: "payment_intent.succeeded",
      idempotency_key: "idem-stripe-001",
    });

    // Rejects live whsec_ secret configuration with 500
    const { env: liveSecretEnv } = createTestEdgeEnv({
      STRIPE_TEST_WEBHOOK_SECRET: "whsec_live_must_never_be_used",
    });
    const liveConfigResp = await worker.fetch(
      new Request("https://actguard.example.com/api/webhooks/stripe-test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "cross-site", // webhooks are exempt from Sec-Fetch-Site
          "stripe-signature": "t=1700000000,v1=" + "a".repeat(64),
        },
        body: payload,
      }),
      liveSecretEnv,
      ctx,
    );
    expect(liveConfigResp.status).toBe(500);

    // Rejects missing/invalid HMAC signatures with 401 BEFORE RL_IP so unsigned floods cannot exhaust RL_IP
    const { env } = createTestEdgeEnv({
      STRIPE_TEST_WEBHOOK_SECRET: "whsec_test_demo_001",
    });
    for (let i = 0; i < 8; i++) {
      const missingSig = await worker.fetch(
        new Request("https://actguard.example.com/api/webhooks/stripe-test", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.222",
          },
          body: payload,
        }),
        env,
        ctx,
      );
      expect(missingSig.status).toBe(401);
    }

    const badSigResp = await worker.fetch(
      new Request("https://actguard.example.com/api/webhooks/stripe-test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.222",
          "stripe-signature": "t=1700000000,v1=" + "b".repeat(64),
        },
        body: payload,
      }),
      env,
      ctx,
    );
    expect(badSigResp.status).toBe(401);

    // Accepts valid whsec_test_* HMAC signature even cross-site from same IP (RL_IP was not exhausted)
    const validSig = await computeStripeTestSignatureHeader(
      payload,
      "whsec_test_demo_001",
      1700000000,
    );
    const validResp = await worker.fetch(
      new Request("https://actguard.example.com/api/webhooks/stripe-test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "cross-site",
          "cf-connecting-ip": "198.51.100.222",
          "stripe-signature": validSig,
        },
        body: payload,
      }),
      env,
      ctx,
    );
    expect(validResp.status).toBe(200);
    expect(upstreamUrls.some((u) => u.endsWith("/v1/webhooks/stripe-test"))).toBe(true);
  });

  it("caches Neon /api/spans & /api/ledger reads with 15s TTL / 60s SWR and rewrites routes", async () => {
    let upstreamHits = 0;
    const calledUrls: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      calledUrls.push(u);
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      if (u.endsWith("/healthz")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.includes("/v1/spans")) {
        upstreamHits += 1;
        return new Response(
          JSON.stringify({
            schema: "actguard.v1",
            total_in_ring: 1,
            ring_max: 5000,
            spans: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v1/ledger/verify")) {
        return new Response(
          JSON.stringify({ schema: "veriledger.v1", total_events: 0, chain_intact: true }),
          { status: 200 },
        );
      }
      if (u.includes("/v1/ledger")) {
        return new Response(
          JSON.stringify({
            schema: "veriledger.v1",
            total_events: 0,
            chain_intact: true,
            head_hash: "sha256:" + "0".repeat(64),
            events: [],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/actguard.v1.ChaosService/RunScenario")) {
        return new Response(JSON.stringify({ schema: "actguard.v1", status: "completed" }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { env } = createTestEdgeEnv();
    const ctx = new MockExecutionContext();

    const spans1 = await worker.fetch(
      new Request("https://actguard.example.com/api/spans?limit=50"),
      env,
      ctx,
    );
    await ctx.flush();
    expect(spans1.status).toBe(200);
    expect(spans1.headers.get("cache-control")).toBe(
      "public, max-age=15, stale-while-revalidate=60",
    );

    const spans2 = await worker.fetch(
      new Request("https://actguard.example.com/api/spans?limit=50"),
      env,
      ctx,
    );
    expect(spans2.status).toBe(200);
    expect(upstreamHits).toBe(1); // served from caches.default on 2nd request

    const ledgerResp = await worker.fetch(
      new Request("https://actguard.example.com/api/ledger?limit=25"),
      env,
      ctx,
    );
    expect(ledgerResp.status).toBe(200);
    expect(ledgerResp.headers.get("cache-control")).toBe(
      "public, max-age=15, stale-while-revalidate=60",
    );

    const verifyResp = await worker.fetch(
      new Request("https://actguard.example.com/api/ledger/verify"),
      env,
      ctx,
    );
    expect(verifyResp.status).toBe(200);

    const healthResp = await worker.fetch(
      new Request("https://actguard.example.com/api/healthz"),
      env,
      ctx,
    );
    expect(healthResp.status).toBe(200);

    const connectResp = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-timeout-circuit",
          idempotency_key: "idem-connect-001",
        }),
        {},
        "https://actguard.example.com/actguard.v1.ChaosService/RunScenario",
      ),
      env,
      ctx,
    );
    expect(connectResp.status).toBe(200);

    const assetResp = await worker.fetch(
      new Request("https://actguard.example.com/"),
      env,
      ctx,
    );
    expect(assetResp.status).toBe(200);
    expect(assetResp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(assetResp.headers.get("x-frame-options")).toBe("DENY");
    expect(assetResp.headers.get("referrer-policy")).toBe("no-referrer");
    expect(assetResp.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(assetResp.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await assetResp.text()).toContain("static asset");

    expect(calledUrls.some((u) => u.endsWith("/readyz"))).toBe(true);
    expect(calledUrls.some((u) => u.endsWith("/healthz"))).toBe(false);
    expect(calledUrls.some((u) => u.endsWith("/v1/ledger?limit=25"))).toBe(true);
    expect(calledUrls.some((u) => u.endsWith("/v1/ledger/verify"))).toBe(true);
    expect(calledUrls.some((u) => u.endsWith("/actguard.v1.ChaosService/RunScenario"))).toBe(
      true,
    );
  });

  it("blocks unset, loopback, and raw IP ENGINE_BASE_URL pre-fetch so Cloudflare 1003 is impossible", async () => {
    const disallowed = [
      undefined,
      "",
      "   ",
      "http://127.0.0.1:8000",
      "http://127.0.0.2:8000",
      "http://localhost:8000",
      "http://sub.localhost:8000",
      "http://0.0.0.0:8000",
      "http://[::1]:8000",
      "http://10.0.0.5:8000",
      "http://2130706433:8000",
      "http://0x7f000001:8000",
      "ftp://engine.internal:8000",
    ];
    for (const candidate of disallowed) {
      expect(isDisallowedWorkerOrigin(candidate)).toBe(true);
      expect(resolveEngineBaseUrl(candidate)).toBeNull();
    }
    expect(resolveEngineBaseUrl("https://actguard-engine.onrender.com/")).toBe(
      "https://actguard-engine.onrender.com",
    );

    const fetchSpy = vi.fn(async () => new Response("should never execute", { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env } = createTestEdgeEnv({ ENGINE_BASE_URL: "http://127.0.0.1:8000" });
    const ctx = new MockExecutionContext();

    const getPaths = [
      "/api/healthz",
      "/api/readyz",
      "/api/spans",
      "/api/ledger",
      "/api/ledger/verify",
      "/api/snapshot",
      "/api/chaos/runs/idem-loopback-01",
    ];
    for (const p of getPaths) {
      const resp = await worker.fetch(new Request(`https://actguard.example.com${p}`), env, ctx);
      expect(resp.status).toBe(503);
      const body = (await resp.json()) as { error_code: string; schema: string };
      expect(body.schema).toBe("actguard.v1");
      expect(body.error_code).toBe("UPSTREAM_UNCONFIGURED");
    }

    const postResp = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({
          preset_id: "preset-http-500-burst",
          idempotency_key: "idem-loopback-post",
        }),
      ),
      env,
      ctx,
    );
    expect(postResp.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("serves GET /api/snapshot and GET /api/ledger/verify directly from NEON_HTTP_URL with 0 Render wakes", async () => {
    const genesis = `sha256:${"0".repeat(64)}`;
    const hash1 = await computeCanonicalLedgerHash({
      seq: 1,
      run_id: "run-snap-001",
      preset_id: "preset-http-500-burst",
      idempotency_key: "idem-snap-001",
      trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
      verdict: "PASS",
      prev_hash: genesis,
    });

    // Verify postgres:// URI auto-translates to Neon HTTPS /sql + Neon-Connection-String
    const pgConfig = resolveNeonHttpConfig({
      ...createTestEdgeEnv().env,
      NEON_HTTP_URL: "postgresql://user:pass@ep-demo.us-east-2.aws.neon.tech/neondb?sslmode=require",
    });
    expect(pgConfig?.endpoint).toBe("https://ep-demo.us-east-2.aws.neon.tech/sql");
    expect(pgConfig?.headers["Neon-Connection-String"]).toContain("postgresql://");

    let neonCalls = 0;
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = input instanceof Request ? input.url : String(input);
      expect(u).toBe("https://ep-demo.us-east-2.aws.neon.tech/sql");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      neonCalls += 1;
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { query: string };
      if (parsed.query.includes("COUNT(*)") && parsed.query.includes("otel_spans")) {
        return new Response(JSON.stringify({ rows: [{ total: 1 }] }), { status: 200 });
      }
      if (parsed.query.includes("COUNT(*)") && parsed.query.includes("veriledger_events")) {
        return new Response(JSON.stringify({ rows: [{ total: 1 }] }), { status: 200 });
      }
      if (parsed.query.includes("otel_spans")) {
        return new Response(
          JSON.stringify({
            rows: [
              {
                seq_id: "1",
                trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
                span_id: "00f067aa0ba902b7",
                parent_span_id: "",
                service_name: "chaos-engine",
                name: "engine.chaos.run",
                status_code: "OK",
                start_time_ns: "1700000000000000000",
                duration_ns: "2500000",
                attributes: { "span.kind": "SERVER" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          rows: [
            {
              seq: 1,
              run_id: "run-snap-001",
              preset_id: "preset-http-500-burst",
              idempotency_key: "idem-snap-001",
              trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
              verdict: "PASS",
              prev_hash: genesis,
              event_hash: hash1,
              created_at: "2026-12-17T00:00:00Z",
            },
          ],
        }),
        { status: 200 },
      );
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    // Even when ENGINE_BASE_URL is unset, Neon direct reads serve /api/snapshot & /api/ledger/verify
    const { env } = createTestEdgeEnv({
      ENGINE_BASE_URL: "",
      NEON_HTTP_URL: "postgresql://user:pass@ep-demo.us-east-2.aws.neon.tech/neondb",
    });
    const ctx = new MockExecutionContext();

    const snap1 = await worker.fetch(
      new Request("https://actguard.example.com/api/snapshot?limit=25"),
      env,
      ctx,
    );
    await ctx.flush();
    expect(snap1.status).toBe(200);
    expect(snap1.headers.get("cache-control")).toBe(
      "public, max-age=15, stale-while-revalidate=60",
    );
    const snapJson = (await snap1.json()) as {
      schema: string;
      source: string;
      spans: { total_in_ring: number; spans: unknown[] };
      ledger: { total_events: number; chain_intact: boolean; head_hash: string };
    };
    expect(snapJson.schema).toBe("actguard.v1");
    expect(snapJson.source).toBe("neon_http");
    expect(snapJson.spans.total_in_ring).toBe(1);
    expect(snapJson.ledger.total_events).toBe(1);
    expect(snapJson.ledger.chain_intact).toBe(true);
    expect(snapJson.ledger.head_hash).toBe(hash1);
    const callsAfterSnap1 = neonCalls;

    // Second request served from CF Edge Cache -> 0 extra Neon queries
    const snap2 = await worker.fetch(
      new Request("https://actguard.example.com/api/snapshot?limit=25"),
      env,
      ctx,
    );
    expect(snap2.status).toBe(200);
    expect(neonCalls).toBe(callsAfterSnap1);

    // GET /api/ledger/verify verifies SHA-256 directly via Web Crypto with 0 Render wakes
    const verifyResp = await worker.fetch(
      new Request("https://actguard.example.com/api/ledger/verify"),
      env,
      ctx,
    );
    expect(verifyResp.status).toBe(200);
    expect(verifyResp.headers.get("cache-control")).toBe("no-store");
    const verifyJson = (await verifyResp.json()) as {
      schema: string;
      total_events: number;
      chain_intact: boolean;
      head_hash: string;
      broken_at_seq: number | null;
    };
    expect(verifyJson).toEqual({
      schema: "veriledger.v1",
      total_events: 1,
      chain_intact: true,
      head_hash: hash1,
      broken_at_seq: null,
    });
  });

  it("attaches <=2500ms AbortSignal timeout on Render origin calls and returns 202 warming_up on timeout", async () => {
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignals.push(init?.signal);
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;

    const { env, doCtx } = createTestEdgeEnv();
    const ctx = new MockExecutionContext();

    for (const p of ["/api/healthz", "/api/spans", "/api/ledger", "/api/snapshot", "/api/ledger/verify"]) {
      const resp = await worker.fetch(new Request(`https://actguard.example.com${p}`), env, ctx);
      expect(resp.status).toBe(202);
      expect(resp.headers.get("cache-control")).toBe("no-store");
      expect(resp.headers.get("retry-after")).toBe("3");
      const body = (await resp.json()) as { status: string; phase: string; retry_after_ms: number };
      expect(body.status).toBe("warming_up");
      expect(body.phase).toBe("edge_wake");
      expect(body.retry_after_ms).toBe(3000);
    }
    await doCtx.flush();
    expect(seenSignals.length).toBeGreaterThan(0);
    for (const sig of seenSignals) {
      expect(sig).toBeInstanceOf(AbortSignal);
    }
  });

  it("strips upstream headers, sends explicit Neon mode headers, forwards X-Origin-Secret on /api/healthz, and falls back gracefully on Neon errors", async () => {
    let seenHealthSecret: string | null = null;
    let seenNeonArrayMode: string | null = null;
    let seenNeonRawText: string | null = null;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = input instanceof Request ? input.url : String(input);
      const reqHeaders = new Headers(init?.headers);

      if (u.endsWith("/readyz")) {
        seenHealthSecret = reqHeaders.get("x-origin-secret");
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            server: "uvicorn-internal",
            "x-powered-by": "FastAPI",
            "x-render-origin-server": "render-pod-42",
            via: "1.1 internal-proxy",
            "x-origin-secret": "should-be-stripped",
            "set-cookie": "sid=leak; HttpOnly",
          },
        });
      }

      if (u.includes("neon.tech/sql")) {
        seenNeonArrayMode = reqHeaders.get("neon-array-mode");
        seenNeonRawText = reqHeaders.get("neon-raw-text-output");
        return new Response("neon error", { status: 503 });
      }

      // Origin fallback is cold -> returns 503 so worker transitions to 202 warming_up
      return new Response(JSON.stringify({ status: "cold" }), { status: 503 });
    }) as unknown as typeof fetch;

    const { env, doCtx } = createTestEdgeEnv({
      ORIGIN_SECRET: "health-secret-token",
      NEON_HTTP_URL: "https://ep-demo.us-east-2.aws.neon.tech/sql",
    });
    const ctx = new MockExecutionContext();

    // 1. /api/healthz forwards X-Origin-Secret and strips sensitive/leaky upstream response headers
    const healthResp = await worker.fetch(
      new Request("https://actguard.example.com/api/healthz"),
      env,
      ctx,
    );
    expect(healthResp.status).toBe(200);
    expect(seenHealthSecret).toBe("health-secret-token");
    for (const h of [
      "server",
      "x-powered-by",
      "x-render-origin-server",
      "via",
      "x-origin-secret",
      "set-cookie",
    ]) {
      expect(healthResp.headers.get(h)).toBeNull();
    }

    // 2. When Neon fails and a valid origin is configured, /api/spans, /api/ledger, /api/snapshot,
    // and /api/ledger/verify fall back to 2500ms-bounded origin -> 202 warming_up
    for (const p of ["/api/spans", "/api/ledger", "/api/snapshot", "/api/ledger/verify"]) {
      const resp = await worker.fetch(new Request(`https://actguard.example.com${p}`), env, ctx);
      expect(resp.status).toBe(202);
      expect(resp.headers.get("cache-control")).toBe("no-store");
    }
    await doCtx.flush();
    expect(seenNeonArrayMode).toBe("false");
    expect(seenNeonRawText).toBe("false");

    // 3. When Neon fails and no valid origin is configured, returns structured 502 NEON_HTTP_ERROR
    const { env: neonOnlyEnv } = createTestEdgeEnv({
      ENGINE_BASE_URL: "",
      NEON_HTTP_URL: "https://ep-demo.us-east-2.aws.neon.tech/sql",
    });
    const failResp = await worker.fetch(
      new Request("https://actguard.example.com/api/snapshot"),
      neonOnlyEnv,
      ctx,
    );
    expect(failResp.status).toBe(502);
    const failBody = (await failResp.json()) as { error_code: string };
    expect(failBody.error_code).toBe("NEON_HTTP_ERROR");
  });

  it("wires GET /api/analytics/chdb and POST /api/evals/rlvr with Tier-2 edge-sim fallback and pre-Neon 11.5h/d & KV checks", async () => {
    const { env, sql, kvStore, doCtx } = createTestEdgeEnv({
      NEON_HTTP_URL: "https://ep-demo.us-east-2.aws.neon.tech/sql",
    });
    const ctx = new MockExecutionContext();

    // 1. Live proxy for GET /api/analytics/chdb & POST /api/evals/rlvr
    let neonCalled = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.includes("neon.tech")) {
        neonCalled = true;
      }
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      if (u.includes("/v1/analytics/chdb")) {
        return new Response(
          JSON.stringify({ query: "Q1", engine: "chdb", elapsed_ms: 4.1, rows: [{ ok: true }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v1/evals/rlvr")) {
        return new Response(
          JSON.stringify({ reward: 1, passed_cases: 10, total_cases: 10 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const chdbLive = await worker.fetch(
      new Request("https://actguard.example.com/api/analytics/chdb?query=Q1&service_name=chaos-engine"),
      env,
      ctx,
    );
    expect(chdbLive.status).toBe(200);
    expect(chdbLive.headers.get("x-demo-runtime")).toBe("live-origin");
    expect(((await chdbLive.json()) as { engine: string }).engine).toBe("chdb");

    const rlvrLive = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({ preset_id: "preset-http-500-burst", cases: 10 }),
        { "cf-connecting-ip": "198.51.100.88" },
        "https://actguard.example.com/api/evals/rlvr",
      ),
      env,
      ctx,
    );
    expect(rlvrLive.status).toBe(200);
    expect(((await rlvrLive.json()) as { reward: number }).reward).toBe(1);

    // 2. 11.5h/d Neon awake cap blocks Neon BEFORE queryNeonHttp
    const today = new Date().toISOString().slice(0, 10);
    sql.neonAwake.set(today, { utc_date: today, last_hit_ms: Date.now(), awake_ms: 41_400_000 });
    const cappedSnap = await worker.fetch(
      new Request("https://actguard.example.com/api/snapshot"),
      env,
      ctx,
    );
    expect(cappedSnap.status).toBe(200);
    expect(cappedSnap.headers.get("x-fallback-reason")).toBe("neon-awake-cap");
    expect(neonCalled).toBe(false);

    // 3. FORCE_EDGE_FALLBACK=true serves Tier-2 edge-sim for chdb & rlvr
    kvStore.set("FORCE_EDGE_FALLBACK", "true");
    const chdbFb = await worker.fetch(
      new Request("https://actguard.example.com/api/analytics/chdb?query=Q2"),
      env,
      ctx,
    );
    expect(chdbFb.status).toBe(200);
    expect(chdbFb.headers.get("x-demo-runtime")).toBe("edge-fallback");
    expect(chdbFb.headers.get("x-fallback-reason")).toBe("kv-force");
    expect(((await chdbFb.json()) as { engine: string }).engine).toBe("edge-sim");

    const rlvrFb = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({ preset_id: "preset-http-500-burst", cases: 12 }),
        { "cf-connecting-ip": "198.51.100.89" },
        "https://actguard.example.com/api/evals/rlvr",
      ),
      env,
      ctx,
    );
    expect(rlvrFb.status).toBe(200);
    expect(rlvrFb.headers.get("x-demo-runtime")).toBe("edge-fallback");
    expect((await rlvrFb.json()) as { passed_cases: number }).toEqual({
      reward: 1,
      passed_cases: 12,
      total_cases: 12,
    });

    // 4. App 403 JSON passes through; Cloud Run HTML 403 on /readyz trips billing_paused immediately
    kvStore.delete("FORCE_EDGE_FALLBACK");
    sql.neonAwake.clear();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.endsWith("/readyz")) {
        return new Response("<html>403 Cloud Run Billing Paused</html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(JSON.stringify({ error: "four_eyes_violation" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const app403 = await worker.fetch(
      new Request("https://actguard.example.com/api/analytics/chdb?query=Q1"),
      env,
      ctx,
    );
    expect(app403.status).toBe(403);
    expect(((await app403.json()) as { error: string }).error).toBe("four_eyes_violation");

    // Cold-start /api/readyz hitting Cloud Run 403 immediately trips billing_paused -> Tier-2 200
    const { env: coldEnv, doCtx: coldDoCtx } = createTestEdgeEnv();
    const readyPaused = await worker.fetch(
      new Request("https://actguard.example.com/api/readyz"),
      coldEnv,
      ctx,
    );
    await coldDoCtx.flush();
    expect(readyPaused.status).toBe(200);
    expect(readyPaused.headers.get("x-fallback-reason")).toBe("billing-paused-403");
  });

  it("enforces separate 60/60s GET vs 6/60s mutation buckets, 300/day DO cap, 402/404 fail-fast, and 100% KV fallback across routes", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), { status: 200 });
      }
      if (u.includes("/v1/analytics/chdb")) {
        return new Response(JSON.stringify({ query: "Q1", engine: "chdb", elapsed_ms: 1.5, rows: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ schema: "actguard.v1", status: "completed" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { env, sql, kvStore } = createTestEdgeEnv();
    const ctx = new MockExecutionContext();

    // 1. Exhaust 6/60s mutation limiter -> GET /api/analytics/chdb remains 200
    for (let i = 0; i < 6; i++) {
      const ok = await worker.fetch(
        makeChaosRequest(
          JSON.stringify({ preset_id: "preset-http-500-burst", idempotency_key: `idem-sep-${i}` }),
          { "cf-connecting-ip": "198.51.100.161" },
        ),
        env,
        ctx,
      );
      expect(ok.status).toBe(200);
    }
    const mut429 = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({ preset_id: "preset-http-500-burst", idempotency_key: "idem-sep-7" }),
        { "cf-connecting-ip": "198.51.100.161" },
      ),
      env,
      ctx,
    );
    expect(mut429.status).toBe(429);

    const getAfterMut = await worker.fetch(
      new Request("https://actguard.example.com/api/analytics/chdb?query=Q1", {
        headers: { "cf-connecting-ip": "198.51.100.161" },
      }),
      env,
      ctx,
    );
    expect(getAfterMut.status).toBe(200);

    // 2. 60/60s GET limiter via DO read_rate_window -> 61st returns 429 READ_RATE_LIMITED
    for (let i = 0; i < 60; i++) {
      const g = await worker.fetch(
        new Request("https://actguard.example.com/api/analytics/chdb?query=Q1", {
          headers: { "cf-connecting-ip": "198.51.100.162" },
        }),
        env,
        ctx,
      );
      expect(g.status).toBe(200);
    }
    const get61 = await worker.fetch(
      new Request("https://actguard.example.com/api/analytics/chdb?query=Q1", {
        headers: { "cf-connecting-ip": "198.51.100.162" },
      }),
      env,
      ctx,
    );
    expect(get61.status).toBe(429);
    expect(get61.headers.get("retry-after")).toBe("60");
    expect(((await get61.json()) as { error_code: string }).error_code).toBe("READ_RATE_LIMITED");

    // 3. 300/UTC-day DO write quota triggers Tier-2 daily-write-cap HTTP 200
    const today = new Date().toISOString().slice(0, 10);
    sql.dailyQuota.set(today, 300);
    const hitsBeforeDaily = fetchSpy.mock.calls.length;
    const dailyCapResp = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({ preset_id: "preset-http-500-burst", idempotency_key: "idem-daily-cap" }),
        { "cf-connecting-ip": "198.51.100.163" },
      ),
      env,
      ctx,
    );
    expect(dailyCapResp.status).toBe(200);
    expect(dailyCapResp.headers.get("x-fallback-reason")).toBe("daily-write-cap");
    expect(fetchSpy.mock.calls.length).toBe(hitsBeforeDaily);

    // 4. 402 on API and non-JSON 404 on /api/healthz and /healthz (-> /readyz) fail-fast to Tier-2 HTTP 200;
    //    non-health plain-text 404 on /api/ledger/verify passes through without poisoning billingState
    sql.billingState = null;
    globalThis.fetch = vi.fn(async () =>
      new Response("<html>402</html>", {
        status: 402,
        headers: { "content-type": "text/html" },
      }),
    ) as unknown as typeof fetch;
    const r402 = await worker.fetch(
      new Request("https://actguard.example.com/api/ledger/verify", {
        headers: { "cf-connecting-ip": "198.51.100.164" },
      }),
      env,
      ctx,
    );
    expect(r402.status).toBe(200);
    expect(r402.headers.get("x-fallback-reason")).toBe("billing-paused-403");

    for (const healthPath of ["/api/healthz", "/healthz"] as const) {
      sql.billingState = null;
      let probedUrl = "";
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        probedUrl = input instanceof Request ? input.url : String(input);
        return new Response("<html>404</html>", {
          status: 404,
          headers: { "content-type": "text/html" },
        });
      }) as unknown as typeof fetch;

      const r = await worker.fetch(
        new Request(`https://actguard.example.com${healthPath}`, {
          headers: { "cf-connecting-ip": "198.51.100.164" },
        }),
        env,
        ctx,
      );
      expect(r.status).toBe(200);
      expect(r.headers.get("x-demo-runtime")).toBe("offline-simulator");
      expect(r.headers.get("x-fallback-reason")).toBe("billing-paused-403");
      expect(probedUrl.endsWith("/readyz")).toBe(true);
      expect((sql.billingState as { paused?: number } | null)?.paused).toBe(1);
    }

    sql.billingState = null;
    globalThis.fetch = vi.fn(async () =>
      new Response("ledger entry not found", {
        status: 404,
        headers: { "content-type": "text/plain" },
      }),
    ) as unknown as typeof fetch;
    const verify404 = await worker.fetch(
      new Request("https://actguard.example.com/api/ledger/verify", {
        headers: { "cf-connecting-ip": "198.51.100.164" },
      }),
      env,
      ctx,
    );
    expect(verify404.status).toBe(404);
    expect(verify404.headers.get("x-demo-runtime")).toBe("live-origin");
    expect(verify404.headers.get("cache-control")).toBe("no-store");
    expect(await verify404.text()).toBe("ledger entry not found");
    expect(sql.billingState).toBeNull();

    // 5. FORCE_EDGE_FALLBACK=true serves 100% HTTP 200 across all endpoints with 0 Neon/origin fetches
    const zeroSpy = vi.fn(async () => new Response("unexpected", { status: 500 }));
    globalThis.fetch = zeroSpy as unknown as typeof fetch;
    kvStore.set("FORCE_EDGE_FALLBACK", "true");
    for (const p of [
      "/api/healthz",
      "/api/readyz",
      "/api/snapshot",
      "/api/spans",
      "/api/ledger",
      "/api/ledger/verify",
      "/api/analytics/chdb?query=Q4",
      "/api/chaos/runs/idem-kv-1",
    ]) {
      const r = await worker.fetch(new Request(`https://actguard.example.com${p}`), env, ctx);
      expect(r.status).toBe(200);
      expect(r.headers.get("x-fallback-reason")).toBe("kv-force");
    }
    const mutKv = await worker.fetch(
      makeChaosRequest(
        JSON.stringify({ preset_id: "preset-http-500-burst", idempotency_key: "idem-kv-mut" }),
        { "cf-connecting-ip": "198.51.100.165" },
      ),
      env,
      ctx,
    );
    expect(mutKv.status).toBe(200);
    expect(mutKv.headers.get("x-fallback-reason")).toBe("kv-force");
    expect(zeroSpy).not.toHaveBeenCalled();
  });

  it("R1: enforces allowlist (404 unknown, 405 wrong method, HEAD empty body), /healthz -> /readyz, and 10x 404-flood anti-poisoning", async () => {
    const calledUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = input instanceof Request ? input.url : String(input);
      calledUrls.push(u);
      if (u.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/v1/spans")) {
        return new Response(JSON.stringify({ schema: "actguard.v1", total_in_ring: 0, ring_max: 5000, spans: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/v1/ledger/verify")) {
        return new Response(JSON.stringify({ schema: "veriledger.v1", total_events: 0, chain_intact: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/v1/ledger")) {
        return new Response(JSON.stringify({ schema: "veriledger.v1", total_events: 0, chain_intact: true, head_hash: "sha256:" + "0".repeat(64), events: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/v1/analytics/chdb")) {
        return new Response(JSON.stringify({ query: "Q1", engine: "chdb", rows: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ schema: "actguard.v1", status: "completed" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { env, sql } = createTestEdgeEnv();
    const ctx = new MockExecutionContext();

    // 1. 10x 404-flood on unknown /api/* and unknown ConnectRPC method -> 404 JSON, 0 origin calls, 0 billing poisoning
    for (let i = 1; i <= 10; i++) {
      const target =
        i === 10
          ? "https://actguard.example.com/actguard.v1.ChaosService/UnknownMethod"
          : i % 2 === 0
            ? "https://actguard.example.com/api/unknown/route"
            : `https://actguard.example.com/api/v1/nonexistent-probe-${i}`;
      const resp = await worker.fetch(
        new Request(target, {
          method: i === 10 ? "POST" : "GET",
          headers: { "cf-connecting-ip": "198.51.100.210" },
        }),
        env,
        ctx,
      );
      expect(resp.status).toBe(404);
      expect(resp.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(resp.headers.get("cache-control")).toBe("no-store");
      expect(resp.headers.get("content-security-policy")).toBe("default-src 'none'");
      expect(resp.headers.get("x-content-type-options")).toBe("nosniff");
    }
    expect(calledUrls.length).toBe(0);
    expect(sql.billingState).toBeNull();
    expect(sql.readRate.size).toBe(0);

    // 2. Subsequent GET /api/snapshot, GET /api/healthz, and GET /healthz remain live-origin and hit /readyz (never /healthz)
    const snapResp = await worker.fetch(
      new Request("https://actguard.example.com/api/snapshot"),
      env,
      ctx,
    );
    expect(snapResp.status).toBe(200);
    expect(snapResp.headers.get("x-demo-runtime")).toBe("live-origin");

    for (const hPath of ["/healthz", "/api/healthz"]) {
      const hResp = await worker.fetch(
        new Request(`https://actguard.example.com${hPath}`),
        env,
        ctx,
      );
      expect(hResp.status).toBe(200);
      expect(hResp.headers.get("x-demo-runtime")).toBe("live-origin");
    }
    expect(calledUrls.some((u) => u.endsWith("/readyz"))).toBe(true);
    expect(calledUrls.some((u) => u.endsWith("/healthz"))).toBe(false);

    // 3. 405 Method Not Allowed on known routes with 0 origin calls
    const callsBefore405 = calledUrls.length;
    for (const [method, path, expectedAllow] of [
      ["POST", "/api/ledger", "GET, HEAD"],
      ["GET", "/api/chaos/run", "POST"],
      ["GET", "/actguard.v1.ChaosService/RunScenario", "POST"],
    ] as const) {
      const resp = await worker.fetch(
        new Request(`https://actguard.example.com${path}`, { method }),
        env,
        ctx,
      );
      expect(resp.status).toBe(405);
      expect(resp.headers.get("allow")).toBe(expectedAllow);
      expect(resp.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(resp.headers.get("cache-control")).toBe("no-store");
    }
    expect(calledUrls.length).toBe(callsBefore405);

    // 4. HEAD returns 200 with empty body on read/health routes
    for (const path of [
      "/healthz",
      "/api/healthz",
      "/api/readyz",
      "/api/snapshot",
      "/api/spans",
      "/api/ledger",
      "/api/ledger/verify",
      "/api/analytics/chdb?query=Q1",
      "/api/chaos/runs/idem-head-01",
    ]) {
      const resp = await worker.fetch(
        new Request(`https://actguard.example.com${path}`, { method: "HEAD" }),
        env,
        ctx,
      );
      expect(resp.status).toBe(200);
      expect(await resp.text()).toBe("");
    }

    // 5. Malformed percent-encoded / traversal chaos run keys return 404 JSON (0 500s, 0 origin calls)
    const callsBeforeBadKeys = calledUrls.length;
    for (const badPath of [
      "/api/chaos/runs/%ZZ",
      "/api/chaos/runs/%E0%A4%A",
      "/api/chaos/runs/%2e%2e",
      "/api/chaos/runs/%2e%2e%2freadyz",
      "/api/chaos/runs/..",
    ]) {
      const resp = await worker.fetch(
        new Request(`https://actguard.example.com${badPath}`, {
          headers: { "cf-connecting-ip": "198.51.100.213" },
        }),
        env,
        ctx,
      );
      expect(resp.status).toBe(404);
      expect(resp.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(resp.headers.get("cache-control")).toBe("no-store");
      expect(resp.headers.get("content-security-policy")).toBe("default-src 'none'");
      expect(resp.headers.get("x-content-type-options")).toBe("nosniff");
    }
    expect(calledUrls.length).toBe(callsBeforeBadKeys);

    // Valid chaos run keys (hyphenated, underscored, UUID) still pass allowlist
    for (const validKey of [
      "chaos-run_1",
      "00000000-0000-4000-8000-000000000201",
    ]) {
      const resp = await worker.fetch(
        new Request(`https://actguard.example.com/api/chaos/runs/${validKey}`),
        env,
        ctx,
      );
      expect(resp.status).toBe(200);
    }
  });

  it("falls back cleanly to Tier-2 HTTP 200 on upstream 500 degradation across read/snapshot routes", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "internal_crash" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const { env } = createTestEdgeEnv();
    const ctx = new MockExecutionContext();

    for (const path of [
      "/api/snapshot",
      "/api/spans",
      "/api/ledger",
      "/api/ledger/verify",
      "/api/analytics/chdb?query=Q1",
    ]) {
      const resp = await worker.fetch(
        new Request(`https://actguard.example.com${path}`, {
          headers: { "cf-connecting-ip": "198.51.100.240" },
        }),
        env,
        ctx,
      );
      expect(resp.status).toBe(200);
      expect(resp.headers.get("x-fallback-reason")).toBe("origin-unreachable");
    }
  });
});
