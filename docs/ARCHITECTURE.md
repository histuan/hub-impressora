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
  - `core/` → pure deterministic logic (bed-state transitions, printer readiness, print start guards, queue/dedup rules). Zero I/O imports.
  - `net/` → outbound network guard for `adapters/` and `services/`: host resolution, address blocking and IP pinning. Loads no other Hub module at runtime and is never loaded by `core/`.
  - `db/` → isolated SQLite repositories and numbered migrations. Each migration is a TypeScript module that holds its SQL (`001_init.ts`, ...) and runs only if it is in `MIGRATIONS`, in [`database.ts`](../apps/hub/src/db/database.ts).
  - `adapters/` → implementations of `PrinterAdapter` (`mock`, `moonraker`, `marlin-ipc`), and the pure rule that tells [whose print the K1 Max is running](#34-k1-max-whose-print-is-it).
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

#### Readiness and the last check

[`collectPrinterReadinessFacts`](../apps/hub/src/core/printer-readiness.ts) collects four facts about a printer: maintenance, queue pause, operation (`offline`, `error`, `busy` or `idle`) and bed. It does not decide. Each caller applies its own order:

- [`evaluatePrintStartGuard`](../apps/hub/src/core/print-guard.ts) looks at maintenance, operation and bed, then at the G-code. It ignores the queue pause, which does not stop a direct print. A queue start checks the pause before calling it.
- `evaluatePrinterQueueReadiness`, in the [queue policy](../apps/hub/src/core/queue-policy.ts), looks at maintenance, queue pause, operation and bed.
- `rankPrintersForGcodeAnalysis`, in the same file, looks at maintenance, `offline` or `error`, queue pause, `busy`, pieces ahead in the queue and bed.

The tests fix these orders ([guards](../apps/hub/test/core/guards.test.ts), [queue policy](../apps/hub/test/core/queue-policy.test.ts)).

`dispatchPreparedGcode` applies the start guard twice: once before it saves the thumbnail and again inside the transaction of step 4. Inside that transaction, it reads the clock once after `BEGIN IMMEDIATE` acquires the write lock and reuses that instant for the session, queue expiration (`isQueueItemExpired`, `expiresAt <= now`), bed confirmation TTL, duplicate window and dispatch claim. The second check reads again the person, the session, the queue item and its place, the printer, the active job and recent copies of the file, without asking the printer again. For a queue start, if the requested item has already expired, the check stops early and persists only that item as `expired` while other stale items wait for the next queue read or cleanup. Otherwise, once the check reaches the active-queue head lookup, it skips any expired queued items it reads and persists them as `expired` even when a later guard refuses the start. Each persisted expiration records one `queue.expired` audit entry inside the transaction, emits one `queue.updated` event for the batch after commit, and deletes no stored files. If the printer goes offline or reports an external print in between, the bed loses its confirmation, and that is what stops the start. The K1 Max is also [asked once more](#34-k1-max-whose-print-is-it), right before the file goes out.

#### Printer limits in the validator

The validators in `packages/gcode` receive a printer through [`toValidationProfile`](../apps/hub/src/core/validation-profile.ts), which copies the model, the three bed dimensions and the two maximum temperatures and leaves out connection, bed and queue data. A new limit goes there and also in `hasPhysicalLimits`, in the queue policy. TypeScript reports the first if you forget it, but not the second.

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

**Reports that SQLite refuses.** [PrinterEventDelivery](../apps/hub/src/services/printer-event-delivery.ts) keeps up to ten pending writes per printer in memory. It retries after 250 ms, 1 s and 5 s, then every 15 s. A round ends early when a write fails 1 s or more after the round began, and the next one starts with the printers it did not reach. The tenth entry triggers a warning. Further entries are dropped until space is available. Shutdown makes a final attempt. A process exit can lose an unsaved operator identity.

A pending printer report blocks a new start on that machine. A saved `clear_confirmed` reads as `unknown` in the printer list and queue. The Hub retries the database write without repeating the physical command. If it finds a pending end before sending a pause or resume, it saves the end first. On success it returns HTTP 409 (`PRINT_JOB_NOT_ACTIVE`) because the command was never sent. Failed pause and resume writes are logged and never replayed.

At startup, `reconcileInterruptedJobsOnStartup` saves the job, bed and audit entry together. A confirmed Ender result leaves the bed `occupied`. Without proof of a result or an active print, the job becomes `failed` and the bed `unknown`. A selective failure to record an end leaves that job open for a retry while other printers remain controllable. A database that refuses all writes can still prevent startup.

An end can arrive before the printer answers the start. It is saved before that answer, so a finished print is never announced as running. While SQLite still refuses the end, the start returns an error even if the printer accepted it. The queue item of a print that was sent is kept like a report until it is saved as `dispatched`. It never goes back to `queued`, and only the job that claimed the item can change it.

**A refused start that SQLite does not take.** When the printer, or the Hub before sending, proves that nothing started, one transaction saves the failed job, the `unknown` bed, the item back in `queued` and the audit entry. If SQLite refuses it, none of the four is saved and the write is repeated like the reports above. Nothing is sent again, and the request gets the refusal of the printer. The item stays `dispatched` if the printer reports an end or someone asks for a cancel before the refusal is saved. After it is saved, the item starts only with a new bed confirmation and a new request.

A report or a refusal still in memory is lost if the Hub process ends. At the next start, the Hub asks the printer about each job that still looks active: Moonraker's current file and state, or the last job that the serial daemon finished. If the printer no longer knows, the job is recorded as `failed` and the bed as `unknown`. A queue item still linked to a job becomes `dispatched`. For an external print only the audit entry is lost, because no `clear_confirmed` bed survives a start and someone has to confirm it again.

The default confirmation lifetime is 24 hours (`LAPIN_BED_CONFIRM_TTL_HOURS`). [Bed checks](../apps/hub/src/core/bed-state.ts) reject expired confirmations, and those dated more than 60 s in the future, even if the stored state still reads `clear_confirmed`. They only refuse the start and write nothing. The server supplies the expiration time to the UI.

### 3.3 Temperature freshness

[Marlin](../apps/serial-daemon/src/state-machine.ts) and [Moonraker](../apps/hub/src/adapters/moonraker.adapter.ts) report availability and sample time per sensor. Polling the status does not make an old sample new. The web [printer model](../apps/web/src/core/printer-view-model.ts) distinguishes an absent sample, a measured zero and an old reading. The camera modal and printer strip use the same classification. For reconnect coverage see [daemon tests](../apps/serial-daemon/test/state-machine.test.ts) and [IPC tests](../apps/hub/test/adapters/marlin-ipc.test.ts).

### 3.4 K1 Max: whose print is it

Moonraker reports a state and a file name, not who started the print. [`moonraker-print-ownership.ts`](../apps/hub/src/adapters/moonraker-print-ownership.ts) holds that rule with no network. `evaluatePrintOwnershipTransition` receives what the Hub knows and one notice from the printer, and returns the new state with at most one event: an external print, or a Hub job that paused, resumed, completed, was canceled or failed. [`moonraker.adapter.ts`](../apps/hub/src/adapters/moonraker.adapter.ts) does the uploads, commands and telemetry, applies the result and tells the services.

**The printer has the last word.** The state that the Hub keeps comes from the WebSocket and can be older than a print. If the answer to an upload is lost, for example, the K1 may already be printing that file while the Hub still shows it idle. So the Hub asks the K1 for its status at two moments: before it frees the bed, and before it sends a file, after the last storage check. The panel and the queue keep using the state that the Hub already has and ask nothing more.

`checkNothingIsPrinting` always makes a request of its own and never reuses one that began earlier. If the K1 says that it is printing or paused, or a notice of a print arrives meanwhile, the Hub refuses with `409 PRINTER_BUSY`. If there is no complete answer, or the connection drops meanwhile, even for a moment, it refuses with `502 ADAPTER_ERROR`. Nothing is sent, and the person can try again. An idle answer counts only for that confirmation or that start. It does not prove that an earlier request is over, and a file name does not tell which request a print came from.

**An end that the person has not seen needs a new confirmation.** A whole print can fit between the confirmation and the next start with no notice. Klipper keeps the state, the file name and the durations of the last print until the next one or a reset, so the Hub keeps that part of the answer with each confirmation and compares it with the answer right before the upload (`endedSince`). If the K1 now reports an end and any of those values changed, the Hub refuses with `409 BED_NOT_CONFIRMED`: nothing is sent, a queued piece goes back to the queue, a preview can still be used and the bed waits for a new confirmation. The same end read again blocks nothing. There is nothing to compare if the K1 was out of reach at the confirmation, or if its last print was cleared before the next start. The Hub keeps the answer only in memory, and a restart already takes every confirmation back.

A start always asks. Only a local confirmation skips the question, for a K1 that is already known to be offline or shut down, because the person is in front of it. If the answer to an upload was lost, the bed stays locked even then, until the K1 answers, the WebSocket shows a print or a later start is accepted. A print announced while the file was still being sent does not count, whatever its name, because it does not say what became of the file. The Hub remembers the lost answer only in memory. An edit that keeps the address of the printer keeps it, and a new address or a Hub restart forgets it. The cases are in [`start-outcomes.test.ts`](../apps/hub/test/adapters/start-outcomes.test.ts).

Change a decision in the first file and in its [table of transitions](../apps/hub/test/adapters/moonraker-print-ownership.test.ts). Change a request or a connection in the second and in the [tests with a simulated Moonraker](../apps/hub/test/adapters/moonraker.test.ts).

---

## 4. Initial SQLite Schema (Overview)

- `users`: `id`, `username` (unique), `display_name`, `password_hash` (`scrypt`), `role` (`admin` | `member`), `active`, `created_at`.
- `sessions`: `token_hash` (SHA-256), `user_id`, `expires_at`, `created_at`.
- `printers`: `id`, `name`, `model`, `adapter_type` (`mock` | `moonraker` | `marlin-serial`), `connection_config_json`, `bed_x`, `bed_y`, `bed_z`, `max_nozzle_temp`, `max_bed_temp`, `camera_url`, `bed_state`, `bed_confirmed_by`, `bed_confirmed_at`, `maintenance_mode`, `created_at`.
- `jobs`: `id`, `printer_id`, `user_id`, `user_display_name`, `filename`, `sha256`, `file_path`, `state`, `metadata_json`, `started_at`, `finished_at`, `error_code`, `created_at`.
- `audit_log`: `id`, `user_id`, `printer_id`, `action`, `details_json`, `created_at`.

The list above describes the initial layout, from [migration 001](../apps/hub/src/db/migrations/001_init.ts). See [migrations](../apps/hub/src/db/migrations/) for the current schema. Later migrations kept the history of a deleted printer or user, added the `master_admin` role and the profile photos, and [migration 005](../apps/hub/src/db/migrations/005_print_queue.ts) added `printers.queue_paused` and `print_queue`. Queue items represent requests. A job records a specific attempt on a printer. A history record can outlive its stored G-code file.

---

## 5. Extending the Hub

- **Adding printers (3rd, 4th, 5th+):** zero code changes for the types the Hub already knows. Register through the Admin UI with the type, physical bounds, connection target, and camera URL.
- **Adding a new protocol (e.g., Bambu LAN):** the adapter file is only one part, because the list of types is closed. In the Hub, TypeScript points only at the missing case of step 3.
  1. Add the type and its connection settings to [`printer.ts`](../packages/shared/src/types/printer.ts) (`AdapterTypeSchema`, `PrinterConnectionConfigSchema`).
  2. Write a migration that rebuilds `printers`, because a `CHECK` limits `adapter_type` to the known types. Set `disableForeignKeys`, as [migration 003](../apps/hub/src/db/migrations/003_master_admin_and_user_delete.ts) does, because `print_queue` refers to that table.
  3. Implement [`PrinterAdapter`](../packages/shared/src/adapter.ts) and add its case to `instantiate` in [`registry.ts`](../apps/hub/src/adapters/registry.ts).
  4. Cover the rules that depend on the type: recovery after a restart (`reconcileInterruptedJobsOnStartup` in [`print.service.ts`](../apps/hub/src/services/print.service.ts)), and hidden secrets and change of address (`sanitizePrinterProfile` and `hasPhysicalDestinationChanged` in [`printer.service.ts`](../apps/hub/src/services/printer.service.ts)).
  5. Add it to the [printer form](../apps/web/src/pages/admin/PrinterFormModal.tsx), its [model](../apps/web/src/pages/admin/printer-form-model.ts) and the labels in `pt-br.ts`.
  6. Add it to the [contract tests](../apps/hub/test/adapters/adapter-contract.test.ts) that every adapter runs.
- **Adding notifications (e.g., Telegram):** subscribe a new listener module to the internal event bus that `createHubServices` returns, without coupling core print logic to external services. [`events.ts`](../packages/shared/src/types/events.ts) lists every event.
  - There is no event for "print finished" or "printer offline". The end of a print is a `job.updated` whose `job.state` is `completed`, `failed` or `canceled`. A printer that drops is a `printer.status` whose `status.state` is `offline`. Compare with the previous state, because both events also announce other changes.
  - `job.completed`, `job.failed` and `job.canceled` exist only between the serial daemon and its adapter.
  - The bus calls each listener in turn, ignores its errors and keeps no history. Do slow work outside the callback and handle its errors there.
