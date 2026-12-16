"use client";

import React from "react";
import type { ChaosRunnerState } from "@/lib/api-client";
import { AlertIcon, ClockIcon } from "./Icons";

interface WarmupBannerProps {
  runnerState: ChaosRunnerState;
  onCancel: () => void;
  onRetry: () => void;
}

export function WarmupBanner({
  runnerState,
  onCancel,
  onRetry,
}: WarmupBannerProps) {
  const { status, phase, attempt, maxAttempts, retryAfterMs, remainingMs, traceId, idempotencyKey, error } =
    runnerState;

  if (status === "idle" || status === "completed") {
    return null;
  }

  if (status === "error" || status === "cancelled") {
    const isError = status === "error";
    return (
      <section
        className={`warmup-banner ${isError ? "is-error" : "is-cancelled"}`}
        role={isError ? "alert" : "status"}
        aria-live="polite"
        data-testid="warmup-banner"
      >
        <div className="warmup-top">
          <div className="warmup-title-group">
            <span className="warmup-heading-lock">
              <AlertIcon size={16} />
              <h2 className="warmup-title">
                {isError ? "Chaos Request Failed" : "Warm-Up Polling Cancelled"}
              </h2>
            </span>
            <span className={`badge ${isError ? "badge-fail" : "badge-neutral"}`}>
              {isError ? "ERROR" : "CANCELLED"}
            </span>
          </div>
          <button type="button" className="btn-compact" onClick={onRetry}>
            Retry Request
          </button>
        </div>
        <div className="warmup-details">
          <span>{error ?? "Execution did not complete."}</span>
          {idempotencyKey && (
            <span className="mono">idempotency_key: {idempotencyKey}</span>
          )}
        </div>
      </section>
    );
  }

  const pct =
    status === "requesting"
      ? 25
      : Math.min(
          100,
          Math.max(
            12,
            Math.round(
              ((retryAfterMs - Math.max(0, remainingMs)) /
                Math.max(1, retryAfterMs)) *
                100,
            ),
          ),
        );

  const pollRoute =
    phase === "edge_wake"
      ? "GET /api/readyz (single-flight wake latch)"
      : `GET /api/chaos/runs/${idempotencyKey ?? "..."}`;

  return (
    <section
      className="warmup-banner"
      role="status"
      aria-live="polite"
      data-testid="warmup-banner"
    >
      <div className="warmup-top">
        <div className="warmup-title-group">
          <span className="warmup-heading-lock">
            <ClockIcon size={16} />
            <h2 className="warmup-title">
              {status === "requesting"
                ? "Dispatching Chaos Request"
                : "202 Accepted: Cold-Start Warm-Up In Progress"}
            </h2>
          </span>
          <span className="badge badge-warn mono">
            {status === "requesting" ? "POST /api/chaos/run" : `HTTP 202 · ${phase ?? "engine_warmup"}`}
          </span>
        </div>

        <button
          type="button"
          className="btn-compact"
          onClick={onCancel}
          data-testid="cancel-warmup-btn"
        >
          Cancel Poll
        </button>
      </div>

      <div className="warmup-details">
        <span className="tabular">
          Attempt <strong>{Math.max(1, attempt)}</strong> / {maxAttempts}
        </span>
        <span className="mono">
          retry_after_ms={retryAfterMs} (next poll in{" "}
          {(Math.max(0, remainingMs) / 1000).toFixed(1)}s)
        </span>
        <span className="mono">Target: {pollRoute}</span>
        {traceId && <span className="mono">trace_id: {traceId}</span>}
      </div>

      <div
        className="progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label="Warm-up retry progress"
      >
        <div className="progress-fill" style={{ width: `${pct}%` }} />
      </div>
    </section>
  );
}
