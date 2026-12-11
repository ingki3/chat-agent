import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { backToChat, csrf, newMember, signIn, sourceStatuses } from "./helpers.js";

/**
 * Runtime switch with files, sources and artifacts (#53, PRD FR-3.5, 수용 기준 8·11). The e2e server runs the
 * scripted runtime as "Claude Code" and as "Codex" (FAKE_RUNTIME_CODEX=1). After the chip switches the runtime, the
 * new runtime's `/ref-…` commands make real tool calls with the ids **it read from its start context** (the
 * conversation references) — the same files, the same source, the next version of the same artifact — in both
 * directions, and in a forked shared conversation. The two real runtimes run the same scenarios in
 * apps/server/test/runtime-switch.test.ts (recorded protocols, real MCP calls). Fresh accounts per test.
 */

test.use({ serviceWorkers: "block" });

const SNIPPET = "메모리 가격 회복이 증가를 이끌었다";
const V1 = "# 회의 메모 v1\n- 관심 종목: 삼성전자";
const V2 = "# 회의 메모 v2\n- 관심 종목: 삼성전자\n- 목표가: 25만원";
const HWP_ROW = "학교 누리집 과제방에 PDF로 올립니다.";
const FIX = path.join(import.meta.dirname, "../fixtures/extract");

const LABEL = { "claude-code": "Claude Code", codex: "Codex" } as const;
type Rt = keyof typeof LABEL;
const DIRECTIONS: [Rt, Rt][] = [
  ["claude-code", "codex"],
  ["codex", "claude-code"],
];

/**
 * Sends a message from the composer and waits for its reply to finish. `artifact`: the reply makes or changes an
 * artifact, which the app shows on its page by itself (#172) — back to the conversation first.
 */
async function ask(page: Page, text: string, opts: { artifact?: boolean } = {}) {
  const replies = page.getByTestId("assistant");
  const before = await replies.count();
  await page.getByLabel("메시지 입력").fill(text);
  await page.getByRole("button", { name: "보내기" }).click();
  if (opts.artifact) await backToChat(page);
  await expect(replies).toHaveCount(before + 1, { timeout: 15_000 });
  const reply = replies.last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 30_000 });
  return reply;
}

/** The chip: this conversation's runtime from the next message on. */
async function switchTo(page: Page, rt: Rt) {
  await page.locator("#runtime-chip").click();
  const pop = page.getByRole("dialog", { name: "런타임·모델 선택" });
  await pop.getByRole("radio", { name: LABEL[rt] }).click();
  await expect(page.locator("#runtime-chip")).toContainText(LABEL[rt]);
  await page.keyboard.press("Escape");
}

const conversationId = (page: Page) => new URL(page.url()).pathname.split("/").at(-1)!;

type Msg = {
  role: string;
  runtime: string | null;
  parts: { type: string; citations?: { status: string; sourceId: string | null }[]; artifactId?: string }[];
};
async function messages(page: Page, id = conversationId(page)) {
  const r = await page.request.get(`/api/conversations/${id}/messages`);
  return ((await r.json()) as { items: Msg[] }).items;
}
const lastReply = async (page: Page) => (await messages(page)).findLast((m) => m.role === "assistant")!;
const noteOf = (m: Msg) => m.parts.find((p) => p.type === "citation_note")!.citations!;

/** On `from`: a web page cited and artifact v1. Returns the source and artifact ids. */
async function firstPart(page: Page, from: Rt) {
  await page.goto("/");
  await switchTo(page, from);
  await ask(page, "/cite partial");
  await page.waitForURL(/\/c\/[^/]+$/);
  const cited = await lastReply(page);
  expect(cited.runtime).toBe(from);
  const sourceId = noteOf(cited)[0]!.sourceId!;
  await ask(page, `/artifact markdown 회의 메모\n${V1}`, { artifact: true });
  const made = await lastReply(page);
  const artifactId = made.parts.find((p) => p.type === "artifact_ref")!.artifactId!;
  return { sourceId, artifactId };
}

async function latestVersion(page: Page, artifactId: string) {
  const r = await page.request.get(`/api/artifacts/${artifactId}`);
  expect(r.status()).toBe(200);
  return ((await r.json()) as { latestVersion: number }).latestVersion;
}

for (const [from, to] of DIRECTIONS) {
  test(`${LABEL[from]} → ${LABEL[to]}: the cited source is cited again and artifact v1 becomes v2`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const me = await newMember(browser, baseURL!, `switch-${from}`);
    await signIn(page, baseURL!, me);
    const first = await firstPart(page, from);

    await switchTo(page, to);
    const reply = await ask(page, `/ref-cite 0 ${SNIPPET}`);
    await expect(page.getByTestId("divider").last()).toHaveText(new RegExp(`여기부터\\s*${LABEL[to]}`));
    await expect.poll(() => sourceStatuses(reply)).toEqual(["verified"]);
    const again = await lastReply(page);
    expect(again.runtime).toBe(to);
    expect(noteOf(again).map((c) => [c.status, c.sourceId])).toEqual([["verified", first.sourceId]]);

    await ask(page, `/ref-artifact-update 0\n${V2}`, { artifact: true });
    const edited = await lastReply(page);
    expect(edited.runtime).toBe(to);
    expect(edited.parts).toContainEqual(
      expect.objectContaining({ type: "artifact_ref", artifactId: first.artifactId, version: 2 }),
    );
    expect(await latestVersion(page, first.artifactId)).toBe(2);
    const raw = await page.request.get(`/api/artifacts/${first.artifactId}/versions/2`);
    expect(raw.status()).toBe(200);
    expect(JSON.stringify(await raw.json())).toContain("목표가: 25만원");
  });
}

for (const [from, to] of DIRECTIONS) {
  test(`${LABEL[from]} → ${LABEL[to]}: PDF·HWP uploaded, then the same files cited after the switch`, async ({
    page,
    browser,
    baseURL,
  }) => {
    test.skip(
      process.platform !== "darwin",
      "file extraction needs macOS sandbox-exec on a production-mode server; covered by runtime-switch.test.ts",
    );
    const me = await newMember(browser, baseURL!, `switch-files-${from}`);
    await signIn(page, baseURL!, me);
    await page.goto("/");
    await switchTo(page, from);
    // One after the other: `/file-compare` takes the first upload as the PDF and the second as the HWP.
    for (const [name, mimeType] of [
      ["report.pdf", "application/pdf"],
      ["assignment.hwp", "application/x-hwp"],
    ] as const) {
      await page
        .getByTestId("file-input")
        .setInputFiles([{ name, mimeType, buffer: fs.readFileSync(path.join(FIX, name)) }]);
      for (const a of await page.getByTestId("attachment").all())
        await expect(a).toHaveAttribute("data-status", "done");
    }
    await expect(page.getByTestId("attachment")).toHaveCount(2);
    const compared = await ask(page, "/file-compare");
    await page.waitForURL(/\/c\/[^/]+$/);
    await expect.poll(() => sourceStatuses(compared), { timeout: 30_000 }).toEqual(["verified", "verified"]);

    await switchTo(page, to);
    // Where each file is in the references: the conversation's file list order (the same store order).
    const files = (await (
      await page.request.get(`/api/conversations/${conversationId(page)}/files`)
    ).json()) as {
      items: { name: string }[];
    };
    const hwpAt = files.items.findIndex((f) => f.name === "assignment.hwp");
    const pdfAt = files.items.findIndex((f) => f.name === "report.pdf");
    const hwp = await ask(page, `/ref-file-cite ${hwpAt} ${HWP_ROW}`);
    await expect.poll(() => sourceStatuses(hwp)).toEqual(["verified"]);
    await expect(hwp.getByTestId("citation-source")).toContainText("assignment.hwp");
    await expect(hwp.getByTestId("citation-source")).toContainText("3번째 표");
    const pdf = await ask(
      page,
      `/ref-file-cite ${pdfAt} Summary: the river clean-up removed 340 kg of waste.`,
    );
    await expect.poll(() => sourceStatuses(pdf)).toEqual(["verified"]);
    await expect(pdf.getByTestId("citation-source")).toContainText("report.pdf");
    await expect(pdf.getByTestId("citation-source")).toContainText("12쪽");
    expect((await lastReply(page)).runtime).toBe(to);
  });
}

for (const [from, to] of DIRECTIONS) {
  test(`a forked shared conversation, ${LABEL[from]} → ${LABEL[to]}: the copied source is fetched again, the copy changed`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const owner = await newMember(browser, baseURL!, `switch-owner-${from}`);
    const viewer = await newMember(browser, baseURL!, `switch-viewer-${from}`);
    await signIn(page, baseURL!, owner);
    const orig = await firstPart(page, from);
    const share = await page.request.post(`/api/conversations/${conversationId(page)}/shares`, {
      data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
      headers: csrf(baseURL!),
    });
    expect(share.status()).toBe(201);
    const shareId = ((await share.json()) as { id: string }).id;

    const ctx = await browser.newContext({ baseURL: baseURL! });
    const vpage = await ctx.newPage();
    await signIn(vpage, baseURL!, viewer);
    const forked = await vpage.request.post(`/api/shares/${shareId}/fork`, { headers: csrf(baseURL!) });
    expect(forked.status()).toBe(201);
    const fid = ((await forked.json()) as { conversation: { id: string } }).conversation.id;
    await vpage.goto(`/c/${fid}`);
    // The copied replies are on the page before anything is asked.
    const copied = (await messages(vpage, fid)).filter((m) => m.role === "assistant").length;
    await expect(vpage.getByTestId("assistant")).toHaveCount(copied);
    await switchTo(vpage, to);

    // The copied source has no page text: cited as it is, it is not shown as verified.
    const asIs = await ask(vpage, `/ref-cite 0 ${SNIPPET}`);
    await expect.poll(() => sourceStatuses(asIs)).not.toEqual(["verified"]);
    expect((await lastReply(vpage)).runtime).toBe(to);
    // Fetched again by its URL, then cited: verified.
    const refetched = await ask(vpage, `/ref-refetch-cite 0 ${SNIPPET}`);
    await expect.poll(() => sourceStatuses(refetched)).toEqual(["verified"]);
    const newSource = noteOf(await lastReply(vpage))[0]!.sourceId!;
    expect(newSource).not.toBe(orig.sourceId);

    // The artifact copy: read and changed; the original stays at v1.
    await ask(vpage, `/ref-artifact-update 0\n${V2}`, { artifact: true });
    const edited = await lastReply(vpage);
    const copyId = edited.parts.find((p) => p.type === "artifact_ref")!.artifactId!;
    expect(copyId).not.toBe(orig.artifactId);
    expect(await latestVersion(vpage, copyId)).toBe(2);
    expect(await latestVersion(page, orig.artifactId)).toBe(1);

    // Switched back: the fresh session is told the new source too, and cites it verified.
    await switchTo(vpage, from);
    const back = await ask(vpage, `/ref-cite 1 ${SNIPPET}`);
    await expect.poll(() => sourceStatuses(back)).toEqual(["verified"]);
    const last = await lastReply(vpage);
    expect(last.runtime).toBe(from);
    expect(noteOf(last)[0]!.sourceId).toBe(newSource);
    await ctx.close();
  });
}

/**
 * #312: the new-chat chip used before the defaults have come (a slow network — `switchTo` right after opening "/"
 * above). The pick is asked of the server at once with no base (its own start settings for this user), the chip shows
 * it meanwhile, and the conversation is made with what the server confirmed: the last pick wins over late defaults.
 */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}
const chip = (page: Page) => page.locator("#runtime-chip");

/** Picks `rt` on the chip, its popover left open. */
async function pick(page: Page, rt: Rt) {
  await chip(page).click();
  await page
    .getByRole("dialog", { name: "런타임·모델 선택" })
    .getByRole("radio", { name: LABEL[rt] })
    .click();
}

async function conversationRuntime(page: Page) {
  const r = await page.request.get(`/api/conversations/${conversationId(page)}`);
  return ((await r.json()) as { settings: { runtime: string } | null }).settings?.runtime;
}

test("a runtime picked on the new-chat chip before the defaults arrive is kept, and the chat is made with it (#312)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "early-pick");
  await signIn(page, baseURL!, me);
  // The defaults' answer and the chip's preview both held.
  const defaultsAsked = gate();
  const defaultsGo = gate();
  await page.route("**/api/settings/defaults", async (route) => {
    defaultsAsked.open();
    await defaultsGo.p;
    await route.continue();
  });
  const previews: unknown[] = [];
  const previewGo = gate();
  await page.route("**/api/settings/preview", async (route) => {
    previews.push(route.request().postDataJSON());
    await previewGo.p;
    await route.continue();
  });
  await page.goto("/");
  await defaultsAsked.p;
  await pick(page, "codex");
  // Shown at once, and asked of the server with no base.
  await expect(chip(page)).toContainText("Codex");
  await expect.poll(() => previews).toEqual([{ base: null, change: { runtime: "codex" } }]);
  // The defaults arrive after it: the chip keeps the pick.
  const defaultsAnswered = page.waitForResponse((r) => r.url().endsWith("/api/settings/defaults"));
  defaultsGo.open();
  expect((await defaultsAnswered).status()).toBe(200);
  await expect(chip(page)).toContainText("Codex");
  await expect(chip(page)).not.toContainText("Claude Code");
  // Sent while the preview is still on its way: the message waits for it, the chat is made with what it confirms.
  await page.keyboard.press("Escape");
  await page.getByLabel("메시지 입력").fill("기본값보다 먼저 고른 런타임");
  await page.getByRole("button", { name: "보내기" }).click();
  previewGo.open();
  await page.waitForURL(/\/c\/[^/]+$/);
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete", {
    timeout: 30_000,
  });
  expect(await conversationRuntime(page)).toBe("codex");
  expect((await lastReply(page)).runtime).toBe("codex");
});

test("the defaults never coming: the runtime picked is still computed by the server, kept, and the chat made with it (#312)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "no-defaults");
  await signIn(page, baseURL!, me);
  await page.route("**/api/settings/defaults", (route) => route.abort("connectionrefused"));
  await page.goto("/");
  const previewed = page.waitForResponse((r) => r.url().endsWith("/api/settings/preview"));
  await pick(page, "codex");
  expect((await previewed).status()).toBe(200);
  await expect(chip(page)).toContainText("Codex");
  await expect(page.getByRole("dialog", { name: "런타임·모델 선택" }).getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await ask(page, "기본값 없이 고른 런타임");
  await page.waitForURL(/\/c\/[^/]+$/);
  expect(await conversationRuntime(page)).toBe("codex");
  expect((await lastReply(page)).runtime).toBe("codex");
});

for (const when of ["approved", "still computed"] as const) {
  test(`a late \`start: null\` while the early pick is ${when}: the chip and the composer stay, and the message goes out with it (#312)`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const me = await newMember(browser, baseURL!, `late-null-${when === "approved" ? "a" : "c"}`);
    await signIn(page, baseURL!, me);
    // The defaults answer late, with nothing to start on — as for an account whose only way is the shared connection
    // while its own is at its limit (the chip offers 공용으로 쓰기, the preview approves it): the server's own answer,
    // its `start` null.
    const defaultsAsked = gate();
    const defaultsGo = gate();
    await page.route("**/api/settings/defaults", async (route) => {
      defaultsAsked.open();
      await defaultsGo.p;
      const res = await route.fetch();
      const headers: Record<string, string> = { ...res.headers() };
      delete headers["content-length"];
      const body = (await res.json()) as Record<string, unknown>;
      await route.fulfill({ status: res.status(), headers, json: { ...body, start: null } });
    });
    const previewGo = gate();
    await page.route("**/api/settings/preview", async (route) => {
      if (when === "still computed") await previewGo.p;
      await route.continue();
    });
    await page.goto("/");
    await defaultsAsked.p;
    const previewed = page.waitForResponse((r) => r.url().endsWith("/api/settings/preview"));
    await pick(page, "codex");
    if (when === "approved") expect((await previewed).status()).toBe(200);
    const defaultsAnswered = page.waitForResponse((r) => r.url().endsWith("/api/settings/defaults"));
    defaultsGo.open();
    expect(((await (await defaultsAnswered).json()) as { start: unknown }).start).toBeNull();
    // The page has had time to apply it: still the chat — its chip and composer, not '쓸 수 있는 런타임이 없어요'.
    await page.waitForTimeout(500);
    await expect(page.getByTestId("no-runtime")).toHaveCount(0);
    await expect(chip(page)).toContainText("Codex");
    await expect(page.getByLabel("메시지 입력")).toBeVisible();
    if (when === "still computed") {
      previewGo.open();
      expect((await previewed).status()).toBe(200);
      await expect(chip(page)).toContainText("Codex");
      await expect(page.getByTestId("no-runtime")).toHaveCount(0);
    }
    await page.keyboard.press("Escape");
    await ask(page, "기본값이 비어 늦게 와도 고른 런타임으로");
    await page.waitForURL(/\/c\/[^/]+$/);
    expect(await conversationRuntime(page)).toBe("codex");
    expect((await lastReply(page)).runtime).toBe("codex");
  });
}

test("a late `start: null`, then the early pick refused: the chip says why, the text stays, the first send stops (#312)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "late-null-refused");
  await signIn(page, baseURL!, me);
  // The defaults answer late with nothing to start on (the server's own answer, its `start` null); then the pick is
  // refused, as the server refuses a runtime the account may not use.
  const defaultsAsked = gate();
  const defaultsGo = gate();
  await page.route("**/api/settings/defaults", async (route) => {
    defaultsAsked.open();
    await defaultsGo.p;
    const res = await route.fetch();
    const headers: Record<string, string> = { ...res.headers() };
    delete headers["content-length"];
    const body = (await res.json()) as Record<string, unknown>;
    await route.fulfill({ status: res.status(), headers, json: { ...body, start: null } });
  });
  const previewGo = gate();
  await page.route("**/api/settings/preview", async (route) => {
    await previewGo.p;
    await route.fulfill({
      status: 403,
      headers: { "cache-control": "no-store" },
      json: { error: "runtime_not_allowed" },
    });
  });
  let made = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/conversations") made++;
  });
  await page.goto("/");
  await defaultsAsked.p;
  const text = "거절된 선택으로 쓴 글";
  await page.getByLabel("메시지 입력").fill(text);
  await pick(page, "codex");
  const defaultsAnswered = page.waitForResponse((r) => r.url().endsWith("/api/settings/defaults"));
  defaultsGo.open();
  expect(((await (await defaultsAnswered).json()) as { start: unknown }).start).toBeNull();
  const refused = page.waitForResponse((r) => r.url().endsWith("/api/settings/preview"));
  previewGo.open();
  expect((await refused).status()).toBe(403);
  // As any failed preview: the chip says why — and the screen, with what was typed, stays.
  await expect(page.getByRole("dialog", { name: "런타임·모델 선택" }).getByRole("alert")).toHaveText(
    "허용되지 않은 런타임이에요.",
  );
  await expect(page.getByTestId("no-runtime")).toHaveCount(0);
  await expect(page.getByLabel("메시지 입력")).toHaveValue(text);
  // The first send stops: nothing is made, and the text comes back into the composer with why.
  await page.getByRole("button", { name: "보내기" }).click();
  await expect(page.getByRole("dialog", { name: "런타임·모델 선택" })).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "허용되지 않은 런타임이에요." })).toBeVisible();
  await expect(page.getByLabel("메시지 입력")).toHaveValue(text);
  await expect(page).toHaveURL(/\/$/);
  expect(made).toBe(0);
});

test("a runtime picked before the defaults, its preview failing: the chip says why and drops it, as any failed preview (#312)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "early-fail");
  await signIn(page, baseURL!, me);
  const defaultsAsked = gate();
  const defaultsGo = gate();
  await page.route("**/api/settings/defaults", async (route) => {
    defaultsAsked.open();
    await defaultsGo.p;
    await route.continue();
  });
  await page.route("**/api/settings/preview", (route) => route.abort("connectionrefused"));
  await page.goto("/");
  await defaultsAsked.p;
  await pick(page, "codex");
  await expect(page.getByRole("dialog", { name: "런타임·모델 선택" }).getByRole("alert")).toHaveText(
    "서버에 연결하지 못했어요.",
  );
  await expect(chip(page)).not.toContainText("Codex");
  // Nothing was chosen: the defaults, once they come, are what the chip shows.
  defaultsGo.open();
  await expect(chip(page)).toContainText("Claude Code");
});
