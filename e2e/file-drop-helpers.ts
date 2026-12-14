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

export type DropFile = { name: string; text: string; type?: string };
export type DragType = "dragstart" | "dragenter" | "dragover" | "dragleave" | "drop" | "dragend";
export type DropLog = { at: number; what: string }[];

export const tag = () => crypto.randomBytes(4).toString("hex");

/** A drag of files from outside the page. */
export function filesTransfer(page: Page, files: readonly DropFile[]): Promise<JSHandle<DataTransfer>> {
  return page.evaluateHandle((list) => {
    const dt = new DataTransfer();
    for (const f of list) dt.items.add(new File([f.text], f.name, { type: f.type ?? "text/plain" }));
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
