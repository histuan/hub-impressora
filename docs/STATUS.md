# Status — LAPIN Print Hub

**Current state:** **v0.4.0 + post-audit hardening (Phase 3 LAPIN Web Interface complete & verified)**. End-to-end working Hub + Mobile-First SPA against simulated K1 Max and Ender-3 V2, repository connected to `origin/main`.
- Lab branding is **`LAPIN` (Laboratório de Pesquisa e Inovação, TEC Unifor)** across docs and UI, with official mark at [`docs/design/lapin-logo.png`](./design/lapin-logo.png). Next dedicated step is the full code rename from `lapam` to `lapin` (see [`docs/HANDOFF.md`](./HANDOFF.md)).
- Backend (`@lapam/shared`, `@lapam/gcode`, `@lapam/hub`) and mobile-first SPA (`@lapam/web`: React 19 + Vite 6 + offline Inter/JetBrains Mono + `v2.86` design system in pt-BR, served statically by `@lapam/hub` via `@fastify/static` v11) are implemented and hardened:
  - G-code parser separates physical machine travel `bounds` (used exclusively by `validator.ts` hard safety bounds) from extruded part `printBounds` (excluding prime line and `END_GCODE` park/lift moves, while including Cura/Creality Print negative raft layers `;LAYER:-3..-1`), verified against real slicer output.
  - Design tokens in `apps/web/src/styles/tokens.css` are centralized around single base color tokens (`--lapin-yellow: #ffcc3d`, `--lapin-ok`, `--lapin-err`, `--lapin-ink`, `--lapin-surface`, `--lapin-canvas`) deriving hover/active/hairlines/tints/halos via `color-mix()` with zero hardcoded hex/`rgba()` outside `tokens.css`.
  - Security & reliability hardening verified by **Claude Opus 5.5 (High)** cross-model review (Round 1) + independent read-only audit of `5711f7a` (Round 2): CSRF/CSWSH Fetch Metadata + strict `Origin`/`Host`, strict CSP, camera proxy SSRF/DNS-pinning/SVG-XSS/total-deadline/client-abort guards, pre-upgrade WebSocket per-user cap (`429`) + hello-gated client backoff, concurrent orphan `.gcode`/thumbnail cleanup, `printerLocks` serialization on `pause`/`resume`/`cancel` during in-flight `startPrint`, session-revocation UI teardown, `1024×768` header fix, and **63/63 tests passing** with **0 vulnerabilities** in `npm audit`.
- Visual identity (`v2.86` benchtop hardware-dashboard direction, now using `#FFCC3D` primary yellow via `--lapin-yellow`) is documented in [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md) and [`docs/design/prototype-v2.html`](./design/prototype-v2.html).

**Next steps (ordered to maximize offline PC work before brief physical Raspberry Pi access; see [`docs/HANDOFF.md`](./HANDOFF.md)):**
1. **Full code rename `LAPAM` -> `LAPIN`** in an isolated commit (`@lapin/*` workspaces, `LAPIN_*` env vars, `lapin_session` cookie, `/dev/lapin-*` paths, `lapin-hub`/`lapin-serial-daemon`/`lapin-ustreamer@` units, mock printer & admin seed names, docs, tests, CI).
2. **Phase 4 (`v0.5.0`):** `apps/serial-daemon` isolated Marlin serial engine + `MarlinIpcAdapter` in `apps/hub` (100% tested on PC with simulated serial streams and injected faults).
3. **Offline Raspberry Pi prep (PC-only before hardware day):** implement and mock-test `MoonrakerAdapter` (code portion of Phase 6) + prepare production `systemd` units, `udev` rules, `scripts/deploy-pi.sh`, and a concise lab bench checklist so physical Pi setup runs in a single focused session.

---

## How to Test

Run from the repository root (`c:\codiguinhos\Github\hub-impressora` or Linux/macOS equivalent):

```bash
npm run check
```

- Expected result (verified on v0.4.0 + post-audit hardening): **63/63 tests passing** (`@lapam/shared`: 8, `@lapam/gcode`: 26, `@lapam/hub`: 24, `@lapam/web`: 5) and `npm audit --audit-level=moderate` = **0 vulnerabilities**. All tests run against in-memory SQLite (`:memory:`) and mock adapters (zero real printers or serial ports).
- **Run full Hub + Web UI locally (simulated printers):**
  1. Copy `.env.example` to `.env` and set a strong `LAPAM_ADMIN_PASSWORD=<strong-password>` (at least 8 characters; leave `LAPAM_COOKIE_SECURE=false` for local HTTP).
  2. Run `npm run dev` (compiles everything and starts the Hub automatically loading `.env`) — or `npm start` if already built.
  3. Open `http://localhost:3000` on desktop or mobile (or run `npm --workspace @lapam/web run dev` on `:5173` in a second terminal while `:3000` is running for instant Vite hot reload).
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
- **Process isolation:** Two independent `systemd` services on the Pi (`lapam-hub` and `lapam-serial-daemon`) so Hub updates never interrupt active USB prints.
- **Cohesion rule:** Organize strictly by responsibility (routes / services / core / db / adapters); no artificial line-count caps.
- **User provisioning (v1.0):** Admin-only user creation in the Hub UI (no public self-registration).
- **Remote access:** Start with private **Tailscale** (R\$ 0, up to 6 users); architecture kept safe for **Tailscale Funnel** (free public HTTPS URL) or **Cloudflare Tunnel** later without code changes.
- **Languages in repo:** Code, file names, commits, and technical docs in English; `README.md`, `docs/ops/*`, and web UI (`apps/web/src/strings/pt-br.ts`) in Brazilian Portuguese.
- **Visual identity (`v2.86`):** Clean cool-light base (`#FFFFFF` / `#EEF1F5` / `#12151A`) + yellow accent (`--lapin-yellow: #FFCC3D`, `12.2:1` with `#12151A`, deriving hover/active/hairlines/tints/AA text via `color-mix()` in `apps/web/src/styles/tokens.css`) <=4% + state-coded card top bars (`#12151A` printing, yellow bed occupied, `#1D663C` ready); zero AI clichés (no purple, neon, glows, artificial gradients, glassmorphism, blueprint grid backgrounds, hazard stripes, fabricated metrics, or `999px` pill bubbles); offline `@fontsource` Inter + JetBrains Mono in production. **Saved for later:** automatic OS light/dark theme (`prefers-color-scheme` + `color-scheme: light dark` + `light-dark()`). v1.0 focuses on light mode only while keeping all components on semantic CSS tokens. See [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md).
- **Cross-model code review:** After finishing medium/large code phases, run `revisao-claude` via native `swarm` (`claude-opus-5-5-high`, Antigravity quota only — never `claude` CLI).
- **License:** MIT.

---

## Not Yet Verified Physically

- Outbound Tailscale / Tailscale Funnel connectivity on the UNIFOR LAPIN Ethernet jack.
- Exact `/dev/serial/by-path/*` path for the Ender-3 V2 on the Raspberry Pi 4.
- Root + Guilouz Helper Script installation on K1 Max (`1.3.3.5`).
- Camera model / MJPEG format (`v4l2-ctl --list-formats-ext`) for the Ender-3 V2 webcam.
