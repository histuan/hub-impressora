import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GcodeValidationResult, PrinterProfile } from "@lapin/shared";
import { hashPassword, verifyPassword } from "../../dist/auth/password.js";
import { evaluateBedForPrint } from "../../dist/core/bed-state.js";
import { evaluatePrintStartGuard } from "../../dist/core/print-guard.js";
import {
  classifyOperationalAvailability,
  collectPrinterReadinessFacts,
  evaluatePrinterBedReadiness,
} from "../../dist/core/printer-readiness.js";
import { shouldRejectDuplicate } from "../../dist/core/queue-policy.js";

const SAMPLE_PRINTER: PrinterProfile = {
  id: "p-1",
  name: "LAPIN Ender-3 V2",
  model: "Creality Ender-3 V2",
  adapterType: "mock",
  connectionConfig: { type: "mock", preset: "ender-3-v2", speedMultiplier: 60 },
  bedX: 220,
  bedY: 220,
  bedZ: 250,
  maxNozzleTemp: 250,
  maxBedTemp: 100,
  cameraUrl: null,
  bedState: "clear_confirmed",
  bedConfirmedBy: "John Doe",
  bedConfirmedAt: "2026-12-03T18:00:00.000Z",
  maintenanceMode: false,
  queuePaused: false,
  createdAt: "2026-12-03T17:00:00.000Z",
};

const VALID_GCODE: GcodeValidationResult = {
  ok: true,
  requiresConfirmation: false,
  errors: [],
  warnings: [],
  metadata: {
    slicer: "orcaslicer",
    printerModel: "Creality Ender-3 V2",
    filamentType: "PLA",
    filamentGrams: 10,
    estimatedTimeSec: 600,
    declaredBedX: 220,
    declaredBedY: 220,
    declaredBedZ: 250,
    maxNozzleTemp: 205,
    maxBedTemp: 60,
    bounds: { minX: 10, maxX: 100, minY: 10, maxY: 100, minZ: 0.2, maxZ: 20 },
    commandLines: 50,
    movementCommands: 40,
    totalLines: 70,
    hasEndCommand: true,
    thumbnail: null,
  },
};

describe("hub core guards & password hashing", () => {
  it("hashes and verifies passwords with scrypt and rejects mismatches", async () => {
    const hash = await hashPassword("lapin-secure-pass-123");
    assert.ok(hash.startsWith("scrypt:"));
    assert.equal(await verifyPassword("lapin-secure-pass-123", hash), true);
    assert.equal(await verifyPassword("wrong-password", hash), false);
    assert.equal(await verifyPassword("anything", "invalid-hash-format"), false);
  });

  it("enforces bed confirmation TTL expiration", () => {
    const confirmedAtMs = Date.parse("2026-12-03T18:00:00.000Z");

    assert.deepEqual(
      evaluateBedForPrint(
        {
          bedState: "clear_confirmed",
          bedConfirmedBy: "John Doe",
          bedConfirmedAt: "2026-12-03T18:00:00.000Z",
        },
        confirmedAtMs + 23 * 3600 * 1000,
        24,
      ),
      { ok: true },
    );

    assert.deepEqual(
      evaluateBedForPrint(
        {
          bedState: "clear_confirmed",
          bedConfirmedBy: "John Doe",
          bedConfirmedAt: "2026-12-03T18:00:00.000Z",
        },
        confirmedAtMs + 25 * 3600 * 1000,
        24,
      ),
      { ok: false, code: "BED_CONFIRMATION_EXPIRED" },
    );

    // Tolerate minor clock jitter up to 60s, but fail closed on negative NTP jumps (> 60s)
    assert.deepEqual(
      evaluateBedForPrint(
        {
          bedState: "clear_confirmed",
          bedConfirmedBy: "John Doe",
          bedConfirmedAt: "2026-12-03T18:00:00.000Z",
        },
        confirmedAtMs - 60_000,
        24,
      ),
      { ok: true },
    );

    assert.deepEqual(
      evaluateBedForPrint(
        {
          bedState: "clear_confirmed",
          bedConfirmedBy: "John Doe",
          bedConfirmedAt: "2026-12-03T18:00:00.000Z",
        },
        confirmedAtMs - 60_001,
        24,
      ),
      { ok: false, code: "BED_CONFIRMATION_EXPIRED" },
    );

    assert.deepEqual(
      evaluateBedForPrint(
        {
          bedState: "clear_confirmed",
          bedConfirmedBy: "John Doe",
          bedConfirmedAt: "2026-12-03T18:00:00.000Z",
        },
        confirmedAtMs - 3_600_000,
        24,
      ),
      { ok: false, code: "BED_CONFIRMATION_EXPIRED" },
    );
  });

  it("blocks start when maintenance mode, busy, unconfirmed bed, or unconfirmed warnings apply", () => {
    const nowMs = Date.parse("2026-12-03T19:00:00.000Z");

    const maintenance = evaluatePrintStartGuard({
      printer: { ...SAMPLE_PRINTER, maintenanceMode: true },
      operationalState: "idle",
      validation: VALID_GCODE,
      confirmWarnings: false,
      hasActiveJob: false,
      nowMs,
      bedConfirmTtlHours: 24,
    });
    assert.equal(maintenance.allowed, false);
    if (!maintenance.allowed) {
      assert.equal(maintenance.code, "PRINTER_MAINTENANCE");
      assert.equal(maintenance.statusCode, 409);
    }

    const offline = evaluatePrintStartGuard({
      printer: SAMPLE_PRINTER,
      operationalState: "offline",
      validation: VALID_GCODE,
      confirmWarnings: false,
      hasActiveJob: false,
      nowMs,
      bedConfirmTtlHours: 24,
    });
    assert.equal(offline.allowed, false);
    if (!offline.allowed) {
      assert.equal(offline.code, "PRINTER_OFFLINE");
      assert.equal(offline.statusCode, 503);
    }

    for (const busyState of ["printing", "paused", "heating", "error"] as const) {
      const busy = evaluatePrintStartGuard({
        printer: SAMPLE_PRINTER,
        operationalState: busyState,
        validation: VALID_GCODE,
        confirmWarnings: false,
        hasActiveJob: false,
        nowMs,
        bedConfirmTtlHours: 24,
      });
      assert.equal(busy.allowed, false);
      if (!busy.allowed) {
        assert.equal(busy.code, "PRINTER_BUSY");
        assert.equal(busy.statusCode, 409);
        assert.deepEqual(busy.details, { state: busyState });
      }
    }

    const activeJobBusy = evaluatePrintStartGuard({
      printer: SAMPLE_PRINTER,
      operationalState: "idle",
      validation: VALID_GCODE,
      confirmWarnings: false,
      hasActiveJob: true,
      nowMs,
      bedConfirmTtlHours: 24,
    });
    assert.equal(activeJobBusy.allowed, false);
    if (!activeJobBusy.allowed) {
      assert.equal(activeJobBusy.code, "PRINTER_BUSY");
      assert.equal(activeJobBusy.statusCode, 409);
    }

    const unconfirmedBed = evaluatePrintStartGuard({
      printer: { ...SAMPLE_PRINTER, bedState: "occupied", bedConfirmedAt: null },
      operationalState: "idle",
      validation: VALID_GCODE,
      confirmWarnings: false,
      hasActiveJob: false,
      nowMs,
      bedConfirmTtlHours: 24,
    });
    assert.equal(unconfirmedBed.allowed, false);
    if (!unconfirmedBed.allowed) assert.equal(unconfirmedBed.code, "BED_NOT_CONFIRMED");

    const needsWarnConfirm = evaluatePrintStartGuard({
      printer: SAMPLE_PRINTER,
      operationalState: "idle",
      validation: {
        ...VALID_GCODE,
        requiresConfirmation: true,
        warnings: [{ code: "GCODE_MODEL_UNKNOWN", severity: "warning" }],
      },
      confirmWarnings: false,
      hasActiveJob: false,
      nowMs,
      bedConfirmTtlHours: 24,
    });
    assert.equal(needsWarnConfirm.allowed, false);
    if (!needsWarnConfirm.allowed) assert.equal(needsWarnConfirm.code, "GCODE_MODEL_UNKNOWN");

    const allowedWithConfirm = evaluatePrintStartGuard({
      printer: SAMPLE_PRINTER,
      operationalState: "idle",
      validation: {
        ...VALID_GCODE,
        requiresConfirmation: true,
        warnings: [{ code: "GCODE_MODEL_UNKNOWN", severity: "warning" }],
      },
      confirmWarnings: true,
      hasActiveJob: false,
      nowMs,
      bedConfirmTtlHours: 24,
    });
    assert.deepEqual(allowedWithConfirm, { allowed: true });
  });

  it("evaluates duplicate submission policy", () => {
    assert.equal(shouldRejectDuplicate(true, false, 300), true);
    assert.equal(shouldRejectDuplicate(true, true, 300), false);
    assert.equal(shouldRejectDuplicate(true, false, 0), false);
    assert.equal(shouldRejectDuplicate(false, false, 300), false);
  });

  it("fixes evaluatePrintStartGuard precedence, ignores queuePaused, and distinguishes idle bedState=printing and exact TTL", () => {
    const confirmedAtMs = Date.parse(SAMPLE_PRINTER.bedConfirmedAt!);
    const exactTtlMs = confirmedAtMs + 24 * 3600 * 1000;
    const invalidGcode: GcodeValidationResult = {
      ...VALID_GCODE,
      ok: false,
      errors: [{ code: "GCODE_TEMP_EXCEEDED", severity: "error" }],
    };
    const base = {
      validation: invalidGcode,
      confirmWarnings: false,
      hasActiveJob: true,
      nowMs: exactTtlMs + 1,
      bedConfirmTtlHours: 24,
    };

    assert.deepEqual(
      evaluatePrintStartGuard({
        ...base,
        printer: { ...SAMPLE_PRINTER, maintenanceMode: true, queuePaused: true, bedState: "unknown", bedConfirmedAt: null },
        operationalState: "offline",
      }),
      { allowed: false, code: "PRINTER_MAINTENANCE", statusCode: 409 },
    );

    assert.deepEqual(
      evaluatePrintStartGuard({
        ...base,
        printer: { ...SAMPLE_PRINTER, queuePaused: true, bedState: "unknown", bedConfirmedAt: null },
        operationalState: "offline",
      }),
      { allowed: false, code: "PRINTER_OFFLINE", statusCode: 503 },
    );

    assert.deepEqual(
      evaluatePrintStartGuard({
        ...base,
        printer: { ...SAMPLE_PRINTER, queuePaused: true, bedState: "unknown", bedConfirmedAt: null },
        operationalState: "error",
        hasActiveJob: false,
      }),
      { allowed: false, code: "PRINTER_BUSY", statusCode: 409, details: { state: "error" } },
    );

    assert.deepEqual(
      evaluatePrintStartGuard({
        ...base,
        printer: { ...SAMPLE_PRINTER, bedState: "printing" },
        operationalState: "idle",
        hasActiveJob: false,
      }),
      { allowed: false, code: "BED_NOT_CONFIRMED", statusCode: 409, details: { bedState: "printing" } },
    );

    assert.deepEqual(
      evaluatePrintStartGuard({
        printer: { ...SAMPLE_PRINTER, queuePaused: true },
        operationalState: "idle",
        validation: VALID_GCODE,
        confirmWarnings: false,
        hasActiveJob: false,
        nowMs: exactTtlMs,
        bedConfirmTtlHours: 24,
      }),
      { allowed: true },
    );

    assert.deepEqual(
      evaluatePrintStartGuard({
        printer: { ...SAMPLE_PRINTER, queuePaused: true },
        operationalState: "idle",
        validation: VALID_GCODE,
        confirmWarnings: false,
        hasActiveJob: false,
        nowMs: exactTtlMs + 1,
        bedConfirmTtlHours: 24,
      }),
      {
        allowed: false,
        code: "BED_CONFIRMATION_EXPIRED",
        statusCode: 409,
        details: { bedState: "clear_confirmed" },
      },
    );
  });

  it("collects pure printer readiness facts with explicit time and bed-state boundaries", () => {
    const confirmedAtMs = Date.parse(SAMPLE_PRINTER.bedConfirmedAt!);
    const exactTtlMs = confirmedAtMs + 24 * 3600 * 1000;

    assert.equal(classifyOperationalAvailability("offline", true), "offline");
    assert.equal(classifyOperationalAvailability("error", true), "error");
    assert.equal(classifyOperationalAvailability("idle", true), "busy");
    assert.equal(classifyOperationalAvailability("heating", false), "busy");
    assert.equal(classifyOperationalAvailability("printing", false), "busy");
    assert.equal(classifyOperationalAvailability("paused", false), "busy");
    assert.equal(classifyOperationalAvailability("idle", false), "idle");

    assert.deepEqual(evaluatePrinterBedReadiness(SAMPLE_PRINTER, exactTtlMs, 24), {
      ready: true,
    });
    assert.deepEqual(evaluatePrinterBedReadiness(SAMPLE_PRINTER, exactTtlMs + 1, 24), {
      ready: false,
      reason: "bed_expired",
      code: "BED_CONFIRMATION_EXPIRED",
    });
    assert.deepEqual(
      evaluatePrinterBedReadiness(
        { ...SAMPLE_PRINTER, bedState: "printing" },
        exactTtlMs,
        24,
      ),
      {
        ready: false,
        reason: "bed_not_confirmed",
        code: "BED_NOT_CONFIRMED",
      },
    );

    assert.deepEqual(
      collectPrinterReadinessFacts({
        printer: { ...SAMPLE_PRINTER, maintenanceMode: true, queuePaused: true },
        operationalState: "error",
        hasActiveJob: false,
        nowMs: exactTtlMs + 1,
        bedConfirmTtlHours: 24,
      }),
      {
        maintenance: true,
        queuePaused: true,
        operational: "error",
        bed: {
          ready: false,
          reason: "bed_expired",
          code: "BED_CONFIRMATION_EXPIRED",
        },
      },
    );
  });
});
