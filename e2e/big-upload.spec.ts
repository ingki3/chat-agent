import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";

/**
 * Big audio and video uploads (#376, spec v2 C1·C2·C3·C4·C7·C9): a file over 50 MB goes in pieces of 8 MB from this
 * page — a start, the pieces, a finish — one file at a time, and after a break it carries on from where the server
 * is. The files are synthetic and sparse (their kind's head, then zeros: the server's content check reads the head
 * only). Each test has an account of its own (the server allows three unfinished big uploads a user).
 *
 * The page's own `fetch` is watched (`watchUploads`): every start, piece and finish as the app sends it — what it is,
 * its body's size — and the test's hands on them: a piece or a finish held until let go (so a test acts at 30–60 %),
 * or an answer lost (the server got the request, the app sees the network fail). A break of the network itself is
 * `page.route` (C3 (a)) and `context.setOffline` (C3 (c)). What reached the server: the requests the browser finished.
 *
 * @heavy: seconds of uploads each and two outages of 30 s and 2 min — in CI the `big-upload` shard (a server of its
 * own, no retries: T5–T7); its time limits are each test's.
 */

test.use({ serviceWorkers: "block" });

const MB = 1024 * 1024;
const PIECE = 8 * MB;
/** 120 MB: 15 pieces — piece 6 starts at 33 %. */
const BIG = 120 * MB;
const AT_33 = 6;
const WAITING = "연결을 기다리는 중이에요. 연결되면 이어서 보낼게요.";
const QUEUED = "차례를 기다리는 중";
const TOO_MANY =
  "한 대화의 파일은 20개까지예요(에이전트가 만든 파일 포함). 다 차면 새 대화에서 이어서 해 주세요.";
/** Unfinished uploads on the e2e server (its DATA_DIR, playwright.config.ts): `<user>.<upload>.big`. */
const UPLOADS_TMP = path.join(".e2e", "data", "uploads-tmp");

const HEAD = {
  m4a: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypM4A ")]),
  mp4: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom")]),
  mov: Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypqt  ")]),
  mp3: Buffer.from("ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000", "latin1"),
  wav: Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WAVE")]),
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pdf: Buffer.from("%PDF-1.7\n"),
};

const tag = () => crypto.randomBytes(4).toString("hex");
const chips = (page: Page) => page.getByTestId("attachment");

/** A folder for this test's synthetic files, removed after it. */
function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-e2e-big-upload-"));
  return {
    /** A sparse file of `bytes`: `head`, then zeros (nothing else is written). */
    file(name: string, bytes: number, head: Buffer) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, head);
      fs.truncateSync(file, bytes);
      return file;
    },
    remove: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** The SHA-256 of a file on disk, as `shasum -a 256` gives it. */
async function sha256File(file: string) {
  const h = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

type Sent = { what: "start" | "piece" | "finish"; uploadId: string; seq: number; bytes: number; at: number };
type ChipState = { el: number; at: number; status: string | null; progress: string | null };
type Watch = {
  log: Sent[];
  hold: string[];
  parked: string[];
  release: Record<string, () => void>;
  lose: string[];
  chips: ChipState[];
};

/**
 * Watches the page's big uploads from its first script on: every request of theirs as the app sends it, and every
 * change of a chip's status and progress (in order, per chip element). Keys: `start`, `piece:<n>`, `finish`.
 */
async function watchUploads(page: Page) {
  await page.addInitScript(() => {
    const big: Watch = { log: [], hold: [], parked: [], release: {}, lose: [], chips: [] };
    (window as unknown as { __big: Watch }).__big = big;
    const real = window.fetch.bind(window);
    const START = /^\/api\/conversations\/[^/]+\/uploads$/;
    const PIECE_URL = /^\/api\/conversations\/[^/]+\/uploads\/([^/]+)\/pieces\/(\d+)$/;
    const FINISH = /^\/api\/conversations\/[^/]+\/uploads\/([^/]+)\/finish$/;
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(href, location.href);
      const method = (init?.method ?? "GET").toUpperCase();
      let what: Sent["what"] | undefined;
      let uploadId = "";
      let seq = 0;
      const piece = PIECE_URL.exec(url.pathname);
      const finish = FINISH.exec(url.pathname);
      if (method === "POST" && START.test(url.pathname)) {
        what = "start";
        try {
          uploadId = (JSON.parse(String(init?.body)) as { uploadId: string }).uploadId;
        } catch {
          uploadId = "?";
        }
      } else if (method === "PUT" && piece) {
        what = "piece";
        uploadId = decodeURIComponent(piece[1]!);
        seq = Number(piece[2]);
      } else if (method === "POST" && finish) {
        what = "finish";
        uploadId = decodeURIComponent(finish[1]!);
      }
      if (!what) return real(input, init);
      const key = what === "piece" ? `piece:${seq}` : what;
      const held = big.hold.indexOf(key);
      if (held >= 0) {
        big.hold.splice(held, 1);
        big.parked.push(key);
        // Held until the test lets it go — or the app gives it up (its ✕, its deadline, offline).
        await new Promise<void>((resolve, reject) => {
          big.release[key] = resolve;
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
            once: true,
          });
        });
      }
      const body = init?.body;
      const bytes =
        body instanceof Blob
          ? body.size
          : typeof body === "string"
            ? new TextEncoder().encode(body).length
            : 0;
      big.log.push({ what, uploadId, seq, bytes, at: Date.now() });
      const lost = big.lose.indexOf(key);
      if (lost >= 0) {
        big.lose.splice(lost, 1);
        // The server gets it and answers; the answer never reaches the app.
        const r = await real(input, init);
        await r.arrayBuffer().catch(() => undefined);
        throw new TypeError("Failed to fetch");
      }
      return real(input, init);
    };
    const ids = new WeakMap<Element, number>();
    const last = new WeakMap<Element, string>();
    let n = 0;
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('[data-testid="attachment"]')) {
        if (!ids.has(el)) ids.set(el, ++n);
        const status = el.getAttribute("data-status");
        const progress = el.getAttribute("data-progress");
        const now = `${status}|${progress}`;
        if (last.get(el) === now) continue;
        last.set(el, now);
        big.chips.push({ el: ids.get(el)!, at: Date.now(), status, progress });
      }
    }).observe(document, { subtree: true, childList: true, attributes: true });
  });
}

const sentLog = (page: Page) => page.evaluate(() => (window as unknown as { __big: Watch }).__big.log);
const chipLog = (page: Page) => page.evaluate(() => (window as unknown as { __big: Watch }).__big.chips);
/** The next request of this key is held until `release`. */
const hold = (page: Page, key: string) =>
  page.evaluate((k) => (window as unknown as { __big: Watch }).__big.hold.push(k), key);
const parked = (page: Page, key: string) =>
  page.waitForFunction((k) => (window as unknown as { __big: Watch }).__big.parked.includes(k), key);
const release = (page: Page, key: string) =>
  page.evaluate((k) => (window as unknown as { __big: Watch }).__big.release[k]?.(), key);
/** The next request of this key reaches the server; its answer is lost on the way back. */
const lose = (page: Page, key: string) =>
  page.evaluate((k) => (window as unknown as { __big: Watch }).__big.lose.push(k), key);

/** Pieces the server answered (the browser finished their request), by piece number, as they came. */
function arrivals(page: Page) {
  const got: { seq: number; at: number }[] = [];
  page.on("requestfinished", (r) => {
    const m = /\/uploads\/[^/]+\/pieces\/(\d+)$/.exec(new URL(r.url()).pathname);
    if (m && r.method() === "PUT") got.push({ seq: Number(m[1]), at: Date.now() });
  });
  return got;
}
/** How many pieces reached the server more than once. */
const twice = (got: { seq: number }[]) => {
  const n = new Map<number, number>();
  for (const g of got) n.set(g.seq, (n.get(g.seq) ?? 0) + 1);
  return [...n.values()].filter((k) => k > 1).length;
};

/** Leaving the page now: whether the page asks first (its `beforeunload` prevented). */
const leaveAsks = (page: Page) =>
  page.evaluate(() => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  });

/** The unfinished upload's file on the server, if any. */
const leftover = (uploadId: string) => {
  try {
    return fs.readdirSync(UPLOADS_TMP).filter((n) => n.endsWith(`.${uploadId}.big`));
  } catch {
    return [];
  }
};

type Listed = { id: string; name: string; bytes: number; uploadId: string | null; messageId: string | null };
async function listed(request: APIRequestContext, conversationId: string) {
  const r = await request.get(`/api/conversations/${conversationId}/files`);
  expect(r.status()).toBe(200);
  return ((await r.json()) as { items: Listed[] }).items;
}
/** The stored file's bytes, as served. */
async function servedSha(request: APIRequestContext, fileId: string) {
  const r = await request.get(`/api/files/${fileId}/content`);
  expect(r.status()).toBe(200);
  return crypto
    .createHash("sha256")
    .update(await r.body())
    .digest("hex");
}
async function uploadText(request: APIRequestContext, baseURL: string, conversationId: string, name: string) {
  const r = await request.post(`/api/conversations/${conversationId}/files`, {
    headers: {
      ...csrf(baseURL),
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(name),
      "x-upload-id": crypto.randomUUID(),
    },
    data: Buffer.from(`메모 ${name}\n`),
  });
  expect(r.status(), await r.text()).toBe(201);
}

/** A fresh account in this page (its own unfinished uploads), watched from the first page on. */
async function freshAccount(
  page: Page,
  browser: Parameters<typeof newMember>[0],
  baseURL: string,
  label: string,
) {
  await watchUploads(page);
  const who = await newMember(browser, baseURL, label);
  await signIn(page, baseURL, who);
  return who;
}
async function openConversation(page: Page, baseURL: string, title: string) {
  const c = await newConversation(page.request, baseURL, `${title} ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  return c;
}
/** Through the sidebar (a drawer on a narrow screen): no reload — the page and its uploads stay. */
async function sidebarTo(page: Page, isMobile: boolean, link: RegExp | string) {
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.getByTestId("sidebar").getByRole("link", { name: link }).first().click();
}
/**
 * On the settings screen — drawn, not only its address: a route change is a transition, and going back before the new
 * screen is drawn keeps the one before it mounted (it never left).
 */
async function onSettings(page: Page) {
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.locator("#connections")).toBeVisible();
}
async function send(page: Page, text: string) {
  await page.getByLabel("메시지 입력").fill(text);
  await page.getByLabel("메시지 입력").press("Enter");
}
/** The one upload this page started: its id, and every request of it as sent. */
async function theUpload(page: Page) {
  const log = await sentLog(page);
  const ids = [...new Set(log.map((s) => s.uploadId))];
  expect(ids).toHaveLength(1);
  return { uploadId: ids[0]!, log };
}

test.describe("big uploads", { tag: ["@heavy", "@big-upload"] }, () => {
  test.describe.configure({ retries: 0 });

  test("C1 (a)·C7 (a)(d) — 120 MB M4A: pieces of 8 MB at most, '나눠 보내는 중 n%' never back and 100 before done, the page asks before leaving; sent, stored whole", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-c1a");
    const c = await openConversation(page, baseURL!, "큰 녹음");
    const files = scratch();
    try {
      const file = files.file("회의 녹음.m4a", BIG, HEAD.m4a);
      const want = await sha256File(file);
      expect(await leaveAsks(page), "no big upload: the page does not ask").toBe(false);
      await hold(page, "finish");
      await page.getByTestId("file-input").setInputFiles(file);
      await parked(page, "finish");
      await expect(chips(page)).toHaveCount(1);
      // Every piece in: 100 % while its finish is on its way.
      await expect(chips(page).first()).toContainText("나눠 보내는 중 100%");
      await expect(chips(page).first()).toHaveAttribute("data-status", "uploading");
      expect(await leaveAsks(page), "a big upload under way: the page asks").toBe(true);
      await release(page, "finish");
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 30_000 });
      await expect(chips(page).first()).toContainText("회의 녹음.m4a");
      expect(await leaveAsks(page), "done: the page no longer asks").toBe(false);

      const { uploadId, log } = await theUpload(page);
      expect(log.filter((s) => s.what === "piece").map((s) => s.seq)).toEqual(
        Array.from({ length: 15 }, (_, i) => i + 1),
      );
      expect(Math.max(...log.map((s) => s.bytes)), "every request's body ≤ 8 MB").toBeLessThanOrEqual(PIECE);
      // The progress as drawn: whole percents, never back, 100 last before done.
      const states = await chipLog(page);
      const mine = states.filter((s) => s.el === states[0]!.el);
      const shown = mine.filter((s) => s.progress !== null).map((s) => Number(s.progress));
      expect(shown.length).toBeGreaterThan(2);
      expect(
        [...shown].sort((a, b) => a - b),
        "never back",
      ).toEqual(shown);
      const firstDone = mine.findIndex((s) => s.status === "done");
      expect(mine.slice(0, firstDone).at(-1)?.progress).toBe("100");

      await send(page, "이 녹음 봐 줘");
      const sent = page.getByTestId("user-message").last();
      await expect(sent.getByTestId("file-ref")).toHaveCount(1);
      await expect(sent.getByTestId("file-ref")).toContainText("회의 녹음.m4a");
      const items = await listed(page.request, c.id);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ bytes: BIG, uploadId, name: "회의 녹음.m4a" });
      expect(items[0]!.messageId).not.toBeNull();
      expect(await servedSha(page.request, items[0]!.id)).toBe(want);
      expect(leftover(uploadId)).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C1 (b) — on the new-chat screen: the file makes the conversation; after done, Enter sends it there", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C1 (b))");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-c1b");
    await page.goto("/");
    await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
    const files = scratch();
    try {
      const file = files.file("새 대화 녹음.m4a", BIG, HEAD.m4a);
      const want = await sha256File(file);
      await page.getByTestId("file-input").setInputFiles(file);
      await page.getByLabel("메시지 입력").fill("새 대화에 올린 녹음이야");
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      await page.getByLabel("메시지 입력").press("Enter");
      await expect(page).toHaveURL(/\/c\/[^/?]+$/, { timeout: 15_000 });
      const id = new URL(page.url()).pathname.split("/").pop()!;
      await expect(page.getByTestId("user-message").getByTestId("file-ref")).toHaveCount(1);
      const { uploadId } = await theUpload(page);
      const items = await listed(page.request, id);
      expect(items.map((f) => [f.uploadId, f.bytes])).toEqual([[uploadId, BIG]]);
      expect(await servedSha(page.request, items[0]!.id)).toBe(want);
      expect(leftover(uploadId)).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C1 (b)·C7 — started on the new-chat screen, to settings and back: the same conversation, its chip and progress back; Enter sends it there", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (plan v2 P8)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-newchat-away");
    await page.goto("/");
    await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
    const files = scratch();
    try {
      const file = files.file("떠났다 온 녹음.m4a", BIG, HEAD.m4a);
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(file);
      await parked(page, `piece:${AT_33}`);
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      await page.waitForTimeout(5_000);
      await page.goBack();
      await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
      await expect(chips(page)).toHaveCount(1, { timeout: 1_000 });
      await expect(chips(page).first()).toContainText(/나눠 보내는 중 \d+%/, { timeout: 1_000 });
      await release(page, `piece:${AT_33}`);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      await expect(chips(page)).toHaveCount(1);
      await send(page, "다녀와서 보내는 녹음");
      await expect(page).toHaveURL(/\/c\/[^/?]+$/, { timeout: 15_000 });
      const id = new URL(page.url()).pathname.split("/").pop()!;
      await expect(page.getByTestId("user-message").getByTestId("file-ref")).toHaveCount(1);
      // The conversation the upload went to: the one the message went to, the only one made.
      const { uploadId } = await theUpload(page);
      expect((await listed(page.request, id)).map((f) => f.uploadId)).toEqual([uploadId]);
      const mine = (await (await page.request.get("/api/conversations")).json()) as {
        items: { id: string }[];
      };
      expect(mine.items.map((x) => x.id)).toEqual([id]);
    } finally {
      files.remove();
    }
  });

  test("C1 (c) — MP3·WAV·MP4·MOV of 60 MB at once: one at a time, the others '차례를 기다리는 중'; four done, four stored", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C1 (c))");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-c1c");
    const c = await openConversation(page, baseURL!, "큰 파일 넷");
    const files = scratch();
    try {
      const picked = [
        files.file("노래.mp3", 60 * MB, HEAD.mp3),
        files.file("회의.wav", 60 * MB, HEAD.wav),
        files.file("발표.mp4", 60 * MB, HEAD.mp4),
        files.file("현장.MOV", 60 * MB, HEAD.mov),
      ];
      const want = await Promise.all(picked.map(sha256File));
      await hold(page, "piece:2");
      await page.getByTestId("file-input").setInputFiles(picked);
      await parked(page, "piece:2");
      await expect(chips(page)).toHaveCount(4);
      await expect(chips(page).nth(0)).toContainText(/나눠 보내는 중 \d+%/);
      for (let i = 1; i < 4; i++) await expect(chips(page).nth(i)).toContainText(QUEUED);
      await release(page, "piece:2");
      for (let i = 0; i < 4; i++)
        await expect(chips(page).nth(i)).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      // One after the other: each upload's requests together, from its start to its finish.
      const log = await sentLog(page);
      const order = log.map((s) => s.uploadId);
      const ids = [...new Set(order)];
      expect(ids).toHaveLength(4);
      for (const id of ids) {
        const first = order.indexOf(id);
        const lastAt = order.lastIndexOf(id);
        expect(order.slice(first, lastAt + 1).every((x) => x === id)).toBe(true);
      }
      expect(Math.max(...log.map((s) => s.bytes))).toBeLessThanOrEqual(PIECE);
      const items = await listed(page.request, c.id);
      expect(items.map((f) => f.name).sort()).toEqual(
        ["노래.mp3", "발표.mp4", "현장.MOV", "회의.wav"].sort(),
      );
      for (const [i, id] of ids.entries()) {
        const f = items.find((x) => x.uploadId === id)!;
        expect(await servedSha(page.request, f.id)).toBe(want[i]);
        expect(leftover(id)).toEqual([]);
      }
    } finally {
      files.remove();
    }
  });

  test("C2 (a)(b)(c) — over 500 MB and a PDF over 50 MB refused before any request; an M4A whose content is a PNG refused after its pieces", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C2)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-c2");
    const c = await openConversation(page, baseURL!, "거절");
    let posts = 0;
    page.on("request", (r) => {
      if (
        r.method() !== "GET" &&
        /\/api\/conversations\/[^/]+\/(files|uploads)/.test(new URL(r.url()).pathname)
      )
        posts++;
    });
    const files = scratch();
    try {
      await page.getByTestId("file-input").setInputFiles(files.file("너무 큰.m4a", 500 * MB + 1, HEAD.m4a));
      await page.getByTestId("file-input").setInputFiles(files.file("큰 문서.pdf", 51 * MB, HEAD.pdf));
      await expect(chips(page)).toHaveCount(2);
      await expect(chips(page).nth(0)).toHaveAttribute("data-status", "failed");
      await expect(chips(page).nth(0)).toHaveAttribute("title", "500MB를 넘어서 올릴 수 없어요.");
      await expect(chips(page).nth(1)).toHaveAttribute("data-status", "failed");
      await expect(chips(page).nth(1)).toHaveAttribute("title", "50MB를 넘어서 올릴 수 없어요.");
      expect(posts, "refused before anything was sent").toBe(0);
      for (let i = 0; i < 2; i++) await chips(page).nth(0).getByRole("button", { name: /빼기/ }).click();
      await expect(chips(page)).toHaveCount(0);

      await page.getByTestId("file-input").setInputFiles(files.file("그림인데.m4a", BIG, HEAD.png));
      await expect(chips(page).first()).toHaveAttribute("data-status", "failed", { timeout: 60_000 });
      await expect(chips(page).first()).toHaveAttribute(
        "title",
        "파일 내용이 확장자와 달라요. 원래 형식 그대로 올려 주세요.",
      );
      const { uploadId, log } = await theUpload(page);
      expect(log.filter((s) => s.what === "piece")).toHaveLength(15);
      expect(await listed(page.request, c.id)).toEqual([]);
      expect(leftover(uploadId)).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C3 (a) — every piece request cut for 30 s: '연결을 기다리는…' within 5 s, the next piece within 10 s of the way back; stored whole", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await freshAccount(page, browser, baseURL!, "big-c3a");
    const c = await openConversation(page, baseURL!, "끊김");
    const got = arrivals(page);
    let cut = false;
    await page.route("**/api/conversations/*/uploads/*/pieces/*", (route) =>
      cut ? route.abort("internetdisconnected") : route.continue(),
    );
    const files = scratch();
    try {
      const file = files.file("끊겼던 녹음.m4a", BIG, HEAD.m4a);
      const want = await sha256File(file);
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(file);
      await parked(page, `piece:${AT_33}`);
      cut = true;
      const cutAt = Date.now();
      await release(page, `piece:${AT_33}`);
      await expect(chips(page).first()).toContainText(WAITING, { timeout: 5_000 });
      await expect(chips(page).first()).toHaveAttribute("data-status", "uploading");
      await page.waitForTimeout(Math.max(0, cutAt + 30_000 - Date.now()));
      cut = false;
      const backAt = Date.now();
      await expect
        .poll(() => got.some((g) => g.at >= backAt), {
          timeout: 10_000,
          message: "the next piece within 10 s",
        })
        .toBe(true);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      const { uploadId } = await theUpload(page);
      expect(twice(got), "no piece reached the server twice").toBe(0);
      const items = await listed(page.request, c.id);
      expect(items).toHaveLength(1);
      expect(await servedSha(page.request, items[0]!.id)).toBe(want);
      expect(leftover(uploadId)).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C3 (b) — a piece's answer lost after the server took it: sent again, one piece twice, one file, never back in progress", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-c3b");
    const c = await openConversation(page, baseURL!, "응답 유실");
    const got = arrivals(page);
    const files = scratch();
    try {
      const file = files.file("다시 보낸 조각.m4a", BIG, HEAD.m4a);
      const want = await sha256File(file);
      await lose(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(file);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      const { uploadId } = await theUpload(page);
      expect(got.filter((g) => g.seq === AT_33)).toHaveLength(2);
      expect(twice(got)).toBe(1);
      const states = await chipLog(page);
      const shown = states.filter((s) => s.progress !== null).map((s) => Number(s.progress));
      expect(
        [...shown].sort((a, b) => a - b),
        "never back",
      ).toEqual(shown);
      const items = await listed(page.request, c.id);
      expect(items).toHaveLength(1);
      expect(await servedSha(page.request, items[0]!.id)).toBe(want);
      expect(leftover(uploadId)).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C3 (c) — the browser offline for 2 min: waiting within 5 s, the next piece within 10 s of online; stored whole", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C3 (c))");
    test.setTimeout(240_000);
    await freshAccount(page, browser, baseURL!, "big-c3c");
    const c = await openConversation(page, baseURL!, "오프라인");
    const got = arrivals(page);
    const files = scratch();
    try {
      const file = files.file("오프라인 녹음.m4a", BIG, HEAD.m4a);
      const want = await sha256File(file);
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(file);
      await parked(page, `piece:${AT_33}`);
      await page.context().setOffline(true);
      const offAt = Date.now();
      await release(page, `piece:${AT_33}`);
      await expect(chips(page).first()).toContainText(WAITING, { timeout: 5_000 });
      await expect(chips(page).first()).toHaveAttribute("data-status", "uploading");
      await page.waitForTimeout(Math.max(0, offAt + 120_000 - Date.now()));
      await page.context().setOffline(false);
      const backAt = Date.now();
      await expect
        .poll(() => got.some((g) => g.at >= backAt), {
          timeout: 10_000,
          message: "the next piece within 10 s",
        })
        .toBe(true);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      const { uploadId } = await theUpload(page);
      expect(twice(got)).toBeLessThanOrEqual(1);
      const items = await listed(page.request, c.id);
      expect(items).toHaveLength(1);
      expect(await servedSha(page.request, items[0]!.id)).toBe(want);
      expect(leftover(uploadId)).toEqual([]);
    } finally {
      await page.context().setOffline(false);
      files.remove();
    }
  });

  test("C3 (d) — the start's answer and the finish's answer lost: both asked again, one file", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C3 (d), plan v2: a start's answer lost)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-c3d");
    const c = await openConversation(page, baseURL!, "마치기 유실");
    const files = scratch();
    try {
      const file = files.file("마치기 다시.m4a", BIG, HEAD.m4a);
      const want = await sha256File(file);
      await lose(page, "start");
      await lose(page, "finish");
      await page.getByTestId("file-input").setInputFiles(file);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      const { uploadId, log } = await theUpload(page);
      expect(log.filter((s) => s.what === "start")).toHaveLength(2);
      expect(log.filter((s) => s.what === "finish")).toHaveLength(2);
      // The start asked again goes on from where the server is: every piece once.
      expect(log.filter((s) => s.what === "piece")).toHaveLength(15);
      const items = await listed(page.request, c.id);
      expect(items).toHaveLength(1);
      expect(await servedSha(page.request, items[0]!.id)).toBe(want);
      expect(leftover(uploadId)).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C4 (a)(b) — ✕ at 33 %: the chip goes within 1 s, no piece after it, the server's pieces gone within 10 s, not back on reload; the same file again goes whole", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C4)");
    test.setTimeout(90_000);
    const who = await freshAccount(page, browser, baseURL!, "big-c4");
    const c = await openConversation(page, baseURL!, "빼기");
    const files = scratch();
    try {
      const file = files.file("뺄 녹음.m4a", BIG, HEAD.m4a);
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(file);
      await parked(page, `piece:${AT_33}`);
      const { uploadId } = await theUpload(page);
      expect(leftover(uploadId)).toHaveLength(1);
      const cancelSent = page.waitForRequest(
        (r) => r.method() === "DELETE" && new URL(r.url()).pathname === `/api/uploads/${uploadId}`,
      );
      await chips(page).first().getByRole("button", { name: /빼기/ }).click();
      const removedAt = Date.now();
      // The cancel says the account that started the upload (#308 — another session's would be refused).
      expect((await cancelSent).headers()["x-agentlee-account"]).toBe(who.id);
      await expect(chips(page)).toHaveCount(0, { timeout: 1_000 });
      await expect.poll(() => leftover(uploadId), { timeout: 10_000 }).toEqual([]);
      await page.waitForTimeout(1_000);
      const after = (await sentLog(page)).filter((s) => s.what === "piece" && s.at >= removedAt);
      expect(after, "no piece request after ✕").toEqual([]);
      expect(await listed(page.request, c.id)).toEqual([]);
      await page.reload();
      await expect(page.locator(".topbar .title")).toHaveText(c.title);
      await page.waitForTimeout(1_000);
      await expect(chips(page)).toHaveCount(0);

      await page.getByTestId("file-input").setInputFiles(file);
      await expect(chips(page)).toHaveCount(1);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      const again = (await sentLog(page)).filter((s) => s.what === "piece" && s.uploadId !== uploadId);
      expect(again.map((s) => s.seq)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
      const items = await listed(page.request, c.id);
      expect(items).toHaveLength(1);
      expect(items[0]!.uploadId).not.toBe(uploadId);
    } finally {
      files.remove();
    }
  });

  test("C7 (b)(c) — to settings for 5 s and back, then to another conversation and back: the chip and its progress within 1 s each time; it went on meanwhile; one done chip, sent", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-c7");
    const other = await newConversation(page.request, baseURL!, `다른 대화 ${tag()}`);
    const c = await openConversation(page, baseURL!, "화면 이동");
    const files = scratch();
    try {
      const file = files.file("이동 중 녹음.m4a", BIG, HEAD.m4a);
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(file);
      await parked(page, `piece:${AT_33}`);
      // (b) settings for 5 s.
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      await page.waitForTimeout(5_000);
      await page.goBack();
      await expect(page.locator(".topbar .title")).toHaveText(c.title);
      await expect(chips(page)).toHaveCount(1, { timeout: 1_000 });
      await expect(chips(page).first()).toContainText("나눠 보내는 중 33%", { timeout: 1_000 });
      // (c) another conversation: it goes on there (held again at 60 %), that composer has no chip of it.
      await hold(page, "piece:10");
      await sidebarTo(page, isMobile, other.title);
      await expect(page.locator(".topbar .title")).toHaveText(other.title);
      await release(page, `piece:${AT_33}`);
      await parked(page, "piece:10");
      await page.waitForTimeout(500);
      await expect(chips(page)).toHaveCount(0);
      await page.goBack();
      await expect(page.locator(".topbar .title")).toHaveText(c.title);
      await expect(chips(page)).toHaveCount(1, { timeout: 1_000 });
      await expect(chips(page).first()).toContainText("나눠 보내는 중 60%", { timeout: 1_000 });
      await release(page, "piece:10");
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      await page.waitForTimeout(1_000);
      await expect(chips(page)).toHaveCount(1);
      await send(page, "옮겨 다니며 올린 녹음");
      const sent = page.getByTestId("user-message").last();
      await expect(sent.getByTestId("file-ref")).toHaveCount(1);
      expect(await listed(page.request, other.id)).toEqual([]);
      expect(await listed(page.request, c.id)).toHaveLength(1);
    } finally {
      files.remove();
    }
  });

  test("C7 (c) — finished while away and sent meanwhile from another tab: back here, no chip of it comes back", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 1)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-c7-tab");
    const other = await newConversation(page.request, baseURL!, `다른 대화 ${tag()}`);
    const c = await openConversation(page, baseURL!, "다른 탭");
    const files = scratch();
    try {
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(files.file("다른 탭 녹음.m4a", BIG, HEAD.m4a));
      await parked(page, `piece:${AT_33}`);
      await sidebarTo(page, isMobile, other.title);
      await expect(page.locator(".topbar .title")).toHaveText(other.title);
      await release(page, `piece:${AT_33}`);
      // It finishes while this conversation's composer is away.
      await expect.poll(async () => (await listed(page.request, c.id)).length, { timeout: 60_000 }).toBe(1);
      // Another tab of the same account sends it.
      const tab = await page.context().newPage();
      await tab.goto(`/c/${c.id}`);
      await expect(tab.getByTestId("attachment")).toHaveCount(1);
      await expect(tab.getByTestId("attachment").first()).toHaveAttribute("data-status", "done");
      await tab.getByLabel("메시지 입력").fill("다른 탭에서 보냄");
      await tab.getByLabel("메시지 입력").press("Enter");
      await expect(tab.getByTestId("user-message").last().getByTestId("file-ref")).toHaveCount(1);
      await expect.poll(async () => (await listed(page.request, c.id))[0]?.messageId ?? null).not.toBeNull();
      await tab.close();
      // Back here: the list says it went — no chip of it (a stale list may show it for a moment).
      await page.goBack();
      await expect(page.locator(".topbar .title")).toHaveText(c.title);
      await expect(chips(page)).toHaveCount(0, { timeout: 5_000 });
      await page.waitForTimeout(1_000);
      await expect(chips(page)).toHaveCount(0);
    } finally {
      files.remove();
    }
  });

  test("C1 (b)·P8 — sent elsewhere seconds after this tab read its list: the next new chat reads it afresh (not its 5-second cache) and starts its own (review 2)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 2)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-newchat-tab");
    const mine = async () =>
      (
        (await (await page.request.get("/api/conversations")).json()) as { items: { id: string }[] }
      ).items.map((x) => x.id);
    await page.goto("/");
    const files = scratch();
    try {
      await hold(page, `piece:${AT_33}`);
      await page
        .getByTestId("file-input")
        .setInputFiles(files.file("다른 탭이 보낼 녹음.m4a", BIG, HEAD.m4a));
      await parked(page, `piece:${AT_33}`);
      const [first] = await mine();
      // Away and back: this tab goes on with it, and reads its list (kept in this tab's cache).
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      await page.goBack();
      await expect(chips(page)).toHaveCount(1);
      await release(page, `piece:${AT_33}`);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      // Away again; within seconds the file is sent from elsewhere (another tab's send, as the server gets it).
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      const [stored] = await listed(page.request, first!);
      const sent = await page.request.post(`/api/conversations/${first}/messages`, {
        data: { text: "다른 탭에서 보냄", fileIds: [stored!.id] },
        headers: { ...csrf(baseURL!), "Idempotency-Key": `e2e-${crypto.randomUUID()}` },
      });
      expect(sent.status()).toBe(201);
      // Back while this tab's list of it is still fresh in its cache: read afresh — it went; a conversation of its own.
      await page.goBack();
      await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
      await page.waitForTimeout(1_000);
      await expect(chips(page)).toHaveCount(0);
      await page
        .getByTestId("file-input")
        .setInputFiles([
          { name: "메모.txt", mimeType: "text/plain", buffer: Buffer.from("새 대화의 메모\n") },
        ]);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 15_000 });
      const now = await mine();
      expect(now).toHaveLength(2);
      const second = now.find((id) => id !== first)!;
      expect((await listed(page.request, second)).map((f) => f.name)).toEqual(["메모.txt"]);
      expect((await listed(page.request, first!)).map((f) => f.messageId !== null)).toEqual([true]);
    } finally {
      files.remove();
    }
  });

  test("C1 (b)·P8 — going on with it, then sent elsewhere before this screen put anything there: its first file reads the list again and goes to a conversation of its own (review 2)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 2)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-newchat-confirm");
    const mine = async () =>
      (
        (await (await page.request.get("/api/conversations")).json()) as { items: { id: string }[] }
      ).items.map((x) => x.id);
    await page.goto("/");
    const files = scratch();
    try {
      await page.getByTestId("file-input").setInputFiles(files.file("확인할 녹음.m4a", BIG, HEAD.m4a));
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      const [first] = await mine();
      // Away and back: this new chat goes on with it (its file unsent there) — its chip back from the list.
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      await page.goBack();
      await expect(chips(page)).toHaveCount(1);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done");
      // Sent from elsewhere now; this screen reads nothing meanwhile (its list is seconds old in its cache).
      const [stored] = await listed(page.request, first!);
      const sent = await page.request.post(`/api/conversations/${first}/messages`, {
        data: { text: "다른 곳에서 보냄", fileIds: [stored!.id] },
        headers: { ...csrf(baseURL!), "Idempotency-Key": `e2e-${crypto.randomUUID()}` },
      });
      expect(sent.status()).toBe(201);
      // Its first file: read again — it went; a conversation of its own, and that one's chip gone from here.
      await page
        .getByTestId("file-input")
        .setInputFiles([
          { name: "메모.txt", mimeType: "text/plain", buffer: Buffer.from("확인 뒤의 메모\n") },
        ]);
      await expect(chips(page)).toHaveCount(1, { timeout: 10_000 });
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 15_000 });
      const now = await mine();
      expect(now).toHaveLength(2);
      const second = now.find((id) => id !== first)!;
      expect((await listed(page.request, second)).map((f) => f.name)).toEqual(["메모.txt"]);
      expect((await listed(page.request, first!)).map((f) => [f.name, f.messageId !== null])).toEqual([
        ["확인할 녹음.m4a", true],
      ]);
    } finally {
      files.remove();
    }
  });

  test("C1 (b)·P8 — back on a new chat: its upload under way shown at once; a failed list read read again, a file waiting for the answer; leaving while it is read gives nothing up (review 2)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 2)");
    test.setTimeout(120_000);
    await freshAccount(page, browser, baseURL!, "big-newchat-read");
    const mine = async () =>
      (
        (await (await page.request.get("/api/conversations")).json()) as { items: { id: string }[] }
      ).items.map((x) => x.id);
    await page.goto("/");
    const files = scratch();
    try {
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(files.file("읽기 실패 녹음.m4a", BIG, HEAD.m4a));
      await parked(page, `piece:${AT_33}`);
      const [first] = await mine();
      // Reads of its list: held while `gate` is shut, then failed (the network); otherwise they go through.
      let shut = false;
      let held = 0;
      let passed = 0;
      let open = () => {};
      await page.route(`**/api/conversations/${first}/files`, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        if (!shut) {
          passed++;
          return route.continue();
        }
        held++;
        await new Promise<void>((r) => {
          const was = open;
          open = () => {
            was();
            r();
          };
        });
        return route.abort("internetdisconnected");
      });
      const gate = () => {
        shut = true;
        held = 0;
      };
      const failHeld = () => {
        shut = false;
        open();
        open = () => {};
      };
      gate();
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      await page.goBack();
      await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
      // At once, while its list is on its way.
      await expect(chips(page)).toHaveCount(1, { timeout: 1_000 });
      await expect(chips(page).first()).toContainText(/나눠 보내는 중 \d+%/);
      expect(held).toBe(1);
      // A file added now waits for the answer: no conversation of its own is made meanwhile.
      await page
        .getByTestId("file-input")
        .setInputFiles([
          { name: "메모.txt", mimeType: "text/plain", buffer: Buffer.from("같은 대화의 메모\n") },
        ]);
      await expect(chips(page)).toHaveCount(2);
      await page.waitForTimeout(500);
      expect(await mine()).toEqual([first]);
      // The read fails: it is read again (a failure is not "no") — and the file goes to the same conversation.
      const before = passed;
      failHeld();
      await expect.poll(() => passed, { timeout: 10_000 }).toBeGreaterThan(before);
      await expect(chips(page).nth(1)).toHaveAttribute("data-status", "done", { timeout: 15_000 });
      expect(await mine()).toEqual([first]);
      // Away; back with its read held; away again before it is answered, which then fails.
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      gate();
      await page.goBack();
      await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
      await expect.poll(() => held, { timeout: 10_000 }).toBe(1);
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      failHeld();
      await page.waitForTimeout(1_000);
      // Back: nothing was given up — its upload and its file are this new chat's still (the file restored from the
      // list comes first).
      await page.goBack();
      await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
      await expect(chips(page)).toHaveCount(2, { timeout: 10_000 });
      await expect(chips(page).filter({ hasText: /나눠 보내는 중 \d+%/ })).toHaveCount(1);
      await release(page, `piece:${AT_33}`);
      for (const k of [0, 1])
        await expect(chips(page).nth(k)).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      expect(await mine()).toEqual([first]);
      expect((await listed(page.request, first!)).map((f) => f.name).sort()).toEqual(
        ["메모.txt", "읽기 실패 녹음.m4a"].sort(),
      );
    } finally {
      files.remove();
    }
  });

  test("C4·P8 — a new chat's last big file taken out (✕): the next new chat starts a conversation of its own", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 1)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-newchat-cancel");
    await page.goto("/");
    await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
    const mine = async () =>
      (
        (await (await page.request.get("/api/conversations")).json()) as { items: { id: string }[] }
      ).items.map((x) => x.id);
    const files = scratch();
    try {
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(files.file("뺄 새 대화 녹음.m4a", BIG, HEAD.m4a));
      await parked(page, `piece:${AT_33}`);
      // The first file made the conversation.
      const [first] = await mine();
      expect(first).toBeDefined();
      await chips(page).first().getByRole("button", { name: /빼기/ }).click();
      await expect(chips(page)).toHaveCount(0, { timeout: 1_000 });
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      await page.goBack();
      await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
      await expect(chips(page)).toHaveCount(0);
      // A file here now makes a conversation of its own: nothing of the first one is left unsent.
      await page
        .getByTestId("file-input")
        .setInputFiles([
          { name: "메모.txt", mimeType: "text/plain", buffer: Buffer.from("새 대화의 메모\n") },
        ]);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 15_000 });
      const now = await mine();
      expect(now).toHaveLength(2);
      const second = now.find((id) => id !== first)!;
      expect((await listed(page.request, second)).map((f) => f.name)).toEqual(["메모.txt"]);
      expect(await listed(page.request, first!)).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C9 (a)(b) — 20 files: refused before any request; 19 and another tab's file meanwhile: the finish refused with the places' words, 20 files, nothing left", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C9)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-c9");
    const full = await newConversation(page.request, baseURL!, `가득 ${tag()}`);
    for (let i = 1; i <= 20; i++) await uploadText(page.request, baseURL!, full.id, `메모-${i}.txt`);
    const files = scratch();
    try {
      const file = files.file("자리 없는 녹음.m4a", BIG, HEAD.m4a);
      await page.goto(`/c/${full.id}`);
      await expect(page.locator(".topbar .title")).toHaveText(full.title);
      await expect(chips(page)).toHaveCount(20);
      await page.getByTestId("file-input").setInputFiles(file);
      await expect(chips(page)).toHaveCount(21);
      await expect(chips(page).last()).toHaveAttribute("data-status", "failed");
      await expect(chips(page).last()).toHaveAttribute("title", TOO_MANY);
      expect(await sentLog(page), "no request").toEqual([]);

      const c = await newConversation(page.request, baseURL!, `한 자리 ${tag()}`);
      for (let i = 1; i <= 19; i++) await uploadText(page.request, baseURL!, c.id, `메모-${i}.txt`);
      await page.goto(`/c/${c.id}`);
      await expect(page.locator(".topbar .title")).toHaveText(c.title);
      await expect(chips(page)).toHaveCount(19);
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(file);
      await parked(page, `piece:${AT_33}`);
      // Another tab takes the last place meanwhile.
      await uploadText(page.request, baseURL!, c.id, "다른 탭.txt");
      await release(page, `piece:${AT_33}`);
      // Its chip is the last (a list read meanwhile puts the other tab's file before it).
      const big = chips(page).last();
      await expect(big).toHaveAttribute("data-status", "failed", { timeout: 60_000 });
      await expect(big).toHaveAttribute("title", TOO_MANY);
      const { uploadId } = await theUpload(page);
      const items = await listed(page.request, c.id);
      expect(items).toHaveLength(20);
      expect(items.map((f) => f.name)).toContain("다른 탭.txt");
      expect(leftover(uploadId)).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C8 (e) — a known secret in the name: the chip, the list and the page show the masked name only", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (plan v2 S4)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-secret");
    // A synthetic key the server keeps (a personal connection): known to it from now on.
    const secret = `sk-ant-e2e${crypto.randomBytes(16).toString("hex")}`;
    const made = await page.request.post("/api/connections", {
      data: { runtime: "claude-code", authType: "api_key", secret },
      headers: csrf(baseURL!),
    });
    expect(made.status(), await made.text()).toBe(201);
    const c = await openConversation(page, baseURL!, "가린 이름");
    const files = scratch();
    try {
      await page.getByTestId("file-input").setInputFiles(files.file(`회의-${secret}.m4a`, 60 * MB, HEAD.m4a));
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      await expect(chips(page).first()).toContainText("[숨김]");
      await expect(page.locator("body")).not.toContainText(secret);
      expect(await chips(page).first().getAttribute("title")).not.toContain(secret);
      const items = await listed(page.request, c.id);
      expect(items).toHaveLength(1);
      expect(items[0]!.name).not.toContain(secret);
      expect(items[0]!.name).toContain("[숨김]");
    } finally {
      files.remove();
    }
  });

  // ---- Review 3: one owner of a new chat's pair (NewChatTarget) — the reviewers' reproductions ----

  const CHANGED = "그사이 대화가 바뀌었어요. 확인하고 다시 보내 주세요.";
  /** The messages this page posts (their conversation and file ids). */
  const posts = (page: Page) => {
    const seen: { conversationId: string; fileIds: string[] }[] = [];
    page.on("request", (r) => {
      const m = /\/api\/conversations\/([^/]+)\/messages$/.exec(new URL(r.url()).pathname);
      if (r.method() !== "POST" || !m) return;
      const body = (r.postDataJSON() ?? {}) as { fileIds?: string[] };
      seen.push({ conversationId: decodeURIComponent(m[1]!), fileIds: body.fileIds ?? [] });
    });
    return seen;
  };
  /** The one-request files this page posts, by conversation. */
  const filePosts = (page: Page) => {
    const seen: string[] = [];
    page.on("request", (r) => {
      const m = /\/api\/conversations\/([^/]+)\/files$/.exec(new URL(r.url()).pathname);
      if (r.method() === "POST" && m) seen.push(decodeURIComponent(m[1]!));
    });
    return seen;
  };
  const conversationsOf = async (page: Page) =>
    ((await (await page.request.get("/api/conversations")).json()) as { items: { id: string }[] }).items.map(
      (x) => x.id,
    );
  /** A new chat's big file done in its conversation, then away and back: this screen goes on with it (its chip back). */
  async function goneOnWith(page: Page, isMobile: boolean, name: string, files: ReturnType<typeof scratch>) {
    await page.goto("/");
    await page.getByTestId("file-input").setInputFiles(files.file(name, BIG, HEAD.m4a));
    await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
    const [first] = await conversationsOf(page);
    await sidebarTo(page, isMobile, /설정/);
    await onSettings(page);
    await page.goBack();
    await expect(chips(page)).toHaveCount(1);
    await expect(chips(page).first()).toHaveAttribute("data-status", "done");
    const [stored] = await listed(page.request, first!);
    return { first: first!, stored: stored! };
  }

  test("C1 (b)·C7 — its file sent or removed elsewhere, then Enter: nothing is sent with it — the text stays and the screen says so; Enter again: a conversation of its own, no file of the other (review 3)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 3)");
    test.setTimeout(150_000);
    await freshAccount(page, browser, baseURL!, "big-r3-w1");
    const sent = posts(page);
    const files = scratch();
    try {
      for (const how of ["sent", "removed"] as const) {
        const { first, stored } = await goneOnWith(page, isMobile, `${how}.m4a`, files);
        if (how === "sent") {
          const r = await page.request.post(`/api/conversations/${first}/messages`, {
            data: { text: "다른 곳에서 보냄", fileIds: [stored.id] },
            headers: { ...csrf(baseURL!), "Idempotency-Key": `e2e-${crypto.randomUUID()}` },
          });
          expect(r.status()).toBe(201);
        } else {
          const r = await page.request.delete(`/api/uploads/${stored.uploadId}`, { headers: csrf(baseURL!) });
          expect(r.status()).toBe(200);
        }
        const before = sent.length;
        await page.getByLabel("메시지 입력").fill(`${how} 뒤의 글`);
        await page.getByLabel("메시지 입력").press("Enter");
        await expect(page.getByText(CHANGED)).toBeVisible({ timeout: 10_000 });
        await expect(page.getByLabel("메시지 입력")).toHaveValue(`${how} 뒤의 글`);
        await expect(chips(page)).toHaveCount(0);
        expect(sent.slice(before)).toEqual([]);
        // Again: its own conversation, the text alone.
        await page.getByLabel("메시지 입력").press("Enter");
        await expect(page).toHaveURL(/\/c\/[^/?]+$/, { timeout: 15_000 });
        const id = new URL(page.url()).pathname.split("/").pop()!;
        expect([how, id === first]).toEqual([how, false]);
        expect(sent.slice(before)).toEqual([{ conversationId: id, fileIds: [] }]);
      }
    } finally {
      files.remove();
    }
  });

  test("C1 (b)·C7 — back on a new chat with a finished file, Enter before its list is read: nothing is sent, the text stays; once read its chip is there, and Enter sends the file with it (review 3)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 3)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-r3-w2");
    const sent = posts(page);
    const files = scratch();
    try {
      await page.goto("/");
      await page.getByTestId("file-input").setInputFiles(files.file("먼저 끝난 녹음.m4a", BIG, HEAD.m4a));
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 60_000 });
      const [first] = await conversationsOf(page);
      // Its list's first read held.
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      let reads = 0;
      await page.route(`**/api/conversations/${first}/files`, async (route) => {
        if (route.request().method() === "GET" && ++reads === 1) await gate;
        return route.continue();
      });
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      await page.goBack();
      await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
      await expect.poll(() => reads).toBe(1);
      await page.getByLabel("메시지 입력").fill("파일과 함께 갈 글");
      await page.getByLabel("메시지 입력").press("Enter");
      await expect(page.getByTestId("target-hint")).toBeVisible();
      await page.waitForTimeout(500);
      expect(sent).toEqual([]);
      await expect(page.getByLabel("메시지 입력")).toHaveValue("파일과 함께 갈 글");
      open();
      await expect(chips(page)).toHaveCount(1);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done");
      const [stored] = await listed(page.request, first!);
      await page.getByLabel("메시지 입력").press("Enter");
      await expect(page).toHaveURL(new RegExp(`/c/${first}$`), { timeout: 15_000 });
      await expect(page.getByTestId("user-message").getByTestId("file-ref")).toHaveCount(1);
      expect(sent).toEqual([{ conversationId: first, fileIds: [stored!.id] }]);
    } finally {
      files.remove();
    }
  });

  test("C1 (b)·P8 — removed elsewhere seconds after this tab read its list (no message there): the next new chat reads it afresh — no chip of it, a conversation of its own (review 3)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 3)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-r3-removed");
    const files = scratch();
    try {
      const { first, stored } = await goneOnWith(page, isMobile, "지워질 녹음.m4a", files);
      // Away; within seconds the file is removed from elsewhere (its list still fresh in this tab's cache).
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      const r = await page.request.delete(`/api/uploads/${stored.uploadId}`, { headers: csrf(baseURL!) });
      expect(r.status()).toBe(200);
      await page.goBack();
      await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
      await page.waitForTimeout(1_000);
      await expect(chips(page)).toHaveCount(0);
      await page
        .getByTestId("file-input")
        .setInputFiles([
          { name: "메모.txt", mimeType: "text/plain", buffer: Buffer.from("새 대화의 메모\n") },
        ]);
      await expect(chips(page).first()).toHaveAttribute("data-status", "done", { timeout: 15_000 });
      const now = await conversationsOf(page);
      expect(now).toHaveLength(2);
      expect((await listed(page.request, first)).map((f) => f.name)).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C1 (b)·C7 — the first send's check on its way and the text changed meanwhile: nothing is sent — the composer keeps what it holds now (review 3)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 3)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-r3-edit");
    const sent = posts(page);
    const files = scratch();
    try {
      const { first } = await goneOnWith(page, isMobile, "고치는 중 녹음.m4a", files);
      // The send's own read of the list held.
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      let reads = 0;
      await page.route(`**/api/conversations/${first}/files`, async (route) => {
        if (route.request().method() === "GET" && ++reads === 1) await gate;
        return route.continue();
      });
      await page.getByLabel("메시지 입력").fill("처음 글");
      await page.getByLabel("메시지 입력").press("Enter");
      await expect.poll(() => reads).toBe(1);
      await page.getByLabel("메시지 입력").fill("고친 글");
      open();
      await expect(
        page.getByText("확인하는 동안 입력이 바뀌어 보내지 않았어요. 다시 보내 주세요."),
      ).toBeVisible();
      await expect(page.getByLabel("메시지 입력")).toHaveValue("고친 글");
      await page.waitForTimeout(500);
      expect(sent).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C9 (a)·C7 — back on a new chat whose conversation is full, files picked while its list is read: counted on a read of their own, not the screen's held one (review 4) — the places' words, no start", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 3)");
    test.setTimeout(120_000);
    await freshAccount(page, browser, baseURL!, "big-r3-w3");
    const posted = filePosts(page);
    const files = scratch();
    try {
      await page.goto("/");
      await hold(page, `piece:${AT_33}`);
      await page.getByTestId("file-input").setInputFiles(files.file("올라가는 녹음.m4a", BIG, HEAD.m4a));
      await parked(page, `piece:${AT_33}`);
      const [first] = await conversationsOf(page);
      // 19 more there: with the one under way, no place left.
      for (let i = 1; i <= 19; i++) await uploadText(page.request, baseURL!, first!, `메모-${i}.txt`);
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      let reads = 0;
      await page.route(`**/api/conversations/${first}/files`, async (route) => {
        if (route.request().method() === "GET" && ++reads === 1) await gate;
        return route.continue();
      });
      await sidebarTo(page, isMobile, /설정/);
      await onSettings(page);
      await page.goBack();
      await expect(chips(page)).toHaveCount(1);
      await expect.poll(() => reads).toBe(1);
      const starts = (await sentLog(page)).filter((x) => x.what === "start").length;
      await page.getByTestId("file-input").setInputFiles(files.file("자리 없는 녹음.m4a", BIG, HEAD.m4a));
      await page
        .getByTestId("file-input")
        .setInputFiles([
          { name: "자리 없는 메모.txt", mimeType: "text/plain", buffer: Buffer.from("메모\n") },
        ]);
      // Where they go is read for them at once (review 4), the screen's first read still held: its 19 files restored,
      // the one under way, and the two new ones refused.
      await expect(chips(page)).toHaveCount(22, { timeout: 15_000 });
      for (const k of [20, 21]) {
        await expect(chips(page).nth(k)).toHaveAttribute("data-status", "failed");
        await expect(chips(page).nth(k)).toHaveAttribute("title", TOO_MANY);
      }
      expect(reads).toBeGreaterThan(1);
      // The held read answering late changes nothing.
      open();
      await page.waitForTimeout(500);
      await expect(chips(page)).toHaveCount(22);
      expect((await sentLog(page)).filter((x) => x.what === "start")).toHaveLength(starts);
      expect(posted).toEqual([]);
      await release(page, `piece:${AT_33}`);
    } finally {
      files.remove();
    }
  });

  test("C9 (a) — a conversation's list still on its way: files picked then are counted on a read of their own (review 4: never on nothing) — 20: the places' words, no start", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 3)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-r3-c9");
    const posted = filePosts(page);
    const full = await newConversation(page.request, baseURL!, `가득 ${tag()}`);
    for (let i = 1; i <= 20; i++) await uploadText(page.request, baseURL!, full.id, `메모-${i}.txt`);
    const files = scratch();
    try {
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      let reads = 0;
      await page.route(`**/api/conversations/${full.id}/files`, async (route) => {
        if (route.request().method() === "GET" && ++reads === 1) await gate;
        return route.continue();
      });
      await page.goto(`/c/${full.id}`);
      await expect(page.locator(".topbar .title")).toHaveText(full.title);
      await expect.poll(() => reads).toBe(1);
      await page.getByTestId("file-input").setInputFiles(files.file("기다린 녹음.m4a", BIG, HEAD.m4a));
      await page
        .getByTestId("file-input")
        .setInputFiles([{ name: "기다린 메모.txt", mimeType: "text/plain", buffer: Buffer.from("메모\n") }]);
      // (The page's own read held: the files' reads of their own are the account's — the newest of them may show the
      // conversation's list before it, #376 U3 I3-4.)
      open();
      await expect(chips(page)).toHaveCount(22, { timeout: 15_000 });
      for (const k of [20, 21]) {
        await expect(chips(page).nth(k)).toHaveAttribute("data-status", "failed");
        await expect(chips(page).nth(k)).toHaveAttribute("title", TOO_MANY);
      }
      await page.waitForTimeout(500);
      expect(await sentLog(page), "no request").toEqual([]);
      expect(posted).toEqual([]);
    } finally {
      files.remove();
    }
  });

  test("C1 (b)·C7 — the first 🔬 question of a new chat going on with a conversation is checked as a send is: its file sent elsewhere — nothing asked, the text stays (review 3)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (review 3)");
    test.setTimeout(90_000);
    await freshAccount(page, browser, baseURL!, "big-r3-research");
    const asked: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && /\/research$/.test(new URL(r.url()).pathname)) asked.push(r.url());
    });
    const files = scratch();
    try {
      const { first, stored } = await goneOnWith(page, isMobile, "조사할 녹음.m4a", files);
      const r = await page.request.post(`/api/conversations/${first}/messages`, {
        data: { text: "다른 곳에서 보냄", fileIds: [stored.id] },
        headers: { ...csrf(baseURL!), "Idempotency-Key": `e2e-${crypto.randomUUID()}` },
      });
      expect(r.status()).toBe(201);
      await page.getByLabel("메시지 입력").fill("이 녹음을 깊이 조사해 줘");
      await page.getByTestId("research-start").click();
      await expect(page.getByText(CHANGED)).toBeVisible({ timeout: 10_000 });
      await expect(page.getByLabel("메시지 입력")).toHaveValue("이 녹음을 깊이 조사해 줘");
      await page.waitForTimeout(500);
      expect(asked).toEqual([]);
    } finally {
      files.remove();
    }
  });
});
