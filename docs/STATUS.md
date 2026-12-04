# Status — LAPAM Print Hub

**Current state:** **v0.3.0 (Phase 2)** — `@lapam/hub` Fastify backend implemented with `node:sqlite` (WAL + migrations), `scrypt` + `HttpOnly` cookie auth, admin-only user management, bed-state lock + audit log, streaming G-code storage, mutex/`BEGIN IMMEDIATE` concurrency guard, `MockPrinterAdapter` (K1 Max + Ender-3 V2), authenticated camera proxy, and authenticated WebSocket stream (33/33 tests passing across all workspaces).
**Next step:** Phase 3 in [`PHASES.md`](./PHASES.md) (`apps/web` React + Vite mobile-first dashboard in pt-BR, served statically by `apps/hub`).

---

## Hardware & Lab Inventory (LAPAM — UNIFOR)

| Asset | Details | Verified? |
| :--- | :--- | :--- |
| **Printer 1** | **Creality K1 Max** (`DC34`), firmware **`1.3.3.5`** (minimum floor officially supported by Guilouz Helper Script) | Confirmed on printer screen |
| **Printer 2** | **Creality Ender-3 V2** (Marlin stock firmware, micro-USB data port, no built-in networking) | Confirmed; USB data cable + `+5 V` pin isolation still to prepare |
| **Host SBC** | **Raspberry Pi 4**, microSD flashed 2026-11-30 with Raspberry Pi OS Desktop (64-bit), hostname `Relay-Impressora` (`relay-impressora.local`), user `histuan`, SSH enabled, Ethernet DHCP, Pi Connect enabled | Card flashed; SSH currently holds `vitor@noteVitor` key only — still need to boot Pi, connect via Ethernet, and add dev PC (`thiag`) key |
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
- **License:** MIT.

---

## Not Yet Verified Physically

- Outbound Tailscale / Tailscale Funnel connectivity on the UNIFOR LAPAM Ethernet jack.
- Exact `/dev/serial/by-path/*` path for the Ender-3 V2 on the Raspberry Pi 4.
- Root + Guilouz Helper Script installation on K1 Max (`1.3.3.5`).
- Camera model / MJPEG format (`v4l2-ctl --list-formats-ext`) for the Ender-3 V2 webcam.
