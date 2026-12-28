# Queue snapshot benchmark

`scripts/bench-queue.mjs` benchmarks `QueueService.getQueueSnapshot()` through the real `createHubServices` wiring, a temporary SQLite WAL database, real `@lapin/gcode` metadata parsing, and mock printers. It builds an explicitly synthetic Hub config (never reads `.env` or host env), opens no HTTP or network sockets, omits machine identifiers from output, and deletes only its own temporary directory under `os.tmpdir()`.

## Run

Requires Node.js 24 LTS, installed dependencies (`npm ci`), and a build (`npm run build`).

```sh
npm run build
node scripts/bench-queue.mjs
node scripts/bench-queue.mjs --json
```

Bounded options (positional paths, URLs, unknown flags, and out-of-range values exit `2`):
`--preset <small|large|all>` (`small` = 2 printers / 12 items, `large` = 10 printers / 500 items), `--mode <single|burst|all>`, `--warmup <1..50>`, `--iterations <5..500>`, `--bursts <3..100>`, `--concurrency <2..20>`, `--repeats <1..5>`, `--json`.

## Presets, signature, and checks

- Both presets include `Creality K1 Max` and `Creality Ender-3 V2` families with pinned (`targetScope: "printer"`) and model-pool items. `large` includes identical ready units in both families plus unconfirmed, paused, maintenance, and offline states.
- Each preset reports a canonical SHA-256 signature of the normalized public snapshot content (item order, relations, destinations, readiness, parsed G-code metadata without thumbnail bytes, summaries, ETAs, and date/expiry relations; excluding `filePath`, raw timestamps, random UUIDs, and user names) to compare runs and commits on the same workload.
- Small independent checks run before warmup and after measurement (cardinality, unique model summaries, real G-code metadata, pinned targets in both families, date/expiry relations, sovereign order, and expected printer heads/readiness). These are guardrails for comparable runs, not a full product-rule suite.

## Metrics and limits

- **Single (`single`)**: median and p95 wall latency per call and reads/s.
- **Whole burst (`burst`)**: median and p95 wall time of the entire simultaneous batch (`Promise.all`) and reads/s. This is in-process `getQueueSnapshot()` concurrency, not 20 authenticated HTTP/WebSocket users.
- **CPU and memory**: `process.cpuUsage()` (`user+system`) and post-repeat `rss`/`heapUsed` are reported separately from wall latency.
- **Excluded**: Fastify HTTP routing, auth/sessions, JSON serialization over sockets, TLS/Tailscale Funnel, WebSocket fan-out, Moonraker/Marlin hardware I/O, and cold startup/cache.
- **Comparison**: OS scheduling, GC, and SSD vs microSD cause run-to-run variance. Do not use fixed time thresholds or extrapolate PC numbers to a Raspberry Pi; compare commits back-to-back on the same machine, and run directly on the Pi for Pi baselines.

## Test

Runs automatically inside `npm run check` (short smoke + invariant/signature/cleanup checks, no heavy bursts or time thresholds):

```sh
node --test scripts/bench-queue.test.mjs
```
