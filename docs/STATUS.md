# Status — LAPAM Print Hub

**Current state:** **v0.3.0 (Phase 2 backend complete & hardened)** + **Pre-Phase 3 Visual Identity in progress**.
- Backend (`@lapam/shared`, `@lapam/gcode`, `@lapam/hub`) is implemented, audited via cross-model review (`claude-opus-5-5-high`), and hardened across 15 findings (39/39 tests passing on commit `29db980`).
- Visual identity exploration is underway in [`docs/design/prototype-v2.html`](./design/prototype-v2.html) with design rules and rejected directions recorded in [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md).

**Next step:**
1. Continue refining [`docs/design/prototype-v2.html`](./design/prototype-v2.html) (following [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md), `modern-web-guidance`, and the installed design skills) until the visual identity is approved.
2. Only after visual sign-off, implement **Phase 3** in [`PHASES.md`](./PHASES.md) (`apps/web` React + Vite mobile-first SPA in pt-BR, served statically by `apps/hub`).

---

## How to Test

Run from the repository root (`c:\codiguinhos\Github\hub-impressora` or Linux/macOS equivalent):

```bash
npm run typecheck
npm run build
npm test
```

- Expected result (verified on commit `29db980`): **39/39 tests passing** (`@lapam/shared`: 7, `@lapam/gcode`: 19, `@lapam/hub`: 13). All tests run against in-memory SQLite (`:memory:`) and mock adapters (zero real printers or serial ports).
- **Visual prototype:** Open [`docs/design/prototype-v2.html`](./design/prototype-v2.html) directly in any modern browser (standalone HTML/CSS/JS, zero CDN dependencies).

---

## Hardware & Lab Inventory (LAPAM — UNIFOR)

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
- **Visual identity (current direction, under refinement):** Clean light base (`#FFFFFF` / `#F5F6F8` / `#14171B`) + matte ochre/yellow (`#D8A93B`, `#7E5B0C` AA text) ≤4%; zero AI clichés (no purple, neon, glows, artificial gradients, glassmorphism, warm beige backgrounds, or `999px` pill bubbles); offline `@fontsource` Inter + JetBrains Mono in production. See [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md).
- **Cross-model code review:** After finishing medium/large code phases, run `revisao-claude` via native `swarm` (`claude-opus-5-5-high`, Antigravity quota only — never `claude` CLI).
- **License:** MIT.

---

## Not Yet Verified Physically

- Outbound Tailscale / Tailscale Funnel connectivity on the UNIFOR LAPAM Ethernet jack.
- Exact `/dev/serial/by-path/*` path for the Ender-3 V2 on the Raspberry Pi 4.
- Root + Guilouz Helper Script installation on K1 Max (`1.3.3.5`).
- Camera model / MJPEG format (`v4l2-ctl --list-formats-ext`) for the Ender-3 V2 webcam.
