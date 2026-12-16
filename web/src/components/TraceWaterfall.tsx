"use client";

import React from "react";
import type { OtelSpan } from "@/lib/contracts";

interface TraceWaterfallProps {
  spans: OtelSpan[];
  selectedSpanId: string | null;
  onSelectSpan: (spanId: string) => void;
  ringTotal: number;
}

function formatDurationMs(durationNs: number): string {
  const ms = durationNs / 1_000_000;
  if (ms >= 10) {
    return `${ms.toFixed(1)} ms`;
  }
  return `${ms.toFixed(2)} ms`;
}

export function TraceWaterfall({
  spans,
  selectedSpanId,
  onSelectSpan,
  ringTotal,
}: TraceWaterfallProps) {
  const sorted = [...spans].sort((a, b) => a.start_time_ns - b.start_time_ns);
  const minStart = sorted[0]?.start_time_ns ?? 0;
  const maxEnd = sorted.reduce(
    (acc, span) => Math.max(acc, span.start_time_ns + span.duration_ns),
    minStart + 1,
  );
  const totalSpanNs = Math.max(1, maxEnd - minStart);

  const depthById = new Map<string, number>();
  for (const span of sorted) {
    if (!span.parent_span_id) {
      depthById.set(span.span_id, 0);
    } else {
      const parentDepth = depthById.get(span.parent_span_id) ?? 0;
      depthById.set(span.span_id, Math.min(3, parentDepth + 1));
    }
  }

  return (
    <section
      className="pane-surface"
      aria-label="W3C OpenTelemetry Trace Waterfall"
      data-testid="trace-waterfall"
    >
      <div className="pane-header">
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <h2 className="pane-heading">W3C OTel Trace Waterfall</h2>
          <span className="badge badge-neutral mono">
            {sorted.length} spans
          </span>
        </div>
        <span className="pane-submeta mono">
          Total: {formatDurationMs(totalSpanNs)} · Ring: {ringTotal}/5000
        </span>
      </div>

      <div className="waterfall-list" role="listbox" aria-label="Trace Spans">
        {sorted.map((span) => {
          const isSelected = span.span_id === selectedSpanId;
          const depth = depthById.get(span.span_id) ?? 0;
          const leftPct = Math.max(
            0,
            Math.min(96, ((span.start_time_ns - minStart) / totalSpanNs) * 100),
          );
          const widthPct = Math.max(
            2.5,
            Math.min(100 - leftPct, (span.duration_ns / totalSpanNs) * 100),
          );

          const isError = span.status_code === "ERROR";
          const isLedger = span.service_name === "veriledger";

          return (
            <button
              key={span.span_id}
              type="button"
              role="option"
              aria-selected={isSelected}
              className={`waterfall-row${isSelected ? " is-selected" : ""}`}
              onClick={() => onSelectSpan(span.span_id)}
              data-testid={`span-row-${span.span_name}`}
            >
              <div
                className="waterfall-name-cell"
                style={{ paddingLeft: `${depth * 14}px` }}
              >
                {depth > 0 && <span className="waterfall-indent" aria-hidden="true" />}
                <div className="waterfall-span-meta">
                  <span className="waterfall-span-name">{span.span_name}</span>
                  <span className="waterfall-service">
                    {span.service_name} · {span.kind} · {span.status_code}
                  </span>
                </div>
              </div>

              <div className="waterfall-track-cell" aria-hidden="true">
                <div
                  className={`waterfall-bar${
                    isError ? " is-error" : isLedger ? " is-ledger" : ""
                  }`}
                  style={{
                    left: `${leftPct.toFixed(2)}%`,
                    width: `${widthPct.toFixed(2)}%`,
                  }}
                />
              </div>

              <div className="waterfall-duration">
                {formatDurationMs(span.duration_ns)}
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
