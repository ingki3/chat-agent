import crypto from "node:crypto";
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { FIXTURE_PICTURES, PICTURE_COLOURS } from "../apps/server/src/runtime/fixture-pictures.js";
import { WEB_IMAGE_LIMITS, type Message } from "../packages/shared/src/index.js";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";

/**
 * 답변 안 출처 이미지 (#307): the FakeRuntime's `image` scenario reads a fixture page with a representative picture, adds
 * it with `web_image_attach` — the server fetches it (in-process fixture: no network), checks it, re-encodes it (the
 * e2e server's scripted decoder) and stores it — and places it with `[그림 1]`. The browser loads only the server's
 * copy (`/api/files/<id>/content?inline=1`, same origin): no request leaves the app's origin while the answer is shown.
 * #328: a plain question with no picture word and no command gets the picture (`IMAGE_QUESTION`, fake-citations.ts).
 *
 * 답변 그림 비율 (#332): a picture's box has its own ratio limited to 1:4 … 4:1 and is never squashed — beyond the limits
 * only the excess is cut (a tall picture keeps its top, a wide one its centre) — within the column, the 설정 → 화면
 * limits (560 × 480 by default) and its own scale. `/cite shapes` adds three more pictures (3:5, 1:5, 8:1); every
 * fixture picture is coloured blocks (fixture-pictures.ts), so a screenshot tells which part shows at what scale.
 */

const PAGE_URL = "https://fixture.agentlee.test/travel/seongsan.html";
/** fake-citations.ts `IMAGE_QUESTION`: no picture word (사진·이미지·그림·짤, image·picture·photo·pic), no command. */
const QUESTION = "성산일출봉은 어떻게 생겼어?";

/** Every request of the page that leaves its origin (http/https only), every image request, every one for a file. */
function watch(page: Page, baseURL: string) {
  const origin = new URL(baseURL).origin;
  const outside: string[] = [];
  const images: string[] = [];
  const files: string[] = [];
  page.on("request", (r) => {
    const u = r.url();
    if (!/^https?:/.test(u)) return;
    if (new URL(u).origin !== origin) outside.push(u);
    if (r.resourceType() === "image") images.push(u);
    if (new URL(u).pathname.startsWith("/api/files/")) files.push(u);
  });
  return { outside, images, files, origin };
}

async function sayAndWait(request: APIRequestContext, baseURL: string, conversationId: string, text: string) {
  const r = await request.post(`/api/conversations/${conversationId}/messages`, {
    data: { text },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  const { run } = (await r.json()) as { run: { id: string } };
  await expect
    .poll(
      async () => ((await (await request.get(`/api/runs/${run.id}`)).json()) as { endedAt: unknown }).endedAt,
      {
        timeout: 20_000,
      },
    )
    .not.toBeNull();
}

// ---------------------------------------------------------------------------------------------------------------
// #332: the box (read from the page) and the drawing (read from a screenshot's pixels) against the rule.

type Picture = { width: number; height: number; paint: (x: number, y: number) => string };
type Limits = { width: number; height: number };
const DEFAULT_LIMITS: Limits = { width: 560, height: 480 };
const LIMITS_KEY = "agentlee.figureSize";
/** `/cite shapes`'s pictures in their order (그림 1–3), and how each is fitted. */
const SHAPES: readonly (readonly [Picture, string])[] = [
  [FIXTURE_PICTURES.tall, "whole"],
  [FIXTURE_PICTURES.narrow, "top"],
  [FIXTURE_PICTURES.wide, "center"],
];

/** A part of a picture, in its own px: [from, to) across and down. */
type Part = { x: [number, number]; y: [number, number] };
const whole = (p: Picture): Part => ({ x: [0, p.width], y: [0, p.height] });
/** The part the rule shows: of a picture beyond 1:4 a tall one's top, beyond 4:1 a wide one's centre, else all. */
function shownPart(p: Picture): Part {
  if (p.width * 4 < p.height) return { x: [0, p.width], y: [0, p.width * 4] };
  if (p.width > p.height * 4) {
    const x0 = (p.width - p.height * 4) / 2;
    return { x: [x0, x0 + p.height * 4], y: [0, p.height] };
  }
  return whole(p);
}

/** The rule's box: ratio limited to 1:4 … 4:1; width = min(column, width limit, height limit × ratio, own scale). */
function ruleBox(p: Picture, column: number, limits: Limits) {
  const ratio = Math.min(4, Math.max(1 / 4, p.width / p.height));
  const width = Math.min(column, limits.width, limits.height * ratio, p.width, p.height * ratio);
  return { ratio, width, height: width / ratio };
}

/**
 * A figure's picture once loaded — or, `failed`, once its request has failed (nothing decoded): its box (CSS px), the
 * column its figure stands in, its fit and its own size.
 */
async function measure(figure: Locator, failed = false) {
  const img = figure.getByTestId("web-figure-image");
  await img.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      img.evaluate(
        (el: HTMLImageElement, failed) =>
          el.complete && (failed ? el.naturalWidth === 0 : el.naturalWidth > 0),
        failed,
      ),
    )
    .toBe(true);
  return img.evaluate((el: HTMLImageElement) => {
    const box = el.getBoundingClientRect();
    const column = el.closest("figure")!.parentElement!;
    const cs = getComputedStyle(column);
    return {
      width: box.width,
      height: box.height,
      column: column.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
      fit: el.dataset.fit ?? "",
      natural: { width: el.naturalWidth, height: el.naturalHeight },
    };
  });
}

/**
 * C1·C3: the rule's box (±1 px, its ratio within 2%) under `limits` — within the column and limits, never enlarged.
 * `failed`: its request failed — the box is still the stored size's (no picture to measure against).
 */
async function expectBox(figure: Locator, p: Picture, limits: Limits, what: string, failed = false) {
  const m = await measure(figure, failed);
  const want = ruleBox(p, m.column, limits);
  if (!failed) expect(m.natural, what).toEqual({ width: p.width, height: p.height });
  expect(Math.abs(m.width / m.height / want.ratio - 1), `${what}: ratio`).toBeLessThanOrEqual(0.02);
  expect(Math.abs(m.width - want.width), `${what}: width ${m.width}, not ${want.width}`).toBeLessThanOrEqual(
    1,
  );
  expect(
    Math.abs(m.height - want.height),
    `${what}: height ${m.height}, not ${want.height}`,
  ).toBeLessThanOrEqual(1);
  expect(m.width, `${what}: column and width limit`).toBeLessThanOrEqual(
    Math.min(m.column, limits.width) + 0.5,
  );
  expect(m.height, `${what}: height limit`).toBeLessThanOrEqual(limits.height + 0.5);
  return m;
}

type Run = { colour: string | null; from: number; to: number };

/** The colour runs along a PNG's middle row and middle column: a fixture colour, or null (the frame line, a blend). */
function readLines(decoder: Page, png: Buffer) {
  return decoder.evaluate(
    async ({ b64, palette }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const g = canvas.getContext("2d")!;
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, img.width, img.height).data;
      const colourAt = (x: number, y: number) => {
        const i = (y * img.width + x) * 4;
        let best: string | null = null;
        let near = 60;
        for (const [name, [r, gr, b]] of Object.entries(palette)) {
          const e = Math.hypot(d[i]! - r, d[i + 1]! - gr, d[i + 2]! - b);
          if (e < near) [near, best] = [e, name];
        }
        return best;
      };
      const runs = (n: number, at: (i: number) => string | null) => {
        const out: { colour: string | null; from: number; to: number }[] = [];
        for (let i = 0; i < n; i++) {
          const colour = at(i);
          const last = out[out.length - 1];
          if (last && last.colour === colour) last.to = i + 1;
          else out.push({ colour, from: i, to: i + 1 });
        }
        return out;
      };
      const [mx, my] = [Math.floor(img.width / 2), Math.floor(img.height / 2)];
      return {
        width: img.width,
        height: img.height,
        row: runs(img.width, (x) => colourAt(x, my)),
        column: runs(img.height, (y) => colourAt(mx, y)),
      };
    },
    { b64: png.toString("base64"), palette: PICTURE_COLOURS },
  );
}

/** The colours along the middle line of `part` (its middle row across, its middle column down), in picture px. */
function bandsOf(p: Picture, part: Part, axis: "x" | "y") {
  const [a, b] = part[axis];
  const mid =
    axis === "x" ? Math.floor((part.y[0] + part.y[1]) / 2) : Math.floor((part.x[0] + part.x[1]) / 2);
  const out: { colour: string; from: number }[] = [];
  for (let i = a; i < b; i++) {
    const colour = axis === "x" ? p.paint(i, mid) : p.paint(mid, i);
    if (out[out.length - 1]?.colour !== colour) out.push({ colour, from: i });
  }
  return out;
}

/**
 * One axis as drawn, on its own: the colours of `part` in order (nothing else — magenta, the part beyond the limits,
 * never shows), each boundary where `part` across the box puts it (±2% of the box), and the scale between the first
 * and the last boundary (box px per picture px) that of `part` across the box.
 */
function readAxis(runs: Run[], length: number, p: Picture, part: Part, axis: "x" | "y", what: string) {
  const seen: Run[] = [];
  for (const r of runs) {
    if (r.colour === null) continue;
    const last = seen[seen.length - 1];
    if (last && last.colour === r.colour) last.to = r.to;
    else seen.push({ ...r });
  }
  const bands = bandsOf(p, part, axis);
  expect(
    seen.map((r) => r.colour),
    `${what} ${axis}: colours`,
  ).toEqual(bands.map((b) => b.colour));
  const [a, b] = part[axis];
  const at = seen.slice(1).map((r, i) => (seen[i]!.to + r.from) / 2);
  const from = bands.slice(1).map((band) => band.from);
  from.forEach((f, i) =>
    expect(
      Math.abs(at[i]! / length - (f - a) / (b - a)),
      `${what} ${axis}: boundary at ${f}`,
    ).toBeLessThanOrEqual(0.02),
  );
  const span = at[at.length - 1]! - at[0]!;
  const scale = span / (from[from.length - 1]! - from[0]!);
  expect(Math.abs(scale / (length / (b - a)) - 1), `${what} ${axis}: scale`).toBeLessThanOrEqual(
    Math.max(0.02, 2 / span),
  );
  return { scale, span };
}

/** C2: the drawn picture — each axis on its own against `part`, and the same scale across and down (not squashed). */
async function expectDrawn(decoder: Page, figure: Locator, p: Picture, part: Part, what: string) {
  const lines = await readLines(decoder, await figure.getByTestId("web-figure-image").screenshot());
  const x = readAxis(lines.row, lines.width, p, part, "x", what);
  const y = readAxis(lines.column, lines.height, p, part, "y", what);
  expect(Math.abs(x.scale / y.scale - 1), `${what}: across ${x.scale}, down ${y.scale}`).toBeLessThanOrEqual(
    Math.max(0.02, 2 / Math.min(x.span, y.span)),
  );
}

/** A page of its own that only decodes screenshots (no app, no requests). */
async function decoderPage(browser: Browser) {
  return (await browser.newContext()).newPage();
}

/** A new member's conversation with `/cite shapes` answered, open in `page` (`beforeOpen`: before it is opened). */
async function shapesAnswer(
  page: Page,
  browser: Browser,
  baseURL: string,
  label: string,
  beforeOpen?: (conversationId: string) => Promise<void>,
) {
  const owner = await newMember(browser, baseURL, label);
  await signIn(page, baseURL, owner);
  const conv = await newConversation(page.request, baseURL, `모양 ${crypto.randomUUID().slice(0, 6)}`);
  await sayAndWait(page.request, baseURL, conv.id, "/cite shapes");
  await beforeOpen?.(conv.id);
  await page.goto(`/c/${conv.id}`);
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  const figures = reply.getByTestId("web-figure");
  await expect(figures).toHaveCount(3);
  return { conv, figures };
}

/** The three shapes' boxes under `limits`. */
async function expectShapes(figures: Locator, limits: Limits) {
  for (const [i, [p]] of SHAPES.entries())
    await expectBox(figures.nth(i), p, limits, `그림 ${i + 1} ${limits.width}·${limits.height}`);
}

test("a question with no picture word: the answer shows its web picture from the server's own copy, with caption and source; nothing external is requested", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "webimg-owner");
  await signIn(page, baseURL!, owner);
  const w = watch(page, baseURL!);
  const conv = await newConversation(page.request, baseURL!, `성산 ${crypto.randomUUID().slice(0, 6)}`);
  expect(QUESTION).not.toMatch(/사진|이미지|그림|짤|image|picture|photo|pic|^\//i);
  await sayAndWait(page.request, baseURL!, conv.id, QUESTION);
  await page.goto(`/c/${conv.id}`);
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  const figure = reply.getByTestId("web-figure");
  await expect(figure).toHaveCount(1);
  await figure.scrollIntoViewIfNeeded();
  const img = figure.getByTestId("web-figure-image");
  await expect(img).toBeVisible();
  // The stored copy, same origin — and really loaded.
  const src = await img.getAttribute("src");
  expect(src).toMatch(/^\/api\/files\/[0-9a-f-]{36}\/content\?inline=1$/);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(320);
  expect(w.images.some((u) => u === `${w.origin}${src}`)).toBe(true);
  // The caption as text, the source page as a link (its domain shown).
  await expect(figure).toContainText("그림 1");
  await expect(figure).toContainText("성산일출봉 전경");
  await expect(figure.getByTestId("web-figure-source")).toHaveAttribute("href", PAGE_URL);
  await expect(figure.getByTestId("web-figure-source")).toHaveText("fixture.agentlee.test");
  // The answer's text (not the tool details): the marker itself is not shown, the picture stands in its place —
  // between the paragraph before and the one after.
  const body = reply.locator(".md").filter({ has: page.getByTestId("web-figure") });
  await expect(body).not.toContainText("[그림 1]");
  const text = await body.innerText();
  expect(text.indexOf("오름이에요")).toBeLessThan(text.indexOf("성산일출봉 전경"));
  expect(text.indexOf("성산일출봉 전경")).toBeLessThan(text.indexOf("사진처럼"));
  // Not drawn a second time under the answer.
  await expect(reply.getByTestId("file-ref-image")).toHaveCount(0);
  // #332: a landscape picture within 1:4 … 4:1 — whole, at its own size, the same scale across and down.
  await expect(img).toHaveAttribute("data-fit", "whole");
  await expectBox(figure, FIXTURE_PICTURES.seongsan, DEFAULT_LIMITS, "그림 1");
  const decoder = await decoderPage(browser);
  await expectDrawn(decoder, figure, FIXTURE_PICTURES.seongsan, whole(FIXTURE_PICTURES.seongsan), "그림 1");
  await decoder.context().close();
  // Zero requests outside the app's origin, image or other.
  expect(w.outside).toEqual([]);
  expect(w.images.every((u) => u.startsWith(`${w.origin}/`))).toBe(true);
});

test("a youth viewer of a shared answer sees the caption and the source link, never the picture", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "webimg-share-owner");
  const youth = await newMember(browser, baseURL!, "webimg-youth", true);
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `그림 공유 ${crypto.randomUUID().slice(0, 6)}`);
  await sayAndWait(page.request, baseURL!, conv.id, "/cite image 사진 보여줘");
  const r = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [youth.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  const shareId = ((await r.json()) as { id: string }).id;
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, youth);
  const w = watch(vpage, baseURL!);
  await vpage.goto(`/shared/${shareId}`);
  const figure = vpage.getByTestId("shared-view").getByTestId("web-figure");
  await expect(figure).toHaveCount(1, { timeout: 15_000 });
  await expect(figure.getByTestId("web-figure-withheld")).toBeVisible();
  await expect(figure.getByTestId("web-figure-image")).toHaveCount(0);
  await expect(figure.getByTestId("web-figure-source")).toHaveAttribute("href", PAGE_URL);
  // Placed where its marker stands (the marker itself is not shown).
  await expect(vpage.locator(".md").filter({ has: vpage.getByTestId("web-figure") })).not.toContainText(
    "[그림 1]",
  );
  expect(w.images.filter((u) => u.includes("/api/files/"))).toEqual([]);
  expect(w.outside).toEqual([]);
  await ctx.close();
});

test("#315 an adult viewer's shared screen and own fork each draw the picture from their one stored copy: no other file is requested, nothing external", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "webimg-adult-owner");
  const viewer = await newMember(browser, baseURL!, "webimg-adult");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `그림 포크 ${crypto.randomUUID().slice(0, 6)}`);
  await sayAndWait(page.request, baseURL!, conv.id, "/cite image 사진 보여줘");
  const r = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  const shareId = ((await r.json()) as { id: string }).id;
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const api = ctx.request;
  await signIn(await ctx.newPage(), baseURL!, viewer);
  const forked = await api.post(`/api/shares/${shareId}/fork`, { headers: csrf(baseURL!) });
  expect(forked.status()).toBe(201);
  const forkId = ((await forked.json()) as { conversation: { id: string } }).conversation.id;
  // The one picture's file as the server names it to this viewer (a share: the owner's own stored copy; a fork: a new
  // one) — read apart from the screens.
  const copyIn = (messages: Message[]) => {
    const ids = messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "file_ref" ? [p.fileId] : [])));
    expect(ids).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/)]);
    return ids[0]!;
  };
  const view = (await (await api.get(`/api/shares/${shareId}/view`)).json()) as { messages: Message[] };
  const own = (await (await api.get(`/api/conversations/${forkId}/messages`)).json()) as { items: Message[] };
  const [sharedCopy, forkCopy] = [copyIn(view.messages), copyIn(own.items)];
  expect(forkCopy).not.toBe(sharedCopy);
  const decoder = await decoderPage(browser);
  const seen = [];
  for (const [what, url, copy] of [
    ["공유 화면", `/shared/${shareId}`, sharedCopy],
    ["포크 화면", `/c/${forkId}`, forkCopy],
  ] as const) {
    const screen = await ctx.newPage();
    seen.push({ what, copy, w: watch(screen, baseURL!) });
    await screen.goto(url);
    const figure = screen.getByTestId("web-figure");
    await expect(figure, what).toHaveCount(1, { timeout: 15_000 });
    // Loaded and drawn: the box, and the fixture's own colours in a screenshot.
    await expectBox(figure, FIXTURE_PICTURES.seongsan, DEFAULT_LIMITS, what);
    await expectDrawn(decoder, figure, FIXTURE_PICTURES.seongsan, whole(FIXTURE_PICTURES.seongsan), what);
  }
  await decoder.context().close();
  // Every file request of each screen, whatever asked for it (a repeat of the same one counts once).
  for (const { what, copy, w } of seen) {
    expect([...new Set(w.files)], what).toEqual([`${w.origin}/api/files/${copy}/content?inline=1`]);
    expect(w.outside, what).toEqual([]);
  }
  await ctx.close();
});

test("#332 tall, very narrow and very wide pictures: the box keeps the ratio limited to 1:4 … 4:1, nothing squashed, only the excess cut (narrow: top kept, wide: centre kept); the new tab and 내려받기 are the whole original; the shared screen the same", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const { conv, figures } = await shapesAnswer(page, browser, baseURL!, "fig-shapes");
  const decoder = await decoderPage(browser);
  for (const [i, [p, fit]] of SHAPES.entries()) {
    const figure = figures.nth(i);
    const what = `그림 ${i + 1}`;
    await expect(figure.getByTestId("web-figure-image"), what).toHaveAttribute("data-fit", fit);
    await expectBox(figure, p, DEFAULT_LIMITS, what);
    await expectDrawn(decoder, figure, p, shownPart(p), what);
    // C5: the new tab and 내려받기 open the stored original — whole, at its own size.
    const link = figure.locator("a").first();
    await expect(link).toHaveAttribute("target", "_blank");
    const download = figure.getByTestId("web-figure-download");
    await expect(download).toHaveAttribute("download", "");
    for (const href of [await link.getAttribute("href"), await download.getAttribute("href")]) {
      const r = await page.request.get(href!);
      expect(r.status(), `${what}: ${href}`).toBe(200);
      const png = await r.body();
      expect([png.readUInt32BE(16), png.readUInt32BE(20)], `${what}: ${href}`).toEqual([p.width, p.height]);
    }
  }
  await decoder.context().close();
  // The family's shared screen draws them with the same component: the same boxes.
  const viewer = await newMember(browser, baseURL!, "fig-viewer");
  const r = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  const shareId = ((await r.json()) as { id: string }).id;
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${shareId}`);
  const shared = vpage.getByTestId("shared-view").getByTestId("web-figure");
  await expect(shared).toHaveCount(3, { timeout: 15_000 });
  for (const [i, [p, fit]] of SHAPES.entries()) {
    await expect(shared.nth(i).getByTestId("web-figure-image")).toHaveAttribute("data-fit", fit);
    await expectBox(shared.nth(i), p, DEFAULT_LIMITS, `공유 화면 그림 ${i + 1}`);
  }
  await ctx.close();
});

test("#332 a picture whose size is missing, or one the server cannot store, is only shrunk to the limits — its own ratio, nothing cut", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const { conv, figures } = await shapesAnswer(page, browser, baseURL!, "fig-nosize");
  // The messages as the screen gets them: 그림 1·2 without a size, 그림 3 with one no stored picture has (3200 px).
  await page.route(new RegExp(`/api/conversations/${conv.id}/messages\\?`), async (route) => {
    const res = await route.fetch();
    const json = (await res.json()) as unknown;
    const visit = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(visit);
      if (!v || typeof v !== "object") return;
      const o = v as Record<string, unknown>;
      const f = o.figure as Record<string, unknown> | undefined;
      if (f && typeof f === "object") {
        if (f.n === 3) Object.assign(f, { width: 3200, height: 400 });
        else {
          delete f.width;
          delete f.height;
        }
      }
      Object.values(o).forEach(visit);
    };
    visit(json);
    await route.fulfill({ response: res, json });
  });
  await page.reload();
  await expect(figures).toHaveCount(3, { timeout: 15_000 });
  const decoder = await decoderPage(browser);
  for (const [i, [p]] of SHAPES.entries()) {
    const figure = figures.nth(i);
    const what = `그림 ${i + 1} (크기 없음)`;
    await expect(figure.getByTestId("web-figure-image"), what).toHaveAttribute("data-fit", "free");
    const m = await measure(figure);
    // Shrunk only: the largest size within the column, the width and the height limits, never above its own.
    const scale = Math.min(
      1,
      Math.min(m.column, DEFAULT_LIMITS.width) / p.width,
      DEFAULT_LIMITS.height / p.height,
    );
    expect(Math.abs(m.width - p.width * scale), `${what}: width`).toBeLessThanOrEqual(1);
    expect(Math.abs(m.height - p.height * scale), `${what}: height`).toBeLessThanOrEqual(1);
    expect(Math.abs(m.width / m.height / (p.width / p.height) - 1), `${what}: ratio`).toBeLessThanOrEqual(
      0.02,
    );
    // Nothing cut: every band of the whole picture shows, magenta included, at one scale.
    await expectDrawn(decoder, figure, p, whole(p), what);
  }
  await decoder.context().close();
});

test("#332 a picture whose request fails keeps its box: the stored size's ratio within the limits — also with the longest caption as the text shown in its place, and small limits", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  // The longest caption the server keeps, with spaces as a sentence has them: a failed picture shows it in its place.
  const caption = "성산일출봉 해돋이와 바다 풍경 ".repeat(20).slice(0, WEB_IMAGE_LIMITS.captionChars);
  const { figures } = await shapesAnswer(page, browser, baseURL!, "fig-failed", async (conversationId) => {
    // Every request for a stored copy fails, as on a dropped connection (before the page has asked for any).
    await page.route(/\/api\/files\/[^/]+\/content\?inline=1$/, (route) => route.abort("connectionfailed"));
    await page.route(new RegExp(`/api/conversations/${conversationId}/messages\\?`), async (route) => {
      const res = await route.fetch();
      const json = (await res.json()) as unknown;
      const visit = (v: unknown): void => {
        if (Array.isArray(v)) return v.forEach(visit);
        if (!v || typeof v !== "object") return;
        const o = v as Record<string, unknown>;
        const f = o.figure as Record<string, unknown> | undefined;
        if (f && typeof f === "object") f.caption = caption;
        Object.values(o).forEach(visit);
      };
      visit(json);
      await route.fulfill({ response: res, json });
    });
  });
  for (const limits of [DEFAULT_LIMITS, { width: 200, height: 200 }]) {
    if (limits !== DEFAULT_LIMITS) {
      await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [LIMITS_KEY, JSON.stringify(limits)]);
      await page.reload();
      await expect(figures).toHaveCount(3, { timeout: 15_000 });
    }
    for (const [i, [p, fit]] of SHAPES.entries()) {
      const img = figures.nth(i).getByTestId("web-figure-image");
      await expect(img).toHaveAttribute("data-fit", fit);
      await expect(img).toHaveAttribute("alt", caption);
      await expectBox(
        figures.nth(i),
        p,
        limits,
        `그림 ${i + 1} 불러오지 못함 ${limits.width}·${limits.height}`,
        true,
      );
    }
  }
});

test("#332 설정 → 화면 → 답변 그림 최대 크기: applied by 적용 or Enter (not while typing) at once without a reload, kept in this browser, out-of-range values not kept, 기본값으로, a broken stored side falls back alone", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(120_000);
  const { conv, figures } = await shapesAnswer(page, browser, baseURL!, "fig-limits");
  await expectShapes(figures, DEFAULT_LIMITS);
  const rootLimits = () =>
    page.evaluate(() => {
      const s = document.documentElement.style;
      return [s.getPropertyValue("--figure-max-width"), s.getPropertyValue("--figure-max-height")];
    });
  const stored = () => page.evaluate((k) => localStorage.getItem(k), LIMITS_KEY);
  const settings = async () => {
    if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
    await page.getByRole("link", { name: "⚙️ 설정", exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    return page.getByTestId("figure-size");
  };
  /** Back to the conversation through the app's history: the same document (a mark set on it is still there). */
  const back = async () => {
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/c/${conv.id}$`));
    expect(await page.evaluate(() => (window as unknown as { __mark332?: number }).__mark332)).toBe(332);
  };
  await page.evaluate(() => {
    (window as unknown as { __mark332?: number }).__mark332 = 332;
  });

  // 400 · 300 (width and height apart): typing alone changes nothing; 적용 takes it at once.
  let form = await settings();
  const width = form.getByTestId("figure-max-width");
  const height = form.getByTestId("figure-max-height");
  await expect(width).toHaveValue("560");
  await expect(height).toHaveValue("480");
  await width.fill("400");
  await height.fill("300");
  expect(await rootLimits()).toEqual(["560px", "480px"]);
  expect(await stored()).toBeNull();
  await form.getByTestId("figure-size-apply").click();
  await expect(form.getByTestId("figure-size-note")).toHaveText("적용했어요.");
  expect(JSON.parse((await stored())!)).toEqual({ width: 400, height: 300 });
  expect(await rootLimits()).toEqual(["400px", "300px"]);
  await back();
  await expectShapes(figures, { width: 400, height: 300 });
  // Cut the same way under the new limits: the narrow one's top, at one scale.
  const decoder = await decoderPage(browser);
  await expectDrawn(
    decoder,
    figures.nth(1),
    FIXTURE_PICTURES.narrow,
    shownPart(FIXTURE_PICTURES.narrow),
    "그림 2 400·300",
  );
  await decoder.context().close();
  // Kept in this browser.
  await page.reload();
  await expect(figures).toHaveCount(3, { timeout: 15_000 });
  expect(await rootLimits()).toEqual(["400px", "300px"]);
  await expectShapes(figures, { width: 400, height: 300 });

  // The bounds, 200 · 1,600, taken by Enter.
  await page.evaluate(() => {
    (window as unknown as { __mark332?: number }).__mark332 = 332;
  });
  form = await settings();
  await expect(form.getByTestId("figure-max-width")).toHaveValue("400");
  await expect(form.getByTestId("figure-max-height")).toHaveValue("300");
  await form.getByTestId("figure-max-width").fill("200");
  await form.getByTestId("figure-max-height").fill("1600");
  await form.getByTestId("figure-max-height").press("Enter");
  await expect(form.getByTestId("figure-size-note")).toHaveText("적용했어요.");
  expect(JSON.parse((await stored())!)).toEqual({ width: 200, height: 1600 });

  // Out of range or not whole: refused with a note, nothing kept or applied.
  for (const [w, h] of [
    ["199", "300"],
    ["400", "1601"],
    ["560.5", "300"],
  ]) {
    await form.getByTestId("figure-max-width").fill(w!);
    await form.getByTestId("figure-max-height").fill(h!);
    await form.getByTestId("figure-size-apply").click();
    const note = form.getByTestId("figure-size-note");
    await expect(note).toHaveAttribute("role", "alert");
    await expect(note).toHaveText(
      "너비와 높이는 200~1,600 사이의 숫자로, 소수점 없이 적어 주세요. 바꾸지 않았어요.",
    );
    expect(JSON.parse((await stored())!), `${w} · ${h}`).toEqual({ width: 200, height: 1600 });
    expect(await rootLimits(), `${w} · ${h}`).toEqual(["200px", "1600px"]);
  }
  await back();
  await expectShapes(figures, { width: 200, height: 1600 });

  // 기본값으로: 560 · 480, nothing stored.
  form = await settings();
  await form.getByTestId("figure-size-reset").click();
  await expect(form.getByTestId("figure-size-note")).toHaveText(
    "기본값(너비 560px, 높이 480px)으로 되돌렸어요.",
  );
  await expect(form.getByTestId("figure-max-width")).toHaveValue("560");
  await expect(form.getByTestId("figure-max-height")).toHaveValue("480");
  expect(await stored()).toBeNull();
  expect(await rootLimits()).toEqual(["560px", "480px"]);
  await back();
  await expectShapes(figures, DEFAULT_LIMITS);

  // A stored value broken on one side: that side alone falls back.
  await page.evaluate((k) => localStorage.setItem(k, '{"width":5000,"height":300}'), LIMITS_KEY);
  await page.reload();
  await expect(figures).toHaveCount(3, { timeout: 15_000 });
  expect(await rootLimits()).toEqual(["560px", "300px"]);
  await expectShapes(figures, { width: 560, height: 300 });
});
