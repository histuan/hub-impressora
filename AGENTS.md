# LAPIN Print Hub — Instructions for Agents and Contributors

Self-hosted multi-printer 3D hub in TypeScript running on a **Raspberry Pi 4** for the **LAPIN laboratory (UNIFOR)**.
Controls network Klipper printers (Creality K1 Max via Moonraker) and USB Marlin printers (Creality Ender-3 V2 and future USB printers via an isolated serial daemon) through a single authenticated web interface.

## Read Only What You Need (Router)

Start with the summary in `docs/STATUS.md` and the active section of `docs/PHASES.md`. Read the relevant details for the task. A plan or dated review describes its own snapshot. Check the current branch, diff and untracked files before assuming work is missing or integrated.

Read other docs **only when the task touches their domain**:
- System boundaries, data flow and state machines → `docs/ARCHITECTURE.md`
- Where to resume, and what is done or still open → `docs/STATUS.md`. The files in `docs/plans/` are dated records, and `docs/plans/README.md` says what became of each one. Read `docs/plans/central-de-planejamento.md` and `docs/plans/roteiro-antes-da-bancada.md` (both of 14 December 2026) for the priorities and ideas of that day, not for the current state
- Current user flows → `docs/FEATURES.md`. Queue acceptance criteria and proposed extensions → `docs/plans/print-queue.md`
- Visual decisions → `docs/design/mocks/decisoes.md` and `docs/plans/identidade-print-hub.md`. For the existing LAPIN design, see `docs/design/VISUAL_IDENTITY.md`, `docs/design/prototype-v2.html` and `docs/design/UNIFOR_PROPOSALS.md`
- Known pitfalls and hardware/network risks → `docs/EDGE_CASES.md` and `docs/GOTCHAS.md`
- Structural bug-class prevention, fail-closed invariants, and rollback guardrails (before critical changes/hardening) → `docs/ops/prevencao-de-falhas.md`
- Creality K1 Max / Moonraker integration → `docs/protocols/moonraker.md`
- Ender-3 V2 / Marlin serial protocol → `docs/protocols/marlin-serial.md`
- Raspberry Pi setup, Hotspot, Tailscale, udev, deploy → `docs/ops/raspberry-setup.md` and `docs/ops/deploy.md`

Do not read `node_modules/`, `dist/`, `out/`, or `data/`.

## Environment

- **Dev machines:** Windows 11 / Linux / macOS with **Node.js 24 LTS** (`v24.14+`), npm workspaces, TypeScript `strict`.
- **Production target:** Raspberry Pi 4 (Raspberry Pi OS 64-bit ARM64), Node.js 24 LTS, `systemd`, `uStreamer`, Tailscale.
- **Automated tests never touch real printers or serial ports.** All development and CI run against mocks (`MockPrinterAdapter`, fake serial streams, in-memory SQLite `:memory:`).

## Commands (Repo Root)

- `node scripts/ui-screenshots.mjs [new-directory]` captures 56 mock UI scenarios after a build. See [UI screenshots](docs/ops/ui-screenshots.md) for Chrome setup, offline tests and retrieving a specific run over Git.
- `node scripts/bench-queue.mjs` benchmarks `QueueService.getQueueSnapshot` against a temporary SQLite WAL database and mock printers after a build. See [Queue benchmark](docs/ops/bench-queue.md).
- `npm install` — install workspace dependencies
- `npm run typecheck` — typecheck all workspaces (`tsc -b --emitDeclarationOnly`)
- `npm run build` — compile all workspaces (`tsc -b` + Vite web build)
- `npm start` — start the compiled Hub (`node --env-file-if-exists=.env apps/hub/dist/index.js`)
- `npm run dev` — rebuild all workspaces and start the Hub in one command
- `npm run dev:upload`: start an isolated `:memory:` mock Hub + Vite on `127.0.0.1:5173` with in-memory G-code fixture buttons on `/upload` for functional browser tests (keep `:3000` for production UI/CSP checks; details in `docs/GOTCHAS.md`)
- `npm test` — build and run all unit, integration, and security-hardening tests via `node:test`
- `npm run check:architecture` tests and runs [the dependency rules](scripts/check-architecture.mjs) on production TypeScript. Apps stay independent, packages cannot load apps, Hub routes cannot import repositories or SQLite, and Hub core and shared restrict imports and global `fetch`. Only direct, literal module references are checked. Remove each exception with its import.
- `npm run check` runs `check:architecture`, typecheck, build, tests and `npm audit --audit-level=moderate`. All must pass before closing a phase.

## Architecture Summary

Two independent `systemd` services on the Pi so web/API deploys never abort active USB prints:

- `packages/shared/` — pure TypeScript types, Zod schemas, error codes, installation brand contracts (`brand.ts`), and the `PrinterAdapter` contract (zero I/O).
- `packages/gcode/` — streaming `.gcode` parser, thumbnail extractor, and safety validator against `PrinterProfile` (zero server deps).
- `apps/hub/` — **Service 1 (`lapin-hub`)**: Fastify API, static frontend serving, `node:sqlite` (WAL), auth (`scrypt` + `HttpOnly` cookie), bed-state lock, persistent print queue (`print_queue`, Migration 005), ephemeral single-upload staging (`StagedUploadStore`), `MoonrakerAdapter`, `MarlinIpcAdapter`, `MockPrinterAdapter`, authenticated camera proxy.
- `apps/serial-daemon/` — **Service 2 (`lapin-serial-daemon`)**: isolated owner of `/dev/serial/by-path/*` USB ports, Marlin line/checksum/Resend state machine, safe pause/cancel macros, local loopback/UNIX socket IPC.
- `apps/web/` — React + Vite + TypeScript mobile-first SPA (Portuguese UI strings in `apps/web/src/strings/pt-br.ts`).

## Organization and Cohesion Rules

- **Separate by responsibility, not by arbitrary line caps.** A cohesive module focused on one domain may grow naturally; dumping unrelated concerns (HTTP routing + SQL + domain logic + hardware I/O) into one file is forbidden.
- **Trace a shared rule through its callers.** Identify where the decision is made, where it is enforced and which screens or adapters consume it. For state that can change during an async operation, check the final effect after the state changes. Keep the authoritative check at the point of action.
- **Layer boundaries:**
  - `app.ts` — opens and closes the database. Owns Fastify, routes, WebSocket sessions and timers.
  - `composition.ts` — builds and starts the services with no HTTP server. Test service rules through it instead of copying the wiring.
  - `routes/` — HTTP parsing, schema validation, call service, return response. No SQL, no business logic.
  - `services/` — orchestrate use cases, transactions, and adapters.
  - `core/` — pure deterministic domain logic (zero `fs`, `fetch`, SQL, or hardware imports).
  - `net/` — outbound network guard: resolves upstream hosts, blocks unsafe addresses and pins the validated IP for `services/` and `adapters/`. Never imported by `core/`.
  - `db/` — isolated SQLite repositories and numbered SQL migrations.
  - `adapters/` — the only layer talking to Moonraker, the serial daemon, or mocks.
- **UI strings:** keep all user-facing labels (including `aria-label` and `alt`) in `apps/web/src/strings/pt-br.ts` (with per-brand copy isolated in `apps/web/src/strings/brand-copy.ts`). The backend returns structured error codes (`ErrorCode`), never localized UI prose.
- **Installation brand profiles (`PRINT_HUB_BRAND`):** build-time/startup profile selection supporting `seal` (Seal Print Hub, default when unset) and `lapin` (LAPIN Print Hub). Process environment overrides root `.env`; empty or unknown values fail closed before clearing `apps/web/dist` or mutating deploys. `scripts/deploy-pi.sh` stages `apps/web/dist/.print-hub-brand.env` (loaded optionally after `/opt/lapin-print-hub/.env` by `deploy/systemd/lapin-hub.service` and ignored over HTTP), checks `GET /api/health` on the TCP listener owned by the unit's `MainPID` (`ss -H -ltnp`, accepting dual-stack `127.0.0.1` + `::1` on the same port preferring `127.0.0.1` and matching the real `pid=` field), and verifies `brand`. On failure with a prior bundle, restore `apps/web/dist` (automatic recovery covers only the web bundle, not compiled Hub code), restart only the Hub, verify the restored HTML, entry JS, referenced CSS, and favicon over HTTP within the existing 10-attempt budget (tolerating CRLF markers and refusing invalid markers without leaving stale routes), and keep the deploy exit status nonzero. `apps/web/vite.config.ts` sets `publicDir: false` and uses `apps/web/brand-profile.plugin.ts` to replace `src/brand-runtime.ts` with only the active profile's public metadata, UI copy, and assets (refusing direct Vite loads of `src/brand-runtime.ts` and failing closed when `lapin-logo.png` is missing for `lapin`, while `seal` compiles cleanly without institutional LAPIN PNGs and leaks zero institutional copy or assets). Internal technical identifiers (`@lapin/*`, `LAPIN_*`, cookies, headers, systemd units, SQLite paths) remain unchanged.
- **Frontend module map (`apps/web/src/`):**
  - `styles/`: modular domain CSS imported in deterministic cascade order in `main.tsx` (`tokens.css` -> `primitives.css` -> `shell.css` -> `login.css` -> `camera.css` -> `printers.css` -> `tables.css` -> `detail.css` -> `upload.css` -> `admin.css` -> `profile.css` -> `queue.css` -> `modals.css`). Keep `tokens.css` component-agnostic (`--brand-accent` decoupled from `--status-warn-base`) and co-locate all responsive, `@container`, `pointer: coarse`, and `forced-colors` rules inside their owning domain stylesheet. Never use raw hex/`rgba()` outside `tokens.css`.
  - `components/` and `hooks/`: reusable UI primitives (`BrandMark`, `PrinterStatusBadge`, `ThermalStrip`, `PrinterStateCallout`, `PrintProgressBlock`, `RoleBadge`, `UserAvatar`, `FontScaleControl`, `PrinterSearchBox`, `JobThumbnail`, `StateFeedback`, `ConfirmDangerModal`, `PasswordInput`, `CancelPrintModal`, `BedConfirmModal`, `CameraView`, `CameraModal`, `QueueDrawer`, `ModalDialog`) and `hooks/usePrinterJobControls.ts`. Use direct file imports (no barrel `index.ts`).
  - `pages/`: concise route orchestrators (`DashboardPage`, `HistoryPage`, `LoginPage`, `PrinterDetailPage`, `ProfilePage`, `UploadPage`, `AdminPage`) delegating domain sections/modals/view-models to `pages/admin/`, `pages/upload/`, and `pages/printer-detail/` (pure view-models including `core/font-scale.ts`, `core/printer-view-model.ts`, and `core/queue-view-model.ts` covered in `apps/web/test/web-core.test.ts`).
- **Dependencies:** justify every new runtime dependency in one line. Prefer Node 24 built-ins (`node:sqlite`, `node:test`, `node:crypto`) to avoid ARM64 native compilation overhead.

## Rules That Must Never Be Broken

1. **Physical safety — bed lock:** never start a remote print unless the printer bed state is `clear_confirmed` (explicitly confirmed by an authenticated user and logged in `audit_log`).
2. **Physical safety — G-code validation:** never bypass hard physical/thermal bounds validation (bed X/Y/Z limits, max hotend/bed temps, binary/truncated file rejection) before sending a job to any printer.
3. **USB print protection:** `lapin-serial-daemon` must never be restarted by deploy scripts while any USB printer has an active job. Canceling a USB print must always execute the safe cooldown/park macro (`M104 S0`, `M140 S0`, `M106 S0`, lift Z, retract bed, `M84`).
4. **No unauthenticated access:** every API route, WebSocket stream, and camera proxy endpoint (except `/api/auth/login` and `/api/health`) requires a valid session. The system must remain safe when exposed via Tailscale Funnel.
5. **Admin-only user provisioning (v1.0):** no public self-registration endpoint. Users are created by an `admin` (or initial bootstrap CLI).
6. **Never load whole `.gcode` files into memory:** uploads, SHA-256 hashing, and validation must stream line-by-line/chunk-by-chunk (G-code files can exceed 150 MB on a Pi 4).
7. **Stable USB addressing:** never hardcode `/dev/ttyUSB0`; always address USB printers via `/dev/serial/by-path/...` or `udev` symlinks based on `ID_PATH` (CH340 boards lack unique hardware serials).
8. **No hardcoded user paths or secrets:** read all paths, ports, and secrets from environment variables / config. Never log passwords, session tokens, or API keys.

## Defensive Design, Adversarial Testing & Phase Gate

To prevent security, data-loss, and UI regressions from reaching late-stage reviews, every phase must follow this loop from line 1:

0. **Honest engineering pushback:** never agree with a requirement, UX, or architecture choice just to please; if an idea introduces a bug, safety risk, or poor tradeoff, push back explicitly with concrete justification and propose a better alternative (or removal) before writing code.
1. **Pre-implementation Failure & Abuse Mode list:** before writing code for a new phase or feature, explicitly review (or add) the phase's security, concurrency, and failure-mode invariants in `docs/PHASES.md` (hostile input, unauthorized/cross-origin callers, mid-operation crashes/disconnects, physical/thermal hazards, resource limits).
2. **1-to-1 adversarial test rule:** every new feature or endpoint must ship with automated negative/adversarial tests alongside happy-path tests:
   - **Backend / IPC / Protocol:** invalid/oversized/truncated payloads, missing/wrong role or cross-origin headers, concurrent race conditions, crash/restart reconciliation, and data-preservation checks.
   - **Frontend / UI:** network/`5xx` error handling (no silent fake state), synchronous double-submit protection, loading/error guard states, clean logout/401 teardown without leaking previous state.
3. **Mandatory automated gate (`npm run check`):** never mark a phase done unless `npm run check` passes cleanly (`0` TypeScript errors, `100%` tests passing, `0` moderate+ vulnerabilities in `npm audit`).
4. **Mandatory phase security audit:** run the `security` skill over the phase's new/modified attack surface before closing the phase (never wait until the end of the project).
5. **Mandatory live-browser UI gate (phases touching `apps/web` or static serving):** verify in a real browser across `1440×900`, `1024×768`, `390×844`, and `320×568` with **0 console errors**, **0 CSP violations**, **0 horizontal overflow**, and **0 overlapping interactive controls**.

## Git & Documentation Conventions

- **Commits:** Conventional Commits in English (`feat(hub): ...`, `fix(gcode): ...`, `docs: ...`). Never add AI co-author trailers.
- **Public texts (README, CHANGELOG, PRs, commits, docs):** direct, factual voice. Use generic names in examples (e.g. `John Doe`, `john.doe@example.com`).
- **Keep docs accurate.** Record the version and distinguish local changes, integrated commits, simulated checks and physical verification in `docs/STATUS.md`. Update it and `CHANGELOG.md` at the end of each phase. Point superseded task prompts to the current plan. Keep hardware and network lessons in `docs/GOTCHAS.md`.
