---
name: ActGuard Chaos & W3C Trace Console
description: Flight-test telemetry reduction sheet conforming 100% to JPili/actguard for deterministic exogenous chaos verification, explicit 202 warm-up recovery, VeriLedger SHA-256 chain proofs, redacted W3C OTel trace waterfalls, and self-host manifest inspection.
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
  obsidian-hover: "#243040"
  obsidian-border: "#2A3544"
  obsidian-border-hover: "#3D4E63"
  hairline: "#D5DBE3"
  hairline-strong: "#B8C2CF"
  ink-primary: "#0F172A"
  ink-secondary: "#475569"
  ink-muted: "#526071"
  ink-on-obsidian: "#F1F5F9"
  ink-obsidian-secondary: "#94A3B8"
  focus-on-dark: "#60A5FA"
  verified-ink: "#15803D"
  verified-bg: "#DCFCE7"
  verified-border: "#86EFAC"
  quarantine-ink: "#92400E"
  quarantine-ring: "#B45309"
  quarantine-bg: "#FFFBEB"
  quarantine-border: "#F59E0B"
  rejected-ink: "#B91C1C"
  rejected-bg: "#FEE2E2"
  rejected-border: "#FCA5A5"
  inflight-ink: "#0369A1"
  inflight-bg: "#E0F2FE"
  inflight-border: "#7DD3FC"
  obsidian-ok: "#4ADE80"
  obsidian-warn: "#FBBF24"
  obsidian-err: "#F87171"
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

**Creative North Star: "The Flight-Test Telemetry Reduction Sheet"**

ActGuard's Chaos & W3C Trace Console inherits the exact palette, canonical `:root` CSS token schema, self-hosted typography, full-width architectural sheet stack, obsidian control rail, shadow vocabulary, and verdict-only chroma rules from `JPili/actguard/DESIGN.md`. Every surface on the screen works like a calibrated telemetry reduction sheet: cool-platinum paper ground, crisp architectural hairlines, tabular monospace timestamps, and unmistakable semantic state inks reserved strictly for boundary verdicts.

Rather than decorative dark-mode glow, hero KPI cards, left-sidebar splits, or floating nested containers, the interface prioritizes fast visual scanning and fail-closed clarity. Evaluators switch transport mode and inspect live rate-limit/ring/traceparent context in the obsidian control rail, fire any of 5 deterministic exogenous chaos presets with explicit `202` cold-start warm-up recovery, audit expected-vs-actual Oracle assertions and `veriledger.v1` SHA-256 chain integrity, inspect nanosecond-aligned redacted W3C OTel spans, and browse all 33 synced Helm/OpenTofu/Docker manifests without leaving the sheet.

**Key Characteristics:**
- High-legibility daylight engineering ground (`#F4F5F7`) paired with a single dark obsidian control rail (`#11161D`) for global transport mode, quota, ring/ledger counts, and active W3C `traceparent` context.
- Architectural 1px hairline divisions (`#D5DBE3`) separating flush preset trigger cells, summary strips, assertion tables, and `1.45fr / 1fr` span waterfall timelines with zero nested cards.
- Self-hosted `Inter` and `JetBrains Mono` via `@fontsource/*` plus `lucide-react` icons, ensuring zero external network requests under strict `connect-src 'self'` CSP.
- Semantic state inks strictly scoped to boundary verdicts (`PASS`, `202` warm-up quarantine amber, `FAIL` / `ERROR` spans, and `IDEMPOTENT REPLAY` cerulean).

## Colors

The palette anchors functional clarity on neutral cool platinum and deep ink, reserving steel cobalt for interactive focus/primary action and chromatic state inks exclusively for verification verdicts.

### Primary
- **Steel Cobalt** (`primary`, `#1D4ED8`): Primary action buttons, actively executing preset trigger underline, W3C span bars, and keyboard focus rings on light surfaces.
- **Deep Cobalt** (`primary-hover`, `#1E40AF`): Hover and active state for primary actions.
- **Cobalt Wash** (`primary-tint`, `#EFF6FF`): Subtle hover and selected-row wash on interactive chaos preset cells, trace waterfall rows, and active manifest rows.

### Neutral
- **Cool Platinum** (`ground`, `#F4F5F7`): Page canvas background separating sheet panels without heavy drop shadows.
- **Calibration Paper** (`surface`, `#FFFFFF`): Work surface for preset grids, assertion ledgers, trace timelines, and code blocks.
- **Instrument Gray** (`instrument`, `#ECEFF3`): Sheet panel headers (`.sheet-header`) and waterfall bar tracks.
- **Obsidian Rail** (`obsidian`, `#11161D`): Sticky top control bar anchoring brand identity, transport mode selector, edge rate-limit/ring/traceparent chips, and reset control.
- **Architectural Hairline** (`hairline`, `#D5DBE3`): Universal 1px border framing sheet panels, flush grid columns, and table rows.
- **Slate Ink** (`ink-primary` `#0F172A` / `ink-secondary` `#475569`): High-contrast primary copy and secondary metadata labels.

### Semantic State Inks
- **Verified Green** (`verified-ink` `#15803D` / `verified-bg` `#DCFCE7`): `PASS` oracle verdicts, unbroken `veriledger.v1` SHA-256 chain banners, and `OK` span badges.
- **Quarantine Amber** (`quarantine-ink` `#92400E` / `quarantine-ring` `#B45309` / `quarantine-bg` `#FFFBEB`): Active `202 Accepted` cold-start warm-up strips and quarantine badges (reinforced with a 2px ring), plus `[REDACTED]` header callouts.
- **Fail-Closed Crimson** (`rejected-ink` `#B91C1C` / `rejected-bg` `#FEE2E2`): `FAIL` verdicts, `ERROR` trace spans, broken chain alerts, and request failure banners.
- **In-Flight Cerulean** (`inflight-ink` `#0369A1` / `inflight-bg` `#E0F2FE`): `IDEMPOTENT REPLAY` badges and active request dispatch badges.

### Named Rules
**The Verdict-Only Chroma Rule.** Semantic green, amber, and crimson inks appear exclusively on state badges, `202` warm-up strips, inline error/success alerts, `[REDACTED]` values, and error trace spans, never as decorative card borders or background illustrations.

**The Obsidian Isolation Rule.** Dark surface tokens (`obsidian`, `obsidian-elevated`, `obsidian-border`) belong solely to the top global control bar so evaluators immediately distinguish global execution context from telemetry data sheets.

## Typography

**Display / Body Font:** Self-hosted `Inter` (`@fontsource/inter`, weights 400, 500, 600, 700)
**Label / Telemetry Mono Font:** Self-hosted `JetBrains Mono` (`@fontsource/jetbrains-mono`, weights 400, 500, 600)

**Character:** Tight, unembellished geometric sans for structural headings and controls paired with tabular monospace for preset IDs, `idempotency_key`, 64-bit nanosecond timestamps, SHA-256 hashes, and Exogenous Oracle assertions.

### Hierarchy
- **Headline** (weight 600, 1rem, line-height 1.4, -0.015em tracking): Top bar `.brand-title` and panel titles inside `.sheet-header`.
- **Body** (weight 400, 0.875rem, line-height 1.5): Explanatory descriptions, alert messages, and table content.
- **Label** (weight 600, 0.75rem, line-height 1.4): Table column headers, form field labels, and control captions.
- **Telemetry Mono** (weight 500, 0.75rem, line-height 1.45, `tabular-nums`): `trace_id`, `span_id`, `seq_id`, `start_time_ns`, `duration_ns`, SHA-256 chain digests, and synced IaC manifests.

### Named Rules
**The Zero-Kicker Rule.** Headings stand on their own without uppercase eyebrow labels or numbered section tags above them.

**The Tabular Numerals Rule.** Every timestamp, duration, attempt counter, rate-limit ratio, byte size, and `seq_id` renders with `font-variant-numeric: tabular-nums` so columns align vertically during live state updates.

## Layout

The console renders inside a centered `1440px` max-width workspace (`20px` desktop padding, `12px` mobile padding) organized as a vertical stack of full-width architectural `.sheet-panel`s separated by `20px` vertical gaps:

1. **Obsidian Control Bar**: Sticky `100%` header (`position: static` below `768px` so mobile scrolling remains unobstructed) wrapping `.brand-cluster` (`.brand-mark` + `1rem` `.brand-title`) and `.control-cluster` (transport mode selector, status-dot rate-limit chip, ring/ledger chip, active `traceparent` chip, and `Reset Baseline` button; all `min-height: 36px`, `40px` on `<= 768px`).
2. **Deterministic Chaos Presets & Controls**: Full-width `.sheet-panel` featuring a 5-column flush preset trigger grid (`2-col` below `1120px`, `1fr` on `<= 768px`), inline execution control bar (`idempotency_key` input + `New Key`, `simulate_cold_start` toggle, `Run Selected Preset` primary button, `Replay Same Key` secondary button), header-inline `veriledger.v1` chain summary, and conditional `role="status"` `202` warm-up progress strip with AbortController cancel.
3. **Exogenous Oracle Verdict & SHA-256 Chain**: Full-width `.sheet-panel` combining a 4-cell flush telemetry summary strip (`2x2` below `768px`), flush expected-vs-actual assertion ledger table (`overflow-x: auto`), and full-border `veriledger.v1` SHA-256 chain verification footer strip.
4. **W3C Trace Waterfall & Redacted Span Inspector**: Unified full-width `.sheet-panel` with a `1.45fr / 1fr` `.waterfall-layout` split timeline (`BigInt` nanosecond precision, `lucide-react` branch connectors) and attribute/header inspector (`1fr` stacked below `1120px`).
5. **Self-Host Manifest & Chaos Artifact Explorer**: Full-width tabbed `.sheet-panel` (`Helm Chart`, `GCP OpenTofu`, `AWS OpenTofu`, `Docker Sandbox`, `Chaos Presets`) using WAI-ARIA `tablist` arrow-key navigation in `.sheet-header` above a `348px / 1fr` manifest list and read-only source viewer (`1fr` stacked below `1120px`).

## Elevation & Depth

Surfaces are flat by default and rely on background contrast (`#FFFFFF` over `#F4F5F7`) and `1px` `#D5DBE3` hairlines rather than drop shadows.

### Shadow Vocabulary
- **Quarantine Ring** (`box-shadow: 0 0 0 2px #B45309`): Applied exclusively to active `202` warm-up / quarantine state badges so cold-start recovery states cannot be missed during triage.
- **Pressed Trigger Underline** (`box-shadow: inset 0 -2px 0 0 #1D4ED8`): Applied inside flush chaos preset cells while actively executing.

### Named Rules
**The Flat-By-Default Rule.** Sheet panels and table cells carry zero ambient blur shadows at rest; separation comes strictly from 1px architectural hairlines.

## Shapes

Corners stay restrained and orthogonal: `4px` (`--radius-sm`) for buttons, badges, inputs, and status chips; `6px` (`--radius-md`) for outer `.sheet-panel` containers; and `0px` for internal flush preset cells, summary cells, waterfall rows, manifest list buttons, and table dividers so hairlines meet panel edges cleanly.

## Components

### Buttons
- **Shape:** Subtle architectural corner (`4px` radius).
- **Primary:** Steel cobalt background (`#1D4ED8`), pure white ink (`#FFFFFF`), `36px` min-height (`40px` on `<= 768px`), `0 12px` horizontal padding.
- **Hover / Focus:** Transitions over `150ms ease` to Deep Cobalt (`#1E40AF`) with a `2px` `#1D4ED8` focus ring (`outline-offset: 2px`).
- **Secondary / Obsidian:** Paper background with `1px` `#B8C2CF` border on light surfaces; `#1A222D` background with `1px` `#2A3544` border and `#60A5FA` focus ring on the obsidian bar.

### Chips & State Badges
- **Style:** Monospace `0.75rem` weight `600`, `2px 7px` padding, `4px` radius, full `1px` semantic border.
- **Quarantine Variant:** `#FFFBEB` background, `#92400E` ink, `#B45309` 2px outer ring (`var(--shadow-quarantine)`) plus leading `AlertTriangle` icon.

### Sheet Panels
- **Corner Style:** `6px` outer radius with `1px` `#D5DBE3` full perimeter border.
- **Header:** `#ECEFF3` instrument band (`.sheet-header`) separated by a `1px` bottom hairline.
- **Internal Padding:** `16px` on body panels, `0px` when hosting flush grids, tables, or split timelines.

### Inputs & Selectors
- **Style:** `36px` min-height (`40px` on `<= 768px`), `1px` `#B8C2CF` border, `4px` radius, monospace `0.75rem` text, `#1D4ED8` caret color.
- **Focus:** `2px` `#1D4ED8` outline with `2px` offset (`#60A5FA` on `.obsidian-bar`).

### Navigation (Preset Radiogroup & Artifact Tabs)
- **Preset Radiogroup:** WAI-ARIA `radiogroup` across the 5 flush preset trigger cells with arrow-key cycling and `Pressed Trigger Underline` while actively executing.
- **Artifact Tabs:** WAI-ARIA `tablist` inside `.sheet-header` with `ArrowLeft`/`ArrowRight`/`Home`/`End` support, raising the active tab onto `#FFFFFF` with a `1px` `#D5DBE3` border.

### Signature Component: Causality-Linked Chaos & W3C Trace Bench
- **Behavior:** Connects 5 deterministic chaos presets, explicit `202` warm-up recovery with AbortController cancel, Exogenous Oracle expected-vs-actual assertions, `veriledger.v1` SHA-256 hash-chain proofs, `BigInt`-precise W3C OTel span waterfalls, and 33 synced Helm/OpenTofu/Docker manifests in one unified telemetry reduction sheet.

## Do's and Don'ts

### Do:
- **Do** self-host `Inter` and `JetBrains Mono` via `@fontsource` so the static export emits zero external font requests under `connect-src 'self'`.
- **Do** parse and format 64-bit `seq_id`, `start_time_ns`, and `duration_ns` exclusively with `BigInt` (`parseNsBigInt` / `formatDurationFromNs`) so nanosecond epoch timestamps retain full precision.
- **Do** surface `202` cold-start warm-up progress via `role="status"` with the `Quarantine Ring` badge and `AbortController` cancellation.
- **Do** preserve instant state transitions under `@media (prefers-reduced-motion: reduce)`.

### Don't:
- **Don't** render kickers/eyebrows above headings, hero-metric stat cards, left-sidebar splits, or nested cards inside sheet panels.
- **Don't** use one-sided `border-left` accent bars on alert boxes or CSS border hacks; always frame inline alerts with a full 4-sided `1px` border and draw icons with `lucide-react`.
- **Don't** use emoji or raw Unicode glyphs in place of `lucide-react` icons, or leak pricing tables, commercial CTAs, or external portfolio links into the console.
