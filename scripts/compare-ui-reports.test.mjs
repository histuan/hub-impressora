import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXIT_CODES,
  compareReportFiles,
  compareReports,
  formatTextReport,
} from "./compare-ui-reports.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./compare-ui-reports.mjs", import.meta.url));

function makeEntry(overrides = {}) {
  return {
    size: "1440x900",
    screen: "01-login",
    overflowX: 0,
    clipped: [],
    overlapped: [],
    covered: [],
    errors: [],
    ...overrides,
  };
}

function withTempReports(baseObj, candidateObj, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-ui-reports-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const basePath = path.join(dir, "base.json");
    const candPath = path.join(dir, "candidate.json");
    if (baseObj !== undefined) {
      fs.writeFileSync(
        basePath,
        typeof baseObj === "string" ? baseObj : JSON.stringify(baseObj),
        "utf8",
      );
    }
    if (candidateObj !== undefined) {
      fs.writeFileSync(
        candPath,
        typeof candidateObj === "string" ? candidateObj : JSON.stringify(candidateObj),
        "utf8",
      );
    }
    const result = fn(basePath, candPath, dir);
    if (result && typeof result.finally === "function") {
      return result.finally(cleanup);
    }
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

test("equal reports return ok (exit 0), ignoring negative-vs-zero overflowX and Vite CSP hashes", () => {
  const base = [
    makeEntry({
      size: "1440x900",
      screen: "01-login",
      overflowX: -15,
      errors: ["[csp] script-src blocked eval at index-B1rJ3VhJ.js:49"],
    }),
    makeEntry({
      size: "320x568-font110",
      screen: "12-history",
      overflowX: 0,
      overlapped: ['span.badge.b-err "Failed" behind button.btn.sec.xs "Requeue"'],
      errors: [
        "[csp] script-src blocked eval at index-B1rJ3VhJ.js:49",
        "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
      ],
    }),
  ];
  const candidate = [
    makeEntry({
      size: "1440x900",
      screen: "01-login",
      overflowX: 0,
      errors: ["[csp] script-src blocked eval at index-B1r-3VhJ.js:52:14"],
    }),
    makeEntry({
      size: "320x568-font110",
      screen: "12-history",
      overflowX: 0,
      overlapped: ['span.badge.b-err "Failed" behind button.btn.sec.xs "Requeue"'],
      errors: [
        "[csp] script-src blocked eval at index-_aB1-2cD.js:49",
        "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
      ],
    }),
  ];

  const result = compareReports(base, candidate);
  assert.equal(result.status, "ok");
  assert.equal(result.exitCode, EXIT_CODES.OK);
  assert.equal(result.summary.matchedEntries, 2);
  assert.equal(result.summary.newCount, 0);
  assert.equal(result.summary.resolvedCount, 0);
  assert.equal(result.summary.existingCount, 4);
  assert.equal(result.summary.inconclusiveCount, 0);
});

test("reversed row order produces the exact same ok comparison", () => {
  const entries = [
    makeEntry({ size: "1440x900", screen: "01-login" }),
    makeEntry({ size: "390x844", screen: "01-login" }),
    makeEntry({
      size: "320x568-font110",
      screen: "10-printer-detail",
      errors: ["[csp] script-src blocked eval at index-B1rJ3VhJ.js:49"],
    }),
  ];
  const reversed = [...entries].reverse();

  const forwardResult = compareReports(entries, entries);
  const reversedResult = compareReports(entries, reversed);
  assert.equal(reversedResult.status, "ok");
  assert.deepEqual(reversedResult, forwardResult);
});

test("detects new internal clipping at 320px even when document overflowX is 0", () => {
  const base = [
    makeEntry({
      size: "320x568-font110",
      screen: "10-printer-detail",
      overflowX: 0,
      errors: ["[csp] script-src blocked eval at index-B1rJ3VhJ.js:49"],
    }),
    makeEntry({
      size: "320x568-font110",
      screen: "12-history",
      overflowX: 0,
      overlapped: ['span.note-sub "Printer communication error." behind a.btn.sec.xs "Details"'],
      errors: ["[csp] script-src blocked eval at index-B1rJ3VhJ.js:49"],
    }),
  ];
  const candidate = [
    makeEntry({
      size: "320x568-font110",
      screen: "10-printer-detail",
      overflowX: 0,
      clipped: ['div.temp-strip "Nozzle 220 C/ 220 C Bed 60 C/ 60 C"'],
      errors: ["[csp] script-src blocked eval at index-yAPLqORc.js:49"],
    }),
    makeEntry({
      size: "320x568-font110",
      screen: "12-history",
      overflowX: 0,
      overlapped: ['span.note-sub "Printer communication error." behind a.btn.sec.xs "Details"'],
      errors: ["[csp] script-src blocked eval at index-yAPLqORc.js:49"],
    }),
  ];

  const result = compareReports(base, candidate);
  assert.equal(result.status, "regression");
  assert.equal(result.exitCode, EXIT_CODES.REGRESSION);
  assert.equal(result.summary.newCount, 1);
  assert.equal(result.summary.existingCount, 3);
  assert.equal(result.newProblems[0].screen, "10-printer-detail");
  assert.equal(result.newProblems[0].size, "320x568-font110");
  assert.equal(result.newProblems[0].category, "clipped");
  assert.equal(result.newProblems[0].summary, "clipped: div.temp-strip");
  assert.match(result.newProblems[0].detail ?? "", /overflowX <= 0/);

  const text = formatTextReport(result);
  assert.match(text, /Status: REGRESSION \(exit 1\)/);
  assert.match(text, /10-printer-detail @ 320x568-font110: clipped: div\.temp-strip/);
  assert.doesNotMatch(text, /Nozzle 220 C/);
});

test("detects resolved problems without failing the verdict", () => {
  const base = [
    makeEntry({
      size: "390x844",
      screen: "12-history",
      overflowX: 12,
      overlapped: ['span.note-sub "Status text" behind a.btn.sec.xs "Open"'],
      covered: ['button.btn.pri "Save" under nav.bnav "Tabs"'],
    }),
  ];
  const candidate = [
    makeEntry({
      size: "390x844",
      screen: "12-history",
      overflowX: 0,
      overlapped: [],
      covered: [],
    }),
  ];

  const result = compareReports(base, candidate);
  assert.equal(result.status, "ok");
  assert.equal(result.exitCode, EXIT_CODES.OK);
  assert.equal(result.summary.newCount, 0);
  assert.equal(result.summary.resolvedCount, 3);
  assert.deepEqual(
    result.resolvedProblems.map((p) => p.category),
    ["covered", "overflowX", "overlapped"],
  );
});

test("detects new and worsened overflowX, keeps reduced non-zero overflowX as existing with detail", () => {
  const base = [
    makeEntry({ screen: "01-login", size: "320x568-font110", overflowX: 0 }),
    makeEntry({ screen: "02-dashboard", size: "320x568-font110", overflowX: 8 }),
    makeEntry({ screen: "03-profile", size: "320x568-font110", overflowX: 14 }),
  ];
  const candidate = [
    makeEntry({ screen: "01-login", size: "320x568-font110", overflowX: 6 }),
    makeEntry({ screen: "02-dashboard", size: "320x568-font110", overflowX: 20 }),
    makeEntry({ screen: "03-profile", size: "320x568-font110", overflowX: 4 }),
  ];

  const result = compareReports(base, candidate);
  assert.equal(result.status, "regression");
  assert.equal(result.summary.newCount, 2);
  assert.equal(result.summary.existingCount, 1);
  assert.equal(result.newProblems[0].summary, "horizontal overflow (+6px)");
  assert.equal(result.newProblems[1].summary, "horizontal overflow worsened (+8px -> +20px)");
  assert.equal(result.existingProblems[0].summary, "horizontal overflow (+4px)");
  assert.match(formatTextReport(result), /03-profile @ 320x568-font110 \[reduced \(\+14px -> \+4px\)\]/);
});

test("tracks multiset counts when a second clipped element shares the same selector", () => {
  const base = [
    makeEntry({
      screen: "02-dashboard",
      size: "320x568-font110",
      clipped: ['div.card "Machine A"'],
    }),
  ];
  const candidate = [
    makeEntry({
      screen: "02-dashboard",
      size: "320x568-font110",
      clipped: ['div.card "Machine A"', 'div.card "Machine B"'],
    }),
  ];

  const result = compareReports(base, candidate);
  assert.equal(result.status, "regression");
  assert.equal(result.summary.existingCount, 1);
  assert.equal(result.summary.newCount, 1);
  assert.equal(result.newProblems[0].summary, "clipped: div.card");
});

test("flags missing or extra screen/size combinations as inconclusive", () => {
  const base = [
    makeEntry({ screen: "01-login", size: "1440x900" }),
    makeEntry({ screen: "02-dashboard", size: "1440x900" }),
  ];
  const resMissing = compareReports(base, [makeEntry({ screen: "01-login", size: "1440x900" })]);
  assert.equal(resMissing.status, "inconclusive");
  assert.equal(resMissing.exitCode, EXIT_CODES.INCONCLUSIVE);
  assert.equal(resMissing.inconclusive[0].code, "MISSING_IN_CANDIDATE");
  assert.equal(resMissing.inconclusive[0].screen, "02-dashboard");

  const resExtra = compareReports(base, [
    ...base,
    makeEntry({ screen: "03-admin", size: "1440x900" }),
  ]);
  assert.equal(resExtra.status, "inconclusive");
  assert.equal(resExtra.exitCode, EXIT_CODES.INCONCLUSIVE);
  assert.equal(resExtra.inconclusive[0].code, "MISSING_IN_BASE");
  assert.equal(resExtra.inconclusive[0].screen, "03-admin");
});

test("flags duplicate (screen, size) keys on either side as inconclusive", () => {
  const duplicated = [
    makeEntry({ screen: "01-login", size: "390x844" }),
    makeEntry({ screen: "01-login", size: "390x844" }),
  ];
  const clean = [makeEntry({ screen: "01-login", size: "390x844" })];

  const dupBase = compareReports(duplicated, clean);
  assert.equal(dupBase.status, "inconclusive");
  assert.equal(dupBase.inconclusive[0].code, "DUPLICATE_KEY");
  assert.equal(dupBase.inconclusive[0].side, "base");

  const dupCand = compareReports(clean, duplicated);
  assert.equal(dupCand.status, "inconclusive");
  assert.equal(dupCand.inconclusive[0].code, "DUPLICATE_KEY");
  assert.equal(dupCand.inconclusive[0].side, "candidate");
});

test("flags malformed structures, sparse arrays, non-finite overflowX, and control chars as inconclusive", () => {
  assert.equal(compareReports({}, [makeEntry()]).status, "inconclusive");
  assert.equal(compareReports([], [makeEntry()]).status, "inconclusive");

  for (const badOverflow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0", null]) {
    assert.equal(compareReports([makeEntry({ overflowX: badOverflow })], [makeEntry()]).status, "inconclusive");
  }
  assert.equal(compareReports([makeEntry({ overflowX: -0 })], [makeEntry({ overflowX: 0 })]).status, "ok");

  const sparse = [];
  sparse.length = 1;
  assert.equal(compareReports([makeEntry({ clipped: sparse })], [makeEntry()]).status, "inconclusive");
  assert.equal(compareReports([makeEntry({ clipped: "not-an-array" })], [makeEntry()]).status, "inconclusive");
  assert.equal(compareReports([makeEntry({ errors: [123] })], [makeEntry()]).status, "inconclusive");

  for (const badKey of ["01-login\nx", "01-login\u0000x", "01-login\u001b[31m", "01-login\u007f", "01-login\u009b31m"]) {
    assert.equal(compareReports([makeEntry({ screen: badKey })], [makeEntry()]).status, "inconclusive");
    assert.equal(compareReports([makeEntry({ size: badKey })], [makeEntry()]).status, "inconclusive");
  }
});

test("CSP comparison ignores bundle hashes and loopback ports while distinguishing directive, resource, and source diffs", () => {
  // Same directive, resource, and bundle stem with different Vite hashes (including hyphen, all-lower, all-upper) and line numbers.
  for (const candBundle of ["index-B1r-3VhJ.js:51:12", "index-qwtzvkpz.js:49", "index-QWTZVKPZ.js:49", "INDEX-B1rJ3VhJ.js:49"]) {
    const sameHash = compareReports(
      [makeEntry({ errors: ["[csp] script-src blocked eval at index-B1rJ3VhJ.js:49"] })],
      [makeEntry({ errors: [`[csp] script-src blocked eval at ${candBundle}`] })],
    );
    assert.equal(sameHash.status, "ok", `Expected ok for ${candBundle}`);
    assert.equal(sameHash.existingProblems[0].summary, "csp: script-src blocked eval at index-<hash>.js");
  }

  // Unknown stems with ordinary 8-letter words must still distinguish distinct resource names.
  const distinctNamedResources = compareReports(
    [makeEntry({ errors: ["[csp] script-src blocked eval at my-app-settings.js:10"] })],
    [makeEntry({ errors: ["[csp] script-src blocked eval at my-app-profiles.js:10"] })],
  );
  assert.equal(distinctNamedResources.status, "regression");
  assert.equal(distinctNamedResources.summary.newCount, 1);
  assert.equal(distinctNamedResources.summary.resolvedCount, 1);

  // Same local asset URL with different ephemeral port and Vite hash matches; different path is detected.
  const sameLocalUrl = compareReports(
    [makeEntry({ errors: ["[csp] script-src blocked http://127.0.0.1:51001/assets/chunk-A1b2C3d4.js at index-B1rJ3VhJ.js:5"] })],
    [makeEntry({ errors: ["[csp] script-src blocked http://127.0.0.1:59999/assets/chunk-Z9y8X7w6.js at index-yAPLqORc.js:8"] })],
  );
  assert.equal(sameLocalUrl.status, "ok");

  const diffLocalUrl = compareReports(
    [makeEntry({ errors: ["[csp] script-src blocked http://127.0.0.1:51001/assets/chunk-A1b2C3d4.js at index-B1rJ3VhJ.js:5"] })],
    [makeEntry({ errors: ["[csp] script-src blocked http://127.0.0.1:59999/assets/other-Z9y8X7w6.js at index-yAPLqORc.js:8"] })],
  );
  assert.equal(diffLocalUrl.status, "regression");
  assert.equal(diffLocalUrl.summary.newCount, 1);
  assert.equal(diffLocalUrl.summary.resolvedCount, 1);

  // Directive, blocked resource, and distinct source file differences are all detected.
  for (const [baseErr, candErr] of [
    [
      "[csp] script-src blocked eval at index-B1rJ3VhJ.js:49",
      "[csp] style-src blocked eval at index-yAPLqORc.js:49",
    ],
    [
      "[csp] script-src blocked eval at index-B1rJ3VhJ.js:49",
      "[csp] script-src blocked inline at index-yAPLqORc.js:49",
    ],
    [
      "[csp] script-src blocked eval at index-B1rJ3VhJ.js:49",
      "[csp] script-src blocked eval at worker-yAPLqORc.js:49",
    ],
    [
      "[csp] script-src blocked eval at index-B1rJ3VhJ.js.map:1",
      "[csp] script-src blocked eval at worker-yAPLqORc.js.map:1",
    ],
  ]) {
    const diff = compareReports(
      [makeEntry({ errors: [baseErr] })],
      [makeEntry({ errors: [candErr] })],
    );
    assert.equal(diff.status, "regression");
    assert.equal(diff.summary.newCount, 1);
    assert.equal(diff.summary.resolvedCount, 1);
  }

  // Empty blockedURI, empty sourceFile, and malformed CSP normalize safely.
  const edgeCsp = compareReports(
    [makeEntry()],
    [
      makeEntry({
        errors: [
          "[csp] script-src blocked  at :0",
          "[csp] malformed secret payload",
        ],
      }),
    ],
  );
  assert.equal(edgeCsp.status, "regression");
  assert.equal(edgeCsp.newProblems[0].summary, "csp: script-src blocked (empty) at (unknown)");
  assert.match(edgeCsp.newProblems[1].summary, /^csp: unparsed#[0-9a-f]{10}$/);
});

test("never leaks fictional private markers from screen, size, URLs, domains, paths, sources, DOM text, or errors in text or JSON (including inconclusive)", () => {
  const markers = [
    "MARKER_SCREEN_JOHN",
    "MARKER_SIZE_IPHONE",
    "private-lab.internal",
    "john-doe-secret-path",
    "secret-query-token-777",
    "MARKER_SOURCE_FILE",
    "MARKER_DOM_NOTE",
    "MARKER_EMAIL_JOHN",
    "MARKER_SESSION_COOKIE",
    "MARKER_UNCAUGHT_BODY",
    "MARKER_CONSOLE_PAYLOAD",
    "MARKER_DUP_SCREEN",
    "MARKER_MISSING_SIZE",
    "private-tag",
    "marcador-privado",
    "marcadorprivado",
    "user-card",
  ];

  // 1. Regression report with fictional markers across all fields (matched + non-technical screen/size/directive/selector).
  const baseMatched = [
    makeEntry({
      screen: "MARKER_SCREEN_JOHN",
      size: "MARKER_SIZE_IPHONE",
    }),
    makeEntry({
      screen: "99-marcador-privado",
      size: "320x568-font110",
    }),
  ];
  const candMatched = [
    makeEntry({
      screen: "MARKER_SCREEN_JOHN",
      size: "MARKER_SIZE_IPHONE",
      clipped: [
        'div.user-card "MARKER_DOM_NOTE"',
        "marcadorprivado",
        "div.marcador-privado",
        'div.marcador-privado "MARKER_DOM_NOTE"',
      ],
      overlapped: ['span.email "MARKER_EMAIL_JOHN" behind button.btn.sec "MARKER_SESSION_COOKIE"'],
      covered: ['button.btn.pri "MARKER_DOM_NOTE" under nothing (outside the viewport)'],
      errors: [
        "[csp] img-src blocked https://user:pass@private-lab.internal/john-doe-secret-path/pic.png?token=secret-query-token-777#frag at MARKER_SOURCE_FILE-B1rJ3VhJ.js:10",
        "[csp] connect-src blocked /john-doe-secret-path/api?k=secret-query-token-777 at <script>MARKER_SOURCE_FILE</script>:12",
        "[csp] marcador-privado blocked eval at index-B1rJ3VhJ.js:49",
        "uncaught: TypeError: MARKER_UNCAUGHT_BODY MARKER_SESSION_COOKIE",
        'MARKER_CONSOLE_PAYLOAD {"cookie":"MARKER_SESSION_COOKIE"}',
      ],
    }),
    makeEntry({
      screen: "99-marcador-privado",
      size: "320x568-font110",
      overflowX: 12,
    }),
  ];

  const regResult = compareReports(baseMatched, candMatched);
  assert.equal(regResult.status, "regression");
  assert.equal(regResult.summary.newCount, 12);
  assert.match(regResult.newProblems[0].screen, /^screen#[0-9a-f]{10}$/);
  assert.ok(
    regResult.newProblems.some((p) => /^csp: directive#[0-9a-f]{10} blocked eval at index-<hash>\.js$/.test(p.summary)),
  );
  assert.ok(
    regResult.newProblems.some((p) => /^clipped: div#[0-9a-f]{10}$/.test(p.summary)),
  );
  assert.ok(
    regResult.newProblems.filter((p) => /^clipped: unparsed#[0-9a-f]{10}$/.test(p.summary)).length === 2,
  );

  // Unknown directives and unknown-class described selectors still compare accurately internally.
  const internalMatch = compareReports(
    [
      makeEntry({
        screen: "99-marcador-privado",
        clipped: ['div.marcador-privado "old text"'],
        errors: ["[csp] marcador-privado blocked eval at index-B1rJ3VhJ.js:49"],
      }),
    ],
    [
      makeEntry({
        screen: "99-marcador-privado",
        clipped: ['div.marcador-privado "new text"'],
        errors: ["[csp] marcador-privado blocked eval at index-qwtzvkpz.js:52"],
      }),
    ],
  );
  assert.equal(internalMatch.status, "ok");
  assert.equal(internalMatch.summary.existingCount, 2);

  // 2. Inconclusive report with fictional markers in missing, duplicate, and invalid-field entries.
  const incResult = compareReports(
    [
      makeEntry({ screen: "MARKER_DUP_SCREEN", size: "MARKER_MISSING_SIZE" }),
      makeEntry({ screen: "MARKER_DUP_SCREEN", size: "MARKER_MISSING_SIZE" }),
      makeEntry({ screen: "MARKER_SCREEN_JOHN", size: "MARKER_SIZE_IPHONE", overflowX: Number.NaN }),
      makeEntry({ screen: "01-login", size: "1440x900-private-tag" }),
    ],
    [makeEntry({ screen: "__proto__", size: "constructor" })],
  );
  assert.equal(incResult.status, "inconclusive");
  assert.ok(incResult.inconclusive.length >= 3);

  const combinedOutput = [
    JSON.stringify(regResult),
    formatTextReport(regResult),
    JSON.stringify(incResult),
    formatTextReport(incResult),
  ].join("\n");

  for (const marker of markers) {
    assert.equal(
      combinedOutput.includes(marker),
      false,
      `Output leaked private marker: ${marker}`,
    );
  }
});

test("file and CLI integration return documented exit codes (0, 1, 2) and valid --json output", () => {
  const base = [makeEntry({ screen: "01-login", size: "320x568-font110" })];
  const candRegression = [
    makeEntry({
      screen: "01-login",
      size: "320x568-font110",
      clipped: ['div.temp-strip "Synthetic"'],
    }),
  ];

  withTempReports(base, base, (basePath, candPath) => {
    const run = spawnSync(process.execPath, [SCRIPT_PATH, basePath, candPath], { encoding: "utf8" });
    assert.equal(run.status, EXIT_CODES.OK);
    assert.match(run.stdout, /Status: NO REGRESSION \(exit 0\)/);
  });

  withTempReports(base, candRegression, (basePath, candPath) => {
    const run = spawnSync(process.execPath, [SCRIPT_PATH, basePath, candPath, "--json"], { encoding: "utf8" });
    assert.equal(run.status, EXIT_CODES.REGRESSION);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.status, "regression");
    assert.equal(parsed.exitCode, EXIT_CODES.REGRESSION);
    assert.equal(parsed.summary.newCount, 1);
  });

  withTempReports("{invalid json", base, (basePath, candPath) => {
    assert.equal(compareReportFiles(basePath, candPath).inconclusive[0].code, "INVALID_JSON");
    const run = spawnSync(process.execPath, [SCRIPT_PATH, basePath, candPath], { encoding: "utf8" });
    assert.equal(run.status, EXIT_CODES.INCONCLUSIVE);
    assert.match(run.stdout, /Status: INCONCLUSIVE \(exit 2\)/);
  });

  withTempReports(undefined, base, (missingPath, candPath, dir) => {
    assert.equal(compareReportFiles(missingPath, candPath).inconclusive[0].code, "FILE_READ_ERROR");
    assert.equal(compareReportFiles(dir, candPath).inconclusive[0].code, "FILE_READ_ERROR");

    const oversizedPath = path.join(dir, "oversized.json");
    fs.writeFileSync(oversizedPath, "");
    fs.truncateSync(oversizedPath, 20 * 1024 * 1024 + 1);
    assert.equal(compareReportFiles(oversizedPath, candPath).inconclusive[0].code, "FILE_TOO_LARGE");
  });

  const helpOut = execFileSync(process.execPath, [SCRIPT_PATH, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /Exit codes:/);

  const badArgs = spawnSync(process.execPath, [SCRIPT_PATH, "--secret-flag-marker"], { encoding: "utf8" });
  assert.equal(badArgs.status, EXIT_CODES.INCONCLUSIVE);
  assert.doesNotMatch(badArgs.stderr, /secret-flag-marker/);
});

test("CLI streams complete --json output substantially larger than 64 KiB over an async pipe", async () => {
  const entryCount = 600;
  const base = [];
  const candidate = [];
  for (let i = 0; i < entryCount; i += 1) {
    const size = `${320 + i}x568`;
    base.push(makeEntry({ screen: "10-printer-detail", size, overflowX: 0 }));
    candidate.push(
      makeEntry({
        screen: "10-printer-detail",
        size,
        overflowX: 0,
        clipped: ['div.temp-strip "Synthetic"'],
      }),
    );
  }

  await withTempReports(base, candidate, async (basePath, candPath) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, basePath, candPath, "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    const exitCode = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });

    const stdout = Buffer.concat(stdoutChunks).toString("utf8");
    const stderr = Buffer.concat(stderrChunks).toString("utf8");
    assert.equal(stderr, "");
    assert.equal(exitCode, EXIT_CODES.REGRESSION);
    assert.ok(
      Buffer.byteLength(stdout, "utf8") > 96 * 1024,
      `Expected > 96 KiB JSON output, got ${Buffer.byteLength(stdout, "utf8")} bytes`,
    );

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, "regression");
    assert.equal(parsed.exitCode, EXIT_CODES.REGRESSION);
    assert.equal(parsed.summary.matchedEntries, entryCount);
    assert.equal(parsed.summary.newCount, entryCount);
    assert.equal(parsed.newProblems.length, entryCount);
    assert.deepEqual(parsed.newProblems.at(-1), {
      screen: "10-printer-detail",
      size: `${320 + entryCount - 1}x568`,
      category: "clipped",
      summary: "clipped: div.temp-strip",
      count: 1,
      detail: "internal clipping with normal page width (overflowX <= 0)",
    });
  });
});
