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
      className="sheet-panel"
      aria-label="Exogenous Oracle Verdict and VeriLedger Proof"
      data-testid="oracle-verdict-banner"
    >
      <div className="sheet-header">
        <div className="sheet-header-group">
          <h2 className="sheet-heading">Exogenous Oracle Verdict</h2>
          <span
            className={`badge ${isPass ? "badge--pass" : "badge--fail"}`}
            data-testid="oracle-verdict-badge"
          >
            {isPass ? <CheckCircleIcon size={13} /> : <AlertIcon size={13} />}
            {run.oracle_verdict.verdict}
          </span>
          <span className="badge">{run.oracle_verdict.oracle_mode}</span>
          {run.idempotent_replay ? (
            <span className="badge badge--inflight" data-testid="replay-badge">
              IDEMPOTENT REPLAY · 0 NEW WRITES
            </span>
          ) : run.preset_id === "preset-timeout-circuit" ||
            run.preset_id === "preset-tamper-reject" ? (
            <span className="badge" data-testid="no-commit-badge">
              0 LEDGER WRITES (DEFENSIVE)
            </span>
          ) : (
            <span className="badge">NEW COMMIT</span>
          )}
        </div>

        <span className="sheet-subtitle mono">
          {run.preset_id} · {run.run_id}
        </span>
      </div>

      <div className="oracle-summary-strip">
        <div className="oracle-summary-cell">
          <span className="oracle-summary-key">Fault Kind</span>
          <span className="oracle-summary-val">
            {String(run.fault_injected.kind)}
          </span>
        </div>
        <div className="oracle-summary-cell">
          <span className="oracle-summary-key">Spans Recorded</span>
          <span className="oracle-summary-val">{run.spans_recorded}</span>
        </div>
        <div className="oracle-summary-cell">
          <span className="oracle-summary-key">Ledger Sequence</span>
          <span className="oracle-summary-val">
            seq #{run.ledger_head.seq} ({totalLedgerEvents} total)
          </span>
        </div>
        <div className="oracle-summary-cell">
          <span className="oracle-summary-key">Trace ID</span>
          <span className="oracle-summary-val" title={run.trace_id}>
            {run.trace_id.slice(0, 16)}...
          </span>
        </div>
      </div>

      <div className="table-scroll">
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
                    className={`badge ${
                      assertion.passed ? "badge--pass" : "badge--fail"
                    }`}
                  >
                    {assertion.passed ? "PASS" : "FAIL"}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="sheet-footer">
        <div
          className={`inline-alert ${
            chainIntact ? "inline-alert--ok" : "inline-alert--error"
          }`}
        >
          <div className="chain-hashes">
            <span className="chain-status-label mono">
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
              className="btn btn-compact"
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
