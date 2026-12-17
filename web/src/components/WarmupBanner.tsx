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
  const {
    status,
    phase,
    attempt,
    maxAttempts,
    retryAfterMs,
    remainingMs,
    traceId,
    idempotencyKey,
    error,
  } = runnerState;

  if (status === "idle" || status === "completed") {
    return null;
  }

  if (status === "error" || status === "cancelled") {
    const isError = status === "error";
    return (
      <div className="warmup-wrap">
        <div
          className={`inline-alert inline-alert--stack${
            isError ? " inline-alert--error" : ""
          }`}
          role={isError ? "alert" : "status"}
          aria-live="polite"
          data-testid="warmup-banner"
        >
          <div className="warmup-row">
            <div className="warmup-title-group">
              <span className="warmup-heading-lock">
                <AlertIcon size={16} />
                <h3 className="warmup-title">
                  {isError
                    ? "Chaos Request Failed"
                    : "Warm-Up Polling Cancelled"}
                </h3>
              </span>
              <span className={`badge${isError ? " badge--fail" : ""}`}>
                {isError ? "ERROR" : "CANCELLED"}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-compact"
              onClick={onRetry}
            >
              Retry Request
            </button>
          </div>
          <div className="warmup-details">
            <span>{error ?? "Execution did not complete."}</span>
            {idempotencyKey && (
              <span className="mono">idempotency_key: {idempotencyKey}</span>
            )}
          </div>
        </div>
      </div>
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
    <div className="warmup-wrap">
      <div
        className="warmup-strip"
        role="status"
        aria-live="polite"
        data-testid="warmup-banner"
      >
        <div className="warmup-row">
          <div className="warmup-title-group">
            <span className="warmup-heading-lock">
              <ClockIcon size={16} />
              <h3 className="warmup-title">
                {status === "requesting"
                  ? "Dispatching Chaos Request"
                  : "202 Accepted: Cold-Start Warm-Up In Progress"}
              </h3>
            </span>
            {status === "requesting" ? (
              <span className="badge badge--inflight">POST /api/chaos/run</span>
            ) : (
              <span className="badge badge--quarantine">
                <AlertIcon size={12} />
                <span>HTTP 202 · {phase ?? "engine_warmup"}</span>
              </span>
            )}
          </div>

          <button
            type="button"
            className="btn btn-compact"
            onClick={onCancel}
            data-testid="cancel-warmup-btn"
          >
            Cancel Poll
          </button>
        </div>

        <div className="warmup-details">
          <span className="tabular-nums">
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
          className="warmup-track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          aria-label="Warm-up retry progress"
        >
          <div className="warmup-fill" style={{ width: `${pct}%` }} />
        </div>
      </div>
    </div>
  );
}
