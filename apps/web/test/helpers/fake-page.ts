import { createElement as h, Fragment, StrictMode, startTransition, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

/**
 * A page for running React DOM in Node (#361): only what React DOM and the drop layer touch — elements (what React
 * DOM sets on them), a document, and a window to fire drag events on.
 */

export class FakeElement extends EventTarget {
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

export class FakeDocument extends EventTarget {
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

/** `true` as a browser reads it, adding a listener or taking it away: `{ capture: true }`. */
const spelled = <T extends EventListenerOptions>(o?: boolean | T) =>
  typeof o === "boolean" ? { capture: o } : o;

export class FakeWindow extends EventTarget {
  readonly HTMLIFrameElement = class {};
  readonly document: FakeDocument = new FakeDocument(this);
  // Node's EventTarget reads `true` as capture when a listener is added, but only `{ capture }` when one is taken
  // away — a listener added with `true` would stay for good. A browser takes it away (review 2 of #361).
  override addEventListener(
    type: string,
    fn: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    super.addEventListener(type, fn, spelled(options));
  }
  override removeEventListener(
    type: string,
    fn: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    super.removeEventListener(type, fn, spelled(options));
  }
}

/**
 * The fake page as the globals React DOM and the drop layer read, with a root element to render into. The globals
 * stay after a test — React may still run a task it queued, which reads `window.event` — and end with the test file
 * (vitest runs each file on its own).
 */
export function fakePage() {
  const win = new FakeWindow();
  Object.assign(globalThis, { window: win, document: win.document });
  return { win, box: win.document.createElement("div") };
}

/** The drag of a file from outside, as the window sees it. */
const filesDrag = (name: string) => ({
  types: ["Files"],
  files: [new File(["x"], name, { type: "text/plain" })],
  dropEffect: "none",
});

/** One drag event of a file (`name`) fired on the window: whether its default was prevented. */
export function fire(win: EventTarget, type: string, name = "file.txt"): boolean {
  const e = Object.assign(new Event(type, { cancelable: true }), { dataTransfer: filesDrag(name) });
  win.dispatchEvent(e);
  return e.defaultPrevented;
}

/** A file dragged in from outside and dropped (enter, over, drop): whether the drop's default was prevented. */
export function drop(win: EventTarget, name: string): boolean {
  const dataTransfer = filesDrag(name);
  let prevented = false;
  for (const type of ["dragenter", "dragover", "drop"]) {
    const e = Object.assign(new Event(type, { cancelable: true }), { dataTransfer });
    win.dispatchEvent(e);
    prevented = e.defaultPrevented;
  }
  return prevented;
}

/** Its passive effect ends the wait for tick `n`: it comes last, so every other passive effect of its commit ran. */
function Tick({ n, done }: { n: number; done: Map<number, () => void> }) {
  useEffect(() => {
    const end = done.get(n);
    done.delete(n);
    end?.();
  }, [n, done]);
  return null;
}

/**
 * React DOM rendering `view()` (read again for every render) on a fresh fake page — in StrictMode if asked. Waits
 * are on React's own signals, never on time: `caughtUp` renders with a new tick and resolves once that commit (with
 * every update queued before it) has run its passive effects, StrictMode's second run of them included.
 */
export function stage(view: () => ReactNode, strict = false) {
  const { win, box } = fakePage();
  const root = createRoot(box as unknown as Element);
  const done = new Map<number, () => void>();
  let n = 0;
  let gone = false;
  const tree = () => h(strict ? StrictMode : Fragment, null, view(), h(Tick, { n, done }));
  const caughtUp = () => {
    const mine = ++n;
    const end = new Promise<void>((resolve) => done.set(mine, resolve));
    root.render(tree());
    return end;
  };
  return {
    win,
    box,
    caughtUp,
    /** Renders now, not waiting. */
    render: () => root.render(tree()),
    /** Renders as a transition — the way the router switches screens — not waiting. */
    switchTo: () => startTransition(() => root.render(tree())),
    unmount: () => {
      if (gone) return;
      gone = true;
      root.unmount();
    },
  };
}
