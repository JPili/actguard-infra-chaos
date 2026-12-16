"use client";

import React from "react";
import type { ChaosRunResponse } from "@/lib/contracts";
import { AlertIcon, CheckCircleIcon, ShieldCheckIcon } from "./Icons";

interface OracleVerdictBannerProps {
  run: ChaosRunResponse;
  chainIntact: boolean;
  totalLedgerEvents: number;
  onVerifyChain?: () => void;
  verifyingChain?: boolean;
}

export function OracleVerdictBanner({
  run,
  chainIntact,
  totalLedgerEvents,
  onVerifyChain,
  verifyingChain = false,
}: OracleVerdictBannerProps) {
  const isPass = run.oracle_verdict.verdict === "PASS" && chainIntact;

  return (
    <section
      className="pane-surface"
      aria-label="Exogenous Oracle Verdict and VeriLedger Proof"
      data-testid="oracle-verdict-banner"
    >
      <div className="pane-header">
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <h2 className="pane-heading">Exogenous Oracle Verdict</h2>
          <span
            className={`badge ${isPass ? "badge-pass" : "badge-fail"}`}
            data-testid="oracle-verdict-badge"
          >
            {isPass ? <CheckCircleIcon size={13} /> : <AlertIcon size={13} />}
            {run.oracle_verdict.verdict}
          </span>
          <span className="badge badge-neutral mono">
            {run.oracle_verdict.oracle_mode}
          </span>
          {run.idempotent_replay ? (
            <span className="badge badge-signal" data-testid="replay-badge">
              IDEMPOTENT REPLAY · 0 NEW WRITES
            </span>
          ) : run.preset_id === "preset-timeout-circuit" ||
            run.preset_id === "preset-tamper-reject" ? (
            <span className="badge badge-neutral" data-testid="no-commit-badge">
              0 LEDGER WRITES (DEFENSIVE)
            </span>
          ) : (
            <span className="badge badge-neutral">NEW COMMIT</span>
          )}
        </div>

        <span className="pane-submeta mono">
          {run.preset_id} · {run.run_id}
        </span>
      </div>

      <div className="verdict-body">
        <div className="verdict-summary-grid">
          <div className="metric-cell">
            <div className="metric-label">Fault Kind</div>
            <div className="metric-value mono">
              {String(run.fault_injected.kind)}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Spans Recorded</div>
            <div className="metric-value mono">{run.spans_recorded}</div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Ledger Sequence</div>
            <div className="metric-value mono">
              seq #{run.ledger_head.seq} ({totalLedgerEvents} total)
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Trace ID</div>
            <div className="metric-value mono" title={run.trace_id}>
              {run.trace_id.slice(0, 16)}...
            </div>
          </div>
        </div>

        <div className="assertion-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Assertion</th>
                <th scope="col">Expected Invariant</th>
                <th scope="col">Observed</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {run.oracle_verdict.assertions.map((assertion) => (
                <tr key={assertion.name}>
                  <td className="mono">{assertion.name}</td>
                  <td className="mono">{assertion.expected}</td>
                  <td className="mono">{assertion.actual}</td>
                  <td>
                    <span
                      className={`badge ${assertion.passed ? "badge-pass" : "badge-fail"}`}
                    >
                      {assertion.passed ? "PASS" : "FAIL"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="chain-strip">
          <div className="chain-hashes">
            <span style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontWeight: 600 }}>
              <ShieldCheckIcon size={14} />
              veriledger.v1 chain_intact={String(chainIntact)}
            </span>
            <span className="mono" title={run.ledger_head.event_hash}>
              event_hash: {run.ledger_head.event_hash.slice(0, 22)}...
            </span>
            <span className="mono" title={run.ledger_head.prev_hash}>
              prev_hash: {run.ledger_head.prev_hash.slice(0, 18)}...
            </span>
          </div>

          {onVerifyChain && (
            <button
              type="button"
              className="btn-compact"
              onClick={onVerifyChain}
              disabled={verifyingChain}
            >
              {verifyingChain ? "Verifying..." : "Verify SHA-256 Chain"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
