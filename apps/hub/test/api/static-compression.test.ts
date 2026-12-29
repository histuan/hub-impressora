import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import { createHubApp, loadHubConfig } from "../../dist/index.js";

const HTML = '<!doctype html><div id="root"></div>'.padEnd(4096, " ");
const JS = 'console.log("print hub");\n'.repeat(400);
const CSS = ".card { color: red; }\n".repeat(400);
const FONT = Buffer.alloc(4096, 7);

const decode = {
  br: brotliDecompressSync,
  gzip: gunzipSync,
  identity: (body: Buffer) => body,
};
type Encoding = keyof typeof decode;

describe("Hub compressed web assets", () => {
  let ctx: Awaited<ReturnType<typeof createHubApp>>;
  let tmpDir: string;

  before(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "print-hub-static-"));
    const assets = path.join(tmpDir, "web", "assets");
    mkdirSync(assets, { recursive: true });
    writeFileSync(path.join(tmpDir, "web", "index.html"), HTML);
    writeFileSync(path.join(assets, "font.woff2"), FONT);
    for (const [name, text] of [["app.js", JS], ["app.css", CSS]] as const) {
      writeFileSync(path.join(assets, name), text);
      writeFileSync(path.join(assets, `${name}.br`), brotliCompressSync(text));
      writeFileSync(path.join(assets, `${name}.gz`), gzipSync(text));
    }
    // As in a bundle built before the copies existed, or with only one of them
    writeFileSync(path.join(assets, "plain.js"), JS);
    writeFileSync(path.join(assets, "gzip-only.js"), JS);
    writeFileSync(path.join(assets, "gzip-only.js.gz"), gzipSync(JS));

    ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: path.join(tmpDir, "gcodes"),
        LAPIN_WEB_DIST_DIR: path.join(tmpDir, "web"),
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "admin-password-123",
      }),
    );
  });

  after(async () => {
    await ctx?.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function request(
    url: string,
    acceptEncoding?: string,
    extra: { method?: "GET" | "HEAD"; etag?: string } = {},
  ) {
    return ctx.app.inject({
      method: extra.method ?? "GET",
      url,
      headers: {
        ...(acceptEncoding === undefined
          ? {}
          : { "accept-encoding": acceptEncoding }),
        ...(extra.etag === undefined ? {} : { "if-none-match": extra.etag }),
      },
    });
  }

  function encodingOf(res: Awaited<ReturnType<typeof request>>): string {
    return String(res.headers["content-encoding"] ?? "identity");
  }

  const cases: Array<[string | undefined, Encoding]> = [
    ["gzip, deflate, br, zstd", "br"],
    ["gzip, deflate", "gzip"],
    ["br;q=0.2, gzip;q=0.9", "gzip"],
    ["br;q=0, gzip", "gzip"],
    ["gzip;q=0, br", "br"],
    ["br, *;q=0", "br"],
    [undefined, "identity"],
    ["", "identity"],
    ["identity", "identity"],
    ["deflate, zstd", "identity"],
    ["br;q=0, gzip;q=0.000", "identity"],
    ["*;q=0", "identity"],
    ["*", "identity"],
    ["gzip;q=0, *", "identity"],
    ["br;q=0, gzip;q=0, *;q=1", "identity"],
  ];

  for (const [accept, expected] of cases) {
    it(`sends ${expected} for accept-encoding ${JSON.stringify(accept)}`, async () => {
      for (const [url, text, type] of [
        ["/assets/app.js", JS, /^(text|application)\/javascript; charset=utf-8$/],
        ["/assets/app.css", CSS, /^text\/css; charset=utf-8$/],
      ] as const) {
        const res = await request(url, accept);
        assert.equal(res.statusCode, 200);
        assert.equal(encodingOf(res), expected);
        assert.equal(decode[expected](res.rawPayload).toString(), text);
        assert.equal(Number(res.headers["content-length"]), res.rawPayload.length);
        assert.match(String(res.headers["content-type"]), type);
        assert.equal(res.headers["vary"], "accept-encoding");
        assert.equal(
          res.headers["cache-control"],
          "public, max-age=31536000, immutable",
        );
        assert.equal(res.headers["x-content-type-options"], "nosniff");
        assert.match(
          String(res.headers["content-security-policy"]),
          /script-src 'self'/,
        );

        const head = await request(url, accept, { method: "HEAD" });
        assert.equal(head.statusCode, 200);
        assert.equal(head.rawPayload.length, 0);
        const { date: _get, ...getHeaders } = res.headers;
        const { date: _head, ...headHeaders } = head.headers;
        assert.deepEqual(headHeaders, getHeaders);
      }
    });
  }

  it("answers 304 only to the ETag of the same encoding", async () => {
    const accepts = ["br", "gzip", "identity"];
    const etags = await Promise.all(
      accepts.map(async (accept) =>
        String((await request("/assets/app.js", accept)).headers["etag"]),
      ),
    );
    assert.equal(new Set(etags).size, 3);

    for (const [i, accept] of accepts.entries()) {
      for (const [j, etag] of etags.entries()) {
        const res = await request("/assets/app.js", accept, { etag });
        assert.equal(res.statusCode, i === j ? 304 : 200);
        assert.equal(res.headers["vary"], "accept-encoding");
        assert.equal(res.headers["etag"], etags[i]);
        if (i === j) assert.equal(res.rawPayload.length, 0);
      }
    }
  });

  it("falls back to the copy that exists, then to the original", async () => {
    const plain = await request("/assets/plain.js", "br, gzip");
    assert.equal(encodingOf(plain), "identity");
    assert.equal(plain.body, JS);

    const gzipOnly = await request("/assets/gzip-only.js", "br, gzip");
    assert.equal(encodingOf(gzipOnly), "gzip");
    assert.equal(gunzipSync(gzipOnly.rawPayload).toString(), JS);

    const refused = await request("/assets/gzip-only.js", "br, gzip;q=0");
    assert.equal(encodingOf(refused), "identity");
    assert.equal(refused.body, JS);
  });

  it("never compresses HTML, fonts, API answers or errors", async () => {
    for (const url of ["/", "/index.html", "/printers/any"]) {
      const res = await request(url, "br, gzip");
      assert.equal(res.statusCode, 200);
      assert.equal(encodingOf(res), "identity");
      assert.equal(res.body, HTML);
      assert.equal(res.headers["cache-control"], "no-cache");
    }

    const font = await request("/assets/font.woff2", "br, gzip");
    assert.equal(encodingOf(font), "identity");
    assert.deepEqual(font.rawPayload, FONT);

    for (const [url, status] of [
      ["/api/health", 200],
      ["/api/printers", 401],
      ["/assets/missing.js", 404],
    ] as const) {
      const res = await request(url, "br, gzip");
      assert.equal(res.statusCode, status);
      assert.equal(encodingOf(res), "identity");
      assert.doesNotThrow(() => res.json());
    }
  });

  it("gives the compressed copies no URL of their own", async () => {
    for (const url of ["/assets/app.js.br", "/assets/app.js.gz", "/assets/app.css.br"]) {
      for (const accept of [undefined, "br, gzip"]) {
        assert.equal((await request(url, accept)).statusCode, 404, url);
      }
    }
  });
});
