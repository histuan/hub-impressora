import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HubApiError } from "../src/api/types.js";
import {
  mayHaveBeenSent,
  PickedFileSender,
  previewProblemAfter,
  sendErrorMessage,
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
/** An answer that proves that nothing was sent. */
const REFUSED = {
  "bed not confirmed": new HubApiError("BED_NOT_CONFIRMED", 409, { sentToPrinter: false }),
  "printer offline": new HubApiError("PRINTER_OFFLINE", 503, { sentToPrinter: false }),
  "invalid request": new HubApiError("VALIDATION_ERROR", 400),
  "expired preview": new HubApiError("STAGED_UPLOAD_EXPIRED", 409),
  "preview in use": new HubApiError("PRINTER_START_CONFLICT", 409),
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

  for (const [name, err] of Object.entries({ ...UNCLEAR, ...REFUSED })) {
    it(`sends one request per click: ${name}`, async () => {
      const { sent } = await openPage().send("p1", err);
      assert.deepEqual(sent, ["p1"]);
    });
  }

  for (const [name, err] of Object.entries(UNCLEAR)) {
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
    for (const [name, err] of Object.entries(REFUSED)) assert.equal(say(err), err.userMessage, name);
  });

  it("keeps a message that already explains what happened at the printer", () => {
    const queued = new HubApiError("ADAPTER_ERROR", 502, {
      reason: "MOONRAKER_PRINT_QUEUED",
      sentToPrinter: true,
    });
    assert.match(say(queued), /fila interna da impressora/);
    // The printer got the file and answered that it did not start: known, but already sent.
    const refusedByPrinter = new HubApiError("PRINTER_OFFLINE", 503, {
      preStartConfirmedNotStarted: true,
      sentToPrinter: true,
    });
    assert.equal(say(refusedByPrinter), refusedByPrinter.userMessage);
    assert.equal(mayHaveBeenSent(refusedByPrinter), true);
  });

  it("stops calling the preview ready once it cannot be sent", () => {
    for (const err of Object.values(UNCLEAR)) {
      assert.equal(previewProblemAfter(err, null), "attempted");
    }
    const used = new HubApiError("STAGED_UPLOAD_USED", 409);
    assert.equal(previewProblemAfter(used, null), "attempted");
    assert.equal(previewProblemAfter(REFUSED["expired preview"], null), "expired");
    assert.equal(previewProblemAfter(REFUSED["expired preview"], "attempted"), "attempted");
    assert.equal(previewProblemAfter(REFUSED["bed not confirmed"], null), null);
    assert.equal(previewProblemAfter(REFUSED["bed not confirmed"], "expired"), "expired");
  });

  it("tells the person to check before sending again", () => {
    const { upload, errors } = STRINGS;
    assert.match(upload.startUnconfirmed, /Confira a impressora antes de enviar de novo/);
    assert.match(upload.enqueueUnconfirmed, /Confira a fila antes de enviar de novo/);
    const inUse = new HubApiError("PRINTER_START_CONFLICT", 409, { stagedUploadId: "p1" });
    assert.match(inUse.userMessage, /ainda está em andamento\. Confira a impressora/);
    for (const text of [upload.previewProblemHint.attempted, errors.STAGED_UPLOAD_USED, errors.STAGED_UPLOAD_EXPIRED]) {
      assert.match(text, /confira a impressora e a fila\..*escolha o arquivo de novo/i);
    }
  });
});
