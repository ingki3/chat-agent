import crypto from "node:crypto";
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { MOM, csrf, newConversation, newMember, openSources, signIn, useAccount } from "./helpers.js";

/**
 * Finance answers (#30, #185, PRD FR-7.6·7.8): an answer that called finance tools ends with the server's source
 * note — its sources, each with its as-of time next to it, a warning when the answer itself left them out, and the
 * disclaimer (#256: only when it called an investment tool — not for the exchange rate alone). An answer that called
 * none gets no note, whatever came before it in the conversation (#185). The FakeRuntime `/finance` and
 * `/finance fx` commands return fixed finance tool results (no network); the run manager's check and the chat screen
 * are the real ones.
 *
 * #400: the data sources are folded behind the summary row, and the same source three times or more reads as one
 * line. No fake command makes that many, so those tests rewrite the note in the message reads (`storedAs`) to the
 * twelve rows a six-month history stores today.
 */

async function send(page: Page, text: string) {
  const replies = await page.getByTestId("assistant").count();
  await page.getByLabel("메시지 입력").fill(text);
  await page.getByRole("button", { name: "보내기" }).click();
  await expect(page.getByTestId("assistant")).toHaveCount(replies + 1, { timeout: 15_000 });
  const reply = page.getByTestId("assistant").last();
  await settled(reply);
  return reply;
}

/** The answer is over and drawn from its stored parts — until then, from the parts as streamed. */
async function settled(answer: Locator) {
  await expect(answer).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  await expect(answer).not.toHaveAttribute("aria-busy", "true", { timeout: 15_000 });
}

/** #400: an answer's box starts folded — no data row — and is read once opened. */
async function foldedThenOpen(answer: Locator) {
  await expect(answer.getByTestId("citation-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(answer.getByTestId("source-data")).toHaveCount(0);
  await openSources(answer);
}

const asOf = (note: ReturnType<Page["getByTestId"]>, source: string) =>
  note.getByTestId("source-data").filter({ hasText: source }).getByTestId("source-as-of");

/** The data rows as they read on screen, from the list's marker ("·") on: every piece as drawn, white space as one. */
const rowTexts = (rows: Locator) =>
  rows.evaluateAll((all) => all.map((r) => (r as HTMLElement).innerText.replace(/\s+/g, " ").trim()));

/** An answer's whole source box (#256): the text of each data source, whether it warns, how many disclaimers. */
type Box = { sources: string[]; warning: boolean; disclaimers: number };

async function boxOf(answer: Locator): Promise<Box> {
  const note = answer.getByTestId("source-note");
  return {
    sources: await rowTexts(note.getByTestId("source-data")),
    warning: (await note.getByTestId("finance-missing").count()) > 0,
    disclaimers: await note.getByTestId("source-disclaimer").count(),
  };
}

/** The source boxes of the answers `answers` finds, in order. */
const boxesOf = async (answers: Locator) => Promise.all((await answers.all()).map(boxOf));

/** Each of the `count` answers: folded at first, then opened. */
async function openBoxes(answers: Locator, count: number) {
  await expect(answers).toHaveCount(count);
  for (const answer of await answers.all()) await foldedThenOpen(answer);
}

type Part = { type: string; missing?: string[] };

/** The note of a six-month daily history as stored today: the newest twelve closes. */
const HISTORY_NOTE = {
  type: "finance_note",
  sources: [18, 17, 16, 15, 14, 11, 10, 9, 8, 7, 4, 3].map((d) => {
    const date = `2026-12-${String(d).padStart(2, "0")}`;
    return {
      source: "Yahoo Finance",
      asOf: `${date}T16:00:00-05:00`,
      timeZone: "America/New_York",
      delayed: false,
      kind: "close",
      label: `Yahoo Finance · ${date} 16:00 ET 종가`,
    };
  }),
  missing: ["source", "as_of"],
  disclaimer:
    "투자 판단의 참고 자료일 뿐이며 투자 권유가 아닙니다. Agent Lee는 매수·매도 같은 거래를 하지 않습니다.",
};
const HISTORY_LINE = "· Yahoo Finance · 2026-12-03 ~ 2026-12-18 16:00 ET 종가 (12개)";

/** Answers as if stored with other parts: every message read, and a shared view's, with `edit` over each `parts`. */
async function storedAs(page: Page, edit: (parts: Part[]) => object[]) {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        k === "parts" && Array.isArray(v) ? edit(v as Part[]) : walk(v),
      ]),
    );
  };
  const rewrite = async (route: Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, json: walk(await response.json()) });
  };
  await page.route("**/api/conversations/*/messages*", rewrite);
  await page.route("**/api/shares/*/view*", rewrite);
}

const HISTORY_BOX: Box = { sources: [HISTORY_LINE], warning: true, disclaimers: 1 };

/** Reads the real event stream through the frame that holds `marker`, and nothing after it. */
async function streamThrough(url: string, headers: Record<string, string>, marker: string) {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers: { cookie: headers.cookie ?? "" }, signal: ctrl.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const at = text.indexOf(marker);
    const end = at === -1 ? -1 : text.indexOf("\n\n", at);
    if (end !== -1) {
      ctrl.abort();
      return text.slice(0, end + 2);
    }
    const { value, done } = await reader.read();
    if (done) throw new Error(`the stream ended without ${marker}`);
    text += decoder.decode(value, { stream: true });
  }
}

/** A gate: `passed` waits until `open` is called. */
function gate() {
  let open!: () => void;
  const passed = new Promise<void>((r) => (open = r));
  return { passed, open };
}

/** `/finance`: investment tools (us_quote, kr_quote) — the answer leaves out sources and as-of. */
const INVESTMENT_BOX: Box = {
  sources: ["· Yahoo Finance 2026-11-13 16:00 ET 종가", "· 네이버 증권 2026-11-13 15:30 KST 종가"],
  warning: true,
  disclaimers: 1,
};
/** `/finance fx`: the exchange rate alone — the rate's source and as-of, the warning as before, no disclaimer. */
/** #324: the rate's close in KST — its own date, and when that was in Korea. */
const FX_BOX: Box = {
  sources: ["· Yahoo Finance 2026-11-13 종가 (11-14 06:59 KST)"],
  warning: true,
  disclaimers: 0,
};

test("an answer without sources gets the note: sources with their as-of, a warning and the disclaimer", async ({
  page,
}) => {
  await useAccount(page, MOM);
  await page.goto("/");
  const reply = await send(page, "/finance");
  await expect(reply).toContainText("AAPL은 348.51달러");
  const note = reply.getByTestId("source-note");
  await expect(note).toHaveCount(1);
  await expect(note).toBeVisible();
  await foldedThenOpen(reply);
  await expect(asOf(note, "Yahoo Finance")).toHaveText("2026-11-13 16:00 ET 종가");
  await expect(asOf(note, "네이버 증권")).toHaveText("2026-11-13 15:30 KST 종가");
  await expect(note.getByTestId("finance-missing")).toContainText("출처·기준 시각이 빠진");
  await expect(note.getByTestId("source-disclaimer")).toContainText("투자 권유가 아닙니다");
});

test("an answer that cites its numbers gets the note without a warning", async ({ page }) => {
  await useAccount(page, MOM);
  await page.goto("/");
  const note = (await send(page, "/finance cited")).getByTestId("source-note");
  await expect(note.getByTestId("source-disclaimer")).toContainText("투자 권유가 아닙니다");
  await expect(note.getByTestId("finance-missing")).toHaveCount(0);
});

test("#185: a follow-up without tools gets no note; querying again brings sources, as-of and the disclaimer back", async ({
  page,
}) => {
  await useAccount(page, MOM);
  await page.goto("/");
  await send(page, "/finance");
  // The fake echoes the message: the production case — a general answer with figures, no tool.
  const plain = await send(page, "음성 전사는 최대 2시간까지 돼요. 진행자 1명, 게스트 2명이에요.");
  await expect(plain).toContainText("최대 2시간");
  await expect(plain.getByTestId("source-note")).toHaveCount(0);
  await expect(plain).not.toContainText("투자 권유가 아닙니다");
  const again = await send(page, "/finance cited");
  const note = again.getByTestId("source-note");
  await foldedThenOpen(again);
  await expect(asOf(note, "Yahoo Finance")).toHaveText("2026-11-13 16:00 ET 종가");
  await expect(note.getByTestId("source-disclaimer")).toContainText("투자 권유가 아닙니다");
  await expect(page.getByTestId("source-note")).toHaveCount(2);
});

test("#256: an answer that used only the exchange rate: the rate's source and as-of, the warning as before, no disclaimer", async ({
  page,
}) => {
  await useAccount(page, MOM);
  await page.goto("/");
  const plain = await send(page, "/finance fx");
  await foldedThenOpen(plain);
  await expect.poll(() => boxOf(plain)).toEqual(FX_BOX);
  const cited = await send(page, "/finance fx cited");
  await foldedThenOpen(cited);
  await expect.poll(() => boxOf(cited)).toEqual({ ...FX_BOX, warning: false });
});

test("#256: opened again, on another device and by the person it is shared with — each source box as first shown", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "fx-owner");
  const viewer = await newMember(browser, baseURL!, "fx-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `환율 ${crypto.randomUUID().slice(0, 6)}`);
  // #400: the one note that warns of nothing (the cited answer's) reads as a stored history of twelve closes.
  const history = (parts: Part[]) =>
    parts.map((p) => (p.type === "finance_note" && p.missing?.length === 0 ? HISTORY_NOTE : p));
  await storedAs(page, history);
  await page.goto(`/c/${conv.id}`);
  // An answer with investment tools, then one with the exchange rate alone, then the history.
  await send(page, "/finance");
  await send(page, "/finance fx");
  await send(page, "/finance cited");
  const expected = [INVESTMENT_BOX, FX_BOX, HISTORY_BOX];
  const answers = (p: Page) => p.getByTestId("assistant");
  await openBoxes(answers(page), expected.length);
  await expect.poll(() => boxesOf(answers(page))).toEqual(expected);

  // Opened again.
  await page.reload();
  await openBoxes(answers(page), expected.length);
  await expect.poll(() => boxesOf(answers(page))).toEqual(expected);

  // Another device: the same account signed in on a browser of its own (signIn set this password).
  const other = await browser.newContext({ baseURL: baseURL! });
  const device = await other.newPage();
  const login = await device.request.post("/api/auth/login", {
    data: { email: owner.email, password: "admin-e2e-password-1" },
    headers: csrf(baseURL!),
  });
  expect(login.status()).toBe(200);
  await storedAs(device, history);
  await device.goto(`/c/${conv.id}`);
  await openBoxes(answers(device), expected.length);
  await expect.poll(() => boxesOf(answers(device))).toEqual(expected);

  // The family member it is shared with.
  const share = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const { id: shareId } = (await share.json()) as { id: string };
  const viewerCtx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await viewerCtx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await storedAs(vpage, history);
  await vpage.goto(`/shared/${shareId}`);
  const view = vpage.getByTestId("shared-view");
  await expect(view).toBeVisible();
  const shared = view.locator('[data-testid="shared-message"].assistant');
  await openBoxes(shared, expected.length);
  await expect.poll(() => boxesOf(shared)).toEqual(expected);
  for (const p of [page, device, vpage]) await p.unrouteAll({ behavior: "wait" });
  await other.close();
  await viewerCtx.close();
});

test("#400 C1·C4·C6: a stored history of twelve closes — folded, one line when opened, by keyboard and printed", async ({
  page,
}) => {
  await useAccount(page, MOM);
  await storedAs(page, (parts) => parts.map((p) => (p.type === "finance_note" ? HISTORY_NOTE : p)));
  await page.goto("/");
  const reply = await send(page, "/finance");
  const note = reply.getByTestId("source-note");
  const toggle = note.getByTestId("citation-toggle");
  const rows = note.getByTestId("source-data");
  const folded = async () => {
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(rows).toHaveCount(0);
    await expect(note.getByTestId("citation-summary")).toHaveText("출처 1개");
    await expect(note.getByTestId("finance-missing")).toBeVisible();
    await expect(note.getByTestId("source-disclaimer")).toBeVisible();
  };
  const unfolded = async () => {
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(rows).toHaveCount(1);
    await expect(rows).toBeVisible();
    expect(await rowTexts(rows)).toEqual([HISTORY_LINE]);
  };
  await folded();
  const size = (await toggle.boundingBox())!;
  expect(size.width).toBeGreaterThanOrEqual(24);
  expect(size.height).toBeGreaterThanOrEqual(24);
  await page.emulateMedia({ media: "print" });
  await folded();
  await page.emulateMedia({ media: "screen" });

  // In the tab order: back one stop, then Tab comes to it again.
  await toggle.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await unfolded();
  expect(await note.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  // However narrow the box: the "·" ends the line the name ends on, never starts one.
  expect(
    await rows.evaluate((row) => {
      const box = row.closest<HTMLElement>('[data-testid="source-note"]')!;
      const name = row.querySelector(".cite-title")!;
      const text = name.nextSibling!;
      const dot = document.createRange();
      dot.setStart(text, text.textContent!.indexOf("·"));
      dot.setEnd(text, text.textContent!.indexOf("·") + 1);
      const strayed: number[] = [];
      for (let width = 100; width <= 420; width += 4) {
        box.style.width = `${width}px`;
        const end = [...name.getClientRects()].at(-1)!;
        const at = dot.getBoundingClientRect();
        if (at.left < end.right || at.top >= end.bottom || at.bottom <= end.top) strayed.push(width);
      }
      box.style.width = "";
      return strayed;
    }),
  ).toEqual([]);
  await page.emulateMedia({ media: "print" });
  await unfolded();
  await page.emulateMedia({ media: "screen" });
  await page.keyboard.press("Space");
  await folded();

  await openSources(reply);
  await unfolded();
  await page.reload();
  await folded();
  await page.unrouteAll({ behavior: "wait" });
});

test("#400 C4 (b): web citations and a stored history in one answer — all of them fold together", async ({
  page,
}) => {
  await useAccount(page, MOM);
  await storedAs(page, (parts) =>
    parts.some((p) => p.type === "citation_note") ? [...parts, HISTORY_NOTE] : parts,
  );
  await page.goto("/");
  await send(page, "/cite conflict");
  // Two verified citations (and one number that stands for none).
  const reply = await send(page, "/cite reuse");
  await expect(reply.getByTestId("citation-summary")).toHaveText("출처 3개 · 모두 확인됨");
  await expect(reply.getByTestId("citation-source")).toHaveCount(0);
  await foldedThenOpen(reply);
  await expect(reply.getByTestId("citation-source")).toHaveCount(2);
  expect(await rowTexts(reply.getByTestId("source-data"))).toEqual([HISTORY_LINE]);
  await page.unrouteAll({ behavior: "wait" });
});

test("#400 C4 (g)·(h): each answer's box apart — opened while it is written, it stays open after", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await useAccount(page, MOM);
  await page.goto("/");
  await send(page, "/finance");
  const answers = page.getByTestId("assistant");
  const [first, second] = [answers.nth(0), answers.nth(1)];
  await openSources(first);
  await expect(first.getByTestId("source-data")).toHaveCount(2);

  // The next answer's stream stops right after its note: `done` waits, and so does the read that would settle it.
  const stream = gate();
  const run = gate();
  let cut = false;
  await page.route("**/api/runs/*/events*", async (route) => {
    if (cut) {
      await stream.passed;
      return route.continue();
    }
    cut = true;
    const body = await streamThrough(
      route.request().url(),
      await route.request().allHeaders(),
      '"type":"finance_note"',
    );
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      body,
    });
  });
  await page.route("**/api/conversations/*/active-run", async (route) => {
    await run.passed;
    await route.continue();
  });
  await page.getByLabel("메시지 입력").fill("/finance");
  await page.getByRole("button", { name: "보내기" }).click();
  await expect(second).toHaveAttribute("aria-busy", "true");
  await foldedThenOpen(second);
  await expect(second.getByTestId("source-data")).toHaveCount(2);
  await expect(second).toHaveAttribute("aria-busy", "true");
  await expect(first.getByTestId("citation-toggle")).toHaveAttribute("aria-expanded", "true");

  // The stream first — `done` arrives while the answer is still the one followed — then the run's read.
  stream.open();
  await expect(second).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  await expect(second).toHaveAttribute("aria-busy", "true");
  run.open();
  await settled(second);
  for (const answer of [first, second]) {
    await expect(answer.getByTestId("citation-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(answer.getByTestId("source-data")).toHaveCount(2);
  }
  await page.unrouteAll({ behavior: "wait" });

  await page.reload();
  for (const answer of [first, second]) {
    await expect(answer.getByTestId("citation-toggle")).toHaveAttribute("aria-expanded", "false");
    await expect(answer.getByTestId("source-data")).toHaveCount(0);
  }
});
