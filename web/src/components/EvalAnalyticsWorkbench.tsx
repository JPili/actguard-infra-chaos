"use client";

import React, { useState } from "react";
import type {
  ChdbAnalyticsResponse,
  ChdbQueryId,
  DemoRuntimeMode,
  PresetId,
  RlvrEvalResponse,
  SignedBenchmarkSpec,
} from "@/lib/contracts";
import {
  executeRlvrEval,
  OfflineChaosSimulator,
  queryChdbAnalytics,
  type TransportMode,
} from "@/lib/api-client";
import { PRESETS } from "@/lib/fixtures";
import { PlayIcon, ShieldCheckIcon } from "./Icons";

type WorkbenchTab = "chdb" | "rlvr" | "signed";

const WORKBENCH_TABS: ReadonlyArray<{ id: WorkbenchTab; label: string }> = [
  { id: "chdb", label: "chDB Q1..Q4 Analytics" },
  { id: "rlvr", label: "RLVR Binary Grader" },
  { id: "signed", label: "Signed U4 / U2a-CRJ" },
];

const CHDB_QUERY_OPTIONS: ReadonlyArray<{
  id: ChdbQueryId;
  label: string;
  sqlSummary: string;
}> = [
  {
    id: "Q1",
    label: "Q1 · Service Latency Percentiles (p50/p95/p99)",
    sqlSummary:
      "SELECT service_name, status_code, sum(span_count), quantileMerge(0.50/0.95/0.99) FROM actguard_latency_p95_1m SETTINGS max_memory_usage=512000000, max_execution_time=2",
  },
  {
    id: "Q2",
    label: "Q2 · 1m Bucket Rollup & Error Rate",
    sqlSummary:
      "SELECT formatDateTime(bucket_minute), service_name, sum(span_count), sumIf(ERROR), quantileMerge(0.95) FROM actguard_latency_p95_1m",
  },
  {
    id: "Q3",
    label: "Q3 · Top Slowest / Failing Operations",
    sqlSummary:
      "SELECT service_name, name, status_code, count(), avg_ms, p95_ms, max_ms FROM actguard_otel_spans ORDER BY p95_ms DESC",
  },
  {
    id: "Q4",
    label: "Q4 · Preset Breakdown & Redaction Audit",
    sqlSummary:
      "SELECT service_name, JSONExtractString(attributes, 'actguard.preset_id'), countIf([REDACTED]) FROM actguard_otel_spans",
  },
];

const SERVICE_FILTER_OPTIONS = [
  "",
  "actguard-edge",
  "chaos-engine",
  "chaos-simulator",
  "chaos-oracle",
  "veriledger",
  "otel-redactor",
] as const;

const SIGNED_BENCHMARKS: readonly SignedBenchmarkSpec[] = [
  {
    id: "u4",
    title: "U4 · 3-Node Multi-Silicon On-Demand Benchmark",
    topology:
      "bench-c3 (c3-standard-4 Xeon 8481C + GVNIC gve 1.0.0) + bench-n2-kvm (n2-standard-4 /dev/kvm Firecracker v1.10.1) + bench-e2-load (e2-standard-4 k6 + ClickHouse 27.1)",
    guardrail:
      "12 vCPU <= 32 · duration=13.47 min ($0.1252 <= $1.77) · teardown=0 instances, 0 disks · EXCLUDE_ALL_CREDITS",
    artifact_path: "benchmarks/signed/u4_run_manifest.json",
    checksum_manifest: "benchmarks/signed/sha256sums.txt",
    sha256: "9844abc66c787905eb79e920196b5cfaf7c880c3c865d5f93b6a45f7180740fd",
    executed_utc: "2026-12-23T22:25:25Z",
    status: "signed_verified",
    metrics: [
      {
        label: "k6 ActGuard / VeriLedger",
        value: "1,900.68 RPS (p50=3.47 ms, 0 err) · 637.10 RPS",
      },
      {
        label: "ClickHouse OTel Sink",
        value: "69,917 spans · 1.96 MiB ZSTD Parquet (2,058,160 B)",
      },
      {
        label: "Firecracker KVM vs wazero",
        value: "Firecracker p50=243.23 ms vs wazero p50=0.1612 ms",
      },
      {
        label: "Temporal Replay (200x)",
        value: "p50=0.4758 ms (1,420.8 ops/s) · sha256:00643e01d655",
      },
    ],
  },
  {
    id: "u2a-crj",
    title: "U2a-CRJ · Ephemeral NVIDIA L4 GPU Batch Job",
    topology:
      "Cloud Run Job (8 vCPU / 32 GiB / 1x NVIDIA L4 23,034 MiB, CUDA 12.4) · Qwen/Qwen2.5-1.5B-Instruct (bf16) + Kokoro-82M + faster-whisper/small.en",
    guardrail:
      "--max-retries=0 · --task-timeout=5400s · --no-gpu-zonal-redundancy · exec=3m3.22s",
    artifact_path: "benchmarks/signed/u2a_crj_l4_benchmark.json",
    checksum_manifest: "benchmarks/signed/sha256sums.txt",
    sha256: "8168fc36c7b19d9c676f4b2493e996211fa994415f6c8d816ebdd31effd408fe",
    executed_utc: "2026-12-23T21:29:20Z",
    status: "signed_verified",
    metrics: [
      {
        label: "Qwen2.5-1.5B TTFT & Decode",
        value: "TTFT p50=31.57 ms · 33.67 tok/s · 2979 MiB VRAM",
      },
      {
        label: "Voice GPU TTS + STT (L4)",
        value: "Kokoro p50=91.47 ms · Whisper p50=114.75 ms (697.1 MiB)",
      },
      {
        label: "Execution Metadata Digest",
        value: "sha256:b3db7cf416088fc4dee4b2d23d7dd3f33b5134c8",
      },
    ],
  },
];

interface EvalAnalyticsWorkbenchProps {
  transportMode: TransportMode;
  simulator: OfflineChaosSimulator;
  selectedPresetId: PresetId;
  onRuntimeHeaderUpdate: (
    runtime: DemoRuntimeMode | null,
    fallbackReason: string | null,
  ) => void;
}

export function EvalAnalyticsWorkbench({
  transportMode,
  simulator,
  selectedPresetId,
  onRuntimeHeaderUpdate,
}: EvalAnalyticsWorkbenchProps) {
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("chdb");

  const [queryId, setQueryId] = useState<ChdbQueryId>("Q1");
  const [serviceName, setServiceName] = useState<string>("");
  const [chdbLoading, setChdbLoading] = useState<boolean>(false);
  const [chdbError, setChdbError] = useState<string | null>(null);
  const [chdbResult, setChdbResult] = useState<ChdbAnalyticsResponse>(() =>
    simulator.queryChdb("Q1", ""),
  );

  const [rlvrPreset, setRlvrPreset] = useState<PresetId>(selectedPresetId);
  const [rlvrSeed, setRlvrSeed] = useState<number>(42);
  const [rlvrCases, setRlvrCases] = useState<number>(25);
  const [rlvrLoading, setRlvrLoading] = useState<boolean>(false);
  const [rlvrError, setRlvrError] = useState<string | null>(null);
  const [rlvrResult, setRlvrResult] = useState<RlvrEvalResponse>(() =>
    simulator.runRlvr({ preset_id: selectedPresetId, seed: 42, cases: 25 }),
  );

  const handleRunChdb = async () => {
    setChdbError(null);
    if (transportMode === "offline_simulator") {
      setChdbResult(simulator.queryChdb(queryId, serviceName));
      onRuntimeHeaderUpdate("offline-simulator", null);
      return;
    }
    setChdbLoading(true);
    try {
      const outcome = await queryChdbAnalytics({ query: queryId, serviceName });
      setChdbResult(outcome.data);
      onRuntimeHeaderUpdate(outcome.demoRuntime, outcome.fallbackReason);
    } catch (err) {
      setChdbError(
        err instanceof Error ? err.message : "Failed to query chDB endpoint",
      );
    } finally {
      setChdbLoading(false);
    }
  };

  const handleRunRlvr = async () => {
    setRlvrError(null);
    const boundedCases = Math.max(1, Math.min(200, Number(rlvrCases) || 25));
    const boundedSeed = Math.max(0, Number(rlvrSeed) || 0);
    if (transportMode === "offline_simulator") {
      setRlvrResult(
        simulator.runRlvr({
          preset_id: rlvrPreset,
          seed: boundedSeed,
          cases: boundedCases,
        }),
      );
      onRuntimeHeaderUpdate("offline-simulator", null);
      return;
    }
    setRlvrLoading(true);
    try {
      const outcome = await executeRlvrEval({
        preset_id: rlvrPreset,
        seed: boundedSeed,
        cases: boundedCases,
      });
      setRlvrResult(outcome.data);
      onRuntimeHeaderUpdate(outcome.demoRuntime, outcome.fallbackReason);
    } catch (err) {
      setRlvrError(
        err instanceof Error ? err.message : "Failed to execute RLVR eval",
      );
    } finally {
      setRlvrLoading(false);
    }
  };

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % WORKBENCH_TABS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + WORKBENCH_TABS.length) % WORKBENCH_TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = WORKBENCH_TABS.length - 1;
    }
    if (nextIndex === null) {
      return;
    }
    event.preventDefault();
    const nextTab = WORKBENCH_TABS[nextIndex]!;
    setActiveTab(nextTab.id);
    const nextBtn =
      event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(
        `[data-testid="workbench-tab-${nextTab.id}"]`,
      );
    nextBtn?.focus();
  };

  const activeQueryMeta =
    CHDB_QUERY_OPTIONS.find((q) => q.id === queryId) ?? CHDB_QUERY_OPTIONS[0]!;
  const columns =
    chdbResult.rows.length > 0 ? Object.keys(chdbResult.rows[0]!) : [];

  return (
    <section
      className="sheet-panel"
      aria-label="chDB Analytics, RLVR Binary Grader, and Signed Silicon Benchmarks"
      data-testid="eval-analytics-workbench"
    >
      <div className="sheet-header">
        <div className="sheet-header-group">
          <h2 className="sheet-heading">
            chDB OTel Analytics, RLVR Grader &amp; Signed Artifacts
          </h2>
          <span className="badge">{chdbResult.engine}</span>
        </div>

        <div
          className="tab-bar"
          role="tablist"
          aria-label="Analytics and Evaluation Tabs"
        >
          {WORKBENCH_TABS.map((tab, index) => {
            const isActive = tab.id === activeTab;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                className="tab-btn"
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, index)}
                data-testid={`workbench-tab-${tab.id}`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {activeTab === "chdb" && (
        <div data-testid="chdb-panel">
          <div className="form-inline">
            <div className="field-group">
              <label className="field-label" htmlFor="chdb-query-select">
                Parameterized Query (Q1..Q4)
              </label>
              <select
                id="chdb-query-select"
                className="field-select"
                value={queryId}
                onChange={(e) => setQueryId(e.target.value as ChdbQueryId)}
              >
                {CHDB_QUERY_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="field-group">
              <label className="field-label" htmlFor="chdb-service-select">
                service_name Parameter
              </label>
              <select
                id="chdb-service-select"
                className="field-select"
                value={serviceName}
                onChange={(e) => setServiceName(e.target.value)}
              >
                {SERVICE_FILTER_OPTIONS.map((svc) => (
                  <option key={svc || "__all__"} value={svc}>
                    {svc || "All services ({service_name:String} = '')"}
                  </option>
                ))}
              </select>
            </div>

            <div className="action-controls">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleRunChdb()}
                disabled={chdbLoading}
                data-testid="run-chdb-btn"
              >
                <PlayIcon size={14} />
                {chdbLoading ? "Querying..." : "Run chDB Query"}
              </button>
            </div>
          </div>

          <div className="sheet-footer">
            <div className="inline-alert">
              <span className="mono">{activeQueryMeta.sqlSummary}</span>
              <span className="badge">
                {chdbResult.engine} · {chdbResult.elapsed_ms.toFixed(2)} ms ·{" "}
                {chdbResult.rows.length} rows
              </span>
            </div>
            {chdbError && (
              <div className="inline-alert inline-alert--error">
                <span>{chdbError}</span>
              </div>
            )}
          </div>

          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  {columns.map((col) => (
                    <th key={col} scope="col">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {chdbResult.rows.map((row, idx) => (
                  <tr key={idx}>
                    {columns.map((col) => (
                      <td key={col} className="mono">
                        {String(row[col] ?? "")}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === "rlvr" && (
        <div data-testid="rlvr-panel">
          <div className="form-inline">
            <div className="field-group">
              <label className="field-label" htmlFor="rlvr-preset-select">
                Preset Under Verification
              </label>
              <select
                id="rlvr-preset-select"
                className="field-select"
                value={rlvrPreset}
                onChange={(e) => setRlvrPreset(e.target.value as PresetId)}
              >
                {PRESETS.map((p) => (
                  <option key={p.preset_id} value={p.preset_id}>
                    {p.preset_id}
                  </option>
                ))}
              </select>
            </div>

            <div className="field-group field-group--small">
              <label className="field-label" htmlFor="rlvr-seed-input">
                Hypothesis Seed
              </label>
              <input
                id="rlvr-seed-input"
                type="number"
                min={0}
                max={2147483647}
                className="field-input"
                value={rlvrSeed}
                onChange={(e) => setRlvrSeed(Number(e.target.value))}
              />
            </div>

            <div className="field-group field-group--small">
              <label className="field-label" htmlFor="rlvr-cases-input">
                Cases (1..200)
              </label>
              <input
                id="rlvr-cases-input"
                type="number"
                min={1}
                max={200}
                className="field-input"
                value={rlvrCases}
                onChange={(e) => setRlvrCases(Number(e.target.value))}
              />
            </div>

            <div className="action-controls">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleRunRlvr()}
                disabled={rlvrLoading}
                data-testid="run-rlvr-btn"
              >
                <ShieldCheckIcon size={14} />
                {rlvrLoading ? "Grading..." : "Run RLVR Eval"}
              </button>
            </div>
          </div>

          <div className="oracle-summary-strip">
            <div className="oracle-summary-cell">
              <span className="oracle-summary-key">Binary Reward</span>
              <span
                className={`badge ${
                  rlvrResult.reward === 1 ? "badge--pass" : "badge--fail"
                }`}
                data-testid="rlvr-reward-badge"
              >
                reward = {rlvrResult.reward}
              </span>
            </div>
            <div className="oracle-summary-cell">
              <span className="oracle-summary-key">Property Cases</span>
              <span className="oracle-summary-val">
                {rlvrResult.passed_cases} / {rlvrResult.total_cases} passed
              </span>
            </div>
            <div className="oracle-summary-cell">
              <span className="oracle-summary-key">Oracle Mode</span>
              <span className="oracle-summary-val">
                Hypothesis + Shadow OTel Diff (0 LLM)
              </span>
            </div>
            <div className="oracle-summary-cell">
              <span className="oracle-summary-key">Failed Invariant</span>
              <span className="oracle-summary-val">
                {rlvrResult.failed_invariant ?? "none"}
              </span>
            </div>
          </div>

          {rlvrError && (
            <div className="sheet-footer">
              <div className="inline-alert inline-alert--error">
                <span>{rlvrError}</span>
              </div>
            </div>
          )}

          {rlvrResult.trace_diff && (
            <div className="sheet-footer">
              <pre className="code-block">
                <code>{JSON.stringify(rlvrResult.trace_diff, null, 2)}</code>
              </pre>
            </div>
          )}
        </div>
      )}

      {activeTab === "signed" && (
        <div data-testid="signed-benchmarks-panel">
          <div className="signed-grid">
            {SIGNED_BENCHMARKS.map((item) => (
              <article key={item.id} className="signed-card">
                <div className="preset-title-row">
                  <h3 className="preset-title">{item.title}</h3>
                  <span className="badge badge--pass">
                    SIGNED · SHA-256 VERIFIED
                  </span>
                </div>
                <p className="preset-desc">{item.topology}</p>
                <div className="attr-grid">
                  {item.metrics.map((metric) => (
                    <React.Fragment key={metric.label}>
                      <span className="attr-key">{metric.label}</span>
                      <span className="attr-val">{metric.value}</span>
                    </React.Fragment>
                  ))}
                  <span className="attr-key">Guardrails</span>
                  <span className="attr-val">{item.guardrail}</span>
                  <span className="attr-key">Artifact URI</span>
                  <span className="attr-val">{item.artifact_path}</span>
                  <span className="attr-key">SHA-256</span>
                  <span className="attr-val">sha256:{item.sha256}</span>
                  <span className="attr-key">Checksum Proof</span>
                  <span className="attr-val">
                    {item.checksum_manifest} ({item.executed_utc})
                  </span>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
