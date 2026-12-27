import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatDuration, formatFileSize } from "../src/core/formatters.js";

describe("formatDuration", () => {
  it("shows zero as a duration and a missing value as a dash", () => {
    assert.equal(formatDuration(0), "0 s");
    assert.equal(formatDuration(undefined), "—");
  });

  for (const seconds of [-1, Number.NaN, Infinity, -Infinity]) {
    it(`shows a dash for ${seconds}`, () => {
      assert.equal(formatDuration(seconds), "—");
    });
  }

  for (const [seconds, expected] of [
    [59.4, "59 s"],
    [59.5, "1 min"],
    [60, "1 min"],
    [3599.4, "59 min"],
    [3599.5, "1 h"],
    [3600, "1 h"],
    [3659.4, "1 h"],
    [3659.5, "1 h 01 min"],
  ] as const) {
    it(`shows ${seconds} seconds as ${expected}`, () => {
      assert.equal(formatDuration(seconds), expected);
    });
  }
});

describe("formatFileSize", () => {
  for (const bytes of [0, -1, Number.NaN, Infinity, -Infinity]) {
    it(`shows 0 B for ${bytes}`, () => {
      assert.equal(formatFileSize(bytes), "0 B");
    });
  }

  for (const [bytes, expected] of [
    [1023, "1023 B"],
    [1024, "1,0 KB"],
    // The last size that one decimal place still keeps below 1024 KB.
    [1_048_524, "1023,9 KB"],
    [1_048_576, "1,0 MB"],
    [2_621_440, "2,5 MB"],
  ] as const) {
    it(`shows ${bytes} bytes as ${expected}`, () => {
      assert.equal(formatFileSize(bytes), expected);
    });
  }
});
