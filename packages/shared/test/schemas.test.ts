import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AppError,
  BulkDeleteQueueSchema,
  ChangeMyPasswordInputSchema,
  ConfirmBedInputSchema,
  CreatePrinterInputSchema,
  CreateUserInputSchema,
  EnqueueStagedSchema,
  HubEventSchema,
  isAdminRole,
  isMasterAdminRole,
  PatchQueueAdminSchema,
  PatchQueueNoteSchema,
  PrinterProfileSchema,
  PrinterStatusSchema,
  ReorderQueueSchema,
  SessionUserSchema,
  StartStagedPrintSchema,
  UpdateMyProfileInputSchema,
  UserRoleSchema,
} from "../dist/index.js";

describe("@lapin/shared schemas", () => {
  it("accepts a valid Moonraker K1 Max printer profile", () => {
    const parsed = CreatePrinterInputSchema.parse({
      name: "LAPIN K1 Max",
      model: "Creality K1 Max",
      bedX: 300,
      bedY: 300,
      bedZ: 300,
      maxNozzleTemp: 300,
      maxBedTemp: 100,
      connectionConfig: {
        type: "moonraker",
        baseUrl: "http://192.168.50.10:7125",
      },
      cameraUrl: "http://192.168.50.10:8080/?action=stream",
    });

    assert.equal(parsed.connectionConfig.type, "moonraker");
    if (parsed.connectionConfig.type === "moonraker") {
      assert.equal(parsed.connectionConfig.minFreeStorageMb, 500);
    }
    assert.equal(parsed.maintenanceMode, false);
  });

  it("rejects unstable /dev/ttyUSB0 paths for Marlin serial printers", () => {
    const result = CreatePrinterInputSchema.safeParse({
      name: "LAPIN Ender-3 V2",
      model: "Creality Ender-3 V2",
      bedX: 220,
      bedY: 220,
      bedZ: 250,
      maxNozzleTemp: 250,
      maxBedTemp: 100,
      connectionConfig: {
        type: "marlin-serial",
        devicePath: "/dev/ttyUSB0",
      },
    });

    assert.equal(result.success, false);
  });

  it("accepts /dev/serial/by-path/ and /dev/lapin- symlinks for Marlin serial printers", () => {
    const byPath = CreatePrinterInputSchema.safeParse({
      name: "LAPIN Ender-3 V2",
      model: "Creality Ender-3 V2",
      bedX: 220,
      bedY: 220,
      bedZ: 250,
      maxNozzleTemp: 250,
      maxBedTemp: 100,
      connectionConfig: {
        type: "marlin-serial",
        devicePath:
          "/dev/serial/by-path/platform-fd500000.pcie-pci-0000:01:00.0-usb-0:1.2:1.0-port0",
      },
    });
    assert.equal(byPath.success, true);

    const udev = CreatePrinterInputSchema.safeParse({
      name: "LAPIN Ender-3 V2 #2",
      model: "Creality Ender-3 V2",
      bedX: 220,
      bedY: 220,
      bedZ: 250,
      maxNozzleTemp: 250,
      maxBedTemp: 100,
      connectionConfig: {
        type: "marlin-serial",
        devicePath: "/dev/lapin-ender-2",
      },
    });
    assert.equal(udev.success, true);
  });

  it("requires double confirmation for bed clear", () => {
    assert.equal(
      ConfirmBedInputSchema.safeParse({
        mode: "remote_camera",
        confirmedTwice: false,
      }).success,
      false,
    );
    assert.equal(
      ConfirmBedInputSchema.safeParse({
        mode: "remote_camera",
        confirmedTwice: true,
      }).success,
      true,
    );
  });

  it("validates user creation, role tiers, and defaults role to member", () => {
    const user = CreateUserInputSchema.parse({
      username: "john.doe",
      displayName: "John Doe",
      password: "strong-password-123",
    });
    assert.equal(user.role, "member");
    assert.equal(UserRoleSchema.safeParse("master_admin").success, true);
    assert.equal(UserRoleSchema.safeParse("admin").success, true);
    assert.equal(UserRoleSchema.safeParse("member").success, true);
    assert.equal(UserRoleSchema.safeParse("superadmin").success, false);
    assert.equal(isMasterAdminRole("master_admin"), true);
    assert.equal(isMasterAdminRole("admin"), false);
    assert.equal(isAdminRole("master_admin"), true);
    assert.equal(isAdminRole("admin"), true);
    assert.equal(isAdminRole("member"), false);
  });

  it("serializes AppError into structured API error body", () => {
    const err = new AppError("BED_NOT_CONFIRMED", 409, { printerId: "p-1" });
    assert.deepEqual(err.toApiBody(), {
      error: {
        code: "BED_NOT_CONFIRMED",
        details: { printerId: "p-1" },
      },
    });
  });

  it("validates WebSocket hub events", () => {
    const event = HubEventSchema.parse({
      type: "printer.bed_state",
      printerId: "k1-max",
      bedState: "clear_confirmed",
      bedConfirmedBy: "John Doe",
      bedConfirmedAt: "2026-12-03T18:00:00.000Z",
    });
    assert.equal(event.type, "printer.bed_state");

    const stamped = HubEventSchema.parse({
      type: "hub.hello",
      serverTime: "2026-12-03T18:00:00.000Z",
      bootId: "boot-abc",
      seq: 0,
    });
    assert.equal(stamped.type, "hub.hello");
    assert.equal(stamped.bootId, "boot-abc");
    assert.equal(stamped.seq, 0);

    const changed = HubEventSchema.parse({
      type: "printer.changed",
      printerId: "k1-max",
      action: "updated",
      bootId: "boot-abc",
      seq: 7,
    });
    assert.equal(changed.type, "printer.changed");
    assert.equal(changed.seq, 7);

    // Adversarial: reject invalid cursor fields
    assert.equal(
      HubEventSchema.safeParse({
        type: "hub.hello",
        serverTime: "2026-12-03T18:00:00.000Z",
        bootId: "",
        seq: 1,
      }).success,
      false,
    );
    assert.equal(
      HubEventSchema.safeParse({
        type: "hub.hello",
        serverTime: "2026-12-03T18:00:00.000Z",
        bootId: "boot-abc",
        seq: -1,
      }).success,
      false,
    );
    assert.equal(
      HubEventSchema.safeParse({
        type: "hub.hello",
        serverTime: "2026-12-03T18:00:00.000Z",
        bootId: "boot-abc",
        seq: 1.5,
      }).success,
      false,
    );

    const statusBase = {
      printerId: "k1-max",
      state: "printing" as const,
      temperatures: {
        nozzleCurrent: 210,
        nozzleTarget: 210,
        bedCurrent: 60,
        bedTarget: 60,
      },
      progress: 0.5,
      currentFilename: "part.gcode",
      printDurationSec: 120,
      estimatedTotalSec: 240,
      message: null,
      updatedAt: "2026-12-03T18:00:00.000Z",
    };
    assert.equal(
      HubEventSchema.safeParse({
        type: "printer.status",
        bootId: "boot-abc",
        seq: 8,
        status: { ...statusBase, statusRev: 4 },
      }).success,
      true,
    );
    assert.equal(
      HubEventSchema.safeParse({
        type: "printer.status",
        bootId: "boot-abc",
        seq: 8,
        status: statusBase,
      }).success,
      true,
    );
    for (const badRev of [-1, 1.5, "4"]) {
      assert.equal(
        HubEventSchema.safeParse({
          type: "printer.status",
          bootId: "boot-abc",
          seq: 8,
          status: { ...statusBase, statusRev: badRev },
        }).success,
        false,
      );
    }
  });

  it("rejects non-HTTP URLs, embedded credentials, and path traversal in Marlin devicePath", () => {
    const base = {
      name: "Test Printer",
      model: "Creality K1 Max",
      bedX: 300,
      bedY: 300,
      bedZ: 300,
      maxNozzleTemp: 300,
      maxBedTemp: 100,
      connectionConfig: { type: "mock" as const, preset: "k1-max" as const },
    };

    for (const badUrl of [
      "data:image/svg+xml,<svg/>",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://user:pass@192.168.50.10:8080/snap",
    ]) {
      assert.equal(
        CreatePrinterInputSchema.safeParse({ ...base, cameraUrl: badUrl }).success,
        false,
        `Expected cameraUrl to reject ${badUrl}`,
      );
      assert.equal(
        CreatePrinterInputSchema.safeParse({
          ...base,
          connectionConfig: { type: "moonraker", baseUrl: badUrl },
        }).success,
        false,
        `Expected moonraker.baseUrl to reject ${badUrl}`,
      );
    }

    for (const badPath of [
      "/dev/serial/by-path/../../../etc/passwd",
      "/dev/serial/by-path/.",
      "/dev/lapin-.",
      "/dev/lapin-../sda",
      "/dev/serial/by-path/sub/dir",
      "/dev/ttyUSB0",
    ]) {
      assert.equal(
        CreatePrinterInputSchema.safeParse({
          ...base,
          connectionConfig: { type: "marlin-serial", devicePath: badPath },
        }).success,
        false,
        `Expected devicePath to reject ${badPath}`,
      );
    }

    for (const badBaud of [0, 1200, 9599, 1_000_001]) {
      assert.equal(
        CreatePrinterInputSchema.safeParse({
          ...base,
          connectionConfig: {
            type: "marlin-serial",
            devicePath: "/dev/lapin-ender-1",
            baudRate: badBaud,
          },
        }).success,
        false,
        `Expected baudRate to reject ${badBaud}`,
      );
    }

    for (const badDaemonUrl of [
      "https://127.0.0.1:3001",
      "http://192.168.50.10:3001",
      "http://evil.example:3001",
      "http://user:pass@127.0.0.1:3001",
    ]) {
      assert.equal(
        CreatePrinterInputSchema.safeParse({
          ...base,
          connectionConfig: {
            type: "marlin-serial",
            devicePath: "/dev/lapin-ender-1",
            daemonUrl: badDaemonUrl,
          },
        }).success,
        false,
        `Expected marlin daemonUrl to reject ${badDaemonUrl}`,
      );
    }

    for (const okDaemonUrl of [
      "http://127.0.0.1:3001",
      "http://localhost:3001",
      "http://[::1]:3001",
    ]) {
      assert.equal(
        CreatePrinterInputSchema.safeParse({
          ...base,
          connectionConfig: {
            type: "marlin-serial",
            devicePath: "/dev/lapin-ender-1",
            daemonUrl: okDaemonUrl,
          },
        }).success,
        true,
        `Expected marlin daemonUrl to accept ${okDaemonUrl}`,
      );
    }
  });

  it("validates self-profile, password change, and session avatarUpdatedAt schemas", () => {
    const profile = UpdateMyProfileInputSchema.parse({
      displayName: "  John Doe  ",
    });
    assert.equal(profile.displayName, "John Doe");
    assert.equal(
      UpdateMyProfileInputSchema.safeParse({ displayName: "   " }).success,
      false,
    );

    assert.equal(
      ChangeMyPasswordInputSchema.safeParse({
        currentPassword: "old-password",
        newPassword: "short",
      }).success,
      false,
    );
    assert.equal(
      ChangeMyPasswordInputSchema.safeParse({
        currentPassword: "old-password",
        newPassword: "new-strong-password-123",
      }).success,
      true,
    );

    const parsedUser = SessionUserSchema.parse({
      id: "u1",
      username: "john.doe",
      displayName: "John Doe",
      role: "member",
      active: true,
      createdAt: "2026-12-06T12:00:00.000Z",
    });
    assert.equal(parsedUser.avatarUpdatedAt, null);
  });

  it("validates strict queue, staging, bed validity, and thermal availability schemas", () => {
    assert.equal(
      PatchQueueNoteSchema.safeParse({ note: "Usar PLA preto" }).success,
      true,
    );
    assert.equal(
      PatchQueueNoteSchema.safeParse({
        note: "ok",
        priority: "urgent",
      }).success,
      false,
    );
    assert.equal(
      PatchQueueNoteSchema.safeParse({ note: "x".repeat(141) }).success,
      false,
    );

    assert.equal(
      PatchQueueAdminSchema.safeParse({
        priority: "urgent",
        skipped: true,
        skipReason: "Falta PLA branco",
      }).success,
      true,
    );
    assert.equal(
      PatchQueueAdminSchema.safeParse({ sortOrder: 1 }).success,
      false,
    );

    assert.equal(BulkDeleteQueueSchema.safeParse({ ids: [] }).success, false);
    assert.equal(
      BulkDeleteQueueSchema.safeParse({ ids: ["q1", "q2"] }).success,
      true,
    );
    assert.equal(
      ReorderQueueSchema.safeParse({ targetModel: "k1 max", orderedIds: ["q1"] })
        .success,
      true,
    );

    assert.equal(
      EnqueueStagedSchema.safeParse({
        stagedUploadId: "stg-1",
        targetScope: "model",
        copies: 3,
      }).success,
      true,
    );
    assert.equal(
      EnqueueStagedSchema.safeParse({
        stagedUploadId: "stg-1",
        targetScope: "model",
        copies: 11,
      }).success,
      false,
    );
    assert.equal(
      StartStagedPrintSchema.safeParse({
        stagedUploadId: "stg-1",
        confirmWarnings: true,
        overrideQueue: false,
      }).success,
      true,
    );

    const parsedProfile = PrinterProfileSchema.parse({
      id: "p1",
      name: "K1 Max",
      model: "Creality K1 Max",
      adapterType: "mock",
      connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
      bedX: 300,
      bedY: 300,
      bedZ: 300,
      maxNozzleTemp: 300,
      maxBedTemp: 100,
      cameraUrl: null,
      bedState: "clear_confirmed",
      bedConfirmedBy: "John Doe",
      bedConfirmedAt: "2026-12-13T12:00:00.000Z",
      bedConfirmExpiresAt: "2026-12-14T12:00:00.000Z",
      maintenanceMode: false,
      createdAt: "2026-12-13T10:00:00.000Z",
    });
    assert.equal(parsedProfile.queuePaused, false);
    assert.equal(parsedProfile.bedConfirmExpiresAt, "2026-12-14T12:00:00.000Z");

    const parsedStatus = PrinterStatusSchema.parse({
      printerId: "p1",
      state: "offline",
      temperatures: {
        nozzleCurrent: 0,
        nozzleTarget: 0,
        bedCurrent: 0,
        bedTarget: 0,
      },
      temperaturesAvailable: false,
      temperaturesUpdatedAt: null,
      progress: 0,
      currentFilename: null,
      printDurationSec: 0,
      estimatedTotalSec: null,
      message: null,
      updatedAt: "2026-12-13T12:00:00.000Z",
    });
    assert.equal(parsedStatus.temperaturesAvailable, false);
    assert.equal(parsedStatus.temperaturesUpdatedAt, null);

    const queueEvt = HubEventSchema.parse({
      type: "queue.updated",
      action: "enqueued",
      itemId: "q1",
      bootId: "boot-1",
      seq: 42,
    });
    assert.equal(queueEvt.type, "queue.updated");

    const bedEvt = HubEventSchema.parse({
      type: "printer.bed_state",
      printerId: "p1",
      bedState: "clear_confirmed",
      bedConfirmedBy: "John Doe",
      bedConfirmedAt: "2026-12-13T12:00:00.000Z",
      bedConfirmExpiresAt: "2026-12-14T12:00:00.000Z",
    });
    assert.equal(bedEvt.type, "printer.bed_state");
  });
});
