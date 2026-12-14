import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  PrinterConnectionConfigSchema,
  type AdapterType,
  type BedState,
  type CreatePrinterInput,
  type PrinterProfile,
  type UpdatePrinterInput,
} from "@lapin/shared";

interface PrinterRow {
  id: string;
  name: string;
  model: string;
  adapter_type: AdapterType;
  connection_config_json: string;
  bed_x: number;
  bed_y: number;
  bed_z: number;
  max_nozzle_temp: number;
  max_bed_temp: number;
  camera_url: string | null;
  bed_state: BedState;
  bed_confirmed_by: string | null;
  bed_confirmed_at: string | null;
  maintenance_mode: number;
  queue_paused: number;
  created_at: string;
}

export class PrintersRepository {
  constructor(private readonly db: DatabaseSync) {}

  listAll(): PrinterProfile[] {
    const rows = this.db
      .prepare("SELECT * FROM printers ORDER BY created_at ASC")
      .all() as unknown as PrinterRow[];
    return rows.map(mapPrinterRow);
  }

  findById(id: string): PrinterProfile | null {
    const row = this.db
      .prepare("SELECT * FROM printers WHERE id = ?")
      .get(id) as PrinterRow | undefined;
    return row ? mapPrinterRow(row) : null;
  }

  create(input: CreatePrinterInput, explicitId?: string): PrinterProfile {
    const id = explicitId ?? randomUUID();
    const createdAt = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO printers (
          id, name, model, adapter_type, connection_config_json,
          bed_x, bed_y, bed_z, max_nozzle_temp, max_bed_temp,
          camera_url, bed_state, bed_confirmed_by, bed_confirmed_at,
          maintenance_mode, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.model,
        input.connectionConfig.type,
        JSON.stringify(input.connectionConfig),
        input.bedX,
        input.bedY,
        input.bedZ,
        input.maxNozzleTemp,
        input.maxBedTemp,
        input.cameraUrl,
        input.maintenanceMode ? 1 : 0,
        createdAt,
      );

    return {
      id,
      name: input.name,
      model: input.model,
      adapterType: input.connectionConfig.type,
      connectionConfig: input.connectionConfig,
      bedX: input.bedX,
      bedY: input.bedY,
      bedZ: input.bedZ,
      maxNozzleTemp: input.maxNozzleTemp,
      maxBedTemp: input.maxBedTemp,
      cameraUrl: input.cameraUrl,
      bedState: "unknown",
      bedConfirmedBy: null,
      bedConfirmedAt: null,
      maintenanceMode: input.maintenanceMode,
      queuePaused: false,
      createdAt,
    };
  }

  update(id: string, patch: UpdatePrinterInput): PrinterProfile | null {
    const existing = this.findById(id);
    if (!existing) {
      return null;
    }

    const next: PrinterProfile = {
      ...existing,
      name: patch.name ?? existing.name,
      model: patch.model ?? existing.model,
      adapterType: patch.connectionConfig?.type ?? existing.adapterType,
      connectionConfig: patch.connectionConfig ?? existing.connectionConfig,
      bedX: patch.bedX ?? existing.bedX,
      bedY: patch.bedY ?? existing.bedY,
      bedZ: patch.bedZ ?? existing.bedZ,
      maxNozzleTemp: patch.maxNozzleTemp ?? existing.maxNozzleTemp,
      maxBedTemp: patch.maxBedTemp ?? existing.maxBedTemp,
      cameraUrl: patch.cameraUrl !== undefined ? patch.cameraUrl : existing.cameraUrl,
      maintenanceMode: patch.maintenanceMode ?? existing.maintenanceMode,
    };

    this.db
      .prepare(
        `UPDATE printers
         SET name = ?, model = ?, adapter_type = ?, connection_config_json = ?,
             bed_x = ?, bed_y = ?, bed_z = ?, max_nozzle_temp = ?, max_bed_temp = ?,
             camera_url = ?, maintenance_mode = ?
         WHERE id = ?`,
      )
      .run(
        next.name,
        next.model,
        next.adapterType,
        JSON.stringify(next.connectionConfig),
        next.bedX,
        next.bedY,
        next.bedZ,
        next.maxNozzleTemp,
        next.maxBedTemp,
        next.cameraUrl,
        next.maintenanceMode ? 1 : 0,
        id,
      );

    return next;
  }

  delete(id: string): boolean {
    const res = this.db.prepare("DELETE FROM printers WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  updateBedState(
    id: string,
    bedState: BedState,
    confirmedBy: string | null,
    confirmedAt: string | null,
  ): PrinterProfile | null {
    this.db
      .prepare(
        `UPDATE printers
         SET bed_state = ?, bed_confirmed_by = ?, bed_confirmed_at = ?
         WHERE id = ?`,
      )
      .run(bedState, confirmedBy, confirmedAt, id);

    return this.findById(id);
  }

  updateQueuePaused(id: string, paused: boolean): PrinterProfile | null {
    const res = this.db
      .prepare("UPDATE printers SET queue_paused = ? WHERE id = ?")
      .run(paused ? 1 : 0, id);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(id);
  }
}

function mapPrinterRow(row: PrinterRow): PrinterProfile {
  const connectionConfig = PrinterConnectionConfigSchema.parse(
    JSON.parse(row.connection_config_json),
  );
  return {
    id: row.id,
    name: row.name,
    model: row.model,
    adapterType: row.adapter_type,
    connectionConfig,
    bedX: row.bed_x,
    bedY: row.bed_y,
    bedZ: row.bed_z,
    maxNozzleTemp: row.max_nozzle_temp,
    maxBedTemp: row.max_bed_temp,
    cameraUrl: row.camera_url,
    bedState: row.bed_state,
    bedConfirmedBy: row.bed_confirmed_by,
    bedConfirmedAt: row.bed_confirmed_at,
    maintenanceMode: row.maintenance_mode === 1,
    queuePaused: row.queue_paused === 1,
    createdAt: row.created_at,
  };
}
