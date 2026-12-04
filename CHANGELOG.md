# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Documentation & branding: updated lab branding to **LAPIN (TEC Unifor)** with official logo (`docs/design/lapin-logo.png`) and finalized the standalone v1.0 visual specification in `docs/design/prototype-v2.html` (`v2.86`, cool-light `#EEF1F5`/`#FFFFFF`/`#12151A` palette with honey yellow `#FDCE4C` accent, `#E5B32E` hairlines, semantic tokens ready for future automatic OS dark mode, and audited responsive layouts across `320px`–`1440px`).

### Fixed
- `@lapam/gcode`: hardened parser against mid-print truncation masked by start-gcode cooldowns (`M104/M140 S0`), spaceless/leading-zero/line-numbered commands (`G01X999`, `M0104S400`, `N10 ...*cs`), spaced/leading-dot parameters (`X 999`, `X.5`), Klipper thermal macros (`SET_HEATER_TEMPERATURE`, `TEMPERATURE_WAIT`), physical `G92` offsets (including bare `G92`), and `G2`/`G3` arc bounding boxes (`I`/`J` and `R` formats).
- `@lapam/hub`: enforced native stream backpressure in `GcodeStore`, race-safe orphan `.gcode` cleanup on rejected uploads, `unknown` bed reset on ambiguous `adapter.startPrint` failures, Moonraker `apiKey` redaction across all API responses, `PRINTER_BUSY` protection on live hardware edits/deletes (keeping `maintenanceMode`/`cameraUrl` editable), constant-time dummy `scrypt` check on unknown/inactive logins, and loopback-only `trustProxy` for per-client rate limiting behind Tailscale Serve/Funnel.

## [0.3.0] - 2026-12-03

### Added
- `@lapam/hub`: Fastify 5 API server backed by Node 24 built-in `node:sqlite` (`WAL` + `synchronous=FULL` + numbered `001_init` migration) and isolated repositories (`users`, `sessions`, `printers`, `jobs`, `audit_log`).
- Authentication and authorization: `node:crypto.scrypt` password hashing, `HttpOnly; SameSite=Lax` cookie sessions, login rate-limiting (`429 RATE_LIMITED`), admin bootstrap via env vars, and admin-only user provisioning (no public self-signup).
- Physical safety core and services: pure `bed-state`, `print-guard`, and `queue-policy` modules; streaming `.gcode` upload storage (`GcodeStore`) with atomic temp writes; per-printer mutex + SQLite `BEGIN IMMEDIATE` transaction preventing concurrent print starts (`409 Conflict`).
- `MockPrinterAdapter` simulating K1 Max and Ender-3 V2 heating/printing cycles, SVG camera snapshots, fault injection, and external print detection (auto-marking bed `occupied`).
- Authenticated REST endpoints (`/api/auth/*`, `/api/users`, `/api/printers/*`, `/api/jobs`, `/api/printers/:id/camera/snapshot`) and authenticated WebSocket stream (`/api/ws`).
- Unit and integration test suites (`11` hub tests) plus `.env.example` and `.gitattributes` (enforcing LF for Raspberry Pi scripts).

## [0.2.0] - 2026-12-03

### Added
- `@lapam/shared`: Zod v4 schemas and TypeScript contracts for users, printers (enforcing `/dev/serial/by-path/` or `/dev/lapam-` USB paths), jobs, bed confirmation, structured `ErrorCode`/`AppError`, WebSocket `HubEvent`, and `PrinterAdapter`.
- `@lapam/gcode`: streaming line-by-line G-code analyzer with incremental SHA-256 hashing, binary signature detection (`.bgcode`, `.3mf`/ZIP, null bytes), OrcaSlicer/PrusaSlicer/Creality Print metadata parser (including `G90`/`G91`/`G92` bounds and `START_PRINT` macro temps), verified PNG base64 thumbnail extractor, and safety validator against `PrinterValidationProfile`.
- Unit test suites and fixtures for `@lapam/shared` (7 tests) and `@lapam/gcode` (15 tests) via `node:test`.

## [0.1.0] - 2026-12-03

### Added
- Project documentation and contributor/agent router (`AGENTS.md`, `CLAUDE.md`, `README.md`, `LICENSE`, `docs/`).
- Architecture specification, phased roadmap (Phases 0–9), edge-case catalog, protocol references, and Raspberry Pi operations guides.
- Monorepo TypeScript (`strict`) workspace scaffold (`packages/shared`, `packages/gcode`, `apps/hub`, `apps/serial-daemon`, `apps/web`).
