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
}: PresetRunnerRailProps) {
  const isBusy = status === "requesting" || status === "warming_up";
  const latestEvent = ledger[ledger.length - 1] ?? null;

  return (
    <aside className="workbench-rail" aria-label="Chaos Preset Runner">
      <div className="pane-header">
        <h2 className="pane-heading">Deterministic Chaos Presets</h2>
        <span className="pane-submeta tabular">{presets.length} scenarios</span>
      </div>

      <div className="rail-controls">
        <div>
          <label className="field-label" htmlFor="idempotency-key-input">
            Idempotency Key
          </label>
          <div className="input-row">
            <input
              id="idempotency-key-input"
              type="text"
              className="text-input"
              value={idempotencyKey}
              onChange={(e) => onIdempotencyKeyChange(e.target.value)}
              pattern="^[a-zA-Z0-9_-]{8,64}$"
              spellCheck={false}
              autoComplete="off"
            />
            <button
              type="button"
              className="btn-compact"
              onClick={onGenerateNewKey}
              disabled={isBusy}
            >
              New Key
            </button>
          </div>
        </div>

        <label className="checkbox-row" htmlFor="simulate-cold-start-checkbox">
          <input
            id="simulate-cold-start-checkbox"
            type="checkbox"
            checked={simulateColdStart}
            onChange={(e) => onSimulateColdStartChange(e.target.checked)}
            disabled={isBusy}
          />
          <span>Simulate 202 Edge Wake / Engine Warm-Up</span>
        </label>

        <button
          type="button"
          className="btn-primary"
          onClick={onRunPreset}
          disabled={isBusy}
          data-testid="run-preset-btn"
        >
          <PlayIcon size={14} />
          {isBusy ? "Running Scenario..." : "Run Selected Preset"}
        </button>

        <button
          type="button"
          className="btn-secondary"
          onClick={onReplaySameKey}
          disabled={isBusy}
          data-testid="replay-preset-btn"
        >
          <ReplayIcon size={14} />
          Replay Same Key (0 Double-Writes)
        </button>
      </div>

      <div className="preset-list" role="radiogroup" aria-label="Chaos Scenarios">
        {presets.map((preset) => {
          const isSelected = preset.preset_id === selectedPresetId;
          return (
            <button
              key={preset.preset_id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className={`preset-row${isSelected ? " is-selected" : ""}`}
              onClick={() => onSelectPreset(preset.preset_id)}
              data-testid={`preset-item-${preset.preset_id}`}
            >
              <div className="preset-row-top">
                <span className="preset-id-label">{preset.preset_id}</span>
                <span className="badge badge-neutral mono">
                  {preset.expected_spans.length} spans
                </span>
              </div>
              <div className="preset-title">{preset.title}</div>
              <div className="preset-desc">{preset.description}</div>
            </button>
          );
        })}
      </div>

      <div className="rail-ledger-summary" aria-label="VeriLedger Chain Summary">
        <div className="kv-line">
          <span className="kv-key">Ledger Events</span>
          <span className="kv-val mono">{ledger.length}</span>
        </div>
        <div className="kv-line">
          <span className="kv-key">Chain Integrity</span>
          <span
            className={`badge ${chainIntact ? "badge-pass" : "badge-fail"}`}
          >
            {chainIntact ? "INTACT" : "BROKEN"}
          </span>
        </div>
        {latestEvent && (
          <div className="kv-line">
            <span className="kv-key">Head Hash</span>
            <span className="kv-val mono" title={latestEvent.event_hash}>
              {latestEvent.event_hash.slice(0, 18)}...
            </span>
          </div>
        )}
      </div>
    </aside>
  );
}
