# Visual Identity & Prototype Brief — LAPAM Print Hub

This document tracks the pre-Phase 3 visual identity exploration so design refinement can continue cleanly before implementing `apps/web`.

**Status:** In progress — visual direction is **not yet approved** for Phase 3 implementation. Do **not** scaffold or implement `apps/web` until the prototype is signed off.

**Editable Working Prototype:** [`prototype-v2.html`](./prototype-v2.html)

---

## 1. Prototype Contents (`prototype-v2.html`)

Standalone interactive HTML/CSS/JS file (zero external CDN dependencies) containing:
- **4 interactive views:** Impressoras (dashboard), Enviar `.gcode` (2-step upload + streaming validation report + top-down bed-fit SVG), Histórico recente (segmented filter + responsive table/cards), and Identidade (swatches, proportions, typography, component sheet).
- **Interactive safety flows:** 2-step "Confirmar mesa livre" modal (camera check → confirmation + audit log entry), armed two-click "Cancelar" button, target printer switching with live `GCODE_PRINTER_MISMATCH` and bed-overflow hatching recalculation.
- **Not yet mocked (optional to add before Phase 3):** Login screen and Admin screen (Printers CRUD + admin-only User management).

---

## 2. Approved Direction (Keep)

- **Clean light base:** Pure white (`#FFFFFF`) cards/dialogs over cool neutral mist (`#F5F6F8`), crisp borders (`#E3E6EB` / `#C8CDD6`), graphite text (`#14171B` primary, `#59616C` secondary at 6.1:1 contrast).
- **Restrained matte ochre/yellow accent (≤4% area):**
  - `--ocre: #D8A93B` (progress fill, active tab indicator, brand mark, physical lock accent).
  - `--ocre-deep: #7E5B0C` (6.1:1 WCAG AA contrast for ochre text/icons on white).
  - `--ocre-tint: #FBF5E4` and `--ocre-line: #E6D099` (physical bed-lock panel).
- **Semantic status colors:** Office green (`#246E44`), brick red (`#B2352A`), always paired with icons/shapes (never color alone).
- **Single dark focal region:** Camera viewport (`#1B1F24`) stands out immediately on the light cards.
- **Structured, crisp geometry:**
  - Header title + primary CTA aligned on the same row.
  - 4-column bordered `.summary-bar` for operational metrics.
  - Rectangular short-radius status tags (`5px`) and segmented controls for filters.
  - Balanced 2-column desktop printer grid + discrete horizontal expansion strip below (scales cleanly to 3–5+ printers).
- **Typography split:**
  - Clean Sans (`Inter` or `IBM Plex Sans`) across **all** UI prose, labels, kickers, and table headers (`>= 12px`, `font-variant-numeric: tabular-nums`).
  - Monospace (`JetBrains Mono`) strictly limited to literal technical strings: `.gcode` filenames, error codes (`GCODE_PRINTER_MISMATCH`), SHA-256 hashes, and USB `/dev/serial/by-path/*` paths.
  - **Offline fonts in Phase 3:** Bundle via `@fontsource-variable/inter` (or `@fontsource/ibm-plex-sans`) + `@fontsource-variable/jetbrains-mono` — never rely on Google Fonts CDN. (Standalone HTML preview falls back to system UI Sans because local artifact CSP blocks external font CDNs.)

---

## 3. Rejected Directions (Do Not Repeat)

- **AI visual clichés:** Purple/violet tones, neon highlights, artificial glows, decorative gradients, glassmorphism.
- **Warm beige / cream canvas (`#EFECE6`):** Rejected as looking generic/AI-generated; keep the background cool crisp white/mist.
- **Condensed or robotic UI fonts:** No `Bahnschrift` condensed headers; no `Consolas`/monospace in UI labels, date kickers, or table `<th>` headers.
- **Floating pill bubbles (`border-radius: 999px`):** Rejected for KPI counters, status chips, and filter buttons, as well as awkward wide empty gaps between left KPI pills and right-aligned CTAs.
- **Empty placeholder card stealing a desktop grid column:** Do not put an empty dashed "P03" card in a 3-column desktop row alongside 2 active printers.

---

## 4. Technical & Design Standards to Maintain

When iterating on `prototype-v2.html` or transitioning to Phase 3 (`apps/web`):

1. **Consult `modern-web-guidance` first** for every HTML/CSS/client JS change (already applied in v2: `color`, `tabs`, `card`; consult dialog/forms/tables guides as new screens are built).
   - Keep `@media (forced-colors: active)` fallbacks and restrict `forced-color-adjust: none` only to palette swatches and progress fills.
   - Keep `container-type: inline-size` + `@container` rules on printer cards so cards adapt to their own column width.
   - **Important Phase 3 routing note:** `prototype-v2.html` uses `role="tablist"` to switch in-page prototype panels, but the real React SPA top navigation (`/`, `/upload`, `/history`, `/admin`) must use semantic `<nav>` + `<a aria-current="page">`, not WAI-ARIA tabs.
2. **Apply design & accessibility checks:** WCAG 2.1 AA contrast (≥4.5:1 text, ≥3:1 non-text), ≥12px minimum font size, ≥44px mobile touch targets, clear non-color status indicators, concise pt-BR microcopy (to be stored in `apps/web/src/strings/pt-br.ts` in Phase 3).
3. **Domain safety visibility:** Physical bed-lock state (`unknown` / `occupied` / `clear_confirmed`), double confirmation with camera view, and hard G-code rejection reasons must remain unmistakable and impossible to miss on both desktop and mobile.
