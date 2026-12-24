"use client";

import React from "react";
import { ExternalLinkIcon } from "./Icons";

interface SuiteConsoleLink {
  id: string;
  label: string;
  href: string;
  current?: boolean;
}

const SUITE_CONSOLES: readonly SuiteConsoleLink[] = [
  {
    id: "actguard",
    label: "ActGuard Console",
    href: "https://actguard-console.basespan.workers.dev",
  },
  {
    id: "veriledger",
    label: "VeriLedger Explorer",
    href: "https://veriledger-edge.basespan.workers.dev",
  },
  {
    id: "chaos-bench",
    label: "Chaos & Trace Bench",
    href: "https://actguard-infra-chaos-edge.basespan.workers.dev",
    current: true,
  },
  {
    id: "turnbench-rtc",
    label: "TurnBench RTC",
    href: "https://turnbench-rtc.basespan.workers.dev",
  },
];

export function SuiteNavStrip() {
  return (
    <nav
      className="suite-nav-bar"
      aria-label="ActGuard Distributed Suite Consoles"
      data-testid="suite-nav-strip"
    >
      <div className="suite-nav-inner">
        <span className="suite-nav-label">ActGuard Suite</span>
        <div className="suite-nav-links">
          {SUITE_CONSOLES.map((item) =>
            item.current ? (
              <span
                key={item.id}
                className="suite-nav-link suite-nav-link--active"
                aria-current="page"
                data-testid={`suite-link-${item.id}`}
              >
                {item.label}
              </span>
            ) : (
              <a
                key={item.id}
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                className="suite-nav-link"
                data-testid={`suite-link-${item.id}`}
              >
                <span>{item.label}</span>
                <ExternalLinkIcon size={12} />
              </a>
            ),
          )}
        </div>
      </div>
    </nav>
  );
}
