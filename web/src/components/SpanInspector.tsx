"use client";

import React from "react";
import type { LedgerEvent, OtelSpan } from "@/lib/contracts";
import { ShieldAlertIcon } from "./Icons";
import {
  formatDurationFromNs,
  getSpanKind,
  parseNsBigInt,
} from "./TraceWaterfall";

interface SpanInspectorProps {
  span: OtelSpan | null;
  linkedLedgerEvent: LedgerEvent | null;
}

function extractRedactedHeaders(
  attributes: Record<string, unknown>,
): Array<[string, string]> {
  const raw = attributes["http.request.headers"];
  if (!raw || typeof raw !== "object") {
    return [];
  }
  return Object.entries(raw as Record<string, unknown>).map(([key, val]) => [
    key,
    String(val),
  ]);
}

export function SpanInspector({ span, linkedLedgerEvent }: SpanInspectorProps) {
  if (!span) {
    return (
      <div
        className="inspector-pane"
        aria-label="Span Inspector"
        data-testid="span-inspector"
      >
        <div className="inspector-header">
          <h3 className="inspector-heading">Span Inspector</h3>
        </div>
        <p className="inspector-empty">
          Select any span in the W3C Trace Waterfall to inspect timing,
          redacted HTTP headers, attributes, and VeriLedger linkage.
        </p>
      </div>
    );
  }

  const headers = extractRedactedHeaders(span.attributes);
  const durNs = parseNsBigInt(span.duration_ns);
  const spanKind = getSpanKind(span);

  return (
    <div
      className="inspector-pane"
      aria-label="Span Inspector"
      data-testid="span-inspector"
    >
      <div className="inspector-header">
        <div className="sheet-header-group">
          <h3 className="inspector-heading">Span Inspector</h3>
          <span
            className={`badge ${
              span.status_code === "ERROR" ? "badge--fail" : "badge--pass"
            }`}
          >
            {span.status_code}
          </span>
        </div>
        <span className="sheet-subtitle mono">
          {span.name} · seq {span.seq_id}
        </span>
      </div>

      <div className="attr-grid">
        <span className="attr-key">span_id</span>
        <span className="attr-val">{span.span_id}</span>

        <span className="attr-key">parent_span_id</span>
        <span className="attr-val">{span.parent_span_id || "root"}</span>

        <span className="attr-key">service / kind</span>
        <span className="attr-val">
          {span.service_name} ({spanKind})
        </span>

        <span className="attr-key">duration</span>
        <span className="attr-val" title={`${span.duration_ns} ns`}>
          {formatDurationFromNs(durNs)} ({span.duration_ns} ns)
        </span>

        <span className="attr-key">start_time_ns</span>
        <span className="attr-val">{span.start_time_ns}</span>
      </div>

      {headers.length > 0 && (
        <div className="inspector-section">
          <div className="field-label">Captured HTTP Headers (OTel Redactor)</div>
          <div className="attr-grid">
            {headers.map(([key, val]) => {
              const isRedacted = val === "[REDACTED]";
              return (
                <React.Fragment key={key}>
                  <span className="attr-key">{key}</span>
                  <span
                    className={`attr-val${
                      isRedacted ? " attr-val--redacted" : ""
                    }`}
                  >
                    {isRedacted && <ShieldAlertIcon size={12} />}
                    {val}
                  </span>
                </React.Fragment>
              );
            })}
          </div>
        </div>
      )}

      <div className="inspector-section">
        <div className="field-label">Span Attributes (JSON)</div>
        <pre className="code-block">
          <code>{JSON.stringify(span.attributes, null, 2)}</code>
        </pre>
      </div>

      <div className="inspector-section">
        <div className="field-label">Linked VeriLedger Event</div>
        {linkedLedgerEvent ? (
          <div className="attr-grid">
            <span className="attr-key">sequence / verdict</span>
            <span className="attr-val">
              seq #{linkedLedgerEvent.seq} · {linkedLedgerEvent.verdict}
            </span>

            <span className="attr-key">event_hash</span>
            <span className="attr-val">{linkedLedgerEvent.event_hash}</span>

            <span className="attr-key">prev_hash</span>
            <span className="attr-val">{linkedLedgerEvent.prev_hash}</span>
          </div>
        ) : (
          <p className="inspector-empty">
            No ledger write committed for this trace (0 orphan writes).
          </p>
        )}
      </div>
    </div>
  );
}
