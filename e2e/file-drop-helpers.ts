import crypto from "node:crypto";
import { expect, type APIRequestContext, type JSHandle, type Locator, type Page } from "@playwright/test";
import { csrf } from "./helpers.js";

/**
 * Drag and drop of files the way a browser hands a drop from outside the page to it (#361): a `DataTransfer` made in
 * the page — `File`s in it, so `Files` is among its types — kept as a handle so the separate events of one drag share
 * it. Each event is fired on its own (enter, over, leave, drop), and its `dispatchEvent` result is returned: false
 * when the page prevented the browser's default (opening or saving the file).
 *
 * The page records when the cover's note ("여기에 놓으면 첨부돼요") and the notice of a screen without a composer
 * ("파일은 대화 화면에서 놓아 주세요.") come and go, next to the times the events were fired — all in the page's own
 * clock (`performance.now()`), so the 0.1 s / 0.5 s / 5 s limits are measured where they happen.
 */

/** `bytes` in place of `text`: a file that is not text. */
export type DropFile = { name: string; text?: string; bytes?: number[]; type?: string };
export type DragType = "dragstart" | "dragenter" | "dragover" | "dragleave" | "drop" | "dragend";
export type DropLog = { at: number; what: string }[];

export const tag = () => crypto.randomBytes(4).toString("hex");

/** A drag of files from outside the page. */
export function filesTransfer(page: Page, files: readonly DropFile[]): Promise<JSHandle<DataTransfer>> {
  return page.evaluateHandle((list) => {
    const dt = new DataTransfer();
    for (const f of list) {
      const body = f.bytes ? new Uint8Array(f.bytes) : (f.text ?? "");
      dt.items.add(new File([body], f.name, { type: f.type ?? "text/plain" }));
    }
    return dt;
  }, files);
}

/** A drag of data only (text, a link): no `Files` among its types. */
export function dataTransfer(page: Page, data: Record<string, string>): Promise<JSHandle<DataTransfer>> {
  return page.evaluateHandle((d) => {
    const dt = new DataTransfer();
    for (const [type, value] of Object.entries(d)) dt.setData(type, value);
    return dt;
  }, data);
}

/** Fires one drag event at the element; its time goes into the page's log. False: the default was prevented. */
export function fire(target: Locator, type: DragType, dt: JSHandle<DataTransfer>): Promise<boolean> {
  return target.evaluate(
    (el, { type, dt }) => {
      const w = window as unknown as { __dropLog?: { at: number; what: string }[] };
      (w.__dropLog ??= []).push({ at: performance.now(), what: `fire:${type}` });
      return el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    },
    { type, dt },
  );
}

/** One drop on the element: enter, over and drop fired one by one, each result. */
export async function dropOn(target: Locator, dt: JSHandle<DataTransfer>) {
  const enter = await fire(target, "dragenter", dt);
  const over = await fire(target, "dragover", dt);
  const drop = await fire(target, "drop", dt);
  return { enter, over, drop };
}

/**
 * Records, from the start of every page this page loads, when the cover's note and the notice are on screen: a
 * mutation observer writes `note:on`/`note:off`/`notice:on`/`notice:off` (and `layer:on`/`layer:off` for the cover
 * itself, visible or not) into the same log as `fire`.
 */
export async function watchDropUi(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __dropLog?: { at: number; what: string }[] };
    w.__dropLog ??= [];
    const state: Record<string, boolean> = {};
    const shown = (sel: string) => {
      const el = document.querySelector(sel);
      return !!el && el.getClientRects().length > 0;
    };
    const look = () => {
      const at = performance.now();
      for (const [name, sel] of [
        ["note", '[data-testid="drop-layer"] .drop-note'],
        ["notice", '[data-testid="drop-notice"]'],
        ["layer", '[data-testid="drop-layer"]'],
      ] as const) {
        const now = shown(sel);
        if (now !== !!state[name]) {
          state[name] = now;
          w.__dropLog!.push({ at, what: `${name}:${now ? "on" : "off"}` });
        }
      }
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true, attributes: true });
  });
}

export const dropLog = (page: Page) =>
  page.evaluate(() => (window as unknown as { __dropLog?: { at: number; what: string }[] }).__dropLog ?? []);

/** The time of the last entry named `what` (or undefined). */
export const lastAt = (log: DropLog, what: string) => [...log].reverse().find((e) => e.what === what)?.at;

/** Waits until an entry named `what` comes after `since`, and returns its time. */
export async function waitFor(page: Page, what: string, since: number, timeout = 2_000): Promise<number> {
  let found: number | undefined;
  await expect
    .poll(
      async () => {
        found = (await dropLog(page)).find((e) => e.what === what && e.at >= since)?.at;
        return found !== undefined;
      },
      { timeout },
    )
    .toBe(true);
  return found!;
}

/** How many entries named `what` the log has after `since`. */
export const countAfter = (log: DropLog, what: string, since: number) =>
  log.filter((e) => e.what === what && e.at >= since).length;

/** The page's clock now. */
export const pageNow = (page: Page) => page.evaluate(() => performance.now());

/**
 * In on `target` and out of the window from that same element — through no other — before the cover can be painted
 * (C3 a1). `"one go"`: both events in one task, so nothing is drawn between them. `"as drawn"`: the leave the moment
 * the cover is put in the page (from a mutation observer's callback — before the browser paints it; `drawn` false if
 * it never came within 2 s). Both times are taken in the page as each event is fired, and logged like `fire`'s.
 */
export function inAndOut(target: Locator, dt: JSHandle<DataTransfer>, how: "one go" | "as drawn") {
  return target.evaluate(
    async (el, { dt, how }) => {
      const w = window as unknown as { __dropLog?: { at: number; what: string }[] };
      const log = (w.__dropLog ??= []);
      const fireNow = (type: string) => {
        const at = performance.now();
        log.push({ at, what: `fire:${type}` });
        el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
        return at;
      };
      const entered = fireNow("dragenter");
      let drawn = false;
      if (how === "as drawn")
        drawn = await new Promise<boolean>((resolve) => {
          const mo = new MutationObserver(() => {
            if (!document.querySelector('[data-testid="drop-layer"]')) return;
            mo.disconnect();
            resolve(true);
          });
          mo.observe(document.body, { childList: true, subtree: true });
          setTimeout(() => (mo.disconnect(), resolve(false)), 2_000);
        });
      const left = fireNow("dragleave");
      return { entered, left, drawn };
    },
    { dt, how },
  );
}

/**
 * What went wrong with the cover once the drag left (C3), from the page's log after `entered`: still up more than
 * `limit` ms after `left`, never gone, or up again after it. Empty when it kept to the 0.1 s — or never came at all,
 * as when the drag came and went in one go.
 */
export function coverAfterLeave(log: DropLog, entered: number, left: number, limit = 100): string[] {
  const problems: string[] = [];
  let up: number | null = null;
  for (const e of log) {
    if (e.at < entered) continue;
    if (e.what === "layer:on") {
      if (e.at > left) problems.push(`shown ${Math.round(e.at - left)} ms after leaving`);
      up = e.at;
    } else if (e.what === "layer:off" && up !== null) {
      if (e.at - left > limit) problems.push(`gone ${Math.round(e.at - left)} ms after leaving`);
      up = null;
    }
  }
  if (up !== null) problems.push("never gone");
  return problems;
}

/**
 * A synthetic late hide, to show the C3 check fails on one (#361 review 1): every `dragleave` listener the page puts on
 * the window runs `ms` after its event.
 */
export function lateLeave(page: Page, ms: number) {
  return page.addInitScript((ms) => {
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    const late = new WeakMap<object, EventListener>();
    EventTarget.prototype.addEventListener = function (type, fn, opts) {
      if (this === window && type === "dragleave" && typeof fn === "function") {
        const wrapped = (e: Event) => void setTimeout(() => fn.call(window, e), ms);
        late.set(fn, wrapped);
        return add.call(this, type, wrapped, opts);
      }
      return add.call(this, type, fn, opts);
    };
    EventTarget.prototype.removeEventListener = function (type, fn, opts) {
      return remove.call(this, type, (fn && late.get(fn)) ?? fn, opts);
    };
  }, ms);
}

export type SwitchDrop = { path: string; prevented: boolean };

/**
 * Arms one drop for the next switch of screens (#361 review 1): as soon as the page holds the new screen — `ready` —
 * a file (`name`) is dropped on it (enter, over, drop), from the mutation observer's callback: right after React has
 * put the screen in the page, before anything React does in a later task (its passive effects) — the earliest a
 * person's drop can land there. The returned function waits for that drop: where it landed, and whether the page
 * prevented the browser's default.
 */
export async function armSwitchDrop(page: Page, name: string, ready: "new composer" | "no composer") {
  await page.evaluate(
    ({ name, ready }) => {
      const sel = '[data-testid="composer"]';
      const before = document.querySelector(sel);
      const w = window as unknown as { __switchDrop?: Promise<{ path: string; prevented: boolean }> };
      w.__switchDrop = new Promise((resolve) => {
        const mo = new MutationObserver(() => {
          const now = document.querySelector(sel);
          if (ready === "new composer" ? !now || now === before : now) return;
          mo.disconnect();
          const dt = new DataTransfer();
          dt.items.add(new File([`${name} 메모`], name, { type: "text/plain" }));
          const at = document.querySelector("main.main") ?? document.body;
          let prevented = false;
          for (const type of ["dragenter", "dragover", "drop"])
            prevented = !at.dispatchEvent(
              new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }),
            );
          resolve({ path: location.pathname, prevented });
        });
        mo.observe(document.body, { childList: true, subtree: true });
      });
    },
    { name, ready },
  );
  return () => page.evaluate(() => (window as unknown as { __switchDrop: Promise<SwitchDrop> }).__switchDrop);
}

/** Sends a message as `request`'s user (files of the conversation along) and waits until its run has ended. */
export async function runCommand(
  request: APIRequestContext,
  baseURL: string,
  conversationId: string,
  text: string,
  fileIds: string[] = [],
) {
  const r = await request.post(`/api/conversations/${conversationId}/messages`, {
    data: { text, ...(fileIds.length ? { fileIds } : {}) },
    headers: { ...csrf(baseURL), "Idempotency-Key": `e2e-${Date.now()}-${Math.random()}` },
  });
  expect(r.status()).toBe(201);
  const { run } = (await r.json()) as { run: { id: string } };
  await expect
    .poll(
      async () => ((await (await request.get(`/api/runs/${run.id}`)).json()) as { status: string }).status,
    )
    .toBe("done");
}

/** Uploads a file to the conversation (the API, not the composer) and returns its id. */
export async function upload(
  request: APIRequestContext,
  baseURL: string,
  conversationId: string,
  name: string,
) {
  const r = await request.post(`/api/conversations/${conversationId}/files`, {
    headers: {
      ...csrf(baseURL),
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(name),
      "x-upload-id": crypto.randomUUID(),
    },
    data: Buffer.from(`${name} 내용`),
  });
  expect(r.status()).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

/** The conversation's files as `request`'s user sees them. */
export async function fileCount(request: APIRequestContext, conversationId: string) {
  const r = await request.get(`/api/conversations/${conversationId}/files`);
  return ((await r.json()) as { items: unknown[] }).items.length;
}
