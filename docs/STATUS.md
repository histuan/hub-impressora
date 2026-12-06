# Status — LAPIN Print Hub

**Current state:** **v0.4.0 (Phase 3 LAPIN Web Interface complete & verified)** — End-to-end working Hub + Mobile-First SPA against simulated K1 Max and Ender-3 V2.
- Lab branding updated from `LAPAM` to **`LAPIN` (Laboratório de Pesquisa e Inovação — TEC Unifor)** across project documentation, with official mark saved at [`docs/design/lapin-logo.png`](./design/lapin-logo.png). *(Workspace package scopes `@lapam/*` and service unit names remain untouched until a dedicated code-rename pass is requested, keeping docs 100% aligned with `package.json`.)*
- Backend (`@lapam/shared`, `@lapam/gcode`, `@lapam/hub`) and mobile-first SPA (`@lapam/web`: React 19 + Vite 6 + offline Inter/JetBrains Mono + `v2.86` design system in pt-BR, served statically by `@lapam/hub` via `@fastify/static` v11) are implemented, security-hardened (CSRF/CSWSH Fetch Metadata + strict `Origin`/`Host`, strict CSP with zero inline font violations, camera proxy SSRF/DNS-pinning/SVG-XSS/size guards, WS session revocation, G-code command/comment smuggling blocks, transactional DB/history preservation), audited in two `gemini-4-neon-high` swarm rounds plus live browser verification across desktop (`1440×900`, `1024×768`), tablet (`768×1024`), and mobile (`390×844`, `320×568`), with **57/57 tests passing** and `npm run check` (`typecheck` + `build` + `test` + `npm audit`) reporting **0 vulnerabilities**.
- Visual identity (`v2.86` benchtop hardware-dashboard direction inspired by Bambu Handy/Studio/Farm Manager, Prusa Connect, and Creality Print, with honey yellow `#FDCE4C` accent + `#E5B32E` hairlines + official LAPIN logo and semantic tokens ready for future automatic system dark mode) is finalized in [`docs/design/prototype-v2.html`](./design/prototype-v2.html) and documented in [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md).

**Next step:**
1. Implement **Phase 4** in [`PHASES.md`](./PHASES.md) (`apps/serial-daemon` isolated Marlin serial protocol engine, state machine, safe pause/cancel macros, local IPC server, and `MarlinIpcAdapter` in `apps/hub`, verified against simulated serial streams with injected faults).

---

## How to Test

Run from the repository root (`c:\codiguinhos\Github\hub-impressora` or Linux/macOS equivalent):

```bash
npm run check
```

- Expected result (verified on v0.4.0): **57/57 tests passing** (`@lapam/shared`: 8, `@lapam/gcode`: 22, `@lapam/hub`: 22, `@lapam/web`: 5) and `npm audit --audit-level=moderate` = **0 vulnerabilities**. All tests run against in-memory SQLite (`:memory:`) and mock adapters (zero real printers or serial ports).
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
- **Visual identity (`v2.86`):** Clean cool-light base (`#FFFFFF` / `#EEF1F5` / `#12151A`) + honey yellow (`#FDCE4C`, `12.3:1` with `#12151A`; `#E5B32E` hairlines; `#7A570A` AA text) ≤4% + state-coded card top bars (`#12151A` printing, `#E5B32E` bed occupied, `#1D663C` ready); zero AI clichés (no purple, neon, glows, artificial gradients, glassmorphism, blueprint grid backgrounds, hazard stripes, fabricated metrics, or `999px` pill bubbles); offline `@fontsource` Inter + JetBrains Mono in production. **Saved for later:** automatic OS light/dark theme (`prefers-color-scheme` + `color-scheme: light dark` + `light-dark()`) — v1.0 focuses on light mode only while keeping all components on semantic CSS tokens. See [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md).
- **Cross-model code review:** After finishing medium/large code phases, run `revisao-claude` via native `swarm` (`claude-opus-5-5-high`, Antigravity quota only — never `claude` CLI).
- **License:** MIT.

---

## Not Yet Verified Physically

- Outbound Tailscale / Tailscale Funnel connectivity on the UNIFOR LAPIN Ethernet jack.
- Exact `/dev/serial/by-path/*` path for the Ender-3 V2 on the Raspberry Pi 4.
- Root + Guilouz Helper Script installation on K1 Max (`1.3.3.5`).
- Camera model / MJPEG format (`v4l2-ctl --list-formats-ext`) for the Ender-3 V2 webcam.
