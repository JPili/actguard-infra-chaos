"use client";

import React from "react";
import type { TransportMode } from "@/lib/api-client";
import { ReplayIcon, ShieldCheckIcon } from "./Icons";

interface TopUtilityBarProps {
  traceparent: string;
  transportMode: TransportMode;
  onTransportModeChange: (mode: TransportMode) => void;
  ringCount: number;
  ledgerCount: number;
  onResetBaseline: () => void;
}

export function TopUtilityBar({
  traceparent,
  transportMode,
  onTransportModeChange,
  ringCount,
  ledgerCount,
  onResetBaseline,
}: TopUtilityBarProps) {
  return (
    <header className="top-bar">
      <div className="top-bar-inner">
        <div className="top-brand">
          <span className="top-logo-mark" aria-hidden="true">
            <ShieldCheckIcon size={16} />
          </span>
          <h1 className="top-title">ActGuard Chaos &amp; Trace Console</h1>
        </div>

        <div className="top-meta-strip">
          <label className="sr-only" htmlFor="transport-mode-select">
            Transport Mode
          </label>
          <select
            id="transport-mode-select"
            aria-label="Transport Mode"
            className="mode-select"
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

          <span className="shell-pill tabular">
            Gate: <strong>6/60s IP · 30/60s DO</strong>
          </span>

          <span className="shell-pill tabular">
            Ring: <strong>{ringCount}/5000</strong> · Ledger:{" "}
            <strong>{ledgerCount}</strong>
          </span>

          <span className="shell-pill mono" title={traceparent}>
            traceparent:{" "}
            <strong>
              {traceparent.slice(0, 14)}...{traceparent.slice(-8)}
            </strong>
          </span>

          <button
            type="button"
            className="btn-shell"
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
