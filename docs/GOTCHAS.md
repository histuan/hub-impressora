# Gotchas & Lessons Learned

Append real pitfalls discovered during development, testing, or lab deployment here so neither humans nor AI agents repeat them. Keep `AGENTS.md` lean by putting specific lessons here.

---

## Hardware & Linux

- **CH340 USB boards share identical `/dev/serial/by-id` strings:** Multiple Creality Ender-3 V2 boards cannot be distinguished by `by-id`. Always bind via `/dev/serial/by-path/*` or `udev` rules using `ENV{ID_PATH}` (physical USB slot).
- **Ender-3 V2 5 V USB backpower:** Connecting an unmodified USB cable from the Pi 4 backfeeds 5 V into the Ender mainboard, keeping the display lit with PSU off and confusing firmware states. Always tape pin `+5 V` on the USB-A plug or insert a USB power blocker.
- **Pi 4 webcam CPU trap:** Always confirm a USB webcam supports native **MJPEG** (`v4l2-ctl --list-formats-ext`). Raw YUYV webcams force CPU compression and spike load when multiple cameras run.
- **Windows CRLF breaks Linux shell scripts:** `.editorconfig` enforces `LF` line endings so `deploy/` scripts and `systemd` files never fail with `\r` errors on the Raspberry Pi.

## Printer Firmware & Protocols

- **Creality K1 Max `1.3.3.5` Helper Script:** `1.3.3.5` is the exact minimum supported version. Follow Guilouz's wiki recommendation to factory-reset before installing Moonraker, and never accept stock Creality OTA firmware updates blindly (they can wipe root/Moonraker).
- **K1 Max 8 GB storage lockup:** Creality OS can freeze if a `.gcode` upload fills the 8 GB internal storage. Always verify free space before uploading.
- **Marlin `echo:busy: processing` is not a hang:** During bed heating (`M190`), hotend heating (`M109`), or mesh leveling (`G29`), Marlin stops sending `ok` and emits `busy` periodically. The serial watchdog must reset its timer on `busy`.
- **Marlin DTR reset on serial open:** Opening the USB port triggers a board reboot. Wait for startup output (or ~3 s) before transmitting `M110 N0`.

## Node.js 24 & ARM64

- **Prefer `node:sqlite` and `node:crypto.scrypt` over C++ native addons:** Avoids `node-gyp` build failures and ABI mismatches across Windows dev machines and Raspberry Pi ARM64. Keep `serialport` strictly isolated inside `apps/serial-daemon`.
