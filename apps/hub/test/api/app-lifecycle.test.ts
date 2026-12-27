import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createHubApp } from "../../dist/app.js";
import { loadHubConfig } from "../../dist/config.js";

describe("Hub shutdown", () => {
  it("closes HTTP, then the printer adapters, then the database", async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lapin-lifecycle-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const hub = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: path.join(dir, "gcodes"),
        LAPIN_SEED_MOCK_PRINTERS: "true",
      }),
    );
    t.after(() => hub.close());

    const steps: Array<{ closed: string; databaseOpen: boolean }> = [];
    hub.app.addHook("onClose", async () => {
      steps.push({ closed: "http", databaseOpen: hub.db.isOpen });
    });
    const adapter = hub.registry.getOrCreate(
      hub.services.printers.requirePrinter("mock-k1-max"),
    );
    const dispose = adapter.dispose.bind(adapter);
    adapter.dispose = async () => {
      await dispose();
      steps.push({ closed: "adapter", databaseOpen: hub.db.isOpen });
    };

    await hub.close();
    assert.deepEqual(steps, [
      { closed: "http", databaseOpen: true },
      { closed: "adapter", databaseOpen: true },
    ]);
    assert.equal(hub.db.isOpen, false);
  });
});
