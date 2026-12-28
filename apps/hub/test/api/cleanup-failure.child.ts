/**
 * Runs in its own process for cleanup-failure.test.ts, because only there does an unhandled
 * rejection end the process the way it ends the Hub. Prints one line per answer.
 */
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { createHubApp } from "../../dist/app.js";
import { SESSION_COOKIE_NAME } from "../../dist/auth/session.js";
import { loadHubConfig } from "../../dist/config.js";

const { env, credentials, gcode } = JSON.parse(process.argv[2]!);
const hub = await createHubApp(loadHubConfig(env));
const { user, token } = await hub.services.auth.login(credentials);
const headers = { cookie: `${SESSION_COOKIE_NAME}=${token}` };

const enqueue = async (filename: string) => {
  const [item] = await hub.services.queue.enqueueUploaded(
    user,
    filename,
    Readable.from([Buffer.from(gcode)]),
    { targetScope: "model", copies: 1, confirmWarnings: false },
  );
  return item!.id;
};
const deleted = await enqueue("deleted.gcode");
const stale = await enqueue("stale.gcode");
hub.db
  .prepare("UPDATE print_queue SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
  .run(stale);
// DELETE saves "canceled" in its own transaction. Only the cleanup after it saves "expired".
hub.db.exec(`CREATE TRIGGER refuse_expiry BEFORE UPDATE ON print_queue WHEN NEW.status = 'expired'
  BEGIN SELECT RAISE(ABORT, 'cannot expire stale.gcode'); END`);

const removal = await hub.app.inject({ method: "DELETE", url: `/api/queue/${deleted}`, headers });
console.log(`DELETE ${removal.statusCode}`);
await setImmediate(); // Node ends a process with an unhandled rejection before its next turn.

hub.db.exec("DROP TRIGGER refuse_expiry");
const list = await hub.app.inject({ method: "GET", url: "/api/queue", headers });
console.log(`GET ${list.statusCode} with ${list.json().items?.length} items`);
await hub.close();
