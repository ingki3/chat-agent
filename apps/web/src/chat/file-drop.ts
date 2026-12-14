/**
 * Files dropped anywhere on a screen (#361): one set of window listeners decides what a drag is and where it goes —
 * the composer of the screen on view (the conversation or the new-chat screen), a notice on a screen without one,
 * nothing at all while a modal or the sign-in check covers the screens. Text, links and drags that start on this page
 * are left to the browser. DOM-free: the window, the modal check, the composer and the timer are given, so the rules
 * are tested without a browser (apps/web/test/file-drop.test.ts); `FileDrop.tsx` binds them to the page.
 */

/** What is done with a drag: left to the browser, its default blocked only, taken by the composer, or a notice. */
export type DropMove = "ignore" | "block" | "attach" | "notice";

/** The drag type every drag that starts on this page carries (set on `dragstart`): never a file from outside. */
export const ownDragType = (pageId: string) => `application/x-agentlee-drag-${pageId}`;

/**
 * Only files from outside the page are taken (D3): a drag without `Files` (text, a link) or one that started here (an
 * answer's picture or link) is left alone. A covered screen blocks the default only; otherwise the composer takes the
 * drop, or — on a screen without one — the page says where to drop.
 */
export function decide(
  types: readonly string[],
  s: { own: string; blocked: boolean; target: boolean },
): DropMove {
  if (!types.includes("Files") || types.includes(s.own)) return "ignore";
  if (s.blocked) return "block";
  return s.target ? "attach" : "notice";
}

/** Open modal windows: dialogs, and `aria-modal` windows (the diagram zoom, the sign-in lock). */
const MODAL = 'dialog[open], [aria-modal="true"]';
/** The narrow screen's open sidebar drawer is `aria-modal` too (Sidebar.tsx) but part of the screen: a place to drop. */
const DRAWER = "aside.side";

/** Whether a modal covers the screens now — the open sidebar drawer is not one. */
export function modalOpen(doc: Pick<Document, "querySelectorAll">): boolean {
  for (const el of doc.querySelectorAll(MODAL)) if (!el.matches(DRAWER)) return true;
  return false;
}

/** What one drop holds: the files, and how many folders (not taken — said on chips of their own). */
export type Dropped = { files: File[]; folders: number };

type DropItem = {
  kind: string;
  getAsFile(): File | null;
  webkitGetAsEntry?(): { isDirectory: boolean } | null;
};
type DropData = {
  items?: { readonly length: number; readonly [i: number]: DropItem } | null;
  files?: ArrayLike<File> | null;
};

/** Whether a dropped item is a folder: only its entry says so (an entry that cannot be read is a file's). */
function isFolder(it: DropItem): boolean {
  try {
    return it.webkitGetAsEntry?.()?.isDirectory === true;
  } catch {
    return false;
  }
}

/**
 * The files and folders of a drop. Read while the drop event is handled — the data is gone after it. A folder shows
 * up only as an entry of its item (`webkitGetAsEntry`); its `File` in `files` is not a file to send. Without items
 * (an old browser) the files are taken as they are.
 */
export function splitDrop(dt: DropData): Dropped {
  const items = dt.items ? Array.from({ length: dt.items.length }, (_, i) => dt.items![i]!) : [];
  const fileItems = items.filter((it) => it.kind === "file");
  const out: Dropped = { files: [], folders: 0 };
  for (const it of fileItems) {
    if (isFolder(it)) out.folders++;
    else {
      const f = it.getAsFile();
      if (f) out.files.push(f);
    }
  }
  if (!out.files.length && !out.folders) out.files = Array.from(dt.files ?? []);
  return out;
}

/** The composer that takes what is dropped on the screen on view — one at a time (#361). */
export type DropTake = (d: Dropped) => void;
export type DropRegistry = { current: { take: DropTake } | null };

/** Makes `take` the composer of the screen; the returned function lets go — only if it is still this one. */
export function claim(reg: DropRegistry, take: DropTake): () => void {
  const mine = { take };
  reg.current = mine;
  return () => {
    if (reg.current === mine) reg.current = null;
  };
}

type Listening = Pick<EventTarget, "addEventListener" | "removeEventListener">;
export type Timer = { later(run: () => void, ms: number): unknown; cancel(handle: unknown): void };
export const browserTimer: Timer = {
  later: (run, ms) => setTimeout(run, ms),
  cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** The cover over the screen while a file is dragged: the note where a composer takes it, invisible elsewhere. */
export type Cover = "off" | "attach" | "catch";

export type DropSurroundings = {
  win: Listening;
  timer: Timer;
  /** This page's own drag type (`ownDragType`). */
  own: string;
  /** A modal or the sign-in check covers the screens now. */
  blocked(): boolean;
  /** The composer of the screen on view, if any. */
  target(): DropTake | null;
  cover(state: Cover): void;
  /** A drop on a screen without a composer. */
  notice(): void;
};

/**
 * No `dragover` for this long while the cover is up: the drag is taken as gone. Only a safety net for a leave event
 * that never comes (browsers send `dragover` at least every 350 ms while a drag is over the page).
 */
export const WATCH_MS = 1000;

/**
 * A drag over the page as far as it got: the elements it entered and has not left, and the cover shown for it. It
 * belongs to the cover (one per page), not to a set of listeners (#361 review 3): listeners put on again — StrictMode's
 * second run of the effects, a change of what they read — carry it on, their watch started afresh. Only the drag
 * ends it: its leave out of the window, its drop or end, or the watch.
 */
export type DragState = { inside: Set<EventTarget>; shown: Cover };
export const newDrag = (): DragState => ({ inside: new Set(), shown: "off" });

/**
 * Listens on the window (capture: before anything on the page) and returns the function that stops. The drag is over
 * the page while some element it entered has not been left — `dragenter` of the next element comes before
 * `dragleave` of the last one — so leaving the window is seen whatever element it leaves from, the first one it
 * entered (the cover not drawn yet) or the cover. `drag`: the drag so far, when these listeners take over from others.
 */
export function bindFileDrop(s: DropSurroundings, drag: DragState = newDrag()): () => void {
  const { inside } = drag;
  let watch: unknown = null;
  const show = (c: Cover) => {
    if (c === drag.shown) return;
    drag.shown = c;
    s.cover(c);
  };
  const stopWatch = () => {
    if (watch === null) return;
    s.timer.cancel(watch);
    watch = null;
  };
  const hide = () => {
    inside.clear();
    stopWatch();
    show("off");
  };
  const arm = () => {
    stopWatch();
    watch = s.timer.later(() => {
      watch = null;
      hide();
    }, WATCH_MS);
  };
  const move = (e: DragEvent): DropMove =>
    decide(Array.from(e.dataTransfer?.types ?? []), {
      own: s.own,
      blocked: s.blocked(),
      target: !!s.target(),
    });
  const coverFor = (m: DropMove): Cover => (m === "attach" ? "attach" : m === "notice" ? "catch" : "off");

  const onStart = (e: Event) => {
    try {
      (e as DragEvent).dataTransfer?.setData(s.own, "1");
    } catch {
      // A drag whose data cannot be written: it still never carries `Files` of its own.
    }
  };
  const onEnter = (e: Event) => {
    const ev = e as DragEvent;
    const m = move(ev);
    if (m === "ignore") return;
    ev.preventDefault();
    if (ev.target) inside.add(ev.target);
    show(coverFor(m));
    arm();
  };
  const onOver = (e: Event) => {
    const ev = e as DragEvent;
    const m = move(ev);
    if (m === "ignore") return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = m === "block" ? "none" : "copy";
    // Over the page with nothing entered on record (its enter came before these listeners, or the watch let go):
    // the element under it now is where it will leave from.
    if (ev.target && !inside.size) inside.add(ev.target);
    show(coverFor(m));
    arm();
  };
  const onLeave = (e: Event) => {
    if (!inside.size) return;
    if (e.target) inside.delete(e.target);
    // An element taken out of the page meanwhile never sends its leave.
    for (const t of inside) if ((t as Partial<Node>).isConnected === false) inside.delete(t);
    if (!inside.size) hide();
  };
  const onDrop = (e: Event) => {
    const ev = e as DragEvent;
    const m = move(ev);
    hide();
    if (m === "ignore") return;
    ev.preventDefault();
    if (m === "attach") s.target()?.(splitDrop(ev.dataTransfer ?? {}));
    else if (m === "notice") s.notice();
  };
  const onEnd = () => hide();

  const on: [string, (e: Event) => void][] = [
    ["dragstart", onStart],
    ["dragenter", onEnter],
    ["dragover", onOver],
    ["dragleave", onLeave],
    ["drop", onDrop],
    ["dragend", onEnd],
  ];
  // Taking over a drag already shown: its watch starts again here (the last listeners' stopped with them).
  if (drag.shown !== "off") arm();
  for (const [type, fn] of on) s.win.addEventListener(type, fn, true);
  return () => {
    for (const [type, fn] of on) s.win.removeEventListener(type, fn, true);
    // The drag goes on with the listeners put on next, cover and all (review 3) — or ends with the page's cover,
    // gone with it. Only the watch stops here.
    stopWatch();
  };
}
