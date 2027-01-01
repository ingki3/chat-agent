import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type JSHandle, type Page } from "@playwright/test";
import { SON, csrf, newConversation, ownAccount, useAccount } from "./helpers.js";
import { dropLog, dropOn, fileCount, lastAt, pageNow, runCommand, tag } from "./file-drop-helpers.js";

/**
 * Zips (#372, spec v3 C7–C12): a zip dropped, picked with 📎 or pasted is unpacked by the server — in the macOS
 * sandbox, as in production — and each file in it that the app takes becomes a chip and a file of the conversation,
 * in zip order; what it leaves out is said below the chips; a zip that cannot be taken fails on one chip with its
 * reason. The zips are fixtures/zip (made by make-fixtures.py with Python's zipfile). The drags are made in the page
 * (as in file-drop.spec.ts) — a real drag of a zip or a folder from the operating system is checked by hand (the PR
 * lists it).
 */

test.use({ serviceWorkers: "block" });

// The e2e server runs as in production (NODE_ENV=production), where the zip worker only ever runs in the macOS sandbox
// (`sandbox-exec`). Elsewhere (the Linux CI) the same rules run in apps/server/test/zip.test.ts (the worker in process).
test.skip(
  process.platform !== "darwin",
  "unpacking a zip needs macOS sandbox-exec on a production-mode server; covered by apps/server/test/zip.test.ts elsewhere",
);

const FIX = path.join(import.meta.dirname, "../fixtures/zip");
const zipFile = (name: string) => fs.readFileSync(path.join(FIX, name));
const C7_NAMES = ["보고서.pdf", "표.xlsx", "메모.txt", "사진.png", "같은이름.txt", "같은이름 (2).txt"];
/** The bytes of c7.zip's entries as Python's zipfile unpacks them, in zip order. */
const C7_SHA = fs
  .readFileSync(path.join(FIX, "c7.sha256"), "utf8")
  .trim()
  .split("\n")
  .map((l) => l.split("  ")[0]!);
const NO_ROOM = (left: number, held: number) =>
  `자리가 모자라요 — 남은 자리 ${left}개, zip 안 파일 ${held}개. 새 대화에서 이어서 해 주세요.`;

const chips = (page: Page) => page.getByTestId("attachment");
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

/** A drag (or a paste) of these zips from outside the page: their bytes as they are. */
function zipTransfer(page: Page, files: { name: string; bytes: Buffer }[]): Promise<JSHandle<DataTransfer>> {
  return page.evaluateHandle(
    (list) => {
      const dt = new DataTransfer();
      for (const f of list) {
        const raw = atob(f.b64);
        const data = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
        dt.items.add(new File([data], f.name, { type: "application/zip" }));
      }
      return dt;
    },
    files.map((f) => ({ name: f.name, b64: f.bytes.toString("base64") })),
  );
}

/**
 * Records, from now on, every change of the composer's chips — when (the page's clock, as the drop log) and what
 * (`status|name|state` for each chip).
 */
async function watchChips(page: Page) {
  await page.evaluate(() => {
    const log: { at: number; chips: string[] }[] = [];
    (window as unknown as { __chips: typeof log }).__chips = log;
    const read = () =>
      Array.from(document.querySelectorAll("[data-testid='attachment']")).map(
        (e) =>
          `${e.getAttribute("data-status")}|${e.querySelector(".attach-name")?.textContent ?? ""}|${e.querySelector(".muted")?.textContent ?? ""}`,
      );
    const note = () => {
      const now = read();
      if (JSON.stringify(log.at(-1)?.chips) !== JSON.stringify(now))
        log.push({ at: performance.now(), chips: now });
    };
    note();
    new MutationObserver(note).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  });
}
const chipLog = (page: Page) =>
  page.evaluate(() => (window as unknown as { __chips: { at: number; chips: string[] }[] }).__chips);

/** The first chip shown after `since` was the zip's — 'ZIP 파일 · 압축 푸는 중', never its own name — within 0.5 s. */
async function zipChipFirst(page: Page, since: number, where: string) {
  const first = (await chipLog(page)).find((e) => e.at >= since && e.chips.length > 0);
  expect(first?.chips, where).toEqual(["uploading|ZIP 파일|압축 푸는 중"]);
  expect(first!.at - since, `${where}: the zip's chip within 0.5 s`).toBeLessThanOrEqual(500);
}

/** `n` chips all done within 10 s of `since` (the chip log's first such moment). */
async function doneWithin10s(page: Page, n: number, since: number, where: string) {
  await expect(chips(page), where).toHaveCount(n, { timeout: 10_000 });
  for (let i = 0; i < n; i++)
    await expect(chips(page).nth(i), where).toHaveAttribute("data-status", "done", { timeout: 10_000 });
  const done = (await chipLog(page)).find(
    (e) => e.at >= since && e.chips.length === n && e.chips.every((c) => c.startsWith("done|")),
  );
  expect(done, where).toBeDefined();
  expect(done!.at - since, `${where}: all done within 10 s`).toBeLessThanOrEqual(10_000);
}

type Listed = { id: string; name: string; messageId: string | null };
async function serverFiles(request: APIRequestContext, conversationId: string) {
  return (
    (await (await request.get(`/api/conversations/${conversationId}/files`)).json()) as { items: Listed[] }
  ).items;
}

/** Uploads these bytes as one file (the API, as 📎 does) and returns its id. */
async function uploadBytes(
  request: APIRequestContext,
  baseURL: string,
  conversationId: string,
  name: string,
  bytes: Buffer,
) {
  const r = await request.post(`/api/conversations/${conversationId}/files`, {
    headers: {
      ...csrf(baseURL),
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(name),
      "x-upload-id": crypto.randomUUID(),
    },
    data: bytes,
  });
  expect(r.status()).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

async function extractOf(request: APIRequestContext, id: string) {
  const r = await request.get(`/api/files/${id}/extract?limit=1`);
  return ((await r.json()) as { extract: { status: string; code: string | null } }).extract;
}

/** Its extraction once it is final: status and code. */
async function settledExtract(request: APIRequestContext, id: string) {
  let e = await extractOf(request, id);
  await expect
    .poll(async () => (e = await extractOf(request, id)).status, { timeout: 90_000 })
    .not.toBe("pending");
  return { status: e.status, code: e.code };
}

/**
 * C7's results with the six chips on screen: the server's six files in zip order, named as the spec says, with the
 * bytes the standard tool unpacks; each read as the same bytes uploaded on their own are; Enter sends all six.
 */
async function sixFilesAsInTheZip(page: Page, baseURL: string, conversationId: string, where: string) {
  await expect(chips(page), where).toHaveCount(6, { timeout: 10_000 });
  await expect(chips(page).locator(".attach-name"), where).toHaveText(C7_NAMES);
  const files = await serverFiles(page.request, conversationId);
  expect(
    files.map((f) => f.name),
    where,
  ).toEqual(C7_NAMES);
  const bytes: Buffer[] = [];
  for (const f of files)
    bytes.push(Buffer.from(await (await page.request.get(`/api/files/${f.id}/content`)).body()));
  expect(bytes.map(sha), where).toEqual(C7_SHA);
  const other = await newConversation(page.request, baseURL, `zip 비교 ${tag()}`);
  const alone: string[] = [];
  for (const [i, f] of files.entries())
    alone.push(await uploadBytes(page.request, baseURL, other.id, f.name, bytes[i]!));
  const mine: unknown[] = [];
  const theirs: unknown[] = [];
  for (const f of files) mine.push(await settledExtract(page.request, f.id));
  for (const id of alone) theirs.push(await settledExtract(page.request, id));
  expect(mine, `${where}: read as the same bytes uploaded alone`).toEqual(theirs);
  await page.getByLabel("메시지 입력").fill("이 자료 봐 줘");
  await page.getByLabel("메시지 입력").press("Enter");
  await expect(page.getByTestId("user-message").last().getByTestId("file-ref"), where).toHaveCount(6);
  await expect(chips(page), where).toHaveCount(0);
}

/** Opens the conversation and waits until its screen is drawn. */
async function openConversation(page: Page, c: { id: string; title: string }) {
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  await expect(page.getByTestId("composer")).toBeVisible();
}

/** A conversation whose first `n` files went with a message (no chips): `20 - n` places left. */
async function conversationHolding(request: APIRequestContext, baseURL: string, n: number) {
  const c = await newConversation(request, baseURL, `zip 자리 ${tag()}`);
  const ids: string[] = [];
  for (let i = 0; i < n; i++)
    ids.push(await uploadBytes(request, baseURL, c.id, `있던-${i + 1}.txt`, Buffer.from(`${i}\n`)));
  await runCommand(request, baseURL, c.id, "있던 파일들", ids);
  return c;
}

test("C7 (a) — a zip dropped on the thread: one chip while it is unpacked, then its six files in zip order, read like uploads, sent with Enter", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `zip 놓기 ${tag()}`);
  await openConversation(page, c);
  await watchChips(page);
  await dropOn(
    page.getByTestId("thread"),
    await zipTransfer(page, [{ name: "자료 묶음.zip", bytes: zipFile("c7.zip") }]),
  );
  const droppedAt = lastAt(await dropLog(page), "fire:drop")!;
  await zipChipFirst(page, droppedAt, "C7 (a)");
  await doneWithin10s(page, 6, droppedAt, "C7 (a)");
  await expect(page.getByText("자료 묶음")).toHaveCount(0);
  await sixFilesAsInTheZip(page, baseURL!, c.id, "C7 (a)");
});

test("C8 — what a zip leaves out is said below the chips, by name with its reason; the entries an OS adds are not", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.skip(isMobile, "desktop once (spec C8)");
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `zip 건너뜀 ${tag()}`);
  await openConversation(page, c);
  await watchChips(page);
  await dropOn(
    page.getByTestId("thread"),
    await zipTransfer(page, [{ name: "섞인 묶음.zip", bytes: zipFile("c8.zip") }]),
  );
  const droppedAt = lastAt(await dropLog(page), "fire:drop")!;
  await doneWithin10s(page, 3, droppedAt, "C8");
  await expect(chips(page).locator(".attach-name")).toHaveText(["a.pdf", "b.docx", "c.csv"]);
  const note = page.getByTestId("zip-note");
  await expect(note).toHaveCount(1);
  await expect(note.locator(".zip-note-head")).toHaveText("3개를 받았어요. 7개는 받지 않았어요.");
  await expect(note.getByTestId("zip-skipped")).toHaveText([
    "d.exe — 지원하지 않는 형식",
    "e.svg — 지원하지 않는 형식",
    "f.gif — 지원하지 않는 형식",
    "g.doc — 지원하지 않는 형식",
    "h.txt — 빈 파일",
    "i.pdf — 내용이 확장자와 다름",
    "j.zip — 압축 안의 압축은 풀지 않아요",
  ]);
  const said = (await note.textContent()) ?? "";
  for (const quiet of ["__MACOSX", "._a.pdf", "._b.docx", ".DS_Store", "Thumbs.db"])
    expect(said).not.toContain(quiet);
  expect((await serverFiles(page.request, c.id)).map((f) => f.name)).toEqual(["a.pdf", "b.docx", "c.csv"]);
});

test("C9 — a zip refused whole (a name out of the archive; a header that lies about its size): one failed chip with its reason, no file", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.skip(isMobile, "desktop once (spec C9)");
  await useAccount(page, SON);
  for (const [zip, reason] of [
    ["path.zip", "zip 안 파일 이름에 허용되지 않는 경로가 있어요"],
    ["bomb.zip", "너무 크거나 복잡한 zip이에요"],
  ] as const) {
    const c = await newConversation(page.request, baseURL!, `zip 거절 ${tag()}`);
    await openConversation(page, c);
    await dropOn(page.getByTestId("thread"), await zipTransfer(page, [{ name: zip, bytes: zipFile(zip) }]));
    await expect(chips(page), zip).toHaveCount(1);
    await expect(chips(page), zip).toHaveAttribute("data-status", "failed", { timeout: 10_000 });
    await expect(chips(page).locator(".attach-error"), zip).toHaveText(reason);
    await expect(chips(page).locator(".attach-name"), zip).toHaveText("ZIP 파일");
    expect(await fileCount(page.request, c.id), zip).toBe(0);
  }
});

test("C11 (a) — three places left, four files in the zip: refused once it is open, with both numbers; nothing stored", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.skip(isMobile, "desktop once (spec C11 (a))");
  test.setTimeout(120_000);
  await useAccount(page, SON);
  const c = await conversationHolding(page.request, baseURL!, 17);
  await openConversation(page, c);
  await dropOn(
    page.getByTestId("thread"),
    await zipTransfer(page, [{ name: "넷.zip", bytes: zipFile("c11-four.zip") }]),
  );
  await expect(chips(page)).toHaveAttribute("data-status", "failed", { timeout: 10_000 });
  await expect(chips(page).locator(".attach-error")).toHaveText(NO_ROOM(3, 4));
  expect(await fileCount(page.request, c.id)).toBe(17);
});

/** Waits until none of the page's chips is still under way; then its chips as `status|name|error`. */
async function settledChips(page: Page) {
  await expect(page.locator("[data-testid='attachment'][data-status='uploading']")).toHaveCount(0, {
    timeout: 15_000,
  });
  return chips(page).evaluateAll((els) =>
    els.map(
      (e) =>
        `${e.getAttribute("data-status")}|${e.querySelector(".attach-name")?.textContent ?? ""}|${e.querySelector(".attach-error")?.textContent ?? ""}`,
    ),
  );
}

test("C12 (b) — picked with 📎 (its picker offers .zip): as when dropped", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.skip(isMobile, "desktop once (spec C12)");
  test.setTimeout(240_000);
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `zip 고르기 ${tag()}`);
  await openConversation(page, c);
  const input = page.getByTestId("file-input");
  expect((await input.getAttribute("accept"))?.split(",")).toContain(".zip");
  await watchChips(page);
  const since = await pageNow(page);
  await input.setInputFiles([
    { name: "자료 묶음.zip", mimeType: "application/zip", buffer: zipFile("c7.zip") },
  ]);
  await zipChipFirst(page, since, "C12 (b)");
  await doneWithin10s(page, 6, since, "C12 (b)");
  await sixFilesAsInTheZip(page, baseURL!, c.id, "C12 (b)");
});

test("C12 (c) — pasted into the message box: as when dropped", async ({ page, baseURL, isMobile }) => {
  test.skip(isMobile, "desktop once (spec C12)");
  test.setTimeout(240_000);
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `zip 붙여넣기 ${tag()}`);
  await openConversation(page, c);
  await watchChips(page);
  const since = await pageNow(page);
  await page.getByLabel("메시지 입력").evaluate((el, b64) => {
    const raw = atob(b64);
    const data = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([data], "자료 묶음.zip", { type: "application/zip" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, zipFile("c7.zip").toString("base64"));
  await zipChipFirst(page, since, "C12 (c)");
  await doneWithin10s(page, 6, since, "C12 (c)");
  await sixFilesAsInTheZip(page, baseURL!, c.id, "C12 (c)");
});

// Tests over 20 s (T6) and the ones that load the one server for seconds: @heavy — run after the others, on their own
// (playwright.config.ts), one after another here so the extraction queue C7 (b) needs empty is not filled by the
// ten-round tests. Each sets its own time limit.
test.describe("zip — heavy", { tag: "@heavy" }, () => {
  test.describe.configure({ mode: "serial" });

  test("C7 (b) — dropped while another file is being read (its extraction held 30 s, running from before the drop until after the zip is in): unpacked without waiting for it", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C7 (b))");
    test.setTimeout(240_000);
    await useAccount(page, SON);
    const busy = await newConversation(page.request, baseURL!, `zip 긴 추출 ${tag()}`);
    // The extraction queue empty first: it reads one file at a time, in order — a file read to the end means every
    // file before it is done.
    const before = await uploadBytes(page.request, baseURL!, busy.id, "먼저.txt", Buffer.from("앞선 메모\n"));
    await settledExtract(page.request, before);
    // Then a file the e2e server reads for 30 s (FAKE_EXTRACT_HOLD, `hold-…`): with nothing before it, it starts now.
    const heldAt = Date.now();
    const held = await uploadBytes(
      page.request,
      baseURL!,
      busy.id,
      "hold-긴 추출.txt",
      Buffer.from("오래 읽히는 메모\n"),
    );
    try {
      const c = await newConversation(page.request, baseURL!, `zip 추출 중 ${tag()}`);
      await openConversation(page, c);
      await watchChips(page);
      // Well into its 30 s.
      await page.waitForTimeout(Math.max(0, heldAt + 2_000 - Date.now()));
      const dropAt = Date.now();
      await dropOn(
        page.getByTestId("thread"),
        await zipTransfer(page, [{ name: "자료 묶음.zip", bytes: zipFile("c7.zip") }]),
      );
      const droppedAt = lastAt(await dropLog(page), "fire:drop")!;
      await zipChipFirst(page, droppedAt, "C7 (b)");
      await doneWithin10s(page, 6, droppedAt, "C7 (b)");
      // The zip is in while that file is still being read…
      expect((await extractOf(page.request, held)).status).toBe("pending");
      // …which ends 30 s after it started: it had started before the drop (its 30 s held whole).
      await expect
        .poll(async () => (await extractOf(page.request, held)).status, { timeout: 60_000, intervals: [250] })
        .not.toBe("pending");
      const endedAt = Date.now();
      expect(endedAt - heldAt, "its extraction held its 30 s").toBeGreaterThanOrEqual(30_000);
      expect(endedAt - 30_000, "its extraction had started before the drop").toBeLessThanOrEqual(dropAt);
      await sixFilesAsInTheZip(page, baseURL!, c.id, "C7 (b)");
    } finally {
      await page.request.delete(`/api/files/${held}`, { headers: csrf(baseURL!) });
    }
  });

  test("C7 (c) — moved to another conversation within 0.5 s of the drop, back 10 s later: its six files are there, in zip order", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C7 (c))");
    test.setTimeout(240_000);
    await ownAccount(page, baseURL!, "zip-side");
    const other = await newConversation(page.request, baseURL!, `zip 다른 대화 ${tag()}`);
    const c = await newConversation(page.request, baseURL!, `zip 옮기기 ${tag()}`);
    await openConversation(page, c);
    const conv = (title: string) =>
      page.getByTestId("sidebar").getByTestId("conv").filter({ hasText: title });
    await expect(conv(other.title)).toBeVisible();
    await watchChips(page);
    await dropOn(
      page.getByTestId("thread"),
      await zipTransfer(page, [{ name: "자료 묶음.zip", bytes: zipFile("c7.zip") }]),
    );
    const droppedAt = lastAt(await dropLog(page), "fire:drop")!;
    await conv(other.title).click();
    const movedAt = await pageNow(page);
    expect(movedAt - droppedAt, "moved within 0.5 s of the drop").toBeLessThanOrEqual(500);
    await zipChipFirst(page, droppedAt, "C7 (c)");
    await expect(page).toHaveURL(new RegExp(`/c/${other.id}$`));
    await page.waitForTimeout(10_000);
    await conv(c.title).click();
    await expect(page).toHaveURL(new RegExp(`/c/${c.id}$`));
    await expect(chips(page)).toHaveCount(6);
    for (let i = 0; i < 6; i++) await expect(chips(page).nth(i)).toHaveAttribute("data-status", "done");
    await sixFilesAsInTheZip(page, baseURL!, c.id, "C7 (c)");
  });

  test("C12 (a) — the zip's ✕ while it is unpacked: no chip within 1 s, and no file 30 s later", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop once (spec C12)");
    test.setTimeout(90_000);
    await useAccount(page, SON);
    const c = await newConversation(page.request, baseURL!, `zip 취소 ${tag()}`);
    await openConversation(page, c);
    const cancels: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "DELETE" && new URL(r.url()).pathname.startsWith("/api/uploads/"))
        cancels.push(r.url());
    });
    await dropOn(
      page.getByTestId("thread"),
      await zipTransfer(page, [{ name: "자료 묶음.zip", bytes: zipFile("c7.zip") }]),
    );
    await expect(chips(page)).toHaveCount(1);
    const button = page.getByRole("button", { name: "ZIP 파일 빼기" });
    await button.click();
    const clicked = Date.now();
    await expect(chips(page)).toHaveCount(0, { timeout: 1_000 });
    expect(Date.now() - clicked).toBeLessThanOrEqual(1_000);
    await expect.poll(() => cancels.length).toBe(1);
    for (const until = Date.now() + 30_000; Date.now() < until;) {
      expect(await fileCount(page.request, c.id)).toBe(0);
      await page.waitForTimeout(3_000);
    }
    expect(await fileCount(page.request, c.id)).toBe(0);
    await expect(chips(page)).toHaveCount(0);
  });

  test("C11 (b) — two tabs drop a zip of two files at the same moment, ten times: 19 files — one zip whole, the other none and why", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop (spec C11 (b))");
    test.setTimeout(300_000);
    await useAccount(page, SON);
    const tab2 = await page.context().newPage();
    try {
      for (let round = 1; round <= 10; round++) {
        const where = `round ${round}`;
        const c = await conversationHolding(page.request, baseURL!, 17);
        await Promise.all([openConversation(page, c), openConversation(tab2, c)]);
        const [one, two] = await Promise.all([
          zipTransfer(page, [{ name: "둘.zip", bytes: zipFile("c11-two.zip") }]),
          zipTransfer(tab2, [{ name: "둘.zip", bytes: zipFile("c11-two.zip") }]),
        ]);
        await Promise.all([dropOn(page.getByTestId("thread"), one), dropOn(tab2.getByTestId("thread"), two)]);
        const seen = [...(await settledChips(page)), ...(await settledChips(tab2))];
        expect(
          seen.filter((s) => s.startsWith("failed|")),
          where,
        ).toEqual([`failed|ZIP 파일|${NO_ROOM(1, 2)}`]);
        expect(seen.filter((s) => s.startsWith("done|")).length, where).toBeGreaterThanOrEqual(2);
        expect(await fileCount(page.request, c.id), where).toBe(19);
      }
    } finally {
      await tab2.close();
    }
  });

  test("C11 (c) — one tab drops two zips of two files at once, ten times: 19 files — one zip whole, the other none and why", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop (spec C11 (c))");
    test.setTimeout(300_000);
    await useAccount(page, SON);
    for (let round = 1; round <= 10; round++) {
      const where = `round ${round}`;
      const c = await conversationHolding(page.request, baseURL!, 17);
      await openConversation(page, c);
      await dropOn(
        page.getByTestId("thread"),
        await zipTransfer(page, [
          { name: "첫째.zip", bytes: zipFile("c11-two.zip") },
          { name: "둘째.zip", bytes: zipFile("c11-two.zip") },
        ]),
      );
      const seen = await settledChips(page);
      expect(
        seen.filter((s) => s.startsWith("failed|")),
        where,
      ).toEqual([`failed|ZIP 파일|${NO_ROOM(1, 2)}`]);
      expect(
        seen.filter((s) => s.startsWith("done|")),
        where,
      ).toEqual(["done|가.txt|", "done|나.txt|"]);
      expect(await fileCount(page.request, c.id), where).toBe(19);
    }
  });
});
