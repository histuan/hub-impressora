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
   - Sends JS and CSS from the Brotli or gzip copies the web build writes, following `Accept-Encoding`. HTML, images, fonts and the API stay uncompressed.
   - Owns SQLite (`node:sqlite`, `WAL` mode, `foreign_keys = ON`).
   - Enforces authentication (`scrypt` + `HttpOnly` session cookies + roles `master_admin`, `admin`, `member`).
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
  - `app.ts` → opens the database and owns everything HTTP: Fastify, routes, WebSocket sessions and the staged-upload sweep timer. Shutdown closes HTTP, then the printer adapters, then the database. A failed start releases what it had opened in the same order and still reports its own error.
  - `composition.ts` → the only place that wires repositories, event bus, adapter registry and services. Loads no Fastify or routes. Hands the services over once interrupted jobs are reconciled, or disposes the adapters if that fails, and reports revoked sessions through a required callback.
  - `routes/` → HTTP parsing, Zod validation, delegate to `services/`, return HTTP response.
  - `services/` → use-case orchestration, SQLite transactions, adapter calls, audit logging.
  - `core/` → pure deterministic logic (bed-state transitions, print start guards, queue/dedup rules). Zero I/O imports.
  - `net/` → outbound network guard for `adapters/` and `services/`: host resolution, address blocking and IP pinning. Loads no other Hub module at runtime and is never loaded by `core/`.
  - `db/` → isolated SQLite repositories and numbered SQL migrations (`001_init.sql`, ...).
  - `adapters/` → implementations of `PrinterAdapter` (`mock`, `moonraker`, `marlin-ipc`).
  - `storage/` → streaming G-code storage with atomic temp-file writes and SHA-256 hashing.

---

## 3. Core Data Flows

### 3.1 Print Start Guard Flow

1. **Analyze.** [Queue routes](../apps/hub/src/routes/queue.routes.ts) accept an authenticated multipart request at `POST /api/gcode/analyze`. [QueueService](../apps/hub/src/services/queue.service.ts) streams into G-code storage, validates against printer profiles and returns a ranked preview. Each multipart transfer writes temporary bytes even if the SHA-256 already exists. The [staging store](../apps/hub/src/storage/staged-upload.store.ts) holds expiring user-scoped references in memory. The underlying file is on disk.
2. **Confirm.** A valid `stagedUploadId` lets the client submit JSON to print or enqueue. If staging was unavailable, the client warns before another multipart upload. A preview is single use. The Hub reserves it before saving or sending anything and gives it back only after a refusal that came first. For a print, that refusal carries `sentToPrinter: false`, which an [adapter](../packages/shared/src/adapter.ts) sets only while nothing has gone to the printer. For the queue, it is one that saved no item. Any other outcome spends it. A spent preview answers `409 STAGED_UPLOAD_USED`, one that expired or that the Hub no longer remembers answers `409 STAGED_UPLOAD_EXPIRED`, and another account's preview answers a bare `403 FORBIDDEN`. The Hub remembers the last 1,000 spent and the last 1,000 unused previews in memory, only to choose that answer. A lost response does not authorize a second print request, so the [client](../apps/web/src/pages/upload/picked-file-sender.ts) never sends the file again by itself. After an uncertain outcome it asks the person to check the printer. Picking the file again asks for another copy.
3. **Choose the next job.** [Queue policy](../apps/hub/src/core/queue-policy.ts) applies the current printer profile, queue order and eligibility. A queued item still requires a human start. Four UI callers use the [web queue model](../apps/web/src/core/queue-view-model.ts) to block queue starts after a failed refresh. The [Hub context](../apps/web/src/context/HubContext.tsx) sends the request and refreshes the queue after success or conflict. In the upload view, the analysis and queue snapshot carry boot IDs and event sequences. The client compares sequences within the same boot and uses receipt times when versions cannot be compared.
4. **Reserve.** [PrintService](../apps/hub/src/services/print.service.ts) funnels direct and queue starts through `dispatchPreparedGcode`. It revalidates the stored G-code and current profile. Hard physical and thermal limits remain mandatory. Binary or truncated files are rejected. Missing model information requires explicit confirmation. Under the per-printer lock it checks the guards again inside `BEGIN IMMEDIATE`, including the actor, printer, bed confirmation and active job. Queue starts require the current eligible head for every role. An administrator's explicit direct-print override is a separate path.
5. **Persist before I/O.** The transaction creates a `starting` job, sets the bed to `printing` and, for a queue start, [claims the item](../apps/hub/src/db/queue.repo.ts) as `dispatching` with a `dispatched_job_id`. The adapter runs after commit. A terminal event received while waiting must not be overwritten by a late success response.
6. **Reconcile.** A proven pre-start rejection can return the item to `queued`. Success, an ambiguous response or a remote queue acknowledgement consumes the local attempt. The latter two require operator attention. `dispatched` means the local queue must not automatically retry this item. It does not establish that the machine started. An external print that interrupts the upload makes the Hub give up the answer. Once the Hub has connected to send the file, that outcome is ambiguous. Before that nothing was sent, and the item returns to `queued`. At boot, a pending claim with a job ID becomes `dispatched`. A claim without an ID returns to `queued`.

For examples, see the [queue integration tests](../apps/hub/test/api/print-queue.test.ts), [Moonraker tests](../apps/hub/test/adapters/moonraker.test.ts) and [web model tests](../apps/web/test/web-core.test.ts).

### 3.2 Bed-State Safety Machine

```mermaid
stateDiagram-v2
    [*] --> unknown : New printer / Pi reboot / External print detected
    unknown --> clear_confirmed : Authenticated user checks camera + double confirmation
    occupied --> clear_confirmed : Part removed + confirmation (local or remote w/ camera)
    clear_confirmed --> printing : Validated G-code + Start Print
    printing --> occupied : Print finished / canceled / failed during execution
    printing --> unknown : Adapter start failed
    clear_confirmed --> unknown : Confirmation revoked, connection lost or cancel failed with no Hub job
```

If an adapter observes a printer entering `printing` outside the Hub (e.g., started from the K1 touchscreen or SD card), the Hub transitions its bed state to `occupied` automatically.

**A cancel with no Hub job.** The command goes to the printer once, before any write. If the printer does not confirm it, the machine may have stopped a print that the Hub never saw. The Hub changes `clear_confirmed` to `unknown`, records `bed.revoked_cancel_failed` and returns the printer's error. An `occupied` bed or an active job stays as it was. If the printer confirms the cancel, the bed becomes `occupied`. A result that SQLite refuses is kept and repeated like the reports below. The command is not repeated.

**Reports that SQLite refuses.** An adapter reports the end of a print or an external print only once. If the write fails, [PrinterEventDelivery](../apps/hub/src/services/printer-event-delivery.ts) keeps the report in memory, up to ten per printer, and tries again after 250 ms, 1 s and 5 s, then every 15 s. While a report is kept, later ones of the same printer join the line without a try of their own. A finished job keeps the time of the first report. Until everything a printer reported is saved, no start is accepted on it, and a saved `clear_confirmed` reads as `unknown` in the printer list and in the queue. Confirming the bed or changing the printer's address saves the reports first. A pause or a resume is only logged, because a late one could undo a newer one. Shutdown tries once more.

An end can arrive before the printer answers the start. It is saved before that answer, so a finished print is never announced as running. While SQLite still refuses the end, the start returns an error even if the printer accepted it. The queue item of a print that was sent is kept like a report until it is saved as `dispatched`. It never goes back to `queued`, and only the job that claimed the item can change it.

**A refused start that SQLite does not take.** When the printer, or the Hub before sending, proves that nothing started, one transaction saves the failed job, the `unknown` bed, the item back in `queued` and the audit entry. If SQLite refuses it, none of the four is saved and the write is repeated like the reports above. Nothing is sent again, and the request gets the refusal of the printer. The item stays `dispatched` if the printer reports an end or someone asks for a cancel before the refusal is saved. After it is saved, the item starts only with a new bed confirmation and a new request.

A report or a refusal still in memory is lost if the Hub process ends. At the next start, the Hub asks the printer about each job that still looks active: Moonraker's current file and state, or the last job that the serial daemon finished. If the printer no longer knows, the job is recorded as `failed` and the bed as `unknown`. A queue item still linked to a job becomes `dispatched`. For an external print only the audit entry is lost, because no `clear_confirmed` bed survives a start and someone has to confirm it again.

The default confirmation lifetime is 24 hours (`LAPIN_BED_CONFIRM_TTL_HOURS`). [Bed checks](../apps/hub/src/core/bed-state.ts) reject expired confirmations even if the stored state still reads `clear_confirmed`. The server supplies the expiration time to the UI.

### 3.3 Temperature freshness

[Marlin](../apps/serial-daemon/src/state-machine.ts) and [Moonraker](../apps/hub/src/adapters/moonraker.adapter.ts) report availability and sample time per sensor. Polling the status does not make an old sample new. The web [printer model](../apps/web/src/core/printer-view-model.ts) distinguishes an absent sample, a measured zero and an old reading. The camera modal and printer strip use the same classification. For reconnect coverage see [daemon tests](../apps/serial-daemon/test/state-machine.test.ts) and [IPC tests](../apps/hub/test/adapters/marlin-ipc.test.ts).

---

## 4. Initial SQLite Schema (Overview)

- `users`: `id`, `username` (unique), `display_name`, `password_hash` (`scrypt`), `role` (`admin` | `member`), `active`, `created_at`.
- `sessions`: `token_hash` (SHA-256), `user_id`, `expires_at`, `created_at`.
- `printers`: `id`, `name`, `adapter_type` (`mock` | `moonraker` | `marlin-serial`), `connection_config` (JSON), `bed_x`, `bed_y`, `bed_z`, `max_nozzle_temp`, `max_bed_temp`, `camera_url`, `bed_state`, `bed_confirmed_by`, `bed_confirmed_at`, `maintenance_mode`, `created_at`.
- `jobs`: `id`, `printer_id`, `user_id`, `filename`, `sha256`, `file_path`, `state`, `metadata_json`, `thumbnail_base64`, `started_at`, `finished_at`, `error_code`, `created_at`.
- `audit_log`: `id`, `user_id`, `printer_id`, `action`, `details_json`, `created_at`.

The list above describes the initial layout. See [migrations](../apps/hub/src/db/migrations/) for the current schema. Later migrations added the `master_admin` role and [migration 005](../apps/hub/src/db/migrations/005_print_queue.ts) added `printers.queue_paused` and `print_queue`. Queue items represent requests. A job records a specific attempt on a printer. A history record can outlive its stored G-code file.

---

## 5. Extending the Hub

- **Adding printers (3rd, 4th, 5th+):** zero code changes — register through the Admin UI with `adapter_type`, physical bounds, connection target, and camera URL.
- **Adding a new protocol (e.g., Bambu LAN):** add one adapter file implementing `PrinterAdapter` and register it in `apps/hub/src/adapters/registry.ts`.
- **Adding notifications (e.g., Telegram):** subscribe a new listener module to the Hub's internal event bus (`job.finished`, `job.failed`, `printer.offline`) without coupling core print logic to external services.
