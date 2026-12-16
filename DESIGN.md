---
name: ActGuard Chaos & Trace Console
description: Industrial telemetry bench for deterministic chaos execution, 202 warm-up recovery, and W3C OTel trace verification
colors:
  cobalt-signal: "#0f62fe"
  cobalt-signal-deep: "#0a4ad1"
  cobalt-signal-wash: "#edf4ff"
  cobalt-signal-border: "#adc9ff"
  mineral-slate: "#111822"
  mineral-slate-elevated: "#1b2534"
  mineral-paper: "#f3f5f8"
  instrument-white: "#ffffff"
  rail-wash: "#e8edf4"
  hover-tint: "#eef2f8"
  code-tint: "#f8fafc"
  hairline-rule: "#d0d7e2"
  strong-rule: "#9aa6b8"
  ink-primary: "#111822"
  ink-secondary: "#414e62"
  ink-muted: "#556277"
  ink-on-dark: "#f3f5f8"
  ink-on-dark-muted: "#aeb9ca"
  emerald-pass: "#0d7a5f"
  emerald-pass-ink: "#085c47"
  emerald-pass-wash: "#ecf8f3"
  amber-warmup: "#b45309"
  amber-warmup-ink: "#8a3d05"
  amber-warmup-wash: "#fef6e7"
  crimson-fail: "#c81e1e"
  crimson-fail-ink: "#991b1b"
  crimson-fail-wash: "#fef1f1"
typography:
  headline:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.01em"
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "0em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "0.02em"
  mono:
    fontFamily: "ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace"
    fontSize: "0.75rem"
    fontWeight: 600
    lineHeight: 1.45
    letterSpacing: "0em"
rounded:
  xs: "2px"
  sm: "4px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "32px"
components:
  button-primary:
    backgroundColor: "{colors.cobalt-signal}"
    textColor: "{colors.instrument-white}"
    rounded: "{rounded.xs}"
    padding: "9px 14px"
  button-primary-hover:
    backgroundColor: "{colors.cobalt-signal-deep}"
  button-secondary:
    backgroundColor: "{colors.instrument-white}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.xs}"
    padding: "8px 12px"
  input-field:
    backgroundColor: "{colors.instrument-white}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.xs}"
    padding: "7px 10px"
  pane-surface:
    backgroundColor: "{colors.instrument-white}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.sm}"
    padding: "16px"
  badge-pass:
    backgroundColor: "{colors.emerald-pass-wash}"
    textColor: "{colors.emerald-pass-ink}"
    rounded: "{rounded.xs}"
    padding: "2px 8px"
  badge-warn:
    backgroundColor: "{colors.amber-warmup-wash}"
    textColor: "{colors.amber-warmup-ink}"
    rounded: "{rounded.xs}"
    padding: "2px 8px"
  badge-fail:
    backgroundColor: "{colors.crimson-fail-wash}"
    textColor: "{colors.crimson-fail-ink}"
    rounded: "{rounded.xs}"
    padding: "2px 8px"
---

# Design System: ActGuard Chaos & Trace Console

## Overview

**Creative North Star: "The Industrial Telemetry Bench"**

The ActGuard Chaos & Trace Console is built as a daylight-legible industrial telemetry instrument. Rather than dark-neon security theater or floating marketing cards, it pairs a deep mineral-slate utility shell with crisp white instrument panes on a cool mineral-paper canvas, separated strictly by 1px hairline rules. Every visual element earns its place by surfacing live wire-contract state: `202` cold-start recovery timers, exogenous oracle assertions, `veriledger.v1` SHA-256 chain hashes, W3C OTel span waterfalls, and self-hosting IaC manifests.

The surface avoids kickers or eyebrows above headings, decorative section numbers, gradient typography, nested cards, and emoji icons. Color carries strict semantic responsibility: one primary signal accent drives active selection and execution, while emerald, amber, and crimson are reserved exclusively for deterministic pass, warm-up, and fault states.

**Key Characteristics:**
- Cool slate-mineral daylight workbench anchored by a dark mineral-slate utility header.
- Zero drop shadows or elevated card stacks; structural clarity via 1px hairline borders and tonal rail washes.
- System workhorse sans for controls and prose, paired strictly with `tabular-nums` monospace for trace IDs, nanosecond timings, SHA-256 hashes, and manifest payloads.
- Immediate pre-hydrated baseline telemetry with inline drill-down inspection and zero modal interruptions.

## Colors

The palette is intentionally restrained: cool mineral neutrals provide high-contrast legibility (>= 4.5:1 across all body, label, and muted metadata text), Cobalt Signal marks primary actions and selected telemetry rows, and semantic pass/warn/fail hues indicate deterministic contract outcomes.

### Primary
- **Cobalt Signal** (`cobalt-signal`): Primary action fill ("Run Selected Preset"), active tab indicator, selected focus ring, and normal-path trace waterfall span bars.
- **Cobalt Signal Deep** (`cobalt-signal-deep`): Hover state for primary buttons and interactive monospace preset identifiers on light surfaces.

### Neutral
- **Mineral Slate** (`mineral-slate`): Top utility bar background anchoring the console shell.
- **Mineral Paper** (`mineral-paper`): Outer workbench canvas behind split panes.
- **Instrument White** (`instrument-white`): Primary workspace pane surface for preset rows, assertion tables, waterfall tracks, and code viewers.
- **Rail Wash** (`rail-wash`): Pane headers, table headers, waterfall track gutters, and tab strip backing.
- **Hairline Rule & Strong Rule** (`hairline-rule`, `strong-rule`): 1px structural dividers between panes, rows, and form inputs.
- **Primary & Secondary Ink** (`ink-primary`, `ink-secondary`, `ink-muted`): High-contrast slate inks maintaining >= 4.5:1 contrast across white and rail-wash surfaces.

### Named Rules
**The Semantic-Only Color Rule.** Emerald (`emerald-pass`), amber (`amber-warmup`), and crimson (`crimson-fail`) appear strictly on deterministic oracle verdicts, `202 warming_up` banners, `[REDACTED]` attribute badges, and `ERROR` trace spans; inactive controls never wear full-saturation status fills.

**The Single-Signal Accent Rule.** Cobalt Signal is reserved for primary actions, active selections, focus outlines, and text selection highlights (`::selection`) so the operator's eye tracks state changes without visual competition.

## Typography

**Display Font:** System UI sans (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`)
**Body Font:** System UI sans (shared workhorse UI family for zero remote font requests and instant `<50ms` static paint)
**Label/Mono Font:** System monospace (`ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace`)

**Character:** Compact, fixed-rem Operate-mode scale where headings rely on weight (`600`) and clear spatial separation rather than decorative display sizing or fluid clamps.

### Hierarchy
- **Headline** (`600`, `1rem`, `1.25` line-height, `-0.01em` tracking): Top utility bar console title.
- **Title** (`600`, `0.9375rem`, `1.3` line-height): Pane section headings (`Deterministic Chaos Presets`, `Exogenous Oracle Verdict`, `W3C OTel Trace Waterfall`, `Span Inspector`, `Self-Host Manifest & Chaos Artifact Explorer`).
- **Body** (`400`, `0.875rem`, `1.5` line-height): Preset descriptions, banner status explanations, and table cells.
- **Label** (`600`, `0.75rem`, `1.3` line-height, `0.02em` tracking): Input labels, table column headers, and metric cell labels.
- **Mono** (`600`, `0.75rem`, `1.45` line-height, `tabular-nums`): `traceparent`, `trace_id`, `span_id`, `idempotency_key`, nanosecond durations, SHA-256 digests, and manifest code blocks.

### Named Rules
**The Tabular Measurement Rule.** Monospace typography with `font-variant-numeric: tabular-nums` is restricted to machine identifiers, timings, byte counts, and hashes; UI navigation, buttons, and prose stay in the system sans face.

## Layout

The console uses a full-width top utility band (`48px`+ compact bar) above a `1440px` max-width two-column split workbench (`336px` fixed left Preset Runner Rail + `minmax(0, 1fr)` fluid right telemetry stack) with `16px` (`--space-4`) structural gutters. Inside the right telemetry column, the `OracleVerdictBanner` sits above a `1.35fr / 1fr` split pairing the `TraceWaterfall` with the inline `SpanInspector`, followed by the full-width `ArtifactExplorer`.

Below `1024px` (including `390px` mobile viewports), the workbench collapses cleanly to a single `minmax(0, 1fr)` column with `12px` gutters, `2x2` metric grids, stacked span timeline tracks, and internal horizontal scrolling strictly inside code blocks and assertion tables so `document.documentElement.scrollWidth <= clientWidth` holds at every breakpoint.

## Elevation & Depth

This system uses zero drop shadows (`box-shadow: none`). Depth and containment are conveyed purely through surface value shifts (`mineral-paper` canvas -> `instrument-white` panes -> `rail-wash` headers -> `code-tint` telemetry cells) bounded by crisp `1px solid` hairline rules (`hairline-rule`). Interactive focus uses a high-contrast `2px solid` Cobalt Signal outline with a `2px` offset (`:focus-visible`).

### Named Rules
**The Zero-Shadow Hairline Rule.** Panes never cast ambient or offset shadows and never nest bordered cards inside bordered cards; internal subdivisions use flush `1px` top/bottom row dividers.

## Shapes

Instrument geometry favors crisp, rectilinear industrial corners: `2px` (`xs`) on buttons, inputs, status badges, progress tracks, and waterfall bars, and `4px` (`sm`) on outer workbench panes. Borders remain full four-sided `1px` strokes rather than one-sided accent stripes.

## Components

Every interactive control implements default, hover, `:focus-visible`, active, and disabled states with a `150ms` ease transition and authored `14px–16px` inline SVGs (`1.75px` stroke).

### Buttons
- **Shape:** Rectilinear (`2px` radius).
- **Primary:** Cobalt Signal (`#0f62fe`) fill with white text (`9px 14px` padding), darkening to `#0a4ad1` on hover and dimming to `0.6` opacity when disabled during active polling.
- **Secondary / Compact:** Instrument White fill with `1px` strong border (`#9aa6b8`) and `#111822` ink (`8px 12px` or `4px 10px` padding), shifting to `#eef2f8` on hover.

### Chips
- **Style:** `2px` radius rectangular badge (`2px 8px` padding, `0.6875rem` weight `600`) pairing tinted semantic washes (`emerald-pass-wash`, `amber-warmup-wash`, `crimson-fail-wash`, `cobalt-signal-wash`) with matching `1px` borders and `>= 4.5:1` ink.
- **State:** `PASS` / `INTACT` in emerald, `202` / `[REDACTED]` in amber, `FAIL` / `ERROR` in crimson, and `IDEMPOTENT REPLAY` in cobalt signal.

### Cards / Containers
- **Corner Style:** `4px` radius (`sm`) on top-level panes only.
- **Background:** `instrument-white` body paired with `rail-wash` header band.
- **Shadow Strategy:** Flat (`none`), separated by `1px` `hairline-rule`.
- **Internal Padding:** `12px 16px` on headers, `16px` on body panels.

### Inputs / Fields
- **Style:** `1px` `strong-rule` border on `instrument-white`, `2px` radius, `7px 10px` padding, monospace text (`0.75rem`) for `idempotency_key`.
- **Focus:** `2px solid` Cobalt Signal outline (`2px` offset) plus themed Cobalt Signal caret (`caret-color`) and selection highlight.

### Navigation
- **Style:** Top utility bar mode selector + flush underline tab strip (`border-bottom: 2px solid` Cobalt Signal on active tab) inside `ArtifactExplorer`.

### Causality-Linked Trace Waterfall & Span Inspector
- Each span row renders as a full-width accessible `<button role="option">` with parent-child indentation guides, proportional timeline bar positioned from `start_time_ns` and `duration_ns`, semantic error/ledger bar coloring, and inline side-by-side inspection showing scrubbed `[REDACTED]` headers alongside `veriledger.v1` hash linkage.

## Do's and Don'ts

### Do:
- **Do** use `tabular-nums` monospace strictly on IDs, nanosecond timings, SHA-256 digests, and manifest code.
- **Do** surface `202 warming_up` retry countdowns, target endpoints, and cancellation inline with `aria-live="polite"`.
- **Do** maintain `min-width: 0` on all grid/flex containers and `overflow-x: auto` inside code/table wrappers to prevent horizontal page overflow at `390px`.
- **Do** author consistent `1.75px`-stroke inline SVGs for every status or action icon.

### Don't:
- **Don't** add kickers, uppercase eyebrow labels above headings, or `01 / 02` section numbers.
- **Don't** nest bordered cards inside other bordered cards or apply one-sided vertical accent stripes (`border-left: 3px solid ...`) on rounded boxes.
- **Don't** import remote fonts (`fonts.googleapis.com`), gradient text fills, or Unicode emojis.
- **Don't** block telemetry inspection behind modal dialogs or 60-second uninterruptible fetch spinners.
