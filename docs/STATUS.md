# Status — LAPIN Print Hub

**Current state:** **v0.4.0 + post-audit hardening (Phase 3 LAPIN Web Interface complete & verified)**. End-to-end working Hub + Mobile-First SPA against simulated K1 Max and Ender-3 V2, repository connected to `origin/main`.
- Lab branding is **`LAPIN` (Laboratório de Pesquisa e Inovação, TEC Unifor)** across code, packages (`@lapin/*`), env vars (`LAPIN_*`), cookies (`lapin_session`), Linux paths (`/dev/lapin-*`), `systemd` units (`lapin-*`), UI, and docs, with official mark at [`docs/design/lapin-logo.png`](./design/lapin-logo.png).
- Backend (`@lapin/shared`, `@lapin/gcode`, `@lapin/hub`) and mobile-first SPA (`@lapin/web`: React 19 + Vite 6 + offline Plus Jakarta Sans Variable & JetBrains Mono Variable + UNIFOR-harmonized LAPIN design system in pt-BR, served statically by `@lapin/hub` via `@fastify/static` v11) are implemented and hardened:
  - Role hierarchy supports unlimited `master_admin` accounts (manage admins, delete/deactivate members and printers), regular `admin` accounts (add/edit printers and members), and `member` accounts, enforced transactionally in `AuthService` and SQLite Migration 003 (preserving historical jobs on user deletion).
  - Real no-camera-feed state (`CAMERA_NOT_CONFIGURED` / `hasCamera: false`) replaces fake SVG mock images when a printer has no camera configured, while `PasswordInput` adds an accessible show/hide toggle and `CancelPrintModal` replaces timed cancel confirmation.
  - G-code parser separates physical machine travel `bounds` (used exclusively by `validator.ts` hard safety bounds) from extruded part `printBounds` (excluding prime line and `END_GCODE` park/lift moves, while including Cura/Creality Print negative raft layers `;LAYER:-3..-1`), verified against real slicer output.
  - Design tokens in `apps/web/src/styles/tokens.css` are centralized around single base color tokens (`--lapin-yellow: #ffcc3d`, `--lapin-ok`, `--lapin-err`, `--lapin-ink`, `--lapin-surface`, `--lapin-canvas`) deriving hover/active/hairlines/tints/halos via `color-mix()`, with all graphic yellow accents unified onto `--accent` (`#ffcc3d`), WCAG 1.4.11 non-text contrast tokens (`--border-control`, `--gauge-track`), and layered physical shadows. Styles are split into 12 cohesive domain CSS modules (`apps/web/src/styles/*.css`, including `profile.css`) with co-located responsive/container rules, and frontend pages are decomposed into shared primitives (`PrinterStatusBadge`, `ThermalStrip`, `PrinterStateCallout`, `PrintProgressBlock`, `RoleBadge`, `UserAvatar`, `FontScaleControl`, `PrinterSearchBox`, `JobThumbnail`, `StateFeedback`, `ConfirmDangerModal`, `usePrinterJobControls`) plus focused `pages/admin/`, `pages/upload/`, and `pages/printer-detail/` sub-modules.
  - UNIFOR-harmonized UX refinements applied (Proposals 1B, 2, 4, 5; Proposal 3 discarded) plus full self-service `/profile` tab: compact 4-KPI clickable filter strip on the Dashboard (with single-row horizontal mobile strip and clean mobile topbar), subtly translucent sticky topbar (`92%` + `blur(8px)` with solid fallback), circular `UserAvatar` across Topbar/Profile/Admin, persisted `A- / A / A+` (`94%`/`100%`/`110%`) root typography control inside the account popover and `/profile` with `12px` minimum floor, adaptive fleet search + combobox autocomplete suggestions + sorting for 5+ printers, and self-service profile management (display name edit, binary-validated PNG/JPEG/WebP avatar upload/removal stored via Migration 004 `user_avatars` with `ON DELETE CASCADE`, and password change with session rotation + other-device session/WS revocation).
  - Security & reliability hardening verified by independent security audits, cross-model Claude review, and a 3-front swarm audit: CSRF/CSWSH Fetch Metadata + strict `Origin`/`Host` (with scheme validation) + `Cross-Origin-Resource-Policy: same-origin`, strict CSP, camera proxy SSRF/DNS-pinning/SVG-XSS/total-deadline/client-abort guards, pre-upgrade WebSocket per-user cap (`429`) + synchronous live-session re-check + `4402` rotation reconnect (never promoting old sockets) + hello-gated client backoff, transactional `freshActor`/session/credential re-checks across `scrypt`, non-destructive 401 cookie handling outside `/api/auth/me`, atomic Migration 003 FK rollback + DB handle cleanup on failure, concurrent orphan `.gcode`/thumbnail cleanup, `printerLocks` serialization, hardened binary avatar validation (`<= 512 KB`, `<= 2048 px`, full PNG/JPEG/WebP container checks rejecting APNG/animated WebP/truncated files, owner/admin authorization, `private, no-cache` + `ETag`/`304`, `nosniff` + sandbox CSP), and **77/77 tests passing** with **0 vulnerabilities** in `npm audit`.
- Visual identity (`v3.1 UNIFOR + LAPIN`, unified `#FFCC3D` graphic accent) is documented in [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md) and [`docs/design/prototype-v2.html`](./design/prototype-v2.html). Applied UNIFOR refinements and mock reference are documented in [`docs/design/UNIFOR_PROPOSALS.md`](./design/UNIFOR_PROPOSALS.md) and [`docs/design/unifor-proposals-mock.html`](./design/unifor-proposals-mock.html).

**Next steps (ordered to maximize offline PC work before brief physical Raspberry Pi access; see [`docs/HANDOFF.md`](./HANDOFF.md)):**
1. **Phase 4 (`v0.5.0`):** `apps/serial-daemon` isolated Marlin serial engine + `MarlinIpcAdapter` in `apps/hub` (100% tested on PC with simulated serial streams and injected faults).
2. **Offline Raspberry Pi prep (PC-only before hardware day):** implement and mock-test `MoonrakerAdapter` (code portion of Phase 6) + prepare production `systemd` units, `udev` rules, `scripts/deploy-pi.sh`, and a concise lab bench checklist so physical Pi setup runs in a single focused session.
3. **Physical Raspberry Pi day (Phases 5, 6 physical, 7, and 8 in the lab):** execute the lab bench checklist on the Pi 4, K1 Max, and Ender-3 V2.

---

## How to Test

Run from the repository root (`c:\codiguinhos\Github\hub-impressora` or Linux/macOS equivalent):

```bash
npm run check
```

- Expected result: **77/77 tests passing** (`@lapin/shared`: 9, `@lapin/gcode`: 26, `@lapin/hub`: 32, `@lapin/web`: 10) and `npm audit --audit-level=moderate` = **0 vulnerabilities**. All tests run against in-memory SQLite (`:memory:`) and mock adapters (zero real printers or serial ports).
- **Run full Hub + Web UI locally (simulated printers):**
  1. Copy `.env.example` to `.env` and set a strong `LAPIN_ADMIN_PASSWORD=<strong-password>` (at least 8 characters; leave `LAPIN_COOKIE_SECURE=false` for local HTTP).
  2. Run `npm run dev` (compiles everything and starts the Hub automatically loading `.env`) — or `npm start` if already built.
  3. Open `http://localhost:3000` on desktop or mobile (or run `npm --workspace @lapin/web run dev` on `:5173` in a second terminal while `:3000` is running for instant Vite hot reload).
- **Visual prototype reference:** [`docs/design/prototype-v2.html`](./design/prototype-v2.html) (standalone HTML/CSS/JS spec).

---

## Hardware & Lab Inventory (LAPIN — UNIFOR)

| Asset | Details | Verified? |
| :--- | :--- | :--- |
| **Printer 1** | **Creality K1 Max** (`DC34`), firmware **`1.3.3.5`** (minimum floor officially supported by Guilouz Helper Script) | Confirmed on printer screen |
| **Printer 2** | **Creality Ender-3 V2** (Marlin stock firmware, micro-USB data port, no built-in networking) | Confirmed; USB data cable + `+5 V` pin isolation still to prepare |
| **Host SBC** | **Raspberry Pi 4**, microSD flashed 2026-11-30 with Raspberry Pi OS Desktop (64-bit), hostname `Relay-Impressora` (`relay-impressora.local`), user `histuan`, SSH enabled, Ethernet DHCP, Pi Connect enabled | Card flashed; SSH currently holds `vitor@noteVitor` key only — still need to boot Pi, connect via Ethernet, and add dev PC SSH key |
| **Lab Network** | Wall Ethernet (RJ45) jack near the printers | Tested directly on K1 Max: got internet access with **no captive portal**; Tailscale outbound connectivity still to test on the Pi |
| **Dev PC** | Windows 11, Node.js `v24.14.1`, npm `11.11.0` | Verified locally |

---

## Active Decisions

- **Language & runtime:** End-to-end **TypeScript (`strict`)** on **Node.js 24 LTS**, npm workspaces, `node:sqlite`, `node:test`, `node:crypto.scrypt`. No Rust, no Tauri, no OctoPrint.
- **Process isolation:** Two independent `systemd` services on the Pi (`lapin-hub` and `lapin-serial-daemon`) so Hub updates never interrupt active USB prints.
- **Cohesion rule:** Organize strictly by responsibility (routes / services / core / db / adapters); no artificial line-count caps.
- **User provisioning (v1.0):** Admin-only user creation in the Hub UI (no public self-registration).
- **Remote access:** Start with private **Tailscale** (R\$ 0, up to 6 users); architecture kept safe for **Tailscale Funnel** (free public HTTPS URL) or **Cloudflare Tunnel** later without code changes.
- **Languages in repo:** Code, file names, commits, and technical docs in English; `README.md`, `docs/ops/*`, and web UI (`apps/web/src/strings/pt-br.ts`) in Brazilian Portuguese.
- **Visual identity (`v3.0 UNIFOR + LAPIN`):** Clean cool-slate academic canvas (`#EEF2F7` / `#FFFFFF` / `#141922`) + LAPIN master yellow accent (`--lapin-yellow: #FFCC3D`, `11.7:1` with `#141922`, `8.84:1` on `--gauge-track: #263040`) <=4% + layered physical elevation shadows + state-coded card top bars (`#141922` printing, yellow bed occupied, `#1D663C` ready); unified offline `@fontsource-variable/plus-jakarta-sans` (geometric-grotesque kinship with UNIFOR's Satoshi) + `@fontsource-variable/jetbrains-mono`; zero AI clichés (`impeccable detect` = 0 findings). **Saved for later:** automatic OS light/dark theme (`prefers-color-scheme` + `color-scheme: light dark` + `light-dark()`). v1.0 focuses on light mode only while keeping all components on semantic CSS tokens. See [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md).
- **Cross-model code review:** After finishing medium/large code phases, run `revisao-claude` via native `swarm` (`claude-opus-5-5-high`, Antigravity quota only — never `claude` CLI).
- **License:** MIT.

---

## Not Yet Verified Physically

- Outbound Tailscale / Tailscale Funnel connectivity on the UNIFOR LAPIN Ethernet jack.
- Exact `/dev/serial/by-path/*` path for the Ender-3 V2 on the Raspberry Pi 4.
- Root + Guilouz Helper Script installation on K1 Max (`1.3.3.5`).
- Camera model / MJPEG format (`v4l2-ctl --list-formats-ext`) for the Ender-3 V2 webcam.
