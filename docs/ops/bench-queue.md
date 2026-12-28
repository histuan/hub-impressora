# Queue snapshot benchmark

`scripts/bench-queue.mjs` measures `QueueService.getQueueSnapshot()` through the real `createHubServices` composition, a temporary SQLite WAL database, real `@lapin/gcode` metadata parsing, and `MockPrinterAdapter` printers. It uses an explicitly synthetic Hub config, never reads `.env`, opens no HTTP or network sockets, and deletes only its own temporary directory under `os.tmpdir()` when finished.

## Prerequisites

- Node.js 24 LTS (`>= 24.0.0`)
- Installed dependencies (`npm ci`) and compiled Hub build (`npm run build`)

## Run

Default run (both presets, single and 20-read burst modes, 2 repeats for stability comparison):

```sh
npm run build
node scripts/bench-queue.mjs
```

Machine-readable JSON output (stdout stays valid JSON; Node SQLite notices go to stderr):

```sh
node scripts/bench-queue.mjs --json
```

Quick single-preset check:

```sh
node scripts/bench-queue.mjs --preset large --mode burst --repeats 2
```

### Bounded CLI options

External paths, URLs, `.env` files, and positional arguments are rejected (exit code `2`).

| Option | Allowed values | Default |
| :--- | :--- | :--- |
| `--preset` | `small` (2 printers / 12 items), `large` (10 printers / 500 items), `all` | `all` |
| `--mode` | `single`, `burst`, `all` | `all` |
| `--warmup` | `1..50` (runs outside timing) | `5` |
| `--iterations` | `5..500` (single reads per repeat) | `40` |
| `--bursts` | `3..100` (burst rounds per repeat) | `15` |
| `--concurrency` | `2..20` (simultaneous reads per burst) | `20` |
| `--repeats` | `1..5` (repeat passes for stability) | `2` |
| `--json` | flag (JSON report only) | off |

## What each preset contains

- `small`: 2 mock printers (1 `Creality K1 Max`, 1 `Creality Ender-3 V2`, both bed-confirmed) and 12 active queue items (2 skipped, 10 eligible, mix of model-pool and printer-pinned items).
- `large`: 10 mock printers (5 `Creality K1 Max` including an identical ready pair, plus unconfirmed, queue-paused, and maintenance units; 5 `Creality Ender-3 V2` including identical ready units, plus unconfirmed and offline units) and 500 active queue items (250 per family, mix of model-pool, printer-pinned, urgent, and skipped items).
- Before warmup and again after all timed passes, an independent functional oracle (separate from `apps/hub/src/core/queue-policy.ts`) checks total item count, sovereign sort order, per-model summaries, and `nextByPrinterId` eligibility and readiness.

## How to read the numbers

- **Wall latency (`wall` / `readWall` / `burstWall`)**: real elapsed time. In `burst` mode, every simultaneous read is timed from burst start so queueing wait inside the burst is included.
- **Process CPU (`cpu`)**: `process.cpuUsage()` delta (`user` + `system`). Do not confuse CPU time with wall latency.
- **Memory (`mem`)**: point-in-time `process.memoryUsage()` snapshot (`rss`, `heapUsed`) taken after each repeat.
- **Event loop delay (`eld`)**: `monitorEventLoopDelay({ resolution: 10 })` reported only when at least 10 samples were collected; shorter runs report `n/a`.
- **Burst scope**: `burst` measures simultaneous in-process `QueueService.getQueueSnapshot()` calls, not 20 authenticated HTTP/WebSocket users.

## Excluded costs and comparison limits

Not measured here: Fastify HTTP routing, cookies, rate limiting, auth/session lookups, TLS/Tailscale Funnel, JSON network transfer, WebSocket broadcast fan-out, real Moonraker HTTP or Marlin serial IPC, G-code upload streaming during measurement, and cold startup / uncached OS reads.

OS scheduler jitter, hybrid P/E-core scheduling, CPU frequency scaling, thermal throttling, V8 GC pauses, and SSD vs microSD storage all affect timings. Do not apply fixed pass/fail time thresholds or extrapolate PC numbers to a Raspberry Pi with multipliers; compare two commits by running the same command back-to-back on the same machine, and run directly on the target Raspberry Pi when measuring Pi performance.

## Verify the benchmark tool

```sh
node --test scripts/bench-queue.test.mjs
```
