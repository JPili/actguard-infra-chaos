"use client";

import React from "react";
import type { OtelSpan } from "@/lib/contracts";

interface TraceWaterfallProps {
  spans: OtelSpan[];
  selectedSpanId: string | null;
  onSelectSpan: (spanId: string) => void;
  ringTotal: number;
}

export function parseNsBigInt(raw: string | number | undefined | null): bigint {
  if (raw === undefined || raw === null) return 0n;
  const text = String(raw).trim();
  if (!text) return 0n;
  const integerPart = text.split(".")[0] ?? "0";
  try {
    return BigInt(integerPart);
  } catch {
    return 0n;
  }
}

export function formatDurationFromNs(durationNs: bigint): string {
  if (durationNs < 1_000n) {
    return `${durationNs.toString()} ns`;
  }
  if (durationNs < 1_000_000n) {
    const tenths = (durationNs * 10n) / 1_000n;
    const whole = tenths / 10n;
    const frac = tenths % 10n;
    return `${whole.toString()}.${frac.toString()} us`;
  }
  const hundredthsMs = (durationNs * 100n) / 1_000_000n;
  const wholeMs = hundredthsMs / 100n;
  const fracMs = (hundredthsMs % 100n).toString().padStart(2, "0");
  return `${wholeMs.toString()}.${fracMs} ms`;
}

export function getSpanKind(span: OtelSpan): string {
  const raw = span.attributes?.["span.kind"];
  return typeof raw === "string" && raw.trim() ? raw : "INTERNAL";
}

export function TraceWaterfall({
  spans,
  selectedSpanId,
  onSelectSpan,
  ringTotal,
}: TraceWaterfallProps) {
  const sorted = [...spans].sort((a, b) => {
    const sa = parseNsBigInt(a.start_time_ns);
    const sb = parseNsBigInt(b.start_time_ns);
    if (sa < sb) return -1;
    if (sa > sb) return 1;
    const qa = parseNsBigInt(a.seq_id);
    const qb = parseNsBigInt(b.seq_id);
    if (qa < qb) return -1;
    if (qa > qb) return 1;
    return 0;
  });

  let minStartNs = sorted.length > 0 ? parseNsBigInt(sorted[0]!.start_time_ns) : 0n;
  let maxEndNs =
    sorted.length > 0
      ? minStartNs + parseNsBigInt(sorted[0]!.duration_ns)
      : 1n;

  for (const span of sorted) {
    const st = parseNsBigInt(span.start_time_ns);
    const en = st + parseNsBigInt(span.duration_ns);
    if (st < minStartNs) minStartNs = st;
    if (en > maxEndNs) maxEndNs = en;
  }

  const diffNs = maxEndNs - minStartNs;
  const totalSpanNs = diffNs > 0n ? diffNs : 1n;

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
          Total: {formatDurationFromNs(totalSpanNs)} · Ring: {ringTotal}/5000
        </span>
      </div>

      <div className="waterfall-list" role="listbox" aria-label="Trace Spans">
        {sorted.map((span) => {
          const isSelected = span.span_id === selectedSpanId;
          const depth = depthById.get(span.span_id) ?? 0;
          const startNs = parseNsBigInt(span.start_time_ns);
          const durNs = parseNsBigInt(span.duration_ns);
          const offsetNs = startNs > minStartNs ? startNs - minStartNs : 0n;
          const leftPct = Math.max(
            0,
            Math.min(96, Number((offsetNs * 10000n) / totalSpanNs) / 100),
          );
          const widthPct = Math.max(
            2.5,
            Math.min(100 - leftPct, Number((durNs * 10000n) / totalSpanNs) / 100),
          );

          const isError = span.status_code === "ERROR";
          const isLedger = span.service_name === "veriledger";

          return (
            <button
              key={`${span.seq_id}-${span.span_id}`}
              type="button"
              role="option"
              aria-selected={isSelected}
              className={`waterfall-row${isSelected ? " is-selected" : ""}`}
              onClick={() => onSelectSpan(span.span_id)}
              data-testid={`span-row-${span.name}`}
            >
              <div
                className="waterfall-name-cell"
                style={{ paddingLeft: `${depth * 14}px` }}
              >
                {depth > 0 && <span className="waterfall-indent" aria-hidden="true" />}
                <div className="waterfall-span-meta">
                  <span className="waterfall-span-name">{span.name}</span>
                  <span className="waterfall-service mono">
                    {span.service_name} · seq {span.seq_id}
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
                {formatDurationFromNs(durNs)}
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
