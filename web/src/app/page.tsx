"use client";

import React, { useEffect, useRef, useState } from "react";
import { ArtifactExplorer } from "@/components/ArtifactExplorer";
import { EvalAnalyticsWorkbench } from "@/components/EvalAnalyticsWorkbench";
import { OracleVerdictBanner } from "@/components/OracleVerdictBanner";
import { PresetRunnerRail } from "@/components/PresetRunnerRail";
import { SpanInspector } from "@/components/SpanInspector";
import { SuiteNavStrip } from "@/components/SuiteNavStrip";
import { TopUtilityBar } from "@/components/TopUtilityBar";
import {
  computeTraceTotalDurationNs,
  formatDurationFromNs,
  TraceWaterfall,
} from "@/components/TraceWaterfall";
import { WarmupBanner } from "@/components/WarmupBanner";
import {
  buildTraceparent,
  executeChaosRun,
  fetchLiveSnapshot,
  generateIdempotencyKey,
  MAX_POLL_ATTEMPTS,
  OfflineChaosSimulator,
  verifyLedgerChain,
  type ChaosRunnerState,
  type TransportMode,
} from "@/lib/api-client";
import type {
  ConsoleHookState,
  DemoRuntimeMode,
  PresetId,
} from "@/lib/contracts";
import {
  BASELINE_CHAOS_RUN,
  BASELINE_IDEM_KEY,
  BASELINE_LEDGER_EVENT,
  BASELINE_SPANS,
  buildSpansForPreset,
  HOOK_WARMUP_PAYLOAD,
  PRESETS,
} from "@/lib/fixtures";
import { computeLedgerEventHash } from "@/lib/sha256";

function createInitialRunnerState(): ChaosRunnerState {
  return {
    status: "completed",
    phase: null,
    attempt: 0,
    maxAttempts: MAX_POLL_ATTEMPTS,
    retryAfterMs: 3000,
    remainingMs: 0,
    traceId: BASELINE_CHAOS_RUN.trace_id,
    idempotencyKey: BASELINE_IDEM_KEY,
    result: BASELINE_CHAOS_RUN,
    spans: BASELINE_SPANS,
    ledger: [BASELINE_LEDGER_EVENT],
    chainIntact: true,
    error: null,
  };
}

export default function ConsolePage() {
  const simulatorRef = useRef<OfflineChaosSimulator | null>(null);
  if (!simulatorRef.current) {
    simulatorRef.current = new OfflineChaosSimulator();
  }
  const abortRef = useRef<AbortController | null>(null);
  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const [transportMode, setTransportMode] =
    useState<TransportMode>("offline_simulator");
  const [demoRuntime, setDemoRuntime] =
    useState<DemoRuntimeMode>("offline-simulator");
  const [fallbackReason, setFallbackReason] = useState<string | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<PresetId>(
    "preset-http-500-burst",
  );
  const [idempotencyKey, setIdempotencyKey] = useState<string>(
    "idem-http500-demo01",
  );
  const [simulateColdStart, setSimulateColdStart] = useState<boolean>(false);
  const [runnerState, setRunnerState] = useState<ChaosRunnerState>(
    createInitialRunnerState,
  );
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(
    BASELINE_SPANS[0]?.span_id ?? null,
  );
  const [hookState, setHookState] = useState<ConsoleHookState>("default");
  const [verifyingChain, setVerifyingChain] = useState<boolean>(false);

  const stopCountdown = () => {
    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const rawState = new URLSearchParams(window.location.search).get("state");
    if (rawState === "warming_up") {
      setHookState("warming_up");
      setSelectedPresetId("preset-cold-start-202");
      setIdempotencyKey(HOOK_WARMUP_PAYLOAD.idempotency_key);
      setSimulateColdStart(true);
      setRunnerState((prev) => ({
        ...prev,
        status: "warming_up",
        phase: "engine_warmup",
        attempt: 1,
        maxAttempts: MAX_POLL_ATTEMPTS,
        retryAfterMs: 3000,
        remainingMs: 2400,
        traceId: HOOK_WARMUP_PAYLOAD.trace_id,
        idempotencyKey: HOOK_WARMUP_PAYLOAD.idempotency_key,
        error: null,
      }));
    } else if (rawState === "oracle_pass") {
      setHookState("oracle_pass");
      setSelectedPresetId("preset-duplicate-webhook");
      const replayKey = "idem-webhook-replay02";
      setIdempotencyKey(replayKey);
      const traceId = "77a1b2c3d4e5f60718293a4b5c6d7e8f";
      const spans = buildSpansForPreset(
        "preset-duplicate-webhook",
        traceId,
        8,
        true,
      );
      const secondEventBase = {
        seq: 2,
        run_id: "run-duplicate-webhook-0002",
        preset_id: "preset-duplicate-webhook" as const,
        idempotency_key: replayKey,
        trace_id: traceId,
        verdict: "PASS" as const,
        prev_hash: BASELINE_LEDGER_EVENT.event_hash,
        created_at: "2026-12-16T22:58:00Z",
      };
      const secondEvent = {
        ...secondEventBase,
        event_hash: computeLedgerEventHash(secondEventBase),
      };
      setRunnerState({
        status: "completed",
        phase: null,
        attempt: 0,
        maxAttempts: MAX_POLL_ATTEMPTS,
        retryAfterMs: 3000,
        remainingMs: 0,
        traceId,
        idempotencyKey: replayKey,
        result: {
          schema: "actguard.v1",
          run_id: secondEvent.run_id,
          preset_id: "preset-duplicate-webhook",
          status: "completed",
          idempotent_replay: true,
          trace_id: traceId,
          traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
          fault_injected: {
            kind: "duplicate_webhook",
            deliveries: 2,
            commits: 1,
          },
          oracle_verdict: {
            verdict: "PASS",
            oracle_mode: "exogenous_deterministic",
            assertions: [
              {
                name: "zero_double_write",
                passed: true,
                expected: "commits == 1",
                actual: "commits == 1",
              },
              {
                name: "idempotent_replay_true",
                passed: true,
                expected: "idempotent_replay=true",
                actual: "idempotent_replay=true",
              },
              {
                name: "header_redaction_verified",
                passed: true,
                expected: "[REDACTED]",
                actual: "[REDACTED]",
              },
            ],
          },
          ledger_head: {
            seq: secondEvent.seq,
            event_hash: secondEvent.event_hash,
            prev_hash: secondEvent.prev_hash,
          },
          spans_recorded: 4,
        },
        spans,
        ledger: [BASELINE_LEDGER_EVENT, secondEvent],
        chainIntact: true,
        error: null,
      });
      setSelectedSpanId(spans[0]?.span_id ?? null);
    } else if (rawState === "waterfall_inspect") {
      setHookState("waterfall_inspect");
      setSelectedPresetId("preset-tamper-reject");
      const tamperKey = "idem-tamper-probe03";
      setIdempotencyKey(tamperKey);
      const traceId = "91c2d3e4f5a60718293a4b5c6d7e8f00";
      const spans = buildSpansForPreset(
        "preset-tamper-reject",
        traceId,
        12,
        true,
      );
      const redactorSpan =
        spans.find((s) => s.name === "otel.redactor.scrub") ??
        spans[0] ??
        null;
      setRunnerState({
        status: "completed",
        phase: null,
        attempt: 0,
        maxAttempts: MAX_POLL_ATTEMPTS,
        retryAfterMs: 3000,
        remainingMs: 0,
        traceId,
        idempotencyKey: tamperKey,
        result: {
          schema: "actguard.v1",
          run_id: "run-tamper-reject-0002",
          preset_id: "preset-tamper-reject",
          status: "completed",
          idempotent_replay: false,
          trace_id: traceId,
          traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
          fault_injected: {
            kind: "tamper_reject",
            tamper_rejected: true,
          },
          oracle_verdict: {
            verdict: "PASS",
            oracle_mode: "exogenous_deterministic",
            assertions: [
              {
                name: "tamper_detected_rejected",
                passed: true,
                expected: "internal 400/422 rejected",
                actual: "internal 400/422 rejected",
              },
              {
                name: "sensitive_headers_redacted",
                passed: true,
                expected: "[REDACTED]",
                actual: "[REDACTED]",
              },
              {
                name: "ledger_chain_unbroken",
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
          spans_recorded: 3,
        },
        spans,
        ledger: [BASELINE_LEDGER_EVENT],
        chainIntact: true,
        error: null,
      });
      setSelectedSpanId(redactorSpan?.span_id ?? null);
    }

    return () => {
      stopCountdown();
      abortRef.current?.abort();
    };
  }, []);

  const handleStateUpdate = (next: ChaosRunnerState) => {
    if (next.demoRuntime) {
      setDemoRuntime(next.demoRuntime);
      setFallbackReason(next.fallbackReason ?? null);
    }
    setRunnerState((prev) => ({
      ...next,
      spans: next.spans.length > 0 ? next.spans : prev.spans,
      ledger: next.ledger.length > 0 ? next.ledger : prev.ledger,
      result: next.result ?? prev.result,
    }));

    if (next.status === "warming_up") {
      stopCountdown();
      countdownTimerRef.current = setInterval(() => {
        setRunnerState((prev) => {
          if (prev.status !== "warming_up") {
            return prev;
          }
          return {
            ...prev,
            remainingMs: Math.max(0, prev.remainingMs - 200),
          };
        });
      }, 200);
    } else {
      stopCountdown();
    }

    if (next.status === "completed" && next.spans.length > 0) {
      setSelectedSpanId(next.spans[0]?.span_id ?? null);
    }
  };

  const runScenario = async (useSameKey: boolean) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const effectiveKey = useSameKey
      ? idempotencyKey
      : idempotencyKey.trim() || generateIdempotencyKey(selectedPresetId);

    if (!useSameKey && effectiveKey !== idempotencyKey) {
      setIdempotencyKey(effectiveKey);
    }

    const request = {
      preset_id: selectedPresetId,
      idempotency_key: effectiveKey,
      target_mode: "standalone_simulator" as const,
      simulate_cold_start: useSameKey ? false : simulateColdStart,
      traceparent: buildTraceparent(),
    };

    if (transportMode === "offline_simulator") {
      await simulatorRef.current!.run(request, {
        signal: controller.signal,
        warmupMs: 1200,
        onStateChange: handleStateUpdate,
      });
    } else {
      await executeChaosRun(request, {
        signal: controller.signal,
        onStateChange: handleStateUpdate,
      });
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    stopCountdown();
    setRunnerState((prev) => ({
      ...prev,
      status: "cancelled",
      remainingMs: 0,
      error: "Warm-up polling cancelled by operator.",
    }));
  };

  const handleSelectPreset = (presetId: PresetId) => {
    setSelectedPresetId(presetId);
    setIdempotencyKey(generateIdempotencyKey(presetId));
  };

  const handleResetBaseline = () => {
    abortRef.current?.abort();
    stopCountdown();
    simulatorRef.current = new OfflineChaosSimulator();
    setHookState("default");
    setDemoRuntime(
      transportMode === "offline_simulator" ? "offline-simulator" : demoRuntime,
    );
    setFallbackReason(null);
    setSelectedPresetId("preset-http-500-burst");
    setIdempotencyKey("idem-http500-demo01");
    setSimulateColdStart(false);
    setRunnerState(createInitialRunnerState());
    setSelectedSpanId(BASELINE_SPANS[0]?.span_id ?? null);
  };

  const handleVerifyChain = async () => {
    setVerifyingChain(true);
    try {
      if (transportMode === "live_edge") {
        const verified = await verifyLedgerChain();
        setRunnerState((prev) => ({
          ...prev,
          chainIntact: verified.chain_intact,
        }));
      } else {
        const events = runnerState.ledger;
        let intact = true;
        for (let i = 0; i < events.length; i += 1) {
          const ev = events[i]!;
          const expectedPrev =
            i === 0
              ? `sha256:${"0".repeat(64)}`
              : events[i - 1]!.event_hash;
          const recomputed = computeLedgerEventHash(ev);
          if (ev.prev_hash !== expectedPrev || ev.event_hash !== recomputed) {
            intact = false;
            break;
          }
        }
        setRunnerState((prev) => ({
          ...prev,
          chainIntact: intact,
        }));
      }
    } finally {
      setVerifyingChain(false);
    }
  };

  const handleTransportModeChange = (mode: TransportMode) => {
    setTransportMode(mode);
    if (mode !== "live_edge") {
      setDemoRuntime("offline-simulator");
      setFallbackReason(null);
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    void fetchLiveSnapshot({ signal: controller.signal }).then((outcome) => {
      if (controller.signal.aborted) {
        return;
      }
      if (outcome.kind === "ok") {
        if (outcome.demoRuntime) {
          setDemoRuntime(outcome.demoRuntime);
          setFallbackReason(outcome.fallbackReason);
        }
        const { spans, ledger } = outcome.snapshot;
        setRunnerState((prev) => ({
          ...prev,
          status: "completed",
          phase: null,
          error: null,
          spans: spans.spans.length > 0 ? spans.spans : prev.spans,
          ledger: ledger.events.length > 0 ? ledger.events : prev.ledger,
          chainIntact: ledger.chain_intact,
        }));
        if (spans.spans[0]?.span_id) {
          setSelectedSpanId(spans.spans[0].span_id);
        }
      } else if (outcome.kind === "warming_up") {
        setDemoRuntime(outcome.demoRuntime ?? "warming-up");
        setFallbackReason(outcome.fallbackReason);
        setRunnerState((prev) => ({
          ...prev,
          status: "warming_up",
          phase: outcome.warmup.phase,
          attempt: outcome.warmup.attempt,
          retryAfterMs: outcome.warmup.retry_after_ms,
          remainingMs: outcome.warmup.retry_after_ms,
          traceId: outcome.warmup.trace_id || prev.traceId,
          error: null,
        }));
      }
    });
  };

  const activeRun = runnerState.result ?? BASELINE_CHAOS_RUN;
  const activeSpans =
    runnerState.spans.length > 0 ? runnerState.spans : BASELINE_SPANS;
  const selectedSpan =
    activeSpans.find((s) => s.span_id === selectedSpanId) ??
    activeSpans[0] ??
    null;
  const linkedLedgerEvent =
    runnerState.ledger.find(
      (ev) => ev.trace_id === (selectedSpan?.trace_id ?? activeRun.trace_id),
    ) ?? null;
  const totalTraceDurationNs = computeTraceTotalDurationNs(activeSpans);

  return (
    <div className="console-shell" data-console-state={hookState}>
      <TopUtilityBar
        traceparent={activeRun.traceparent}
        transportMode={transportMode}
        onTransportModeChange={handleTransportModeChange}
        demoRuntime={demoRuntime}
        fallbackReason={fallbackReason}
        ringCount={activeSpans.length}
        ledgerCount={runnerState.ledger.length}
        status={runnerState.status}
        chainIntact={runnerState.chainIntact}
        onResetBaseline={handleResetBaseline}
      />

      <SuiteNavStrip />

      <main id="main-console" className="workspace">
        <PresetRunnerRail
          presets={PRESETS}
          selectedPresetId={selectedPresetId}
          onSelectPreset={handleSelectPreset}
          idempotencyKey={idempotencyKey}
          onIdempotencyKeyChange={setIdempotencyKey}
          onGenerateNewKey={() =>
            setIdempotencyKey(generateIdempotencyKey(selectedPresetId))
          }
          simulateColdStart={simulateColdStart}
          onSimulateColdStartChange={setSimulateColdStart}
          status={runnerState.status}
          onRunPreset={() => void runScenario(false)}
          onReplaySameKey={() => void runScenario(true)}
          ledger={runnerState.ledger}
          chainIntact={runnerState.chainIntact}
        >
          <WarmupBanner
            runnerState={runnerState}
            onCancel={handleCancel}
            onRetry={() => void runScenario(false)}
          />
        </PresetRunnerRail>

        <OracleVerdictBanner
          run={activeRun}
          chainIntact={runnerState.chainIntact}
          totalLedgerEvents={runnerState.ledger.length}
          onVerifyChain={() => void handleVerifyChain()}
          verifyingChain={verifyingChain}
        />

        <section
          className="sheet-panel"
          aria-label="W3C OpenTelemetry Trace Waterfall and Redacted Span Inspector"
        >
          <div className="sheet-header">
            <div className="sheet-header-group">
              <h2 className="sheet-heading">
                W3C Trace Waterfall &amp; Redacted Span Inspector
              </h2>
              <span className="badge">{activeSpans.length} spans</span>
            </div>
            <div className="telemetry-inline">
              <span>Total: {formatDurationFromNs(totalTraceDurationNs)}</span>
              <span>Ring: {activeSpans.length}/5000</span>
            </div>
          </div>

          <div className="waterfall-layout">
            <TraceWaterfall
              spans={activeSpans}
              selectedSpanId={selectedSpan?.span_id ?? null}
              onSelectSpan={setSelectedSpanId}
            />

            <SpanInspector
              span={selectedSpan}
              linkedLedgerEvent={linkedLedgerEvent}
            />
          </div>
        </section>

        <EvalAnalyticsWorkbench
          transportMode={transportMode}
          simulator={simulatorRef.current}
          selectedPresetId={selectedPresetId}
          onRuntimeHeaderUpdate={(runtime, reason) => {
            if (runtime) {
              setDemoRuntime(runtime);
              setFallbackReason(reason);
            }
          }}
        />

        <ArtifactExplorer />
      </main>
    </div>
  );
}
