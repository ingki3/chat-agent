import crypto from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { MOM, csrf, newConversation, newMember, signIn, useAccount } from "./helpers.js";

/**
 * Finance answers (#30, #185, PRD FR-7.6·7.8): an answer that called finance tools ends with the server's source
 * note — its sources, each with its as-of time next to it, a warning when the answer itself left them out, and the
 * disclaimer (#256: only when it called an investment tool — not for the exchange rate alone). An answer that called
 * none gets no note, whatever came before it in the conversation (#185). The FakeRuntime `/finance` and
 * `/finance fx` commands return fixed finance tool results (no network); the run manager's check and the chat screen
 * are the real ones.
 */

async function send(page: Page, text: string) {
  const replies = await page.getByTestId("assistant").count();
  await page.getByLabel("메시지 입력").fill(text);
  await page.getByRole("button", { name: "보내기" }).click();
  await expect(page.getByTestId("assistant")).toHaveCount(replies + 1, { timeout: 15_000 });
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  return reply;
}

const asOf = (note: ReturnType<Page["getByTestId"]>, source: string) =>
  note.getByTestId("source-data").filter({ hasText: source }).getByTestId("source-as-of");

/** An answer's whole source box (#256): each data source with its as-of, whether it warns, how many disclaimers. */
type Box = { sources: string[]; warning: boolean; disclaimers: number };

async function boxOf(answer: Locator): Promise<Box> {
  const note = answer.getByTestId("source-note");
  return {
    sources: await note
      .getByTestId("source-data")
      .evaluateAll((rows) =>
        rows.map((r) =>
          [r.querySelector(".cite-title"), r.querySelector('[data-testid="source-as-of"]')]
            .map((e) => (e?.textContent ?? "").replace(/\s+/g, " ").trim())
            .join(" · "),
        ),
      ),
    warning: (await note.getByTestId("finance-missing").count()) > 0,
    disclaimers: await note.getByTestId("source-disclaimer").count(),
  };
}

/** The source boxes of the answers `answers` finds, in order. */
const boxesOf = async (answers: Locator) => Promise.all((await answers.all()).map(boxOf));

/** `/finance`: investment tools (us_quote, kr_quote) — the answer leaves out sources and as-of. */
const INVESTMENT_BOX: Box = {
  sources: ["Yahoo Finance · 2026-11-13 16:00 ET 종가", "네이버 증권 · 2026-11-13 15:30 KST 종가"],
  warning: true,
  disclaimers: 1,
};
/** `/finance fx`: the exchange rate alone — the rate's source and as-of, the warning as before, no disclaimer. */
/** #324: the rate's close in KST — its own date, and when that was in Korea. */
const FX_BOX: Box = {
  sources: ["Yahoo Finance · 2026-11-13 종가 (11-14 06:59 KST)"],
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
  await expect.poll(() => boxOf(plain)).toEqual(FX_BOX);
  const cited = await send(page, "/finance fx cited");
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
  await page.goto(`/c/${conv.id}`);
  // An answer with investment tools, then one with the exchange rate alone.
  await send(page, "/finance");
  await send(page, "/finance fx");
  const expected = [INVESTMENT_BOX, FX_BOX];
  const answers = (p: Page) => p.getByTestId("assistant");
  await expect.poll(() => boxesOf(answers(page))).toEqual(expected);

  // Opened again.
  await page.reload();
  await expect.poll(() => boxesOf(answers(page))).toEqual(expected);

  // Another device: the same account signed in on a browser of its own (signIn set this password).
  const other = await browser.newContext({ baseURL: baseURL! });
  const device = await other.newPage();
  const login = await device.request.post("/api/auth/login", {
    data: { email: owner.email, password: "admin-e2e-password-1" },
    headers: csrf(baseURL!),
  });
  expect(login.status()).toBe(200);
  await device.goto(`/c/${conv.id}`);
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
  await vpage.goto(`/shared/${shareId}`);
  const view = vpage.getByTestId("shared-view");
  await expect(view).toBeVisible();
  await expect
    .poll(() => boxesOf(view.locator('[data-testid="shared-message"].assistant')))
    .toEqual(expected);
  await other.close();
  await viewerCtx.close();
});
