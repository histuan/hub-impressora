import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PrinterWithStatus } from "../src/api/types.js";
import {
  useUploadTarget,
  type UploadTargetState,
} from "../src/pages/upload/use-upload-target.js";

const NOTHING: UploadTargetState = {
  confirmWarnings: false,
  overrideQueue: false,
  duplicateConflict: false,
  allowDuplicate: false,
  bedExpired: false,
  bedModalOpen: false,
};
const EVERYTHING: UploadTargetState = {
  confirmWarnings: true,
  overrideQueue: true,
  duplicateConflict: true,
  allowDuplicate: true,
  bedExpired: true,
  bedModalOpen: true,
};

const fleet = (...ids: string[]) => ids.map((id) => ({ profile: { id } }) as PrinterWithStatus);

interface Props {
  printers: PrinterWithStatus[];
  preselectPrinterId?: string;
}

let root: Root;
let page: ReturnType<typeof useUploadTarget>;
let changes: number;

/** The page below draws nothing, so React needs no more DOM than this. */
function newRoot(): Root {
  const ownerDocument = { nodeType: 9, activeElement: null, defaultView: window, addEventListener() {} };
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument, addEventListener() {} };
  return createRoot(container as unknown as HTMLElement);
}

function Page({ printers, preselectPrinterId }: Props) {
  page = useUploadTarget({
    printers,
    preselectPrinterId,
    onPrinterChange: () => {
      changes += 1;
    },
  });
  return null;
}

const show = (props: Props) => act(async () => root.render(createElement(Page, props)));
const accept = (state: Partial<UploadTargetState> = EVERYTHING) =>
  act(async () => page.updateTarget(state));

function assertClean(printerId: string) {
  assert.deepEqual(page.target, { printerId, ...NOTHING });
}

beforeEach(() => {
  Object.assign(globalThis, {
    window: { HTMLIFrameElement: class {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  root = newRoot();
  changes = 0;
});

afterEach(async () => {
  await act(async () => root.unmount());
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("useUploadTarget: what was accepted for a printer stays with it", () => {
  it("starts over when the printer is removed and the page falls back to another", async () => {
    await show({ printers: fleet("a", "b") });
    await act(async () => page.selectPrinter("a"));
    await accept();
    assert.deepEqual(page.target, { printerId: "a", ...EVERYTHING });

    await show({ printers: fleet("b") });
    assertClean("b");
  });

  it("starts over when the address asks for another printer", async () => {
    await show({ printers: fleet("a", "b"), preselectPrinterId: "a" });
    await accept();
    await show({ printers: fleet("a", "b"), preselectPrinterId: "b" });
    assertClean("b");
  });

  it("starts over when the analysis recommends another printer", async () => {
    await show({ printers: fleet("a", "b") });
    await accept();
    await act(async () => {
      assert.deepEqual(page.followRecommendation("b"), { printerId: "b", pinned: false });
    });
    assertClean("b");
  });

  it("starts over when the person chooses, and does not bring back the old answers", async () => {
    await show({ printers: fleet("a", "b") });
    await accept();
    await act(async () => page.selectPrinter("b"));
    assertClean("b");
    await act(async () => page.selectPrinter("a"));
    assertClean("a");
  });

  it("starts over when a file is picked or removed", async () => {
    await show({ printers: fleet("a", "b") });
    await accept();
    await act(async () => page.resetTarget());
    assertClean("a");
  });

  it("does not give a late answer about one printer to the next", async () => {
    await show({ printers: fleet("a", "b") });
    const { updateTarget } = page;
    await act(async () => page.selectPrinter("b"));
    await act(async () => updateTarget({ duplicateConflict: true, bedExpired: true }));
    assertClean("b");
  });

  it("accepts again for the new printer, one thing at a time", async () => {
    await show({ printers: fleet("a", "b") });
    await accept();
    await show({ printers: fleet("b") });
    await accept({ confirmWarnings: true });
    assert.deepEqual(page.target, { printerId: "b", ...NOTHING, confirmWarnings: true });
    await accept({ overrideQueue: true });
    assert.deepEqual(page.target, {
      printerId: "b",
      ...NOTHING,
      confirmWarnings: true,
      overrideQueue: true,
    });
  });
});

describe("useUploadTarget: what does not change the printer keeps what was accepted", () => {
  const kept = { printerId: "a", ...EVERYTHING };

  it("another printer removed, added or changed", async () => {
    await show({ printers: fleet("a", "b") });
    await accept();
    changes = 0;
    await show({ printers: fleet("c", "a") });
    assert.deepEqual(page.target, kept);
    assert.equal(changes, 0);
  });

  it("no printers for a moment", async () => {
    await show({ printers: fleet("a", "b") });
    await accept();
    await show({ printers: [] });
    await show({ printers: fleet("b", "a") });
    assert.deepEqual(page.target, kept);
  });

  it("the address or the analysis naming the same printer", async () => {
    await show({ printers: fleet("a", "b") });
    await accept();
    changes = 0;
    await act(async () => void page.followRecommendation("a"));
    await act(async () => void page.followRecommendation(null));
    await show({ printers: fleet("a", "b"), preselectPrinterId: "a" });
    assert.deepEqual(page.target, kept);
    assert.equal(changes, 0);
  });

  it("a recommendation after the person or the address chose", async () => {
    const choices = [
      () => act(async () => page.selectPrinter("a")),
      () => show({ printers: fleet("a", "b"), preselectPrinterId: "a" }),
    ];
    for (const choose of choices) {
      await show({ printers: fleet("a", "b") });
      await choose();
      await accept();
      await act(async () => {
        assert.deepEqual(page.followRecommendation("b"), { printerId: "a", pinned: true });
      });
      assert.deepEqual(page.target, kept);
      await act(async () => root.unmount());
      root = newRoot();
    }
  });
});

describe("useUploadTarget: which printer it is", () => {
  it("is the first one until the address, the analysis or the person says otherwise", async () => {
    await show({ printers: [] });
    assert.equal(page.target.printerId, "");
    await show({ printers: fleet("a", "b", "c") });
    assert.equal(page.target.printerId, "a");
  });

  it("is the one in the address, once per address", async () => {
    await show({ printers: [], preselectPrinterId: "b" });
    await show({ printers: fleet("a", "b"), preselectPrinterId: "b" });
    assert.equal(page.target.printerId, "b");
    await act(async () => page.selectPrinter("a"));
    await show({ printers: fleet("a", "b", "c"), preselectPrinterId: "b" });
    assert.equal(page.target.printerId, "a");
  });

  it("follows the address when the printer on screen is removed at the same time", async () => {
    await show({ printers: fleet("a", "b", "c") });
    await show({ printers: fleet("b", "c"), preselectPrinterId: "c" });
    assert.equal(page.target.printerId, "c");
  });

  it("reports each change of printer once", async () => {
    await show({ printers: fleet("a", "b") });
    changes = 0;
    await show({ printers: fleet("b") });
    assert.equal(changes, 1);
  });
});
