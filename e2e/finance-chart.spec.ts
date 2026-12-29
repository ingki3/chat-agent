import crypto from "node:crypto";
import { expect, test, type Frame, type Locator, type Page } from "@playwright/test";
import {
  MOM,
  SON,
  backToChat,
  csrf,
  newConversation,
  newMember,
  openSources,
  sendMessage as send,
  signIn,
  useAccount,
} from "./helpers.js";

/**
 * Finance table and chart artifacts (#31, PRD FR-7.5, 수용 기준 4, M4 completion criterion); 관심 종목 (FR-7.7) was removed
 * in #187. The chart in the answer (#306): drawn above the table part from the chart artifact's exact version, the
 * chat stays (no artifact page by itself).
 * "AAPL, 005930 6개월 비교 차트" goes through the FakeRuntime to our real `finance_chart` (FAKE_RUNTIME=1 answers the
 * finance URLs with synthetic histories — no network); the table part, the two artifacts, the chart page's basis
 * and zoom switches and the note are the real ones. Desktop and mobile.
 */

async function frameOf(page: Page): Promise<Frame> {
  const el = page.getByTestId("artifact-page").getByTestId("artifact-frame");
  await expect(el).toHaveAttribute("sandbox", "allow-scripts");
  const frame = await (await el.elementHandle())!.contentFrame();
  expect(frame).not.toBeNull();
  return frame!;
}

/** The answer's chart frame (#306): the sandboxed original of the chart version the table part names. */
async function answerChart(reply: Locator): Promise<Frame> {
  const el = reply.getByTestId("finance-chart");
  await expect(el).toBeVisible({ timeout: 20_000 });
  await expect(el).toHaveAttribute("sandbox", "allow-scripts");
  // The version the answer names; nothing else in the address (what it was checked at stays in memory).
  await expect(el).toHaveAttribute("src", /^\/a\/[^/]+\/v\/1\/raw$/);
  // Shown only once the page in it said it is the chart.
  await expect(el).toHaveAttribute("data-state", "ready");
  const frame = await (await el.elementHandle())!.contentFrame();
  expect(frame).not.toBeNull();
  await expect(frame!.locator("svg").first()).toBeVisible();
  // The frame is as tall as its page: nothing of the chart, its switches or its sources is cut off.
  await expect
    .poll(() =>
      frame!.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight),
    )
    .toBeLessThanOrEqual(1);
  // Nor to the side.
  expect(
    await frame!.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
  return frame!;
}

/** Sends `text` in a new conversation and waits for the whole answer — in the chat, never on an artifact page. */
async function ask(page: Page, baseURL: string, text: string): Promise<Locator> {
  await useAccount(page, MOM);
  const conv = await newConversation(page.request, baseURL, `금융 차트 ${crypto.randomUUID().slice(0, 6)}`);
  await page.goto(`/c/${conv.id}`);
  await send(page, text);
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  // The chat stays (#306 review P1): a finance table and chart never send the user to the artifact page.
  await expect(page).toHaveURL(new RegExp(`/c/${conv.id}$`));
  await expect(page.getByTestId("artifact-page")).toHaveCount(0);
  return reply;
}

test('"AAPL, 005930 6개월 비교 차트": the chart in the answer, the table part, the two artifacts, sources and as-of', async ({
  page,
  baseURL,
}) => {
  const reply = await ask(page, baseURL!, "AAPL, 005930 6개월 비교 차트");

  // Two artifact cards: the table and the chart.
  const cards = reply.getByTestId("artifact-card");
  await expect(cards).toHaveCount(2);
  await expect(cards.filter({ hasText: "가격 표" })).toHaveCount(1);
  await expect(cards.filter({ hasText: "수익률 비교" })).toHaveCount(1);

  // The chart in the answer: basis and zoom switches (no script), sources and the exchange rate under it.
  const frame = await answerChart(reply);
  await expect(reply.getByTestId("finance-chart")).toHaveAttribute("data-kind", "line");
  await expect(frame.locator(".src li")).toHaveCount(2);
  await expect(frame.locator(".src")).toContainText("AAPL: Yahoo Finance");
  await expect(frame.locator(".note").first()).toContainText("환율: Yahoo Finance USD/KRW");
  // #324 (C4): the rate's as-of in KST (a close keeps its own date, an open market's tick its KST time) — not ET.
  await expect(frame.locator(".note").first()).toContainText(/\(\d{4}-\d{2}-\d{2} [^)]*KST[^)]*\)/);
  await expect(frame.locator(".note").first()).not.toContainText(" ET ");
  await expect(frame.locator(".v0.z0")).toBeVisible();
  await expect(frame.locator(".v1.z0")).toBeHidden();
  await frame.locator("label[for=cv1]").click(); // 달러 기준
  await expect(frame.locator(".v1.z0")).toBeVisible();
  await expect(frame.locator(".v0.z0")).toBeHidden();
  await frame.locator("label[for=cz2]").click(); // 1개월
  await expect(frame.locator(".v1.z2")).toBeVisible();
  // Tooltips: a hover band per date, naming both symbols on a day both markets were open (the first may be one's alone).
  const days = await frame.locator(".v1.z2 rect.hit title").allTextContents();
  expect(days.filter((day) => /AAPL: .* %\n005930: .* %/.test(day)).length).toBeGreaterThan(0);

  // "표로 보기": the table part — source and as-of columns on every row, sortable. No way to the chart's page from
  // here (only while the chart itself is on screen).
  await expect(reply.getByTestId("finance-chart-open")).toBeVisible();
  await reply.getByTestId("finance-chart-table-toggle").click();
  await expect(reply.getByTestId("finance-chart")).toHaveCount(0);
  await expect(reply.getByTestId("finance-chart-open")).toHaveCount(0);
  const table = reply.getByTestId("table-part");
  await expect(table.getByRole("columnheader", { name: "출처", exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "기준 시각", exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "거래량", exact: true })).toBeVisible();
  await expect(table.locator("tbody tr").first()).toContainText(/(Yahoo Finance|네이버 증권)/);
  // Its numbers never fold (#261), each on one line even on a phone (the table scrolls instead).
  const nums = await table.locator("td.num").evaluateAll((cells) =>
    cells.map((c) => {
      const r = document.createRange();
      r.selectNodeContents(c);
      const tops = new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
      return `${getComputedStyle(c).whiteSpace}:${tops.size}`;
    }),
  );
  expect(nums.length).toBeGreaterThan(0);
  expect(new Set(nums)).toEqual(new Set(["nowrap:1"]));
  const ret = table.getByRole("columnheader", { name: /^수익률 원화 기준/ });
  await expect(ret).toHaveAttribute("aria-sort", "none");
  await ret.getByRole("button").click();
  await expect(ret).toHaveAttribute("aria-sort", "ascending");
  await ret.getByRole("button").click();
  await expect(ret).toHaveAttribute("aria-sort", "descending");
  await reply.getByTestId("finance-chart-table-toggle").click();
  await expect(reply.getByTestId("finance-chart")).toBeVisible();

  // The source note (#185): each source with its as-of time next to it (folded, #400), the disclaimer.
  const note = reply.getByTestId("source-note");
  await openSources(reply);
  // A source row whose as-of time (next to its name) reads `at` — the chart may list one source more than once.
  const row = (source: string, at: RegExp) =>
    note
      .getByTestId("source-data")
      .filter({ hasText: source })
      .filter({ has: page.getByTestId("source-as-of").filter({ hasText: at }) });
  await expect(row("Yahoo Finance", /^\d{4}-\d{2}-\d{2} 16:00 ET 종가$/).first()).toBeVisible();
  await expect(row("네이버 증권", /^\d{4}-\d{2}-\d{2} 15:30 KST 종가$/).first()).toBeVisible();
  await expect(note.getByTestId("source-disclaimer")).toContainText("투자 권유가 아닙니다");

  // The card still opens the chart on its page, on request: the same page as the answer's.
  await cards.filter({ hasText: "수익률 비교" }).click();
  const big = await frameOf(page);
  await expect(big.locator(".src li")).toHaveCount(2);
  await expect(big.locator(".src")).toContainText("AAPL: Yahoo Finance");
  await backToChat(page);
});

test('"NVDA 캔들 차트 3개월": candles and the volume panel in the answer, the same as the chart\'s page', async ({
  page,
  baseURL,
}) => {
  const reply = await ask(page, baseURL!, "NVDA 캔들 차트 3개월");
  const frame = await answerChart(reply);
  await expect(reply.getByTestId("finance-chart")).toHaveAttribute("data-kind", "candle");
  const all = frame.locator(".v0.z0");
  const candles = await all.locator("rect.candle").count();
  expect(candles).toBeGreaterThan(40);
  expect(await all.locator("rect.vol").count()).toBeGreaterThan(0);
  await expect(all.locator("text", { hasText: "거래량" })).toHaveCount(1);
  await expect(all.locator("rect.hit title").last()).toHaveText(
    /^\d{4}-\d{2}-\d{2}\nNVDA: 시가 [\d,.]+ · 고가 [\d,.]+ · 저가 [\d,.]+ · 종가 [\d,.]+ USD · 거래량 [\d,]+$/,
  );
  const zooms = await frame.locator(".controls label").allTextContents();
  expect(zooms[0]).toBe("전체");
  // "크게 보기": the chart's own page at the answer's version (pinned), the same candles and windows.
  await expect(reply.getByTestId("finance-chart-open")).toHaveAttribute("href", /^\/a\/[^/?]+\?v=1$/);
  await reply.getByTestId("finance-chart-open").click();
  await expect(page).toHaveURL(/\/a\/[^/?]+\?v=1$/);
  const big = await frameOf(page);
  await expect(big.locator(".v0.z0 rect.candle")).toHaveCount(candles);
  expect(await big.locator(".controls label").allTextContents()).toEqual(zooms);
  await backToChat(page);
});

test("an original refused when the frame loads it (checked a moment before) becomes the notice, never its error", async ({
  page,
  baseURL,
}) => {
  // The version checks pass (200); the original itself answers 409 as a rescrub in between would.
  await page.route(/\/a\/[^/]+\/v\/\d+\/raw/, (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ error: "artifact_redacted" }),
    }),
  );
  const reply = await ask(page, baseURL!, "AAPL, 005930 6개월 비교 차트");
  const off = reply.getByTestId("finance-chart-off");
  await expect(off).toBeVisible({ timeout: 10_000 });
  await expect(off).toContainText("이 차트를 볼 수 없어요.");
  await expect(reply.getByTestId("finance-chart")).toHaveCount(0);
  // No way to another version of it, and the table is still there.
  await expect(reply.getByTestId("finance-chart-open")).toHaveCount(0);
  await reply.getByTestId("finance-chart-table-toggle").click();
  await expect(reply.getByTestId("table-part")).toBeVisible();
});

test("coming back to the window checks the chart again at once: a version no longer readable drops the frame", async ({
  page,
  baseURL,
}) => {
  const reply = await ask(page, baseURL!, "NVDA 캔들 차트 3개월");
  await answerChart(reply);
  await expect(reply.getByTestId("finance-chart-open")).toBeVisible();
  // From now on the artifact answers 403 (a share narrowed, say) — right away, within the app's 5 s cache, and on a
  // window focus alone (React Query itself follows only the tab's visibility).
  await page.route(/\/api\/artifacts\/[^/?]+$/, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ error: "forbidden" }),
    }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(reply.getByTestId("finance-chart-off")).toBeVisible({ timeout: 10_000 });
  await expect(reply.getByTestId("finance-chart")).toHaveCount(0);
  await expect(reply.getByTestId("finance-chart-open")).toHaveCount(0);
  // The table's own version is still readable (#367 T2): "표로 보기" shows it, its columns too.
  await reply.getByTestId("finance-chart-table-toggle").click();
  const table = reply.getByTestId("table-part");
  await expect(table).toBeVisible();
  for (const name of ["종가", "출처", "기준 시각"])
    await expect(table.getByRole("columnheader", { name, exact: true })).toBeVisible();
  await expect(reply.getByTestId("finance-chart-off")).toHaveCount(0);
});

test("offline when the tab comes back: the chart and '크게 보기' stay away until a new round's check succeeds", async ({
  page,
  baseURL,
}) => {
  const reply = await ask(page, baseURL!, "NVDA 캔들 차트 3개월");
  await answerChart(reply);
  await page.context().setOffline(true);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  // The round's own request cannot be made: nothing of the chart, no way to its page. (The cards' title freshness is
  // the app-wide #313.)
  await expect(reply.locator('[data-testid="finance-chart"][data-state="ready"]')).toHaveCount(0);
  await expect(reply.getByTestId("finance-chart-open")).toHaveCount(0);
  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(reply.getByTestId("finance-chart")).toHaveAttribute("data-state", "ready", {
    timeout: 10_000,
  });
  await expect(reply.getByTestId("finance-chart-open")).toBeVisible();
  // Online, and the read of the chart fails (#367 T2): the notice, and the table is still there.
  await page.route(/\/api\/artifacts\/[^/?]+$/, (route) => route.abort("connectionrefused"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(reply.getByTestId("finance-chart-off")).toContainText("표로 보기", { timeout: 10_000 });
  await expect(reply.getByTestId("finance-chart")).toHaveCount(0);
  await reply.getByTestId("finance-chart-table-toggle").click();
  await expect(reply.getByTestId("table-part")).toBeVisible();
});

test("'표로 보기' reads the table again: a table no longer readable is a notice, never the rows given before", async ({
  page,
  baseURL,
}) => {
  const reply = await ask(page, baseURL!, "AAPL, 005930 6개월 비교 차트");
  await answerChart(reply);
  await page.route(/\/api\/artifacts\/[^/]+\/versions\/\d+$/, (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ error: "artifact_redacted" }),
    }),
  );
  await reply.getByTestId("finance-chart-table-toggle").click();
  await expect(reply.getByTestId("finance-chart-off")).toBeVisible({ timeout: 10_000 });
  await expect(reply.getByTestId("table-part")).toHaveCount(0);
});

test("the chart's page at a version that is no longer there: a notice, not another version", async ({
  page,
  baseURL,
}) => {
  const reply = await ask(page, baseURL!, "NVDA 캔들 차트 3개월");
  await answerChart(reply);
  const href = (await reply.getByTestId("finance-chart-open").getAttribute("href"))!;
  await page.goto(href.replace(/\?v=\d+$/, "?v=9"));
  await expect(page.getByTestId("artifact-version-missing")).toBeVisible();
  await expect(page.getByTestId("artifact-frame")).toHaveCount(0);
  // The pinned version itself still opens; coming back to the window checks it again (a refusal drops the frame).
  await page.goto(href);
  await expect(page.getByTestId("artifact-frame")).toBeVisible();
  await page.route(/\/api\/artifacts\/[^/?]+$/, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ error: "forbidden" }),
    }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTestId("artifact-frame")).toHaveCount(0, { timeout: 10_000 });
});

test("a frame that loads again and is refused this time becomes the notice (each document on its own)", async ({
  page,
  baseURL,
}) => {
  const reply = await ask(page, baseURL!, "NVDA 캔들 차트 3개월");
  const frame = await answerChart(reply);
  await page.route(/\/a\/[^/]+\/v\/\d+\/raw/, (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ error: "artifact_redacted" }),
    }),
  );
  await frame.evaluate(() => location.reload());
  await expect(reply.getByTestId("finance-chart-off")).toBeVisible({ timeout: 10_000 });
  await expect(reply.getByTestId("finance-chart-off")).toContainText("이 차트를 볼 수 없어요.");
  await expect(reply.getByTestId("finance-chart-open")).toHaveCount(0);
});

/** Four charts in one conversation (one request after another), as a reader sees them. */
async function fourCharts(page: Page, baseURL: string): Promise<Locator> {
  await useAccount(page, MOM);
  const conv = await newConversation(
    page.request,
    baseURL,
    `금융 차트 4개 ${crypto.randomUUID().slice(0, 6)}`,
  );
  await page.goto(`/c/${conv.id}`);
  for (const q of [
    "NVDA 캔들 차트 3개월",
    "AAPL 1개월 차트",
    "MSFT 3개월 차트",
    "AAPL, 005930 6개월 비교 차트",
  ]) {
    // #308: the composer empties at Enter, before the reply is in the list — wait for this question's own reply.
    const replies = await page.getByTestId("assistant").count();
    await send(page, q);
    await expect(page.getByTestId("assistant")).toHaveCount(replies + 1, { timeout: 20_000 });
    await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete", {
      timeout: 20_000,
    });
  }
  const charts = page.getByTestId("finance-chart-part");
  await expect(charts).toHaveCount(4);
  return charts;
}
const idOf = async (part: Locator) =>
  /\/a\/([^/]+)\/v\//.exec((await part.getByTestId("finance-chart").getAttribute("src"))!)![1]!;

test("four charts: one no longer readable is removed at the conversation's next 60 s re-read, the others stay", async ({
  page,
  baseURL,
}) => {
  await page.clock.install();
  const charts = await fourCharts(page, baseURL!);
  for (let k = 0; k < 4; k++)
    await expect(charts.nth(k).getByTestId("finance-chart")).toHaveAttribute("data-state", "ready", {
      timeout: 20_000,
    });
  const last = await idOf(charts.nth(3));
  // That chart's share went while the conversation stays readable: its detail now answers 403.
  await page.route(new RegExp(`/api/artifacts/${last}$`), (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ error: "forbidden" }),
    }),
  );
  // No focus, no scroll: only the conversation's periodic re-read (60 s) comes.
  await page.clock.fastForward(61_000);
  await expect(charts.nth(3).getByTestId("finance-chart-off")).toBeVisible({ timeout: 15_000 });
  await expect(charts.nth(3).getByTestId("finance-chart")).toHaveCount(0);
  for (let k = 0; k < 3; k++)
    await expect(charts.nth(k).getByTestId("finance-chart")).toHaveAttribute("data-state", "ready", {
      timeout: 15_000,
    });
});

test("scrolled back into view: hidden until a request of that round succeeds", async ({ page, baseURL }) => {
  const charts = await fourCharts(page, baseURL!);
  const first = charts.nth(0);
  await expect(first.getByTestId("finance-chart")).toHaveAttribute("data-state", "ready", {
    timeout: 20_000,
  });
  const id = await idOf(first);
  await charts.nth(3).scrollIntoViewIfNeeded();
  // From now on the first chart's detail waits until the test lets it go.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route(new RegExp(`/api/artifacts/${id}$`), async (route) => {
    await gate;
    await route.continue();
  });
  await first.scrollIntoViewIfNeeded();
  await expect(first.getByTestId("finance-chart")).toHaveAttribute("data-state", "checking");
  await expect(first.getByTestId("finance-chart")).toBeHidden();
  await expect(first.getByTestId("finance-chart-open")).toHaveCount(0);
  release();
  await expect(first.getByTestId("finance-chart")).toHaveAttribute("data-state", "ready", {
    timeout: 10_000,
  });
});

test("'표로 보기' left open: a table no longer readable is removed at the next trigger", async ({
  page,
  baseURL,
}) => {
  const reply = await ask(page, baseURL!, "AAPL, 005930 6개월 비교 차트");
  await answerChart(reply);
  await reply.getByTestId("finance-chart-table-toggle").click();
  await expect(reply.getByTestId("table-part")).toBeVisible({ timeout: 10_000 });
  await page.route(/\/api\/artifacts\/[^/]+\/versions\/\d+$/, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ error: "forbidden" }),
    }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(reply.getByTestId("finance-chart-off")).toBeVisible({ timeout: 10_000 });
  await expect(reply.getByTestId("table-part")).toHaveCount(0);
});

test("another account in the same tab (no reload): nothing of the chart stays at the next trigger", async ({
  page,
  baseURL,
}) => {
  const asked = "NVDA 캔들 차트 3개월";
  const reply = await ask(page, baseURL!, asked);
  await answerChart(reply);
  const id = new URL(page.url()).pathname.split("/").pop()!;
  const { title } = (await (await page.request.get(`/api/conversations/${id}`)).json()) as { title: string };
  const screen = () => page.evaluate(() => document.title + document.body.innerHTML);
  const before = await screen();
  for (const words of [title, asked]) expect(before).toContain(words);
  // The session becomes the son's (who may not read this conversation), the page is not reloaded.
  await useAccount(page, SON);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  // Only an answer confirmed for the account that opened the screen is used (#591): the son's own screens come.
  await expect(page.getByTestId("whoami")).toHaveText(SON.name, { timeout: 10_000 });
  await expect(page.getByTestId("auth-lock")).toHaveCount(0);
  for (const gone of ["finance-chart", "finance-chart-open", "assistant", "user-message"])
    await expect(page.getByTestId(gone)).toHaveCount(0);
  const after = await screen();
  for (const words of [title, asked]) expect(after).not.toContain(words);
});

test("offline when the conversation's 60 s re-read starts: its charts and links are hidden until it can read again", async ({
  page,
  baseURL,
}) => {
  await page.clock.install();
  const reply = await ask(page, baseURL!, "NVDA 캔들 차트 3개월");
  await answerChart(reply);
  await expect(reply.getByTestId("finance-chart-open")).toBeVisible();
  // No focus, no tab switch: the connection goes and only the periodic re-read comes (it is paused offline).
  await page.context().setOffline(true);
  await page.clock.fastForward(61_000);
  await expect(reply.locator('[data-testid="finance-chart"][data-state="ready"]')).toHaveCount(0, {
    timeout: 10_000,
  });
  await expect(reply.getByTestId("finance-chart-open")).toHaveCount(0);
  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(reply.getByTestId("finance-chart")).toHaveAttribute("data-state", "ready", {
    timeout: 15_000,
  });
});

test("a snapshot share: a chart no longer readable is removed at the page's next minute, no focus needed", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "fin-snap-owner");
  const viewer = await newMember(browser, baseURL!, "fin-snap-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(
    page.request,
    baseURL!,
    `스냅샷 차트 ${crypto.randomUUID().slice(0, 6)}`,
  );
  await page.goto(`/c/${conv.id}`);
  await send(page, "NVDA 캔들 차트 3개월");
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  const msgs = (await (await page.request.get(`/api/conversations/${conv.id}/messages`)).json()) as {
    items: { id: string; role: string }[];
  };
  const boundary = msgs.items.filter((m) => m.role === "assistant").at(-1)!.id;
  const r = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: {
      target: { audience: "users", userIds: [viewer.id] },
      mode: "snapshot",
      boundaryMessageId: boundary,
    },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  const { id } = (await r.json()) as { id: string };
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await vpage.clock.install();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${id}`);
  const part = vpage.getByTestId("shared-view").getByTestId("finance-chart-part");
  await expect(part.getByTestId("finance-chart")).toHaveAttribute("data-state", "ready", { timeout: 20_000 });
  const chartId = await idOf(part);
  await vpage.route(new RegExp(`/api/artifacts/${chartId}$`), (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ error: "forbidden" }),
    }),
  );
  await vpage.clock.fastForward(61_000);
  await expect(part.getByTestId("finance-chart-off")).toBeVisible({ timeout: 15_000 });
  await expect(part.getByTestId("finance-chart")).toHaveCount(0);
  await ctx.close();
});

test("'표로 보기' keeps its sort while the same version is checked again", async ({ page, baseURL }) => {
  const reply = await ask(page, baseURL!, "AAPL, 005930 6개월 비교 차트");
  await answerChart(reply);
  await reply.getByTestId("finance-chart-table-toggle").click();
  const table = reply.getByTestId("table-part");
  await expect(table).toBeVisible({ timeout: 10_000 });
  const ret = table.getByRole("columnheader", { name: /^수익률 원화 기준/ });
  await ret.getByRole("button").click();
  await expect(ret).toHaveAttribute("aria-sort", "ascending");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(reply.locator('[data-state="ready"] [data-testid="table-part"]')).toBeVisible({
    timeout: 10_000,
  });
  await expect(table.getByRole("columnheader", { name: /^수익률 원화 기준/ })).toHaveAttribute(
    "aria-sort",
    "ascending",
  );
});

test("a held periodic re-read keeps the chart, its link and the card titles on screen (continuous viewing)", async ({
  page,
  baseURL,
}) => {
  await page.clock.install();
  const reply = await ask(page, baseURL!, "NVDA 캔들 차트 3개월");
  await answerChart(reply);
  const cards = reply.getByTestId("artifact-card");
  await expect(cards.filter({ hasText: "캔들 차트" })).toHaveCount(1);
  // From now on every artifact detail read waits until the test lets it go.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held!: () => void;
  const asked = new Promise<void>((r) => (held = r));
  await page.route(/\/api\/artifacts\/[^/?]+$/, async (route) => {
    held();
    await gate;
    await route.continue();
  });
  // Only the conversation's periodic re-read (no focus, no scroll): a continuous round.
  await page.clock.fastForward(61_000);
  await asked; // its reads are on their way
  // Nothing hides meanwhile: the chart stays ready, its link and the card's title stay.
  await expect(reply.getByTestId("finance-chart")).toHaveAttribute("data-state", "ready");
  await expect(reply.getByTestId("finance-chart")).toBeVisible();
  await expect(reply.getByTestId("finance-chart-open")).toBeVisible();
  await expect(cards.filter({ hasText: "캔들 차트" })).toHaveCount(1);
  release();
  await expect(reply.getByTestId("finance-chart")).toHaveAttribute("data-state", "ready");
  await expect(cards.filter({ hasText: "캔들 차트" })).toHaveCount(1);
});

test("the chart's page: a detail read paused offline hides the body and the title until a read succeeds online", async ({
  page,
  baseURL,
}) => {
  const reply = await ask(page, baseURL!, "NVDA 캔들 차트 3개월");
  await answerChart(reply);
  await reply.getByTestId("finance-chart-open").click();
  const frame = page.getByTestId("artifact-page").getByTestId("artifact-frame");
  await expect(frame).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("artifact-title")).toContainText("캔들 차트");
  // Offline, then a read of the detail that cannot go out (here a continuous one: it would keep showing otherwise).
  await page.context().setOffline(true);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(frame).toBeHidden({ timeout: 10_000 });
  await expect(page.getByTestId("artifact-title")).not.toContainText("캔들 차트");
  await page.context().setOffline(false);
  await expect(frame).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("artifact-title")).toContainText("캔들 차트");
});

/** One finger dragging up over the middle of `el` (touch events as a touchscreen sends them). */
async function dragUpOver(page: Page, el: Locator, px: number) {
  const box = (await el.boundingBox())!;
  const view = page.viewportSize()!;
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(Math.min(Math.max(box.y + box.height / 2, px + 80), view.height - 200));
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 1; i <= 10; i++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: y - Math.round((px * i) / 10) }],
      });
      await page.waitForTimeout(16);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

/** The next message of the conversation on screen, and its whole answer. */
async function askNext(page: Page, text: string): Promise<Locator> {
  const answers = page.getByTestId("assistant");
  const before = await answers.count();
  await send(page, text);
  await expect(answers).toHaveCount(before + 1);
  const reply = answers.nth(before); // this one, whatever is asked next
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  await expect(page.getByTestId("artifact-page")).toHaveCount(0);
  return reply;
}
/** The `finance_chart` calls of each answer of the conversation on screen, in order. */
async function chartCalls(page: Page): Promise<Record<string, unknown>[][]> {
  const id = /\/c\/([^/?#]+)/.exec(page.url())![1]!;
  const res = await page.request.get(`/api/conversations/${id}/messages`);
  type Part = { type: string; name?: string; input?: Record<string, unknown> };
  const { items } = (await res.json()) as { items: { role: string; parts: Part[] }[] };
  return items
    .filter((m) => m.role === "assistant")
    .map((m) =>
      m.parts.flatMap((x) => (x.type === "tool_call" && x.name?.endsWith("finance_chart") ? [x.input!] : [])),
    );
}

const AVERAGES = ["20일 이동평균", "50일 이동평균", "200일 이동평균"];
/** Every indicator there is, by the name of its button (#402). */
const INDICATORS = ["볼린저(20, 2σ)", ...AVERAGES, "RSI(14)", "MACD(12, 26, 9)"];
const BAND = ["볼린저 위", "볼린저 가운데", "볼린저 아래"];
for (const [who, what, symbol, unit] of [
  ["a US stock in won", "AAPL 6개월", "AAPL", "KRW"],
  ["a Korean stock", "005930 1년", "005930", "KRW"],
] as const)
  test(`#402: ${who} — line, then candles, with every indicator in one chart, switches and table`, async ({
    page,
    baseURL,
    hasTouch,
  }) => {
    const basis = symbol === "AAPL" ? " 원화 기준" : "";
    for (const kind of ["line", "candle"] as const) {
      const text = `${what} ${kind === "line" ? "" : "봉 "}차트에 지표 모두${basis}`;
      const reply = kind === "line" ? await ask(page, baseURL!, text) : await askNext(page, text);
      // One call, one table, one chart — and the chat stayed.
      expect((await chartCalls(page)).at(-1)).toHaveLength(1);
      await expect(reply.getByTestId("artifact-card")).toHaveCount(2);
      await expect(reply.getByTestId("finance-chart-part")).toHaveCount(1);
      const frame = await answerChart(reply); // nothing of it is cut off
      const all = frame.locator(".v0.z0");
      await expect(all.locator("svg > polyline.line:not(.overlay)")).toHaveCount(kind === "line" ? 1 : 0);
      if (kind === "candle") expect(await all.locator("rect.candle").count()).toBeGreaterThan(100);
      // The averages and the band's middle line; the band itself: an area, two edges, a small band in the legend.
      await expect(all.locator("svg > g > polyline.overlay")).toHaveCount(4);
      await expect(all.locator("svg > g:not(.pane) > line.key")).toHaveCount(3);
      const band = all.locator("svg > g.i0");
      await expect(band.locator("polygon.band")).toBeVisible();
      await expect(band.locator("polyline.band-edge")).toHaveCount(2);
      await expect(band.locator("rect.key")).toHaveCount(1);
      // The legend's names side by side, inside the drawing.
      const legend = await all.locator("svg").evaluate((svg) => {
        const right = svg.getBoundingClientRect().right;
        const names = [...svg.querySelectorAll(":scope > g:not(.pane) > text")];
        const at = names.map((t) => t.getBoundingClientRect());
        return { n: at.length, free: at.map((r, i) => (at[i + 1]?.left ?? right) - r.right) };
      });
      expect(legend.n).toBe(4);
      for (const free of legend.free) expect(free).toBeGreaterThan(0);
      const panes = all.locator("g.pane");
      await expect(panes).toHaveCount(2);
      await expect(panes.nth(0).locator("polyline.rsi")).toHaveCount(1);
      await expect(panes.nth(0).locator("line.guide")).toHaveCount(2);
      const own = symbol === "AAPL" ? "USD" : "KRW"; // the MACD's currency, whatever the basis
      await expect(panes.nth(1).locator("text").first()).toHaveText(`MACD(12, 26, 9) · ${own}`);
      await expect(panes.nth(1).locator("polyline.macd")).toHaveCount(2);
      expect(await panes.nth(1).locator("rect.macd-bar").count()).toBeGreaterThan(100);
      // One day's values together, over the price and over each panel.
      const day = await all.locator("svg > rect.hit title").last().textContent();
      for (const pane of [panes.nth(0), panes.nth(1)])
        expect(await pane.locator("rect.hit title").last().textContent()).toBe(day);
      expect(day!.split("\n").map((l) => l.split(":")[0])).toEqual([
        expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        symbol,
        "볼린저(20, 2σ)",
        ...AVERAGES,
        `${symbol} RSI(14)`,
        "MACD(12, 26, 9)",
      ]);
      expect(day).toMatch(
        new RegExp(`\\nMACD\\(12, 26, 9\\): 선 -?[\\d,.]+ · 신호선 -?[\\d,.]+ · 막대 -?[\\d,.]+ ${own}`),
      );
      expect(day).toMatch(
        new RegExp(`\\n볼린저\\(20, 2σ\\): 위 [\\d,.]+ · 가운데 [\\d,.]+ · 아래 [\\d,.]+ ${unit}\\n`),
      );
      expect(day).toMatch(new RegExp(`\\n200일 이동평균: [\\d,.]+ ${unit}\\n`));
      // Every panel is tall enough to read, on a phone too: the price, the volumes, the RSI's and the MACD's drawn area.
      const heights = await all.locator("svg").evaluate((svg) => {
        const scale = svg.getBoundingClientRect().width / 760;
        const at = (e: Element, name: string) => Number(e.getAttribute(name));
        const hit = svg.querySelector(":scope > rect.hit")!;
        const [top, bottom] = [at(hit, "y"), at(hit, "y") + at(hit, "height")];
        const sep = svg.querySelector("line.vol-sep"); // in the middle of the 18 units between the two
        const plots = sep ? [at(sep, "y1") - 9 - top, bottom - at(sep, "y1") - 9] : [bottom - top];
        const under = [...svg.querySelectorAll("g.pane")].map((g) =>
          at(g.querySelector("rect.hit")!, "height"),
        );
        return [...plots, ...under].map((h) => h * scale);
      });
      expect(heights).toHaveLength(kind === "line" ? 3 : 4);
      for (const h of heights) expect(h).toBeGreaterThanOrEqual(40);
      // The panels' texts are inside the drawing, and the MACD's name and its legend side by side.
      const texts = await all.locator("svg").evaluate((svg) => {
        const box = svg.getBoundingClientRect();
        return [...svg.querySelectorAll("g.pane text")].map((t) => {
          const r = t.getBoundingClientRect();
          const inside = r.left >= box.left && r.right <= box.right && r.bottom <= box.bottom;
          return { text: t.textContent, left: r.left, right: r.right, inside };
        });
      });
      expect(texts.filter((t) => !t.inside)).toEqual([]);
      const row = [`MACD(12, 26, 9) · ${own}`, "선", "신호선", "막대"].map((name) =>
        texts.find((t) => t.text === name)!,
      );
      for (const [i, t] of row.entries()) if (i) expect(t.left).toBeGreaterThan(row[i - 1]!.right);
      await expect(frame.locator(".note").last()).toContainText(
        `${INDICATORS.join("·")}: 서버가 일봉 종가로 계산`,
      );
      // Zoom and basis act on every line; the RSI and the MACD are the same in every basis, the averages are not.
      const points = (at: string) => frame.locator(`${at}`).first().getAttribute("points");
      await frame.locator("label[for=cz2]").click();
      for (const i of [0, 1]) await expect(frame.locator(".v0.z2 g.pane").nth(i)).toBeVisible();
      await expect(frame.locator(".v0.z2 svg > g > polyline.overlay")).toHaveCount(4);
      for (const i of [0, 1]) await expect(frame.locator(".v0.z0 g.pane").nth(i)).toBeHidden();
      if (basis) {
        await frame.locator("label[for=cv1]").click(); // 달러 기준
        for (const i of [0, 1]) await expect(frame.locator(".v1.z2 g.pane").nth(i)).toBeVisible();
        for (const line of ["rsi", "macd"])
          expect(await points(`.v1.z2 polyline.${line}`)).toBe(await points(`.v0.z2 polyline.${line}`));
        await expect(frame.locator(".v1.z2 svg > rect.hit title").last()).toContainText(
          /볼린저\(20, 2σ\): 위 [\d,.]+ · 가운데 [\d,.]+ · 아래 [\d,.]+ USD\n(.*\n){2}200일 이동평균: [\d,.]+ USD/,
        );
      }
      if (hasTouch && kind === "candle") {
        // A finger dragging over the chart scrolls the conversation.
        const thread = page.getByTestId("thread");
        const top = () => thread.evaluate((el) => el.scrollTop);
        await reply.getByTestId("finance-chart").evaluate((el) => el.scrollIntoView({ block: "center" }));
        const from = await top();
        await dragUpOver(page, reply.getByTestId("finance-chart"), 150);
        await expect.poll(top).toBeGreaterThan(from + 20);
      }
      // "표로 보기": the values in the table.
      await reply.getByTestId("finance-chart-table-toggle").click();
      const table = reply.getByTestId("table-part");
      for (const name of [...BAND, ...AVERAGES, "RSI(14)", "MACD", "MACD 신호선", "MACD 막대"])
        await expect(table.getByRole("columnheader", { name, exact: true })).toBeVisible();
    }
  });

// @heavy: five symbols over a year, twice in a row, load the one server for seconds — beside other tests, the second
// answer once came after its 5 s (#402 review).
test(
  "#402: five symbols over a year, compared, with RSI and MACD — a line a symbol, a panel a symbol in its colour; a day's words, buttons, zoom, basis, table",
  { tag: "@heavy" },
  async ({ page, baseURL, hasTouch }) => {
    test.setTimeout(90_000); // about 25 s in CI
    // A narrower phone, so that the chart itself is 360 px wide (its frame: the screen less the answer's margins).
    if (hasTouch) await page.setViewportSize({ width: 386, height: 780 });
    const symbols = ["005930", "000660", "005380", "AAPL", "NVDA"];
    await ask(page, baseURL!, `${symbols.join(", ")} 1년 비교 차트`);
    const reply = await askNext(page, "지표 모두 추가해줘"); // of a comparison: RSI and MACD
    const made = { symbols, chart: "compare", range: "1y" };
    expect(await chartCalls(page)).toEqual([[made], [{ ...made, indicators: ["rsi14", "macd"] }]]);
    await expect(reply.getByTestId("finance-chart-part")).toHaveCount(1);
    const frame = await answerChart(reply); // as tall as its page, nothing cut off
    const all = frame.locator(".v0.z0");
    const colours = (at: string) =>
      frame.locator(at).evaluateAll((lines) => lines.map((l) => l.getAttribute("stroke")));
    const over = await colours(".v0.z0 svg > polyline.line");
    expect(new Set(over).size).toBe(5);
    expect(await colours(".v0.z0 g.pane polyline.rsi")).toEqual(over);
    // Each MACD in its symbol's colour, its signal line in the text's.
    expect(await colours(".v0.z0 g.pane polyline.macd")).toEqual(over.flatMap((c) => [c, "currentColor"]));
    await expect(all.locator("g.pane")).toHaveCount(6);
    await expect(all.locator("circle.dot")).toHaveCount(0); // a day between two holidays is no dot
    // Tall enough to read on a phone — the returns and each of the six panels — every text inside the drawing. The day
    // looked at is the last one with all five (the last of all may be one market's alone).
    const regions = await all.locator("svg").evaluate((svg) => {
      const words = (r: Element) => r.querySelector("title")!.textContent!;
      return [
        ":scope > rect.hit",
        ...[...Array(6).keys()].map((i) => `g.pane:nth-of-type(${i + 1}) rect.hit`),
      ].map((at) => {
        const day = [...svg.querySelectorAll(at)]
          .filter((r) => words(r).split(" MACD(").length === 6)
          .at(-1)!;
        const { x, y, width, height } = day.getBoundingClientRect();
        return { x: x + width / 2, y: y + height / 2, height };
      });
    });
    expect(regions).toHaveLength(7);
    if (hasTouch) expect(await frame.evaluate(() => window.innerWidth)).toBe(360);
    for (const r of regions) expect(r.height).toBeGreaterThanOrEqual(40);
    const outside = await all.locator("svg").evaluate((svg) => {
      const box = svg.getBoundingClientRect();
      return [...svg.querySelectorAll("text")]
        .map((t) => ({ text: t.textContent, r: t.getBoundingClientRect() }))
        .filter(({ r }) => r.left < box.left - 1 || r.right > box.right + 1 || r.bottom > box.bottom + 1)
        .map((t) => t.text);
    });
    expect(outside).toEqual([]);
    /** What pointing at that day says in each region: nothing where its panel is off. */
    const said = () =>
      frame.evaluate(
        (at) =>
          at.map(({ x, y }) => {
            const el = document.elementFromPoint(x, y);
            return el?.matches("rect.hit") ? el.querySelector("title")!.textContent! : null;
          }),
        regions,
      );
    const day = (await said())[0]!;
    expect(
      day
        .split("\n")
        .map((l) => l.split(":")[0])
        .slice(1),
    ).toEqual([
      ...symbols,
      ...symbols.map((s) => `${s} RSI(14)`),
      ...symbols.map((s) => `${s} MACD(12, 26, 9)`),
    ]);
    expect(await said()).toEqual(Array(7).fill(day));
    // A button for the RSI and one for the five MACDs, each its own and kept over basis and zoom.
    await expect(frame.getByRole("checkbox")).toHaveCount(2);
    // The panels of a view on the screen, read in one go: every step over a page this big is slow on a busy machine.
    const shown = (view: string, { rsi = true, macd = true } = {}) =>
      expect
        .poll(() =>
          frame.locator(`${view} svg`).evaluate((svg) => {
            const on = (of: string) =>
              [...svg.querySelectorAll(`g.pane.${of}`)].map((g) => {
                const { width, height } = g.getBoundingClientRect();
                return width > 0 && height > 0;
              });
            return { returns: svg.getBoundingClientRect().height > 0, rsi: on("i0"), macd: on("i1") };
          }),
        )
        .toEqual({ returns: true, rsi: [rsi], macd: Array(5).fill(macd) });
    await shown(".v0.z0");
    // The RSI's: the returns and the five MACDs stay, and still say the RSI of the day.
    await frame.locator("label[for=ci0]").click();
    await shown(".v0.z0", { rsi: false });
    expect(await said()).toEqual([day, null, day, day, day, day, day]);
    await expect(all.locator("svg > polyline.line")).toHaveCount(5);
    await frame.locator("label[for=cv1]").click();
    await frame.locator("label[for=cz2]").click();
    await expect(frame.locator(".v1.z2 svg")).toBeVisible();
    await shown(".v1.z2", { rsi: false });
    await frame.locator("label[for=ci0]").click();
    await shown(".v1.z2");
    // The last day may be Korea's alone: the RSI is read on the days both US symbols have a return — there are some.
    const days = await frame.locator(".v1.z2 g.pane.i0 rect.hit title").allTextContents();
    const names = days.map((d) => d.split("\n").map((l) => l.split(":")[0]));
    const both = names.filter((d) => d.includes("AAPL") && d.includes("NVDA"));
    expect(both.length).toBeGreaterThan(0);
    for (const d of both) expect(d).toEqual(expect.arrayContaining(["AAPL RSI(14)", "NVDA RSI(14)"]));
    await frame.locator("label[for=cv0]").click();
    await frame.locator("label[for=cz0]").click();
    await shown(".v0.z0");
    // The MACDs': the returns and the RSI stay, and still say the MACD of the day.
    await frame.locator("label[for=ci1]").click();
    await shown(".v0.z0", { macd: false });
    expect(await said()).toEqual([day, day, null, null, null, null, null]);
    await expect(all.locator("svg > polyline.line")).toHaveCount(5);
    await frame.locator("label[for=cv1]").click();
    await frame.locator("label[for=cz2]").click();
    await expect(frame.locator(".v1.z2 svg")).toBeVisible();
    await shown(".v1.z2", { macd: false });
    await frame.locator("label[for=ci1]").click();
    await shown(".v1.z2");
    await frame.locator("label[for=cv0]").click();
    await frame.locator("label[for=cz0]").click();
    await shown(".v0.z0");
    expect(await said()).toEqual(Array(7).fill(day));
    if (hasTouch) {
      // A finger dragging over the chart, taller than the screen, scrolls the conversation.
      const thread = page.getByTestId("thread");
      const top = () => thread.evaluate((el) => el.scrollTop);
      await reply.getByTestId("finance-chart").evaluate((el) => el.scrollIntoView({ block: "center" }));
      const from = await top();
      await dragUpOver(page, reply.getByTestId("finance-chart"), 150);
      await expect.poll(top).toBeGreaterThan(from + 20);
    }
    await reply.getByTestId("finance-chart-table-toggle").click();
    for (const name of ["RSI(14)", "MACD", "MACD 신호선", "MACD 막대"])
      await expect(
        reply.getByTestId("table-part").getByRole("columnheader", { name, exact: true }),
      ).toBeVisible();
  },
);

/** The chart page as an earlier build's screen shows it: a frame `px` lower, scrolled inside to its end. */
async function inLowerFrame(reply: Locator, frame: Frame, px: number) {
  const el = reply.getByTestId("finance-chart");
  const before = await el.evaluate((e, by) => {
    const style = (e as HTMLElement).style.height;
    (e as HTMLElement).style.height = `${e.getBoundingClientRect().height - by}px`;
    return style;
  }, px);
  await expect(frame.locator("svg").first()).toBeVisible();
  const bottom = () =>
    frame.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      const last = [...document.querySelectorAll(".note, .src li")].at(-1)!.getBoundingClientRect();
      return last.bottom - document.documentElement.clientHeight;
    });
  await expect.poll(bottom).toBeLessThanOrEqual(0);
  await frame.evaluate(() => window.scrollTo(0, 0));
  await el.evaluate((e, height) => ((e as HTMLElement).style.height = height), before);
}

test(
  "#402: 지표 단추 — an indicator off and on by pointer and keyboard, kept over basis and zoom; nothing else moves",
  { tag: "@slow" },
  async ({ page, baseURL }) => {
    test.setTimeout(90_000);
    const reply = await ask(page, baseURL!, "AAPL 6개월 봉 차트에 지표 모두 원화 기준");
    const frame = await answerChart(reply);
    const box = (name: string) => frame.getByRole("checkbox", { name, exact: true });
    const button = (i: number) => frame.locator(`label[for=ci${i}]`);
    const names = INDICATORS;
    await expect(frame.getByRole("checkbox")).toHaveCount(6);
    for (const [i, name] of names.entries()) {
      await expect(box(name)).toBeChecked();
      expect((await button(i).boundingBox())!.height).toBeGreaterThanOrEqual(36);
    }
    /** Where the buttons and everything drawn but the 200-day line and the two panels are. */
    const places = () =>
      frame.evaluate(() =>
        [
          ...document.querySelectorAll(
            ".ind, .ind label, .v0.z0 > svg, .v0.z0 > svg > *:not(g), .v0.z0 .i0 > *, .v0.z0 .i1 > *, .v0.z0 .i2 > *",
          ),
        ].map((e) => {
          const r = e.getBoundingClientRect();
          return [r.x, r.y, r.width, r.height].map((v) => v.toFixed(2)).join();
        }),
      );
    const before = await places();
    expect(before.length).toBeGreaterThan(300);

    // What a switch adds: no request of the chart's page, no message to the screen, nothing stored. (The screen's own
    // regular re-reads may fall in between: without a message they are not the switch's.)
    await page.evaluate(() => {
      const w = window as unknown as { said: unknown[] };
      w.said = [];
      window.addEventListener("message", (e) => w.said.push(e.data));
    });
    const requests: string[] = [];
    page.on("request", (r) => {
      if (r.frame() === frame || r.method() !== "GET")
        requests.push(`${r.method()} ${new URL(r.url()).pathname}`);
    });

    const at = (view: string, i: number) => frame.locator(`${view} g.i${i}`);
    // The band's middle line and the 20-day average are at the same place; each follows its own button only.
    const [middle, average] = [0, 1].map((i) => at(".v0.z0", i).locator("polyline.overlay"));
    expect(await middle!.getAttribute("points")).toBe(await average!.getAttribute("points"));
    const shown = async (band: boolean, line: boolean) => {
      for (const part of ["polygon.band", "polyline.overlay", "rect.key"])
        await expect(at(".v0.z0", 0).locator(part)).toBeVisible({ visible: band });
      for (const i of [0, 1])
        await expect(at(".v0.z0", 0).locator("polyline.band-edge").nth(i)).toBeVisible({ visible: band });
      await expect(average!).toBeVisible({ visible: line });
    };
    await shown(true, true);
    await button(1).click();
    await shown(true, false);
    await button(0).click();
    await shown(false, false);
    await button(1).click();
    await shown(false, true);
    await button(0).click();
    await shown(true, true);

    await button(3).click();
    await button(4).click();
    await button(5).click();
    for (const i of [3, 4, 5]) await expect(box(names[i]!)).not.toBeChecked();
    for (const i of [3, 4, 5]) await expect(at(".v0.z0", i)).toBeHidden();
    for (const i of [0, 1, 2]) await expect(at(".v0.z0", i)).toBeVisible();
    expect(await places()).toEqual(before);

    // Another zoom and basis: the same three are off.
    await frame.locator("label[for=cz2]").click();
    await frame.locator("label[for=cv1]").click();
    await expect(at(".v1.z2", 0)).toBeVisible();
    for (const i of [3, 4, 5]) await expect(at(".v1.z2", i)).toBeHidden();
    await button(0).click(); // the band, off in this view and in the first one alike
    await expect(at(".v1.z2", 0)).toBeHidden();
    await button(5).click();
    await expect(at(".v1.z2", 5)).toBeVisible();
    await expect(at(".v1.z2", 4)).toBeHidden(); // each panel by its own button
    await button(4).click();
    await expect(at(".v1.z2", 4)).toBeVisible();
    await frame.locator("label[for=cv0]").click();
    await frame.locator("label[for=cz0]").click();
    for (const i of [4, 5]) await expect(at(".v0.z0", i)).toBeVisible();
    for (const i of [0, 3]) await expect(at(".v0.z0", i)).toBeHidden();
    await button(0).click();

    // The keyboard: Tab from one button to the next shows where it is, the space bar switches it.
    await box(names[2]!).focus();
    await page.keyboard.press("Tab");
    await expect(box(names[3]!)).toBeFocused();
    await expect(button(3)).toHaveCSS("outline-style", "solid");
    await expect(button(2)).toHaveCSS("outline-style", "none");
    await page.keyboard.press("Space");
    await expect(box(names[3]!)).toBeChecked();
    await expect(at(".v0.z0", 3)).toBeVisible();
    expect(await places()).toEqual(before);

    expect(requests).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { said: unknown[] }).said)).toEqual([]);

    // The table keeps an indicator that is off; the chart shown again is a new page, all of them on.
    await button(0).click();
    await expect(box(names[0]!)).not.toBeChecked();
    const toggle = reply.getByTestId("finance-chart-table-toggle");
    await toggle.click();
    for (const name of [...BAND, ...AVERAGES, "RSI(14)", "MACD", "MACD 신호선", "MACD 막대"])
      await expect(
        reply.getByTestId("table-part").getByRole("columnheader", { name, exact: true }),
      ).toBeVisible();
    await toggle.click();
    const again = await answerChart(reply);
    for (const name of names) await expect(again.getByRole("checkbox", { name, exact: true })).toBeChecked();

    // C7: a tab of the build before the buttons gives the frame their row less; its end is read by scrolling in it.
    // Averages and RSI: with a band or a MACD panel that build refuses the chart.
    const four = await askNext(page, "AAPL 6개월 봉 차트에 이동평균과 RSI 원화 기준");
    const older = await answerChart(four);
    await expect(older.getByRole("checkbox")).toHaveCount(4);
    const row = await older.locator(".ind").evaluate((e) => e.getBoundingClientRect().height + 8);
    expect([44, 88]).toContain(row);
    await inLowerFrame(four, older, row);
    const rsi = await askNext(page, "AAPL 1개월 RSI 차트");
    const alone = await answerChart(rsi);
    await expect(alone.getByRole("checkbox")).toHaveCount(1); // one month: no other switch, a button still
    await expect(alone.getByRole("radio")).toHaveCount(0);
    await inLowerFrame(rsi, alone, 44);
  },
);

test("#402: '추가해줘' adds to the chart of the answer just before — in a new chart; without one it asks", async ({
  page,
  baseURL,
}) => {
  const none = await ask(page, baseURL!, "이동평균도 추가해줘");
  await expect(none).toContainText("종목과 기간을 알려 주세요");
  await expect(none.getByTestId("finance-chart-part")).toHaveCount(0);
  await askNext(page, "AAPL 1년 RSI 차트"); // another chart, further back
  const before = await askNext(page, "AAPL 3개월 RSI 봉 차트");
  const src = await before.getByTestId("finance-chart").getAttribute("src");
  const reply = await askNext(page, "볼린저랑 20일 이동평균이랑 MACD도 추가해줘");
  await expect(reply.getByTestId("finance-chart-part")).toHaveCount(1);
  const all = (await answerChart(reply)).locator("svg").first();
  await expect(all).toHaveAttribute("aria-label", "AAPL 3개월 캔들·볼린저·이동평균·RSI·MACD");
  await expect(all.locator("polyline.overlay")).toHaveCount(2);
  await expect(all.locator("polygon.band")).toHaveCount(1);
  await expect(all.locator("g.pane polyline.rsi")).toHaveCount(1);
  await expect(all.locator("g.pane polyline.macd")).toHaveCount(2);
  const made = { symbols: ["AAPL"], chart: "candle", range: "3mo" };
  expect((await chartCalls(page)).slice(-2)).toEqual([
    [{ ...made, indicators: ["rsi14"] }],
    [{ ...made, indicators: ["rsi14", "bollinger", "sma20", "macd"] }],
  ]);
  // The earlier answer keeps its own chart.
  await before.getByTestId("finance-chart-part").scrollIntoViewIfNeeded();
  await expect(before.getByTestId("finance-chart")).toHaveAttribute("src", src!);
  await expect((await answerChart(before)).locator("polyline.overlay, polyline.macd")).toHaveCount(0);
});

test("#402: a panel this build does not know (an earlier build and RSI): one notice line and the table, never a cut chart", async ({
  page,
  baseURL,
}) => {
  await page.route(/\/api\/artifacts\/[^/]+\/versions\/\d+$/, async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { content: string };
    await route.fulfill({
      response: res,
      json: { ...body, content: body.content.replace('"kind":"rsi"', '"kind":"later"') },
    });
  });
  const reply = await ask(page, baseURL!, "AAPL 3개월 RSI 차트");
  await expect(reply.getByTestId("finance-chart-off")).toBeVisible({ timeout: 10_000 });
  await expect(reply.getByTestId("finance-chart")).toHaveCount(0);
  await reply.getByTestId("finance-chart-table-toggle").click();
  await expect(
    reply.getByTestId("table-part").getByRole("columnheader", { name: "RSI(14)", exact: true }),
  ).toBeVisible();
  // The one handler of this page: a read it is still answering is waited for, and its error is the test's.
  await page.unrouteAll({ behavior: "wait" });
});

test("#402: a live share of an RSI chart shows the panel; revoked, neither the chart nor the table is left", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "fin-rsi-owner");
  const viewer = await newMember(browser, baseURL!, "fin-rsi-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `RSI 공유 ${crypto.randomUUID().slice(0, 6)}`);
  await page.goto(`/c/${conv.id}`);
  await send(page, "AAPL 3개월 RSI 차트");
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete", {
    timeout: 20_000,
  });
  const r = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  const { id } = (await r.json()) as { id: string };
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${id}`);
  const frame = await answerChart(vpage.getByTestId("shared-view"));
  await expect(frame.locator(".v0.z0 g.pane polyline.rsi")).toHaveCount(1);
  expect((await page.request.delete(`/api/shares/${id}`, { headers: csrf(baseURL!) })).ok()).toBe(true);
  await expect(vpage.getByTestId("finance-chart")).toHaveCount(0, { timeout: 15_000 });
  await expect(vpage.getByTestId("table-part")).toHaveCount(0);
  await ctx.close();
});

test("#367 T4, T5: the chart in the answer — its frame named, the table by keyboard, no request to another origin", async ({
  page,
  baseURL,
}) => {
  // What may be asked for: the app's own origin — protocol, host and port, not the host alone — and a WebSocket only
  // at that origin's own form of it (ws for http, wss for https; the app opens none today). `data:` and `blob:` are
  // read in the browser and never go out: not counted. Any other protocol is.
  const { origin } = new URL(baseURL!);
  const allowed = [origin, origin.replace(/^http/, "ws")];
  const local = ["data:", "blob:"];
  // From before the first page: every request of the tab and its frames.
  const requests: URL[] = [];
  page.on("request", (r) => requests.push(new URL(r.url())));
  page.on("websocket", (w) => requests.push(new URL(w.url())));
  const reply = await ask(page, baseURL!, "AAPL 6개월 봉 차트에 지표 모두 원화 기준");
  const name = await (await answerChart(reply)).locator("svg").first().getAttribute("aria-label");
  expect(name).toMatch(/^AAPL 6개월/);
  await expect(reply.getByTestId("finance-chart")).toHaveAttribute("title", name!);
  const toggle = reply.getByTestId("finance-chart-table-toggle");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(reply.getByTestId("table-part")).toBeVisible();
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await answerChart(reply);
  // The record has the chart's own page (twice: drawn again after the table), and nothing outside the app.
  expect(requests.filter((u) => /^\/a\/[^/]+\/v\/1\/raw$/.test(u.pathname)).length).toBeGreaterThanOrEqual(2);
  const outside = requests.filter((u) => !local.includes(u.protocol) && !allowed.includes(u.origin));
  expect(outside.map((u) => `${u.protocol}//${u.host}`)).toEqual([]);
});

test("관심 종목 is gone (#187): no sidebar shortcut, and the old address goes home", async ({ page }) => {
  await useAccount(page, MOM);
  await page.goto("/");
  // The sidebar's links (in the DOM on desktop and, closed, on mobile): the shortcuts are there, 관심 종목 is not.
  await expect(page.locator('a[href="/schedules"]')).toHaveCount(1);
  await expect(page.locator('a[href="/watchlist"]')).toHaveCount(0);
  await expect(page.getByText("관심 종목")).toHaveCount(0);
  await page.goto("/watchlist");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText("찾을 수 없는 페이지")).toHaveCount(0);
  const api = await page.request.get("/api/watchlist");
  expect(api.status()).toBe(404);
});
