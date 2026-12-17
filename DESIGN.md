---
name: ActGuard Chaos & W3C Trace Console
description: Flight-test telemetry reduction sheet inherited from ActGuard (JPili/actguard) for deterministic exogenous chaos verification, 202 warm-up recovery, VeriLedger SHA-256 chain proofs, W3C OTel trace waterfalls, and self-host manifest inspection.
colors:
  primary: "#1D4ED8"
  primary-hover: "#1E40AF"
  primary-tint: "#EFF6FF"
  primary-border: "#BFDBFE"
  ground: "#F4F5F7"
  surface: "#FFFFFF"
  instrument: "#ECEFF3"
  surface-hover: "#F8FAFC"
  obsidian: "#11161D"
  obsidian-elevated: "#1A222D"
  obsidian-border: "#2A3544"
  hairline: "#D5DBE3"
  hairline-strong: "#B8C2CF"
  ink-primary: "#0F172A"
  ink-secondary: "#475569"
  ink-on-obsidian: "#F1F5F9"
  ink-obsidian-secondary: "#94A3B8"
  focus-on-dark: "#60A5FA"
  verified-ink: "#15803D"
  verified-bg: "#DCFCE7"
  quarantine-ink: "#92400E"
  quarantine-ring: "#B45309"
  quarantine-bg: "#FFFBEB"
  rejected-ink: "#B91C1C"
  rejected-bg: "#FEE2E2"
  inflight-ink: "#0369A1"
  inflight-bg: "#E0F2FE"
typography:
  headline:
    fontFamily: "Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "-0.015em"
  body:
    fontFamily: "Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
  label:
    fontFamily: "Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0em"
  mono:
    fontFamily: "JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.45
    letterSpacing: "0em"
rounded:
  sm: "4px"
  md: "6px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.surface}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: "36px"
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: "36px"
  button-obsidian:
    backgroundColor: "{colors.obsidian-elevated}"
    textColor: "{colors.ink-on-obsidian}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: "36px"
  sheet-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.md}"
    padding: "16px"
  badge-quarantine:
    backgroundColor: "{colors.quarantine-bg}"
    textColor: "{colors.quarantine-ink}"
    typography: "{typography.mono}"
    rounded: "{rounded.sm}"
    padding: "2px 7px"
---

# Design System: ActGuard Chaos & W3C Trace Console

## Overview

**Creative North Star: "The Flight-Test Telemetry Reduction Sheet" (Suite Inherited from `JPili/actguard`)**

This console inherits the exact palette, self-hosted typography, architectural 1px hairlines, obsidian control rail, and verdict-only chroma rules from `JPili/actguard/DESIGN.md` so all consoles in the ActGuard suite ship as one cohesive engineering bench. Its specialized centerpiece binds 5-preset exogenous chaos execution directly to explicit `202` cold-start warm-up recovery, `veriledger.v1` SHA-256 hash-chain proof, nanosecond-aligned W3C OTel span waterfalls, and a 33-manifest self-host Helm/OpenTofu/Docker explorer.

**Key Characteristics:**
- High-legibility daylight engineering ground (`#F4F5F7`) paired with a single dark obsidian control rail (`#11161D`) for mode, quota, and active W3C `traceparent` context.
- Architectural 1px hairline divisions (`#D5DBE3`) separating split workbench panes, assertion tables, and span timelines with zero nested cards.
- Self-hosted `Inter` and `JetBrains Mono` via `@fontsource/*` plus `lucide-react` icons, ensuring zero external network requests under strict `connect-src 'self'` CSP.
- Semantic state inks strictly scoped to boundary verdicts (`PASS`, `warming_up` / quarantine amber, `FAIL` / error span).

## Colors

The palette anchors functional clarity on neutral cool platinum and deep slate ink, reserving Steel Cobalt (`#1D4ED8`) for interactive focus and primary execution triggers, and chromatic state inks exclusively for verification verdicts.

### Primary
- **Steel Cobalt** (`primary`, `#1D4ED8`): Primary preset execution button, active trace waterfall bars, selected tabs, and keyboard focus rings on light surfaces.
- **Deep Cobalt** (`primary-hover`, `#1E40AF`): Hover and active state for primary actions.
- **Cobalt Wash** (`primary-tint`, `#EFF6FF`): Subtle selected-row wash on active presets and trace waterfall rows, framed by `#BFDBFE`.

### Neutral
- **Cool Platinum** (`ground`, `#F4F5F7`): Page canvas background separating sheet panels without heavy drop shadows.
- **Calibration Paper** (`surface`, `#FFFFFF`): Work surface for preset rail, oracle assertion tables, span waterfall, and manifest viewer.
- **Instrument Gray** (`instrument`, `#ECEFF3`): Sheet panel headers, secondary table headers, and waterfall bar tracks.
- **Obsidian Rail** (`obsidian`, `#11161D`): Sticky top control bar anchoring product identity, execution mode selector, edge rate-limit readouts, active `traceparent`, and reset control.
- **Architectural Hairline** (`hairline`, `#D5DBE3`): Universal 1px border framing panels, table rows, and manifest lists.
- **Slate Ink** (`ink-primary` `#0F172A` / `ink-secondary` `#475569`): High-contrast primary copy and secondary metadata labels.

### Semantic State Inks
- **Verified Green** (`verified-ink` `#15803D` / `verified-bg` `#DCFCE7`): `PASS` oracle verdicts, unbroken `veriledger.v1` SHA-256 chain banners, and `OK` spans.
- **Quarantine Amber** (`quarantine-ink` `#92400E` / `quarantine-ring` `#B45309` / `quarantine-bg` `#FFFBEB`): `202 Accepted` cold-start warm-up banners and active recovery countdown tracks.
- **Fail-Closed Crimson** (`rejected-ink` `#B91C1C` / `rejected-bg` `#FEE2E2`): `FAIL` verdicts, `ERROR` trace spans, and defensive rejection states.
- **In-Flight Cerulean** (`inflight-ink` `#0369A1` / `inflight-bg` `#E0F2FE`): `IDEMPOTENT REPLAY` and in-flight execution badges.

### Named Rules
**The Verdict-Only Chroma Rule.** Semantic green, amber, and crimson inks appear exclusively on state badges, `202` warm-up strips, SHA-256 verification banners, inline alerts, and error trace spans, never as decorative borders or marketing accents.

**The Obsidian Isolation Rule.** Dark surface tokens (`obsidian`, `obsidian-elevated`, `obsidian-border`) belong solely to the top global control bar so operators immediately distinguish global telemetry context from verification sheets.

## Typography

**Display / Body Font:** Self-hosted `Inter` (`@fontsource/inter`, weights 400, 500, 600, 700)
**Label / Telemetry Mono Font:** Self-hosted `JetBrains Mono` (`@fontsource/jetbrains-mono`, weights 400, 500, 600)

### Hierarchy
- **Headline** (weight 600, 1rem, line-height 1.4, -0.015em tracking): Top bar title and panel headings inside `.pane-header`.
- **Body** (weight 400, 0.875rem, line-height 1.5): Preset descriptions, warm-up explanations, and assertion copy.
- **Label** (weight 600, 0.75rem, line-height 1.4): Table column headers, form labels, and compact controls.
- **Telemetry Mono** (weight 500, 0.75rem, line-height 1.45, `tabular-nums`): `trace_id`, `span_id`, `seq_id`, 64-bit `start_time_ns` / `duration_ns`, SHA-256 chain digests, and IaC manifest source code.

### Named Rules
**The Zero-Kicker Rule.** Headings stand on their own without uppercase eyebrow labels or numbered section tags above them.

**The Tabular Numerals Rule.** Every nanosecond timestamp, duration, sequence counter, byte count, and SHA-256 digest renders with `font-variant-numeric: tabular-nums`.

## Layout

Centered `1440px` max-width workspace (`16px` desktop padding, `12px` mobile padding) pairing the full-width sticky obsidian control bar with a two-column split workbench (`336px` Preset Runner Rail + fluid right telemetry column) above the full-width Manifest & Artifact Explorer sheet:

1. **Obsidian Control Bar**: Brand mark, mode switcher (`Standalone Simulator` vs `Edge Worker API`), edge gate quota chips (`30/60s` global, `6/60s` IP), active `traceparent` chip, and Reset control.
2. **Preset Runner Rail**: All 5 canonical deterministic chaos presets, `idempotency_key` input with random generator, `simulate_cold_start` toggle, primary Run + secondary Replay buttons, and live `veriledger.v1` head summary.
3. **Warm-Up 202 Strip**: Conditional `role="status"` amber recovery banner polling `/api/readyz` (`edge_wake`) or `/api/chaos/runs/{key}` (`engine_warmup`) with `retry_after_ms: 3000` countdown and AbortController cancel.
4. **Oracle Verdict & SHA-256 Chain Sheet**: Exogenous assertion table (`expected` vs `actual`) plus unbroken `veriledger.v1` `head_hash` / `prev_hash` strip.
5. **W3C Trace Waterfall & Redacted Span Inspector**: `1.35fr / 1fr` split timeline (using `BigInt` nanosecond precision) and attribute inspector highlighting `[REDACTED]` header keys.
6. **Self-Host Manifest & Chaos Artifact Explorer**: Tabbed read-only source viewer indexing synced Helm, GCP OpenTofu, AWS OpenTofu, Docker Sandbox, and Chaos Preset files.

## Elevation & Depth

Surfaces are flat by default and rely on background contrast (`#FFFFFF` over `#F4F5F7`) and `1px` `#D5DBE3` hairlines rather than ambient blur shadows.

### Shadow Vocabulary
- **Quarantine Ring** (`box-shadow: 0 0 0 2px #B45309`): Reserved strictly for high-visibility quarantine or active `202` warm-up state badges.
- **Subtle Control Lift** (`box-shadow: 0 1px 2px rgba(15, 23, 42, 0.05)`): Optional minimal lift on active controls.

### Named Rules
**The Flat-By-Default Rule.** Sheet panels and table cells carry zero ambient blur shadows at rest; separation comes strictly from 1px architectural hairlines.

## Shapes

Restrained architectural corners matching Repo 1: `4px` (`--radius-sm`) for buttons, badges, inputs, and status chips; `6px` (`--radius-md`) for outer sheet panels; and `0px` for internal flush preset rows, waterfall rows, and table dividers.

## Components

### Buttons
- **Primary:** Steel Cobalt (`#1D4ED8`), pure white ink (`#FFFFFF`), `36px` min-height, `4px` radius, transitioning to `#1E40AF` on hover with a `2px` `#1D4ED8` focus ring.
- **Secondary / Obsidian:** Paper background with `1px` `#B8C2CF` border on light surfaces; `#1A222D` background with `1px` `#2A3544` border and `#60A5FA` focus ring on the obsidian bar.

### Sheet Panels & Badges
- **Panels:** `6px` radius, `1px` `#D5DBE3` full perimeter border, `#ECEFF3` instrument header band.
- **Badges:** Monospace `0.75rem`, `2px 7px` padding, `4px` radius, full `1px` semantic border.

### Signature Centerpiece: Causality-Linked Chaos & W3C Trace Bench
- Binds 1-click preset execution, `202` cold-start recovery, exogenous oracle assertions, `veriledger.v1` SHA-256 chain hashes, `BigInt`-precise W3C span bars, and synced Helm/OpenTofu/Docker manifests in one verification bench.

## Do's and Don'ts

### Do:
- **Do** self-host `Inter` and `JetBrains Mono` via `@fontsource` and draw all icons with `lucide-react` so zero external network requests fire under `connect-src 'self'` CSP.
- **Do** parse and format 64-bit `seq_id`, `start_time_ns`, and `duration_ns` string fields exclusively with `BigInt` (`parseNsBigInt` / `formatDurationFromNs`).
- **Do** preserve instant state transitions under `@media (prefers-reduced-motion: reduce)` and expose keyboard focus rings (`#1D4ED8` on light, `#60A5FA` on obsidian).

### Don't:
- **Don't** render kickers/eyebrows above headings, hero-metric stat cards, nested cards inside sheet panels, or gradient typography.
- **Don't** use one-sided `border-left` accent bars on rounded alert boxes; frame banners with a full 4-sided `1px` border.
- **Don't** use emoji or raw Unicode glyphs in place of `lucide-react` icons, or introduce unaligned palette hexes diverging from `JPili/actguard/DESIGN.md`.
