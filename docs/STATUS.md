# Status: Seal Print Hub / LAPIN Print Hub

Start here to maintain the project. This page says what is ready, what still needs the laboratory, and where to find the code and the tests of a change. [Architecture](./ARCHITECTURE.md) explains the flows.

## Current Snapshot

- **Version:** checked against `main` at `e83c3f1` on 31 December 2026 (`package.json` `0.4.0`). `git log e83c3f1..` lists what came later. If a document and the code disagree, trust the code.
- **In `main`:** Phases 0 to 4, the print queue (Q1 to Q4) and the [installation profiles](./ops/perfis-de-instalacao.md). The product is **Seal Print Hub**, and `PRINT_HUB_BRAND=lapin` builds **LAPIN Print Hub** for the laboratory.
- **Current phase:** [PC work before Phase 5](./PHASES.md#pc-work-before-phase-5). Phases 5, 6 (physical), 7 and 8 are open.
- **Not proven yet:** the Hub has not run on the Raspberry Pi or printed on a real machine. See [what a PC proves and what waits for the bench](#not-yet-verified-physically).
- **Rules that hold in every change:** [safety rules](../AGENTS.md#rules-that-must-never-be-broken), [failure prevention](./ops/prevencao-de-falhas.md) and [deploy and recovery on the Pi](./ops/deploy.md).
- **Plans and reviews:** the files in [`docs/plans/`](./plans/README.md) and the dated reviews are records of their day. They explain why something was decided, not what is in the code now.

---

## Find the Code and the Tests

The Hub decides and the web app previews. A check in `apps/web` only stops a stale click, so change the rule in `apps/hub`, `packages/gcode` or `apps/serial-daemon` first.

| To change | Start in | Tests to read first |
| :--- | :--- | :--- |
| Start of a print, by any path ([flow](./ARCHITECTURE.md#31-print-start-guard-flow)) | `dispatchPreparedGcode` in [`print.service.ts`](../apps/hub/src/services/print.service.ts), [`print-guard.ts`](../apps/hub/src/core/print-guard.ts) | [`print-fast-refusal.test.ts`](../apps/hub/test/services/print-fast-refusal.test.ts), [`printer-lock.test.ts`](../apps/hub/test/services/printer-lock.test.ts) |
| Printer readiness and the [last check of a start](./ARCHITECTURE.md#readiness-and-the-last-check) | [`printer-readiness.ts`](../apps/hub/src/core/printer-readiness.ts) | [`guards.test.ts`](../apps/hub/test/core/guards.test.ts), and "a change after the first check of a start and before its reservation" in [`print-queue.test.ts`](../apps/hub/test/api/print-queue.test.ts) |
| Queue order, eligibility and estimates | [`queue-policy.ts`](../apps/hub/src/core/queue-policy.ts), [`queue.service.ts`](../apps/hub/src/services/queue.service.ts). Web: [`queue-view-model.ts`](../apps/web/src/core/queue-view-model.ts), [`queue-start.ts`](../apps/web/src/context/queue-start.ts) | [`queue-policy.test.ts`](../apps/hub/test/core/queue-policy.test.ts), [`print-queue.test.ts`](../apps/hub/test/api/print-queue.test.ts), [`web-core.test.ts`](../apps/web/test/web-core.test.ts) |
| Fields of the queue response | [Example below](#example-a-new-field-in-the-queue) | [`queue-response.test.ts`](../apps/hub/test/api/queue-response.test.ts) |
| Upload, preview and disk space | [`gcode-store.ts`](../apps/hub/src/storage/gcode-store.ts), [`staged-upload.store.ts`](../apps/hub/src/storage/staged-upload.store.ts), [`sent-to-printer.ts`](../apps/hub/src/core/sent-to-printer.ts). Web: [`picked-file-sender.ts`](../apps/web/src/pages/upload/picked-file-sender.ts) | [`single-use-preview.test.ts`](../apps/hub/test/api/single-use-preview.test.ts), [`disk-reserve.test.ts`](../apps/hub/test/api/disk-reserve.test.ts), [`picked-file-sender.test.ts`](../apps/web/test/picked-file-sender.test.ts) |
| G-code validation and the [limits of a printer](./ARCHITECTURE.md#printer-limits-in-the-validator) | [`validator.ts`](../packages/gcode/src/validator.ts), [`validation-profile.ts`](../apps/hub/src/core/validation-profile.ts) | [`validator.test.ts`](../packages/gcode/test/validator.test.ts), [`validation-profile.test.ts`](../apps/hub/test/core/validation-profile.test.ts) |
| Bed confirmation ([states](./ARCHITECTURE.md#32-bed-state-safety-machine)) | [`bed-state.ts`](../apps/hub/src/core/bed-state.ts) refuses and never writes. [`printer.service.ts`](../apps/hub/src/services/printer.service.ts) and `print.service.ts` save the new state. Web: [`printer-view-model.ts`](../apps/web/src/core/printer-view-model.ts) | [`guards.test.ts`](../apps/hub/test/core/guards.test.ts), [`bed-safety-chaos.test.ts`](../apps/hub/test/adapters/bed-safety-chaos.test.ts) |
| K1 Max ([whose print is it](./ARCHITECTURE.md#34-k1-max-whose-print-is-it), [protocol](./protocols/moonraker.md)) | [`moonraker-print-ownership.ts`](../apps/hub/src/adapters/moonraker-print-ownership.ts) for the rule, [`moonraker.adapter.ts`](../apps/hub/src/adapters/moonraker.adapter.ts) for the network | [`moonraker-print-ownership.test.ts`](../apps/hub/test/adapters/moonraker-print-ownership.test.ts), [`moonraker.test.ts`](../apps/hub/test/adapters/moonraker.test.ts), and [`start-outcomes.test.ts`](../apps/hub/test/adapters/start-outcomes.test.ts) for a lost answer and late telemetry |
| Ender-3 V2 over USB ([protocol](./protocols/marlin-serial.md)) | [`state-machine.ts`](../apps/serial-daemon/src/state-machine.ts) and [`safety-macros.ts`](../apps/serial-daemon/src/safety-macros.ts) in the daemon, [`marlin-ipc.adapter.ts`](../apps/hub/src/adapters/marlin-ipc.adapter.ts) in the Hub | [`state-machine.test.ts`](../apps/serial-daemon/test/state-machine.test.ts), [`marlin-ipc.test.ts`](../apps/hub/test/adapters/marlin-ipc.test.ts), [`marlin-real-daemon.e2e.test.ts`](../apps/hub/test/adapters/marlin-real-daemon.e2e.test.ts) |
| Behavior that all printers share, or a [new protocol](./ARCHITECTURE.md#5-extending-the-hub) | [`adapter.ts`](../packages/shared/src/adapter.ts), [`registry.ts`](../apps/hub/src/adapters/registry.ts) | [`adapter-contract.test.ts`](../apps/hub/test/adapters/adapter-contract.test.ts) |
| Pending printer reports, cancel and restart ([delivery limits](./ARCHITECTURE.md#32-bed-state-safety-machine)) | [`printer-event-delivery.ts`](../apps/hub/src/services/printer-event-delivery.ts), called from `print.service.ts` and `printer.service.ts` | [`printer-event-delivery.test.ts`](../apps/hub/test/services/printer-event-delivery.test.ts), [`startup-reconciliation.test.ts`](../apps/hub/test/services/startup-reconciliation.test.ts) |
| Start-up, shutdown and wiring | [`composition.ts`](../apps/hub/src/composition.ts), [`app.ts`](../apps/hub/src/app.ts) | [`composition.test.ts`](../apps/hub/test/services/composition.test.ts), [`app-lifecycle.test.ts`](../apps/hub/test/api/app-lifecycle.test.ts) |
| Login, sessions, CSRF and outbound requests | [`auth.service.ts`](../apps/hub/src/services/auth.service.ts), [`security-guards.ts`](../apps/hub/src/auth/security-guards.ts), [`upstream.ts`](../apps/hub/src/net/upstream.ts). Web: [`auth-sync.ts`](../apps/web/src/core/auth-sync.ts) | [`security-hardening.test.ts`](../apps/hub/test/api/security-hardening.test.ts), [`proxy-csrf-storage-hardening.test.ts`](../apps/hub/test/api/proxy-csrf-storage-hardening.test.ts) |
| Installation profile and deploy | [`brand.ts`](../packages/shared/src/brand.ts), [`brand-profile.plugin.ts`](../apps/web/brand-profile.plugin.ts), [`deploy-pi.sh`](../scripts/deploy-pi.sh) | [`brand-profile.test.ts`](../apps/web/test/brand-profile.test.ts), [`installation-brand.test.ts`](../apps/hub/test/api/installation-brand.test.ts), [`deploy-artifacts.test.ts`](../apps/hub/test/ops/deploy-artifacts.test.ts) |

For the other tests of a change, or anything not listed, search for the function or the error code:

```bash
git grep -l QUEUE_NOT_HEAD -- "*.test.ts"
```

In `apps/hub/test`, `core/` tests pure rules, `services/` runs the services with no HTTP server, `api/` runs the whole Hub, `adapters/` covers the printer protocols and `ops/` the deploy files.

### Example: a new field in the queue

The queue already sends a `note` for each item. To save and send one more field like it:

1. **Inputs.** Add the public field to `QueueItemSchema` in [`queue.ts`](../packages/shared/src/types/queue.ts). For a value supplied at creation, check `EnqueueStagedSchema` and `EnqueueFromJobSchema` there. Multipart uploads use a separate parser in [`queue.routes.ts`](../apps/hub/src/routes/queue.routes.ts) and `EnqueueUploadedInput` in the service.
2. **Database.** Write the next migration in [`migrations/`](../apps/hub/src/db/migrations/) as a TypeScript module, like [`005_print_queue.ts`](../apps/hub/src/db/migrations/005_print_queue.ts), and add it to `MIGRATIONS` in [`database.ts`](../apps/hub/src/db/database.ts). Never edit a migration that is already in `main`.
3. **Creation.** In [`queue.service.ts`](../apps/hub/src/services/queue.service.ts), follow `enqueueUploaded`, `enqueueStaged` and `enqueueFromJob` (via `enqueueHeldJobFile`) into `persistValidatedQueueBatch`. Extend its input and pass the value to `queueRepo.createBatch`. Check other callers with `git grep -n 'createBatch('`.
4. **Storage.** In [`queue.repo.ts`](../apps/hub/src/db/queue.repo.ts), add the field to `CreateQueueBatchInput` and `QueueRow`. In `createBatch`, update the SQL columns, placeholders, bound values and returned item. Read it back in `mapQueueRow` and expose it in `toPublicQueueItem`.
5. **Consumers.** Check the request builders in [`client.ts`](../apps/web/src/api/client.ts) and the item in [`QueueDrawer.tsx`](../apps/web/src/components/QueueDrawer.tsx). If the next item summary also needs the field, update `QueueNextForPrinterSchema` and `estimateQueueTimeline`.
6. **Tests.** In [`print-queue.test.ts`](../apps/hub/test/api/print-queue.test.ts), supply a distinct value through each supported path and check it again in a fresh `GET /api/queue`. The creation response alone can hide a missing SQL binding. [`queue-response.test.ts`](../apps/hub/test/api/queue-response.test.ts) checks the public fields against the schema and stored values.

Two variations. A value calculated on each read goes in `QueueTimelineItemSchema` and `estimateQueueTimeline`, with no migration. A value that must not leave the Hub, like `filePath`, goes in `StoredQueueItem` and stays out of `toPublicQueueItem`.

---

## How to Test

Use Node.js 24 LTS at the repository root, after `npm install`. The tests use temporary databases and simulated machines and never touch a real printer.

- **Full check**, which CI also runs. `package.json` lists its steps. It does not open a browser:
  ```bash
  npm run check
  ```
- **One Hub test file.** The tests run compiled code, so build first. Change the last path for another file:
  ```bash
  npm run build
  npx tsc -p apps/hub/tsconfig.test.json
  node --test apps/hub/dist-test/services/fleet-rehearsal.test.js
  ```
- **Dependency rules only** ([`check-architecture.mjs`](../scripts/check-architecture.mjs)): `npm run check:architecture`.
- **Local Hub with simulated printers** (`http://localhost:3000`, data in `./data/`):
  1. Copy `.env.example` to `.env` and set `LAPIN_ADMIN_PASSWORD` (at least 8 characters). Keep `LAPIN_COOKIE_SECURE=false` for local HTTP.
  2. Run `npm run dev`, or `npm start` if it is already built.
  3. To see the LAPIN profile, set `PRINT_HUB_BRAND=lapin` with no `#` comment on that line, then run `npm run build` and `npm start`. Saved data stays as it is.
- **Upload page with ready-made G-code files** (`http://127.0.0.1:5173`, leaves `./data/` alone): `npm run dev:upload`. It needs the same password. Check layout and CSP on port 3000 instead.
- **Queue speed:** [queue benchmark](./ops/bench-queue.md).
- **Screens in Chrome:** [UI screenshots](./ops/ui-screenshots.md), once for each profile. Compare two reports with `node scripts/compare-ui-reports.mjs <base.json> <candidate.json>`. Its own test is `node --test scripts/compare-ui-reports.test.mjs`.

---

## Not Yet Verified Physically

A PC and CI prove the middle column, against simulated machines. The right column needs the laboratory and follows the [bench checklist](./ops/lab-bench-checklist.md). Never report one as the other.

| Area | Proven on a PC | Waits for the bench |
| :--- | :--- | :--- |
| Raspberry Pi 4 (Phase 5) | Units, `deploy-pi.sh` and `pi-preflight.sh`, with a simulated `systemctl` | Node.js 24 on the Pi, `tmpfiles.d`, the hardened units, SQLite after a restart, isolation of the `wlan0` hotspot |
| Remote access (Phases 5 and 8) | Sessions, cookies and origin checks | Tailscale Serve and Funnel from the UNIFOR LAPIN Ethernet jack |
| K1 Max (Phase 6) | Upload, start, telemetry, external prints and free space, with a simulated Moonraker | Root, factory reset, Guilouz Helper Script, the real Moonraker, a print started on its screen, the 8 GB storage |
| Ender-3 V2 (Phase 7) | The real daemon with a simulated serial port, including a Hub restart in the middle of a print | Isolated `+5 V` pin, `/dev/serial/by-path/*` and `udev`, the safe cancel on a cold machine, a Hub restart during a real USB print |
| Webcam (Phase 8) | The authenticated camera proxy, with synthetic images | Native MJPEG (`v4l2-ctl --list-formats-ext`) and `uStreamer` on `127.0.0.1` |

**Seen in the laboratory before Phase 5**, and not tested again. The precautions are in [Gotchas](./GOTCHAS.md):

- **Creality K1 Max (`DC34`):** its screen showed firmware `1.3.3.5`.
- **Creality Ender-3 V2:** stock Marlin, micro-USB port, no network.
- **Raspberry Pi 4:** the microSD was flashed with 64-bit Raspberry Pi OS Desktop, with Ethernet DHCP, SSH and Pi Connect on. Developer SSH keys were not there yet ([setup guide](./ops/raspberry-setup.md)).
- **Laboratory network:** the wall Ethernet jack near the printers gave the K1 Max internet access with **no captive portal**.

---

## Historical Notes

- [`HANDOFF.md`](./HANDOFF.md) is a snapshot of 7 December 2026. The [changelog](../CHANGELOG.md) and `git log` tell what changed after it.
- An earlier session reported clipped content on `/profile` at the `A+` (`110%`) text size. Nobody has checked it again.
- Older plans list a CSP `eval` finding as open. [`zod-csp.ts`](../apps/web/src/zod-csp.ts) resolved it.
