import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import {
  analyzeGcodeStream,
  validateGcodeForPrinter,
  type PrinterValidationProfile,
} from "../dist/index.js";

const K1_MAX_PROFILE: PrinterValidationProfile = {
  model: "Creality K1 Max",
  bedX: 300,
  bedY: 300,
  bedZ: 300,
  maxNozzleTemp: 300,
  maxBedTemp: 100,
};

const ENDER3_V2_PROFILE: PrinterValidationProfile = {
  model: "Creality Ender-3 V2",
  bedX: 220,
  bedY: 220,
  bedZ: 250,
  maxNozzleTemp: 250,
  maxBedTemp: 100,
};

function wrapGcode(
  bodyLines: string[],
  model = "Creality Ender-3 V2",
): string {
  return [
    `; printer_model = ${model}`,
    "G28",
    "G90",
    ...bodyLines,
    "G1 X20 Y20 Z0.2 E1.0 F1800",
    "M104 S0",
    "M140 S0",
    "M84",
    "",
  ].join("\n");
}

function dangerousCommandNames(
  result: ReturnType<typeof validateGcodeForPrinter>,
): string[] {
  return result.errors
    .filter((e) => e.code === "GCODE_DANGEROUS_COMMAND")
    .map((e) => String(e.params?.["command"] ?? ""));
}

/** Deterministic PRNG (Mulberry32) so fuzz/property tests are 100% reproducible. */
function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("@lapin/gcode Lote 1 regression & strict grammar checks", () => {
  it("blocks Klipper leading-junk command bypasses (.M109 S500, #G1 X999, 1 M112) and N-prefixed junk as MALFORMED_GCODE_COMMAND", async () => {
    const cases = [
      ".M109 S500",
      "#G1 X999 Y10 Z0.2",
      "1 M112",
      "99 G1 X999",
      "%M104 S500",
      "*M104 S500",
      "$M112",
      "N10 .M109 S500",
      "N10 #G1 X999",
      "N10 1 M112",
    ];

    for (const badLine of cases) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([badLine], "Creality K1 Max")]),
      );
      const result = validateGcodeForPrinter(analysis, K1_MAX_PROFILE);
      assert.equal(result.ok, false, `expected "${badLine}" to be rejected`);
      assert.ok(
        dangerousCommandNames(result).includes("MALFORMED_GCODE_COMMAND"),
        `expected "${badLine}" to flag MALFORMED_GCODE_COMMAND, got: ${JSON.stringify(result.errors)}`,
      );
    }
  });

  it("blocks Marlin strtoul signed/malformed command tokens (M+104, G+1, G-0, M.109, M +104)", async () => {
    const cases = [
      "M+104 S500",
      "G+1 X999",
      "G-0 X999",
      "M.109 S500",
      "M +104 S500",
      "G -0 X999",
      "M10(x)9 S450",
      "M109 S4(x)50",
      "M109 S4(x)e2",
    ];

    for (const badLine of cases) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([badLine])]),
      );
      const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
      assert.equal(result.ok, false, `expected "${badLine}" to be rejected`);
      assert.ok(
        dangerousCommandNames(result).includes("MALFORMED_GCODE_COMMAND"),
        `expected "${badLine}" to flag MALFORMED_GCODE_COMMAND, got: ${JSON.stringify(result.errors)}`,
      );
    }
  });

  it("blocks invalid decimal subcodes (G90.9, G92.9, G28.9, G91.1, M82.1, M83.1) and refuses to mutate kinematic state on them", async () => {
    // G90.9 must NOT switch back from G91 relative mode into absolute mode
    const g90DecimalBypass = wrapGcode([
      "G91",
      "G1 X150 Y10 Z0.2",
      "G90.9",
      "G1 X150",
      "G90",
    ]);
    const aG90 = await analyzeGcodeStream(Readable.from([g90DecimalBypass]));
    const rG90 = validateGcodeForPrinter(aG90, ENDER3_V2_PROFILE);
    assert.equal(rG90.ok, false);
    assert.ok(dangerousCommandNames(rG90).includes("MALFORMED_GCODE_COMMAND"));
    assert.equal(aG90.metadata.bounds.maxX, 300);
    assert.ok(rG90.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    // G28.9 must NOT clear G92 offsets
    const g28DecimalBypass = wrapGcode([
      "G1 X200 Y10 Z0.2",
      "G92 X0",
      "G28.9",
      "G1 X200",
    ]);
    const aG28 = await analyzeGcodeStream(Readable.from([g28DecimalBypass]));
    const rG28 = validateGcodeForPrinter(aG28, ENDER3_V2_PROFILE);
    assert.equal(rG28.ok, false);
    assert.ok(dangerousCommandNames(rG28).includes("MALFORMED_GCODE_COMMAND"));
    assert.equal(aG28.metadata.bounds.maxX, 400);
    assert.ok(rG28.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    // G92.9, G91.1, M82.1, M83.1, and trailing-dot/glued command suffixes must all be blocked
    for (const badSubcode of [
      "G92.9 X0",
      "G91.1",
      "M82.1",
      "M83.1",
      "G90.0",
      "G90.",
      "G28.",
      "G92.",
      "G90+1",
      "G90_FAKE",
      "G28_FAKE",
      "G90FAKE",
      "G1.5 X10 Y10",
    ]) {
      const a = await analyzeGcodeStream(
        Readable.from([wrapGcode([badSubcode])]),
      );
      const r = validateGcodeForPrinter(a, ENDER3_V2_PROFILE);
      assert.equal(r.ok, false, `expected "${badSubcode}" to be rejected`);
      assert.ok(
        dangerousCommandNames(r).includes("MALFORMED_GCODE_COMMAND"),
        `expected "${badSubcode}" to flag MALFORMED_GCODE_COMMAND`,
      );
    }

    // M84.9 must NOT count as a valid end command (must fail both MALFORMED and TRUNCATED)
    const fakeEnd = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "G1 X20 Y20 Z0.2 E1.0",
      "M84.9",
      "",
    ].join("\n");
    const aFakeEnd = await analyzeGcodeStream(Readable.from([fakeEnd]));
    const rFakeEnd = validateGcodeForPrinter(aFakeEnd, ENDER3_V2_PROFILE);
    assert.equal(rFakeEnd.ok, false);
    assert.ok(rFakeEnd.errors.some((e) => e.code === "GCODE_TRUNCATED"));
    assert.ok(
      dangerousCommandNames(rFakeEnd).includes("MALFORMED_GCODE_COMMAND"),
    );
  });

  it("blocks G53..G59, M301, M304, M149, M0, M1, M25, M125, and M600 in DANGEROUS_STANDARD_COMMANDS", async () => {
    const expectedBlocked: Array<[string, string]> = [
      ["G53 G1 X999", "G53"],
      ["G54", "G54"],
      ["G55", "G55"],
      ["G56", "G56"],
      ["G57", "G57"],
      ["G58", "G58"],
      ["G59", "G59"],
      ["G59.3", "G59"],
      ["M301 P20 I1 D100", "M301"],
      ["M304 P50 I10 D200", "M304"],
      ["M149 K", "M149"],
      ["M149 F", "M149"],
      ["M0", "M0"],
      ["M000", "M0"],
      ["M1", "M1"],
      ["M25", "M25"],
      ["M125", "M125"],
      ["M600", "M600"],
      ["M0600 X10 Y10", "M600"],
    ];

    for (const [line, expectedCmd] of expectedBlocked) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([line])]),
      );
      const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
      assert.equal(result.ok, false, `expected "${line}" to be rejected`);
      assert.ok(
        dangerousCommandNames(result).includes(expectedCmd),
        `expected "${line}" to block "${expectedCmd}", got: ${JSON.stringify(result.errors)}`,
      );
    }
  });

  it("blocks Marlin strtof scientific notation (M109 S4e2, G1 X3e2, etc.) and hex floats as MALFORMED_GCODE_NUMBER", async () => {
    const cases = [
      "M109 S4e2",
      "M104 S3.5E+2",
      "M140 S1.5e2",
      "M190 R1200e-1",
      "M109 S.4e3",
      "M109 S4.e2",
      "G1 X3e2 Y10 Z0.2",
      "G1 X3E+2 Y10 Z0.2",
      "G0 Y2.5e2",
      "G1 X10Y20E1.5",
      "M109 S0x190",
      "M109 S0x1p9",
      "G1 Y0x190",
      "SET_HEATER_TEMPERATURE HEATER=extruder TARGET=2e2",
      "START_PRINT EXTRUDER_TEMP=2.2e2 BED_TEMP=60",
    ];

    for (const badLine of cases) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([badLine])]),
      );
      const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
      assert.equal(result.ok, false, `expected "${badLine}" to be rejected`);
      assert.ok(
        dangerousCommandNames(result).includes("MALFORMED_GCODE_NUMBER"),
        `expected "${badLine}" to flag MALFORMED_GCODE_NUMBER, got: ${JSON.stringify(result.errors)}`,
      );
    }
  });

  it("allows K1 Max M141 with 0 <= S <= 70 (and R <= 70) while blocking M141 > 70, M141 < 0, M191 > 0, and unknown SET_HEATER_TEMPERATURE", async () => {
    for (const allowedLine of [
      "M141 S0",
      "M141 S35",
      "M141 S60",
      "M141 S70",
      "M141 S60 R60",
      "M191 S0",
    ]) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([allowedLine], "Creality K1 Max")]),
      );
      const result = validateGcodeForPrinter(analysis, K1_MAX_PROFILE);
      assert.equal(
        result.ok,
        true,
        `expected "${allowedLine}" to pass on K1 Max, got: ${JSON.stringify(result.errors)}`,
      );
    }

    const blockedCases: Array<[string, string]> = [
      ["M141 S70.1", "M141"],
      ["M141 S71", "M141"],
      ["M141 S80", "M141"],
      ["M141 S35 R75", "M141"],
      ["M141 S-5", "M141"],
      ["M141 S35 S85", "M141"],
      ["M191 S35", "M191"],
      ["M191 S60", "M191"],
      ["M191 R40", "M191"],
      ["SET_HEATER_TEMPERATURE HEATER=chamber_heater TARGET=50", "SET_HEATER_TEMPERATURE"],
      ["SET_HEATER_TEMPERATURE HEATER=heater_generic TARGET=40", "SET_HEATER_TEMPERATURE"],
    ];

    for (const [blockedLine, expectedCmd] of blockedCases) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([blockedLine], "Creality K1 Max")]),
      );
      const result = validateGcodeForPrinter(analysis, K1_MAX_PROFILE);
      assert.equal(result.ok, false, `expected "${blockedLine}" to be blocked`);
      assert.ok(
        dangerousCommandNames(result).includes(expectedCmd),
        `expected "${blockedLine}" to block "${expectedCmd}", got: ${JSON.stringify(result.errors)}`,
      );
    }
  });

  it("rejects block-delete '/' consistently while still flagging thermal, bounds, dangerous, and kinematic violations behind '/'", async () => {
    // Block-delete '/' is unsupported by both Klipper and Marlin/serial-daemon -> rejected fail-closed
    const slashLine = wrapGcode(["/G1 X50 Y50 Z0.2"], "Creality K1 Max");
    const aSlash = await analyzeGcodeStream(Readable.from([slashLine]));
    const rSlash = validateGcodeForPrinter(aSlash, K1_MAX_PROFILE);
    assert.equal(rSlash.ok, false);
    assert.ok(dangerousCommandNames(rSlash).includes("MALFORMED_GCODE_COMMAND"));

    // Malicious commands behind '/' MUST still be blocked
    const maliciousSlashCases = [
      ["/M109 S500"],
      ["/G1 X999 Y10 Z0.2"],
      ["/M112"],
      ["/.M109 S500"],
      ["//G1 X999"],
      ["/#G1 X999"],
      ["/1 M112"],
      // Kinematic desync: if parser cleared offset on /G28, real Marlin/Klipper would crash at X=400
      ["G1 X200 Y10 Z0.2", "G92 X0", "/G28", "G1 X200"],
      // Reverse kinematic desync: if block-delete is off, /G91 accumulates X=300
      ["/G91", "G1 X150 Y10 Z0.2", "G1 X150"],
    ];

    for (const lines of maliciousSlashCases) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode(lines)]),
      );
      const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
      assert.equal(
        result.ok,
        false,
        `expected slash payload ${JSON.stringify(lines)} to be rejected`,
      );
    }
  });

  it("blocks ASCII control characters in command lines while preserving tabs", async () => {
    const withTab = wrapGcode(["\tG1\tX30\tY30\tZ0.2"]);
    const aTab = await analyzeGcodeStream(Readable.from([withTab]));
    assert.equal(validateGcodeForPrinter(aTab, ENDER3_V2_PROFILE).ok, true);

    const controlCodes = [
      0x01, 0x02, 0x07, 0x08, 0x0b, 0x0c, 0x0e, 0x1b, 0x1f, 0x7f,
    ];
    for (const code of controlCodes) {
      const ch = String.fromCharCode(code);
      for (const variant of [
        `${ch}M104 S200`,
        `G1${ch} X20 Y20`,
        `G1 X20 Y20${ch}`,
      ]) {
        const analysis = await analyzeGcodeStream(
          Readable.from([wrapGcode([variant])]),
        );
        const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
        assert.equal(
          result.ok,
          false,
          `expected control byte 0x${code.toString(16)} to be rejected`,
        );
      }
    }
  });
});

describe("@lapin/gcode fuzz & property-based grammar suite", () => {
  it("property: every non-[A-Za-z_/] leading prefix before any command is rejected (150 seeded samples)", async () => {
    const rand = createPrng(0x51a7f001);
    const junkChars = [
      ".",
      "#",
      "0",
      "1",
      "9",
      "+",
      "-",
      "*",
      "!",
      "@",
      "$",
      "%",
      "^",
      "&",
      "=",
      "?",
      ":",
      ",",
      "~",
      "`",
      "\\",
      "|",
      "<",
      ">",
      "[",
      "]",
      "{",
      "}",
      '"',
      "'",
    ];
    const payloads = [
      "M109 S500",
      "G1 X999 Y10 Z0.2",
      "M112",
      "M104 S200",
      "G1 X10 Y10",
    ];

    for (let i = 0; i < 150; i += 1) {
      const prefixLen = 1 + Math.floor(rand() * 3);
      let prefix = "";
      for (let j = 0; j < prefixLen; j += 1) {
        prefix += junkChars[Math.floor(rand() * junkChars.length)]!;
      }
      const sep = rand() < 0.5 ? "" : " ";
      const linePrefix = rand() < 0.3 ? `N${Math.floor(rand() * 999)} ` : "";
      const payload = payloads[Math.floor(rand() * payloads.length)]!;
      const line = `${linePrefix}${prefix}${sep}${payload}`;

      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([line], "Creality K1 Max")]),
      );
      const result = validateGcodeForPrinter(analysis, K1_MAX_PROFILE);
      assert.equal(result.ok, false, `fuzz prefix "${line}" should be blocked`);
      assert.ok(
        dangerousCommandNames(result).includes("MALFORMED_GCODE_COMMAND"),
        `fuzz prefix "${line}" should report MALFORMED_GCODE_COMMAND`,
      );
    }
  });

  it("property: every scientific-notation numeric parameter on standard commands is rejected (150 seeded samples)", async () => {
    const rand = createPrng(0x51a7f002);
    const cmds = [
      { cmd: "M104", param: "S" },
      { cmd: "M109", param: "S" },
      { cmd: "M109", param: "R" },
      { cmd: "M140", param: "S" },
      { cmd: "M190", param: "S" },
      { cmd: "G0", param: "X" },
      { cmd: "G1", param: "X" },
      { cmd: "G1", param: "Y" },
      { cmd: "G1", param: "Z" },
      { cmd: "G2", param: "I" },
    ];
    const mantissas = ["1", "3", "4.2", ".5", "4.", "0.04", "12.34"];
    const expLetters = ["e", "E"];
    const signs = ["", "+", "-"];

    for (let i = 0; i < 150; i += 1) {
      const target = cmds[Math.floor(rand() * cmds.length)]!;
      const mantissa = mantissas[Math.floor(rand() * mantissas.length)]!;
      const e = expLetters[Math.floor(rand() * expLetters.length)]!;
      const sign = signs[Math.floor(rand() * signs.length)]!;
      const exp = String(Math.floor(rand() * 12));
      const space = rand() < 0.3 ? " " : "";
      const line = `${target.cmd} ${target.param}${space}${mantissa}${e}${sign}${exp}`;

      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([line])]),
      );
      const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
      assert.equal(result.ok, false, `fuzz sci "${line}" should be blocked`);
      assert.ok(
        dangerousCommandNames(result).includes("MALFORMED_GCODE_NUMBER"),
        `fuzz sci "${line}" should report MALFORMED_GCODE_NUMBER`,
      );
    }
  });

  it("property: every decimal subcode on kinematic commands is rejected without corrupting bounds (60 seeded samples)", async () => {
    const rand = createPrng(0x51a7f003);
    const kinematicCmds = ["G90", "G91", "G92", "G28", "M82", "M83"];

    for (let i = 0; i < 60; i += 1) {
      const base = kinematicCmds[Math.floor(rand() * kinematicCmds.length)]!;
      const frac = String(Math.floor(rand() * 999));
      const leadingZeros = rand() < 0.3 ? "0" : "";
      const letter = base[0]!;
      const num = base.slice(1);
      const line = `${letter}${leadingZeros}${num}.${frac}`;

      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([line])]),
      );
      const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
      assert.equal(
        result.ok,
        false,
        `fuzz subcode "${line}" should be blocked`,
      );
      assert.ok(
        dangerousCommandNames(result).includes("MALFORMED_GCODE_COMMAND"),
        `fuzz subcode "${line}" should report MALFORMED_GCODE_COMMAND`,
      );
    }
  });

  it("property: generated clean random G-code programs pass without false positives (100 seeded programs)", async () => {
    const rand = createPrng(0x51a7f004);

    for (let i = 0; i < 100; i += 1) {
      const isK1 = i % 2 === 0;
      const profile = isK1 ? K1_MAX_PROFILE : ENDER3_V2_PROFILE;
      const lines: string[] = [
        `; printer_model = ${profile.model}`,
        "G28",
        "G90",
        rand() < 0.5 ? "M82" : "M83",
        `M140 S${Math.floor(rand() * 80)}`,
        `M104 S${180 + Math.floor(rand() * 50)}`,
      ];

      if (isK1) {
        lines.push(`M141 S${Math.floor(rand() * 71)}`);
        lines.push(
          `EXCLUDE_OBJECT_DEFINE NAME=Part_${i}e2.stl CENTER=100,100 POLYGON=[[90,90],[110,90],[110,110],[90,110]]`,
        );
      } else {
        lines.push(`M486 APart_${i}e2.stl`);
        lines.push(`M117 Printing Part_${i}e2 (50%)`);
      }

      const moveCount = 5 + Math.floor(rand() * 10);
      let e = 0;
      for (let m = 0; m < moveCount; m += 1) {
        const x = (rand() * (profile.bedX - 10) + 5).toFixed(2);
        const y = (rand() * (profile.bedY - 10) + 5).toFixed(2);
        const z = (0.2 + m * 0.2).toFixed(2);
        e += 0.5;
        const prefix = rand() < 0.2 ? `N${m + 1} ` : "";
        lines.push(`${prefix}G1 X${x} Y${y} Z${z} E${e.toFixed(2)} F1800`);
      }

      lines.push("M104 S0", "M140 S0", "M84", "");
      const analysis = await analyzeGcodeStream(
        Readable.from([lines.join("\n")]),
      );
      const result = validateGcodeForPrinter(analysis, profile);
      assert.equal(
        result.ok,
        true,
        `clean generated program #${i} failed: ${JSON.stringify(result.errors)}`,
      );
    }
  });

  it("fuzz: chaotic random lines never crash or throw unhandled exceptions (300 seeded inputs)", async () => {
    const rand = createPrng(0x51a7f005);
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .+-*/#;()'\"\\_=@$%!?:\t";

    const lines: string[] = ["; printer_model = Creality K1 Max"];
    for (let i = 0; i < 300; i += 1) {
      const len = Math.floor(rand() * 64);
      let line = "";
      for (let j = 0; j < len; j += 1) {
        line += alphabet[Math.floor(rand() * alphabet.length)]!;
      }
      lines.push(line);
    }
    lines.push("G1 X10 Y10 Z0.2", "M84", "");

    const analysis = await analyzeGcodeStream(
      Readable.from([lines.join("\n")]),
    );
    const result = validateGcodeForPrinter(analysis, K1_MAX_PROFILE);
    assert.equal(typeof result.ok, "boolean");
    assert.equal(result.ok, false);
  });
});

describe("@lapin/gcode Lote A2 regressions (I01 uint16 opcode bounds, R07 duplicate move axes)", () => {
  it("I01: accepts valid uint16 boundary opcode 65535 and rejects opcodes > 65535 or overflowing integers", async () => {
    for (const validBoundary of ["G65535", "M65535", "T65535", "G000065535"]) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([validBoundary])]),
      );
      const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
      assert.equal(
        result.ok,
        true,
        `expected uint16 upper boundary "${validBoundary}" to be allowed, got: ${JSON.stringify(result.errors)}`,
      );
    }

    const overflowCases = [
      "G65536",
      "G65537 X221",
      "G 65537 X221",
      "G000065536",
      "G131073 X221", // 2*65536 + 1 -> wraps to G1
      "M65640 S400", // 65536 + 104 -> wraps to M104
      "M65645 S400", // 65536 + 109 -> wraps to M109
      "M65646 N0", // 65536 + 110 -> wraps to M110
      "M65648", // 65536 + 112 -> wraps to M112
      "M65654 ok", // 65536 + 118 -> wraps to M118
      "M65691 S0", // 65536 + 155 -> wraps to M155
      "M65747 S0", // 65536 + 211 -> wraps to M211
      "T65536",
      "G999999999999999999999999999999 X10",
      "M18446744073709551720 S400",
      "/G65537 X221",
      "(G65537 X221)",
    ];

    for (const badLine of overflowCases) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([badLine])]),
      );
      const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
      assert.equal(result.ok, false, `expected "${badLine}" to be rejected`);
      assert.ok(
        dangerousCommandNames(result).includes("MALFORMED_GCODE_COMMAND"),
        `expected "${badLine}" to flag MALFORMED_GCODE_COMMAND, got: ${JSON.stringify(result.errors)}`,
      );
    }
  });

  it("R07: rejects duplicate axis/arc parameters (X, Y, Z, I, J, R) on G0/G1/G2/G3 as MALFORMED_GCODE_COMMAND", async () => {
    // Classic Marlin FASTER_GCODE_PARSER divergence: first-wins vs last-wins in G91
    const r07Relative = wrapGcode([
      "G1 X100 Y100 Z10",
      "G91",
      "G1 X100 X-100",
      "G90",
    ]);
    const aRel = await analyzeGcodeStream(Readable.from([r07Relative]));
    const rRel = validateGcodeForPrinter(aRel, ENDER3_V2_PROFILE);
    assert.equal(rRel.ok, false, "G91 + G1 X100 X-100 must be rejected");
    assert.ok(
      dangerousCommandNames(rRel).includes("MALFORMED_GCODE_COMMAND"),
      `expected MALFORMED_GCODE_COMMAND, got: ${JSON.stringify(rRel.errors)}`,
    );

    const dupCases = [
      "G0 X10 X20",
      "G1 X10 X20",
      "G1 Y10 Y20",
      "G1 Z1 Z2",
      "G1 X10Y20X30",
      "G2 X20 Y20 I5 I10 J0",
      "G3 X20 Y20 I5 J1 J2",
      "G2 X20 Y20 R10 R15",
      "G3 X20 Y20 X25 R10",
      // Valueless / truncated axis tokens that Marlin FASTER_GCODE_PARSER/strtof diverge on
      "G1 X X-100",
      "G1 X.",
      "G1 X-",
      "G1 X--100",
      "G1 X10.20.30",
      "G1 X100-50",
      // Duplicate or malformed axis params on G92
      "G92 X0 X200",
      "G92 Y0 Y100",
      "G92 Z0 Z50",
      "G92 X.",
      // Bare G92 (Marlin 2.x no-op vs Klipper XYZE reset differential)
      "G92",
    ];

    for (const badMove of dupCases) {
      const analysis = await analyzeGcodeStream(
        Readable.from([wrapGcode([badMove])]),
      );
      const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
      assert.equal(result.ok, false, `expected "${badMove}" to be rejected`);
      assert.ok(
        dangerousCommandNames(result).includes("MALFORMED_GCODE_COMMAND"),
        `expected "${badMove}" to flag MALFORMED_GCODE_COMMAND, got: ${JSON.stringify(result.errors)}`,
      );
    }

    // Specific parser-differential bypass proof: G92 X-50 -> bare G92 -> G1 X120 (Marlin keeps +150 -> X=270mm)
    const bareG92Bypass = wrapGcode([
      "G1 X100 Y10 Z0.2 E1.0",
      "G92 X-50",
      "G92",
      "G1 X120",
    ]);
    const aBareBypass = await analyzeGcodeStream(Readable.from([bareG92Bypass]));
    const rBareBypass = validateGcodeForPrinter(aBareBypass, ENDER3_V2_PROFILE);
    assert.equal(rBareBypass.ok, false);
    assert.ok(dangerousCommandNames(rBareBypass).includes("MALFORMED_GCODE_COMMAND"));

    // Specific parser-differential bypass proof: G1 X200 -> G92 X0 X200 -> G1 X200
    const dupG92Bypass = wrapGcode([
      "G1 X200 Y10 Z0.2",
      "G92 X0 X200",
      "G1 X200",
    ]);
    const aDupG92 = await analyzeGcodeStream(Readable.from([dupG92Bypass]));
    const rDupG92 = validateGcodeForPrinter(aDupG92, ENDER3_V2_PROFILE);
    assert.equal(rDupG92.ok, false);
    assert.ok(dangerousCommandNames(rDupG92).includes("MALFORMED_GCODE_COMMAND"));
  });

  it("Lote A5 (protocol.ts:154 parity): rejects block-delete '/' and inline '(...)' comments outside M117/M486/EXCLUDE_OBJECT", async () => {
    const rejectedLines = [
      "G1 X31 (move)",
      "/G1 X31",
      "N1 /G1 X31",
      "(standalone comment)",
      "M104 S200 (preheat)",
      "M486 S0 (bad) APart.stl",
    ];
    for (const line of rejectedLines) {
      for (const profile of [ENDER3_V2_PROFILE, K1_MAX_PROFILE]) {
        const analysis = await analyzeGcodeStream(
          Readable.from([wrapGcode([line], profile.model)]),
        );
        const result = validateGcodeForPrinter(analysis, profile);
        assert.equal(
          result.ok,
          false,
          `expected "${line}" to be rejected for ${profile.model}`,
        );
        assert.ok(
          dangerousCommandNames(result).includes("MALFORMED_GCODE_COMMAND"),
          `expected "${line}" to report MALFORMED_GCODE_COMMAND, got: ${JSON.stringify(result.errors)}`,
        );
      }
    }

    // Semicolon comments and legitimate M117/M486/EXCLUDE_OBJECT parens MUST remain allowed
    const allowedMarlin = wrapGcode(
      [
        "G1 X31 Y20 Z0.2 ; (move)",
        "M117 Printing Part (1/2)",
        "M486 APart_(1).stl",
      ],
      ENDER3_V2_PROFILE.model,
    );
    const aMarlin = await analyzeGcodeStream(Readable.from([allowedMarlin]));
    const rMarlin = validateGcodeForPrinter(aMarlin, ENDER3_V2_PROFILE);
    assert.equal(
      rMarlin.ok,
      true,
      `Legitimate Marlin lines must pass: ${JSON.stringify(rMarlin.errors)}`,
    );
  });
});
