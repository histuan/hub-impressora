# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
