export const PRESET_IDS = [
  "preset-http-500-burst",
  "preset-cold-start-202",
  "preset-duplicate-webhook",
  "preset-timeout-circuit",
  "preset-tamper-reject",
] as const;

export type PresetId = (typeof PRESET_IDS)[number];

export type SpanKind = "SERVER" | "CLIENT" | "INTERNAL" | "PRODUCER" | "CONSUMER";
export type SpanStatusCode = "OK" | "ERROR" | "UNSET";
export type VerdictStatus = "PASS" | "FAIL";
export type ConsoleHookState =
  | "default"
  | "warming_up"
  | "oracle_pass"
  | "waterfall_inspect";

export interface ExpectedAssertionSpec {
  name: string;
  expected: string;
}

export interface ExpectedSpanSpec {
  span_name: string;
  service_name: string;
  kind: SpanKind;
  status_code: SpanStatusCode;
}

export interface PresetDefinition {
  preset_id: PresetId;
  title: string;
  fault_kind: string;
  description: string;
  expected_verdict: VerdictStatus;
  expected_assertions: ExpectedAssertionSpec[];
  expected_spans: ExpectedSpanSpec[];
}

export interface ChaosRunRequest {
  preset_id: PresetId;
  idempotency_key: string;
  target_mode: "standalone_simulator";
  simulate_cold_start: boolean;
  traceparent?: string;
}

export interface WarmupAcceptedResponse {
  status: "warming_up";
  phase: "edge_wake" | "engine_warmup";
  retry_after_ms: 3000;
  attempt: number;
  trace_id: string;
  idempotency_key: string;
}

export interface OracleAssertion {
  name: string;
  passed: boolean;
  expected: string;
  actual: string;
}

export interface OracleVerdict {
  verdict: VerdictStatus;
  oracle_mode: "exogenous_deterministic";
  assertions: OracleAssertion[];
}

export interface LedgerHeadSummary {
  seq: number;
  event_hash: string;
  prev_hash: string;
}

export interface FaultInjected {
  kind: string;
  [key: string]: unknown;
}

export interface ChaosRunResponse {
  schema: "actguard.v1";
  run_id: string;
  preset_id: PresetId;
  status: "completed";
  idempotent_replay: boolean;
  trace_id: string;
  traceparent: string;
  fault_injected: FaultInjected;
  oracle_verdict: OracleVerdict;
  ledger_head: LedgerHeadSummary;
  spans_recorded: number;
}

export interface OtelSpan {
  ring_id: number;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  service_name: string;
  span_name: string;
  kind: SpanKind;
  status_code: SpanStatusCode;
  start_time_ns: number;
  duration_ns: number;
  attributes: Record<string, unknown>;
}

export interface SpansListResponse {
  schema: "actguard.v1";
  total_in_ring: number;
  ring_max: 5000;
  spans: OtelSpan[];
}

export interface LedgerEvent {
  seq: number;
  run_id: string;
  preset_id: PresetId;
  idempotency_key: string;
  trace_id: string;
  verdict: VerdictStatus;
  prev_hash: string;
  event_hash: string;
  created_at: string;
}

export interface LedgerListResponse {
  schema: "veriledger.v1";
  total_events: number;
  chain_intact: boolean;
  head_hash: string;
  events: LedgerEvent[];
}

export interface LedgerVerifyResponse {
  schema: "veriledger.v1";
  total_events: number;
  chain_intact: boolean;
  head_hash: string;
  broken_at_seq?: number | null;
}

export interface ErrorEnvelope {
  schema: "actguard.v1";
  error_code: string;
  code: string;
  message: string;
  trace_id: string;
}

export type ManifestCategory = "helm" | "gcp" | "aws" | "docker";

export interface ManifestIndexItem {
  id: string;
  category: ManifestCategory;
  source_path: string;
  public_path: string;
  bytes: number;
  sha256: string;
}

export interface ManifestIndex {
  schema: "actguard.manifests.v1";
  total: number;
  manifests: ManifestIndexItem[];
}
