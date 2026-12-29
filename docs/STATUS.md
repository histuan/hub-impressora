# Status: Seal Print Hub / LAPIN Print Hub

## Current Snapshot

- **Reference commit:** `main` at `e347257` (`package.json` `0.4.0`), with Phases 0 to 4, print queue Q1 to Q4, installation profiles, and pre-bench PC hardening integrated. Earlier dated plans in `docs/plans/` are historical snapshots; treat Git history and live code as authoritative.
- **Current phase:** [PC work before Phase 5](./PHASES.md#pc-work-before-phase-5). Physical Raspberry Pi 4 and laboratory printer phases (5, 6 physical, 7, and 8) remain open.
- **Installation identity:** `PRINT_HUB_BRAND` defaults to `seal` (**Seal Print Hub**) when unset and selects **LAPIN Print Hub** with `PRINT_HUB_BRAND=lapin`. Process environment overrides `.env`; empty or unknown values fail closed ([installation profiles](./ops/perfis-de-instalacao.md)).
- **Verification boundary:** `npm run check` runs Node-based unit, integration, architecture, and audit checks against mocks and local IPC. It does not launch Chrome or run live browser layout checks across both profiles. End-to-end application bench validation on the Raspberry Pi 4, live `systemd` units, printers, USB cable, webcam, and lab Tailscale has not run yet (only historical hardware observations exist). See [How to Test](#how-to-test) and [Not Yet Verified Physically](#not-yet-verified-physically).

---

## Behavior to Code and Tests

The web UI only previews state, tracks expiry timers, and blocks stale clicks. Final authorization, database state changes, and hardware safety enforcement live in `apps/hub`, `packages/gcode`, and `apps/serial-daemon`.

- **Direct and staged print start:**
  - *UI pre-check:* `canStartNewPrint` in [`printer-view-model.ts`](../apps/web/src/core/printer-view-model.ts).
  - *Final authority:* `startUploadedPrint` (streaming via [`gcode-store.ts`](../apps/hub/src/storage/gcode-store.ts)) and `startStagedPrint` (re-reading the stored file via `analyzeGcodeFile`) prepare and hash the G-code before dispatch. Both converge in `dispatchPreparedGcode` ([`print.service.ts`](../apps/hub/src/services/print.service.ts)), which checks adapter state and repeats `assertStartGuardsOrThrow` (`evaluatePrintStartGuard` in [`print-guard.ts`](../apps/hub/src/core/print-guard.ts) and `validateGcodeForPrinter` in [`validator.ts`](../packages/gcode/src/validator.ts)) inside SQLite `BEGIN IMMEDIATE` under the per-printer lock.
  - *Single-use preview and target switching:* [`staged-upload.store.ts`](../apps/hub/src/storage/staged-upload.store.ts) and [`sent-to-printer.ts`](../apps/hub/src/core/sent-to-printer.ts) enforce single-use previews (`STAGED_UPLOAD_USED` unless failure is proven pre-send); in the UI, [`picked-file-sender.ts`](../apps/web/src/pages/upload/picked-file-sender.ts) keeps a doubtful send on hold until the file is picked again, and [`use-upload-target.ts`](../apps/web/src/pages/upload/use-upload-target.ts) clears per-printer confirmations on target change ([`single-use-preview.test.ts`](../apps/hub/test/api/single-use-preview.test.ts), [`picked-file-sender.test.ts`](../apps/web/test/picked-file-sender.test.ts), [`use-upload-target.test.ts`](../apps/web/test/use-upload-target.test.ts)).
  - *Regression tests:* [`validator.test.ts`](../packages/gcode/test/validator.test.ts) and [`hub-integration.test.ts`](../apps/hub/test/api/hub-integration.test.ts).

- **Queue, preview staging, and requeue:**
  - *UI pre-check:* `isPrinterReadyForQueueStart` and `queueStartRecheckError` in [`queue-view-model.ts`](../apps/web/src/core/queue-view-model.ts), with session-bound rechecks in [`queue-start.ts`](../apps/web/src/context/queue-start.ts).
  - *Final authority:* [`queue-policy.ts`](../apps/hub/src/core/queue-policy.ts), [`queue.service.ts`](../apps/hub/src/services/queue.service.ts), and [`staged-upload.store.ts`](../apps/hub/src/storage/staged-upload.store.ts). `startQueuedItem` re-reads and verifies SHA-256 on disk before calling `dispatchPreparedGcode`, where `assertStartGuardsOrThrow` enforces the eligible queue head inside `BEGIN IMMEDIATE` for every role (admin direct-print override is a separate path).
  - *Regression tests:* [`print-queue.test.ts`](../apps/hub/test/api/print-queue.test.ts) and [`fleet-rehearsal.test.ts`](../apps/hub/test/services/fleet-rehearsal.test.ts).

- **Bed lock refusal vs persistent DB revocation:**
  - *UI pre-check:* `isBedConfirmationValid` in [`printer-view-model.ts`](../apps/web/src/core/printer-view-model.ts) tracks server-computed `bedConfirmExpiresAt`.
  - *Final authority:* `evaluateBedForPrint` in [`bed-state.ts`](../apps/hub/src/core/bed-state.ts) is pure; it refuses print start (`BED_NOT_CONFIRMED` or `BED_CONFIRMATION_EXPIRED`, including when `bedConfirmedAt` is more than 60 s in the future) without updating SQLite. Persistent DB revocation (`unknown` or `occupied`) is written by [`printer.service.ts`](../apps/hub/src/services/printer.service.ts) (offline transitions, connection-config edits, external prints) and [`print.service.ts`](../apps/hub/src/services/print.service.ts) (startup without an active job, adapter start failures, and terminal print outcomes).
  - *Regression tests:* [`guards.test.ts`](../apps/hub/test/core/guards.test.ts) and [`bed-safety-chaos.test.ts`](../apps/hub/test/adapters/bed-safety-chaos.test.ts).

- **Adapters, USB serial isolation, and simulated hardware:**
  - *UI pre-check:* `classifyThermalSensor` in [`printer-view-model.ts`](../apps/web/src/core/printer-view-model.ts) separates missing, stale, and current sensor readings.
  - *Final authority:* [`composition.ts`](../apps/hub/src/composition.ts) wires `MockPrinterAdapter`, `MoonrakerAdapter`, and `MarlinIpcAdapter` without HTTP coupling. USB serial I/O stays isolated in [`state-machine.ts`](../apps/serial-daemon/src/state-machine.ts) and [`safety-macros.ts`](../apps/serial-daemon/src/safety-macros.ts) behind local IPC.
  - *Regression tests:* [`adapter-contract.test.ts`](../apps/hub/test/adapters/adapter-contract.test.ts) and [`state-machine.test.ts`](../apps/serial-daemon/test/state-machine.test.ts) (with [`simulated-marlin-board.ts`](../apps/serial-daemon/test/simulated-marlin-board.ts)).

- **Auth, CSRF/CSP, and SSRF protection:**
  - *UI pre-check:* [`auth-sync.ts`](../apps/web/src/core/auth-sync.ts) synchronizes cross-tab sessions and [`zod-csp.ts`](../apps/web/src/zod-csp.ts) disables Zod JIT under `script-src 'self'`.
  - *Final authority:* [`security-guards.ts`](../apps/hub/src/auth/security-guards.ts), [`auth.service.ts`](../apps/hub/src/services/auth.service.ts), and [`net/upstream.ts`](../apps/hub/src/net/upstream.ts).
  - *Regression tests:* [`security-hardening.test.ts`](../apps/hub/test/api/security-hardening.test.ts) and [`proxy-csrf-storage-hardening.test.ts`](../apps/hub/test/api/proxy-csrf-storage-hardening.test.ts).

- **Installation profiles and Pi deploy recovery:**
  - *Build and startup authority:* [`brand.ts`](../packages/shared/src/brand.ts), [`brand-profile.plugin.ts`](../apps/web/brand-profile.plugin.ts) (`publicDir: false` virtual module isolation), and [`deploy-pi.sh`](../scripts/deploy-pi.sh) (USB active-job guard, `.print-hub-brand.env` staging, `MainPID` listener health check, `apps/web/dist`-only automatic recovery, and `--rollback`).
  - *Regression tests:* [`brand-profile.test.ts`](../apps/web/test/brand-profile.test.ts) and [`deploy-artifacts.test.ts`](../apps/hub/test/ops/deploy-artifacts.test.ts).

---

## How to Test

Run commands from the repository root with Node.js 24 LTS. Automated suites use in-memory or temporary SQLite databases, simulated printer transports, and local IPC, without touching physical hardware.

- **Standard Node verification gate** (runs `check:architecture`, `typecheck`, `build`, workspace Node test suites, `scripts/bench-queue.test.mjs`, and `npm audit --audit-level=moderate`; does **not** run Chrome or full browser captures for both profiles):
  ```bash
  npm run check
  ```
- **Architecture boundary check only** ([`check-architecture.mjs`](../scripts/check-architecture.mjs)):
  ```bash
  npm run check:architecture
  ```
- **Local Hub + compiled SPA (`http://localhost:3000`, uses `.env` and local `./data/`):**
  1. Copy `.env.example` to `.env` and set `LAPIN_ADMIN_PASSWORD` (at least 8 characters; keep `LAPIN_COOKIE_SECURE=false` for local HTTP).
  2. Run `npm run dev` (builds all workspaces and starts the Hub reading `.env` and persisting SQLite/G-code files under `./data/`), or `npm start` if already built.
  3. Select the installation profile by omitting `PRINT_HUB_BRAND` or setting `PRINT_HUB_BRAND=seal` (Seal Print Hub) vs `PRINT_HUB_BRAND=lapin` (LAPIN Print Hub; process env overrides `.env`; no inline `#` comments on that line), then run `npm run build` and `npm start`. Existing SQLite rows remain intact.
- **Isolated upload-fixture dev workflow (`http://127.0.0.1:5173`, leaves `./data/` untouched):**
  - Run `npm run dev:upload`. It reads `PRINT_HUB_BRAND` and `LAPIN_ADMIN_PASSWORD` from `.env` or process env, starts an isolated `:memory:` SQLite Hub with mock printers and a temporary G-code directory in `os.tmpdir()`, and serves Vite with `LAPIN_DEV_FIXTURES=1`. Keep `npm run dev` / `npm start` (`:3000`) for compiled production UI, viewport, and CSP checks.
- **Queue rehearsal and snapshot benchmark:**
  - The multi-printer fault and Hub-restart rehearsal runs inside `npm test` via [`fleet-rehearsal.test.ts`](../apps/hub/test/services/fleet-rehearsal.test.ts) (standalone after `npm run build` and `npx tsc -p apps/hub/tsconfig.test.json`: `node --test apps/hub/dist-test/services/fleet-rehearsal.test.js`).
  - Run the queue snapshot benchmark after `npm run build` (synthetic config, no `.env` or sockets; options and caveats in [`docs/ops/bench-queue.md`](./ops/bench-queue.md)):
    ```bash
    node scripts/bench-queue.mjs
    node --test scripts/bench-queue.test.mjs
    ```
- **Live Chrome screenshot capture and report comparison (separate from `npm run check`):**
  - Local capture requires Node.js 24, installed dependencies, a fresh build (`npm run build`), Google Chrome, and `playwright-core@1.66.0` installed without modifying `package.json`. Set `PRINT_HUB_BRAND` to the same value for the build and the capture, and run separately for `seal` and `lapin` ([`docs/ops/ui-screenshots.md`](./ops/ui-screenshots.md)):
    ```bash
    npm run build
    npm install --no-save --ignore-scripts playwright-core@1.66.0
    node scripts/ui-screenshots.mjs
    ```
  - Compare two JSON reports with `node scripts/compare-ui-reports.mjs <base.json> <candidate.json>`. Offline script tests: `node --test scripts/ui-screenshots.test.mjs`, `node --test scripts/compare-ui-reports.test.mjs`, and `python3 -I scripts/ui-screenshots-workflow.test.py`.

---

## Safety & Recovery Constraints

Detailed topology and failure-prevention design live in [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md) and [`docs/ops/prevencao-de-falhas.md`](./ops/prevencao-de-falhas.md). Key invariants and reference limits:

- **Physical and access limits:** remote print starts require a valid `clear_confirmed` bed state (24 h default TTL) and streaming G-code validation (files are never loaded whole into memory). Every API, WebSocket, and camera proxy endpoint except `/api/auth/login` and `/api/health` requires an authenticated session; v1.0 user provisioning is admin-only (`master_admin` / `admin` / `member`). SSH is used only for Raspberry Pi administration and K1 preparation; Hub panel access runs over HTTP and WebSocket, with private HTTPS planned through Tailscale Serve while the `systemd` Hub service stays bound to loopback.
- **Brand profile stability:** internal technical identifiers (`@lapin/*`, `LAPIN_*`, `lapin_session`, `systemd` units, `/dev/lapin-*` paths) and existing SQLite data remain unchanged across `seal` and `lapin`.
- **Raspberry Pi deploy and recovery reference:** `scripts/deploy-pi.sh` checks `lapin-serial-daemon` fail-closed and never restarts it while any USB job is active. On Hub startup or `/api/health` failure, automatic recovery restores only `apps/web/dist` (not compiled Hub code, dependencies, or SQLite) and exits nonzero; full Hub code rollback uses `./scripts/deploy-pi.sh --rollback` when `.deploy-last-good` exists. A LAPIN laboratory host requires `PRINT_HUB_BRAND=lapin` in `/opt/lapin-print-hub/.env` (without inline `#` comments) and the current [`deploy/systemd/lapin-hub.service`](../deploy/systemd/lapin-hub.service) unit. Full procedures live in [`docs/ops/deploy.md`](./ops/deploy.md).
- **Deferred items:** automatic OS dark mode (`prefers-color-scheme`) is deferred past v1.0 (v1.0 ships light mode on semantic CSS tokens); WhatsApp integration is deferred.

---

## Historical Hardware Observations

Facts recorded directly from laboratory hardware prior to Phase 5 bench execution (not re-tested in automated runs):

| Asset | Recorded Observation |
| :--- | :--- |
| **Creality K1 Max** (`DC34`) | Printer screen showed firmware **`1.3.3.5`** (minimum supported by Guilouz Helper Script). 8 GB internal storage requires free-space checks before upload; avoid blind Creality OTA updates. |
| **Creality Ender-3 V2** | Stock Marlin firmware, micro-USB port, no built-in networking. CH340 USB boards share `by-id`, so Linux binding must use `/dev/serial/by-path/*` or `udev` `ID_PATH`. |
| **Raspberry Pi 4** | MicroSD was flashed with 64-bit Raspberry Pi OS Desktop with Ethernet DHCP, SSH, and Pi Connect enabled; developer SSH keys were not yet provisioned. |
| **Lab Network** | Wall Ethernet (RJ45) jack near the printers was tested directly on the K1 Max and gave internet access with **no captive portal**. |

## Not Yet Verified Physically

End-to-end validation remaining for Phases 5, 6 physical, 7, and 8 on laboratory hardware (procedure in [`docs/ops/lab-bench-checklist.md`](./ops/lab-bench-checklist.md)). Keep physical Raspberry Pi, printer, USB, and camera results separate from simulator results.

- Physical Raspberry Pi 4 provisioning (`Node.js 24`, `tmpfiles.d`, hardened `systemd` units, `./scripts/pi-preflight.sh`, SQLite WAL restart persistence, and `wlan0` hotspot isolation).
- Outbound Tailscale Serve and Tailscale Funnel connectivity on the UNIFOR LAPIN Ethernet jack.
- K1 Max (`1.3.3.5`) root access, factory reset, Guilouz Helper Script, Moonraker integration, external-print detection, and 8 GB free-space checks.
- Ender-3 V2 `+5 V` USB pin isolation, exact `/dev/serial/by-path/*` and `udev` binding, cold safe-cancel macro check, and live zero-downtime `lapin-hub` restart during an active USB print.
- USB webcam native MJPEG support (`v4l2-ctl --list-formats-ext`) and `uStreamer` loopback proxy on `127.0.0.1`.

---

## Historical Notes

- **Archive docs:** [`docs/HANDOFF.md`](./HANDOFF.md) records the Phase 0 to 4 offline baseline and Pre-Pi Lotes 1 to 5. [`CHANGELOG.md`](../CHANGELOG.md) records Phases 0 to 4, print queue Q1 to Q4, and post-review hardening rounds (`A01` to `A06`, `M01` to `M07`, Batches `A2` to `A5`). For changes after those snapshots, check `git log` through `e347257`.
- **Unverified historical UI report:** an earlier session reported visual clipping on `/profile` at `A+` (`110%`) typography scale; that report has not been re-verified against `e347257`. The earlier browser CSP `eval` finding was resolved by [`zod-csp.ts`](../apps/web/src/zod-csp.ts).
- **Design and dated planning archives:** visual references live in [`docs/design/VISUAL_IDENTITY.md`](./design/VISUAL_IDENTITY.md), [`docs/design/mocks/decisoes.md`](./design/mocks/decisoes.md), and [`docs/design/prototype-v2.html`](./design/prototype-v2.html). Dated planning records are indexed in [`docs/plans/README.md`](./plans/README.md) as historical context only.
