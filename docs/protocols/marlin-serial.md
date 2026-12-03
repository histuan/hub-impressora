# Marlin Serial Protocol Reference (Ender-3 V2 & Future USB Printers)

Read this file only when working on `apps/serial-daemon`.

Default baud rate for Creality Ender-3 V2 (v4.2.2 / v4.2.7): **`115200`**.

## 1. Line Formatting & Checksum

Every command sent during active streaming must be numbered and checksummed:

- Strip comments (`;` to end of line) and trim whitespace. Skip blank lines.
- Prefix with sequential line number `N<line>` starting at `1` (after `M110 N0`).
- Compute XOR checksum across every byte of `N<line> <cmd>`:
  ```ts
  let cs = 0;
  for (let i = 0; i < payload.length; i++) {
    cs ^= payload.charCodeAt(i);
  }
  const frame = `${payload}*${cs}\n`;
  ```

## 2. Startup Handshake (DTR Auto-Reset)

1. Open `/dev/serial/by-path/...` at `115200` baud with `@serialport/parser-readline` (`delimiter: '\n'`).
2. Wait for Marlin boot output (or 3 s settle delay) so DTR reset completes.
3. Send `M110 N0` (reset line counter) and wait for `ok`.
4. Send `M115` (read capabilities/firmware name) and `M155 S2` (enable 2-second temperature auto-reports, avoiding `M105` polling spam).

## 3. Flow Control & Recovery

- **Strict `ok`-driven queue:** never flood Marlin's small input buffer; transmit the next numbered line only after receiving `ok`.
- **`Resend: <N>` handling:**
  - Keep a ring buffer of recently transmitted frames (e.g., last 64 lines).
  - On `Resend: <N>` or `rs <N>`, pause normal advancement, wait for the trailing `ok` if Marlin sends one, rewind the pointer to line `<N>`, and retransmit from `<N>`.
- **`busy` watchdog:**
  - While waiting for `ok`, Marlin emits `echo:busy: processing` or `echo:busy: paused for user` during heating (`M109`/`M190`) or probing (`G29`).
  - Every `busy` message **resets the command watchdog timer**. Never time out while `busy` arrives.

## 4. Temperature Parsing

Match both `M155` auto-reports and `M105` replies:
- Example: `T:205.12 /210.00 B:60.05 /60.00 @:127 B@:0`
- Extract `nozzleCurrent`, `nozzleTarget`, `bedCurrent`, `bedTarget`.

## 5. Safe Cancel & Pause Macros

Never abandon a print by merely halting G-code transmission.

**Safe Cancel Sequence (`safety-macros.ts`):**
```gcode
M104 S0          ; turn off hotend heater
M140 S0          ; turn off bed heater
M106 S0          ; turn off part cooling fan
G91              ; relative positioning
G1 Z10 F600      ; lift nozzle 10 mm clear of the part
G90              ; absolute positioning
G1 X0 Y200 F3000 ; present bed / park toolhead safely
M84              ; disable steppers
```

*(Note: clamp park coordinates against the configured `PrinterProfile` bed limits so smaller printers never crash an axis.)*
