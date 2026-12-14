import { createElement as h, useLayoutEffect } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { FileDropContext, FileDropLayer, NOTICE_TEXT, useDropTarget } from "../src/chat/FileDrop.js";
import type { DropRegistry, DropTake } from "../src/chat/file-drop.js";
import { drop, fire, stage } from "./helpers/fake-page.js";

/**
 * A drop right after a switch of screens (#361, reviews 1 and 2): React puts the new screen in the page in one commit
 * and runs the passive effects (`useEffect`) in a later task — a browser can hand a drop over in between. The
 * composer's claim and the window's listeners follow the commit itself, so a drop in that gap reaches the screen on
 * view: the new conversation's composer, or the notice of a screen without one — never the screen just left.
 *
 * React DOM and its scheduler run for real on a fake page (`helpers/fake-page.ts`); switches are transitions, as the
 * router makes every navigation. A screen's drop is fired from a microtask queued while that very screen is committed:
 * after its commit, before React's next task. Every other wait is on a commit React signals, never on time.
 */

/** What each conversation's composer took: "A ← a.txt". */
const took: string[] = [];
const takes: Record<string, DropTake> = {};
const takeOf = (id: string) =>
  (takes[id] ??= ({ files }) => took.push(`${id} ← ${files.map((f) => f.name).join(", ")}`));
/** Run once, as the screen of that id is committed (a screen never runs another screen's). */
const onShown = new Map<string, () => void>();

function Composer({ take }: { take: DropTake }) {
  useDropTarget(take);
  return null;
}

/** A screen: a conversation (its composer) or the settings (none). */
function Screen({ id }: { id: string }) {
  useLayoutEffect(() => {
    const run = onShown.get(id);
    onShown.delete(id);
    if (run) queueMicrotask(run);
  }, [id]);
  return id === "settings" ? null : h(Composer, { take: takeOf(id) });
}

let current = "A";
let page: ReturnType<typeof stage>;
/** The app on the fake page: the screen of `current`, the drop layer beside it. */
function open(strict = false) {
  const reg: DropRegistry = { current: null };
  page = stage(
    () =>
      h(
        FileDropContext.Provider,
        { value: reg },
        h(Screen, { key: current, id: current }),
        h(FileDropLayer, { registry: reg }),
      ),
    strict,
  );
  return page;
}
/** The screen `id` shown — as a transition, as the router does, or not — with a file dropped the moment it is in. */
const showAndDrop = (id: string, transition: boolean) =>
  new Promise<boolean>((resolve) => {
    onShown.set(id, () => resolve(drop(page.win, `on-${id}.txt`)));
    current = id;
    if (transition) page.switchTo();
    else page.render();
  });
/** The screen `id` shown, its commit and passive effects all done. */
const show = (id: string) => {
  current = id;
  return page.caughtUp();
};
const shownWith = (testid: string) => page.box.kids.filter((k) => k.attrs.get("data-testid") === testid);

afterEach(() => {
  page.unmount();
  took.length = 0;
  onShown.clear();
});

describe("a drop right after a switch of screens reaches the screen on view (#361 review 1)", () => {
  it("the first screen: a drop as soon as it is committed is taken — the window's listeners come with it", async () => {
    open();
    expect(await showAndDrop("A", false), "default prevented").toBe(true);
    expect(took).toEqual(["A ← on-A.txt"]);
  });

  it("conversation A → B (a transition): the drop goes to B, never to A", async () => {
    open();
    await show("A");
    expect(await showAndDrop("B", true), "default prevented").toBe(true);
    expect(took).toEqual(["B ← on-B.txt"]);
  });

  it("conversation → settings (a transition): no composer takes the drop — the notice says where to drop", async () => {
    open();
    await show("B");
    expect(await showAndDrop("settings", true), "default prevented").toBe(true);
    expect(took).toEqual([]);
    await page.caughtUp();
    expect(shownWith("drop-notice").map((k) => k.textContent)).toEqual([NOTICE_TEXT]);
  });
});

describe("the listeners' life (#361 review 2)", () => {
  it("the shell gone, nothing listens: a drop is left to the browser", async () => {
    open();
    await show("A");
    page.unmount();
    expect(drop(page.win, "after.txt"), "default prevented").toBe(false);
    expect(took).toEqual([]);
  });

  it("StrictMode runs every effect twice: still one set of listeners — B takes a drop once, A never", async () => {
    open(true);
    await show("A");
    expect(await showAndDrop("B", true), "default prevented").toBe(true);
    expect(took).toEqual(["B ← on-B.txt"]);
    // After B's own second run of its effects too.
    await page.caughtUp();
    expect(drop(page.win, "again.txt")).toBe(true);
    expect(took).toEqual(["B ← on-B.txt", "B ← again.txt"]);
    page.unmount();
    expect(drop(page.win, "after.txt"), "default prevented once gone").toBe(false);
    expect(took).toHaveLength(2);
  });

  it("StrictMode: a drag in before the listeners are put on again and out after — no cover is left up", async () => {
    open(true);
    current = "A";
    // In the moment after the first commit; StrictMode's second run of the effects comes with the passive ones.
    const entered = new Promise<boolean>((resolve) =>
      onShown.set("A", () => resolve(fire(page.win, "dragenter"))),
    );
    const ran = page.caughtUp();
    expect(await entered, "enter taken").toBe(true);
    await ran;
    // Out of the window, from where it came in.
    fire(page.win, "dragleave");
    await page.caughtUp();
    expect(shownWith("drop-layer").length, "covers in the page").toBe(0);
  });

  it("StrictMode: a drag in before the listeners are put on again stays covered until it leaves (review 3)", async () => {
    open(true);
    current = "A";
    const entered = new Promise<boolean>((resolve) =>
      onShown.set("A", () => resolve(fire(page.win, "dragenter"))),
    );
    const ran = page.caughtUp();
    expect(await entered, "enter taken").toBe(true);
    await ran;
    // The listeners put on again since — no dragover, no leave: the drag is still over the page.
    await page.caughtUp();
    expect(shownWith("drop-layer").length, "covers before the leave").toBe(1);
    fire(page.win, "dragleave");
    await page.caughtUp();
    expect(shownWith("drop-layer").length, "covers after the leave").toBe(0);
  });
});
