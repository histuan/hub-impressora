# Phased Roadmap — LAPIN Print Hub

Each phase has a closed scope, pre-implementation **Security & Failure-Mode Invariants**, automated verification ([`npm run check`](./STATUS.md#how-to-test)), a `security` skill audit over phase changes, and a clear "Done when" gate.
Phases **0 through 4** run entirely on a developer PC (Windows/Linux/macOS) without needing the Raspberry Pi or physical printers. Much of the software for Phases 5 to 8 is already in `main` and tested on a PC, but those phases close only after the checks on the real machines. The [status page](./STATUS.md#not-yet-verified-physically) separates the two.

---

## Phase 0 — Documentation & Monorepo Scaffold (`v0.1.0`) ✅

**Goal:** Establish documentation optimized for humans and agents plus a compiling TypeScript workspace skeleton.

- `AGENTS.md`, `CLAUDE.md`, `README.md`, `LICENSE` (MIT), `CHANGELOG.md`.
- `docs/`: `ARCHITECTURE.md`, `PHASES.md`, `EDGE_CASES.md`, `STATUS.md`, `GOTCHAS.md`, `protocols/*`, `ops/*`.
- Root `package.json` (npm workspaces), `tsconfig.base.json`, `.gitignore`, `.editorconfig`.
- Minimal skeletons for `packages/shared`, `packages/gcode`, `apps/hub`, `apps/serial-daemon`, `apps/web`.

**Done when:** `npm run typecheck` and `npm run build` succeed cleanly from the repo root.

---

## Phase 1 — Shared Contracts & Streaming G-code Validator (`v0.2.0`) ✅

**Goal:** Build the pure shared domain contracts and the streaming `.gcode` parser/validator.

- `packages/shared`: `PrinterProfile`, `PrinterStatus`, `BedState`, `PrintJob`, `JobState`, `UserRole`, `ErrorCode`, `PrinterAdapter`, Zod schemas, WebSocket event contracts.
- `packages/gcode`:
  - Streaming line reader (`stream-reader.ts`) — handles large files without loading them into memory.
  - Slicer metadata extraction (`metadata-parser.ts`) for OrcaSlicer, PrusaSlicer, and Creality Print (model, filament type/grams, estimated time, bed dimensions, max `M104`/`M109`/`M140`/`M190` temps, coordinate bounds `X/Y/Z`).
  - Embedded base64 PNG thumbnail extractor (`thumbnail-extractor.ts`).
  - Validator (`validator.ts`) comparing extracted metadata against `PrinterProfile` (hard blocks for bounds/temps/binary/truncated files; warning for missing slicer model metadata).
- Fixtures and `node:test` suites covering K1 Max G-code, Ender-3 V2 G-code, cross-printer mismatch, excessive temperature, binary file disguised as `.gcode`, and truncated file.

**Done when:** `npm test` passes all unit tests in `packages/shared` and `packages/gcode`.

---

## Phase 2 — Hub Backend Core, SQLite, Auth & Mock Adapter (`v0.3.0`) ✅

**Goal:** Build the working backend (`apps/hub`) running locally against two simulated printers (K1 Max + Ender-3 V2).

- `node:sqlite` initialization (`WAL`, `foreign_keys`), numbered migrations (`001_init.ts`), and isolated repositories (`users`, `sessions`, `printers`, `jobs`, `audit_log`).
- Authentication (`node:crypto.scrypt`, `HttpOnly` cookie sessions, login rate-limiting, `admin` / `member` authorization, initial admin bootstrap CLI/env). Admin-only user creation (no public self-signup).
- Pure core modules: `bed-state.ts`, `print-guard.ts` (mutex + `BEGIN IMMEDIATE` race-condition protection), `queue-policy.ts` (SHA-256 deduplication window).
- Streaming `.gcode` upload storage (`gcode-store.ts`) with atomic temp writes and SHA-256 digest.
- `MockPrinterAdapter` simulating realistic K1 Max and Ender-3 V2 heating, printing progress, fake camera snapshot, and injectable fault triggers for testing.
- REST routes (`/api/auth/*`, `/api/printers/*`, `/api/jobs/*`, `/api/cameras/*`) + live WebSocket telemetry stream (`/api/ws`).

**Done when:** Integration tests against in-memory SQLite verify login, admin-only user creation, printer CRUD, bed-lock enforcement, cross-printer G-code blocking, and concurrent start returning `409 Conflict`.

---

## Phase 3 — LAPIN Web Interface (`v0.4.0`) ✅

**Goal:** Build the responsive mobile-first web dashboard (`apps/web`) in Brazilian Portuguese (`apps/web/src/strings/pt-br.ts`).

- Login screen + session persistence.
- Dashboard with live printer cards (status, temperatures, progress, bed state, live camera preview).
- Printer detail page with camera view, pause/cancel controls, and double-confirmation "Mesa livre" workflow.
- G-code upload modal/view displaying extracted thumbnail, parsed metadata, and validation report (hard errors vs. warnings).
- Job history table showing author, timestamp, printer, file, and outcome.
- Admin panel to add/edit printers (type, physical limits, connection config, camera URL) and manage LAPIN users.
- Production build served statically by `apps/hub`.

**Done when:** End-to-end manual walkthrough on desktop and mobile browser succeeds against the simulated K1 Max and Ender-3 V2.

---

## Phase 4 — Isolated Marlin Serial Daemon (`v0.5.0`) ✅

**Goal:** Build `apps/serial-daemon` and `MarlinIpcAdapter`, fully tested against simulated serial streams before touching physical hardware.

- Pure Marlin protocol engine (`protocol.ts`): `N<line>` formatting, XOR checksum (`*<xor>`), response parser (`ok`, `Resend: N`, `echo:busy: processing`, `T:... B:...`, `Error:` / `FIRMWARE_NAME`).
- State machine (`state-machine.ts`): `ok`-driven command window, recent-line history buffer for `Resend`, `busy`-aware watchdog timer, DTR boot wait + `M110 N0`, `M155 S2` auto-report setup.
- Safety macros (`safety-macros.ts`): deterministic safe cancel and safe pause sequences.
- Local IPC server (`ipc-server.ts`) listening only on loopback/UNIX socket, refusing graceful restart during active USB jobs.
- `MarlinIpcAdapter` inside `apps/hub`.
- **Security & Failure-Mode Invariants (define and test from line 1):**
  - Restrict IPC strictly to `chmod 0600` UNIX socket or authenticated loopback (`127.0.0.1` + shared secret/peer check) so other local processes cannot inject raw G-code bypassing bed-lock and validator.
  - Enforce `devicePath` allowlist (`/dev/serial/by-path/*` or `/dev/lapin-*`, zero traversal) inside the daemon itself (defense-in-depth).
  - Cap `Resend` retries per line, enforce `busy`-aware watchdog timeout, handle mid-print USB unplug/EIO cleanly, and always attempt the safe cooldown/park macro (`M104 S0`, `M140 S0`, `M106 S0`, lift Z, retract bed, `M84`) on cancel or fatal fault.
  - Reject graceful shutdown (`SIGTERM`/IPC restart) while any USB job is active, and reconcile state cleanly if `lapin-hub` disconnects and reconnects mid-print.

**Done when:** `npm run check` passes, `security` audit of Phase 4 diff is clean, and automated tests with injected serial faults (corrupted checksums + `Resend` loops, long `busy: processing`, mid-print USB disconnect, unauthorized/malformed IPC payloads, safe cancel sequence, Hub reconnect mid-print) all pass.

---

## PC work before Phase 5

Phases 0 to 4 established the PC baseline. The print queue (Q1 to Q4 of its [plan](./plans/print-queue.md)) and the installation profiles came after them and are in `main`. See [current status](./STATUS.md) for the code, the tests and the open items. Before changing a queue flow, review [its failure cases](./plans/print-queue.md#queue-risks) and the effect of a stale client, competing start, interrupted upload or lost response on the persisted job, queue item and bed state.

The [pre-lab roadmap](./plans/roteiro-antes-da-bancada.md#sequencia) is a record of 14 December 2026, from before the profiles were integrated. It proposes work on interface, refactoring and simulator tests. Its sequence and indicative weeks do not renumber the physical phases or satisfy their acceptance criteria.

### Installation Profiles (`PRINT_HUB_BRAND`): Security & Failure-Mode Invariants

- **Fail-closed configuration:** `PRINT_HUB_BRAND` accepts only `seal` or `lapin` (defaulting to `seal` solely when completely unset). Empty, whitespace-only, or unknown values (including shell-metacharacter payloads in `.env`) must fail with a clear error **before** Vite clears `apps/web/dist`, before `scripts/deploy-pi.sh` mutates git or replaces the active package, and before `lapin-hub` or `dev:upload` starts.
- **Deterministic precedence, `--env-file` isolation, and systemd parity:** process environment always overrides root `.env` (including an explicit empty value in process env). When `scripts/deploy-pi.sh --env-file <path>` targets an alternate env file, brand resolution uses only process env and that file without leaking `<repo-dir>/.env`. During staging, `scripts/deploy-pi.sh` writes `PRINT_HUB_BRAND=<seal|lapin>` into `apps/web/dist/.print-hub-brand.env` (ignored by HTTP static serving via `dotfiles: "ignore"`), loaded optionally after `/opt/lapin-print-hub/.env` by `deploy/systemd/lapin-hub.service`, and verifies the brand on the TCP listener owned by the restarted Hub's `MainPID` (accepting dual-stack `127.0.0.1` + `::1` on the same port with IPv4 preference, matching the exact `pid=` field, and re-checking PID/address after HTTP). A second healthy Hub on a different port must never certify this deploy. After a failed switch, restore the previous web bundle if present, restart only the Hub, and verify HTML, entry script, referenced CSS, and favicon (when present) over HTTP within the existing 10-attempt limit (accepting CRLF markers, preserving pre-profile/manual bundles without marker, and restarting the Hub without confirming recovery if a restored marker is invalid). Keep the failure exit status, keep the last verified commit, and state explicitly that automatic recovery restores only `apps/web/dist` (not compiled Hub code, dependencies, or database).
- **Zero cross-brand asset or copy leakage:** `apps/web` disables Vite `publicDir` auto-copying and injects only the active profile's public metadata and assets via a build-time virtual module. A `seal` build must compile cleanly even if all institutional LAPIN PNG files are absent, emit zero institutional files or LAPIN/UNIFOR user-facing strings, never expose server env vars, and leave zero residual artifacts when alternating `seal -> lapin` and `lapin -> seal` in the same output directory.
- **Preservation of existing data, safety contracts, CSP, and author credit:** changing `PRINT_HUB_BRAND` affects only empty-installation bootstrap defaults and never rewrites existing SQLite users, printers, jobs, or queue rows. Internal technical identifiers (`@lapin/*`, `LAPIN_*`, cookies, headers, systemd units, USB paths), strict CSP (static same-origin SVG/PNG via `<img>` and `<link rel="icon">`, never raw HTML injection), and the author credit (`Developed by Thiago Uchoa Gomes` -> `https://github.com/histuan`) remain unchanged across both profiles.

---

## Phase 5 — Raspberry Pi 4 Setup, LAPIN Network & Tailscale (`v0.6.0`)

**Goal:** Provision the physical Raspberry Pi 4 (`Relay-Impressora`) and deploy the Hub in mock mode on the LAPIN network.

- Add developer SSH public keys (dev workstations and LAPIN contributors) to `~/.ssh/authorized_keys`.
- Install Node.js 24 LTS on the Pi 4 (ARM64) and configure `lapin-hub.service` + `lapin-serial-daemon.service`.
- Configure `nmcli` Wi-Fi Hotspot (`wlan0`, `192.168.50.1/24`, `ipv4.method shared`) while connected via wall Ethernet (`eth0`).
- Install and validate Tailscale access from outside UNIFOR on the LAPIN Ethernet jack.
- **Security & Failure-Mode Invariants:**
  - Harden SSH (key-only auth where appropriate, verify authorized keys) and store `.env` with `chmod 600` owned strictly by the service user (never world-readable, never committed).
  - Run `lapin-hub` and `lapin-serial-daemon` as least-privilege systemd units (`NoNewPrivileges=yes`, `ProtectSystem=strict`, `PrivateTmp=yes`, explicit `ReadWritePaths` for data/logs only).
  - Isolate `wlan0` hotspot so campus LAN clients on `eth0` cannot route directly into internal Pi ports or the K1 Max Moonraker port.
  - Verify SQLite WAL persistence and recovery after unclean power-loss simulation / service restart.

**Done when:** The LAPIN Print Hub runs 24h on the Pi 4, passes the OS/network isolation checklist, and is reachable remotely via Tailscale from a phone outside campus.

---

## Phase 6 — Creality K1 Max Physical Integration (`v0.7.0`)

**Goal:** Integrate the real Creality K1 Max (DC34, firmware `1.3.3.5`) through `MoonrakerAdapter`.

**Already in `main`:** [`MoonrakerAdapter`](../apps/hub/src/adapters/moonraker.adapter.ts), tested only with a [simulated Moonraker](../apps/hub/test/adapters/moonraker.test.ts). Everything that needs the printer is open.

- Enable root on the K1 Max, run recommended factory reset, install Moonraker via Guilouz Helper Script.
- Connect the K1 Max to the Pi's dedicated Wi-Fi Hotspot with static DHCP lease.
- Confirm on the real printer what `MoonrakerAdapter` does: `POST /server/files/upload` with streaming SHA-256 (`422` handling) and `print=true`, WebSocket `printer.objects.subscribe` with exponential backoff reconnect, 8 GB storage free-space pre-check, external print detection (`occupied` bed lock), and authenticated proxy for the K1 Max camera.
- **Security & Failure-Mode Invariants:**
  - Change the K1 Max default factory root password immediately after rooting and restrict Moonraker `trusted_clients` strictly to the Pi hotspot IP (`192.168.50.1`).
  - Enforce timeouts, bounded retries, and size limits on Moonraker HTTP/WS calls so an offline or wedged K1 Max never hangs `lapin-hub`.
  - Guarantee external-print detection transitions bed state to `occupied` immediately, and verify 8 GB free-space check blocks upload before truncating mid-print.
  - Never leak Moonraker `apiKey` or raw upstream errors in logs or API responses.

**Done when:** `npm run check` and Phase 6 `security` audit pass, and a small test print is uploaded, validated, bed-confirmed, started, monitored with live camera, and completed on the physical K1 Max via the Hub.

---

## Phase 7 — Creality Ender-3 V2 Physical Integration (`v0.8.0`)

**Goal:** Connect the real Ender-3 V2 via USB and validate zero-downtime Hub restarts during active USB printing.

**Already in `main`:** the serial daemon and `MarlinIpcAdapter` from Phase 4. A [test with the real daemon](../apps/hub/test/adapters/marlin-real-daemon.e2e.test.ts) restarts the Hub in the middle of a print, over a simulated serial port.

- Prepare micro-USB data cable with `+5 V` pin isolated (tape or USB power blocker).
- Bind the physical USB port via `/dev/serial/by-path/*` + `udev` rule (`99-lapin-printers.rules`).
- Cold test (`M155`, `M115`, safe cancel macro with no filament/cold end), followed by a real test print.
- **Zero-downtime verification:** restart `lapin-hub.service` mid-print and confirm the Ender-3 V2 continues printing uninterrupted via `lapin-serial-daemon.service`.
- **Security & Failure-Mode Invariants:**
  - Physically verify `+5 V` isolation before powering the Pi with the printer PSU off (LCD/board must stay unpowered).
  - Verify `udev` symlink binds strictly to physical USB port (`ID_PATH`), never `/dev/ttyUSB0`, and cold-test safe cancel/cooldown macro before any heated run.
  - Confirm bed transitions to `occupied` after cancel/completion/fault and never auto-resets to `clear_confirmed`.

**Done when:** Real test print completes on the Ender-3 V2 and survives a live `lapin-hub` restart with all physical safety checks verified.

---

## Phase 8 — Extra Cameras, Safe Deploy & Security Hardening (`v1.0.0`)

**Goal:** Production-ready v1.0 release for daily LAPIN use.

- Configure `uStreamer` (`lapin-ustreamer@.service`) on-demand for USB webcam(s) (Ender-3 V2 and future printers), bound strictly to `127.0.0.1` and proxied behind Hub authentication.
- Finalize `scripts/deploy-pi.sh` (blocks `serial-daemon` restart while USB jobs are active).
- Security verification: verify unauthenticated requests fail across all REST, WS, and camera endpoints; verify login rate-limiting and upload size limits.
- Optional activation of **Tailscale Funnel** (`https://<node>.<tailnet>.ts.net`) if open browser access without Tailscale client is desired.
- **Security & Failure-Mode Invariants:**
  - Verify with `ss -tlnp` that `uStreamer` and internal IPC services listen **only** on `127.0.0.1` / UNIX socket (zero `0.0.0.0` camera exposure).
  - Verify `scripts/deploy-pi.sh` aborts `serial-daemon` restart when any USB print is active and fails closed if daemon status cannot be read.
  - Before enabling Tailscale Funnel (public internet), run a full `security` skill audit + live check confirming `LAPIN_COOKIE_SECURE=true`, CSRF/CSWSH rejection, 100% route authentication, per-IP + per-user rate limits, and zero console/CSP errors.

**Done when:** `npm run check`, full `security` audit, and 24h stability checklist pass on the LAPIN Pi 4.

---

## Phase 9 — Post-v1.0 Enhancements (`v1.x`, On Demand)

Each item lands independently without modifying core safety guarantees (any feature introducing external tokens/webhooks or power control—such as Telegram bot or Smart Plug—requires its own pre-implementation threat model and `security` skill audit):
- **Assisted print queue (model-matched, right drawer + unified 1-click bed confirmation):** done ahead of v1.0 and already in `main`. The original blueprint is in [`docs/plans/print-queue.md`](./plans/print-queue.md) and the approved interactive UI prototype in [`docs/design/queue-proposals-mock.html`](./design/queue-proposals-mock.html) (Proposal B). (Note: public visitor submission portal was evaluated and discarded in [`docs/plans/visitor-requests-discarded.md`](./plans/visitor-requests-discarded.md); external requests stay on Google Forms.)
- Per-printer filament spool tracking (material type + remaining grams check against G-code).
- Assisted cleanup of old `.gcode` files on the K1 Max's 8 GB storage.
- Telegram bot integration (listening on the Hub's internal event bus for notifications and quick status).
- Automatic system color theme (`prefers-color-scheme` dark/light mode via `color-scheme: light dark` and `light-dark()` over the semantic CSS tokens prepared in v2.2; v1.0 ships light mode only).
- Smart plug (Shelly/Tasmota) integration for remote power-off and thermal-shutdown cutoff.
