"use client";

import React from "react";
import type { RunnerLifecycleStatus, TransportMode } from "@/lib/api-client";
import type { DemoRuntimeMode } from "@/lib/contracts";
import { ChevronDownIcon, ReplayIcon, ShieldCheckIcon } from "./Icons";

interface TopUtilityBarProps {
  traceparent: string;
  transportMode: TransportMode;
  onTransportModeChange: (mode: TransportMode) => void;
  demoRuntime: DemoRuntimeMode;
  fallbackReason: string | null;
  ringCount: number;
  ledgerCount: number;
  status: RunnerLifecycleStatus;
  chainIntact: boolean;
  onResetBaseline: () => void;
}

const RUNTIME_LABELS: Record<DemoRuntimeMode, string> = {
  "live-origin": "LIVE ORIGIN",
  "warming-up": "WARMING UP (202)",
  "edge-fallback": "EDGE FALLBACK",
  "offline-simulator": "OFFLINE SIMULATOR",
};

export function TopUtilityBar({
  traceparent,
  transportMode,
  onTransportModeChange,
  demoRuntime,
  fallbackReason,
  ringCount,
  ledgerCount,
  status,
  chainIntact,
  onResetBaseline,
}: TopUtilityBarProps) {
  const dotClass =
    status === "error" || !chainIntact
      ? "status-dot status-dot--err"
      : status === "warming_up" ||
          status === "requesting" ||
          demoRuntime === "warming-up" ||
          demoRuntime === "edge-fallback"
        ? "status-dot status-dot--warn"
        : "status-dot status-dot--ok";

  return (
    <header className="obsidian-bar">
      <div className="obsidian-inner">
        <div className="brand-cluster">
          <span className="brand-mark" aria-hidden="true">
            <ShieldCheckIcon size={16} />
          </span>
          <h1 className="brand-title">ActGuard Chaos &amp; Trace Console</h1>
        </div>

        <div className="control-cluster">
          <label className="sr-only" htmlFor="transport-mode-select">
            Transport Mode
          </label>
          <span className="obsidian-select-wrap">
            <select
              id="transport-mode-select"
              aria-label="Transport Mode"
              className="obsidian-select"
              value={transportMode}
              onChange={(e) =>
                onTransportModeChange(e.target.value as TransportMode)
              }
            >
              <option value="offline_simulator">
                Standalone Simulator (Offline)
              </option>
              <option value="live_edge">Live Edge Gateway (/api/*)</option>
            </select>
            <span className="obsidian-select-chevron" aria-hidden="true">
              <ChevronDownIcon size={14} />
            </span>
          </span>

          <span
            className="snapshot-chip"
            data-testid="runtime-pill"
            data-runtime={demoRuntime}
            title={
              fallbackReason
                ? `X-Demo-Runtime: ${demoRuntime} (${fallbackReason})`
                : `X-Demo-Runtime: ${demoRuntime}`
            }
          >
            <span className={dotClass} aria-hidden="true" />
            <span>Runtime:</span>
            <strong>{RUNTIME_LABELS[demoRuntime]}</strong>
          </span>

          <span className="snapshot-chip">
            <span>Gate:</span>
            <strong>6/60s IP · 300/day DO</strong>
          </span>

          <span className="snapshot-chip">
            <span>Ring:</span>
            <strong>{ringCount}/5000</strong>
            <span>· Ledger:</span>
            <strong>{ledgerCount}</strong>
          </span>

          <span className="snapshot-chip" title={traceparent}>
            <span>traceparent:</span>
            <strong>
              {traceparent.slice(0, 14)}...{traceparent.slice(-8)}
            </strong>
          </span>

          <button
            type="button"
            className="btn-obsidian"
            onClick={onResetBaseline}
          >
            <ReplayIcon size={13} />
            Reset Baseline
          </button>
        </div>
      </div>
    </header>
  );
}
