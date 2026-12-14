import { createElement as h, startTransition, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileDropContext, FileDropLayer, NOTICE_TEXT, useDropTarget } from "../src/chat/FileDrop.js";
import type { DropRegistry, DropTake } from "../src/chat/file-drop.js";

/**
 * A drop right after a switch of screens (#361, review 1): React puts the new screen in the page in one commit and
 * runs the passive effects (`useEffect`) in a later task — a browser can hand a drop over in between. The composer's
 * claim and the window's listeners follow the commit itself, so a drop in that gap reaches the screen on view: the new
 * conversation's composer, or the notice of a screen without one — never the screen just left.
 *
 * React DOM and its scheduler run for real, the switches as transitions (the router makes every navigation one); the
 * page around them is a fake with only what React DOM and the drop layer touch. Each drop is fired from a microtask
 * queued while the new screen is committed: after the commit, before React's next task.
 */

class FakeElement extends EventTarget {
  readonly nodeType = 1;
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly nodeName: string;
  readonly tagName: string;
  readonly style = {};
  readonly attrs = new Map<string, string>();
  readonly kids: FakeElement[] = [];
  readonly ownerDocument: FakeDocument;
  textContent = "";
  constructor(tag: string, doc: FakeDocument) {
    super();
    this.nodeName = this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  appendChild(el: FakeElement) {
    this.kids.push(el);
    return el;
  }
  insertBefore(el: FakeElement, before: FakeElement | null) {
    const i = before ? this.kids.indexOf(before) : -1;
    this.kids.splice(i < 0 ? this.kids.length : i, 0, el);
    return el;
  }
  removeChild(el: FakeElement) {
    this.kids.splice(this.kids.indexOf(el), 1);
    return el;
  }
}
class FakeDocument extends EventTarget {
  readonly nodeType = 9;
  readonly activeElement = null;
  readonly body = null;
  readonly defaultView: FakeWindow;
  constructor(win: FakeWindow) {
    super();
    this.defaultView = win;
  }
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  /** No modal is ever open here. */
  querySelectorAll() {
    return [];
  }
}
class FakeWindow extends EventTarget {
  readonly HTMLIFrameElement = class {};
  readonly document: FakeDocument = new FakeDocument(this);
}

/** A file dragged in from outside and dropped on the window (enter, over, drop): whether its default was prevented. */
function drop(win: EventTarget, name: string): boolean {
  const dataTransfer = { types: ["Files"], files: [new File(["x"], name)], dropEffect: "none" };
  let prevented = false;
  for (const type of ["dragenter", "dragover", "drop"]) {
    const e = Object.assign(new Event(type, { cancelable: true }), { dataTransfer });
    win.dispatchEvent(e);
    prevented = e.defaultPrevented;
  }
  return prevented;
}

/** What each conversation's composer took: "A ← a.txt". */
const took: string[] = [];
const takes: Record<string, DropTake> = {};
const takeOf = (id: string) =>
  (takes[id] ??= ({ files }) => took.push(`${id} ← ${files.map((f) => f.name).join(", ")}`));
/** Run once, as the next screen is committed. */
const onShown: { run: ((id: string) => void) | null } = { run: null };

function Composer({ take }: { take: DropTake }) {
  useDropTarget(take);
  return null;
}

/** A screen: a conversation (its composer) or the settings (none). */
function Screen({ id }: { id: string }) {
  useLayoutEffect(() => {
    const run = onShown.run;
    onShown.run = null;
    if (run) queueMicrotask(() => run(id));
  }, [id]);
  return id === "settings" ? null : h(Composer, { take: takeOf(id) });
}

let win: FakeWindow;
let box: FakeElement;
let root: Root;
let reg: DropRegistry;

const tree = (id: string) =>
  h(
    FileDropContext.Provider,
    { value: reg },
    h(Screen, { key: id, id }),
    h(FileDropLayer, { registry: reg }),
  );
/** Until React has done all it has to (its later tasks too). */
const settle = () => new Promise((r) => setTimeout(r, 30));
/** The screen shown — as a transition, as the router does, or not — with a file dropped the moment it is committed. */
const showAndDrop = (id: string, transition: boolean) =>
  new Promise<boolean>((resolve) => {
    onShown.run = (shown) => resolve(drop(win, `on-${shown}.txt`));
    const render = () => root.render(tree(id));
    if (transition) startTransition(render);
    else render();
  });
const notices = () =>
  box.kids.filter((k) => k.attrs.get("data-testid") === "drop-notice").map((k) => k.textContent);

beforeEach(() => {
  win = new FakeWindow();
  Object.assign(globalThis, { window: win, document: win.document });
  box = win.document.createElement("div");
  root = createRoot(box as unknown as Element);
  reg = { current: null };
  took.length = 0;
});

afterEach(async () => {
  root.unmount();
  // React's tasks still due (a failed test leaves some) run on the fakes before they go.
  await settle();
  const g = globalThis as unknown as Record<string, unknown>;
  delete g.window;
  delete g.document;
});

describe("a drop right after a switch of screens reaches the screen on view (#361 review 1)", () => {
  it("the first screen: a drop as soon as it is committed is taken — the window's listeners come with it", async () => {
    expect(await showAndDrop("A", false), "default prevented").toBe(true);
    await settle();
    expect(took).toEqual(["A ← on-A.txt"]);
  });

  it("conversation A → B (a transition): the drop goes to B, never to A", async () => {
    root.render(tree("A"));
    await settle();
    expect(await showAndDrop("B", true), "default prevented").toBe(true);
    await settle();
    expect(took).toEqual(["B ← on-B.txt"]);
  });

  it("conversation → settings (a transition): no composer takes the drop — the notice says where to drop", async () => {
    root.render(tree("B"));
    await settle();
    expect(await showAndDrop("settings", true), "default prevented").toBe(true);
    await settle();
    expect(took).toEqual([]);
    expect(notices()).toEqual([NOTICE_TEXT]);
  });
});
