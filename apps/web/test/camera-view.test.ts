import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { advanceSessionEpoch } from "../src/api/client.js";
import type { PrinterWithStatus } from "../src/api/types.js";
import {
  CameraView,
  type CameraLoadState,
  type CameraViewProps,
} from "../src/components/CameraView.js";
import { STRINGS } from "../src/strings/pt-br.js";

/** Only what React and the camera schedule touch. A new photo address drops the old request, as in a browser. */
class FakeNode {
  nodeType = 1;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: object) => void>>();
  style = {};
  text = "";
  namespaceURI = "http://www.w3.org/1999/xhtml";
  constructor(
    readonly nodeName: string,
    readonly ownerDocument: object,
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.text + this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    this.text = value;
  }
  set nodeValue(value: string) {
    this.text = value;
  }
  set src(value: string) {
    this.setAttribute("src", value);
  }
  appendChild(node: FakeNode) {
    return this.insertBefore(node, null);
  }
  insertBefore(node: FakeNode, next: FakeNode | null) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const at = next ? this.childNodes.indexOf(next) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name: string, value: string) {
    if (name === "src" && this.attributes.get("src") !== value) askHub(this, value);
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(type: string, listener: (event: object) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener() {}
  closest() {
    let node: FakeNode | null = this;
    while (node && node.nodeName !== "dialog") node = node.parentNode;
    return node;
  }
  all(name: string): FakeNode[] {
    return this.childNodes.flatMap((node) => [
      ...(node.nodeName === name ? [node] : []),
      ...node.all(name),
    ]);
  }
}

interface Photo {
  printer: string;
  at: number;
  end?: "load" | "error" | "dropped";
}

let root: Root;
let page: FakeNode;
let photos: Photo[];
let onScreen: Set<string>;
let watched: Map<FakeNode, (entries: object[]) => void>;
let onVisibility: Set<() => void>;
let intervals: Set<NodeJS.Timeout>;
/** How long the Hub takes and what it answers, by printer. */
let hub: (printer: string) => { ms: number; answer: "load" | "error" };
let doc: { visibilityState: string };

const pending = new WeakMap<FakeNode, Photo>();

function askHub(image: FakeNode, url: string) {
  const previous = pending.get(image);
  if (previous && !previous.end) previous.end = "dropped";
  const photo: Photo = { printer: url.split("/")[3]!, at: Date.now() };
  photos.push(photo);
  pending.set(image, photo);
  const { ms, answer } = hub(photo.printer);
  setTimeout(() => {
    if (photo.end || !page.all("img").includes(image)) return;
    photo.end = answer;
    for (const listener of image.listeners.get(answer) ?? []) {
      listener({ type: answer, target: image });
    }
  }, ms);
}

function printer(id: string, state = "printing", hasCamera = true): PrinterWithStatus {
  return {
    hasCamera,
    profile: { id, name: id, bedState: "occupied" },
    status: { state },
  } as unknown as PrinterWithStatus;
}

type View = Partial<CameraViewProps> & {
  id: string;
  state?: string;
  hasCamera?: boolean;
  inDialog?: boolean;
  /** Keeps the same view on the page when the printer in it changes. */
  slot?: string;
};

const card = (id: string, extra: Partial<View> = {}): View => ({
  id,
  compact: true,
  autoRefreshMs: 2500,
  onExpand: () => {},
  ...extra,
});
const cards = (count: number) => Array.from({ length: count }, (_, i) => card(`p${i}`));

const show = (...views: View[]) =>
  act(async () =>
    root.render(
      createElement(
        Fragment,
        null,
        views.map(({ id, state, hasCamera, inDialog, slot = id, ...props }) => {
          const view = createElement(CameraView, { printer: printer(id, state, hasCamera), ...props });
          return createElement(inDialog ? "dialog" : "section", { key: `${slot}:${inDialog}`, id }, view);
        }),
      ),
    ),
  );

/** Tells the page which cards are on screen, as the browser does after layout. */
const scrollTo = (...ids: string[]) =>
  act(async () => {
    onScreen = new Set(ids);
    for (const [node, notify] of watched) {
      notify([{ target: node, isIntersecting: onScreen.has(node.parentNode!.attributes.get("id")!) }]);
    }
  });

async function wait(ms: number) {
  for (let passed = 0; passed < ms; passed += 50) {
    await act(async () => mock.timers.tick(50));
  }
}

async function setTab(visibilityState: "visible" | "hidden") {
  await act(async () => {
    doc.visibilityState = visibilityState;
    for (const listener of onVisibility) listener();
  });
}

const of = (id: string) => photos.filter((photo) => photo.printer === id);
const box = (id: string) =>
  [...page.all("dialog"), ...page.all("section")].find((node) => node.attributes.get("id") === id)!;
const press = (id: string, button = 0) =>
  act(async () => {
    const target = box(id).all("button")[button]!;
    for (const listener of page.listeners.get("click") ?? []) {
      listener({ type: "click", target, button: 0, stopPropagation() {}, preventDefault() {} });
    }
  });

function busiestMinute() {
  return Math.max(...photos.map(({ at }) => photos.filter((p) => p.at >= at && p.at < at + 60_000).length));
}

beforeEach(() => {
  // The schedule outlives a page, so each test is a new session on the same clock.
  advanceSessionEpoch();
  mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: Date.parse("2026-12-29T12:00:00.000Z"),
  });
  mock.method(performance, "now", () => Date.now());
  photos = [];
  watched = new Map();
  onVisibility = new Set();
  intervals = new Set();
  hub = () => ({ ms: 50, answer: "load" });
  const document = {
    nodeType: 9,
    activeElement: null,
    visibilityState: "visible",
    createElement: (name: string) => new FakeNode(name, document),
    createElementNS: (_ns: string, name: string) => new FakeNode(name, document),
    createTextNode: (text: string) => Object.assign(new FakeNode("#text", document), { nodeType: 3, text }),
    querySelector: () => page.all("dialog")[0] ?? null,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") onVisibility.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => onVisibility.delete(listener),
    defaultView: null as unknown,
  };
  doc = document;
  const window = {
    HTMLIFrameElement: class {},
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (id: NodeJS.Timeout) => clearTimeout(id),
    setInterval: (...args: Parameters<typeof setInterval>) => {
      const id = setInterval(...args);
      intervals.add(id);
      return id;
    },
    clearInterval: (id: NodeJS.Timeout) => {
      intervals.delete(id);
      clearInterval(id);
    },
  };
  document.defaultView = window;
  Object.assign(globalThis, {
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
    IntersectionObserver: class {
      constructor(private readonly notify: (entries: object[]) => void) {}
      observe = (node: FakeNode) => void watched.set(node, this.notify);
      unobserve = (node: FakeNode) => void watched.delete(node);
      disconnect = () => watched.clear();
    },
  });
  page = new FakeNode("main", document);
  root = createRoot(page as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  mock.timers.reset();
  mock.restoreAll();
  for (const name of ["window", "document", "IntersectionObserver", "IS_REACT_ACT_ENVIRONMENT"]) {
    Reflect.deleteProperty(globalThis, name);
  }
});

describe("CameraView: how often a page asks for photos", () => {
  it("asks only for the cards on screen, and at once for one that comes into view", async () => {
    await show(...cards(10));
    await scrollTo("p0", "p1");
    await wait(20_000);
    assert.deepEqual(new Set(photos.map((photo) => photo.printer)), new Set(["p0", "p1"]));

    const before = Date.now();
    await scrollTo("p8", "p9");
    assert.deepEqual([of("p8")[0]?.at, of("p9")[0]?.at], [before, before]);
    await wait(10_000);
    assert.ok([...of("p0"), ...of("p1")].every((photo) => photo.at <= before));
  });

  it("leaves room for a second page when ten cards are on screen, and keeps all of them current", async () => {
    await show(...cards(10));
    await scrollTo(...cards(10).map(({ id }) => id));
    await wait(180_000);
    assert.ok(busiestMinute() <= 48, `${busiestMinute()} photos in a minute`);
    for (const { id } of cards(10)) {
      const gaps = of(id).slice(1).map((photo, i) => photo.at - of(id)[i]!.at);
      assert.ok(Math.max(...gaps) < 20_000, `${id} waited ${Math.max(...gaps)} ms`);
    }
    assert.doesNotMatch(page.textContent, new RegExp(STRINGS.camera.stale));
  });

  it("waits for a slow photo instead of dropping it", async () => {
    hub = () => ({ ms: 3_500, answer: "load" });
    await show(card("p0"));
    await scrollTo("p0");
    await wait(20_000);
    assert.ok(photos.length >= 5);
    assert.ok(photos.slice(0, -1).every((photo) => photo.end === "load"));
  });

  it("asks again when a photo never arrives", async () => {
    hub = () => ({ ms: photos.length === 1 ? 3_600_000 : 50, answer: "load" });
    await show(card("p0"));
    await scrollTo("p0");
    await wait(29_000);
    assert.equal(photos.length, 1);
    await wait(2_000);
    assert.deepEqual(photos.map((photo) => photo.end), ["dropped", "load"]);
  });

  it("stops in a hidden tab and asks again on return, except for an offline printer", async () => {
    await show(card("p0"), card("idle", { autoRefreshMs: 0 }), card("off", { state: "offline" }));
    await scrollTo("p0", "idle", "off");
    await wait(4_000);
    assert.equal(of("off").length, 1);
    await setTab("hidden");
    const before = photos.length;
    await wait(60_000);
    assert.equal(photos.length, before);
    await setTab("visible");
    assert.deepEqual(photos.slice(before).map((photo) => photo.printer).sort(), ["idle", "p0"]);
  });

  it("asks for nothing more once the page is gone", async () => {
    await show(...cards(3));
    await scrollTo("p0", "p1", "p2");
    await wait(5_000);
    const before = photos.length;
    await show();
    await setTab("visible");
    await wait(30_000);
    assert.equal(photos.length, before);
    assert.deepEqual([watched.size, onVisibility.size, intervals.size], [0, 0, 0]);
  });
});

describe("CameraView: the enlarged photo and the ones someone asks for", () => {
  const enlarged = (extra: Partial<View> = {}): View => ({
    id: "p0",
    autoRefreshMs: 2500,
    inDialog: true,
    showRefreshButton: true,
    ...extra,
  });

  it("keeps the cards behind a dialog quiet and gives the enlarged one its full pace", async () => {
    await show(...cards(10));
    await scrollTo(...cards(10).map(({ id }) => id));
    await wait(10_000);
    const opened = photos.length;
    const openedAt = Date.now();
    await show(...cards(10), enlarged());
    await wait(30_000);
    const during = photos.slice(opened);
    assert.ok(during[0]!.at - openedAt <= 250);
    assert.ok(during.every((photo) => photo.printer === "p0"));
    assert.ok(during.length >= 10 && during.length <= 13, `${during.length} photos`);

    await show(...cards(10));
    await wait(1_000);
    assert.ok(photos.slice(opened + during.length).some((photo) => photo.printer !== "p0"));
  });

  it("starts every requested photo at once and lets the cards back in soon after a run of them", async () => {
    const ids = cards(10).map(({ id }) => id);
    await show(...cards(10));
    await scrollTo(...ids);
    await wait(60_000);
    await show(...cards(10), enlarged());
    const asked = photos.length;
    for (let i = 0; i < 25; i += 1) {
      await press("p0");
      assert.equal(photos.length, asked + i + 1);
      await wait(50);
    }
    await show(...cards(10));
    const closed = Date.now();
    for (let passed = 0; passed < 60_000; passed += 1_000) {
      await wait(1_000);
      assert.doesNotMatch(page.textContent, new RegExp(STRINGS.camera.stale));
    }
    const pause = photos.find((photo) => photo.at > closed)!.at - closed;
    assert.ok(pause >= 3_000 && pause <= 5_000, `the cards paused for ${pause} ms`);
    // A second page may take 48 of the 120 photos that the Hub accepts in a minute.
    assert.ok(busiestMinute() <= 72, `${busiestMinute()} photos in a minute`);
  });

  it("starts a requested photo at once, over a slow one, and reports it when it arrives", async () => {
    const reports: number[] = [];
    const states: CameraLoadState[] = [];
    hub = () => ({ ms: 3_500, answer: "load" });
    await show(
      enlarged({
        autoRefreshMs: 0,
        onRefreshed: () => reports.push(Date.now()),
        onLoadStateChange: (state) => states.push(state),
      }),
    );
    await wait(1_000);
    const asked = Date.now();
    await press("p0");
    assert.deepEqual(photos.map((photo) => photo.end), ["dropped", undefined]);
    assert.equal(photos[1]!.at, asked);
    await wait(3_400);
    assert.deepEqual([reports, states.includes("loaded")], [[], false]);
    await wait(100);
    assert.deepEqual([reports, states.at(-1)], [[asked + 3_500], "loaded"]);

    await wait(20_000);
    assert.equal(photos.length, 2);
    await press("p0");
    assert.equal(states.at(-1), "loading");
  });
});

describe("CameraView: another account, another page and another printer", () => {
  it("gives a new account its own pace right after someone else's run of requests", async () => {
    await show({ id: "p0", showRefreshButton: true });
    for (let i = 0; i < 30; i += 1) await press("p0");
    await show();
    advanceSessionEpoch();

    await show(...cards(10));
    const before = photos.length;
    await scrollTo(...cards(10).map(({ id }) => id));
    assert.equal(photos.length - before, 8);
  });

  it("does not start a new run of photos when the same account changes page", async () => {
    for (let visit = 0; visit < 10; visit += 1) {
      await show(...cards(10));
      await scrollTo(...cards(10).map(({ id }) => id));
      await wait(3_000);
      await show();
    }
    assert.ok(busiestMinute() <= 48, `${busiestMinute()} photos in a minute`);
  });

  const single = (extra: Partial<View> = {}): View => ({
    id: "p0",
    slot: "single",
    autoRefreshMs: 2500,
    showRefreshButton: true,
    ...extra,
  });
  const clock = /\d{2}:\d{2}/;

  it("starts over when a camera goes away and comes back", async () => {
    const reports: number[] = [];
    const states: CameraLoadState[] = [];
    const view = single({
      state: "idle",
      autoRefreshMs: 0,
      onRefreshed: () => reports.push(Date.now()),
      onLoadStateChange: (state) => states.push(state),
    });
    await show(view);
    await scrollTo("p0");
    await wait(1_000);
    assert.match(box("p0").textContent, clock);
    hub = () => ({ ms: 2_000, answer: "load" });
    await press("p0");
    await show({ ...view, hasCamera: false });
    assert.equal(states.at(-1), "unavailable");

    await show(view);
    await scrollTo();
    await wait(5_000);
    assert.equal(photos.length, 2);
    assert.equal(box("p0").all("img").length, 0);
    assert.doesNotMatch(box("p0").textContent, clock);

    await scrollTo("p0");
    assert.equal(photos.length, 3);
    await wait(2_000);
    assert.match(box("p0").textContent, clock);
    assert.deepEqual([states.at(-1), reports], ["loaded", []]);
  });

  it("shows nothing of the previous printer when the view changes to another one", async () => {
    await show(single());
    await scrollTo("p0");
    await wait(1_000);
    assert.equal(box("p0").all("img").length, 1);
    await show(single({ id: "p1" }));
    await scrollTo();
    await wait(5_000);
    assert.deepEqual([of("p1").length, box("p1").all("img").length], [0, 0]);
    assert.doesNotMatch(box("p1").textContent, clock);
    await scrollTo("p1");
    assert.equal(of("p1").length, 1);
  });
});

describe("CameraView: what stays on screen", () => {
  it("keeps the photo while the next one loads, and the failure until a photo arrives", async () => {
    await show(card("p0"));
    await scrollTo("p0");
    await wait(100);
    const image = box("p0").all("img")[0]!;
    const { noSignal } = STRINGS.camera;
    hub = () => ({ ms: 2_000, answer: "error" });
    await wait(4_000);
    assert.equal(photos.length, 2);
    assert.equal(box("p0").all("img")[0], image);
    assert.doesNotMatch(box("p0").textContent, new RegExp(noSignal));

    await wait(800);
    assert.equal(photos[1]!.end, "error");
    assert.match(box("p0").textContent, new RegExp(noSignal));
    assert.ok(image.attributes.has("hidden"));
    hub = () => ({ ms: 2_000, answer: "load" });
    await wait(1_000);
    assert.equal(photos.length, 3);
    assert.match(box("p0").textContent, new RegExp(noSignal));
    await wait(2_000);
    assert.doesNotMatch(box("p0").textContent, new RegExp(noSignal));
    assert.ok(!image.attributes.has("hidden"));
  });
});
