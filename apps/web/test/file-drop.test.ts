import { describe, expect, it } from "vitest";
import { FOLDER_TEXT, chipName, folderChip } from "../src/chat/Attachments.js";
import {
  WATCH_MS,
  bindFileDrop,
  claim,
  decide,
  modalOpen,
  newDrag,
  ownDragType,
  splitDrop,
  type Cover,
  type DropRegistry,
  type DropSurroundings,
  type Dropped,
} from "../src/chat/file-drop.js";

/**
 * Files dropped anywhere on a screen (#361, spec v2): which drags are taken, where they go, when the cover shows and
 * goes. The window, the timer and the events are fakes — the e2e (`e2e/file-drop.spec.ts`) drives the real page.
 */

const OWN = ownDragType("page1");

describe("decide", () => {
  const files = ["Files"];
  it("takes only files from outside the page", () => {
    expect(decide(files, { own: OWN, blocked: false, target: true })).toBe("attach");
    expect(decide(["text/plain"], { own: OWN, blocked: false, target: true })).toBe("ignore");
    expect(decide(["text/uri-list", "text/plain"], { own: OWN, blocked: false, target: true })).toBe(
      "ignore",
    );
    // A drag that started on this page (a picture or link of an answer) — even with a file in it.
    expect(decide(["Files", OWN], { own: OWN, blocked: false, target: true })).toBe("ignore");
    // Another page's own type is not ours: a file from another tab is a file from outside.
    expect(decide(["Files", ownDragType("page2")], { own: OWN, blocked: false, target: true })).toBe(
      "attach",
    );
  });
  it("a covered screen blocks the default only; a screen without a composer gives the notice (C5, supplement ②)", () => {
    expect(decide(files, { own: OWN, blocked: true, target: true })).toBe("block");
    expect(decide(files, { own: OWN, blocked: true, target: false })).toBe("block");
    expect(decide(files, { own: OWN, blocked: false, target: false })).toBe("notice");
  });
});

describe("modalOpen (supplement ①)", () => {
  /** An element as the page has it: its tag, classes and attributes. */
  type El = { tag: string; cls?: string[]; attrs?: Record<string, string> };
  /**
   * Whether `el` matches `selector` — compound selectors (`tag`, `.class`, `[attr]`, `[attr="value"]`) joined by
   * commas, all the check uses. Any other selector throws: a change of the check's selectors is read, never passed by.
   */
  const matches = (el: El, selector: string) =>
    selector.split(",").some((part) => {
      const m = /^([a-z]+)?((?:\.[\w-]+|\[[\w-]+(?:="[^"]*")?\])*)$/.exec(part.trim());
      if (!m || !part.trim()) throw new Error(`a selector this fake does not read: ${part.trim()}`);
      if (m[1] && m[1] !== el.tag) return false;
      for (const [, cls, attr, value] of m[2]!.matchAll(/\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)) {
        if (cls && !el.cls?.includes(cls)) return false;
        if (attr) {
          const has = el.attrs?.[attr];
          if (has === undefined || (value !== undefined && has !== value)) return false;
        }
      }
      return true;
    });
  /** A document of these elements: `querySelectorAll` answers by the selector it is given. */
  const doc = (els: El[]) => ({
    querySelectorAll: ((selector: string) =>
      els
        .filter((el) => matches(el, selector))
        .map((el) => ({
          matches: (s: string) => matches(el, s),
        }))) as unknown as Document["querySelectorAll"],
  });
  // As the app draws them (ReferencesExport.tsx, MermaidBlock.tsx, App.tsx, Sidebar.tsx).
  const references: El = { tag: "dialog", cls: ["refs-dialog"], attrs: { open: "" } };
  const closedDialog: El = { tag: "dialog", cls: ["refs-dialog"] };
  const zoom: El = { tag: "div", cls: ["mmd-zoom"], attrs: { role: "dialog", "aria-modal": "true" } };
  const lock: El = { tag: "div", cls: ["auth-lock"], attrs: { role: "alertdialog", "aria-modal": "true" } };
  const openDrawer: El = {
    tag: "aside",
    cls: ["side", "drawer-open"],
    attrs: { role: "dialog", "aria-modal": "true" },
  };
  const sidebar: El = { tag: "aside", cls: ["side"] };
  const notModal: El = { tag: "div", attrs: { role: "dialog", "aria-modal": "false" } };

  it("the fake reads selectors as a browser does", () => {
    expect(matches(zoom, '[aria-modal="true"]')).toBe(true);
    expect(matches(notModal, '[aria-modal="true"]')).toBe(false);
    expect(matches(closedDialog, "dialog[open]")).toBe(false);
    expect(matches(openDrawer, "aside.side")).toBe(true);
    expect(matches(zoom, "aside.side")).toBe(false);
    expect(() => matches(zoom, "main > div")).toThrow();
  });
  it("an open dialog or an aria-modal window (diagram zoom, sign-in lock) covers the screens", () => {
    expect(modalOpen(doc([]))).toBe(false);
    expect(modalOpen(doc([sidebar, notModal, closedDialog]))).toBe(false);
    expect(modalOpen(doc([references]))).toBe(true);
    expect(modalOpen(doc([zoom]))).toBe(true);
    expect(modalOpen(doc([lock]))).toBe(true);
  });
  it("the narrow screen's open sidebar drawer does not — a drop on it attaches", () => {
    expect(modalOpen(doc([openDrawer]))).toBe(false);
    expect(modalOpen(doc([openDrawer, references]))).toBe(true);
    expect(modalOpen(doc([openDrawer, zoom]))).toBe(true);
  });
});

/** A `DataTransferItem` of a file or a folder, as a browser hands a drop from outside over. */
const item = (f: File | null, dir = false) => ({
  kind: "file",
  getAsFile: () => (dir ? null : f),
  webkitGetAsEntry: () => (f || dir ? { isDirectory: dir } : null),
});
const file = (name: string) => new File(["x"], name, { type: "text/plain" });

describe("splitDrop (C13)", () => {
  it("files and folders apart, in one go", () => {
    const a = file("a.txt");
    const b = file("b.txt");
    const items = [item(a), item(null, true), item(b), item(null, true)];
    const d = splitDrop({ items, files: [a, file("폴더"), b, file("폴더2")] });
    expect(d.files).toEqual([a, b]);
    expect(d.folders).toBe(2);
  });
  it("an item without an entry, or whose entry throws, is a file; items of text are skipped", () => {
    const a = file("a.txt");
    const thrower = {
      kind: "file",
      getAsFile: () => a,
      webkitGetAsEntry: () => {
        throw new Error("no entries here");
      },
    };
    const noEntry = { kind: "file", getAsFile: () => a, webkitGetAsEntry: () => null };
    const text = { kind: "string", getAsFile: () => null };
    expect(splitDrop({ items: [thrower, noEntry, text] })).toEqual({ files: [a, a], folders: 0 });
  });
  it("without items (an old browser): the files as they are", () => {
    const a = file("a.txt");
    expect(splitDrop({ files: [a] })).toEqual({ files: [a], folders: 0 });
    expect(splitDrop({ items: [], files: [a] })).toEqual({ files: [a], folders: 0 });
    expect(splitDrop({})).toEqual({ files: [], folders: 0 });
  });
});

describe("folder chips (C13)", () => {
  it("refused from the start — no upload, no place taken — and named '폴더', never the folder's own name", () => {
    const a = folderChip();
    expect(a).toMatchObject({ status: "failed", error: FOLDER_TEXT, folder: true, bytes: 0 });
    expect(a.uploadId).toBeUndefined();
    // #372 C15: a folder is still not taken — a zip of it is.
    expect(FOLDER_TEXT).toBe("폴더는 받지 않아요. zip으로 묶어서 놓아 주세요.");
    expect(chipName({ ...a, name: "비밀폴더" })).toBe("폴더");
    expect(folderChip().key).not.toBe(a.key);
  });
});

describe("claim — one composer at a time", () => {
  it("the last one claimed takes the drops; letting go clears only its own claim", () => {
    const reg: DropRegistry = { current: null };
    const a = () => undefined;
    const b = () => undefined;
    const freeA = claim(reg, a);
    expect(reg.current?.take).toBe(a);
    // The next screen's composer mounts before the last one's cleanup ran: the cleanup must not clear it.
    const freeB = claim(reg, b);
    freeA();
    expect(reg.current?.take).toBe(b);
    freeB();
    expect(reg.current).toBeNull();
  });
});

type FakeTransfer = {
  types: string[];
  dropEffect: string;
  setData(type: string, value: string): void;
  items?: ReturnType<typeof item>[];
  files?: File[];
};
type FakeEvent = {
  type: string;
  target: object;
  dataTransfer: FakeTransfer;
  defaultPrevented: boolean;
  preventDefault(): void;
};

function transfer(types: string[], items: ReturnType<typeof item>[] = []): FakeTransfer {
  return {
    types: [...types],
    dropEffect: "none",
    setData(type) {
      if (!this.types.includes(type)) this.types.push(type);
    },
    items,
    files: items.flatMap((i) => i.getAsFile() ?? []),
  };
}

function setup(state: { blocked?: boolean; target?: boolean } = {}) {
  const listeners = new Map<string, Set<(e: Event) => void>>();
  const captures: boolean[] = [];
  const win = {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject | null, capture?: unknown) {
      captures.push(capture === true);
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn as (e: Event) => void);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject | null) {
      listeners.get(type)?.delete(fn as (e: Event) => void);
    },
  };
  let now = 0;
  const timers = new Map<object, { run: () => void; at: number }>();
  const timer = {
    later: (run: () => void, ms: number) => {
      const h = {};
      timers.set(h, { run, at: now + ms });
      return h;
    },
    cancel: (h: unknown) => void timers.delete(h as object),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [h, t] of [...timers])
      if (t.at <= now) {
        timers.delete(h);
        t.run();
      }
  };
  const covers: Cover[] = [];
  const taken: Dropped[] = [];
  let notices = 0;
  const s = { blocked: false, target: true, ...state };
  const surroundings: DropSurroundings = {
    win,
    timer,
    own: OWN,
    blocked: () => s.blocked,
    target: () => (s.target ? (d: Dropped) => void taken.push(d) : null),
    cover: (c) => void covers.push(c),
    notice: () => void notices++,
  };
  // The drag so far belongs to the page's cover: listeners put on again take it over (review 3).
  const drag = newDrag();
  let stop = bindFileDrop(surroundings, drag);
  const again = () => {
    stop();
    stop = bindFileDrop(surroundings, drag);
  };
  const fire = (type: string, target: object, dt: FakeTransfer): FakeEvent => {
    const e: FakeEvent = {
      type,
      target,
      dataTransfer: dt,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const fn of listeners.get(type) ?? []) fn(e as unknown as Event);
    return e;
  };
  const count = () => [...listeners.values()].reduce((n, set) => n + set.size, 0);
  return {
    fire,
    advance,
    covers,
    taken,
    notices: () => notices,
    s,
    stop: () => stop(),
    again,
    count,
    captures,
    timers: () => timers.size,
  };
}

const el = (name: string) => ({ name, isConnected: true });

describe("bindFileDrop", () => {
  it("listens on the window in the capture phase, and stops cleanly", () => {
    const t = setup();
    expect(t.count()).toBe(6);
    expect(t.captures.every(Boolean)).toBe(true);
    t.fire("dragenter", el("thread"), transfer(["Files"]));
    expect(t.timers()).toBe(1);
    t.stop();
    expect(t.count()).toBe(0);
    expect(t.timers()).toBe(0);
  });

  it("a file over a screen with a composer: the cover with its note, the default blocked, the drop taken once (C1·C3)", () => {
    const t = setup();
    const thread = el("thread");
    const a = file("a.txt");
    const dt = transfer(["Files"], [item(a)]);
    expect(t.fire("dragenter", thread, dt).defaultPrevented).toBe(true);
    expect(t.covers).toEqual(["attach"]);
    const over = t.fire("dragover", thread, dt);
    expect(over.defaultPrevented).toBe(true);
    expect(dt.dropEffect).toBe("copy");
    const drop = t.fire("drop", thread, dt);
    expect(drop.defaultPrevented).toBe(true);
    expect(t.taken).toEqual([{ files: [a], folders: 0 }]);
    expect(t.covers).toEqual(["attach", "off"]);
    expect(t.notices()).toBe(0);
  });

  it("files and folders of one drop go to the composer together (C13)", () => {
    const t = setup();
    const a = file("a.txt");
    t.fire("drop", el("thread"), transfer(["Files"], [item(a), item(null, true)]));
    expect(t.taken).toEqual([{ files: [a], folders: 1 }]);
  });

  it("a screen without a composer: an invisible cover, the default blocked, the notice — nothing taken (C5)", () => {
    const t = setup({ target: false });
    const main = el("main");
    const dt = transfer(["Files"], [item(file("a.txt"))]);
    t.fire("dragenter", main, dt);
    expect(t.covers).toEqual(["catch"]);
    expect(t.fire("dragover", main, dt).defaultPrevented).toBe(true);
    expect(dt.dropEffect).toBe("copy");
    expect(t.fire("drop", main, dt).defaultPrevented).toBe(true);
    expect(t.notices()).toBe(1);
    expect(t.taken).toEqual([]);
    expect(t.covers).toEqual(["catch", "off"]);
  });

  it("a modal or the sign-in check: the default blocked with no drop effect — no cover, no notice, nothing taken (C5 b·c)", () => {
    const t = setup({ blocked: true });
    const thread = el("thread");
    const dt = transfer(["Files"], [item(file("a.txt"))]);
    expect(t.fire("dragenter", thread, dt).defaultPrevented).toBe(true);
    expect(t.fire("dragover", thread, dt).defaultPrevented).toBe(true);
    expect(dt.dropEffect).toBe("none");
    expect(t.fire("drop", thread, dt).defaultPrevented).toBe(true);
    expect(t.covers).toEqual([]);
    expect(t.notices()).toBe(0);
    expect(t.taken).toEqual([]);
  });

  it("text, links and the page's own drags are left alone (C4)", () => {
    const t = setup();
    const thread = el("thread");
    for (const types of [["text/plain"], ["text/uri-list", "text/plain"]]) {
      const dt = transfer(types);
      for (const type of ["dragenter", "dragover", "drop"])
        expect(t.fire(type, thread, dt).defaultPrevented, `${types[0]} ${type}`).toBe(false);
    }
    // A drag that starts here carries the page's own type from its dragstart on — even with a file in it.
    const own = transfer(["Files"], [item(file("a.txt"))]);
    t.fire("dragstart", el("link"), own);
    expect(own.types).toContain(OWN);
    for (const type of ["dragenter", "dragover", "drop"])
      expect(t.fire(type, thread, own).defaultPrevented, `own ${type}`).toBe(false);
    expect(t.covers).toEqual([]);
    expect(t.taken).toEqual([]);
    expect(t.notices()).toBe(0);
  });

  it("leaving the window from the element first entered hides the cover — before or after it is drawn (C3 a1)", () => {
    const t = setup();
    const thread = el("thread");
    const dt = transfer(["Files"]);
    t.fire("dragenter", thread, dt);
    t.fire("dragleave", thread, dt);
    expect(t.covers).toEqual(["attach", "off"]);
    expect(t.timers()).toBe(0);
  });

  it("moving over the page keeps the cover; leaving from the cover hides it (C3 a2)", () => {
    const t = setup();
    const thread = el("thread");
    const cover = el("cover");
    const dt = transfer(["Files"]);
    t.fire("dragenter", thread, dt);
    // The cover drawn under the pointer: its enter comes before the thread's leave.
    t.fire("dragenter", cover, dt);
    t.fire("dragleave", thread, dt);
    expect(t.covers).toEqual(["attach"]);
    t.fire("dragover", cover, dt);
    t.fire("dragleave", cover, dt);
    expect(t.covers).toEqual(["attach", "off"]);
  });

  it("an element taken out of the page never sends its leave: it does not keep the cover up", () => {
    const t = setup();
    const gone = el("gone");
    const cover = el("cover");
    const dt = transfer(["Files"]);
    t.fire("dragenter", gone, dt);
    t.fire("dragenter", cover, dt);
    gone.isConnected = false;
    t.fire("dragleave", cover, dt);
    expect(t.covers).toEqual(["attach", "off"]);
  });

  it("a drop and the end of a drag hide the cover; text drags' leaves change nothing", () => {
    const t = setup();
    const thread = el("thread");
    const dt = transfer(["Files"]);
    t.fire("dragenter", thread, dt);
    t.fire("dragend", thread, dt);
    expect(t.covers).toEqual(["attach", "off"]);
    t.fire("dragleave", thread, transfer(["text/plain"]));
    expect(t.covers).toEqual(["attach", "off"]);
  });

  it(`the watch: ${WATCH_MS} ms without dragover hides the cover (a leave that never came); dragover keeps it (supplement ⑤)`, () => {
    const t = setup();
    const thread = el("thread");
    const cover = el("cover");
    const dt = transfer(["Files"]);
    t.fire("dragenter", thread, dt);
    t.advance(WATCH_MS - 1);
    t.fire("dragover", thread, dt);
    t.advance(WATCH_MS - 1);
    expect(t.covers).toEqual(["attach"]);
    t.advance(1);
    expect(t.covers).toEqual(["attach", "off"]);
    // Still over the page after all (its dragover goes on): shown again, and its leave from the cover hides it.
    t.fire("dragover", cover, dt);
    expect(t.covers).toEqual(["attach", "off", "attach"]);
    t.fire("dragleave", cover, dt);
    expect(t.covers).toEqual(["attach", "off", "attach", "off"]);
  });

  it("listeners put on again in the middle of a drag take it over: the cover stays until the drag leaves (reviews 2·3)", () => {
    const t = setup();
    const thread = el("thread");
    const dt = transfer(["Files"]);
    t.fire("dragenter", thread, dt);
    t.again();
    // Up as before, one set of listeners, its watch started afresh.
    expect(t.covers).toEqual(["attach"]);
    expect(t.count()).toBe(6);
    expect(t.timers()).toBe(1);
    // Leaving the window from where it came in: taken down — never left up.
    t.fire("dragleave", thread, dt);
    expect(t.covers).toEqual(["attach", "off"]);
    expect(t.timers()).toBe(0);
  });

  it(`listeners put on again start the watch afresh: ${WATCH_MS} ms without dragover still takes the cover down (review 3)`, () => {
    const t = setup();
    t.fire("dragenter", el("thread"), transfer(["Files"]));
    t.advance(WATCH_MS - 1);
    t.again();
    t.advance(WATCH_MS - 1);
    expect(t.covers).toEqual(["attach"]);
    t.advance(1);
    expect(t.covers).toEqual(["attach", "off"]);
  });

  it("stopping for good (the page's cover gone with them) leaves no watch running", () => {
    const t = setup();
    t.fire("dragenter", el("thread"), transfer(["Files"]));
    t.stop();
    expect(t.count()).toBe(0);
    expect(t.timers()).toBe(0);
    // Nothing shown and nothing entered: put on again, they start no watch.
    const quiet = setup();
    quiet.again();
    expect(quiet.timers()).toBe(0);
    expect(quiet.covers).toEqual([]);
  });

  it("the screen decides at each event: a composer gone before the drop gives the notice instead", () => {
    const t = setup();
    const thread = el("thread");
    const dt = transfer(["Files"], [item(file("a.txt"))]);
    t.fire("dragenter", thread, dt);
    t.s.target = false;
    t.fire("drop", thread, dt);
    expect(t.taken).toEqual([]);
    expect(t.notices()).toBe(1);
  });
});
