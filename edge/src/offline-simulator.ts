import { PRESET_CATALOG, getPresetMetadata, type PresetId } from "./presets";

export type AnalyticsQueryId = "Q1" | "Q2" | "Q3" | "Q4";

export const ALLOWED_ANALYTICS_QUERIES: ReadonlySet<string> = new Set([
  "Q1",
  "Q2",
  "Q3",
  "Q4",
]);

export function simulateAnalyticsChdb(
  queryId: AnalyticsQueryId,
  serviceName?: string,
): {
  query: AnalyticsQueryId;
  engine: "edge-sim";
  elapsed_ms: number;
  rows: Record<string, unknown>[];
} {
  const svc = serviceName?.trim() || "chaos-engine";
  if (queryId === "Q1") {
    return {
      query: "Q1",
      engine: "edge-sim",
      elapsed_ms: 0.8,
      rows: [
        {
          service_name: svc,
          total_spans: 1240,
          error_spans: 18,
          p50_ms: 3.4,
          p95_ms: 14.2,
          p99_ms: 28.9,
        },
      ],
    };
  }
  if (queryId === "Q2") {
    return {
      query: "Q2",
      engine: "edge-sim",
      elapsed_ms: 0.9,
      rows: [
        {
          minute_bucket: "2026-12-23T17:00:00Z",
          service_name: svc,
          p95_duration_ms: 13.8,
          span_count: 310,
        },
        {
          minute_bucket: "2026-12-23T17:01:00Z",
          service_name: svc,
          p95_duration_ms: 14.2,
          span_count: 295,
        },
      ],
    };
  }
  if (queryId === "Q3") {
    return {
      query: "Q3",
      engine: "edge-sim",
      elapsed_ms: 0.7,
      rows: [
        {
          status_code: "OK",
          service_name: svc,
          count: 1222,
          pct: 98.55,
        },
        {
          status_code: "ERROR",
          service_name: svc,
          count: 18,
          pct: 1.45,
        },
      ],
    };
  }
  return {
    query: "Q4",
    engine: "edge-sim",
    elapsed_ms: 1.1,
    rows: [
      {
        preset_id: "preset-http-500-burst",
        mean_duration_ms: 11.4,
        max_duration_ms: 42.0,
        runs: 250,
      },
      {
        preset_id: "preset-timeout-circuit",
        mean_duration_ms: 19.6,
        max_duration_ms: 61.5,
        runs: 210,
      },
    ],
  };
}

export function simulateRlvrEval(
  presetId: string,
  casesRaw?: unknown,
  seedRaw?: unknown,
): {
  reward: 0 | 1;
  passed_cases: number;
  total_cases: number;
  failed_invariant?: string;
  trace_diff?: Record<string, unknown>;
} {
  const totalCases =
    typeof casesRaw === "number" && Number.isInteger(casesRaw) && casesRaw > 0
      ? Math.min(200, casesRaw)
      : 25;
  const seed =
    typeof seedRaw === "number" && Number.isFinite(seedRaw) ? Math.trunc(seedRaw) : 42;

  const meta = getPresetMetadata(presetId as PresetId);
  if (!meta) {
    return {
      reward: 0,
      passed_cases: 0,
      total_cases: totalCases,
      failed_invariant: "UNKNOWN_PRESET",
      trace_diff: { preset_id: presetId, seed },
    };
  }

  return {
    reward: 1,
    passed_cases: totalCases,
    total_cases: totalCases,
  };
}

export function simulateOfflineSpans(
  traceId = "4bf92f3577b34da6a3ce929d0e0e4736",
  limit = 10,
): {
  schema: "actguard.v1";
  total_in_ring: number;
  ring_max: 5000;
  spans: Record<string, unknown>[];
} {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const spans = PRESET_CATALOG.slice(0, Math.max(1, Math.min(limit, 5))).map((p, idx) => ({
    seq_id: String(idx + 1),
    trace_id: traceId,
    span_id: `00f067aa0ba902b${idx + 1}`,
    parent_span_id: "",
    service_name: "edge-offline-simulator",
    name: `chaos.sim.${p.fault_kind}`,
    status_code: "OK",
    start_time_ns: (nowNs + BigInt(idx * 1_000_000)).toString(),
    duration_ns: "2400000",
    attributes: {
      "span.kind": "SERVER",
      "chaos.preset_id": p.preset_id,
      "runtime.mode": "offline-simulator",
    },
  }));
  return {
    schema: "actguard.v1",
    total_in_ring: spans.length,
    ring_max: 5000,
    spans,
  };
}

export function simulateOfflineLedger(): {
  schema: "veriledger.v1";
  total_events: number;
  chain_intact: boolean;
  head_hash: string;
  events: Record<string, unknown>[];
} {
  const genesis = `sha256:${"0".repeat(64)}`;
  return {
    schema: "veriledger.v1",
    total_events: 1,
    chain_intact: true,
    head_hash: genesis,
    events: [
      {
        seq: 1,
        run_id: "offline-sim-001",
        preset_id: "preset-http-500-burst",
        idempotency_key: "idem-offline-sim-001",
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        verdict: "PASS",
        prev_hash: genesis,
        event_hash: genesis,
        created_at: new Date().toISOString(),
      },
    ],
  };
}

export function simulateOfflineChaosRun(
  presetId: string,
  idempotencyKey = "idem-offline-sim",
): Record<string, unknown> {
  return {
    schema: "actguard.v1",
    run_id: `sim-${Date.now()}`,
    preset_id: presetId,
    idempotency_key: idempotencyKey,
    status: "completed",
    verdict: "PASS",
    mode: "offline-simulator",
  };
}
