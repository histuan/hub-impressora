import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HubApiError } from "../src/api/types.js";
import {
  analysisToShow,
  leavesDoubt,
  mayHaveBeenSent,
  PickedFileSender,
  previewProblemAfter,
  previewProblemWhenGone,
  refusesTheFile,
  sendErrorMessage,
  type PreviewProblem,
} from "../src/pages/upload/picked-file-sender.js";
import { STRINGS } from "../src/strings/pt-br.js";

/** An answer that leaves in doubt whether the print started or the file was queued. */
const UNCLEAR = {
  "no answer": new HubApiError("NETWORK_ERROR", 0),
  "internal error": new HubApiError("INTERNAL_ERROR", 500),
  "printer error after sending": new HubApiError("ADAPTER_ERROR", 502, { sentToPrinter: true }),
  "refusal after sending": new HubApiError("BED_NOT_CONFIRMED", 409, { sentToPrinter: true }),
  "unknown failure": new Error("boom"),
};
/** An answer about an earlier send of the same preview, which this page may never have seen. */
const SENT_BEFORE = {
  "preview used": new HubApiError("STAGED_UPLOAD_USED", 409, { stagedUploadId: "p1" }),
  "preview in use": new HubApiError("PRINTER_START_CONFLICT", 409, { stagedUploadId: "p1" }),
};
/** An answer that proves that nothing was sent. */
const REFUSED = {
  "bed not confirmed": new HubApiError("BED_NOT_CONFIRMED", 409, { sentToPrinter: false }),
  "printer offline": new HubApiError("PRINTER_OFFLINE", 503, { sentToPrinter: false }),
  "invalid request": new HubApiError("VALIDATION_ERROR", 400),
  "file no longer fits": new HubApiError("QUEUE_PRINTER_INCOMPATIBLE", 422),
  "expired preview": new HubApiError("STAGED_UPLOAD_EXPIRED", 409),
  "printer starting another file": new HubApiError("PRINTER_START_CONFLICT", 409, {
    printerId: "a",
    sentToPrinter: false,
  }),
};

/** A page with one sender. Each send says what the Hub answers and returns what left the page. */
function openPage() {
  const sender = new PickedFileSender();
  const send = async (stagedUploadId: string | null, answer?: "ok" | Error) => {
    const sent: string[] = [];
    const reply = async (what: string) => {
      sent.push(what);
      if (answer !== "ok") throw answer ?? new Error(`Unexpected request: ${what}`);
    };
    const outcome = await sender
      .send({ stagedUploadId, sendStaged: reply, sendFile: () => reply("file") })
      .then(() => "ok", (err: HubApiError) => err.code ?? err.message);
    return { sent, outcome };
  };
  return { send, pickFile: () => sender.reset() };
}
const BLOCKED = { sent: [], outcome: "STAGED_UPLOAD_USED" };

describe("sending the picked file", () => {
  it("sends the preview, or the file when there is no preview", async () => {
    assert.deepEqual(await openPage().send("p1", "ok"), { sent: ["p1"], outcome: "ok" });
    assert.deepEqual(await openPage().send(null, "ok"), { sent: ["file"], outcome: "ok" });
  });

  for (const [name, err] of Object.entries({ ...UNCLEAR, ...SENT_BEFORE, ...REFUSED })) {
    it(`sends one request per click: ${name}`, async () => {
      const { sent } = await openPage().send("p1", err);
      assert.deepEqual(sent, ["p1"]);
    });
  }

  for (const [name, err] of Object.entries({ ...UNCLEAR, ...SENT_BEFORE })) {
    it(`needs the file picked again for anything but the same preview: ${name}`, async () => {
      const { send, pickFile } = openPage();
      await send("p1", err);
      assert.deepEqual(await send("p2"), BLOCKED);
      assert.deepEqual(await send(null), BLOCKED);
      // The Hub knows whether this one was used, and a clear refusal does not undo the doubt.
      assert.deepEqual((await send("p1", REFUSED["expired preview"])).sent, ["p1"]);
      assert.deepEqual(await send("p2"), BLOCKED);

      pickFile();
      assert.deepEqual(await send("p2", "ok"), { sent: ["p2"], outcome: "ok" });
    });
  }

  it("needs the file picked again after sending it without a preview", async () => {
    const { send, pickFile } = openPage();
    await send(null, UNCLEAR["no answer"]);
    assert.deepEqual(await send(null), BLOCKED);
    pickFile();
    assert.deepEqual(await send(null, "ok"), { sent: ["file"], outcome: "ok" });
  });

  it("does not send the same picked file twice after a success", async () => {
    const { send } = openPage();
    await send("p1", "ok");
    assert.deepEqual(await send(null), BLOCKED);
  });

  for (const [name, err] of Object.entries(REFUSED)) {
    it(`can send again after a refusal that sent nothing: ${name}`, async () => {
      const { send } = openPage();
      await send("p1", err);
      assert.deepEqual(await send("p2", "ok"), { sent: ["p2"], outcome: "ok" });
    });
  }
});

describe("what the page says after sending", () => {
  const say = (err: unknown) => sendErrorMessage(err, "check first");

  it("asks to check first only when the outcome is unknown", () => {
    for (const [name, err] of Object.entries(UNCLEAR)) assert.equal(say(err), "check first", name);
    for (const [name, err] of Object.entries({ ...SENT_BEFORE, ...REFUSED })) {
      if (name !== "preview used" && name !== "expired preview") {
        assert.equal(say(err), err.userMessage, name);
      }
    }
  });

  it("leaves a refused preview to the report, which says how to go on", () => {
    for (const err of [SENT_BEFORE["preview used"], REFUSED["expired preview"]]) {
      assert.equal(say(err), null, err.code);
      assert.notEqual(previewProblemAfter(err, null, true), null, err.code);
    }
  });

  it("keeps a message that already explains what happened at the printer", () => {
    const queued = new HubApiError("ADAPTER_ERROR", 502, {
      reason: "MOONRAKER_PRINT_QUEUED",
      sentToPrinter: true,
    });
    assert.match(say(queued) ?? "", /fila interna da impressora/);
    // The printer got the file and answered that it did not start: known, but already sent.
    const refusedByPrinter = new HubApiError("PRINTER_OFFLINE", 503, {
      preStartConfirmedNotStarted: true,
      sentToPrinter: true,
    });
    assert.equal(say(refusedByPrinter), refusedByPrinter.userMessage);
    assert.equal(mayHaveBeenSent(refusedByPrinter), true);
  });

  it("holds the file until it is picked again, except after a refusal that sent nothing", () => {
    for (const [name, err] of Object.entries({ ...UNCLEAR, ...SENT_BEFORE })) {
      assert.notEqual(previewProblemAfter(err, null, true), null, name);
      assert.equal(leavesDoubt(err), true, name);
    }
    for (const [name, err] of Object.entries(REFUSED)) {
      const expired = name === "expired preview";
      assert.equal(previewProblemAfter(err, null, true), expired ? "expired" : null, name);
      assert.equal(leavesDoubt(err), false, name);
      // Nor does it settle an earlier doubt.
      assert.notEqual(previewProblemAfter(err, "unconfirmed", true), null, name);
      assert.equal(previewProblemAfter(err, "used", true), "used", name);
    }
  });

  it("lets the person ask again only while the Hub may still accept the preview", () => {
    const after = (err: unknown, current: PreviewProblem | null = null, hadPreview = true) =>
      previewProblemAfter(err, current, hadPreview);
    assert.equal(after(UNCLEAR["no answer"]), "unconfirmed");
    assert.equal(after(UNCLEAR["internal error"], "unconfirmed"), "unconfirmed");
    assert.equal(after(SENT_BEFORE["preview in use"]), "unconfirmed");
    assert.equal(after(REFUSED["bed not confirmed"], "unconfirmed"), "unconfirmed");

    assert.equal(after(REFUSED["file no longer fits"], "unconfirmed"), "used");
    assert.equal(after(REFUSED["expired preview"], "unconfirmed"), "used");
    assert.equal(after(SENT_BEFORE["preview used"]), "used");
    assert.equal(after(UNCLEAR["refusal after sending"]), "used");
    assert.equal(after(UNCLEAR["no answer"], null, false), "used");
    // The page left and came back while the send was on its way, so its preview is gone.
    assert.equal(after(UNCLEAR["no answer"], "expired"), "used");
  });

  it("does not take a released preview for one that may still work", () => {
    assert.equal(previewProblemWhenGone(null), "expired");
    assert.equal(previewProblemWhenGone("expired"), "expired");
    assert.equal(previewProblemWhenGone("unconfirmed"), "used");
    assert.equal(previewProblemWhenGone("used"), "used");
  });

  it("analyzes the file again only while that can still help", () => {
    assert.equal(analysisToShow("new", "old", false, null), "new");
    assert.equal(analysisToShow("new", "old", true, null), "old");
    for (const problem of ["unconfirmed", "used", "expired"] as const) {
      assert.equal(analysisToShow("new", "old", false, problem), "old", problem);
    }
  });

  it("asks for a new analysis when the file was refused, not when it may have been sent", () => {
    assert.equal(refusesTheFile(REFUSED["file no longer fits"]), true);
    assert.equal(refusesTheFile(new HubApiError("GCODE_MODEL_UNKNOWN", 409)), true);
    assert.equal(refusesTheFile(REFUSED["bed not confirmed"]), false);
    assert.equal(
      refusesTheFile(new HubApiError("QUEUE_PRINTER_INCOMPATIBLE", 422, { sentToPrinter: true })),
      false,
    );
    for (const err of Object.values({ ...UNCLEAR, ...SENT_BEFORE })) {
      assert.equal(refusesTheFile(err), false);
    }
  });

  it("tells the person to check before sending again", () => {
    const { upload, errors } = STRINGS;
    assert.match(upload.startUnconfirmed, /Confira a impressora antes de enviar de novo/);
    assert.match(upload.enqueueUnconfirmed, /Confira a fila antes de enviar de novo/);
    const inUse = new HubApiError("PRINTER_START_CONFLICT", 409, { stagedUploadId: "p1" });
    assert.match(inUse.userMessage, /ainda está em andamento\. Confira a impressora e a fila/);
    for (const text of [upload.sendAttemptedDesc, errors.STAGED_UPLOAD_USED, errors.STAGED_UPLOAD_EXPIRED]) {
      assert.match(text, /confira a impressora e a fila\..*escolha o arquivo de novo/i);
    }
  });
});
