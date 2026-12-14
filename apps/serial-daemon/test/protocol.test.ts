import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { analyzeGcodeStream, validateGcodeForPrinter } from "@lapin/gcode";
import {
  assertValidMarlinDevicePath,
  buildSafeCancelMacro,
  buildSafePauseMacro,
  buildSafeResumeMacro,
  computeMarlinChecksum,
  formatMarlinFrame,
  parseMarlinResponse,
  RealSerialPortTransport,
  SerialDaemonConfigSchema,
  stripAndCleanGcodeLine,
  type SerialPortLike,
} from "../dist/index.js";

describe("Marlin protocol engine", () => {
  it("strips comments, tape markers, blank lines, and pre-existing line numbers/checksums", () => {
    assert.equal(stripAndCleanGcodeLine("; full comment"), null);
    assert.equal(stripAndCleanGcodeLine("   \t  "), null);
    assert.equal(stripAndCleanGcodeLine("%"), null);
    assert.equal(stripAndCleanGcodeLine("G1 X10 Y20 ; move"), "G1 X10 Y20");
    assert.equal(stripAndCleanGcodeLine("N14 G28*42 ; pre-numbered"), "G28");
  });

  it("rejects NUL bytes, bare CR, control characters, blocked serial commands, and checksum delimiter injection while sanitizing M117", () => {
    assert.throws(() => stripAndCleanGcodeLine("G1 X10\0Y20"), /NUL/);
    assert.throws(() => stripAndCleanGcodeLine("; ok\rM104 S400"), /CR\/LF/);
    assert.throws(() => stripAndCleanGcodeLine("G1 X10\x07"), /control/);
    assert.throws(() => stripAndCleanGcodeLine("G1 X10*bad"), /delimiter/);
    assert.throws(() => stripAndCleanGcodeLine("M118 ok"), /blocked/);
    assert.throws(() => stripAndCleanGcodeLine("M0118.1 ok"), /blocked/);
    assert.throws(() => stripAndCleanGcodeLine("N1M118E1 ok"), /blocked/);
    assert.throws(() => stripAndCleanGcodeLine("M0110.1 N0"), /blocked/);
    assert.throws(() => stripAndCleanGcodeLine("M110N0"), /blocked/);
    assert.throws(() => stripAndCleanGcodeLine("M0155.1 S0"), /blocked/);
    assert.throws(() => stripAndCleanGcodeLine("M155S0"), /blocked/);
    assert.throws(() => stripAndCleanGcodeLine("N 1 M118 ok"), /malformed line-number/);
    assert.throws(() => stripAndCleanGcodeLine("N-1 M104 S500"), /malformed line-number/);
    assert.throws(() => stripAndCleanGcodeLine("N1 N2 M118 ok"), /malformed line-number/);
    assert.equal(stripAndCleanGcodeLine("M117 *Layer 1*"), "M117 Layer 1");
  });

  it("normalizes zero-padded M117 before cleaning and truncating LCD text", () => {
    assert.equal(stripAndCleanGcodeLine("M0117 *Layer (1/2)*"), "M117 Layer (1/2)");
    assert.equal(stripAndCleanGcodeLine("m00117"), "M117");
    const text = "é".repeat(33);
    const cleaned = stripAndCleanGcodeLine("M000000000117 " + text + " (12/100)");
    assert.equal(cleaned, "M117 " + text);
    assert.doesNotThrow(() => formatMarlinFrame(9999999, cleaned!));
    assert.throws(() => stripAndCleanGcodeLine("M01170 *Layer*"));
    assert.throws(() => stripAndCleanGcodeLine("M0117 Layer ("));
  });

  it("rejects scientific notation and hex floats in numeric args while allowing M117/M486 names, ignores EXCLUDE_OBJECT_*, truncates long M117, and enforces Marlin 95B frame cap", () => {
    // Defense-in-depth against Marlin C++ strtof scientific/hex float parsing (C1-2)
    assert.throws(() => stripAndCleanGcodeLine("M109 S4e2"), /scientific|number/i);
    assert.throws(() => stripAndCleanGcodeLine("G1 X3e2 Y10"), /scientific|number/i);
    assert.throws(() => stripAndCleanGcodeLine("G1 X1.5E+2"), /scientific|number/i);
    assert.throws(() => stripAndCleanGcodeLine("G1 X1e-2"), /scientific|number/i);
    assert.throws(() => stripAndCleanGcodeLine("M104 S.5e3"), /scientific|number/i);
    assert.throws(() => stripAndCleanGcodeLine("M109 S0x1f4"), /hex|number/i);
    assert.throws(() => stripAndCleanGcodeLine("G1 X10E5"), /scientific|number/i);
    assert.throws(() => stripAndCleanGcodeLine("M486 S1e2"), /scientific|number/i);

    // Legitimate slicer lines must NOT be falsely rejected
    assert.equal(
      stripAndCleanGcodeLine("G1 X10.0 Y20.0 E2.5 F1800"),
      "G1 X10.0 Y20.0 E2.5 F1800",
    );
    assert.equal(
      stripAndCleanGcodeLine("M117 Printing Clip_v2e1 (1/2)"),
      "M117 Printing Clip_v2e1 (1/2)",
    );
    assert.equal(
      stripAndCleanGcodeLine("M486 AClip_v2e1.stl"),
      "M486 AClip_v2e1.stl",
    );

    // OrcaSlicer/Klipper EXCLUDE_OBJECT_* lines are unsupported by Marlin and often > 95B: ignore cleanly
    assert.equal(
      stripAndCleanGcodeLine(
        "EXCLUDE_OBJECT_DEFINE NAME=Clip_v2e1 CENTER=110.000,110.000 POLYGON=[[60.0,60.0],[160.0,60.0],[160.0,160.0],[60.0,160.0]]",
      ),
      null,
    );
    assert.equal(stripAndCleanGcodeLine("EXCLUDE_OBJECT_START NAME=Clip_v2e1"), null);
    assert.equal(stripAndCleanGcodeLine("EXCLUDE_OBJECT_END NAME=Clip_v2e1"), null);
    assert.equal(stripAndCleanGcodeLine("EXCLUDE_OBJECT_END"), null);
    assert.throws(
      () => stripAndCleanGcodeLine("EXCLUDE_OBJECT_DEFINE NAME=bad\x07"),
      /control/,
    );

    // Long M117 text must be truncated to <= 70 UTF-8 bytes on codepoint boundaries so frames fit MAX_CMD_SIZE=96
    const longAsciiM117 = stripAndCleanGcodeLine(`M117 ${"A".repeat(120)}`);
    assert.ok(longAsciiM117 !== null);
    assert.equal(longAsciiM117, `M117 ${"A".repeat(70)}`);
    assert.ok(Buffer.byteLength(longAsciiM117, "utf8") <= 82);

    const longUtf8M117 = stripAndCleanGcodeLine(`M117 ${"é".repeat(45)}`);
    assert.ok(longUtf8M117 !== null);
    assert.equal(longUtf8M117.includes("\uFFFD"), false);
    assert.ok(Buffer.byteLength(longUtf8M117.slice(5), "utf8") <= 70);
    assert.ok(Buffer.byteLength(longUtf8M117, "utf8") <= 82);

    const longEmojiM117 = stripAndCleanGcodeLine(`M117 ${"🔥".repeat(25)}`);
    assert.ok(longEmojiM117 !== null);
    assert.equal(longEmojiM117.includes("\uFFFD"), false);
    assert.ok(Buffer.byteLength(longEmojiM117.slice(5), "utf8") <= 70);
    assert.equal(longEmojiM117, `M117 ${"🔥".repeat(17)}`);

    // Non-M117 commands exceeding 82 UTF-8 bytes must be rejected fail-closed
    assert.throws(
      () => stripAndCleanGcodeLine(`G1 ${"X10 ".repeat(21).trim()}`),
      /length|82/i,
    );
    const exact82Cmd = `G1 X10 ${"Y".repeat(75)}`;
    assert.equal(Buffer.byteLength(exact82Cmd, "utf8"), 82);
    assert.equal(stripAndCleanGcodeLine(exact82Cmd), exact82Cmd);

    // formatMarlinFrame must enforce total line bytes (before '\n') <= 95 (Marlin MAX_CMD_SIZE = 96)
    const okFrame = formatMarlinFrame(1234567, exact82Cmd);
    assert.ok(Buffer.byteLength(okFrame.replace(/\n$/, ""), "utf8") <= 95);
    assert.throws(
      () => formatMarlinFrame(1, `G1 ${"X".repeat(90)}`),
      /MAX_CMD_SIZE|95|length/i,
    );
    // 10-digit line number + 82B command + *<cs> is always >= 96 bytes (> 95B cap)
    assert.throws(
      () => formatMarlinFrame(1_000_000_000, exact82Cmd),
      /MAX_CMD_SIZE|95|length/i,
    );
  });

  it("computes deterministic Marlin XOR checksums and numbered frames", () => {
    // Manual XOR check: "N0 M110 N0"
    let expected = 0;
    for (const byte of Buffer.from("N0 M110 N0", "utf8")) {
      expected ^= byte;
    }
    assert.equal(computeMarlinChecksum("N0 M110 N0"), expected);
    assert.equal(formatMarlinFrame(0, "M110 N0"), `N0 M110 N0*${expected}\n`);

    assert.throws(() => formatMarlinFrame(-1, "G28"), /non-negative/);
    assert.throws(() => formatMarlinFrame(1, "G28\nM104 S300"), /Invalid/);
    assert.throws(() => formatMarlinFrame(1, "G28*12"), /Invalid/);
    assert.throws(() => formatMarlinFrame(1, "G28 ; inject"), /Invalid/);
  });

  it("parses ok, temperatures, busy, Resend, firmware, boot, recoverable vs fatal errors", () => {
    const okPlain = parseMarlinResponse("ok\r");
    assert.equal(okPlain.kind, "ok");
    assert.equal(okPlain.temperatures, null);

    const okWithTemp = parseMarlinResponse(
      "ok T:205.12 /210.00 B:60.05 /60.00 @:127 B@:0",
    );
    assert.equal(okWithTemp.kind, "ok");
    assert.deepEqual(okWithTemp.temperatures, {
      nozzleCurrent: 205.12,
      nozzleTarget: 210,
      bedCurrent: 60.05,
      bedTarget: 60,
    });

    const autoTemp = parseMarlinResponse("T:198.5 /200.0 B:59.9 /60.0 @:64");
    assert.equal(autoTemp.kind, "temperature");
    assert.equal(autoTemp.temperatures.nozzleCurrent, 198.5);
    assert.equal(autoTemp.temperatures.bedCurrent, 59.9);

    // M109/M190 heating reports without `/target`
    const heatReport = parseMarlinResponse("T:180.50 E:0 W:?");
    assert.equal(heatReport.kind, "temperature");
    assert.equal(heatReport.temperatures.nozzleCurrent, 180.5);
    assert.equal(heatReport.temperatures.nozzleTarget, undefined);

    const heatBedReport = parseMarlinResponse("T:205.00 E:0 B:55.25");
    assert.equal(heatBedReport.kind, "temperature");
    assert.equal(heatBedReport.temperatures.nozzleCurrent, 205);
    assert.equal(heatBedReport.temperatures.bedCurrent, 55.25);

    const resend1 = parseMarlinResponse("Resend: 42");
    assert.equal(resend1.kind, "resend");
    assert.equal(resend1.lineNumber, 42);

    const resend2 = parseMarlinResponse("rs 7");
    assert.equal(resend2.kind, "resend");
    assert.equal(resend2.lineNumber, 7);

    const busy = parseMarlinResponse("echo:busy: processing");
    assert.equal(busy.kind, "busy");
    assert.equal(busy.detail, "processing");

    const fw = parseMarlinResponse(
      "FIRMWARE_NAME:Marlin 2.1.2.4 (Ender-3 V2) SOURCE_CODE_URL:https://marlinfw.org",
    );
    assert.equal(fw.kind, "firmware");
    assert.equal(fw.firmwareName, "Marlin 2.1.2.4 (Ender-3 V2)");

    assert.equal(parseMarlinResponse("start").kind, "boot");

    // Checksum/line-number errors must be recoverable protocol errors, NEVER fatal aborts
    assert.equal(
      parseMarlinResponse("Error:checksum mismatch, Last Line: 11").kind,
      "protocol_error",
    );
    assert.equal(
      parseMarlinResponse(
        "Error:Line Number is not Last Line Number+1, Last Line: 11",
      ).kind,
      "protocol_error",
    );

    // Thermal/halt errors MUST be fatal
    assert.equal(
      parseMarlinResponse("Error:Thermal Runaway, system stopped! Heater_ID: 0")
        .kind,
      "fatal_error",
    );
    assert.equal(
      parseMarlinResponse("Error:Heating failed, system stopped!").kind,
      "fatal_error",
    );
    assert.equal(
      parseMarlinResponse("Error:Printer halted. kill() called!").kind,
      "fatal_error",
    );
    assert.equal(parseMarlinResponse("!! emergency halt").kind, "fatal_error");
  });
});

describe("Marlin safety macros", () => {
  it("builds safe cancel macro with heaters off FIRST and bed limits clamped", () => {
    const enderMacro = buildSafeCancelMacro({ bedX: 220, bedY: 220, bedZ: 250 });
    assert.deepEqual(enderMacro, [
      "M104 S0",
      "M140 S0",
      "M106 S0",
      "G91",
      "G1 Z10 F600",
      "G90",
      "G1 X0 Y200 F3000",
      "M84",
    ]);

    const smallBedMacro = buildSafeCancelMacro({
      bedX: 120,
      bedY: 150,
      bedZ: 8,
    });
    assert.equal(smallBedMacro[0], "M104 S0");
    assert.equal(smallBedMacro[1], "M140 S0");
    assert.equal(smallBedMacro[2], "M106 S0");
    assert.equal(smallBedMacro[4], "G1 Z8 F600");
    assert.equal(smallBedMacro[6], "G1 X0 Y140 F3000");
    assert.equal(smallBedMacro[7], "M84");

    // Unhomed cancel (e.g. during initial preheat before G28): MUST skip BOTH X/Y parking AND Z-lift!
    const unhomedCancel = buildSafeCancelMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: false, homedY: false, homedZ: false, lastZ: null, zLiftApplied: 0 },
    );
    assert.deepEqual(unhomedCancel, ["M104 S0", "M140 S0", "M106 S0", "M84"]);

    // Unhomed cancel with omitted lastZ (Partial<SavedMotionState>) must also fail-closed with liftZ=0
    const unhomedOmittedZCancel = buildSafeCancelMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: false, homedY: false, homedZ: false },
    );
    assert.deepEqual(unhomedOmittedZCancel, ["M104 S0", "M140 S0", "M106 S0", "M84"]);

    // Reboot mid-print (homedZ invalidated, but lastZ known = 12.4): safe to lift Z clear of part while skipping XY park
    const rebootKnownZCancel = buildSafeCancelMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: false, homedY: false, homedZ: false, lastZ: 12.4, zLiftApplied: 0 },
    );
    assert.deepEqual(rebootKnownZCancel, [
      "M104 S0",
      "M140 S0",
      "M106 S0",
      "G91",
      "G1 Z10 F600",
      "M84",
    ]);

    // Tall part already lifted during pause (lastZ=242 + zLiftApplied=6 -> only 2mm left to bedZ=250)
    const pausedHighCancel = buildSafeCancelMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: true, homedY: true, homedZ: true, lastZ: 242, zLiftApplied: 6 },
    );
    assert.ok(pausedHighCancel.includes("G1 Z2 F600"));
    assert.ok(pausedHighCancel.includes("G1 X0 Y200 F3000"));
  });

  it("builds safe pause and resume macros guarding Z top-stop, cold extrusion, and unhomed axes", () => {
    const pause = buildSafePauseMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: true, homedY: true, homedZ: true, lastZ: 4.2 },
      205,
    );
    assert.equal(pause.zLiftApplied, 10);
    assert.equal(pause.retractedE, 2);
    assert.equal(pause.parkedXY, true);
    assert.deepEqual(pause.commands, [
      "M83",
      "G1 E-2 F1800",
      "G91",
      "G1 Z10 F600",
      "G90",
      "G1 X0 Y0 F3000",
      "M84 S0",
    ]);

    // Near bedZ (Z=245 on 250mm bed): must clamp lift to 5mm and restore absolute Z245 (no collision!)
    const nearTop = buildSafePauseMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: true, homedY: true, homedZ: true, lastZ: 245 },
      205,
    );
    assert.equal(nearTop.zLiftApplied, 5);
    assert.ok(nearTop.commands.includes("G1 Z5 F600"));

    // Cold nozzle + unhomed axes: skip retract, Z-lift, and XY park
    const coldUnhomed = buildSafePauseMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: false, homedY: false, homedZ: false, lastZ: null },
      25,
    );
    assert.equal(coldUnhomed.retractedE, 0);
    assert.equal(coldUnhomed.zLiftApplied, 0);
    assert.equal(coldUnhomed.parkedXY, false);
    assert.deepEqual(coldUnhomed.commands, []);

    // Hot nozzle + unhomed Z (lastZ === null): retract is allowed, but Z-lift and XY park MUST be skipped
    const hotUnhomed = buildSafePauseMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: false, homedY: false, homedZ: false, lastZ: null },
      205,
    );
    assert.equal(hotUnhomed.retractedE, 2);
    assert.equal(hotUnhomed.zLiftApplied, 0);
    assert.equal(hotUnhomed.parkedXY, false);
    assert.deepEqual(hotUnhomed.commands, ["M83", "G1 E-2 F1800"]);

    const resume = buildSafeResumeMacro(
      {
        absolutePositioning: true,
        relativeExtrusion: true,
        homedX: true,
        homedY: true,
        homedZ: true,
        lastX: 55.5,
        lastY: 80.25,
        lastZ: 245,
        offsetX: 0,
        offsetY: 0,
        offsetZ: 0,
        lastFeedrate: 2400,
        zLiftApplied: nearTop.zLiftApplied,
        retractedE: nearTop.retractedE,
        parkedXY: nearTop.parkedXY,
      },
      { bedX: 220, bedY: 220, bedZ: 250 },
    );
    assert.ok(resume.includes("G1 X55.5 Y80.25 F3000"));
    assert.ok(resume.includes("G1 Z245 F600"));
    assert.ok(resume.includes("M83"));
    assert.ok(resume.includes("G1 E2 F1800"));
    assert.ok(resume.includes("G90"));
    assert.ok(resume.includes("G1 F2400"));
    assert.equal(resume[resume.length - 1], "M84 S120");

    // Long pause where HOTEND_IDLE_TIMEOUT cooled nozzle to 60 C: resume MUST reheat before priming
    const reheatResume = buildSafeResumeMacro(
      {
        absolutePositioning: true,
        relativeExtrusion: false,
        homedX: true,
        homedY: true,
        homedZ: true,
        lastX: 50,
        lastY: 50,
        lastZ: 10,
        offsetX: 0,
        offsetY: 0,
        offsetZ: 0,
        lastFeedrate: 1800,
        zLiftApplied: 10,
        retractedE: 2,
        parkedXY: true,
      },
      { bedX: 220, bedY: 220, bedZ: 250 },
      { currentNozzleTemp: 60, currentNozzleTarget: 0, targetNozzleTemp: 210 },
    );
    assert.equal(reheatResume[0], "M109 S210");

    // HOTEND_IDLE_TIMEOUT dropped target to 0 while nozzle is still cooling at 185 C -> MUST still reheat!
    const targetDroppedResume = buildSafeResumeMacro(
      {
        absolutePositioning: true,
        relativeExtrusion: false,
        homedX: true,
        homedY: true,
        homedZ: true,
        lastX: 50,
        lastY: 50,
        lastZ: 10,
        offsetX: 0,
        offsetY: 0,
        offsetZ: 0,
        lastFeedrate: 1800,
        zLiftApplied: 10,
        retractedE: 2,
        parkedXY: true,
      },
      { bedX: 220, bedY: 220, bedZ: 250 },
      { currentNozzleTemp: 185, currentNozzleTarget: 0, targetNozzleTemp: 210 },
    );
    assert.equal(targetDroppedResume[0], "M109 S210");

    // HOTEND_IDLE_TIMEOUT zeroed BOTH bed and nozzle -> MUST restore bed (M190) BEFORE nozzle (M109)
    const bedAndNozzleResume = buildSafeResumeMacro(
      {
        absolutePositioning: true,
        relativeExtrusion: false,
        homedX: true,
        homedY: true,
        homedZ: true,
        lastX: 50,
        lastY: 50,
        lastZ: 10,
        offsetX: 0,
        offsetY: 0,
        offsetZ: 0,
        lastFeedrate: 1800,
        zLiftApplied: 10,
        retractedE: 2,
        parkedXY: true,
      },
      { bedX: 220, bedY: 220, bedZ: 250 },
      {
        currentNozzleTemp: 45,
        currentNozzleTarget: 0,
        targetNozzleTemp: 210,
        currentBedTemp: 32,
        currentBedTarget: 0,
        targetBedTemp: 60,
      },
    );
    assert.equal(bedAndNozzleResume[0], "M190 S60");
    assert.equal(bedAndNozzleResume[1], "M109 S210");

    // Short pause where bed and nozzle are still at target -> skip M190/M109
    const warmResume = buildSafeResumeMacro(
      {
        absolutePositioning: true,
        relativeExtrusion: false,
        homedX: true,
        homedY: true,
        homedZ: true,
        lastX: 50,
        lastY: 50,
        lastZ: 10,
        offsetX: 0,
        offsetY: 0,
        offsetZ: 0,
        lastFeedrate: 1800,
        zLiftApplied: 10,
        retractedE: 2,
        parkedXY: true,
      },
      { bedX: 220, bedY: 220, bedZ: 250 },
      {
        currentNozzleTemp: 209,
        currentNozzleTarget: 210,
        targetNozzleTemp: 210,
        currentBedTemp: 59,
        currentBedTarget: 60,
        targetBedTemp: 60,
      },
    );
    assert.equal(warmResume.some((c) => c.startsWith("M190") || c.startsWith("M109")), false);
  });
});

describe("RealSerialPortTransport write/drain/close deadlines", () => {
  function createStubPort(options: {
    stallWrite?: boolean;
    stallDrain?: boolean;
    stallClose?: boolean;
  }): {
    port: SerialPortLike;
    closed: () => boolean;
    destroyed: () => boolean;
  } {
    let open = false;
    let wasClosed = false;
    let wasDestroyed = false;
    const port: SerialPortLike = {
      get isOpen() {
        return open;
      },
      on() {
        return port;
      },
      open(cb) {
        open = true;
        cb(null);
      },
      write(_data, _enc, cb) {
        if (options.stallWrite) {
          return false; // Callback intentionally never invoked
        }
        cb(null);
        return true;
      },
      drain(cb) {
        if (options.stallDrain) {
          return; // Callback intentionally never invoked
        }
        cb(null);
      },
      close(cb) {
        wasClosed = true;
        if (options.stallClose) {
          return; // Callback intentionally never invoked
        }
        open = false;
        cb(null);
      },
      destroy() {
        wasDestroyed = true;
        open = false;
        return port;
      },
    };
    return {
      port,
      closed: () => wasClosed,
      destroyed: () => wasDestroyed,
    };
  }

  it("calls port.close() first (releasing native FD/flock) on write/drain timeout and falls back to destroy() only if close() stalls", async () => {
    // 1. Stalled write() with responsive close() -> MUST invoke port.close() and NOT leak FD/flock via destroy-only
    const writeStall = createStubPort({ stallWrite: true });
    const t1 = new RealSerialPortTransport("/dev/lapin-ender-1", 115200, {
      writeTimeoutMs: 60,
      closeTimeoutMs: 80,
      portFactory: () => writeStall.port,
    });
    await t1.open();
    await assert.rejects(() => t1.write("M108\n"), /SERIAL_WRITE_TIMEOUT/);
    await t1.close();
    assert.equal(writeStall.closed(), true, "port.close() must be called to release Linux flock/FD");
    assert.equal(writeStall.destroyed(), false, "port.destroy() fallback should not run when close() succeeded");
    assert.equal(t1.isOpen(), false);

    // 2. Stalled drain() + stalled close() -> calls close() first, then falls back to destroy() after closeTimeoutMs
    const drainAndCloseStall = createStubPort({ stallDrain: true, stallClose: true });
    const t2 = new RealSerialPortTransport("/dev/lapin-ender-1", 115200, {
      writeTimeoutMs: 60,
      closeTimeoutMs: 60,
      portFactory: () => drainAndCloseStall.port,
    });
    await t2.open();
    await assert.rejects(() => t2.write("M104 S0\n", 50), /SERIAL_WRITE_TIMEOUT/);
    await t2.close();
    assert.equal(drainAndCloseStall.closed(), true);
    assert.equal(drainAndCloseStall.destroyed(), true);
    assert.equal(t2.isOpen(), false);

    // 3. Direct close() when TTY close stalls -> bounded by closeTimeoutMs with destroy() fallback
    const closeStall = createStubPort({ stallClose: true });
    const t3 = new RealSerialPortTransport("/dev/lapin-ender-1", 115200, {
      closeTimeoutMs: 60,
      portFactory: () => closeStall.port,
    });
    await t3.open();
    const startMs = Date.now();
    await t3.close();
    assert.ok(Date.now() - startMs < 500, "close() must not hang when TTY close stalls");
    assert.equal(closeStall.closed(), true);
    assert.equal(closeStall.destroyed(), true);
  });

  it("handles sync write/drain throws, close(err) destroy fallback, close-during-pending-teardown open, and stale port close/error isolation", async () => {
    // 1. Synchronous throws in port.write() and port.drain() must reject cleanly (no uncaughtException / timer leak)
    const makeThrowPort = (where: "write" | "drain"): SerialPortLike => {
      let open = false;
      const p: SerialPortLike = {
        get isOpen() {
          return open;
        },
        on() {
          return p;
        },
        open(cb) {
          open = true;
          cb(null);
        },
        write(_d, _e, cb) {
          if (where === "write") throw new Error("SYNC_WRITE_BOOM");
          cb(null);
          return true;
        },
        drain() {
          if (where === "drain") throw new Error("SYNC_DRAIN_BOOM");
        },
        close(cb) {
          open = false;
          cb(null);
        },
        destroy() {
          open = false;
          return p;
        },
      };
      return p;
    };

    const tSyncWrite = new RealSerialPortTransport("/dev/lapin-ender-1", 115200, {
      writeTimeoutMs: 50,
      portFactory: () => makeThrowPort("write"),
    });
    await tSyncWrite.open();
    await assert.rejects(() => tSyncWrite.write("G28\n"), /SYNC_WRITE_BOOM/);
    await tSyncWrite.close();

    const tSyncDrain = new RealSerialPortTransport("/dev/lapin-ender-1", 115200, {
      writeTimeoutMs: 50,
      portFactory: () => makeThrowPort("drain"),
    });
    await tSyncDrain.open();
    await assert.rejects(() => tSyncDrain.write("G28\n"), /SYNC_DRAIN_BOOM/);
    await tSyncDrain.close();

    // 2. port.close(err) leaving port.isOpen=true must trigger port.destroy() fallback
    let fallbackDestroyed = false;
    const closeErrPort: SerialPortLike = {
      isOpen: true,
      on() {
        return closeErrPort;
      },
      open(cb) {
        cb(null);
      },
      write(_d, _e, cb) {
        cb(null);
        return true;
      },
      drain(cb) {
        cb(null);
      },
      close(cb) {
        cb(new Error("EBUSY"));
      },
      destroy() {
        fallbackDestroyed = true;
        return closeErrPort;
      },
    };
    const tCloseErr = new RealSerialPortTransport("/dev/lapin-ender-1", 115200, {
      closeTimeoutMs: 80,
      portFactory: () => closeErrPort,
    });
    await tCloseErr.open();
    await tCloseErr.close();
    assert.equal(fallbackDestroyed, true);

    // 3. Stale close/error emitted by old port after reopen must NOT affect the new active port
    const handlersByPort: Array<{ close?: () => void; error?: (err: Error) => void }> = [];
    let reopenCount = 0;
    const tReopen = new RealSerialPortTransport("/dev/lapin-ender-1", 115200, {
      closeTimeoutMs: 40,
      portFactory: () => {
        const idx = reopenCount;
        reopenCount += 1;
        const listeners: { close?: () => void; error?: (err: Error) => void } = {};
        handlersByPort.push(listeners);
        let open = false;
        const p: SerialPortLike = {
          get isOpen() {
            return open;
          },
          on(ev: string, fn: unknown) {
            if (ev === "close") listeners.close = fn as () => void;
            if (ev === "error") listeners.error = fn as (err: Error) => void;
            return p;
          },
          open(cb) {
            open = true;
            cb(null);
          },
          write(_d, _e, cb) {
            cb(null);
            return true;
          },
          drain(cb) {
            cb(null);
          },
          close(cb) {
            if (idx === 0) {
              // First port stalls close; destroy fallback ends it and emits late close/error later
              return;
            }
            open = false;
            cb(null);
          },
          destroy() {
            open = false;
            return p;
          },
        };
        return p;
      },
    });
    let closeEvents = 0;
    let errorEvents = 0;
    tReopen.onClose(() => {
      closeEvents += 1;
    });
    tReopen.onError(() => {
      errorEvents += 1;
    });

    await tReopen.open();
    await tReopen.close();
    await tReopen.open();
    assert.equal(tReopen.isOpen(), true);
    // Fire stale events from port #0 while port #1 is active
    handlersByPort[0]!.error?.(new Error("STALE_ERR"));
    handlersByPort[0]!.close?.();
    assert.equal(tReopen.isOpen(), true);
    assert.equal(closeEvents, 0);
    assert.equal(errorEvents, 0);
    await tReopen.close();

    // 4. close() arriving while open() awaits pendingTeardown must abort open()
    let finishFirstClose!: () => void;
    let openCalls = 0;
    const tRace = new RealSerialPortTransport("/dev/lapin-ender-1", 115200, {
      closeTimeoutMs: 500,
      portFactory: () => {
        openCalls += 1;
        let open = false;
        const p: SerialPortLike = {
          get isOpen() {
            return open;
          },
          on() {
            return p;
          },
          open(cb) {
            open = true;
            cb(null);
          },
          write(_d, _e, cb) {
            cb(null);
            return true;
          },
          drain(cb) {
            cb(null);
          },
          close(cb) {
            finishFirstClose = () => {
              open = false;
              cb(null);
            };
          },
          destroy() {
            open = false;
            return p;
          },
        };
        return p;
      },
    });
    await tRace.open();
    const close1 = tRace.close();
    const open2 = tRace.open();
    const close2 = tRace.close();
    finishFirstClose();
    await Promise.all([close1, close2]);
    await assert.rejects(() => open2, /closed during open/);
    assert.equal(openCalls, 1);
  });
});

describe("SerialDaemonConfig security invariants", () => {
  it("rejects non-loopback hosts and unauthenticated TCP loopback", () => {
    assert.throws(() =>
      SerialDaemonConfigSchema.parse({
        ipcHost: "0.0.0.0",
        ipcPort: 3001,
        ipcToken: "0123456789abcdef0123456789abcdef",
      }),
    );

    assert.throws(() =>
      SerialDaemonConfigSchema.parse({
        ipcHost: "192.168.50.1",
        ipcPort: 3001,
        ipcToken: "0123456789abcdef0123456789abcdef",
      }),
    );

    // TCP loopback without token MUST fail closed
    assert.throws(() =>
      SerialDaemonConfigSchema.parse({
        ipcHost: "127.0.0.1",
        ipcPort: 3001,
      }),
    );

    // Short token (< 16 chars) MUST fail
    assert.throws(() =>
      SerialDaemonConfigSchema.parse({
        ipcHost: "127.0.0.1",
        ipcPort: 3001,
        ipcToken: "too-short",
      }),
    );

    // Valid TCP loopback with strong token passes and defaults gcodeBaseDir fail-closed
    const tcpCfg = SerialDaemonConfigSchema.parse({
      ipcHost: "127.0.0.1",
      ipcPort: 3001,
      ipcToken: "0123456789abcdef0123456789abcdef",
    });
    assert.equal(tcpCfg.ipcHost, "127.0.0.1");
    assert.equal(tcpCfg.gcodeBaseDir, "./data/gcodes");

    // UNIX socket path requires token on win32 (no chmod 0600) and passes with token everywhere
    const unixCfg = SerialDaemonConfigSchema.parse({
      ipcPath: "/run/lapin-serial-daemon/ipc.sock",
      ipcToken: "0123456789abcdef0123456789abcdef",
    });
    assert.equal(unixCfg.ipcPath, "/run/lapin-serial-daemon/ipc.sock");
  });

  it("enforces strict devicePath allowlist without traversal or dot path", () => {
    assert.doesNotThrow(() =>
      assertValidMarlinDevicePath(
        "/dev/serial/by-path/platform-fd500000.pcie-pci-0000:01:00.0-usb-0:1.2:1.0",
      ),
    );
    assert.doesNotThrow(() => assertValidMarlinDevicePath("/dev/lapin-ender-1"));

    assert.throws(() => assertValidMarlinDevicePath("/dev/ttyUSB0"));
    assert.throws(() => assertValidMarlinDevicePath("/dev/ttyACM0"));
    assert.throws(() => assertValidMarlinDevicePath("/dev/serial/by-path/."));
    assert.throws(() =>
      assertValidMarlinDevicePath("/dev/serial/by-path/../../etc/passwd"),
    );
    assert.throws(() => assertValidMarlinDevicePath("/dev/lapin-../ttyUSB0"));
    assert.throws(() => assertValidMarlinDevicePath("/dev/lapin-ender-1\0"));
  });
});

describe("Marlin M486 long object name truncation (MAX_CMD_SIZE parity)", () => {
  it("truncates long M486 A<name> object labels safely under 95B frame cap while still blocking oversized numeric args and '*' injection", () => {
    const longM486 =
      "M486 ASuporte_Sensor_Ultrassonico_LAPIN_UNIFOR_Laboratorio_v2_(1).stl_id_0_copy_0_part_1";
    const cleaned = stripAndCleanGcodeLine(longM486);
    assert.ok(cleaned !== null);
    assert.ok(cleaned.startsWith("M486 ASuporte_"));
    assert.ok(Buffer.byteLength(cleaned, "utf8") <= 75);
    const frame = formatMarlinFrame(9_999_999, cleaned);
    assert.ok(
      Buffer.byteLength(frame.replace(/\n$/, ""), "utf8") <= 95,
      `framed M486 must fit Marlin MAX_CMD_SIZE (95B before LF), got: ${frame}`,
    );

    // UTF-8 multibyte boundary safety
    const utf8M486 = `M486 A${"Peça_ação_".repeat(12)}`;
    const cleanedUtf8 = stripAndCleanGcodeLine(utf8M486);
    assert.ok(cleanedUtf8 !== null);
    assert.ok(Buffer.byteLength(cleanedUtf8, "utf8") <= 75);
    assert.equal(cleanedUtf8.includes("\uFFFD"), false);

    // Numeric args before `A` still enforce scientific-notation block & non-A long lines still fail closed
    assert.throws(
      () => stripAndCleanGcodeLine("M486 S1e2 Aobject"),
      /scientific-notation/i,
    );
    assert.throws(
      () => stripAndCleanGcodeLine(`M486 S${"1".repeat(90)}`),
      /maximum safe length/i,
    );
    assert.throws(
      () => stripAndCleanGcodeLine("M486 Aobj*ect"),
      /checksum delimiter/i,
    );
  });

  it("Lote 7A: treats non-halting Marlin warnings (M420 S1 Bed Leveling / SD init fail) as info while keeping Thermal Runaway/MINTEMP fatal", () => {
    assert.equal(
      parseMarlinResponse("Error:Failed to enable Bed Leveling").kind,
      "info",
    );
    assert.equal(parseMarlinResponse("Error:SD init fail").kind, "info");
    assert.equal(parseMarlinResponse("Error:No SD card").kind, "info");
    assert.equal(parseMarlinResponse("Error:EEPROM datasize error").kind, "info");
    assert.equal(
      parseMarlinResponse("Error:MINTEMP triggered, system stopped!").kind,
      "fatal_error",
    );
    assert.equal(
      parseMarlinResponse("Error:Thermal Runaway, system stopped!").kind,
      "fatal_error",
    );
  });
});

describe("Marlin Lote A2 protocol hardening (I01 uint16 opcode bounds)", () => {
  it("I01: allows opcode 65535 and rejects opcodes > 65535 or overflowing integers in stripAndCleanGcodeLine and formatMarlinFrame", () => {
    assert.equal(stripAndCleanGcodeLine("G65535"), "G65535");
    assert.equal(stripAndCleanGcodeLine("M65535"), "M65535");
    assert.equal(stripAndCleanGcodeLine("T65535"), "T65535");
    assert.equal(stripAndCleanGcodeLine("G000065535"), "G000065535");
    assert.doesNotThrow(() => formatMarlinFrame(1, "G65535"));
    assert.doesNotThrow(() => formatMarlinFrame(1, "M65535"));

    const overflowCases = [
      "G65536",
      "G65537 X221",
      "G 65537 X221",
      "G000065536",
      "G131073 X221",
      "M65640 S400",
      "M65645 S400",
      "M65646 N0",
      "M65654 ok",
      "M65691 S0",
      "M65747 S0",
      "T65536",
      "G99999999999999999999999999999 X10",
    ];

    for (const badCmd of overflowCases) {
      assert.throws(
        () => stripAndCleanGcodeLine(badCmd),
        /opcode|65535|uint16/i,
        `stripAndCleanGcodeLine must reject "${badCmd}"`,
      );
      assert.throws(
        () => formatMarlinFrame(1, badCmd),
        /opcode|65535|uint16|invalid/i,
        `formatMarlinFrame must reject "${badCmd}"`,
      );
    }

    assert.throws(
      () => stripAndCleanGcodeLine("N1 G65537 X221*12"),
      /opcode|65535|uint16/i,
    );

    // Defense-in-depth against signed/decimal opcodes, block-delete '/', and paren smuggling
    const smugglingCases = [
      "G+65537 X221",
      "M+104 S500",
      "G-1 X10",
      "M.109 S500",
      "/G65537 X221",
      "/M118 ok",
      "(x)G65537 X221",
      "G(x)65537 X221",
      "(x)M118 ok",
      "M486 S4(x)50 Aobj",
      "G1 X10 (X500)",
    ];
    for (const smuggled of smugglingCases) {
      assert.throws(
        () => stripAndCleanGcodeLine(smuggled),
        /opcode|block-delete|parenthesized|blocked/i,
        `stripAndCleanGcodeLine must reject "${smuggled}"`,
      );
      assert.throws(
        () => formatMarlinFrame(1, smuggled),
        /opcode|block-delete|parenthesized|invalid/i,
        `formatMarlinFrame must reject "${smuggled}"`,
      );
    }

    // Legitimate M117 and M486 A<name> parentheses still pass framing
    assert.doesNotThrow(() => formatMarlinFrame(1, "M117 Layer (1/10)"));
    assert.doesNotThrow(() => formatMarlinFrame(1, "M486 APart_(1).stl"));
  });

  it("R04: pause, resume, and cancel safety macros respect positive and negative G92 X/Y/Z physical offsets", () => {
    // Positive offsets: physical (100, 100, 245), logical (-50, -50, 5), offset (+150, +150, +240)
    const posMotion = {
      absolutePositioning: true,
      relativeExtrusion: false,
      homedX: true,
      homedY: true,
      homedZ: true,
      lastX: -50,
      lastY: -50,
      lastZ: 5,
      offsetX: 150,
      offsetY: 150,
      offsetZ: 240,
      lastFeedrate: 1800,
      zLiftApplied: 0,
      retractedE: 0,
      parkedXY: false,
    };

    const posPause = buildSafePauseMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      posMotion,
      205,
    );
    assert.equal(posPause.zLiftApplied, 5);
    assert.equal(posPause.parkedXY, true);
    assert.ok(posPause.commands.includes("G1 Z5 F600"));
    assert.ok(posPause.commands.includes("G1 X-150 Y-150 F3000"));

    const posResume = buildSafeResumeMacro(
      {
        ...posMotion,
        zLiftApplied: posPause.zLiftApplied,
        retractedE: posPause.retractedE,
        parkedXY: posPause.parkedXY,
      },
      { bedX: 220, bedY: 220, bedZ: 250 },
    );
    assert.ok(posResume.includes("G1 X-50 Y-50 F3000"));
    assert.ok(posResume.includes("G1 Z5 F600"));

    // Cancel from paused high position: physicalZ=245 + alreadyLifted=5 = 250 -> liftZ=0, park physical (0,200) -> logical (-150, 50)
    const posCancel = buildSafeCancelMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { ...posMotion, zLiftApplied: 5, parkedXY: true },
    );
    assert.equal(posCancel.some((c) => c.startsWith("G1 Z")), false);
    assert.ok(posCancel.includes("G1 X-150 Y50 F3000"));

    // Negative offsets: physical (20, 20, 10), logical (120, 120, 250), offset (-100, -100, -240)
    const negMotion = {
      absolutePositioning: true,
      relativeExtrusion: false,
      homedX: true,
      homedY: true,
      homedZ: true,
      lastX: 120,
      lastY: 120,
      lastZ: 250,
      offsetX: -100,
      offsetY: -100,
      offsetZ: -240,
      lastFeedrate: 1800,
      zLiftApplied: 0,
      retractedE: 0,
      parkedXY: false,
    };

    const negPause = buildSafePauseMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      negMotion,
      205,
    );
    assert.equal(negPause.zLiftApplied, 10);
    assert.ok(negPause.commands.includes("G1 Z10 F600"));
    assert.ok(negPause.commands.includes("G1 X100 Y100 F3000"));

    const negResume = buildSafeResumeMacro(
      {
        ...negMotion,
        zLiftApplied: negPause.zLiftApplied,
        retractedE: negPause.retractedE,
        parkedXY: negPause.parkedXY,
      },
      { bedX: 220, bedY: 220, bedZ: 250 },
    );
    assert.ok(negResume.includes("G1 X120 Y120 F3000"));
    assert.ok(negResume.includes("G1 Z250 F600"));

    // Unknown offsets (offsetX/Y/Z === null) must fail closed: skip XY park and Z-lift
    const unknownOffsetMotion = {
      ...posMotion,
      lastX: -40,
      lastY: -40,
      lastZ: 6,
      offsetX: null,
      offsetY: null,
      offsetZ: null,
    };
    const unkPause = buildSafePauseMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      unknownOffsetMotion,
      205,
    );
    assert.equal(unkPause.zLiftApplied, 0);
    assert.equal(unkPause.parkedXY, false);
    assert.deepEqual(unkPause.commands, ["M83", "G1 E-2 F1800"]);

    const unkCancel = buildSafeCancelMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      unknownOffsetMotion,
    );
    assert.deepEqual(unkCancel, ["M104 S0", "M140 S0", "M106 S0", "M84"]);
  });

  it("Lote A5 (protocol.ts:154 parity): guarantees 100% agreement between @lapin/gcode validation and stripAndCleanGcodeLine for G1 X31 (move), /G1 X31, and allowed text parens", async () => {
    const enderProfile = {
      model: "Creality Ender-3 V2",
      bedX: 220,
      bedY: 220,
      bedZ: 250,
      maxNozzleTemp: 260,
      maxBedTemp: 110,
    };

    const cases: Array<{ line: string; expectedAllowed: boolean }> = [
      { line: "G1 X31 (move)", expectedAllowed: false },
      { line: "/G1 X31", expectedAllowed: false },
      { line: "N1 /G1 X31", expectedAllowed: false },
      { line: "(start print)", expectedAllowed: false },
      { line: "M486 S4(x)50 APart.stl", expectedAllowed: false },
      { line: "M117 Unbalanced (", expectedAllowed: false },
      { line: "G1 X31 ; (move)", expectedAllowed: true },
      { line: "M117 Printing Part (1/2)", expectedAllowed: true },
      { line: "M486 APart_(1).stl", expectedAllowed: true },
      { line: "EXCLUDE_OBJECT_START NAME=Part_(1).stl", expectedAllowed: true },
    ];

    for (const { line, expectedAllowed } of cases) {
      const gcode = [
        `; printer_model = ${enderProfile.model}`,
        "G28",
        "G90",
        "G1 X10 Y10 Z0.2 E1.0",
        line,
        "M104 S0",
        "M140 S0",
        "M84",
        "",
      ].join("\n");
      const analysis = await analyzeGcodeStream(Readable.from([gcode]));
      const validation = validateGcodeForPrinter(analysis, enderProfile);

      let daemonAccepted = false;
      try {
        stripAndCleanGcodeLine(line);
        daemonAccepted = true;
      } catch {
        daemonAccepted = false;
      }

      assert.equal(
        validation.ok,
        expectedAllowed,
        `@lapin/gcode expectation mismatch for "${line}": errors=${JSON.stringify(validation.errors)}`,
      );
      assert.equal(
        daemonAccepted,
        expectedAllowed,
        `stripAndCleanGcodeLine expectation mismatch for "${line}"`,
      );
      assert.equal(
        validation.ok,
        daemonAccepted,
        `Golden parity broken for "${line}": @lapin/gcode=${validation.ok}, serial-daemon=${daemonAccepted}`,
      );
    }

    // Truncated M117 / M486 A<name> whose balanced `(...)` straddles the 70B/75B boundary
    // MUST remain valid for formatMarlinFrame() (never leaving an unclosed `(` mid-print).
    const longBoundaryLines = [
      "M486 APeça_Sensor_Ultrassônico_LAPIN_UNIFOR_Laboratorio_v3_(final).stl_id_0",
      `M486 A${"B".repeat(66)}(copy_1).stl`,
      `M117 ${"C".repeat(66)} (12/100)`,
    ];
    for (const longLine of longBoundaryLines) {
      const cleaned = stripAndCleanGcodeLine(longLine);
      assert.ok(cleaned !== null);
      assert.doesNotThrow(
        () => formatMarlinFrame(42, cleaned),
        `formatMarlinFrame must accept truncated output of "${longLine}" -> "${cleaned}"`,
      );
    }
  });
});
