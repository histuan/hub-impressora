/**
 * Runs the Hub services in their own process for moonraker.test.ts, because only there does an
 * error thrown into a WebSocket listener end the process the way it ends the Hub. The parent
 * plays the K1: it gets each patch to broadcast, and the report of what was saved at the end.
 */
import { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { createHubServices } from "../../dist/composition.js";
import { loadHubConfig } from "../../dist/config.js";
import { openDatabase } from "../../dist/db/database.js";

const { env, baseUrl, gcode } = JSON.parse(process.argv[2]!);
const db = openDatabase(":memory:");
const hub = await createHubServices(loadHubConfig(env), db, { onSessionsRevoked: () => {} });
const user = hub.usersRepo.create({
  username: "jane.doe",
  displayName: "Jane Doe",
  passwordHash: "unused",
  role: "master_admin",
});
const { id } = await hub.printerService.createPrinter(user, {
  name: "K1 Max Bench",
  model: "Creality K1 Max",
  bedX: 300,
  bedY: 300,
  bedZ: 300,
  maxNozzleTemp: 300,
  maxBedTemp: 100,
  connectionConfig: { type: "moonraker", baseUrl, minFreeStorageMb: 500 },
  cameraUrl: null,
  maintenanceMode: false,
});

/** SQLite refuses the first write of each of these states, and accepts it from then on. */
const refuseOnce = new Set(["paused", "completed"]);
db.function("refuse_once", (state) => Number(refuseOnce.delete(String(state))));
db.exec(`CREATE TRIGGER refuse_job BEFORE UPDATE ON jobs WHEN refuse_once(NEW.state)
  BEGIN SELECT RAISE(ABORT, 'refused'); END;
  CREATE TRIGGER refuse_bed BEFORE UPDATE ON printers WHEN refuse_once(NEW.bed_state)
  BEGIN SELECT RAISE(ABORT, 'refused'); END`);

/** Sends what the K1 reports and waits until the Hub has saved something, or had time to. */
async function k1Reports(patch: { state: string; filename: string }, saved: () => boolean) {
  process.send!(patch);
  for (let i = 0; i < 100 && !saved(); i += 1) await wait(20);
}
const confirm = () =>
  hub.printerService.confirmBedClear(user, id, { mode: "local", confirmedTwice: true });
const bed = () => hub.printerService.requirePrinter(id).bedState;

await confirm();
await hub.printService.startUploadedPrint(
  user,
  id,
  "part.gcode",
  Readable.from([Buffer.from(gcode)]),
  { confirmWarnings: false, allowDuplicate: false },
);
const own = "lapin/part.gcode";
await k1Reports({ state: "paused", filename: own }, () => !refuseOnce.has("paused"));
await k1Reports({ state: "complete", filename: own }, () => bed() === "occupied");
await confirm();
refuseOnce.add("occupied");
await k1Reports({ state: "printing", filename: "local.gcode" }, () => bed() === "occupied");

process.send!({
  notRefused: [...refuseOnce],
  jobs: hub.printService.listJobs().map((job) => job.state),
  bed: bed(),
  audits: hub.printerService.getAuditLog(id, 50, "admin").map((entry) => entry.action).sort(),
});
await hub.dispose();
db.close();
process.disconnect();
