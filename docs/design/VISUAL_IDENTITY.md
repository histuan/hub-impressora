# Visual Identity & UI Decisions (v3.1)

Single source of truth for every approved visual, layout, typography, and UX decision for the **LAPIN Print Hub** (Laboratório de Pesquisa e Inovação, TEC Unifor). All values below match the live implementation in `apps/web/src/`.

- **Status:** **v3.1 UNIFOR + LAPIN (Production)**, applied across `apps/web/src/styles/` (12 domain stylesheets) and verified in a live browser across `1440x900`, `1024x768`, `860x768`, `740x768`, `640x760`, `390x844`, and `320x568` at both `100%` (`A`) and `110%` (`A+`).
- **Official brand asset:** [`lapin-logo.png`](./lapin-logo.png) (`640x640` PNG: lightbulb-rabbit mark on `#FF6501` ground, `#FFFFFF` body, `#B2B2B2` back ear, `#000000` linework). The `#FF6501` orange is reserved exclusively for the logo badge (`--brand-logo-bg`).
- **Related artifacts in this folder:**
  - [`UNIFOR_PROPOSALS.md`](./UNIFOR_PROPOSALS.md): critical evaluation of UNIFOR portal proposals (1B, 2, 4, 5 approved; 1A greeting and 3 edge-to-edge camera rejected).
  - [`prototype-v2.html`](./prototype-v2.html): historical standalone v2.86 layout spec.
  - [`unifor-proposals-mock.html`](./unifor-proposals-mock.html): interactive comparison simulator for the UNIFOR visual proposals.
  - [`queue-proposals-mock.html`](./queue-proposals-mock.html): interactive 5-proposal simulator for the future Print Queue (**Proposal B: enhanced right drawer** approved; see [`docs/plans/print-queue.md`](../plans/print-queue.md)).

---

## 1. Color System & Semantic Tokens (`apps/web/src/styles/tokens.css`)

All component stylesheets consume semantic CSS custom properties only. Raw hex or `rgba()` values are forbidden outside `tokens.css`. Derived tints, borders, hover/active states, rings, and shadows are generated from 7 base tokens via `color-mix()`:

| Base Token | Value | Role & Verified Contrast |
| :--- | :--- | :--- |
| `--lapin-yellow` | `#ffcc3d` | Master brand graphic accent (`<= 4%` area; `12.2:1` with `#141922`). |
| `--lapin-ink` | `#141922` | Primary graphite ink (`17.6:1` on white, `15.6:1` on canvas). |
| `--lapin-surface` | `#ffffff` | Card, topbar, popover, and dialog surface. |
| `--lapin-canvas` | `#eef2f7` | Flat cool-slate academic workspace canvas (no grid background). |
| `--lapin-ok` | `#1d663c` | Ready / success status (`7.0:1` on white). |
| `--lapin-err` | `#b42318` | Hard error / safety block (`6.6:1` on white). |
| `--lapin-paused` | `#7b8696` | Paused / neutral slate status bar. |

Additional locked tokens:
- `--accent-text`: `color-mix(in srgb, var(--lapin-yellow) 44%, #000000)` (`~6.5:1` AA on white for warning/accent text).
- `--border-control`: `#767f8c` (WCAG 1.4.11 non-text contrast `>= 3:1` on white and subtle surfaces for interactive inputs, KPI chips, and topbar buttons).
- `--gauge-track`: `color-mix(in oklab, var(--lapin-canvas) 88%, var(--lapin-ink))` (light slate empty gauge track behind dark fills: `--text-primary` for active print progress and idle thermal readings, `--text-muted` for paused progress, and `--accent-text` for active heating).
- `--cam-bg` / `--cam-surface`: `#12171e` / `#181f29` (fixed dark camera chamber regardless of page theme).
- Layered physical elevation shadows (`--shadow-xs`, `--shadow-topbar`, `--shadow-card`, `--shadow-card-hover`, `--shadow-btn`, `--shadow-pop`, `--shadow-dialog`).

---

## 2. Typography & Font Scale (`tokens.css` & `FontScaleControl.tsx`)

- **UI Sans (`--display`, `--sans`):** `"Satoshi", "Plus Jakarta Sans Variable", ...` bundled offline via `@fontsource-variable/plus-jakarta-sans` (zero external CDN requests; strict CSP `font-src 'self'`). Uses `font-variant-numeric: tabular-nums` for temperatures, progress, ETA, and counters.
- **Monospace (`--mono`):** `@fontsource-variable/jetbrains-mono` strictly limited to technical literals (`.gcode` filenames, error codes, endpoints, `/dev/serial/by-path/*` paths, bench index badges `01`/`02`).
- **Persisted text scale (`A-` / `A` / `A+`):** `94%`, `100%`, and `110%` stored in `localStorage` (`apps/web/src/core/font-scale.ts` and `apps/web/src/lib/font-scale.ts`), accessible from the Topbar account popover and the `/profile` page. Micro-labels use `max(12px, ...)` so `A-` never drops below the `12px` legibility floor.

---

## 3. Approved Layout & Navigation Decisions

### Topbar & Shell (`Topbar.tsx`, `MobileNav.tsx`, `shell.css`)
- **Translucent sticky topbar:** `92%` surface opacity with `backdrop-filter: blur(8px)` and solid fallback (`z-index: 20`).
- **5 semantic navigation links (`<nav>` + `<a aria-current="page">`):** `Impressoras` (`/`), `Enviar arquivo` (`/upload`), `Histórico` (`/history`), `Admin` (`/admin`, admin roles only), and `Perfil` (`/profile`). Breakpoints at `1240px`, `1080px`, `860px`, and `720px` prevent wrapping or clipping even at `A+` (`110%`).
- **Compact status & account popovers:** Hub connectivity pill (`Hub online` / offline) and circular `UserAvatar` button open native `popover` panels (no permanent dark telemetry strip).
- **Compact mobile topbar & bottom navigation (`<= 720px`):** Topbar trims to logo + status pill + circular avatar (all `>= 44px` touch targets); bottom tab bar displays all 5 short labels (`Painel`, `Enviar`, `Histórico`, `Admin`, `Perfil`) cleanly down to `320px`.

### Dashboard (`DashboardPage.tsx`, `PrinterSearchBox.tsx`, `PrinterCard.tsx`, `printers.css`)
- **Proposal 1B (no greeting):** Keeps `<h1>Impressoras</h1>` aligned with other pages, places `Enviar .gcode` (compact `Enviar` on mobile) in the header row, and replaces segmented filter buttons with a 4-item clickable KPI filter strip (`Todas`, `Imprimindo`, `Ação necessária`, `Prontas`) using a `#ffcc3d` active bar. On mobile, the KPI strip collapses into a single horizontal scrollable row (`>= 44px` height).
- **Proposal 5 + Autocomplete (`DASHBOARD_FLEET_SEARCH_THRESHOLD = 1`):** The `.fleet-tools` bar (search input with live ARIA combobox suggestions, match highlighting, `"Nenhuma impressora encontrada"` empty state, result counter, and sort dropdown) stays visible whenever at least `1` printer is registered (`apps/web/src/core/printer-view-model.ts`) so search and sorting remain immediately discoverable even with 2 lab printers. `.search-suggestions` sits at `z-index: 15`, beneath the sticky topbar (`20`).
- **Printer cards:** State-coded top edge bar (`#141922` printing, `#ffcc3d` bed occupied/attention, `#1d663c` ready, `#7b8696` paused, `#b42318` error), square bench nameplate (`01`, `02`), dark camera chamber with explicit `Sem câmera conectada` state when `hasCamera: false` (no fake SVG camera feeds), independent `<details>` spec disclosure, and unmistakable physical bed-lock callouts.

### Self-Service Profile (`/profile`, `ProfilePage.tsx`, `UserAvatar.tsx`, `profile.css`)
- Circular `UserAvatar` (initials fallback or uploaded PNG/JPEG/WebP photo) distinguishes people from square printer bench badges (`01`, `02`) across Topbar, Profile, and Admin.
- Authenticated users edit their display name, upload/remove their avatar (client resize + server binary validation `<= 512 KB`, `<= 2048 px`, `nosniff`, sandbox CSP, owner/admin access control), adjust `A- / A / A+`, and rotate their password (revoking peer sessions/WebSockets and reconnecting the active WebSocket cleanly via `4402`).

### Secondary Workflows
- **Upload (`/upload`):** Symmetric 2-column layout with real part footprint `BedFootprintSvg` (using extruded `printBounds` while `validator.ts` enforces full machine travel `bounds`), extracted PNG thumbnail, and Smart Match compatibility badges.
- **History (`/history`):** `@container` responsive table/card layout with printer filter, status filter, and keyboard search (`Alt+/` or `Ctrl+K`).
- **Dialogs:** Native `<dialog>` (`ModalDialog.tsx`) for 2-step bed confirmation (`BedConfirmModal.tsx`), armed print cancellation (`CancelPrintModal.tsx`), expanded camera (`CameraModal.tsx`), and danger confirmations (`ConfirmDangerModal.tsx`).

---

## 4. Rejected Directions (Do Not Reintroduce)

- **Proposal 1A greeting (`Olá, <Nome>`):** Rejected to preserve heading consistency across tabs (`Impressoras`, `Enviar arquivo`, `Histórico`, `Admin`, `Perfil`).
- **Proposal 3 edge-to-edge camera (AVA card style):** Rejected because it degrades the `Sem câmera conectada` state and breaks the `20px` card rhythm.
- **Visual noise & AI clichés:** Purple/violet accents, neon glows, decorative gradients, glassmorphism over content cards, blueprint grid backgrounds, fake metrics absent from `packages/shared`, pill bubbles (`999px`) for KPIs/filters, fake SVG camera streams, and condensed/robotic UI fonts.

---

## 5. CSS Architecture & Accessibility Guardrails

- **Deterministic cascade in `apps/web/src/main.tsx`:** `tokens.css` -> `primitives.css` -> `shell.css` -> `login.css` -> `camera.css` -> `printers.css` -> `tables.css` -> `detail.css` -> `upload.css` -> `admin.css` -> `profile.css` -> `modals.css`.
- **Responsive rules co-located by domain:** Media queries, `@container`, `@media (pointer: coarse)`, `@media (forced-colors: active)`, and `@media (prefers-reduced-motion: reduce)` live inside their owning stylesheet.
- **Non-negotiable browser gate:** `0` console errors, `0` CSP violations, `0` horizontal overflow down to `320px`, `>= 44px` mobile/coarse touch targets, and WCAG 2.1 AA contrast.

---

## 6. Saved Future Requirement (Post-v1.0)

**Automatic OS Light/Dark Mode:** v1.0 ships light mode only (`color-scheme: light`). Because all components consume semantic tokens in `tokens.css`, enabling automatic system dark mode later only requires updating `<meta name="color-scheme" content="light dark">` and mapping `-light`/`-dark` token pairs via `light-dark()` (with `@media (prefers-color-scheme: dark)` fallback) while keeping `--cam-bg` dark.
