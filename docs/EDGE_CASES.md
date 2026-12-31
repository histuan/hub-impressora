# Expected Edge Cases and Failure Modes

Known failure modes for multi-printer 3D hubs on Raspberry Pi 4 and how LAPIN Print Hub mitigates each one.

## 1. Hardware, USB & Raspberry Pi

| ID | Failure Mode | Severity | Cause | Planned Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| **E01** | USB printers swap `/dev/ttyUSB0` and `/dev/ttyUSB1` on reboot | High | CH340 USB-serial chips lack unique hardware serial numbers; `/dev/serial/by-id` collides with 2+ Enders. | Always address USB printers via `/dev/serial/by-path/*` (physical port topology) or `udev` symlinks matched on `ENV{ID_PATH}` + physical port labels. |
| **E02** | 5 V backpower from Pi into Ender-3 V2 mainboard | High | Pi powers the Ender board/screen over USB even when the printer PSU is off, causing erratic states. | Isolate the `+5 V` pin on the USB-A connector (tape or USB power blocker) before connecting. |
| **E03** | Web/API update kills active USB print on Ender-3 V2 | Critical | Restarting the process owning `/dev/ttyUSB*` closes the serial link, freezing a hot nozzle on the part. | Isolate serial ownership in `lapin-serial-daemon`; deploy script refuses daemon restart while any USB job is active. |
| **E04** | USB cable disconnects or I/O errors mid-print | High | Vibration, poor cable, or undervoltage on the Pi PSU. | Use official 5.1 V 3 A PSU and short shielded data cable; handle `close`/`error` events by marking job `failed`, bed `occupied`, and logging error. |
| **E05** | DTR auto-reset drops initial commands on serial open | Medium | Opening a Marlin serial port resets the MCU for 2–3 seconds. | In [`state-machine.ts`](../apps/serial-daemon/src/state-machine.ts), `waitForDtrBoot` waits for the boot banner and a short pause, or for `dtrSettleMs` (3 s by default) if no banner comes. Then `sendM110Sync` sends `M110 N0` and waits for `ok` before any other command. In [`state-machine.test.ts`](../apps/serial-daemon/test/state-machine.test.ts), the "keeps cancel unconfirmed across reconnect" cases check the order of the commands on a simulated board. They do not check the wait, and no real board has been tried. |
| **E06** | Power outage corrupts SQLite or SD card | High | Interrupted writes during power loss. | SQLite in `WAL` mode + `synchronous=FULL`; atomic temp-file + rename for `.gcode` writes; recommend USB SSD or small UPS later. |

## 2. Printer Protocols (Marlin & Moonraker)

| ID | Failure Mode | Severity | Cause | Planned Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| **E07** | Corrupted G-code line over USB serial | High | Stepper/heater EMI corrupts serial bytes. | Format every line as `N<line> <cmd>*<xor>`, retain recent sent window, rewind and retransmit immediately on `Resend: <N>`. |
| **E08** | False watchdog timeout during heating or probing (`M190`/`G29`) | High | Marlin pauses `ok` while heating and emits `echo:busy: processing`. | Watchdog extends/resets its timer on every `busy: processing` / `busy: paused` line. |
| **E09** | Canceling a USB print leaves hot nozzle melted into the part | Critical | Stopping line transmission alone keeps heaters on and toolhead parked on plastic. | Execute `safety-macros.ts` on cancel: `M104 S0`, `M140 S0`, `M106 S0`, `G91`, `G1 Z10 F600`, `G90`, `G1 X0 Y200 F3000`, `M84`. |
| **E10** | Corrupted G-code upload over Wi-Fi to K1 Max | High | Wi-Fi packet drop truncates or alters file in transit. | Compute SHA-256 while streaming upload and pass `sha256` field to Moonraker `POST /server/files/upload` (HTTP `422` on mismatch). |
| **E11** | K1 Max internal 8 GB storage fills up and locks firmware | High | Creality release notes warn that uploading with full internal storage can freeze Creality OS. | Query Moonraker storage stats before upload; hard-block below 500 MB free and surface cleanup actions. |
| **E12** | WebSocket drops between Pi and K1 Max | Medium | K1 reboot or brief Wi-Fi drop. | Exponential backoff reconnect (`1s → 2s → 5s → 15s max`) + re-subscribe `printer.objects.subscribe` + full state resync. |

## 3. G-code, Multi-Printer & Concurrency

| ID | Failure Mode | Severity | Cause | Planned Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| **E13** | K1 Max G-code sent to Ender-3 V2 (or vice versa) | Critical | Wrong printer selected in UI — wrong kinematics, bed size, speeds, or hotend temperature. | 3-layer check in `packages/gcode`: (1) slicer model metadata; (2) scanned X/Y/Z bounds vs `PrinterProfile`; (3) scanned `M104`/`M109`/`M140`/`M190` vs max temps. Hard block on physical/thermal breach; explicit confirmation if model metadata is absent. |
| **E14** | Huge `.gcode` (100–200 MB) exhausts Pi 4 RAM | High | Loading entire upload or file into memory (`fs.readFile`). | Stream multipart upload straight to disk + incremental `crypto.createHash('sha256')`; stream validation line-by-line (< 20 MB peak RAM). |
| **E15** | Truncated `.gcode` or renamed `.stl`/`.3mf`/`.bgcode` uploaded | High | Broken upload or user picks unsliced file. | Reject null bytes (binary detection), require valid movement commands, reject empty/comment-only files. |
| **E16** | Two users click "Print" on the same printer simultaneously | High | Concurrent HTTP requests racing past idle checks. | Per-printer in-memory mutex + SQLite `BEGIN IMMEDIATE` transaction; loser receives HTTP `409 Conflict`. |
| **E17** | Double-click submits the same print twice | Medium | Mobile network latency causes repeated taps. | UI disables submit button while pending + backend checks recent identical `sha256` submission window. |

## 4. UNIFOR Network, Cameras & Security

| ID | Failure Mode | Severity | Cause | Planned Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| **E18** | Wall Ethernet jack restricts to 1 MAC or campus Wi-Fi isolates clients | High | University switch port-security / AP client isolation. | Pi 4 connects to wall Ethernet (`eth0`, 1 MAC) and creates private `nmcli` Wi-Fi Hotspot (`wlan0`, `192.168.50.0/24`) for K1 Max and future Wi-Fi printers. |
| **E19** | Unauthorized access if exposed via Tailscale Funnel | Critical | Public HTTPS URL (`*.ts.net`) reachable from open internet. | Session auth required on all routes (including WS and cameras), `scrypt` password hashing, `HttpOnly; Secure; SameSite=Lax` cookies, strict login rate-limit, admin-only user creation, no shell execution from user input. |
| **E20** | Cameras saturate Pi CPU/bandwidth or leak without login | Medium | Multiple viewers or direct exposure of `uStreamer` / K1 stream ports. | `uStreamer` on-demand (~0% idle CPU) bound to `127.0.0.1`; K1 isolated on Pi Hotspot; Hub proxies streams behind session auth with concurrent viewer cap and snapshot fallback. |

## 5. Physical Limitations Without a Pure Software Fix

- **Fire / remote thermal failure:** Klipper and Marlin thermal runaway protections mitigate risk, but do not replace a physical smoke detector (or an optional future Shelly/Tasmota smart plug cutoff).
- **Part detachment / spaghetti failure:** Live camera allows remote inspection and cancellation, but without AI failure detection (optional future integration) failures are not detected automatically.
- **Human error on bed confirmation:** If a user clicks "Mesa livre" without checking the camera carefully, the system trusts that confirmation (mitigated socially via `audit_log` accountability).
- **Creality OTA firmware updates on K1 Max:** Updating stock firmware can wipe root/Moonraker. Lab rule: never accept firmware updates on the K1 touchscreen without verifying Helper Script compatibility.
