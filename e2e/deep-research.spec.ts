import fs from "node:fs";
import { expect, test, type Frame, type Page, type Request } from "@playwright/test";
import { serveVersion } from "../apps/server/src/artifacts/serve.js";
import { renderReport } from "../apps/server/src/research/report.js";
import { FIXTURE_PAGES } from "../apps/server/src/runtime/fake-citations.js";
import { csrf, newConversation, newMember, sendMessage, signIn } from "./helpers.js";

/**
 * 깊이 조사 (#211, PRD FR-17): the plan card (승인 / 고치기 / 취소) before any search, the live progress after
 * approval (each sub-question, sources found, time against the 30-minute cap, 중지), and the verified report as an
 * artifact card in the same message. The FakeRuntime answers each step (`fake-research.ts`) with real calls of our web
 * and citation tools on the fixture pages — the checks and the screen are the real ones. Each test has an account of
 * its own (one job at a time per account; desktop and mobile run in parallel).
 */

async function openResearch(
  page: Page,
  baseURL: string,
  label: string,
  text: string,
  status: "awaiting_approval" | "clarifying" = "awaiting_approval",
) {
  const who = await newMember(page.context().browser()!, baseURL, label);
  await signIn(page, baseURL, who);
  const conv = await newConversation(page.request, baseURL, "깊이 조사");
  await page.goto(`/c/${conv.id}`);
  await page.getByLabel("메시지 입력").fill(text);
  await page.getByTestId("research-start").click();
  const card = page.getByTestId("research-card");
  await expect(card).toHaveAttribute("data-status", status, { timeout: 15_000 });
  return card;
}

const REFUSED = {
  status: 409,
  contentType: "application/json",
  body: JSON.stringify({ error: "research_state" }),
};
const STATE_TEXT = "이 깊이 조사는 지금 그렇게 할 수 없어요. 화면을 새로 고쳐 보세요.";

/**
 * Answers the card's `action` with 409 (`forward`: once the server has done it) and counts the card's reads of that
 * job — `GET /api/research/:id`, never its progress stream — from the moment the page has the 409 (its `response`
 * event, the job's id from its address).
 */
async function refusing(page: Page, action: "stop" | "clarify", forward = false) {
  const url = new RegExp(`/api/research/[^/]+/${action}$`);
  const seen = { job: "", reads: 0 };
  page.on("response", (res) => {
    const at = new URL(res.url()).pathname;
    if (res.status() !== 409 || res.request().method() !== "POST" || !url.test(at)) return;
    seen.job = at.slice(0, at.lastIndexOf("/"));
    seen.reads = 0;
  });
  page.on("request", (r) => {
    if (seen.job && r.method() === "GET" && new URL(r.url()).pathname === seen.job) seen.reads++;
  });
  await page.route(url, async (route) => {
    if (forward) await route.fetch();
    await route.fulfill(REFUSED);
  });
  return { url, reads: () => seen.reads };
}

test("plan card: edit and approve, live progress, then the verified report", async ({ page, baseURL }) => {
  const card = await openResearch(page, baseURL!, "research", "느린 조사: 10월 반도체 수출을 깊이 조사해 줘");
  // The question is the user's message; the card shows the plan — nothing searched yet.
  await expect(page.getByTestId("thread")).toContainText("느린 조사: 10월 반도체 수출을 깊이 조사해 줘");
  await expect(card.getByTestId("research-plan-title")).toHaveText("10월 반도체 수출 조사");
  await expect(card.getByTestId("research-plan-item")).toHaveCount(2);
  await expect(card).toContainText("승인하면 웹 검색을 시작해요");

  // 고치기: the first sub-question reworded, then approved with the edit.
  await card.getByTestId("research-edit").click();
  await card.getByRole("textbox", { name: "하위 질문 1" }).fill("2026년 10월 반도체 수출 증가율은 얼마인가");
  await card.getByTestId("research-approve").click();

  // Live progress: the stage, the time against the cap, each sub-question, and 중지.
  await expect(card).toHaveAttribute("data-status", /researching|writing/);
  await expect(card.getByTestId("research-stage")).toContainText("/ 30분");
  await expect(card.getByTestId("research-question")).toHaveCount(2);
  await expect(card.getByTestId("research-question").first()).toContainText("2026년 10월 반도체 수출 증가율");
  await expect(
    card.locator('[data-testid="research-question"][data-status="running"]').first(),
  ).toBeVisible();
  await expect(card.getByTestId("research-stop")).toBeVisible();
  // What it is doing now (#232): the phase, a running sub-question's latest call, the time since the last activity.
  await expect(card.getByTestId("research-phase")).toHaveText(/조사|보강|보고서|출처/);
  await expect(card.getByTestId("research-activity").first()).toHaveText("페이지 읽는 중 · 1번째 페이지");
  await expect(card.getByTestId("research-last-activity")).toContainText("마지막 활동");

  // Done: what did not verify was removed and counted; the report is an artifact card in the same message.
  await expect(card).toHaveAttribute("data-status", "done", { timeout: 30_000 });
  await expect(card.getByTestId("research-result")).toContainText("확인하지 못해 뺀 문장 2개");
  // Each sub-question's notes, and the one left out (its check could not verify it).
  await expect(card.getByTestId("research-counts").first()).toContainText("노트 2개 · 제외 1개");
  const reply = page.getByTestId("assistant").last();
  await expect(reply.getByTestId("artifact-card")).toBeVisible();
  await expect(reply.getByTestId("artifact-card")).toContainText("깊이 조사 보고서 · v1 만듦");
  await expect(reply).toContainText("깊이 조사 보고서");
  // Three passages of two pages: two sources (#233) — the completion message's own wording (the card says "·").
  await expect(reply).toContainText("하위 질문 2개, 보고서에 인용한 출처 2개");
  await expect(card.getByTestId("research-stop")).toHaveCount(0);
});

test("plan card: cancel, and 중지 while it runs", async ({ page, baseURL }) => {
  const card = await openResearch(page, baseURL!, "research-stop", "느린 조사: 반도체 수출 증가율");
  await card.getByTestId("research-cancel").click();
  await expect(card).toHaveAttribute("data-status", "cancelled");
  await expect(card.getByTestId("research-ended")).toHaveText("취소했어요");

  // A second job in the same conversation: approved, then stopped.
  await page.getByLabel("메시지 입력").fill("느린 조사: 반도체 수출 증가율 다시");
  await page.getByTestId("research-start").click();
  const second = page.getByTestId("research-card").last();
  await expect(second).toHaveAttribute("data-status", "awaiting_approval", { timeout: 15_000 });
  await second.getByTestId("research-approve").click();
  await expect(second.getByTestId("research-stop")).toBeVisible();
  await second.getByTestId("research-stop").click();
  await expect(second).toHaveAttribute("data-status", "stopped");
  await expect(second.getByTestId("research-ended")).toHaveText("중지했어요");
});

test("중지 refused (409): the card reads the job again and says so; stopped meanwhile, it shows that", async ({
  page,
  baseURL,
}) => {
  const card = await openResearch(page, baseURL!, "research-409-stop", "아주 느린 조사: 반도체 수출 증가율");
  await card.getByTestId("research-approve").click();
  await expect(card.getByTestId("research-stop")).toBeVisible();

  // Refused, nothing changed: that job read again after the 409 (not its stream), the reason beside the button,
  // which works again.
  const refused = await refusing(page, "stop");
  await card.getByTestId("research-stop").click();
  await expect(card.getByRole("alert")).toHaveText(STATE_TEXT);
  await expect.poll(refused.reads).toBeGreaterThan(0);
  await expect(card).toHaveAttribute("data-status", /researching|writing/);
  await expect(card.getByTestId("research-stop")).toBeEnabled();

  // Stopped on the server, the card told 409 (another tab's stop, an answer lost): read again, it says 중지했어요.
  await page.unroute(refused.url);
  const stopped = await refusing(page, "stop", true);
  await card.getByTestId("research-stop").click();
  await expect.poll(stopped.reads).toBeGreaterThan(0);
  await expect(card).toHaveAttribute("data-status", "stopped");
  await expect(card.getByTestId("research-ended")).toHaveText("중지했어요");
  await expect(card.getByRole("alert")).toHaveCount(0);
});

test("답하기 refused (409): the card reads the job again, says so and keeps the answer", async ({
  page,
  baseURL,
}) => {
  const card = await openResearch(page, baseURL!, "research-409-clarify", "모호한 질문이에요", "clarifying");
  const refused = await refusing(page, "clarify");
  const box = card.getByRole("textbox", { name: "확인 질문에 답하기" });
  await box.fill("2026년 10월");
  await card.getByRole("button", { name: "답하기" }).click();
  await expect(card.getByRole("alert")).toHaveText(STATE_TEXT);
  await expect.poll(refused.reads).toBeGreaterThan(0);
  await expect(card).toHaveAttribute("data-status", "clarifying");
  await expect(box).toHaveValue("2026년 10월");

  // Sent again with nothing in the way: the plan comes with the answer.
  await page.unroute(refused.url);
  await card.getByRole("button", { name: "답하기" }).click();
  await expect(card).toHaveAttribute("data-status", "awaiting_approval", { timeout: 15_000 });
});

test("a new chat can start with 깊이 조사: the conversation is made, the plan card waits", async ({
  page,
  baseURL,
}) => {
  const who = await newMember(page.context().browser()!, baseURL!, "research-new");
  await signIn(page, baseURL!, who);
  await page.goto("/");
  await page.getByLabel("메시지 입력").fill("10월 반도체 수출을 깊이 조사해 줘");
  await page.getByTestId("research-start").click();
  await page.waitForURL(/\/c\/[^/]+$/);
  const card = page.getByTestId("research-card");
  await expect(card).toHaveAttribute("data-status", "awaiting_approval", { timeout: 15_000 });
  await expect(card.getByTestId("research-plan-item")).toHaveCount(2);
  await card.getByTestId("research-cancel").click();
  await expect(card).toHaveAttribute("data-status", "cancelled");
});

test("깊이 조사 카드는 대화로 돌아올 때마다 서버를 다시 읽는다", async ({ page, baseURL, isMobile }) => {
  const card = await openResearch(page, baseURL!, "research-back", "10월 반도체 수출을 깊이 조사해 줘");
  const conv = new URL(page.url()).pathname;
  await card.getByTestId("research-cancel").click();
  const ended = card.getByTestId("research-ended");
  await expect(ended).toHaveText("취소했어요");
  let reads = 0;
  let last: Request | undefined;
  let status = 200;
  let held: Promise<void> | undefined;
  await page.route(/\/api\/research\/[^/]+$/, async (r) => {
    reads++;
    last = r.request();
    const refused = status !== 200;
    await held;
    // (The page may be gone by now.)
    await (refused ? r.fulfill({ status, json: { error: "forbidden" } }) : r.continue()).catch(() => {});
  });
  const menu = async () => {
    if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  };
  const awayAndBack = async () => {
    await menu();
    await page.getByRole("link", { name: "✏️ 새 대화" }).click();
    await expect(card).toHaveCount(0);
    await menu();
    await page.locator(`[data-testid="conv"][href="${conv}"]`).click();
  };
  await awayAndBack();
  await expect(ended).toHaveText("취소했어요");
  await expect.poll(() => reads).toBe(1);
  let answer = () => {};
  held = new Promise<void>((r) => (answer = r));
  await awayAndBack();
  await expect.poll(() => reads).toBe(2);
  const left = last!;
  // What was read before shows meanwhile.
  await expect(ended).toHaveText("취소했어요");
  held = undefined;
  status = 403;
  await awayAndBack();
  await expect(card).toHaveText("깊이 조사를 불러오지 못했어요. 권한이 없어요.");
  // The read left behind was given up by the page: let go now, its answer never comes.
  answer();
  await expect.poll(() => left.failure()).not.toBeNull();
  await expect(card).toHaveText("깊이 조사를 불러오지 못했어요. 권한이 없어요.");
  await expect(ended).toHaveCount(0);
  expect(reads).toBe(3);
});

test("Codex conversations: the button says why it cannot be used", async ({ page, baseURL }) => {
  const who = await newMember(page.context().browser()!, baseURL!, "research-codex");
  await signIn(page, baseURL!, who);
  const r = await page.request.post("/api/conversations", {
    data: { title: "코덱스", settings: { runtime: "codex" } },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  const conv = (await r.json()) as { id: string };
  await page.goto(`/c/${conv.id}`);
  await page.getByLabel("메시지 입력").fill("조사해 줘");
  const button = page.getByTestId("research-start");
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute("title", "깊이 조사는 Claude 대화에서만 쓸 수 있어요");
});

/** A phone of 390 CSS px (#386 C9), beside the mobile project's own. */
const PHONE = { width: 390, height: 844 };

/** A public link of a version, made by its owner; the visitor's page of it, open, and the document in its frame. */
async function publicPage(page: Page, baseURL: string, id: string) {
  const made = await page.request.post(`/api/artifacts/${id}/public-links`, {
    data: { version: 1, expiresInDays: 7 },
    headers: csrf(baseURL),
  });
  expect(made.status(), await made.text()).toBe(201);
  const { path } = (await made.json()) as { path: string };
  await page.goto(path);
  const el = page.getByTestId("public-frame");
  await expect(el).toHaveAttribute("sandbox", "allow-scripts");
  const frame = (await (await el.elementHandle())!.contentFrame())!;
  await expect(frame.locator("article.md.report")).toBeVisible();
  return { frame, path };
}

/** The lowest contrast (WCAG 2) of the text in `selector` with what is behind it, and that text. */
const lowestContrast = (where: Page | Frame, selector: string) =>
  where.locator(selector).evaluate((root) => {
    type Rgba = [number, number, number, number];
    const colour = (s: string): Rgba => {
      const n = (s.match(/[\d.]+/g) ?? []).map(Number);
      return [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, n[3] ?? 1];
    };
    const over = (top: Rgba, below: Rgba, opacity = 1): Rgba => {
      const a = top[3] * opacity;
      return [0, 1, 2].map((i) => top[i]! * a + below[i]! * (1 - a)).concat(1) as Rgba;
    };
    const light = (c: Rgba) => {
      const [r, g, b] = c.slice(0, 3).map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    let lowest = { ratio: 99, text: "" };
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const text = walk.currentNode.textContent!.trim();
      const el = walk.currentNode.parentElement!;
      if (!text) continue;
      const chain: Element[] = [];
      for (let e: Element | null = el; e; e = e.parentElement) chain.unshift(e);
      let behind: Rgba = [255, 255, 255, 1];
      let opacity = 1;
      for (const e of chain) {
        const style = getComputedStyle(e);
        opacity *= Number(style.opacity);
        behind = over(colour(style.backgroundColor), behind, opacity);
      }
      const front = over(colour(getComputedStyle(el).color), behind, opacity);
      const [a, b] = [light(front), light(behind)].sort((x, y) => y - x) as [number, number];
      const ratio = (a + 0.05) / (b + 0.05);
      if (ratio < lowest.ratio) lowest = { ratio, text: text.slice(0, 40) };
    }
    return lowest;
  });

test("the report (#386): opened from its card in its frame, a source in a new tab, the HTML file, its name in the list (also right after a restore), a public link", async ({
  page,
  baseURL,
}) => {
  const card = await openResearch(page, baseURL!, "research-report", "10월 반도체 수출을 깊이 조사해 줘");
  const back = page.url();
  await card.getByTestId("research-approve").click();
  await expect(card).toHaveAttribute("data-status", "done", { timeout: 30_000 });
  await page.getByTestId("assistant").last().getByTestId("artifact-card").click();
  await expect(page.getByTestId("artifact-kind")).toHaveText("깊이 조사 보고서");
  const doc = page.getByTestId("artifact-text");
  await expect(doc).toHaveClass("artifact-doc report");
  await expect(doc.getByRole("heading", { level: 1 })).toHaveText("10월 반도체 수출 조사");
  await expect(doc.locator(".md > h2").last()).toHaveText("한계");
  await expect(page.getByTestId("artifact-frame")).toHaveCount(0);
  const at = page.url();
  const id = new URL(at).pathname.split("/").pop()!;

  // A source: its address in a new tab, the report as it was.
  const source = FIXTURE_PAGES[0]!.url;
  await page.context().route(source, (r) => r.fulfill({ contentType: "text/html", body: "<h1>출처</h1>" }));
  const opened = page.waitForEvent("popup");
  await doc.locator(`a[href="${source}"]`).first().click();
  const tab = await opened;
  await expect(tab).toHaveURL(source);
  await tab.close();
  expect(page.url()).toBe(at);
  await expect(doc.getByRole("heading", { level: 1 })).toBeVisible();

  // The HTML file: the page in its frame, with no script.
  const download = page.waitForEvent("download");
  await page.getByTestId("artifact-download-html").click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.html$/);
  const html = fs.readFileSync(await file.path(), "utf8");
  expect(html).toContain('<article class="md report">');
  expect(html).not.toContain("<script");

  await page.goto("/artifacts");
  await expect(page.getByTestId("artifact-item")).toContainText("깊이 조사 보고서 · v1");

  // Edited by a model (v2), then v1 restored (v3): the list left and come back to within its cache's time has v3. The
  // page's clock stands still, so only the restore can have the list read again.
  await page.goto(back);
  await sendMessage(page, `/artifact-update ${id} content\n고친 글`);
  await expect(page).toHaveURL(new RegExp(`/a/${id}$`));
  await expect(page.getByTestId("artifact-kind")).toHaveText("마크다운");
  await page.clock.setFixedTime(new Date());
  await page.goto("/artifacts");
  const item = page.getByTestId("artifact-item");
  await expect(item).toContainText("마크다운 · v2");
  await item.locator("a.art-open").click();
  await page.getByTestId("artifact-version").selectOption("1");
  await page.getByTestId("artifact-revert").click();
  await expect(page.getByTestId("artifact-version")).toHaveValue("3");
  await page.goBack();
  await expect(page).toHaveURL(/\/artifacts$/);
  await expect(item).toContainText("깊이 조사 보고서 · v3");

  const { frame, path } = await publicPage(page, baseURL!, id);
  await expect(frame.locator("article > h2").last()).toHaveText("한계");
  expect(await (await page.request.get(`${path}/download?format=html`)).text()).toBe(html);
});

test("a report with long lines (#386): no sideways scroll, its end in reach, contrast 4.5:1 — the app and a public link, light and dark", async ({
  page,
  baseURL,
  isMobile,
}) => {
  const who = await newMember(page.context().browser()!, baseURL!, "report-long");
  await signIn(page, baseURL!, who);
  const conv = await newConversation(page.request, baseURL!, "긴 보고서");
  await page.goto(`/c/${conv.id}`);
  await sendMessage(page, "/artifact markdown 긴 보고서\n자리");
  await expect(page).toHaveURL(/\/a\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/").pop()!;

  // Its text as a job writes one (no fixture page has such lines): a 2,048-character address, 300 characters of code,
  // 200 of Korean without a space — and text of a page that would be markup.
  const url = `https://example.org/${"a".repeat(2048 - 20)}`;
  const report = renderReport({
    title: `긴 보고서 <img src=x onerror="window.pwned=1">`,
    date: "2026-12-25",
    body: `## 요약\n\n${"가".repeat(200)}[1]. [링크](https://example.org/b)\n\n\`${"c".repeat(300)}\``,
    sources: [
      { k: 1, kind: "web", title: "나".repeat(200), site: "신문", url, passages: [{ quote: "구절" }] },
      { k: 2, kind: "web", title: "주소", url: `${url} x`, passages: [{ quote: "q".repeat(300) }] },
    ],
    removed: 1,
    timedOut: false,
    fallback: false,
    unanswered: ["질문"],
    questions: 2,
  });
  await page.route(`**/api/artifacts/${id}`, async (route) => {
    const res = await route.fetch();
    const d = (await res.json()) as { versions: object[] };
    await route.fulfill({
      response: res,
      json: { ...d, versions: d.versions.map((v) => ({ ...v, report: true })) },
    });
  });
  await page.route(`**/api/artifacts/${id}/versions/1`, (route) =>
    route.fulfill({ json: { version: 1, kind: "markdown", content: report } }),
  );
  const served = serveVersion("markdown", "긴 보고서", report, { report: true })!;
  await page.route("**/artifact/*/raw", (route) =>
    route.fulfill({
      contentType: served.type,
      headers: { "content-security-policy": served.csp[0]! },
      body: served.body,
    }),
  );

  // The project's own screen, and on the phone a second one (C9).
  const own = page.viewportSize()!;
  const screens = (isMobile ? [own, PHONE] : [own]).flatMap((size) =>
    (["light", "dark"] as const).map((colorScheme) => ({ size, colorScheme })),
  );
  for (const { size, colorScheme } of screens) {
    const at = `${size.width}px, ${colorScheme}`;
    await page.setViewportSize(size);
    await page.emulateMedia({ colorScheme });
    await page.goto(`/a/${id}`);
    const doc = page.getByTestId("artifact-text");
    await expect(doc).toHaveClass("artifact-doc report");
    await expect(doc.locator(".md > h1")).toContainText("<img src=x");
    expect(await doc.evaluate((e) => e.scrollWidth - e.clientWidth), at).toBeLessThanOrEqual(0);
    const end = doc.locator(".md > ul").last().locator("li").last();
    await end.scrollIntoViewIfNeeded();
    await expect(end).toBeInViewport();
    const app = await lowestContrast(page, '[data-testid="artifact-text"] .md');
    expect(app.ratio, `app, ${at}: ${app.text}`).toBeGreaterThanOrEqual(4.5);
    expect(await page.evaluate(() => "pwned" in window)).toBe(false);

    const { frame } = await publicPage(page, baseURL!, id);
    expect(
      await frame.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
      at,
    ).toBeLessThanOrEqual(0);
    const last = frame.locator("article > ul").last().locator("li").last();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    const open = await lowestContrast(frame, "article");
    expect(open.ratio, `public link, ${at}: ${open.text}`).toBeGreaterThanOrEqual(4.5);
    expect(await frame.evaluate(() => "pwned" in window)).toBe(false);
  }
});
