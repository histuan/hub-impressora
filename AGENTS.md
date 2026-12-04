# LAPIN Print Hub — Instructions for Agents and Contributors

Self-hosted multi-printer 3D hub in TypeScript running on a **Raspberry Pi 4** for the **LAPIN laboratory (UNIFOR)**.
Controls network Klipper printers (Creality K1 Max via Moonraker) and USB Marlin printers (Creality Ender-3 V2 and future USB printers via an isolated serial daemon) through a single authenticated web interface.

## Read Only What You Need (Router)

Start every coding session by reading **only**:
1. `docs/STATUS.md` — current state, verified facts, active decisions.
2. The current phase section in `docs/PHASES.md`.

Read other docs **only when the task touches their domain**:
- System boundaries, data flow, state machines → `docs/ARCHITECTURE.md`
- Visual identity, UI tokens, and HTML prototype → `docs/design/VISUAL_IDENTITY.md` and `docs/design/prototype-v2.html`
- Known pitfalls and hardware/network risks → `docs/EDGE_CASES.md` and `docs/GOTCHAS.md`
- Creality K1 Max / Moonraker integration → `docs/protocols/moonraker.md`
- Ender-3 V2 / Marlin serial protocol → `docs/protocols/marlin-serial.md`
- Raspberry Pi setup, Hotspot, Tailscale, udev, deploy → `docs/ops/raspberry-setup.md` and `docs/ops/deploy.md`

Do not read `node_modules/`, `dist/`, `out/`, or `data/`.

## Environment

- **Dev machines:** Windows 11 / Linux / macOS with **Node.js 24 LTS** (`v24.14+`), npm workspaces, TypeScript `strict`.
- **Production target:** Raspberry Pi 4 (Raspberry Pi OS 64-bit ARM64), Node.js 24 LTS, `systemd`, `uStreamer`, Tailscale.
- **Automated tests never touch real printers or serial ports.** All development and CI run against mocks (`MockPrinterAdapter`, fake serial streams, in-memory SQLite `:memory:`).

## Commands (Repo Root)

- `npm install` — install workspace dependencies
- `npm run typecheck` — typecheck all workspaces (`tsc -b --emitDeclarationOnly`)
- `npm run build` — compile all workspaces (`tsc -b`)
- `npm test` — run unit and integration tests via `node:test`

## Architecture Summary

Two independent `systemd` services on the Pi so web/API deploys never abort active USB prints:

- `packages/shared/` — pure TypeScript types, Zod schemas, error codes, and the `PrinterAdapter` contract (zero I/O).
- `packages/gcode/` — streaming `.gcode` parser, thumbnail extractor, and safety validator against `PrinterProfile` (zero server deps).
- `apps/hub/` — **Service 1 (`lapam-hub`)**: Fastify API, static frontend serving, `node:sqlite` (WAL), auth (`scrypt` + `HttpOnly` cookie), bed-state lock, queue, `MoonrakerAdapter`, `MarlinIpcAdapter`, `MockPrinterAdapter`, authenticated camera proxy.
- `apps/serial-daemon/` — **Service 2 (`lapam-serial-daemon`)**: isolated owner of `/dev/serial/by-path/*` USB ports, Marlin line/checksum/Resend state machine, safe pause/cancel macros, local loopback/UNIX socket IPC.
- `apps/web/` — React + Vite + TypeScript mobile-first SPA (Portuguese UI strings in `apps/web/src/strings/pt-br.ts`).

## Organization and Cohesion Rules

- **Separate by responsibility, not by arbitrary line caps.** A cohesive module focused on one domain may grow naturally; dumping unrelated concerns (HTTP routing + SQL + domain logic + hardware I/O) into one file is forbidden.
- **Layer boundaries:**
  - `routes/` — HTTP parsing, schema validation, call service, return response. No SQL, no business logic.
  - `services/` — orchestrate use cases, transactions, and adapters.
  - `core/` — pure deterministic domain logic (zero `fs`, `fetch`, SQL, or hardware imports).
  - `db/` — isolated SQLite repositories and numbered SQL migrations.
  - `adapters/` — the only layer talking to Moonraker, the serial daemon, or mocks.
- **UI strings:** keep all user-facing labels in `apps/web/src/strings/pt-br.ts`. The backend returns structured error codes (`ErrorCode`), never localized UI prose.
- **Dependencies:** justify every new runtime dependency in one line. Prefer Node 24 built-ins (`node:sqlite`, `node:test`, `node:crypto`) to avoid ARM64 native compilation overhead.

## Rules That Must Never Be Broken

1. **Physical safety — bed lock:** never start a remote print unless the printer bed state is `clear_confirmed` (explicitly confirmed by an authenticated user and logged in `audit_log`).
2. **Physical safety — G-code validation:** never bypass hard physical/thermal bounds validation (bed X/Y/Z limits, max hotend/bed temps, binary/truncated file rejection) before sending a job to any printer.
3. **USB print protection:** `lapam-serial-daemon` must never be restarted by deploy scripts while any USB printer has an active job. Canceling a USB print must always execute the safe cooldown/park macro (`M104 S0`, `M140 S0`, `M106 S0`, lift Z, retract bed, `M84`).
4. **No unauthenticated access:** every API route, WebSocket stream, and camera proxy endpoint (except `/api/auth/login` and `/api/health`) requires a valid session. The system must remain safe when exposed via Tailscale Funnel.
5. **Admin-only user provisioning (v1.0):** no public self-registration endpoint. Users are created by an `admin` (or initial bootstrap CLI).
6. **Never load whole `.gcode` files into memory:** uploads, SHA-256 hashing, and validation must stream line-by-line/chunk-by-chunk (G-code files can exceed 150 MB on a Pi 4).
7. **Stable USB addressing:** never hardcode `/dev/ttyUSB0`; always address USB printers via `/dev/serial/by-path/...` or `udev` symlinks based on `ID_PATH` (CH340 boards lack unique hardware serials).
8. **No hardcoded user paths or secrets:** read all paths, ports, and secrets from environment variables / config. Never log passwords, session tokens, or API keys.

## Git & Documentation Conventions

- **Commits:** Conventional Commits in English (`feat(hub): ...`, `fix(gcode): ...`, `docs: ...`). Never add AI co-author trailers.
- **Public texts (README, CHANGELOG, PRs, commits, docs):** direct, factual voice. Use generic names in examples (e.g. `John Doe`, `john.doe@example.com`).
- **Keep docs accurate:** update `docs/STATUS.md` and `CHANGELOG.md` at the end of each phase; log new hardware/network lessons in `docs/GOTCHAS.md` rather than bloating `AGENTS.md`.
