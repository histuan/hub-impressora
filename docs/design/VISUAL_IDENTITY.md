# Visual Identity & Prototype Brief — LAPIN Print Hub

This document tracks the visual identity and UI specification for **LAPIN (Laboratório de Pesquisa e Inovação — TEC Unifor)** ahead of Phase 3 (`apps/web`).

**Status:** **v2.86 Final v1.0 Spec** — precision benchtop hardware-dashboard direction inspired by Bambu Handy/Studio/Farm Manager, Prusa Connect, and Creality Print, consolidated in [`prototype-v2.html`](./prototype-v2.html).

**Official Brand Asset:** [`lapin-logo.png`](./lapin-logo.png) (`640×640` PNG — lightbulb-rabbit mark on `#FF6501` orange ground, `#FFFFFF` body, `#B2B2B2` back ear, `#000000` linework).

**Approved Prototype:** [`prototype-v2.html`](./prototype-v2.html) — standalone interactive HTML/CSS/JS prototype (`zero` external CDN dependencies) optimized for lean code and visually/programmatically audited across `1440px`, `1280×680` laptop, `1024px`, `768px` tablet, `390px`, and `320px` with zero JS errors, zero horizontal overflow, and ≥44px mobile touch targets.

---

## 1. What Evolved from v2.0 to v2.86

- **Removed visual noise & AI clichés (`v2.2`):**
  - Removed the permanent black Raspberry Pi telemetry strip (`PID 842`, `SQLite WAL`, `41 °C`) — replaced by a compact `Hub online` button in the single topbar opening a CSS-anchored native `popover`.
  - Removed decorative graph-paper grid backgrounds, uppercase eyebrow kickers with colored squares, fake PID sparklines, fabricated metrics absent from `packages/shared` (volumetric flow, layer counter, thermal anomalies), camera reticle crosshair button, hazard zebra stripes, and redundant disabled lock buttons.
  - Replaced theatrical jargon with direct Brazilian Portuguese (`Impressoras`, `Bico`, `Mesa`, `Histórico`, `Pausar`, `Cancelar`, `Confirmar mesa livre`).
- **Layout symmetry, ergonomics & breakpoint precision (`v2.3` – `v2.82`):**
  - Independent `<details>` disclosure per printer card (`.grid { align-items: start; }`) with equalized closed heights (`677px × 677px` at `1440px`, `670px × 670px` fitting 100% above the `680px` laptop fold).
  - Unified toolbar placing `Enviar .gcode` right-aligned on the filter row; symmetric two-column `Enviar arquivo` layout (`621px × 621px`) with live Smart Match tags (`Compatível` / `Liberar mesa` / `Incompatível`), centered `Ocupação na mesa` SVG with `0,0` / `X →` / `Y ↑` slicer axes, and labeled dual thermal meters (`Bico` / `Mesa`).
  - Distinct semantic top-edge signal bars (`#12151A` graphite for active printing, `#E5B32E` warm honey line for bed occupied/action needed, `#1D663C` green for ready, `#8A94A3` neutral for paused, `#B42318` brick red for error) plus bench nameplate indices (`01` / `02`) and full-width target thermal bars.
- **Honey yellow refinement, code optimization & QoL state coherence (`v2.83` – `v2.86`):**
  - Updated primary accent to **honey yellow (`#FDCE4C`, `12.3:1` WCAG AAA with `#12151A`)** paired with **`--accent-line: #E5B32E`** strictly for crisp 2–3px hairlines and tiny status dots over white.
  - Optimized HTML/CSS/JS in `v2.84` (removed dead CSS variables, deduplicated media queries/utilities, eliminated duplicate base64 logo copies, cut inline styles by ~80%) with pixel-diff verification across 22 screenshots.
  - End-to-end stateful QoL (`v2.85`–`v2.86`): live K1 Max pause/resume and post-cancel cooldown transitions (`Mesa ocupada` with unfinished yellow PLA camera scene) sharing the dynamic 2-step bed-release modal (`Ender-3 V2` and `K1 Max`), live queue-count sync in `Enviar arquivo` and post-unlock `Ver fila` actions, real drag-and-drop `.gcode` validation, accurate History status badges (`Imprimindo · 68%` / `Pausada · 68%` / `Iniciando`), and unobtrusive keyboard shortcuts (`1`–`4` tabs, `/` search focus, `Esc` clear).

---

## 2. Visual Direction (Keep)

- **Clean cool-light base (v1.0 default):**
  - Canvas `--bg-canvas`: `#EEF1F5` (flat cool slate-alabaster — no grid pattern).
  - Surface `--bg-surface`: `#FFFFFF` cards/dialogs with `--bg-subtle: #F5F7FA` recessed inner wells and `--border-default: #D8DFE8` (tightening to `#B8C2CF` on hover/focus).
  - Graphite text (mathematically verified WCAG 2.1 AA/AAA ratios): `--text-primary: #12151A` (18.3:1 on white, 16.1:1 on canvas), `--text-secondary: #343B45` (11.3:1), `--text-muted: #505966` (7.1:1 on white, 6.3:1 on canvas).
- **Restrained honey yellow accent (≤4% area):**
  - `--accent: #FDCE4C` (progress bar fill and bed-release CTA; `12.3:1` WCAG AAA with `#12151A`; hover `#EEBD39`, active `#DDA928`).
  - `--accent-line: #E5B32E` (2–3px hairlines: active tab indicator, bed-occupied top bar/callout border, active thermal bars, and printing status dot over white).
  - `--accent-text: #7A570A` (`6.6:1` on white, `6.2:1` on `#FCF8EC`).
  - `--warn-bg: #FCF8EC` and `--warn-border: #E5CE96`.
  - Official LAPIN mark keeps its untouched `#FF6501` ground exclusively inside the logo badge.
- **Semantic status colors:** Office green (`#1D663C`, 7.0:1 on white), brick red (`#B42318`, 6.6:1), warm ochre (`#7A570A`, 6.6:1), always paired with icons/shapes (never color alone).
- **Single dark focal region:** Camera viewport (`#12161B`) remains dark regardless of page theme.
- **Typography split:**
  - Clean Sans (`Inter`) across all UI prose, labels, kickers, and table headers (`>= 12px`, `font-variant-numeric: tabular-nums`).
  - Monospace (`JetBrains Mono`) strictly limited to literal technical strings: `.gcode` filenames, error codes (`GCODE_PRINTER_MISMATCH`), endpoints, and USB `/dev/serial/by-path/*` paths.
  - **Offline fonts in Phase 3:** Bundle `@fontsource-variable/inter` + `@fontsource-variable/jetbrains-mono` — never rely on Google Fonts CDN.

---

## 3. Rejected Directions (Do Not Repeat)

- **AI visual clichés:** Purple/violet tones, neon highlights, artificial glows, decorative gradients, glassmorphism, blueprint grid backgrounds, uppercase eyebrow kickers with colored squares, fake telemetry bars, or hazard zebra stripes.
- **Warm beige / cream canvas (`#EFECE6`).**
- **Condensed or robotic UI fonts** (`Bahnschrift`, monospace in UI headings or table `<th>` headers).
- **Floating pill bubbles (`border-radius: 999px`)** for KPI counters, status chips, and filter buttons.
- **Fabricated telemetry** not backed by `packages/shared` (`PrinterStatus`, `PrinterProfile`, `GcodeMetadata`).

---

## 4. Saved Future Requirement — Automatic System Light/Dark Theme

> **Current scope (Phase 3 / v1.0):** Build and polish **Light Mode only** (`<meta name="color-scheme" content="light">`, `:root { color-scheme: light; }`).
>
> **Saved for later (Post-v1.0 enhancement):** Adapt automatically to the user's operating system color preference (dark OS → dark UI, light OS → light UI) without forcing a noisy header toggle.

To make future activation trivial without refactoring components:
1. **Semantic CSS tokens only:** Every component in `apps/web` must consume semantic custom properties (`--bg-canvas`, `--bg-surface`, `--bg-subtle`, `--bg-well`, `--border-subtle`, `--border-default`, `--border-strong`, `--text-primary`, `--text-secondary`, `--text-muted`, `--accent`, `--accent-text`, `--ok`, `--warn`, `--err`) — never raw hex literals in component stylesheets (except the isolated dark camera frame `--cam-bg`).
2. **Future activation mechanism (per `modern-web-guidance: dark-mode`):**
   - Update `<meta name="color-scheme" content="light dark">` in `index.html` and `color-scheme: light dark;` on `:root` so scrollbars, form controls, and initial canvas adapt natively without white flashes.
   - Map semantic tokens to their `-light` / `-dark` raw pairs using `light-dark()` behind `@supports (color: light-dark(white, black))` with a `@media (prefers-color-scheme: dark)` fallback on `:root` (draft dark tokens are already reserved in [`prototype-v2.html`](./prototype-v2.html)).
   - Keep camera viewports scoped dark (`--cam-bg: #12161B`) and verify WCAG AA contrast (≥4.5:1 text, ≥3:1 non-text) in both light and dark modes.

---

## 5. Technical & Accessibility Standards (Phase 3)

1. **Native modern HTML/CSS patterns:**
   - Single compact sticky topbar; secondary status behind native `popover` and secondary card specs behind native `<details>` (no headings inside `<summary>`).
   - Native `<dialog>` (`showModal()`, `overscroll-behavior: contain`, `closedby="any"` with pointer fallback) and native `<progress>`.
   - `container-type: inline-size` + `@container` rules on printer cards and responsive history table.
   - **Phase 3 routing note:** `prototype-v2.html` uses `role="tablist"` for single-file tab switching, while the real React SPA top navigation (`/`, `/upload`, `/history`, `/admin`) must use semantic `<nav>` + `<a aria-current="page">`.
2. **Accessibility:** WCAG 2.1 AA contrast, ≥12px minimum font size, ≥44px mobile touch targets, `@media (forced-colors: active)` and `@media (prefers-reduced-motion: reduce)` fallbacks, zero horizontal overflow down to `320px`.
3. **Domain safety visibility:** Physical bed-lock state (`unknown` / `occupied` / `clear_confirmed`), double confirmation (`local` or `remote_camera`), and hard G-code rejection reasons must remain unmistakable on both desktop and mobile.
