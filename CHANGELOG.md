# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `@lapin/hub`, `@lapin/shared`, `@lapin/web`: self-service Profile page (`/profile`) allowing authenticated users to update their display name (`PATCH /api/auth/me`), upload or remove a circular profile photo (`PUT/DELETE /api/auth/me/avatar`, `GET /api/users/:id/avatar` stored in Migration 004 `user_avatars` with `ON DELETE CASCADE`, strict binary PNG/JPEG/WebP magic-byte and `<= 2048 px` / `<= 512 KB` validation, `nosniff` + sandbox CSP headers), and change their own password (`POST /api/auth/me/password` with rate limiting, constant-time verification, session rotation, and immediate revocation of other active device sessions/WebSockets).
- `@lapin/web`: applied UNIFOR-harmonized Dashboard and Shell refinements (Proposals 1B, 2, 4, and 5): compact 4-KPI clickable filter strip (single-row horizontal strip on mobile), compact mobile topbar and header, subtly translucent sticky topbar (`92%` + `blur(8px)` with solid fallback), circular `UserAvatar` across Topbar/Profile/Admin, persisted `A- / A / A+` (`94%`/`100%`/`110%`) typography scale selector in the account popover and `/profile` with `12px` minimum micro-label floor, and adaptive 5+ printer fleet search with ARIA combobox autocomplete suggestions (`PrinterSearchBox`) and sorting.

### Changed
- **Breaking:** renamed all workspace packages (`@lapam/*` -> `@lapin/*`, root `lapin-print-hub`), environment variables (`LAPAM_*` -> `LAPIN_*`), session cookie (`lapin_session`), default SQLite path (`./data/lapin-hub.db`), udev symlink allowlist and example rules (`/dev/lapin-*`, `deploy/udev/99-lapin-printers.rules.example`), `systemd` service names (`lapin-hub`, `lapin-serial-daemon`, `lapin-ustreamer@`), default seed names, tests, and active documentation to `LAPIN`. Existing local `.env` files must rename `LAPAM_*` variables to `LAPIN_*` and existing `./data/lapam-hub.db` databases should be renamed or configured via `LAPIN_DB_PATH`.
- `@lapam/web`: unified all theme color derivations in `apps/web/src/styles/tokens.css` around single base tokens (`--lapin-yellow: #ffcc3d`, `--lapin-ink`, `--lapin-ok`, `--lapin-err`, `--lapin-surface`, `--lapin-canvas`) using `color-mix()`, removing all hardcoded hex and `rgba()` values from `apps/web/src/styles/app.css`.

### Fixed
- `@lapin/hub` & `@lapin/web`: post-swarm security, connectivity, and layout hardening: enforced owner/admin authorization on `GET /api/users/:id/avatar` with `Cross-Origin-Resource-Policy: same-origin` and `private, no-cache` + `ETag`/`304`, hardened PNG/JPEG/WebP container parsing (rejecting APNG, animated WebP, and truncated streams), added scheme validation in `Origin` CSRF checks, split login/password throttles with bounded cleanup, closed caller WebSockets with `4402` on password rotation for seamless reconnect instead of silently promoting old sockets, revalidated live sessions inside the password-change transaction, restricted 401 cookie clearing to `/api/auth/me` to prevent cross-tab rotation races, scoped `.search-box > svg` so autocomplete/clear icons never stack, lowered `.search-suggestions` below sticky `.top`, rebalanced 5-tab topbar breakpoints across `721px..1440px` (including `A+` 110%), raised mobile/coarse touch targets to `>= 44px`, deduplicated `FontScaleControl`, fixed NFD combining-mark highlight boundaries, and hardened `ProfilePage`/`DashboardPage`/`HistoryPage` state and `AbortController` cleanup.
- `@lapam/gcode` & `@lapam/web`: separated extruded `printBounds` (supporting `M82`/`M83`, `G92 E`, `G2`/`G3` arcs, and negative Cura/Creality Print raft layers `;LAYER:-3..-1`) from full machine travel `bounds` so `UploadPage` and `BedFootprintSvg` display true part dimensions and centered bed occupancy without relaxing physical bounds validation in `validator.ts`. Also aligned frontend `fitsZ` check with backend `minZ >= -1` tolerance, kept 2D bed plan labels explicit on machine-travel X/Y overflow, and adjusted small-part SVG label placement.
- `@lapam/hub`: blocked `pause`/`resume`/`cancel` with `409 PRINTER_START_CONFLICT` while `startPrint` holds the per-printer lock, moved thumbnail writes after job persistence, fixed orphan `.gcode` cleanup when concurrent uploads with the same SHA-256 all fail, enforced per-user WebSocket cap (`429`) in `preHandler` before upgrade, and added total request deadline + client-disconnect `AbortSignal` teardown to `CameraProxyService`.
- `@lapam/web`: gated WebSocket backoff reset on the first valid server event (`hub.hello`), fixed session teardown on self-password change and `onAuthProbe` epoch checks, added `AbortController` guards in `AdminPage`/`UploadPage`, separated `refreshAll()` error handling after printer create/update/delete, reset armed cancel state across printer navigation or idle transitions, stopped showing slicer `estimatedTimeSec` as actual duration for unstarted/failed jobs, surfaced initial load and audit errors instead of empty states, gated camera refresh toasts on `<img>` `onLoad`, and eliminated `1024×768` header overlap.

## [0.4.0] - 2026-12-04

### Added
- `@lapam/web`: mobile-first React 19 + Vite 6 + TypeScript (`strict`) SPA in Brazilian Portuguese (`apps/web/src/strings/pt-br.ts`) implementing the `v2.86` LAPIN visual identity with offline `@fontsource-variable/inter` and `@fontsource-variable/jetbrains-mono` fonts and official LAPIN mark.
- Views and workflows: session-persistent Login screen, live WebSocket Dashboard with printer state filters, camera previews + expanded camera modal, native `<dialog>` 2-step "Confirmar mesa livre" workflow (`remote_camera` / `local`), Printer Detail page (`/printers/:id`) with armed cancel + audit trail, streaming `.gcode` Upload & Validation (`/upload`) with extracted PNG thumbnail, SVG bed occupancy footprint, hard error vs. warning confirmation and duplicate override support, responsive `@container` Job History (`/history`), and admin-only Printer + User CRUD (`/admin`).
- `@lapam/hub`: static production SPA serving via `@fastify/static` v11 (`apps/hub/src/routes/static.routes.ts`, configurable with `LAPAM_WEB_DIST_DIR`), HTML fallback strictly outside `/api/*` and missing static assets, lazy authenticated job thumbnail endpoint (`GET /api/jobs/:id/thumbnail`), and `002_preserve_job_history` migration preserving print history and `printer_name` snapshots when printers are deleted.
- `@lapam/web`: unit test suite (`5` tests) covering routing, duration/size/footprint formatters, printer card view-model derivation, and Brazilian Portuguese coverage of every `ErrorCode`.
- Automation and phase gate: root `npm start`, `npm run dev`, and `npm run check` (`typecheck` + `build` + `test` + `npm audit --audit-level=moderate`) scripts, GitHub Actions CI workflow (`.github/workflows/ci.yml`), and `apps/hub/test/api/security-hardening.test.ts` regression suite (`57` total tests passing, `0` audit vulnerabilities).

### Security
- `@lapam/hub`: added W3C Fetch Metadata + strict `Origin`/`Host` CSRF/CSWSH protection, global security headers (`Content-Security-Policy`, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Cache-Control: no-store` on private API routes), DNS-pinned SSRF/redirect/SVG-XSS/size-capped camera proxy, immediate WebSocket session revocation (`4401`) on logout/role/password changes, per-username login rate limiting, placeholder bootstrap password rejection, transactional last-admin protection, and `413` enforcement on truncated oversized multipart uploads.
- `@lapam/gcode`: blocked dangerous firmware/EEPROM/SD/PID commands (`G20`, `M112`, `M206`, `M211`, `M303`, `M428`, `M500`, `M502`, `M851`, `M23`/`M24`/`M32`, `M997`, `SET_GCODE_OFFSET`, `SAVE_CONFIG`, `SDCARD_PRINT_FILE`, `FORCE_MOVE`, `SET_KINEMATIC_POSITION`, `PID_CALIBRATE`, `EMERGENCY_STOP`, `RESTART`), closed `M109/M190 S0 R...`, spaced-digit (`M 104`), `CX_PRINT_START`, unbalanced/dual-interpretation `(...)` comment smuggling, and split-chunk binary magic bypasses, and fixed `G92 E0` offset handling.
- `@lapam/web`: disabled Vite asset inlining (`assetsInlineLimit: 0`) to uphold strict `font-src 'self'` CSP with zero console violations, added React `ErrorBoundary` and bootstrap retry screen, prevented silent fake logout on network/`5xx` errors and logout/WS `4401` race banners, blocked blind camera bed confirmation while frame is still loading, and hardened mobile layouts across `320px` to `1440px`.

### Changed
- Documentation & branding: updated lab branding to **LAPIN (TEC Unifor)** with official logo (`docs/design/lapin-logo.png`) and finalized the standalone v1.0 visual specification in `docs/design/prototype-v2.html` (`v2.86`, cool-light `#EEF1F5`/`#FFFFFF`/`#12151A` palette with honey yellow `#FDCE4C` accent, `#E5B32E` hairlines, semantic tokens ready for future automatic OS dark mode, and audited responsive layouts across `320px`–`1440px`).
- Root build script now runs `tsc -b && npm run build --workspace @lapam/web`, producing `apps/web/dist` alongside compiled workspace packages (`WORKSPACE_VERSION` bumped to `0.4.0`).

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
