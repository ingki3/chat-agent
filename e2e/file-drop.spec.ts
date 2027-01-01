import crypto from "node:crypto";
import { expect, test, type Locator, type Page, type Response } from "@playwright/test";
import { ADMIN, SON, csrf, newConversation, newMember, signIn, useAccount } from "./helpers.js";
import {
  armSwitchDrop,
  countAfter,
  coverAfterLeave,
  dataTransfer,
  dropLog,
  dropOn,
  fileCount,
  filesTransfer,
  fire,
  inAndOut,
  lastAt,
  lateLeave,
  pageNow,
  runCommand,
  tag,
  upload,
  waitFor,
  watchDropUi,
} from "./file-drop-helpers.js";
import { FileListResponse, UploadedFile } from "../packages/shared/src/index.js";

/**
 * Files dropped anywhere on a screen (#361, spec v2 C1–C6·C14): the conversation and new-chat screens take them into
 * their composer wherever they land; screens without a composer say where to drop instead; a modal or the sign-in check
 * blocks the browser's default only; text, links and drags that start on the page are left alone. The drags are made
 * in the page (file-drop-helpers.ts) — a real drag from the operating system is checked by hand (the PR lists it).
 */

// Requests are counted and routed with page.route/page.on: the app's service worker must not take them over.
test.use({ serviceWorkers: "block" });

const COVER = "여기에 놓으면 첨부돼요";
const NOTICE = "파일은 대화 화면에서 놓아 주세요.";
// zip is among them since #372 (unpacked by the server).
const UNSUPPORTED =
  "지원하지 않는 형식이에요. PDF·한글·Word·Excel·CSV·PowerPoint·텍스트·PNG·JPG·WebP·음성(M4A·AAC·MP3·WAV)·영상(MP4·MOV)·zip만 올릴 수 있어요.";
const TOO_MANY =
  "한 대화의 파일은 20개까지예요(에이전트가 만든 파일 포함). 다 차면 새 대화에서 이어서 해 주세요.";

const chips = (page: Page) => page.getByTestId("attachment");

/** Uploads the page asks for (the composer's: one request per file). */
function countUploads(page: Page) {
  const seen = { n: 0 };
  page.on("request", (r) => {
    if (r.method() === "POST" && /^\/api\/conversations\/[^/]+\/files$/.test(new URL(r.url()).pathname))
      seen.n++;
  });
  return seen;
}

/**
 * The conversation's file traffic the page has from now on, as answered: its stored uploads (201) by file id, and each
 * answer to a read of its list — whether it came back and the file ids it held. An answer that could not be read, or
 * was not of its shape, is held as `error` for the checks to show, and noted in the test's results even when they pass
 * (#374) — its kind only, never what it held.
 */
function fileTraffic(page: Page, conversationId: string) {
  const seen = {
    uploads: [] as { id?: string | undefined; error?: string | undefined }[],
    lists: [] as { ok: boolean; ids: string[]; error?: string | undefined }[],
  };
  const info = test.info();
  /** The answer's body as `parse` takes it, or what was wrong with it. Never rejects. */
  const read = async <T>(what: string, r: Response, parse: (body: unknown) => T) => {
    let error = "unreadable";
    try {
      const body: unknown = await r.json();
      error = "not of its shape";
      return { value: parse(body) };
    } catch {
      info.annotations.push({ type: "file traffic", description: `${what}: ${error}` });
      return { error: `${what}: ${error}` };
    }
  };
  const path = `/api/conversations/${conversationId}/files`;
  page.on("response", async (r) => {
    if (new URL(r.url()).pathname !== path) return;
    const method = r.request().method();
    if (method === "POST" && r.status() === 201) {
      const { value, error } = await read("upload answer", r, (b) => UploadedFile.parse(b));
      seen.uploads.push({ id: value?.id, error });
    }
    if (method !== "GET") return;
    if (!r.ok()) return void seen.lists.push({ ok: false, ids: [] });
    const { value, error } = await read("list answer", r, (b) => FileListResponse.parse(b));
    seen.lists.push({ ok: !!value, ids: value?.items.map((f) => f.id) ?? [], error });
  });
  return seen;
}

/** After a drop: exactly one more chip, `done`, named as the file — within 2 s of the drop. */
async function oneMoreChip(page: Page, before: number, name: string, dropped: number, where: string) {
  await expect.soft(chips(page), where).toHaveCount(before + 1, { timeout: 2_000 });
  const chip = chips(page).nth(before);
  await expect.soft(chip, where).toHaveAttribute("data-status", "done", { timeout: 2_000 });
  await expect.soft(chip, where).toContainText(name, { timeout: 100 });
  expect.soft(Date.now() - dropped, `${where}: chip done within 2 s`).toBeLessThanOrEqual(2_000);
}

async function openDrawer(page: Page) {
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  // The open drawer is a modal dialog for assistive technology — and still a place to drop on (spec v2 supplement ①).
  await expect(page.getByTestId("sidebar")).toHaveAttribute("aria-modal", "true");
}

test("C1 — a file dropped anywhere on the conversation screen attaches once, to this conversation", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(90_000);
  const who = await newMember(browser, baseURL!, "drop-c1");
  await signIn(page, baseURL!, who);
  const other = await newConversation(page.request, baseURL!, `다른 대화 ${tag()}`);
  const c = await newConversation(page.request, baseURL!, `놓기 자리 ${tag()}`);
  await runCommand(page.request, baseURL!, c.id, "안녕하세요");
  await page.goto(`/c/${c.id}`);
  // The first display may wait for the renderer (#368): drop once the message and its answer are drawn.
  await expect(page.getByTestId("user-message")).toHaveCount(1);
  await expect(page.getByTestId("assistant")).toHaveCount(1);
  await expect(page.getByTestId("assistant")).toBeVisible();
  const places: [string, () => Promise<Locator>][] = [
    ["① user message", async () => page.getByTestId("user-message")],
    ["② answer", async () => page.getByTestId("assistant")],
    ["③ thread", async () => page.getByTestId("thread")],
    ["④ top bar", async () => page.locator(".topbar")],
    [
      "⑤ sidebar (another conversation)",
      async () => {
        if (isMobile) await openDrawer(page);
        return page.getByTestId("sidebar").getByTestId("conv").filter({ hasText: other.title });
      },
    ],
    [
      "⑥ composer box",
      async () => {
        if (isMobile) {
          await page.keyboard.press("Escape");
          await expect(page.getByTestId("scrim")).toHaveCount(0);
        }
        return page.getByTestId("composer");
      },
    ],
    ["⑦ around the composer", async () => page.locator(".composer")],
  ];
  for (const [i, [where, at]] of places.entries()) {
    const target = await at();
    const before = await chips(page).count();
    const server = await fileCount(page.request, c.id);
    const name = `${i + 1}-놓기.txt`;
    const dt = await filesTransfer(page, [{ name, text: `${where}에 놓은 메모` }]);
    const dropped = Date.now();
    const r = await dropOn(target, dt);
    expect.soft(r.over, `${where}: dragover default prevented`).toBe(false);
    expect.soft(r.drop, `${where}: drop default prevented`).toBe(false);
    await oneMoreChip(page, before, name, dropped, where);
    await expect.soft.poll(() => fileCount(page.request, c.id), { message: where }).toBe(server + 1);
    expect.soft(new URL(page.url()).pathname, where).toBe(`/c/${c.id}`);
  }
  // Exactly once: no second chip comes later (the box itself no longer takes drops on its own).
  await page.waitForTimeout(300);
  await expect(chips(page)).toHaveCount(places.length);
  expect(await fileCount(page.request, c.id)).toBe(places.length);
});

test("C1 — right after a switch to another conversation, a drop goes to the conversation now on screen (review 1)", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const who = await newMember(browser, baseURL!, "drop-switch-conv");
  await signIn(page, baseURL!, who);
  const b = await newConversation(page.request, baseURL!, `옮겨 간 대화 ${tag()}`);
  const a = await newConversation(page.request, baseURL!, `떠난 대화 ${tag()}`);
  await page.goto(`/c/${a.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(a.title);
  if (isMobile) await openDrawer(page);
  const traffic = fileTraffic(page, b.id);
  // The sidebar's link: a switch inside the page (the router's transition), the drop the moment B is in the page.
  const landed = await armSwitchDrop(page, "옮긴뒤-놓기.txt", "new composer");
  await page.getByTestId("sidebar").getByTestId("conv").filter({ hasText: b.title }).click();
  expect(await landed()).toEqual({ path: `/c/${b.id}`, prevented: true });
  await expect(page.locator(".topbar .title")).toHaveText(b.title);
  // Soft: a run where the conversation left takes the drop records where the file went.
  await expect.soft(chips(page), "chips on screen (B)").toHaveCount(1, { timeout: 2_000 });
  await expect.soft(chips(page).first(), "the chip").toContainText("옮긴뒤-놓기.txt", { timeout: 2_000 });
  await expect
    .soft(chips(page).first(), "the chip done")
    .toHaveAttribute("data-status", "done", { timeout: 2_000 });
  await expect.soft
    .poll(() => fileCount(page.request, b.id), { message: "files of B (on screen)", timeout: 3_000 })
    .toBe(1);
  expect.soft(await fileCount(page.request, a.id), "files of A (left)").toBe(0);
  // Once the page has B's list back holding the uploaded file — a list answer that came back, not just one that
  // ended — still one chip, done, as long as it is watched (review 2: a list back before the upload's answer once
  // made it two; review 3: a failed read is no such list).
  await expect.soft
    .poll(() => traffic.uploads.map((u) => u.error ?? "stored"), { message: "B's upload stored" })
    .toEqual(["stored"]);
  const id = traffic.uploads[0]?.id;
  // The list with the file, or — shown when it never comes — what was wrong with the lists that came.
  await expect.soft
    .poll(
      () =>
        traffic.lists.some((l) => l.ok && !!id && l.ids.includes(id))
          ? "back"
          : traffic.lists.map((l) => l.error ?? (l.ok ? "without the file" : "refused")),
      { message: "a list of B back with the file" },
    )
    .toBe("back");
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(50);
    expect
      .soft(await chips(page).count(), `chips once B's list holds the file (+${(i + 1) * 50} ms)`)
      .toBe(1);
    expect.soft(await chips(page).and(page.locator('[data-status="done"]')).count(), "done chips").toBe(1);
  }
});

for (const place of ["guide", "sidebar", "composer"] as const)
  test(`C2 — new conversation screen: a file dropped on the ${place} makes the conversation and goes with the first message`, async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    const who = await newMember(browser, baseURL!, `drop-c2-${place}`);
    await signIn(page, baseURL!, who);
    await page.goto("/");
    await expect(page.locator(".empty h1")).toHaveText("무엇을 도와드릴까요?");
    let target: Locator;
    if (place === "guide") target = page.locator(".empty");
    else if (place === "composer") target = page.getByTestId("composer");
    else {
      if (isMobile) await openDrawer(page);
      target = page.getByTestId("sidebar");
    }
    const dt = await filesTransfer(page, [{ name: "새대화-놓기.txt", text: "새 대화에 놓은 메모" }]);
    const dropped = Date.now();
    const r = await dropOn(target, dt);
    expect(r).toMatchObject({ over: false, drop: false });
    await oneMoreChip(page, 0, "새대화-놓기.txt", dropped, place);
    // The conversation is made with the first file, listed in the sidebar; the address stays until the send.
    await expect(page.getByTestId("sidebar").getByTestId("conv")).toHaveCount(1);
    expect(new URL(page.url()).pathname).toBe("/");
    if (isMobile && place === "sidebar") {
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("scrim")).toHaveCount(0);
    }
    await page.getByLabel("메시지 입력").fill("놓은 파일 봐 줘");
    await page.getByLabel("메시지 입력").press("Enter");
    await expect(page).toHaveURL(/\/c\/[^/?]+$/, { timeout: 15_000 });
    await expect(page.getByTestId("user-message").getByTestId("file-ref")).toHaveCount(1);
    await expect(page.getByTestId("user-message").getByTestId("file-ref")).toContainText("새대화-놓기.txt");
  });

for (const where of ["conversation", "new conversation"] as const)
  test(`C3 — the cover shows within 0.1 s of a file drag coming in and goes within 0.1 s of it leaving or dropping (${where})`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const who = await newMember(browser, baseURL!, "drop-c3");
    await signIn(page, baseURL!, who);
    await watchDropUi(page);
    let target: Locator;
    if (where === "conversation") {
      const c = await newConversation(page.request, baseURL!, `덮개 ${tag()}`);
      await page.goto(`/c/${c.id}`);
      await expect(page.locator(".topbar .title")).toHaveText(c.title);
      target = page.getByTestId("thread");
    } else {
      await page.goto("/");
      await expect(page.locator(".empty h1")).toBeVisible();
      target = page.locator(".empty");
    }
    const cover = page.getByTestId("drop-layer");
    const dt = await filesTransfer(page, [{ name: "덮개.txt", text: "덮개 시험" }]);

    // (a1) In on an element and out of the window from that same element — through nothing else — before the cover
    // is painted: both events in one go (nothing drawn between them), then the leave the moment the cover is put in
    // the page. Timed in the page as fired: if it showed, it is gone within 0.1 s of the leave, and not back after it.
    for (const how of ["one go", "as drawn"] as const) {
      const { entered, left, drawn } = await inAndOut(target, dt, how);
      expect(drawn, `a1 ${how}: the leave came as the cover was drawn`).toBe(how === "as drawn");
      await page.waitForTimeout(500);
      expect(coverAfterLeave(await dropLog(page), entered, left), `a1 ${how}`).toEqual([]);
      await expect(cover).toHaveCount(0);
    }
    // … and once it is painted.
    let since = await pageNow(page);
    await fire(target, "dragenter", dt);
    const enter = lastAt(await dropLog(page), "fire:dragenter")!;
    const on = await waitFor(page, "note:on", since);
    expect(on - enter, "a1: shown within 0.1 s").toBeLessThanOrEqual(100);
    await expect(cover).toHaveCount(1);
    await expect(page.getByText(COVER)).toBeVisible();
    await fire(target, "dragleave", dt);
    const left = lastAt(await dropLog(page), "fire:dragleave")!;
    const off = await waitFor(page, "note:off", left);
    expect(off - left, "a1: gone within 0.1 s").toBeLessThanOrEqual(100);
    await page.waitForTimeout(500);
    expect(coverAfterLeave(await dropLog(page), enter, left), "a1 painted").toEqual([]);

    // (a2) In on the element, onto the cover (as a browser goes once it is drawn), out of the window from the cover.
    since = await pageNow(page);
    await fire(target, "dragenter", dt);
    await waitFor(page, "note:on", since);
    await fire(cover, "dragenter", dt);
    await fire(target, "dragleave", dt);
    await page.waitForTimeout(150);
    expect(countAfter(await dropLog(page), "note:off", since), "a2: still over the cover").toBe(0);
    await fire(cover, "dragleave", dt);
    const leftCover = lastAt(await dropLog(page), "fire:dragleave")!;
    const off2 = await waitFor(page, "note:off", leftCover);
    expect(off2 - leftCover, "a2: gone within 0.1 s").toBeLessThanOrEqual(100);
    await page.waitForTimeout(500);
    expect(coverAfterLeave(await dropLog(page), since, leftCover), "a2").toEqual([]);

    // (b) In, then dropped: gone within 0.1 s, the file taken.
    since = await pageNow(page);
    await fire(target, "dragenter", dt);
    await waitFor(page, "note:on", since);
    await fire(target, "dragover", dt);
    await fire(target, "drop", dt);
    const dropped = lastAt(await dropLog(page), "fire:drop")!;
    const off3 = await waitFor(page, "note:off", dropped);
    expect(off3 - dropped, "b: gone within 0.1 s").toBeLessThanOrEqual(100);
    await expect(chips(page)).toHaveCount(1);

    // Text and a link: never a cover.
    since = await pageNow(page);
    for (const data of [{ "text/plain": "그냥 글" }, { "text/uri-list": "https://example.com/" }]) {
      const tdt = await dataTransfer(page, data);
      for (const type of ["dragenter", "dragover", "dragleave"] as const) await fire(target, type, tdt);
    }
    await page.waitForTimeout(200);
    const log = await dropLog(page);
    expect(countAfter(log, "note:on", since)).toBe(0);
    expect(countAfter(log, "layer:on", since)).toBe(0);
  });

test("C3 (a1) check — a cover gone 130 ms after the leave fails it (a synthetic late hide)", async ({
  page,
  browser,
  baseURL,
}) => {
  const who = await newMember(browser, baseURL!, "drop-c3-late");
  await signIn(page, baseURL!, who);
  await watchDropUi(page);
  await lateLeave(page, 130);
  const c = await newConversation(page.request, baseURL!, `늦은 덮개 ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  const dt = await filesTransfer(page, [{ name: "덮개.txt", text: "덮개 시험" }]);
  for (const how of ["one go", "as drawn"] as const) {
    const { entered, left, drawn } = await inAndOut(page.getByTestId("thread"), dt, how);
    expect(drawn, `a1 ${how}: the leave came as the cover was drawn`).toBe(how === "as drawn");
    await page.waitForTimeout(500);
    const problems = coverAfterLeave(await dropLog(page), entered, left);
    console.log(`C3 a1 ${how}, hidden 130 ms late: ${problems.join("; ")}`);
    expect(problems, `a1 ${how}: the check fails`).toContainEqual(
      expect.stringMatching(/^gone \d+ ms after leaving$/),
    );
  }
});

test("C4 — text, links and drags that start on the page attach nothing and keep the browser's default", async ({
  page,
  browser,
  baseURL,
}) => {
  const who = await newMember(browser, baseURL!, "drop-c4");
  await signIn(page, baseURL!, who);
  await watchDropUi(page);
  const c = await newConversation(page.request, baseURL!, `안 받는 끌기 ${tag()}`);
  const fileId = await upload(page.request, baseURL!, c.id, "보낸메모.txt");
  await runCommand(page.request, baseURL!, c.id, "이 파일 봐 줘", [fileId]);
  const uploads = countUploads(page);
  await page.goto(`/c/${c.id}`);
  const link = page.getByTestId("user-message").getByTestId("file-ref");
  await expect(link).toBeVisible();
  const thread = page.getByTestId("thread");
  const box = page.getByLabel("메시지 입력");
  const since = await pageNow(page);
  for (const data of [{ "text/plain": "끌어온 글" }, { "text/uri-list": "https://example.com/page" }])
    for (const [where, target] of [
      ["thread", thread],
      ["text box", box],
    ] as const) {
      const r = await dropOn(target, await dataTransfer(page, data));
      expect(r, `${Object.keys(data)[0]} on the ${where}`).toEqual({ enter: true, over: true, drop: true });
    }
  // A drag that starts on the page (its own file link) with a file in it: not a file from outside.
  const dt = await filesTransfer(page, [{ name: "안에서.txt", text: "페이지 안에서 시작한 끌기" }]);
  await fire(link, "dragstart", dt);
  expect(await dropOn(thread, dt)).toEqual({ enter: true, over: true, drop: true });
  await fire(link, "dragend", dt);
  await page.waitForTimeout(300);
  await expect(chips(page)).toHaveCount(0);
  expect(uploads.n).toBe(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  const log = await dropLog(page);
  expect(countAfter(log, "note:on", since)).toBe(0);
  expect(countAfter(log, "layer:on", since)).toBe(0);
});

/** The screens without a composer the spec names (C5): where to go, and what to drop on (outside any frame). */
const SCREENS: { name: string; open: (page: Page, baseURL: string) => Promise<Locator> }[] = [
  { name: "settings", open: async (page) => (await page.goto("/settings"), page.locator("main.main")) },
  { name: "schedules", open: async (page) => (await page.goto("/schedules"), page.locator("main.main")) },
  { name: "shared", open: async (page) => (await page.goto("/shared"), page.locator("main.main")) },
  { name: "artifacts", open: async (page) => (await page.goto("/artifacts"), page.locator("main.main")) },
  {
    name: "notifications",
    open: async (page) => (await page.goto("/notifications"), page.locator("main.main")),
  },
  { name: "admin", open: async (page) => (await page.goto("/admin"), page.locator("main.main")) },
  {
    name: "file viewer",
    open: async (page, baseURL) => {
      const c = await newConversation(page.request, baseURL, `파일 보기 ${tag()}`);
      const id = await upload(page.request, baseURL, c.id, "보기.txt");
      await page.goto(`/c/${c.id}/files/${id}`);
      return page.locator("main.main");
    },
  },
  {
    name: "artifact page",
    open: async (page, baseURL) => {
      const c = await newConversation(page.request, baseURL, `아티팩트 ${tag()}`);
      await runCommand(page.request, baseURL, c.id, "/artifact html 놓기 메모\n<h1>메모</h1>");
      const list = (await (await page.request.get(`/api/conversations/${c.id}/artifacts`)).json()) as {
        items: { id: string }[];
      };
      await page.goto(`/a/${list.items[0]!.id}`);
      // An HTML artifact's body is a sandboxed frame — a document of its own: the drop goes on the screen around it.
      await expect(page.getByTestId("artifact-frame")).toHaveAttribute("sandbox", "allow-scripts");
      return page.locator(".topbar");
    },
  },
  {
    name: "page not found",
    open: async (page) => (await page.goto(`/nope-${tag()}`), page.locator("main.main")),
  },
  {
    name: "conversation that cannot be opened",
    open: async (page) => {
      await page.goto(`/c/${crypto.randomUUID()}`);
      await expect(page.getByText("대화를 열 수 없어요")).toBeVisible();
      return page.locator("main.main");
    },
  },
];

for (const screen of SCREENS)
  test(`C5 — ${screen.name}: no composer here — the drop is refused with the notice for 5 s, nothing opened`, async ({
    page,
    baseURL,
  }) => {
    await useAccount(page, screen.name === "admin" ? ADMIN : SON);
    await watchDropUi(page);
    const uploads = countUploads(page);
    const at = await screen.open(page, baseURL!);
    await expect(page.locator(".topbar")).toBeVisible();
    const url = page.url();
    const since = await pageNow(page);
    const r = await dropOn(at, await filesTransfer(page, [{ name: "엉뚱한곳.txt", text: "대화 밖에 놓음" }]));
    expect(r).toMatchObject({ over: false, drop: false });
    const dropped = lastAt(await dropLog(page), "fire:drop")!;
    const on = await waitFor(page, "notice:on", dropped);
    expect(on - dropped, "notice within 0.5 s").toBeLessThanOrEqual(500);
    await expect(page.getByTestId("drop-notice")).toHaveText(NOTICE);
    const off = await waitFor(page, "notice:off", on, 8_000);
    expect(off - on, "shown for 5 s").toBeGreaterThanOrEqual(4_900);
    expect(off - on, "shown for 5 s").toBeLessThanOrEqual(5_600);
    expect(page.url()).toBe(url);
    expect(uploads.n).toBe(0);
    await expect(chips(page)).toHaveCount(0);
    expect(countAfter(await dropLog(page), "note:on", since)).toBe(0);
  });

test("C5 — right after a switch to a screen without a composer, a drop gives the notice — the conversation left takes nothing (review 1)", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const who = await newMember(browser, baseURL!, "drop-switch-settings");
  await signIn(page, baseURL!, who);
  const c = await newConversation(page.request, baseURL!, `떠난 대화 ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  const uploads = countUploads(page);
  if (isMobile) await openDrawer(page);
  const landed = await armSwitchDrop(page, "설정에-놓기.txt", "no composer");
  await page.getByTestId("sidebar").locator('a[href="/settings"]').click();
  expect(await landed()).toEqual({ path: "/settings", prevented: true });
  // Soft: a run where the conversation left takes the drop records each of these.
  await expect.soft(page.getByTestId("drop-notice"), "the notice").toHaveText(NOTICE, { timeout: 2_000 });
  await page.waitForTimeout(1_000);
  expect.soft(uploads.n, "uploads").toBe(0);
  expect.soft(await fileCount(page.request, c.id), "files of the conversation left").toBe(0);
  await expect.soft(chips(page), "chips").toHaveCount(0);
});

test("C5 — the notice over the top bar takes no press: the button under it still works (narrow screen)", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.skip(!isMobile, "only a narrow screen's top bar has a button under the notice");
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `안내 아래 ${tag()}`);
  const id = await upload(page.request, baseURL!, c.id, "아래.txt");
  await page.goto(`/c/${c.id}/files/${id}`);
  const back = page.getByTestId("file-view-back");
  await expect(back).toBeVisible();
  // The file's info puts "원본 내려받기" beside it, which moves the button: measured once it is there (#325).
  await expect(page.getByRole("link", { name: "원본 내려받기" })).toBeVisible();
  const r = await dropOn(
    page.locator("main.main"),
    await filesTransfer(page, [{ name: "엉뚱한곳.txt", text: "x" }]),
  );
  expect(r).toMatchObject({ over: false, drop: false });
  const notice = page.getByTestId("drop-notice");
  await expect(notice).toHaveText(NOTICE);
  const n = (await notice.boundingBox())!;
  const b = (await back.boundingBox())!;
  // Where the notice lies over the file viewer's "← 대화로".
  const x0 = Math.max(n.x, b.x);
  const x1 = Math.min(n.x + n.width, b.x + b.width);
  const y0 = Math.max(n.y, b.y);
  const y1 = Math.min(n.y + n.height, b.y + b.height);
  expect(Math.min(x1 - x0, y1 - y0), "the notice lies over the button").toBeGreaterThan(8);
  const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
  // A press there reaches the button under the notice, not the notice.
  const hit = await page.evaluate(
    ([x, y]) => document.elementFromPoint(x!, y!)?.closest('[data-testid="file-view-back"]') !== null,
    [x, y],
  );
  expect(hit, "the button is what a press there reaches").toBe(true);
  await expect(notice).toBeVisible();
  await page.touchscreen.tap(x, y);
  await expect(page).toHaveURL(new RegExp(`/c/${c.id}$`));
});

for (const cover of ["references dialog", "sign-in check"] as const)
  test(`C5 — the ${cover} open over the conversation: the drop is blocked only — no file, no notice`, async ({
    page,
    baseURL,
  }) => {
    await useAccount(page, SON);
    await watchDropUi(page);
    const uploads = countUploads(page);
    const c = await newConversation(page.request, baseURL!, `막힌 화면 ${tag()}`);
    await page.goto(`/c/${c.id}`);
    await expect(page.locator(".topbar .title")).toHaveText(c.title);
    if (cover === "references dialog") {
      await page.getByTestId("references-open").click();
      await expect(page.getByTestId("references-dialog")).toBeVisible();
    } else {
      await page.route("**/api/auth/state", (route) =>
        route.fulfill({ status: 500, json: { error: "internal" } }),
      );
      await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByTestId("auth-lock")).toBeVisible({ timeout: 10_000 });
    }
    const since = await pageNow(page);
    const r = await dropOn(
      page.getByTestId("thread"),
      await filesTransfer(page, [{ name: "막힘.txt", text: "x" }]),
    );
    expect(r).toMatchObject({ over: false, drop: false });
    await page.waitForTimeout(700);
    await expect(chips(page)).toHaveCount(0);
    expect(uploads.n).toBe(0);
    const log = await dropLog(page);
    expect(countAfter(log, "notice:on", since)).toBe(0);
    expect(countAfter(log, "note:on", since)).toBe(0);
  });

test("C6 — 15 files sent, 7 dropped: 5 go, 2 fail on the limit; a shared reader's drop is refused (권한이 없어요)", async ({
  page,
  browser,
  baseURL,
}, info) => {
  test.skip(info.project.name !== "desktop", "spec C6: desktop");
  test.setTimeout(90_000);
  const owner = await newMember(browser, baseURL!, "drop-c6-owner");
  const viewer = await newMember(browser, baseURL!, "drop-c6-viewer");
  await signIn(page, baseURL!, owner);
  const c = await newConversation(page.request, baseURL!, `자리 한도 ${tag()}`);
  const ids: string[] = [];
  for (let i = 0; i < 15; i++) ids.push(await upload(page.request, baseURL!, c.id, `보낸-${i + 1}.txt`));
  await runCommand(page.request, baseURL!, c.id, "15개 보냄", ids);
  await page.goto(`/c/${c.id}`);
  await expect(page.getByTestId("user-message").getByTestId("file-ref")).toHaveCount(15);
  const files = Array.from({ length: 7 }, (_, i) => ({ name: `놓기-${i + 1}.txt`, text: `메모 ${i + 1}` }));
  const r = await dropOn(page.getByTestId("thread"), await filesTransfer(page, files));
  expect(r).toMatchObject({ over: false, drop: false });
  await expect(chips(page)).toHaveCount(7);
  for (let i = 0; i < 5; i++) await expect(chips(page).nth(i)).toHaveAttribute("data-status", "done");
  for (const i of [5, 6]) {
    await expect(chips(page).nth(i)).toHaveAttribute("data-status", "failed");
    await expect(chips(page).nth(i)).toContainText(TOO_MANY);
  }
  await expect.poll(() => fileCount(page.request, c.id)).toBe(20);

  // (b) The owner's list is 20 (15 sent + 5 unsent), the shared one 15 (sent only): the reader's check passes, the
  // server refuses the upload.
  const share = await page.request.post(`/api/conversations/${c.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const ctx = await browser.newContext({ baseURL: baseURL! });
  try {
    const vpage = await ctx.newPage();
    await signIn(vpage, baseURL!, viewer);
    expect(await fileCount(vpage.request, c.id)).toBe(15);
    await vpage.goto(`/c/${c.id}`);
    await expect(vpage.getByTestId("user-message")).toHaveCount(1);
    const dropped = Date.now();
    const vr = await dropOn(
      vpage.getByTestId("thread"),
      await filesTransfer(vpage, [{ name: "읽는사람.txt", text: "공유받은 사람이 놓음" }]),
    );
    expect(vr).toMatchObject({ over: false, drop: false });
    const chip = vpage.getByTestId("attachment");
    await expect(chip).toHaveCount(1);
    await expect(chip).toHaveAttribute("data-status", "failed", { timeout: 2_000 });
    await expect(chip).toContainText("권한이 없어요.");
    expect(Date.now() - dropped).toBeLessThanOrEqual(2_000);
    expect(await fileCount(page.request, c.id)).toBe(20);
  } finally {
    await ctx.close();
  }
});

test("#702 C1·C3 — an .aac dropped on the conversation is attached and sent: a chip to download it, no player", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `녹음 놓기 ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  // Two ADTS frames of 64 bytes (made here — no sound is played).
  const frame = [0xff, 0xf1, 0x50, 0x40, 0x08, 0x1f, 0xfc, ...Array<number>(57).fill(0x21)];
  const dropped = Date.now();
  const r = await dropOn(
    page.getByTestId("thread"),
    await filesTransfer(page, [{ name: "녹음.aac", bytes: [...frame, ...frame], type: "audio/aac" }]),
  );
  expect(r).toMatchObject({ over: false, drop: false });
  await oneMoreChip(page, 0, "녹음.aac", dropped, "thread");
  await page.getByLabel("메시지 입력").fill("녹음 보냄");
  await page.getByRole("button", { name: "보내기" }).click();
  const sent = page.getByTestId("user-message");
  await expect(sent.getByTestId("file-ref")).toContainText("녹음.aac");
  await expect(sent.getByTestId("file-ref-audio")).toHaveCount(0);
  const href = await sent.getByTestId("file-ref").getAttribute("href");
  const got = await page.request.get(href!);
  expect(got.headers()["content-type"]).toBe("audio/aac");
  expect([...(await got.body())]).toEqual([...frame, ...frame]);
});

test("C14 — an unsupported file dropped: the chip names every format the app takes (one text, zip too — #372)", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  const uploads = countUploads(page);
  const c = await newConversation(page.request, baseURL!, `형식 문구 ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  const r = await dropOn(
    page.getByTestId("thread"),
    await filesTransfer(page, [{ name: "그림.svg", text: "<svg/>", type: "image/svg+xml" }]),
  );
  expect(r).toMatchObject({ over: false, drop: false });
  const chip = chips(page);
  await expect(chip).toHaveCount(1);
  await expect(chip).toHaveAttribute("data-status", "failed");
  await expect(chip.locator(".attach-error")).toHaveText(UNSUPPORTED);
  expect(uploads.n).toBe(0);
});
