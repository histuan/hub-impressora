# Moonraker Protocol Reference (Creality K1 Max)

Read this file only when working on `MoonrakerAdapter` (`apps/hub/src/adapters/moonraker.adapter.ts`).

Base URL on the Pi private Hotspot: `http://<k1-ip>:7125`
WebSocket URL: `ws://<k1-ip>:7125/websocket`

## 1. File Upload & Auto-Print (HTTP)

- **Endpoint:** `POST /server/files/upload` (`multipart/form-data`)
- **Fields:**
  - `file`: `.gcode` stream
  - `root`: `gcodes`
  - `path`: optional subdirectory (e.g. `lapin/`)
  - `sha256`: client-computed hex SHA-256 digest (Moonraker validates after upload and returns **HTTP 422** on mismatch)
  - `print`: `"true"` to start printing immediately upon successful upload

## 2. Storage & File Management (HTTP)

- **Disk space check (guard against K1 8 GB lockup):** `GET /server/files/directory?path=gcodes` → inspect `disk_usage.free` (require ≥ 500 MB free before upload).
- **Delete old Hub file:** `DELETE /server/files/gcodes/<path>`

## 3. Print Control (HTTP or JSON-RPC)

- Pause: `POST /printer/print/pause`
- Resume: `POST /printer/print/resume`
- Cancel: `POST /printer/print/cancel`
- Emergency stop (E-stop): `POST /printer/emergency_stop`

## 4. Real-Time Telemetry (WebSocket JSON-RPC 2.0)

Subscribe right after connecting (and after every reconnect):

```json
{
  "jsonrpc": "2.0",
  "method": "printer.objects.subscribe",
  "params": {
    "objects": {
      "print_stats": ["state", "filename", "total_duration", "print_duration", "filament_used", "message"],
      "display_status": ["progress"],
      "extruder": ["temperature", "target"],
      "heater_bed": ["temperature", "target"]
    }
  },
  "id": 1
}
```

- Updates arrive as `notify_status_update`.
- `print_stats.state` values: `standby`, `printing`, `paused`, `complete`, `cancelled`, `error`.
- After an end, `print_stats` keeps the state, `filename`, `print_duration` and `total_duration` as they are. The next file or `SDCARD_RESET_FILE` sets them back to `standby`, an empty name and 0. The Hub compares them to notice [a print that ended after the bed was confirmed](../ARCHITECTURE.md#34-k1-max-whose-print-is-it).
- **External print detection:** if `print_stats.state` enters `printing` when no Hub job is active on that printer, transition the Hub's bed state to `occupied`.
- **Status over HTTP:** `GET /printer/objects/query?print_stats&display_status&extruder&heater_bed`. The Hub uses it while the WebSocket is not subscribed, and once [before it frees the bed or sends a file](../ARCHITECTURE.md#34-k1-max-whose-print-is-it). An answer without a known `print_stats.state` does not count as an idle printer.
- **Reconnect policy:** exponential backoff (`1s → 2s → 5s → 15s` cap), re-run subscribe and state sync on open.

## 5. Webcams

- List configured cameras: `GET /server/webcams/list` → read `stream_url` and `snapshot_url`.
- Always proxy these URLs through `apps/hub` behind session authentication; never expose the K1 IP directly to browsers.
