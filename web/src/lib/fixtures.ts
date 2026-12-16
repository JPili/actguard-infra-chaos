import type {
  ChaosRunResponse,
  LedgerEvent,
  ManifestIndex,
  OtelSpan,
  PresetDefinition,
  PresetId,
  WarmupAcceptedResponse,
} from "./contracts";
import { computeLedgerEventHash, GENESIS_PREV_HASH } from "./sha256";

export const PRESETS: readonly PresetDefinition[] = [
  {
    preset_id: "preset-http-500-burst",
    title: "Upstream 500 Burst & Bounded Retry",
    fault_kind: "http_500_burst",
    description:
      "Injects 3 consecutive upstream 503/500 faults and verifies bounded retry recovery on attempt 4 with 1 committed ledger entry.",
    expected_verdict: "PASS",
    expected_assertions: [
      { name: "bounded_retry_recovery", expected: "<= 4 attempts" },
      { name: "zero_double_write", expected: "1 committed ledger entry" },
      { name: "ledger_chain_valid", expected: "chain_intact=true" },
    ],
    expected_spans: [
      { span_name: "engine.chaos.run", service_name: "chaos-engine", kind: "SERVER", status_code: "OK" },
      { span_name: "target.attempt#1", service_name: "chaos-simulator", kind: "CLIENT", status_code: "ERROR" },
      { span_name: "target.attempt#2", service_name: "chaos-simulator", kind: "CLIENT", status_code: "ERROR" },
      { span_name: "target.attempt#3", service_name: "chaos-simulator", kind: "CLIENT", status_code: "ERROR" },
      { span_name: "target.attempt#4", service_name: "chaos-simulator", kind: "CLIENT", status_code: "OK" },
      { span_name: "ledger.commit", service_name: "veriledger", kind: "INTERNAL", status_code: "OK" },
    ],
  },
  {
    preset_id: "preset-cold-start-202",
    title: "Cold-Start 202 Wake & Single-Flight Latch",
    fault_kind: "cold_start_202",
    description:
      "Forces HTTP 202 warming_up (retry_after_ms=3000) on first trigger and converges cleanly on poll 2 without hanging connections.",
    expected_verdict: "PASS",
    expected_assertions: [
      { name: "non_blocking_202_contract", expected: "HTTP 202 retry_after_ms=3000" },
      { name: "single_flight_dedup", expected: "1 wake cycle" },
      { name: "ledger_chain_valid", expected: "chain_intact=true" },
    ],
    expected_spans: [
      { span_name: "engine.warmup.accepted", service_name: "chaos-engine", kind: "SERVER", status_code: "OK" },
      { span_name: "engine.warmup.ready", service_name: "chaos-engine", kind: "INTERNAL", status_code: "OK" },
      { span_name: "engine.chaos.run", service_name: "chaos-engine", kind: "SERVER", status_code: "OK" },
      { span_name: "ledger.commit", service_name: "veriledger", kind: "INTERNAL", status_code: "OK" },
    ],
  },
  {
    preset_id: "preset-duplicate-webhook",
    title: "Duplicate Stripe Test Webhook Replay (whsec_test_*)",
    fault_kind: "duplicate_webhook",
    description:
      "Delivers identical HMAC-signed whsec_test_* webhook event twice with the same idempotency_key, asserting zero double-write and header redaction.",
    expected_verdict: "PASS",
    expected_assertions: [
      { name: "zero_double_write", expected: "commits == 1" },
      { name: "idempotent_replay_true", expected: "idempotent_replay=true" },
      { name: "header_redaction_verified", expected: "[REDACTED]" },
    ],
    expected_spans: [
      { span_name: "engine.webhook.verify", service_name: "chaos-engine", kind: "SERVER", status_code: "OK" },
      { span_name: "engine.dedup.hit1", service_name: "chaos-engine", kind: "INTERNAL", status_code: "OK" },
      { span_name: "engine.dedup.hit2", service_name: "chaos-engine", kind: "INTERNAL", status_code: "OK" },
      { span_name: "ledger.commit", service_name: "veriledger", kind: "INTERNAL", status_code: "OK" },
    ],
  },
  {
    preset_id: "preset-timeout-circuit",
    title: "Downstream Timeout & Deterministic Circuit Trip",
    fault_kind: "timeout_circuit",
    description:
      "Simulates downstream stall exceeding 1500ms deadline twice and verifies deterministic circuit open with zero orphan ledger writes.",
    expected_verdict: "PASS",
    expected_assertions: [
      { name: "deadline_enforced", expected: "<= 1600ms" },
      { name: "circuit_breaker_open", expected: "circuit_state=OPEN" },
      { name: "zero_orphan_writes", expected: "0 orphan writes" },
    ],
    expected_spans: [
      { span_name: "engine.chaos.run", service_name: "chaos-engine", kind: "SERVER", status_code: "OK" },
      { span_name: "target.call.timeout#1", service_name: "chaos-simulator", kind: "CLIENT", status_code: "ERROR" },
      { span_name: "target.call.timeout#2", service_name: "chaos-simulator", kind: "CLIENT", status_code: "ERROR" },
      { span_name: "oracle.circuit_open", service_name: "chaos-oracle", kind: "INTERNAL", status_code: "OK" },
    ],
  },
  {
    preset_id: "preset-tamper-reject",
    title: "Ledger Tamper & Secret-Leak Rejection Probe",
    fault_kind: "tamper_reject",
    description:
      "Executes an internal ledger tamper and sensitive header probe, verifying defensive 400/422 rejection, [REDACTED] attributes, and intact SHA-256 chain.",
    expected_verdict: "PASS",
    expected_assertions: [
      { name: "tamper_detected_rejected", expected: "internal 400/422 rejected" },
      { name: "sensitive_headers_redacted", expected: "[REDACTED]" },
      { name: "ledger_chain_unbroken", expected: "chain_intact=true" },
    ],
    expected_spans: [
      { span_name: "engine.chaos.run", service_name: "chaos-engine", kind: "SERVER", status_code: "OK" },
      { span_name: "engine.integrity.reject", service_name: "chaos-engine", kind: "INTERNAL", status_code: "ERROR" },
      { span_name: "otel.redactor.scrub", service_name: "otel-redactor", kind: "INTERNAL", status_code: "OK" },
    ],
  },
];

export const BASELINE_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
export const BASELINE_RUN_ID = "run-http500-0001";
export const BASELINE_IDEM_KEY = "idem-9f8e7d6c5b4a3210";

const BASE_START_NS = 1_765_926_000_000_000_000;

export function buildSpansForPreset(
  presetId: PresetId,
  traceId: string,
  startRingId = 1,
  includeEdgeSpan = true,
): OtelSpan[] {
  const edgeSpanId = "e100000000000001";
  const rootSpanId = "00f067aa0ba902b7";

  if (presetId === "preset-http-500-burst") {
    const engineSpans: OtelSpan[] = [
      {
        ring_id: startRingId + (includeEdgeSpan ? 1 : 0),
        trace_id: traceId,
        span_id: rootSpanId,
        parent_span_id: includeEdgeSpan ? edgeSpanId : null,
        service_name: "chaos-engine",
        span_name: "engine.chaos.run",
        kind: "SERVER",
        status_code: "OK",
        start_time_ns: BASE_START_NS + 2_200_000,
        duration_ns: 46_800_000,
        attributes: {
          "actguard.preset_id": presetId,
          "actguard.target_mode": "standalone_simulator",
          "http.request.headers": {
            "content-type": "application/json",
            "x-origin-secret": "[REDACTED]",
            authorization: "[REDACTED]",
            "traceparent": `00-${traceId}-${rootSpanId}-01`,
          },
        },
      },
      {
        ring_id: startRingId + (includeEdgeSpan ? 2 : 1),
        trace_id: traceId,
        span_id: "1100000000000001",
        parent_span_id: rootSpanId,
        service_name: "chaos-simulator",
        span_name: "target.attempt#1",
        kind: "CLIENT",
        status_code: "ERROR",
        start_time_ns: BASE_START_NS + 4_500_000,
        duration_ns: 8_400_000,
        attributes: {
          "http.status_code": 503,
          "retry.attempt": 1,
          "fault.injected": "http_500_burst",
        },
      },
      {
        ring_id: startRingId + (includeEdgeSpan ? 3 : 2),
        trace_id: traceId,
        span_id: "1100000000000002",
        parent_span_id: rootSpanId,
        service_name: "chaos-simulator",
        span_name: "target.attempt#2",
        kind: "CLIENT",
        status_code: "ERROR",
        start_time_ns: BASE_START_NS + 14_200_000,
        duration_ns: 8_100_000,
        attributes: {
          "http.status_code": 500,
          "retry.attempt": 2,
          "fault.injected": "http_500_burst",
        },
      },
      {
        ring_id: startRingId + (includeEdgeSpan ? 4 : 3),
        trace_id: traceId,
        span_id: "1100000000000003",
        parent_span_id: rootSpanId,
        service_name: "chaos-simulator",
        span_name: "target.attempt#3",
        kind: "CLIENT",
        status_code: "ERROR",
        start_time_ns: BASE_START_NS + 24_000_000,
        duration_ns: 7_900_000,
        attributes: {
          "http.status_code": 503,
          "retry.attempt": 3,
          "fault.injected": "http_500_burst",
        },
      },
      {
        ring_id: startRingId + (includeEdgeSpan ? 5 : 4),
        trace_id: traceId,
        span_id: "1100000000000004",
        parent_span_id: rootSpanId,
        service_name: "chaos-simulator",
        span_name: "target.attempt#4",
        kind: "CLIENT",
        status_code: "OK",
        start_time_ns: BASE_START_NS + 33_500_000,
        duration_ns: 6_200_000,
        attributes: {
          "http.status_code": 200,
          "retry.attempt": 4,
          "recovery.mode": "bounded_retry",
        },
      },
      {
        ring_id: startRingId + (includeEdgeSpan ? 6 : 5),
        trace_id: traceId,
        span_id: "1100000000000005",
        parent_span_id: rootSpanId,
        service_name: "veriledger",
        span_name: "ledger.commit",
        kind: "INTERNAL",
        status_code: "OK",
        start_time_ns: BASE_START_NS + 40_900_000,
        duration_ns: 6_900_000,
        attributes: {
          "veriledger.schema": "veriledger.v1",
          "veriledger.double_write_guard": "UNIQUE(idempotency_key)+advisory_lock",
          "http.request.headers": {
            cookie: "[REDACTED]",
            "x-api-key": "[REDACTED]",
          },
        },
      },
    ];

    if (!includeEdgeSpan) {
      return engineSpans;
    }

    return [
      {
        ring_id: startRingId,
        trace_id: traceId,
        span_id: edgeSpanId,
        parent_span_id: null,
        service_name: "actguard-edge",
        span_name: "edge.ingress",
        kind: "SERVER",
        status_code: "OK",
        start_time_ns: BASE_START_NS,
        duration_ns: 50_400_000,
        attributes: {
          "http.method": "POST",
          "http.route": "/api/chaos/run",
          "http.status_code": 200,
          "edge.rate_limit_ip": "6/60s",
          "edge.global_gate_cap": "30/60s",
          "http.request.headers": {
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
            authorization: "[REDACTED]",
            cookie: "[REDACTED]",
            "x-origin-secret": "[REDACTED]",
          },
        },
      },
      ...engineSpans,
    ];
  }

  const spec = PRESETS.find((p) => p.preset_id === presetId) ?? PRESETS[0]!;
  const spans: OtelSpan[] = [];
  let cursorRing = startRingId;
  const totalNs = 42_000_000;

  if (includeEdgeSpan) {
    spans.push({
      ring_id: cursorRing,
      trace_id: traceId,
      span_id: edgeSpanId,
      parent_span_id: null,
      service_name: "actguard-edge",
      span_name:
        presetId === "preset-cold-start-202"
          ? "edge.gate.wake"
          : presetId === "preset-duplicate-webhook"
            ? "edge.webhook.verify"
            : "edge.ingress",
      kind: "SERVER",
      status_code: "OK",
      start_time_ns: BASE_START_NS,
      duration_ns: totalNs,
      attributes: {
        "http.method": "POST",
        "http.route":
          presetId === "preset-duplicate-webhook"
            ? "/api/webhooks/stripe-test"
            : "/api/chaos/run",
        "http.status_code": presetId === "preset-cold-start-202" ? 202 : 200,
        "http.request.headers": {
          authorization: "[REDACTED]",
          cookie: "[REDACTED]",
          "x-origin-secret": "[REDACTED]",
          ...(presetId === "preset-duplicate-webhook"
            ? { "stripe-signature": "[REDACTED]" }
            : {}),
        },
      },
    });
    cursorRing += 1;
  }

  const stepNs = Math.floor((totalNs - 6_000_000) / Math.max(1, spec.expected_spans.length));
  spec.expected_spans.forEach((item, index) => {
    const isRootEngine = index === 0;
    const spanId = isRootEngine
      ? rootSpanId
      : `22000000000000${String(index + 1).padStart(2, "0")}`;
    const startNs = isRootEngine
      ? BASE_START_NS + 2_000_000
      : BASE_START_NS + 3_500_000 + index * stepNs;
    const durNs = isRootEngine ? totalNs - 4_000_000 : Math.max(3_200_000, stepNs - 1_200_000);

    spans.push({
      ring_id: cursorRing + index,
      trace_id: traceId,
      span_id: spanId,
      parent_span_id: isRootEngine
        ? includeEdgeSpan
          ? edgeSpanId
          : null
        : rootSpanId,
      service_name: item.service_name,
      span_name: item.span_name,
      kind: item.kind,
      status_code: item.status_code,
      start_time_ns: startNs,
      duration_ns: durNs,
      attributes: {
        "actguard.preset_id": presetId,
        "actguard.fault_kind": spec.fault_kind,
        ...(item.span_name === "otel.redactor.scrub" ||
        item.span_name === "engine.webhook.verify"
          ? {
              "http.request.headers": {
                authorization: "[REDACTED]",
                "x-origin-secret": "[REDACTED]",
                "stripe-signature": "[REDACTED]",
              },
            }
          : {}),
        ...(item.status_code === "ERROR"
          ? { "error.captured": true, "oracle.expected_fault": true }
          : {}),
      },
    });
  });

  return spans;
}

export const BASELINE_LEDGER_EVENT: LedgerEvent = (() => {
  const base = {
    seq: 1,
    run_id: BASELINE_RUN_ID,
    preset_id: "preset-http-500-burst" as PresetId,
    idempotency_key: BASELINE_IDEM_KEY,
    trace_id: BASELINE_TRACE_ID,
    verdict: "PASS" as const,
    prev_hash: GENESIS_PREV_HASH,
    created_at: "2026-12-16T22:55:00Z",
  };
  return {
    ...base,
    event_hash: computeLedgerEventHash(base),
  };
})();

export const BASELINE_CHAOS_RUN: ChaosRunResponse = {
  schema: "actguard.v1",
  run_id: BASELINE_RUN_ID,
  preset_id: "preset-http-500-burst",
  status: "completed",
  idempotent_replay: false,
  trace_id: BASELINE_TRACE_ID,
  traceparent: `00-${BASELINE_TRACE_ID}-00f067aa0ba902b7-01`,
  fault_injected: {
    kind: "http_500_burst",
    count: 3,
    recovered_on_attempt: 4,
  },
  oracle_verdict: {
    verdict: "PASS",
    oracle_mode: "exogenous_deterministic",
    assertions: [
      {
        name: "bounded_retry_recovery",
        passed: true,
        expected: "<= 4 attempts",
        actual: "4 attempts",
      },
      {
        name: "zero_double_write",
        passed: true,
        expected: "1 committed ledger entry",
        actual: "1 committed ledger entry",
      },
      {
        name: "ledger_chain_valid",
        passed: true,
        expected: "chain_intact=true",
        actual: "chain_intact=true",
      },
    ],
  },
  ledger_head: {
    seq: BASELINE_LEDGER_EVENT.seq,
    event_hash: BASELINE_LEDGER_EVENT.event_hash,
    prev_hash: BASELINE_LEDGER_EVENT.prev_hash,
  },
  spans_recorded: 6,
};

export const BASELINE_SPANS: OtelSpan[] = buildSpansForPreset(
  "preset-http-500-burst",
  BASELINE_TRACE_ID,
  1,
  true,
);

export const HOOK_WARMUP_PAYLOAD: WarmupAcceptedResponse = {
  status: "warming_up",
  phase: "engine_warmup",
  retry_after_ms: 3000,
  attempt: 1,
  trace_id: BASELINE_TRACE_ID,
  idempotency_key: "idem-coldstart-202a",
};

export const HYDRATED_MANIFEST_INDEX: ManifestIndex = {
  schema: "actguard.manifests.v1",
  total: 4,
  manifests: [
    {
      id: "charts__actguard__Chart.yaml",
      category: "helm",
      source_path: "charts/actguard/Chart.yaml",
      public_path: "/manifests/charts/actguard/Chart.yaml",
      bytes: 286,
      sha256: "preview-m3-helm-chart",
    },
    {
      id: "infra__gcp__main.tf",
      category: "gcp",
      source_path: "infra/gcp/main.tf",
      public_path: "/manifests/infra/gcp/main.tf",
      bytes: 612,
      sha256: "preview-m3-gcp-tofu",
    },
    {
      id: "infra__aws__main.tf",
      category: "aws",
      source_path: "infra/aws/main.tf",
      public_path: "/manifests/infra/aws/main.tf",
      bytes: 590,
      sha256: "preview-m3-aws-tofu",
    },
    {
      id: "docker__Dockerfile",
      category: "docker",
      source_path: "docker/Dockerfile",
      public_path: "/manifests/docker/Dockerfile",
      bytes: 548,
      sha256: "preview-m3-docker",
    },
  ],
};

export const INITIAL_MANIFEST_SNIPPETS: Record<string, string> = {
  "/manifests/charts/actguard/Chart.yaml": `apiVersion: v2
name: actguard
description: ActGuard Chaos Engine & Pure-HTTP OTel Collector Helm Chart
type: application
version: 0.1.0
appVersion: "0.1.0"
# Pod security defaults: runAsNonRoot=true, runAsUser=10001, readOnlyRootFilesystem=true
# Includes PDB, HPA (autoscaling/v2), and default-deny NetworkPolicy`,
  "/manifests/infra/gcp/main.tf": `# Zero-idle GCP OpenTofu architecture (enable_ephemeral_gke = false by default)
# Cloud Run v2 (--use-http2 / h2c on port 8000, min_instance_count = 0)
# Spot GKE Autopilot (0.25 vCPU / 512 MiB) burst gated <= 4h TTL and <= $8.00 cap
# Zero idle GKE, Cloud SQL, Cloud NAT, External ALB, or GCE VMs`,
  "/manifests/infra/aws/main.tf": `# Dual-cloud AWS OpenTofu architecture (verified via native mock_provider "aws" {})
# Isolated VPC subnets, IAM IRSA OIDC role, encrypted private RDS PostgreSQL,
# TLS-enforced MSK cluster, and EKS/ECS compute definitions`,
  "/manifests/docker/Dockerfile": `# Consolidated <= 512 MB / 0.1 vCPU multi-stage sandbox
# Stage 1: Go PID 1 signal-reaping supervisor (lazy-spawns FastAPI on port 8001)
# Stage 2: Pure-Rust musl veriledger-verify CLI (veriledger.v1 SHA-256 verifier)
# Stage 3: python:3.12-slim non-root 10001, MALLOC_ARENA_MAX=2, zero grpcio`,
};
