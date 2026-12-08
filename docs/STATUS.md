# Status — LAPIN Print Hub

**Current state:** **Phases 0–4 + Offline Pre-Pi Prep complete & integrated on `main`**. End-to-end working Hub (`@lapin/hub`), Mobile-First SPA (`@lapin/web`), isolated Marlin USB serial daemon (`@lapin/serial-daemon`), `MoonrakerAdapter`, `MarlinIpcAdapter`, and Raspberry Pi 4 production ops artifacts (`deploy/systemd/*`, fail-closed `scripts/deploy-pi.sh`, `docs/ops/lab-bench-checklist.md`), all verified on PC against mocks and real local IPC.
- Lab branding is **`LAPIN` (Laboratório de Pesquisa e Inovação, TEC Unifor)** across code, packages (`@lapin/*`), env vars (`LAPIN_*`), cookies (`lapin_session`), Linux paths (`/dev/lapin-*`), `systemd` units (`lapin-*`), UI, and docs, with official mark at [`docs/design/lapin-logo.png`](./design/lapin-logo.png).
- Backend (`@lapin/shared`, `@lapin/gcode`, `@lapin/hub`) and mobile-first SPA (`@lapin/web`: React 19 + Vite 6 + offline Plus Jakarta Sans Variable & JetBrains Mono Variable + UNIFOR-harmonized LAPIN design system in pt-BR, served statically by `@lapin/hub` via `@fastify/static` v11) are implemented and hardened:
  - Role hierarchy supports unlimited `master_admin` accounts (manage admins, delete/deactivate members and printers), regular `admin` accounts (add/edit printers and members), and `member` accounts, enforced transactionally in `AuthService` and SQLite Migration 003 (preserving historical jobs on user deletion).
  - Real no-camera-feed state (`CAMERA_NOT_CONFIGURED` / `hasCamera: false`) replaces fake SVG mock images when a printer has no camera configured, while `PasswordInput` adds an accessible show/hide toggle and `CancelPrintModal` replaces timed cancel confirmation.
  - G-code parser separates physical machine travel `bounds` (used exclusively by `validator.ts` hard safety bounds) from extruded part `printBounds` (excluding prime line and `END_GCODE` park/lift moves, while including Cura/Creality Print negative raft layers `;LAYER:-3..-1`), verified against real slicer output.
  - Design tokens in `apps/web/src/styles/tokens.css` are centralized around single base color tokens (`--lapin-yellow: #ffcc3d`, `--lapin-ok`, `--lapin-err`, `--lapin-ink`, `--lapin-surface`, `--lapin-canvas`) deriving hover/active/hairlines/tints/halos via `color-mix()`, with all graphic yellow accents unified onto `--accent` (`#ffcc3d`), WCAG 1.4.11 non-text contrast tokens (`--border-control`, `--gauge-track`), and layered physical shadows. Styles are split into 12 cohesive domain CSS modules (`apps/web/src/styles/*.css`, including `profile.css`) with co-located responsive/container rules, and frontend pages are decomposed into shared primitives (`PrinterStatusBadge`, `ThermalStrip`, `PrinterStateCallout`, `PrintProgressBlock`, `RoleBadge`, `UserAvatar`, `FontScaleControl`, `PrinterSearchBox`, `JobThumbnail`, `StateFeedback`, `ConfirmDangerModal`, `usePrinterJobControls`) plus focused `pages/admin/`, `pages/upload/`, and `pages/printer-detail/` sub-modules.
  - UNIFOR-harmonized UX refinements applied (Proposals 1B, 2, 4, 5; Proposal 3 discarded) plus full self-service `/profile` tab: compact 4-KPI clickable filter strip on the Dashboard (with single-row horizontal mobile strip and clean mobile topbar), subtly translucent sticky topbar (`92%` + `blur(8px)` with solid fallback), circular `UserAvatar` across Topbar/Profile/Admin, persisted `A- / A / A+` (`94%`/`100%`/`110%`) root typography control inside the account popover and `/profile` with `12px` minimum floor, always-on fleet search (whenever 1+ printers exist) + combobox autocomplete suggestions + sorting, and self-service profile management (display name edit, binary-validated PNG/JPEG/WebP avatar upload/removal stored via Migration 004 `user_avatars` with `ON DELETE CASCADE`, and password change with session rotation + other-device session/WS revocation).
  - Isolated Marlin USB serial engine (`@lapin/serial-daemon`) + `MarlinIpcAdapter`: pure `N<line>`/`*<xor>` framing and parser (`protocol.ts`), `ok`-driven state machine with `Resend` history rewind, `busy`-aware watchdog, DTR boot settle + `M110 N0` + `M155 S2` handshake, deterministic safe pause/resume/cancel macros (`safety-macros.ts`), pre-opened immutable `FileHandle` streaming reader (`gcode-line-source.ts`), loopback/UNIX socket IPC server (`chmod 0600` / `X-Lapin-Ipc-Token` SHA-256 `timingSafeEqual`) refusing graceful shutdown during active USB prints, and Hub restart mid-print reconciliation.
  - `MoonrakerAdapter` (`apps/hub/src/adapters/moonraker*.ts`) + Raspberry Pi 4 production ops: streaming multipart SHA-256 upload (`POST /server/files/upload`, `422` handling), 8 GB storage free-space guard, WebSocket `printer.objects.subscribe` with exponential backoff, external print detection (`occupied` bed lock), startup job re-attachment/reconciliation across Hub restarts, live `cameraUrl` sync and offline probe cooldown, hardened `systemd` units (`lapin-hub.service`, `lapin-serial-daemon.service`, `lapin-ustreamer@.service`), fail-closed `scripts/deploy-pi.sh` verified end-to-end against real `lapin-serial-daemon`, and [`docs/ops/lab-bench-checklist.md`](./ops/lab-bench-checklist.md).
  - Security & reliability hardening verified by independent security audits, cross-model Claude review, a 3-front swarm audit, Priority 1 + Priority 2 hardening rounds, and Pre-Pi Lotes 1-7: CSRF/CSWSH Fetch Metadata + strict `Origin`/`Host` + `Cross-Origin-Resource-Policy: same-origin`, strict CSP, shared SSRF/DNS-pinning (`upstream-network.ts` covering IPv4-mapped IPv6, NAT64, cloud metadata, and dual-stack `resolvedAddresses`) across camera proxy and Moonraker HTTP/WS + same-host webcam discovery + MJPEG socket teardown, pre-upgrade WebSocket per-user cap (`429`) + synchronous live-session re-check + `4402` rotation reconnect + hello-gated client backoff + fast half-open WS termination on shutdown, post-auth per-user rate limits + separated unknown-username vs real-account lockout trackers + bounded `scrypt` concurrency, transactional `freshActor`/session/credential re-checks (including mid-upload session revalidation) + `printerLocks` serialization with emergency cancel preemption over slow pause/resume + terminal-state transition guards + `AdapterRegistry` anti-resurrection guard + `.gcode` storage pruning with on-demand disk-full emergency prune + concurrent upload headroom accounting + zero-orphan thumbnail cleanup, hardened `@lapin/gcode` parser (strict leading-junk/signed-opcode/decimal-subcode/scientific-notation guards, POSIX shlex, `#`/`*` Klipper truncation + duplicate key checks, `G91` duplicate-axis + full `(...)` kinematic clone, `G28 O`, `AUTOTEMP B`, chunk-spanning >64 KiB lines, `M92`/`M290`/`M302`/`M306`/`M28`/`G18`/`G19`/chamber/Klipper tuning macros, safe filename parens in `M117`/`M486`/`EXCLUDE_OBJECT`, property/fuzz + golden corpus + 30k-line realistic slicer stress tests), hardened `@lapin/serial-daemon` (pre-print SHA-256 verification on immutable `FileHandle`, unhomed-safe cancel macro + preempted `M105` 0 C target verification + unconfirmed heater-off `502` propagation + `POST /api/printers/:id/reset`, Linux `EIO` teardown without dead-port writes, `M420 S1` non-fatal handling + `MINTEMP` boot preservation + 5 s handshake timeout, `M84 S0`/`M84 S120` pause stepper hold, offline Marlin auto-reconnect with 5 s cooldown, unexpected mid-print reboot homing reset & cancel protection, post-pause `HOTEND_IDLE_TIMEOUT` reheat, stock Ender-3 V2 `M105` fallback + long-motion timeouts, `M117`/`M486` 95B frame cap, atomic pre-pull `deploy-pi.sh` USB protection + rollback), shared adapter contract suite + SPA error-reset/cancel-alert/upload-abort hardening, and **217/217 tests passing** with **0 vulnerabilities** in `npm audit`.
- Visual identity (`v3.1 UNIFOR + LAPIN`, unified `#FFCC3D` graphic accent) is documented in [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md) and [`docs/design/prototype-v2.html`](./design/prototype-v2.html). Applied UNIFOR refinements and mock reference are documented in [`docs/design/UNIFOR_PROPOSALS.md`](./design/UNIFOR_PROPOSALS.md) and [`docs/design/unifor-proposals-mock.html`](./design/unifor-proposals-mock.html).

**Next steps (see [`docs/ops/lab-bench-checklist.md`](./ops/lab-bench-checklist.md) and [`docs/HANDOFF.md`](./HANDOFF.md)):**
1. **Physical Raspberry Pi day (Phases 5, 6 physical, 7, and 8 in the lab):** execute [`docs/ops/lab-bench-checklist.md`](./ops/lab-bench-checklist.md) on the Pi 4, K1 Max (`1.3.3.5`), and Ender-3 V2 (SSH/Node 24/systemd, Hotspot `wlan0`, Tailscale, K1 Max Moonraker, Ender-3 V2 `+5 V` isolation + cold test + zero-downtime Hub restart, `uStreamer` on `127.0.0.1`, and pre-Funnel security checks).

---

## How to Test

Run from the repository root (`c:\codiguinhos\Github\hub-impressora` or Linux/macOS equivalent):

```bash
npm run check
```

- Expected result: **217/217 tests passing** (`@lapin/shared`: 9, `@lapin/gcode`: 49, `@lapin/serial-daemon`: 48, `@lapin/hub`: 100, `@lapin/web`: 11) and `npm audit --audit-level=moderate` = **0 vulnerabilities**. All tests run against in-memory SQLite (`:memory:`), simulated serial transports, and mock/local loopback IPC (zero real printers or hardware serial ports).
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
- **Visual identity (`v3.1 UNIFOR + LAPIN`):** Clean cool-slate academic canvas (`#EEF2F7` / `#FFFFFF` / `#141922`) + LAPIN master yellow accent (`--lapin-yellow: #FFCC3D`, `12.2:1` with `#141922`) <=4% + light slate `--gauge-track` with dark fills (`--text-primary` / `--text-muted` / `--accent-text`) + layered physical elevation shadows + state-coded card top bars (`#141922` printing, yellow bed occupied, `#1D663C` ready); unified offline `@fontsource-variable/plus-jakarta-sans` (geometric-grotesque kinship with UNIFOR's Satoshi) + `@fontsource-variable/jetbrains-mono`; zero AI clichés (`impeccable detect` = 0 findings). **Saved for later:** automatic OS light/dark theme (`prefers-color-scheme` + `color-scheme: light dark` + `light-dark()`). v1.0 focuses on light mode only while keeping all components on semantic CSS tokens. See [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md).
- **Cross-model code review:** After finishing medium/large code phases, run `revisao-claude` via native `swarm` (`claude-opus-5-5-high`, Antigravity quota only — never `claude` CLI).
- **License:** MIT.

---

## Not Yet Verified Physically

- Outbound Tailscale / Tailscale Funnel connectivity on the UNIFOR LAPIN Ethernet jack.
- Exact `/dev/serial/by-path/*` path for the Ender-3 V2 on the Raspberry Pi 4.
- Root + Guilouz Helper Script installation on K1 Max (`1.3.3.5`).
- Camera model / MJPEG format (`v4l2-ctl --list-formats-ext`) for the Ender-3 V2 webcam.
