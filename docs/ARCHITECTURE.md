# Architecture — LAPIN Print Hub

## 1. System Topology (Two Isolated Services on Raspberry Pi 4)

Serial ports in Linux are exclusive to a single process. Restarting a monolithic web server during an update would drop `/dev/serial/by-path/*` and abort active Marlin USB prints with a hot nozzle resting on the part.

To allow safe, frequent updates of the web UI and API without touching active USB prints, the hub runs as **two separate `systemd` services**:

```mermaid
flowchart LR
    Client["Browser (Phone / Desktop)"] -->|"HTTPS via Tailscale / Tailscale Funnel"| Hub["lapin-hub (Fastify + React + node:sqlite)"]
    Hub -->|"HTTP + WS (:7125) over Pi Wi-Fi Hotspot"| K1["Creality K1 Max (Klipper + Moonraker)"]
    Hub -->|"Local IPC (UNIX socket / 127.0.0.1)"| Daemon["lapin-serial-daemon (Isolated Node.js)"]
    Daemon -->|"USB /dev/serial/by-path/* (115200 baud)"| Ender["Creality Ender-3 V2 (Marlin)"]
    Daemon -.->|"Future USB printers (powered USB hub)"| FutureUSB["Future Marlin USB Printers"]
    Hub -.->|"Future network printers"| FutureNet["Future Klipper / LAN Printers"]
    Hub -->|"Authenticated proxy"| Cam["uStreamer (USB Webcams, on-demand ~0% CPU)"]
    Hub -->|"Authenticated proxy"| K1Cam["K1 Max Native Camera"]
```

### Process Responsibilities

1. **`lapin-hub` (`apps/hub` + built `apps/web`):**
   - Serves the React SPA and REST/WebSocket API via Fastify.
   - Owns SQLite (`node:sqlite`, `WAL` mode, `foreign_keys = ON`).
   - Enforces authentication (`scrypt` + `HttpOnly` session cookies + roles `admin` / `member`).
   - Enforces physical safety locks (bed-state machine, streaming G-code validation, print start mutex).
   - Connects directly to network printers (`MoonrakerAdapter`), delegates USB printers to `lapin-serial-daemon` (`MarlinIpcAdapter`), or simulates printers in development (`MockPrinterAdapter`).
   - Proxies camera MJPEG streams and snapshots behind session authentication.
2. **`lapin-serial-daemon` (`apps/serial-daemon`):**
   - Exclusively owns USB serial ports configured via `/dev/serial/by-path/*` (or `udev` symlinks).
   - Runs the Marlin streaming protocol (`N<line>`, XOR checksum, `Resend` recovery, `M155` auto-report parsing, `busy` watchdog, safe cancel/pause macros).
   - Exposes a minimal local-only IPC interface (`127.0.0.1` or UNIX domain socket) consumed exclusively by `lapin-hub`.
   - Refuses deploy restarts whenever any USB printer has an active job.

---

## 2. Package Boundaries and Cohesion Rules

```text
packages/shared     ← pure types, Zod schemas, ErrorCode, PrinterAdapter interface (zero I/O)
packages/gcode      ← streaming G-code parser, thumbnail extractor, profile validator (depends only on shared)
apps/serial-daemon  ← Marlin serial state machine + serialport I/O + local IPC (depends only on shared)
apps/hub            ← Fastify API, SQLite repos, core guards, adapters, camera proxy (depends on shared + gcode)
apps/web            ← React + Vite SPA, pt-BR strings (depends only on shared)
```

### Cohesion Principle (No Artificial Line Caps)

- Split code by **responsibility**, never by arbitrary line limits.
- A cohesive file handling one clear domain may grow naturally as needed; combining unrelated concerns (e.g., HTTP handlers + SQL + domain rules + serial I/O) in one file is prohibited.
- Inside `apps/hub/src/`:
  - `routes/` → HTTP parsing, Zod validation, delegate to `services/`, return HTTP response.
  - `services/` → use-case orchestration, SQLite transactions, adapter calls, audit logging.
  - `core/` → pure deterministic logic (bed-state transitions, print start guards, queue/dedup rules). Zero I/O imports.
  - `db/` → isolated SQLite repositories and numbered SQL migrations (`001_init.sql`, ...).
  - `adapters/` → implementations of `PrinterAdapter` (`mock`, `moonraker`, `marlin-ipc`).
  - `storage/` → streaming G-code storage with atomic temp-file writes and SHA-256 hashing.

---

## 3. Core Data Flows

### 3.1 Print Start Guard Flow

1. Authenticated user uploads `.gcode` via multipart stream (`@fastify/multipart`) directly to a temp file while computing `SHA-256` on the fly (never loading the file into RAM).
2. `packages/gcode` streams through the file to extract metadata, thumbnail, coordinate bounds (`X/Y/Z`), and temperature targets (`M104`/`M109`/`M140`/`M190`), validating them against the target `PrinterProfile`.
3. Hard physical/thermal violations or binary/truncated files reject immediately with a structured `ErrorCode`. Missing slicer model metadata requires explicit user confirmation.
4. `print.service.ts` acquires an in-memory per-printer mutex + SQLite `BEGIN IMMEDIATE` transaction, verifying:
   - Printer is online and idle.
   - Bed state is `clear_confirmed` (and not expired).
   - No concurrent start is in progress (otherwise returns HTTP `409 Conflict`).
5. Hub dispatches the job through the registered `PrinterAdapter`, transitions bed state to `printing`, and writes an entry to `audit_log`.

### 3.2 Bed-State Safety Machine

```mermaid
stateDiagram-v2
    [*] --> unknown : New printer / Pi reboot / External print detected
    unknown --> clear_confirmed : Authenticated user checks camera + double confirmation
    occupied --> clear_confirmed : Part removed + confirmation (local or remote w/ camera)
    clear_confirmed --> printing : Validated G-code + Start Print
    printing --> occupied : Print finished / canceled / failed
    clear_confirmed --> unknown : Confirmation TTL expired (24h) or external activity
```

If an adapter observes a printer entering `printing` outside the Hub (e.g., started from the K1 touchscreen or SD card), the Hub transitions its bed state to `occupied` automatically.

---

## 4. Initial SQLite Schema (Overview)

- `users`: `id`, `username` (unique), `display_name`, `password_hash` (`scrypt`), `role` (`admin` | `member`), `active`, `created_at`.
- `sessions`: `token_hash` (SHA-256), `user_id`, `expires_at`, `created_at`.
- `printers`: `id`, `name`, `adapter_type` (`mock` | `moonraker` | `marlin-serial`), `connection_config` (JSON), `bed_x`, `bed_y`, `bed_z`, `max_nozzle_temp`, `max_bed_temp`, `camera_url`, `bed_state`, `bed_confirmed_by`, `bed_confirmed_at`, `maintenance_mode`, `created_at`.
- `jobs`: `id`, `printer_id`, `user_id`, `filename`, `sha256`, `file_path`, `state`, `metadata_json`, `thumbnail_base64`, `started_at`, `finished_at`, `error_code`, `created_at`.
- `audit_log`: `id`, `user_id`, `printer_id`, `action`, `details_json`, `created_at`.

---

## 5. Extending the Hub

- **Adding printers (3rd, 4th, 5th+):** zero code changes — register through the Admin UI with `adapter_type`, physical bounds, connection target, and camera URL.
- **Adding a new protocol (e.g., Bambu LAN):** add one adapter file implementing `PrinterAdapter` and register it in `apps/hub/src/adapters/registry.ts`.
- **Adding notifications (e.g., Telegram):** subscribe a new listener module to the Hub's internal event bus (`job.finished`, `job.failed`, `printer.offline`) without coupling core print logic to external services.
