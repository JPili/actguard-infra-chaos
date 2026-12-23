import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  executeChaosRun,
  executeRlvrEval,
  fetchLiveSnapshot,
  OfflineChaosSimulator,
  parseDemoRuntimeHeaders,
  queryChdbAnalytics,
  type ChaosRunnerState,
} from "../../src/lib/api-client";
import { PRESET_IDS } from "../../src/lib/contracts";
import { BASELINE_SPANS, PRESETS } from "../../src/lib/fixtures";
import { computeLedgerEventHash, GENESIS_PREV_HASH } from "../../src/lib/sha256";
import {
  formatDurationFromNs,
  parseNsBigInt,
} from "../../src/components/TraceWaterfall";

function jsonResp(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("contracts & presets parity", () => {
  it("matches contracts/presets.v1.json preset_ids and spans", () => {
    const raw = fs.readFileSync(
      path.resolve(__dirname, "../../../contracts/presets.v1.json"),
      "utf-8",
    );
    const parsed = JSON.parse(raw) as {
      presets: Array<{
        preset_id: string;
        expected_spans: Array<{ name: string }>;
      }>;
    };
    expect(parsed.presets.map((p) => p.preset_id)).toEqual([...PRESET_IDS]);
    expect(PRESETS.map((p) => p.preset_id)).toEqual([...PRESET_IDS]);
    expect(
      parsed.presets.map((p) => p.expected_spans.map((s) => s.name)),
    ).toEqual(PRESETS.map((p) => p.expected_spans.map((s) => s.name)));
  });

  it("preserves 64-bit nanosecond span precision via BigInt and matches suite otel_spans contract", () => {
    const a = parseNsBigInt("1765926000000000000");
    const b = parseNsBigInt("1765926000000000123");
    expect(b - a).toBe(123n);
    expect(formatDurationFromNs(123n)).toBe("123 ns");
    expect(formatDurationFromNs(450_000n)).toBe("450.0 us");
    expect(formatDurationFromNs(4_200_000n)).toBe("4.20 ms");

    for (const span of BASELINE_SPANS) {
      expect(span.seq_id).toMatch(/^[1-9][0-9]*$/);
      expect(span.start_time_ns).toMatch(/^[0-9]+$/);
      expect(span.duration_ns).toMatch(/^[0-9]+$/);
      expect(span.parent_span_id).toMatch(/^(|[0-9a-f]{16})$/);
      expect(span.name.length).toBeGreaterThan(0);
    }
  });

  it("computes deterministic veriledger.v1 SHA-256 hash", () => {
    const digest = computeLedgerEventHash({
      seq: 1,
      run_id: "run-http500-0001",
      preset_id: "preset-http-500-burst",
      idempotency_key: "idem-9f8e7d6c5b4a3210",
      trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
      verdict: "PASS",
      prev_hash: GENESIS_PREV_HASH,
    });
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("202 warming_up polling state machine", () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const traceparent = `00-${traceId}-00f067aa0ba902b7-01`;

  const completedPayload = {
    schema: "actguard.v1",
    run_id: "run-test-0001",
    preset_id: "preset-cold-start-202",
    status: "completed",
    idempotent_replay: false,
    trace_id: traceId,
    traceparent,
    fault_injected: { kind: "cold_start_202" },
    oracle_verdict: {
      verdict: "PASS",
      oracle_mode: "exogenous_deterministic",
      assertions: [
        {
          name: "non_blocking_202_contract",
          passed: true,
          expected: "HTTP 202 retry_after_ms=3000",
          actual: "HTTP 202 retry_after_ms=3000",
        },
      ],
    },
    ledger_head: {
      seq: 1,
      event_hash: `sha256:${"a".repeat(64)}`,
      prev_hash: GENESIS_PREV_HASH,
    },
    spans_recorded: 4,
  };

  it("handles phase=edge_wake by polling /api/readyz then replaying POST /api/chaos/run once", async () => {
    const calls: string[] = [];
    const states: string[] = [];
    let postCount = 0;

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(url);

      if (url.endsWith("/api/chaos/run")) {
        postCount += 1;
        if (postCount === 1) {
          return jsonResp(202, {
            status: "warming_up",
            phase: "edge_wake",
            retry_after_ms: 3000,
            attempt: 1,
            trace_id: traceId,
            idempotency_key: "idem-edge-wake-01",
          });
        }
        return jsonResp(200, completedPayload);
      }
      if (url.endsWith("/api/readyz")) {
        return jsonResp(200, { ready: true, wake_state: "ready" });
      }
      if (url.includes("/api/spans")) {
        return jsonResp(200, {
          schema: "actguard.v1",
          total_in_ring: 1,
          ring_max: 5000,
          spans: [],
        });
      }
      if (url.includes("/api/ledger")) {
        return jsonResp(200, {
          schema: "veriledger.v1",
          total_events: 0,
          chain_intact: true,
          head_hash: GENESIS_PREV_HASH,
          events: [],
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const result = await executeChaosRun(
      {
        preset_id: "preset-cold-start-202",
        idempotency_key: "idem-edge-wake-01",
        target_mode: "standalone_simulator",
        simulate_cold_start: true,
        traceparent,
      },
      {
        fetchImpl: fakeFetch,
        sleepImpl: async () => undefined,
        onStateChange: (s: ChaosRunnerState) => states.push(s.status),
      },
    );

    expect(result.status).toBe("completed");
    expect(postCount).toBe(2);
    expect(calls).toContain("/api/readyz");
    expect(states).toEqual(["requesting", "warming_up", "completed"]);
  });

  it("handles phase=engine_warmup by polling GET /api/chaos/runs/{key}", async () => {
    const calls: string[] = [];
    let pollCount = 0;

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(url);

      if (url.endsWith("/api/chaos/run")) {
        return jsonResp(202, {
          status: "warming_up",
          phase: "engine_warmup",
          retry_after_ms: 3000,
          attempt: 1,
          trace_id: traceId,
          idempotency_key: "idem-engine-warm-01",
        });
      }
      if (url.endsWith("/api/chaos/runs/idem-engine-warm-01")) {
        pollCount += 1;
        if (pollCount === 1) {
          return jsonResp(202, {
            status: "warming_up",
            phase: "engine_warmup",
            retry_after_ms: 3000,
            attempt: 2,
            trace_id: traceId,
            idempotency_key: "idem-engine-warm-01",
          });
        }
        return jsonResp(200, completedPayload);
      }
      if (url.includes("/api/spans")) {
        return jsonResp(200, {
          schema: "actguard.v1",
          total_in_ring: 0,
          ring_max: 5000,
          spans: [],
        });
      }
      if (url.includes("/api/ledger")) {
        return jsonResp(200, {
          schema: "veriledger.v1",
          total_events: 0,
          chain_intact: true,
          head_hash: GENESIS_PREV_HASH,
          events: [],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await executeChaosRun(
      {
        preset_id: "preset-cold-start-202",
        idempotency_key: "idem-engine-warm-01",
        target_mode: "standalone_simulator",
        simulate_cold_start: true,
        traceparent,
      },
      {
        fetchImpl: fakeFetch,
        sleepImpl: async () => undefined,
      },
    );

    expect(result.status).toBe("completed");
    expect(pollCount).toBe(2);
    expect(calls.filter((c) => c.endsWith("/api/chaos/run"))).toHaveLength(1);
  });

  it("caps retries at maxAttempts to prevent infinite 60s hangs", async () => {
    const fakeFetch: typeof fetch = async () =>
      jsonResp(202, {
        status: "warming_up",
        phase: "engine_warmup",
        retry_after_ms: 3000,
        attempt: 1,
        trace_id: traceId,
        idempotency_key: "idem-never-ready-01",
      });

    const result = await executeChaosRun(
      {
        preset_id: "preset-cold-start-202",
        idempotency_key: "idem-never-ready-01",
        target_mode: "standalone_simulator",
        simulate_cold_start: true,
        traceparent,
      },
      {
        fetchImpl: fakeFetch,
        sleepImpl: async () => undefined,
        maxAttempts: 3,
      },
    );

    expect(result.status).toBe("error");
    expect(result.error).toContain("exceeded max 3 attempts");
  });

  it("supports clean AbortController cancellation during warm-up sleep", async () => {
    const controller = new AbortController();

    const fakeFetch: typeof fetch = async () =>
      jsonResp(202, {
        status: "warming_up",
        phase: "engine_warmup",
        retry_after_ms: 3000,
        attempt: 1,
        trace_id: traceId,
        idempotency_key: "idem-cancel-01",
      });

    const runPromise = executeChaosRun(
      {
        preset_id: "preset-cold-start-202",
        idempotency_key: "idem-cancel-01",
        target_mode: "standalone_simulator",
        simulate_cold_start: true,
        traceparent,
      },
      {
        fetchImpl: fakeFetch,
        signal: controller.signal,
        onStateChange: (s) => {
          if (s.status === "warming_up") {
            controller.abort();
          }
        },
      },
    );

    const result = await runPromise;
    expect(result.status).toBe("cancelled");
  });
});

describe("OfflineChaosSimulator", () => {
  it("enforces zero double-writes and rejects key reuse with mismatched preset", async () => {
    const sim = new OfflineChaosSimulator();
    const initialLen = sim.getLedger().length;

    const first = await sim.run(
      {
        preset_id: "preset-duplicate-webhook",
        idempotency_key: "idem-dup-check-01",
        target_mode: "standalone_simulator",
        simulate_cold_start: false,
      },
      { warmupMs: 0, sleepImpl: async () => undefined },
    );

    expect(first.status).toBe("completed");
    expect(first.result?.idempotent_replay).toBe(false);
    expect(sim.getLedger().length).toBe(initialLen + 1);

    const replay = await sim.run(
      {
        preset_id: "preset-duplicate-webhook",
        idempotency_key: "idem-dup-check-01",
        target_mode: "standalone_simulator",
        simulate_cold_start: false,
      },
      { warmupMs: 0, sleepImpl: async () => undefined },
    );

    expect(replay.status).toBe("completed");
    expect(replay.result?.idempotent_replay).toBe(true);
    expect(sim.getLedger().length).toBe(initialLen + 1);

    const mismatch = await sim.run(
      {
        preset_id: "preset-tamper-reject",
        idempotency_key: "idem-dup-check-01",
        target_mode: "standalone_simulator",
        simulate_cold_start: false,
      },
      { warmupMs: 0, sleepImpl: async () => undefined },
    );

    expect(mismatch.status).toBe("error");
    expect(mismatch.error).toContain("IDEMPOTENCY_KEY_MISMATCH");
  });

  it("commits 0 new veriledger.v1 events for preset-timeout-circuit and preset-tamper-reject (zero_orphan_writes)", async () => {
    const sim = new OfflineChaosSimulator();
    const beforeCount = sim.getLedger().length;
    const beforeHead = sim.getLedger()[beforeCount - 1]!;

    const timeoutRun = await sim.run(
      {
        preset_id: "preset-timeout-circuit",
        idempotency_key: "idem-timeout-check-01",
        target_mode: "standalone_simulator",
        simulate_cold_start: false,
      },
      { warmupMs: 0, sleepImpl: async () => undefined },
    );

    expect(timeoutRun.status).toBe("completed");
    expect(timeoutRun.result?.oracle_verdict.verdict).toBe("PASS");
    expect(sim.getLedger().length).toBe(beforeCount);
    expect(timeoutRun.result?.ledger_head.seq).toBe(beforeHead.seq);
    expect(timeoutRun.result?.ledger_head.event_hash).toBe(
      beforeHead.event_hash,
    );

    const tamperRun = await sim.run(
      {
        preset_id: "preset-tamper-reject",
        idempotency_key: "idem-tamper-check-01",
        target_mode: "standalone_simulator",
        simulate_cold_start: false,
      },
      { warmupMs: 0, sleepImpl: async () => undefined },
    );

    expect(tamperRun.status).toBe("completed");
    expect(tamperRun.result?.oracle_verdict.verdict).toBe("PASS");
    expect(sim.getLedger().length).toBe(beforeCount);
    expect(tamperRun.result?.ledger_head.seq).toBe(beforeHead.seq);
    expect(tamperRun.result?.ledger_head.event_hash).toBe(
      beforeHead.event_hash,
    );
  });

  it("loads live traces and ledger via GET /api/snapshot and handles 202 warming_up cleanly", async () => {
    const okOutcome = await fetchLiveSnapshot({
      fetchImpl: async () =>
        jsonResp(200, {
          schema: "actguard.v1",
          source: "neon_http",
          spans: { schema: "actguard.v1", total_in_ring: 1, ring_max: 5000, spans: [] },
          ledger: {
            schema: "veriledger.v1",
            total_events: 0,
            chain_intact: true,
            head_hash: GENESIS_PREV_HASH,
            events: [],
          },
        }),
    });
    expect(okOutcome.kind).toBe("ok");
    if (okOutcome.kind === "ok") {
      expect(okOutcome.snapshot.source).toBe("neon_http");
      expect(okOutcome.snapshot.spans.total_in_ring).toBe(1);
    }

    const warmOutcome = await fetchLiveSnapshot({
      fetchImpl: async () =>
        jsonResp(202, {
          status: "warming_up",
          phase: "edge_wake",
          retry_after_ms: 3000,
          attempt: 1,
          trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
          idempotency_key: "idem-edge-snapshot",
        }),
    });
    expect(warmOutcome.kind).toBe("warming_up");
    if (warmOutcome.kind === "warming_up") {
      expect(warmOutcome.warmup.phase).toBe("edge_wake");
    }
  });

  it("supports chDB Q1..Q4 analytics, RLVR binary grader, and X-Demo-Runtime header parsing", async () => {
    const sim = new OfflineChaosSimulator();
    for (const q of ["Q1", "Q2", "Q3", "Q4"] as const) {
      const res = sim.queryChdb(q, "chaos-engine");
      expect(res.query).toBe(q);
      expect(res.engine).toBe("edge-sim");
      expect(res.rows.length).toBeGreaterThan(0);
    }

    const rlvrOffline = sim.runRlvr({
      preset_id: "preset-http-500-burst",
      seed: 42,
      cases: 12,
    });
    expect(rlvrOffline).toEqual({
      reward: 1,
      passed_cases: 12,
      total_cases: 12,
    });

    const parsed = parseDemoRuntimeHeaders(
      new Headers({
        "X-Demo-Runtime": "edge-fallback",
        "X-Fallback-Reason": "kv-force",
      }),
    );
    expect(parsed).toEqual({
      runtime: "edge-fallback",
      fallbackReason: "kv-force",
    });

    const chdbLive = await queryChdbAnalytics(
      { query: "Q1", serviceName: "chaos-engine" },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              query: "Q1",
              engine: "chdb",
              elapsed_ms: 4.2,
              rows: [{ service_name: "chaos-engine", total_spans: 100 }],
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-demo-runtime": "live-origin",
              },
            },
          ),
      },
    );
    expect(chdbLive.data.engine).toBe("chdb");
    expect(chdbLive.demoRuntime).toBe("live-origin");

    const rlvrLive = await executeRlvrEval(
      { preset_id: "preset-http-500-burst", seed: 42, cases: 10 },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              reward: 1,
              passed_cases: 10,
              total_cases: 10,
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-demo-runtime": "edge-fallback",
                "x-fallback-reason": "daily-write-cap",
              },
            },
          ),
      },
    );
    expect(rlvrLive.data.reward).toBe(1);
    expect(rlvrLive.demoRuntime).toBe("edge-fallback");
    expect(rlvrLive.fallbackReason).toBe("daily-write-cap");
  });

  it("matches signed U4 and U2a-CRJ artifact digests in benchmarks/signed/sha256sums.txt", () => {
    const sumsPath = path.resolve(
      __dirname,
      "../../../benchmarks/signed/sha256sums.txt",
    );
    const sumsText = fs.readFileSync(sumsPath, "utf-8");
    expect(sumsText).toContain(
      "9844abc66c787905eb79e920196b5cfaf7c880c3c865d5f93b6a45f7180740fd  u4_run_manifest.json",
    );
    expect(sumsText).toContain(
      "7f194249437f1b994582838353f2c1fa6d27493855458d9e1388c34d6ab49e5a  e2_otel_telemetry.parquet",
    );
    expect(sumsText).toContain(
      "8168fc36c7b19d9c676f4b2493e996211fa994415f6c8d816ebdd31effd408fe  u2a_crj_l4_benchmark.json",
    );

    const workbenchSrc = fs.readFileSync(
      path.resolve(
        __dirname,
        "../../src/components/EvalAnalyticsWorkbench.tsx",
      ),
      "utf-8",
    );
    expect(workbenchSrc).not.toContain("pending_signed_run");
    expect(workbenchSrc).toContain(
      "9844abc66c787905eb79e920196b5cfaf7c880c3c865d5f93b6a45f7180740fd",
    );
    expect(workbenchSrc).toContain(
      "8168fc36c7b19d9c676f4b2493e996211fa994415f6c8d816ebdd31effd408fe",
    );
  });
});
