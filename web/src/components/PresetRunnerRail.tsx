"use client";

import React from "react";
import type { LedgerEvent, PresetDefinition, PresetId } from "@/lib/contracts";
import type { RunnerLifecycleStatus } from "@/lib/api-client";
import { PlayIcon, ReplayIcon } from "./Icons";

interface PresetRunnerRailProps {
  presets: readonly PresetDefinition[];
  selectedPresetId: PresetId;
  onSelectPreset: (presetId: PresetId) => void;
  idempotencyKey: string;
  onIdempotencyKeyChange: (value: string) => void;
  onGenerateNewKey: () => void;
  simulateColdStart: boolean;
  onSimulateColdStartChange: (checked: boolean) => void;
  status: RunnerLifecycleStatus;
  onRunPreset: () => void;
  onReplaySameKey: () => void;
  ledger: LedgerEvent[];
  chainIntact: boolean;
  children?: React.ReactNode;
}

export function PresetRunnerRail({
  presets,
  selectedPresetId,
  onSelectPreset,
  idempotencyKey,
  onIdempotencyKeyChange,
  onGenerateNewKey,
  simulateColdStart,
  onSimulateColdStartChange,
  status,
  onRunPreset,
  onReplaySameKey,
  ledger,
  chainIntact,
  children,
}: PresetRunnerRailProps) {
  const isBusy = status === "requesting" || status === "warming_up";
  const latestEvent = ledger[ledger.length - 1] ?? null;

  const handlePresetKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (
      event.key !== "ArrowRight" &&
      event.key !== "ArrowDown" &&
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowUp"
    ) {
      return;
    }
    event.preventDefault();
    const delta =
      event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const nextIdx = (index + delta + presets.length) % presets.length;
    const nextPreset = presets[nextIdx];
    if (nextPreset) {
      onSelectPreset(nextPreset.preset_id);
      const nextBtn = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(
        `[data-testid="preset-item-${nextPreset.preset_id}"]`,
      );
      nextBtn?.focus();
    }
  };

  return (
    <section className="sheet-panel" aria-label="Chaos Preset Runner">
      <div className="sheet-header">
        <div className="sheet-header-group">
          <h2 className="sheet-heading">Deterministic Chaos Presets</h2>
          <span className="sheet-subtitle tabular-nums">
            {presets.length} scenarios
          </span>
        </div>

        <div className="telemetry-inline" aria-label="VeriLedger Chain Summary">
          <span>Ledger Events: {ledger.length}</span>
          <span
            className={`badge ${chainIntact ? "badge--pass" : "badge--fail"}`}
          >
            {chainIntact ? "INTACT" : "BROKEN"}
          </span>
          {latestEvent && (
            <span title={latestEvent.event_hash}>
              Head: {latestEvent.event_hash.slice(0, 18)}...
            </span>
          )}
        </div>
      </div>

      <div
        className="preset-grid"
        role="radiogroup"
        aria-label="Chaos Scenarios"
      >
        {presets.map((preset, index) => {
          const isSelected = preset.preset_id === selectedPresetId;
          const isExecuting = isSelected && isBusy;
          return (
            <button
              key={preset.preset_id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              data-executing={isExecuting ? "true" : undefined}
              className="preset-btn"
              onClick={() => onSelectPreset(preset.preset_id)}
              onKeyDown={(e) => handlePresetKeyDown(e, index)}
              data-testid={`preset-item-${preset.preset_id}`}
            >
              <div className="preset-title-row">
                <span className="preset-title">{preset.title}</span>
                {isExecuting ? (
                  <span className="preset-run-pill">Running</span>
                ) : (
                  <span className="badge">
                    {preset.expected_spans.length} spans
                  </span>
                )}
              </div>
              <span className="preset-tag">{preset.preset_id}</span>
              <span className="preset-desc">{preset.description}</span>
            </button>
          );
        })}
      </div>

      <div className="form-inline">
        <div className="field-group field-group--key">
          <label className="field-label" htmlFor="idempotency-key-input">
            Idempotency Key
          </label>
          <div className="input-row">
            <input
              id="idempotency-key-input"
              type="text"
              className="field-input"
              value={idempotencyKey}
              onChange={(e) => onIdempotencyKeyChange(e.target.value)}
              pattern="^[a-zA-Z0-9_-]{8,64}$"
              spellCheck={false}
              autoComplete="off"
            />
            <button
              type="button"
              className="btn btn-compact"
              onClick={onGenerateNewKey}
              disabled={isBusy}
            >
              New Key
            </button>
          </div>
        </div>

        <label
          className="checkbox-control"
          htmlFor="simulate-cold-start-checkbox"
        >
          <input
            id="simulate-cold-start-checkbox"
            type="checkbox"
            checked={simulateColdStart}
            onChange={(e) => onSimulateColdStartChange(e.target.checked)}
            disabled={isBusy}
          />
          <span>Simulate 202 Edge Wake / Engine Warm-Up</span>
        </label>

        <div className="action-controls">
          <button
            type="button"
            className="btn btn-primary"
            onClick={onRunPreset}
            disabled={isBusy}
            data-testid="run-preset-btn"
          >
            <PlayIcon size={14} />
            {isBusy ? "Running Scenario..." : "Run Selected Preset"}
          </button>

          <button
            type="button"
            className="btn"
            onClick={onReplaySameKey}
            disabled={isBusy}
            data-testid="replay-preset-btn"
          >
            <ReplayIcon size={14} />
            Replay Same Key (0 Double-Writes)
          </button>
        </div>
      </div>

      {children}
    </section>
  );
}
