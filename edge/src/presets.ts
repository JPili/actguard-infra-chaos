export type PresetId =
  | "preset-http-500-burst"
  | "preset-cold-start-202"
  | "preset-duplicate-webhook"
  | "preset-timeout-circuit"
  | "preset-tamper-reject";

export interface PresetMetadata {
  readonly preset_id: PresetId;
  readonly title: string;
  readonly fault_kind: string;
  readonly expected_verdict: "PASS" | "FAIL";
  readonly standalone_span_count: number;
}

export const PRESET_CATALOG: readonly PresetMetadata[] = [
  {
    preset_id: "preset-http-500-burst",
    title: "Upstream 500 Burst & Bounded Retry",
    fault_kind: "http_500_burst",
    expected_verdict: "PASS",
    standalone_span_count: 6,
  },
  {
    preset_id: "preset-cold-start-202",
    title: "Cold-Start 202 Wake & Single-Flight Latch",
    fault_kind: "cold_start_202",
    expected_verdict: "PASS",
    standalone_span_count: 4,
  },
  {
    preset_id: "preset-duplicate-webhook",
    title: "Duplicate Stripe Test Webhook Replay (whsec_test_*)",
    fault_kind: "duplicate_webhook",
    expected_verdict: "PASS",
    standalone_span_count: 4,
  },
  {
    preset_id: "preset-timeout-circuit",
    title: "Downstream Timeout & Deterministic Circuit Trip",
    fault_kind: "timeout_circuit",
    expected_verdict: "PASS",
    standalone_span_count: 4,
  },
  {
    preset_id: "preset-tamper-reject",
    title: "Ledger Tamper & Secret-Leak Rejection Probe",
    fault_kind: "tamper_reject",
    expected_verdict: "PASS",
    standalone_span_count: 3,
  },
] as const;

export const ALLOWED_PRESET_IDS: ReadonlySet<string> = new Set(
  PRESET_CATALOG.map((p) => p.preset_id),
);

export function isAllowedPresetId(value: unknown): value is PresetId {
  return typeof value === "string" && ALLOWED_PRESET_IDS.has(value);
}

export function getPresetMetadata(presetId: PresetId): PresetMetadata | undefined {
  return PRESET_CATALOG.find((p) => p.preset_id === presetId);
}
