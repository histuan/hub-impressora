import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT =
  path.basename(path.dirname(TEST_DIR)) === "dist-test"
    ? path.resolve(TEST_DIR, "../..")
    : path.resolve(TEST_DIR, "..");

describe("Web Zod CSP hardening", () => {
  it("loads @lapin/shared and validates hub.hello with zero dynamic Function attempts", async () => {
    const OriginalFunction = globalThis.Function;
    let attempts = 0;
    const blockFunction = (): never => {
      attempts += 1;
      throw new EvalError("CSP script-src 'self' blocks dynamic Function");
    };

    globalThis.Function = new Proxy(OriginalFunction, {
      apply: blockFunction,
      construct: blockFunction,
    });

    try {
      await import("../src/zod-csp.js");
      const { HubEventSchema } = await import("@lapin/shared");

      const valid = {
        type: "hub.hello",
        serverTime: "2026-12-26T21:00:00.000Z",
        bootId: "boot-test-1",
        seq: 0,
      } as const;
      assert.deepEqual(HubEventSchema.parse(valid), valid);

      const invalid = HubEventSchema.safeParse({
        type: "hub.hello",
        serverTime: "not-a-timestamp",
      });
      assert.equal(invalid.success, false);
      assert.equal(attempts, 0);
    } finally {
      globalThis.Function = OriginalFunction;
    }
  });

  it("imports ./zod-csp.js first in apps/web/src/main.tsx", () => {
    const mainSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "main.tsx"),
      "utf8",
    );
    assert.match(
      mainSource.trimStart(),
      /^import\s+["']\.\/zod-csp\.js["'];?(?:\r?\n|$)/,
    );
  });
});
