import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertValidMarlinDevicePath,
  buildSafeCancelMacro,
  buildSafePauseMacro,
  buildSafeResumeMacro,
  computeMarlinChecksum,
  formatMarlinFrame,
  parseMarlinResponse,
  SerialDaemonConfigSchema,
  stripAndCleanGcodeLine,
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

    // Unhomed cancel (e.g. during initial preheat before G28): MUST skip X/Y parking!
    const unhomedCancel = buildSafeCancelMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: false, homedY: false, homedZ: false, lastZ: null, zLiftApplied: 0 },
    );
    assert.equal(unhomedCancel[0], "M104 S0");
    assert.equal(unhomedCancel[1], "M140 S0");
    assert.equal(unhomedCancel[2], "M106 S0");
    assert.equal(unhomedCancel.some((c) => c.includes("X0 Y")), false);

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
    ]);

    // Near bedZ (Z=245 on 250mm bed): must clamp lift to 5mm and restore absolute Z245 (no collision!)
    const nearTop = buildSafePauseMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: true, homedY: true, homedZ: true, lastZ: 245 },
      205,
    );
    assert.equal(nearTop.zLiftApplied, 5);
    assert.ok(nearTop.commands.includes("G1 Z5 F600"));

    // Cold nozzle + unhomed axes: skip retract and XY park
    const coldUnhomed = buildSafePauseMacro(
      { bedX: 220, bedY: 220, bedZ: 250 },
      { homedX: false, homedY: false, homedZ: false, lastZ: null },
      25,
    );
    assert.equal(coldUnhomed.retractedE, 0);
    assert.equal(coldUnhomed.parkedXY, false);
    assert.equal(coldUnhomed.commands.some((c) => c.includes("E-")), false);
    assert.equal(coldUnhomed.commands.includes("G1 X0 Y0 F3000"), false);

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
        lastFeedrate: 1800,
        zLiftApplied: 10,
        retractedE: 2,
        parkedXY: true,
      },
      { bedX: 220, bedY: 220, bedZ: 250 },
      { currentNozzleTemp: 185, currentNozzleTarget: 0, targetNozzleTemp: 210 },
    );
    assert.equal(targetDroppedResume[0], "M109 S210");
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
