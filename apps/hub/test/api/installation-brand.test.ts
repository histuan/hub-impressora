import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createHubApp, loadHubConfig } from "../../dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const DEV_UPLOAD_SCRIPT = path.join(REPO_ROOT, "scripts", "dev-upload.mjs");

describe("Hub installation brand profiles & data preservation", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("defaults to seal and resolves brand-specific admin display names when LAPIN_ADMIN_DISPLAY_NAME is omitted", () => {
    const defaultCfg = loadHubConfig({});
    assert.equal(defaultCfg.brand, "seal");
    assert.equal(defaultCfg.bootstrapAdminDisplayName, "Administrador");

    const sealCfg = loadHubConfig({ PRINT_HUB_BRAND: "seal" });
    assert.equal(sealCfg.brand, "seal");
    assert.equal(sealCfg.bootstrapAdminDisplayName, "Administrador");

    const lapinCfg = loadHubConfig({ PRINT_HUB_BRAND: "lapin" });
    assert.equal(lapinCfg.brand, "lapin");
    assert.equal(lapinCfg.bootstrapAdminDisplayName, "Administrador LAPIN");

    // Explicit custom display name always wins in both profiles
    const customSeal = loadHubConfig({
      PRINT_HUB_BRAND: "seal",
      LAPIN_ADMIN_DISPLAY_NAME: "Coordenacao Oficina",
    });
    assert.equal(customSeal.bootstrapAdminDisplayName, "Coordenacao Oficina");

    const customLapin = loadHubConfig({
      PRINT_HUB_BRAND: "lapin",
      LAPIN_ADMIN_DISPLAY_NAME: "Equipe Lab",
    });
    assert.equal(customLapin.bootstrapAdminDisplayName, "Equipe Lab");
  });

  it("rejects empty, whitespace-only, and unknown PRINT_HUB_BRAND values", () => {
    assert.throws(
      () => loadHubConfig({ PRINT_HUB_BRAND: "" }),
      /PRINT_HUB_BRAND/,
    );
    assert.throws(
      () => loadHubConfig({ PRINT_HUB_BRAND: "   " }),
      /PRINT_HUB_BRAND/,
    );
    assert.throws(
      () => loadHubConfig({ PRINT_HUB_BRAND: "desconhecido" }),
      /PRINT_HUB_BRAND/,
    );
  });

  it("seeds brand-appropriate defaults on fresh installations (Seal vs LAPIN)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "print-hub-fresh-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // Fresh Seal installation (PRINT_HUB_BRAND omitted)
    const sealCtx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: path.join(tmpDir, "seal-gcodes"),
        LAPIN_SEED_MOCK_PRINTERS: "true",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "StrongSealPassword1!",
      }),
    );
    cleanups.push(() => sealCtx.close());

    const sealHealth = await sealCtx.app.inject({ method: "GET", url: "/api/health" });
    assert.equal(sealHealth.statusCode, 200);
    assert.equal(sealHealth.json().brand, "seal");

    const sealAdmin = sealCtx.services.auth.listUsers()[0];
    assert.ok(sealAdmin);
    assert.equal(sealAdmin.displayName, "Administrador");

    const sealPrinters = await sealCtx.services.printers.listPrintersWithStatus(
      "master_admin",
    );
    assert.deepEqual(
      sealPrinters.map((p) => p.profile.name).sort(),
      ["Ender-3 V2 (Simulada)", "K1 Max (Simulada)"],
    );
    for (const printer of sealPrinters) {
      assert.equal(/lapin|unifor/i.test(printer.profile.name), false);
    }

    // Fresh LAPIN installation (PRINT_HUB_BRAND=lapin)
    const lapinCtx = await createHubApp(
      loadHubConfig({
        PRINT_HUB_BRAND: "lapin",
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: path.join(tmpDir, "lapin-gcodes"),
        LAPIN_SEED_MOCK_PRINTERS: "true",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "StrongLapinPassword1!",
      }),
    );
    cleanups.push(() => lapinCtx.close());

    const lapinHealth = await lapinCtx.app.inject({ method: "GET", url: "/api/health" });
    assert.equal(lapinHealth.statusCode, 200);
    assert.equal(lapinHealth.json().brand, "lapin");

    const lapinAdmin = lapinCtx.services.auth.listUsers()[0];
    assert.ok(lapinAdmin);
    assert.equal(lapinAdmin.displayName, "Administrador LAPIN");

    const lapinPrinters =
      await lapinCtx.services.printers.listPrintersWithStatus("master_admin");
    assert.deepEqual(
      lapinPrinters.map((p) => p.profile.name).sort(),
      ["LAPIN Ender-3 V2 (Simulada)", "LAPIN K1 Max (Simulada)"],
    );
  });

  it("preserves existing users and custom printer names when switching PRINT_HUB_BRAND across restarts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "print-hub-existing-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const dbPath = path.join(tmpDir, "existing.db");
    const gcodeDir = path.join(tmpDir, "gcodes");

    // 1. Initial boot as LAPIN with custom names
    const initialCtx = await createHubApp(
      loadHubConfig({
        PRINT_HUB_BRAND: "lapin",
        LAPIN_DB_PATH: dbPath,
        LAPIN_GCODE_DIR: gcodeDir,
        LAPIN_SEED_MOCK_PRINTERS: "false",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "StrongExistingPassword1!",
        LAPIN_ADMIN_DISPLAY_NAME: "Joana Responsavel",
      }),
    );
    const adminUser = initialCtx.services.auth.listUsers()[0];
    assert.ok(adminUser);
    initialCtx.services.printers.createPrinter(adminUser, {
      name: "Bancada 01 - K1 Personalizada",
      model: "Creality K1 Max",
      bedX: 300,
      bedY: 300,
      bedZ: 300,
      maxNozzleTemp: 300,
      maxBedTemp: 100,
      connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
      cameraUrl: null,
      maintenanceMode: false,
    });
    await initialCtx.close();

    // 2. Restart same DB with PRINT_HUB_BRAND=seal (even with seedMockPrinters=true)
    const sealRestart = await createHubApp(
      loadHubConfig({
        PRINT_HUB_BRAND: "seal",
        LAPIN_DB_PATH: dbPath,
        LAPIN_GCODE_DIR: gcodeDir,
        LAPIN_SEED_MOCK_PRINTERS: "true",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "StrongExistingPassword1!",
      }),
    );
    const usersAfterSeal = sealRestart.services.auth.listUsers();
    assert.equal(usersAfterSeal.length, 1);
    assert.equal(usersAfterSeal[0]?.displayName, "Joana Responsavel");

    const printersAfterSeal =
      await sealRestart.services.printers.listPrintersWithStatus("master_admin");
    assert.deepEqual(
      printersAfterSeal.map((p) => p.profile.name),
      ["Bancada 01 - K1 Personalizada"],
    );
    await sealRestart.close();

    // 3. Restart same DB back with PRINT_HUB_BRAND=lapin
    const lapinRestart = await createHubApp(
      loadHubConfig({
        PRINT_HUB_BRAND: "lapin",
        LAPIN_DB_PATH: dbPath,
        LAPIN_GCODE_DIR: gcodeDir,
        LAPIN_SEED_MOCK_PRINTERS: "true",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "StrongExistingPassword1!",
      }),
    );
    cleanups.push(() => lapinRestart.close());
    assert.equal(
      lapinRestart.services.auth.listUsers()[0]?.displayName,
      "Joana Responsavel",
    );
    const printersAfterLapin =
      await lapinRestart.services.printers.listPrintersWithStatus("master_admin");
    assert.deepEqual(
      printersAfterLapin.map((p) => p.profile.name),
      ["Bancada 01 - K1 Personalizada"],
    );
  });

  it("fails fast in scripts/dev-upload.mjs when PRINT_HUB_BRAND is empty or unknown", () => {
    for (const badBrand of ["", "invalido"]) {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        LAPIN_ADMIN_PASSWORD: "ValidDevPassword123!",
        PRINT_HUB_BRAND: badBrand,
      };
      const res = spawnSync(process.execPath, [DEV_UPLOAD_SCRIPT], {
        cwd: REPO_ROOT,
        env,
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.notEqual(res.status, 0);
      assert.match(`${res.stdout}\n${res.stderr}`, /PRINT_HUB_BRAND/);
    }
  });
});
