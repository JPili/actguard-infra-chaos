"use client";

import React from "react";
import { ShieldAlert } from "lucide-react";
import type { LedgerEvent, OtelSpan } from "@/lib/contracts";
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
      <section
        className="pane-surface"
        aria-label="Span Inspector"
        data-testid="span-inspector"
      >
        <div className="pane-header">
          <h2 className="pane-heading">Span Inspector</h2>
        </div>
        <div className="inspector-body">
          <p style={{ margin: 0, color: "var(--ink-secondary)" }}>
            Select any span in the W3C Trace Waterfall to inspect timing,
            redacted HTTP headers, attributes, and VeriLedger linkage.
          </p>
        </div>
      </section>
    );
  }

  const headers = extractRedactedHeaders(span.attributes);
  const durNs = parseNsBigInt(span.duration_ns);
  const spanKind = getSpanKind(span);

  return (
    <section
      className="pane-surface"
      aria-label="Span Inspector"
      data-testid="span-inspector"
    >
      <div className="pane-header">
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <h2 className="pane-heading">Span Inspector</h2>
          <span
            className={`badge ${
              span.status_code === "ERROR" ? "badge-fail" : "badge-pass"
            }`}
          >
            {span.status_code}
          </span>
        </div>
        <span className="pane-submeta mono">
          {span.name} · seq {span.seq_id}
        </span>
      </div>

      <div className="inspector-body">
        <div className="inspector-kv-grid">
          <div className="metric-cell">
            <div className="metric-label">Span ID</div>
            <div className="metric-value mono">{span.span_id}</div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Parent Span ID</div>
            <div className="metric-value mono">
              {span.parent_span_id || "root"}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Service / Kind</div>
            <div className="metric-value mono">
              {span.service_name} ({spanKind})
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Duration</div>
            <div className="metric-value mono" title={`${span.duration_ns} ns`}>
              {formatDurationFromNs(durNs)} ({span.duration_ns} ns)
            </div>
          </div>
        </div>

        {headers.length > 0 && (
          <div>
            <div className="field-label">Captured HTTP Headers (OTel Redactor)</div>
            <div className="assertion-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Header</th>
                    <th scope="col">Recorded Value</th>
                  </tr>
                </thead>
                <tbody>
                  {headers.map(([key, val]) => {
                    const isRedacted = val === "[REDACTED]";
                    return (
                      <tr key={key}>
                        <td className="mono">{key}</td>
                        <td className="mono">
                          {isRedacted ? (
                            <span className="badge badge-warn">
                              <ShieldAlert size={12} strokeWidth={2} aria-hidden="true" />
                              {val}
                            </span>
                          ) : (
                            val
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div>
          <div className="field-label">Span Attributes (JSON)</div>
          <pre className="code-block">
            <code>{JSON.stringify(span.attributes, null, 2)}</code>
          </pre>
        </div>

        {linkedLedgerEvent ? (
          <div>
            <div className="field-label">Linked VeriLedger Event</div>
            <div className="metric-cell">
              <div className="kv-line">
                <span className="kv-key">Sequence / Verdict</span>
                <span className="kv-val mono">
                  seq #{linkedLedgerEvent.seq} · {linkedLedgerEvent.verdict}
                </span>
              </div>
              <div className="kv-line" style={{ marginTop: "4px" }}>
                <span className="kv-key">event_hash</span>
                <span className="kv-val mono">{linkedLedgerEvent.event_hash}</span>
              </div>
              <div className="kv-line" style={{ marginTop: "4px" }}>
                <span className="kv-key">prev_hash</span>
                <span className="kv-val mono">{linkedLedgerEvent.prev_hash}</span>
              </div>
            </div>
          </div>
        ) : (
          <div>
            <div className="field-label">Linked VeriLedger Event</div>
            <div className="metric-cell">
              <span className="kv-key">
                No ledger write committed for this trace (0 orphan writes).
              </span>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
