import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createOutputDir, resolveOutputDir } from "./ui-screenshots-output.mjs";
import { call, run } from "./ui-screenshots.mjs";

const SCRIPT = path.join(import.meta.dirname, "ui-screenshots.mjs");

/** A disposable directory that holds a fake repository and everything a test touches. */
function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ui-screenshots-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const at = { repoRoot: repo, cwd: repo };
  return {
    root,
    repo,
    at,
    prepare: (...argv) => {
      const target = resolveOutputDir(argv, at);
      createOutputDir(target, at);
      return target;
    },
    // Junctions need no privilege on Windows. Other systems ignore the type.
    link: (target, name) => {
      fs.symlinkSync(target, path.join(repo, name), "junction");
      return path.join(repo, name);
    },
  };
}

/** Every path below a directory, with file contents and link targets. */
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink()) return [file, "link", fs.readlinkSync(file)];
    return entry.isFile() ? [file, "file", fs.readFileSync(file, "utf8")] : [file, "directory"];
  });
}

/** Existing content of every kind, and the arguments that must be refused because of it. */
function occupied({ root, repo, link }) {
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "outside");
  fs.mkdirSync(path.join(repo, "full"));
  fs.writeFileSync(path.join(repo, "full", "keep.txt"), "full");
  fs.mkdirSync(path.join(repo, "empty"));
  fs.writeFileSync(path.join(repo, "file"), "file");
  link(outside, "link");
  const gone = path.join(root, "gone");
  fs.mkdirSync(gone);
  link(gone, "broken");
  fs.rmdirSync(gone);

  return [
    ["full", /already exists/],
    [path.join(repo, "full"), /already exists/],
    ["empty", /already exists/],
    ["file", /already exists/],
    ["link", /already exists/],
    ["link/", /already exists/],
    ["broken", /already exists/],
    ["broken/", /already exists/],
    ["../repo", /already exists/],
    [repo, /already exists/],
    ["link/new", /link" is a link/],
    ["link/sub/new", /link" is a link/],
    ["broken/new", /broken" is a link/],
    ["file/new", /file" is not a directory/],
    ["missing/new", /missing" does not exist/],
    ["out/missing/new", /missing" does not exist/],
    ["link/../new", /not an accepted directory name/],
    ["missing/../new", /not an accepted directory name/],
  ];
}

const INVALID = [
  ...["", "/", "./", ".\\", "../", "..\\", path.parse(SCRIPT).root].map((arg) => [arg, /./]),
  ...[" ", "\t\n", ".", "..", "./.", " . ", "out/   ", "sub/.", "sub/./", "sub/..", "run.", "run "].map((arg) => [
    arg,
    /not an accepted directory name/,
  ]),
  ["\\\\?\\C:\\shots", /not an accepted directory name/],
  ["\\\\.\\C:\\shots", /not an accepted directory name/],
  ["out/bad\0name", /null bytes/],
];

test("refuses invalid, existing and linked destinations and changes nothing", (t) => {
  const box = sandbox(t);
  const cases = [...occupied(box), ...INVALID];
  const before = snapshot(box.root);
  for (const [arg, reason] of cases) {
    assert.throws(() => resolveOutputDir([arg], box.at), reason, JSON.stringify(arg));
  }
  assert.throws(() => resolveOutputDir(["a", "b"], box.at), /Usage/);
  if (process.platform === "win32") {
    assert.throws(() => resolveOutputDir(["C:"], box.at), /already exists/);
  }
  assert.deepEqual(snapshot(box.root), before);
});

test("refuses out/ or the repository when they are links or files, also without an argument", (t) => {
  for (const argv of [[], ["out/ui-screenshots"]]) {
    const linked = sandbox(t);
    const outside = path.join(linked.root, "outside");
    fs.mkdirSync(outside);
    linked.link(outside, "out");
    assert.throws(() => linked.prepare(...argv), /out" is a link/);
    assert.deepEqual(fs.readdirSync(outside), []);

    const alias = path.join(linked.root, "alias");
    fs.symlinkSync(linked.repo, alias, "junction");
    assert.throws(() => resolveOutputDir(argv, { repoRoot: alias, cwd: alias }), /alias" is a link/);

    const file = sandbox(t);
    fs.writeFileSync(path.join(file.repo, "out"), "keep");
    assert.throws(() => file.prepare(...argv), /out" is not a directory/);
    assert.equal(fs.readFileSync(path.join(file.repo, "out"), "utf8"), "keep");
  }
});

test("creates only the new directory, and out/ when needed", (t) => {
  const { root, repo, prepare } = sandbox(t);
  assert.equal(prepare("out/ui-screenshots"), path.join(repo, "out", "ui-screenshots"));
  assert.equal(prepare("./out/other/"), path.join(repo, "out", "other"));
  assert.equal(prepare("../beside"), path.join(root, "beside"));
  assert.equal(prepare(path.join(root, "absolute")), path.join(root, "absolute"));
  assert.throws(() => prepare("out/ui-screenshots"), /already exists/);
  assert.deepEqual(fs.readdirSync(root).sort(), ["absolute", "beside", "repo"]);
  assert.deepEqual(fs.readdirSync(repo), ["out"]);
});

test("each run without an argument gets its own directory under out/", (t) => {
  const { repo, prepare } = sandbox(t);
  const targets = Array.from({ length: 5 }, () => prepare());
  assert.equal(new Set(targets).size, 5);
  for (const target of targets) {
    assert.equal(path.dirname(target), path.join(repo, "out"));
    assert.match(path.basename(target), /^ui-screenshots-\d{14}-[0-9a-f]{8}$/);
    assert.ok(fs.statSync(target).isDirectory());
  }
});

test("creation is exclusive when the destination or a link appears after the first check", (t) => {
  const { root, repo, at, link } = sandbox(t);
  const target = resolveOutputDir(["shots"], at);
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "keep.txt"), "keep");
  assert.throws(() => createOutputDir(target, at), /already exists/);
  assert.equal(fs.readFileSync(path.join(target, "keep.txt"), "utf8"), "keep");

  const inOut = resolveOutputDir([], at);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  link(outside, "out");
  assert.throws(() => createOutputDir(inOut, at), /is a link/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(fs.readdirSync(repo).sort(), ["out", "shots"]);
});

test("the command refuses bad destinations before loading the Hub or Chrome", (t) => {
  const box = sandbox(t);
  // One of each reason. The previous test covers the whole list without starting a process.
  const cases = occupied(box).filter(([arg]) => ["full", "empty", "file", "broken", "link/new", "missing/new"].includes(arg));
  const before = snapshot(box.root);
  for (const [arg, reason] of [...cases, ["", /new directory/], [".", /not an accepted/]]) {
    const result = spawnSync(process.execPath, [SCRIPT, arg], { cwd: box.repo, encoding: "utf8" });
    assert.equal(result.status, 1, arg);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, reason);
  }
  assert.deepEqual(snapshot(box.root), before);
});

/** Stands in for the Hub and Chrome, and records what the run did with them. */
function fakes({ closeError } = {}) {
  const seen = { closed: [] };
  return {
    seen,
    load: async () => ({
      loadHubConfig: (config) => (seen.config = config),
      createHubApp: async () => ({
        app: {
          listen: async (address) => {
            seen.address = address;
            return "http://127.0.0.1:1";
          },
        },
        close: async () => seen.closed.push("hub"),
      }),
      chromium: {
        launch: async () => ({
          close: async () => {
            seen.closed.push("browser");
            if (closeError) throw closeError;
          },
        }),
      },
    }),
  };
}

const finding = (changes) => ({
  size: "1440x900",
  screen: "01-login",
  overflowX: 0,
  clipped: [],
  overlapped: [],
  covered: [],
  errors: [],
  ...changes,
});

test("run() stops at a refused destination without loading anything", async (t) => {
  const { repo, at } = sandbox(t);
  fs.mkdirSync(path.join(repo, "shots"));
  await assert.rejects(run({ ...at, argv: ["shots"], load: () => assert.fail("loaded") }), /already exists/);
  assert.deepEqual(fs.readdirSync(path.join(repo, "shots")), []);
});

test("run() writes the report and summary without credentials and removes only its G-code directory", async (t) => {
  const { repo, at } = sandbox(t);
  const { seen, load } = fakes();
  const log = t.mock.method(console, "log", () => {});
  await run({
    ...at,
    argv: ["out/ui-screenshots"],
    brand: "lapin",
    load,
    capture: async ({ password, outDir, report }) => {
      fs.writeFileSync(path.join(outDir, "image.png"), "png");
      report.push(
        finding({
          overflowX: 12,
          clipped: ['span.label "Usuário"'],
          errors: ["[csp] script-src blocked eval at app.js:1", `sent ${password}`, "cookie: lapin_session=abc123; Path=/"],
        }),
      );
    },
  });

  const { LAPIN_ADMIN_PASSWORD: password, LAPIN_GCODE_DIR: gcodeDir, ...config } = seen.config;
  assert.deepEqual(config, {
    PRINT_HUB_BRAND: "lapin",
    LAPIN_DB_PATH: ":memory:",
    LAPIN_SEED_MOCK_PRINTERS: "true",
    LAPIN_ADMIN_USERNAME: "admin",
  });
  assert.deepEqual(seen.address, { host: "127.0.0.1", port: 0 });
  assert.deepEqual(seen.closed, ["browser", "hub"]);
  assert.equal(fs.existsSync(gcodeDir), false);

  const outDir = path.join(repo, "out", "ui-screenshots");
  assert.deepEqual(fs.readdirSync(outDir).sort(), ["image.png", "report.json", "summary.md"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, "report.json"), "utf8")), [
    finding({
      overflowX: 12,
      clipped: ['span.label "Usuário"'],
      errors: ["[csp] script-src blocked eval at app.js:1", "sent [REDACTED]", "cookie: lapin_session=[REDACTED]; Path=/"],
    }),
  ]);
  const summary = fs.readFileSync(path.join(outDir, "summary.md"), "utf8");
  assert.match(summary, /^## UI screenshots \(lapin\)\n\n1 screens captured\./);
  assert.match(summary, /horizontal overflow of 12px/);
  const printed = log.mock.calls.map((entry) => entry.arguments[0]).join("\n");
  for (const text of [summary, printed]) {
    assert.ok(!text.includes(password) && !text.includes("abc123"));
  }
});

test("a failed capture keeps its evidence, closes everything and reports the first error", async (t) => {
  const { repo, at } = sandbox(t);
  const { seen, load } = fakes({ closeError: new Error("browser did not close") });
  t.mock.method(console, "log", () => {});
  let password;
  await assert.rejects(
    run({
      ...at,
      argv: ["failed"],
      load,
      capture: async (context) => {
        password = context.password;
        context.views.push({ size: "1440x900", page: { screenshot: async () => Buffer.from("png") } });
        context.report.push(finding());
        throw new TypeError(`fill("${password}") with cookie: lapin_session=abc123`);
      },
    }),
    (err) => {
      assert.ok(err instanceof TypeError);
      assert.equal(err.message, 'fill("[REDACTED]") with cookie: lapin_session=[REDACTED]');
      assert.ok(!err.stack.includes(password) && !err.stack.includes("abc123"));
      return true;
    },
  );
  assert.deepEqual(seen.closed, ["browser", "hub"]);
  assert.equal(fs.existsSync(seen.config.LAPIN_GCODE_DIR), false);
  const outDir = path.join(repo, "failed");
  assert.deepEqual(fs.readdirSync(outDir).sort(), ["error-1440x900.png", "report.json", "summary.md"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, "report.json"), "utf8")).length, 1);
});

test("a run whose cleanup fails is not reported as successful", async (t) => {
  const { at } = sandbox(t);
  const { load } = fakes({ closeError: new Error("browser did not close") });
  t.mock.method(console, "log", () => {});
  await assert.rejects(run({ ...at, argv: [], load, capture: async () => {} }), /browser did not close/);
});

test("a failed API call reports neither the response body nor the query", async () => {
  const request = { fetch: async () => ({ ok: () => false, status: () => 500, text: () => assert.fail("read the body") }) };
  await assert.rejects(call(request, "POST", "/api/queue?note=private"), { message: "POST /api/queue answered 500" });
  const invalid = { fetch: async () => ({ ok: () => true, json: async () => JSON.parse("private") }) };
  await assert.rejects(call(invalid, "GET", "/api/queue?note=private"), { message: "GET /api/queue returned invalid JSON" });
});

test("a report created during capture is never overwritten", async (t) => {
  const { at, repo } = sandbox(t);
  const { load } = fakes();
  t.mock.method(console, "log", () => {});
  const report = path.join(repo, "shots", "report.json");
  const capture = async () => fs.writeFileSync(report, "keep");
  await assert.rejects(run({ ...at, argv: ["shots"], load, capture }), { code: "EEXIST" });
  assert.equal(fs.readFileSync(report, "utf8"), "keep");
});
