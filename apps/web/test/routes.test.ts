import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildRoutePath, parseRoute } from "../src/core/routes.js";

/** Splits a link the way the router reads it back from `window.location`. */
function openInBrowser(path: string) {
  const { pathname, search } = new URL(path, "http://hub.invalid");
  return parseRoute(pathname, search);
}

describe("SPA routes", () => {
  const printerId = "Máquina 1+2 & 50%";

  it("keeps a printer id with reserved characters in the details link", () => {
    const path = buildRoutePath({ name: "printer-detail", printerId });
    assert.equal(path, "/printers/M%C3%A1quina%201%2B2%20%26%2050%25");
    assert.deepEqual(openInBrowser(path), { name: "printer-detail", printerId });
  });

  it("keeps a printer id with reserved characters in the upload link", () => {
    const path = buildRoutePath({ name: "upload", preselectPrinterId: printerId });
    assert.equal(path, "/upload?printer=M%C3%A1quina%201%2B2%20%26%2050%25");
    assert.deepEqual(openInBrowser(path), { name: "upload", preselectPrinterId: printerId });
  });

  for (const [problem, path] of [
    ["a lone percent sign", "/printers/50%"],
    ["an incomplete UTF-8 sequence", "/printers/M%C3quina"],
    ["an extra segment", "/printers/mock-k1-max/jobs"],
  ] as const) {
    it(`opens the dashboard for a details link with ${problem}`, () => {
      assert.deepEqual(openInBrowser(path), { name: "dashboard" });
    });
  }

  for (const path of [
    "/upload",
    "/upload?printer",
    "/upload?printer=",
    "/upload?printer=%20%20",
    "/upload?printer=+",
  ]) {
    it(`opens ${path} without a preselected printer`, () => {
      assert.deepEqual(openInBrowser(path), { name: "upload" });
    });
  }
});
