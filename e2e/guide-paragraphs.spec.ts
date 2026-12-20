import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { csrf, MOM, newConversation, sendMessage, SON, useAccount } from "./helpers.js";

/**
 * #391: an answer's guide units are not flagged, and the screen puts its summary line first (Q4 (b)). The FakeRuntime
 * writes the issue's case (`/guide-web`, `/guide-file` — `fake-guides.ts`): four cited facts, then what the run did,
 * a line with only the link to the report it made, the report's features as a list, a `[!NOTE]` box and a closing
 * offer. Five are flagged — what it did and its four features (C1). Their marks in the answer show only once the
 * summary line under it is pressed (C9): closed at first, each answer apart, never stored.
 *
 * The case with a file (the spec's own, C1) needs the server to extract the upload — on macOS only (as
 * `file-citations.spec.ts`); everywhere, the Linux CI included, the same case runs with four citations of the fixture
 * web pages (정정 ①). The answers are sent through the API: a report a run started on the screen opens its page by
 * itself (#172), and these tests stay on the conversation.
 */

const REPORT = fs.readFileSync(path.join(import.meta.dirname, "../fixtures/extract/report.pdf"));

/** What the case flags: what the run did and its four features (as each element's words, its ⚠️ included). */
const FLAGGED = [
  "HTML 보고서를 새로 만들었어요.⚠️",
  "항목별 내용을 한눈에 볼 수 있게 정리했어요⚠️",
  "표와 그래프를 함께 넣었어요⚠️",
  "인쇄하기 좋게 꾸몄어요⚠️",
  "휴대폰에서도 잘 보여요⚠️",
];
const NONE = { badges: 0, bars: 0, markers: 0 };
/** Open: five ⚠️ and five bars, four of them list items with the warning-coloured marker. */
const OPEN = { badges: 5, bars: 5, markers: 4 };

/** Sends each text in turn to a new conversation (through the API), waits for each run's end, then opens it. */
async function answered(
  page: Page,
  baseURL: string,
  texts: string[],
  title: string,
  fileIds?: string[],
  conv?: { id: string },
) {
  const c = conv ?? (await newConversation(page.request, baseURL, `${title} ${Date.now()}`));
  for (const text of texts) {
    const sent = await page.request.post(`/api/conversations/${c.id}/messages`, {
      data: { text, ...(fileIds ? { fileIds } : {}) },
      headers: csrf(baseURL),
    });
    expect(sent.status()).toBe(201);
    const { run } = (await sent.json()) as { run: { id: string } };
    await expect
      .poll(
        async () =>
          ((await (await page.request.get(`/api/runs/${run.id}`)).json()) as { endedAt: unknown }).endedAt,
        { timeout: 30_000 },
      )
      .not.toBeNull();
  }
  await page.goto(`/c/${c.id}`);
  return c;
}

/**
 * What of an answer's marks shows (#391): the ⚠️ drawn, the bars (on screen the gutter bar `::before`, in print the
 * inset bar) and the list items whose marker has the warning colour.
 */
const shownMarks = (reply: Locator) =>
  reply.evaluate((root) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--warn)";
    root.append(probe);
    const warn = getComputedStyle(probe).color;
    probe.remove();
    const print = matchMedia("print").matches;
    const marks = [...root.querySelectorAll<HTMLElement>(".cite-missing-block")];
    return {
      badges: [...root.querySelectorAll(".cite-missing-badge")].filter((b) => b.getClientRects().length > 0)
        .length,
      bars: marks.filter((m) =>
        print ? getComputedStyle(m).boxShadow !== "none" : getComputedStyle(m, "::before").content !== "none",
      ).length,
      markers: marks.filter((m) => m.tagName === "LI" && getComputedStyle(m, "::marker").color === warn)
        .length,
    };
  });

/** A press as the device makes it: a tap on the phone, a click on the desktop. */
const press = (el: Locator, isMobile: boolean) => (isMobile ? el.tap() : el.click());

/** A button's own box: at least 24×24 CSS px (WCAG 2.2 2.5.8). */
async function bigEnough(el: Locator) {
  const box = await el.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThanOrEqual(24);
  expect(box!.height).toBeGreaterThanOrEqual(24);
}

/** The case answer on the screen (C1·C9): five behind a closed summary line — open, next, close, open again, print. */
async function expectCase(page: Page, reply: Locator, isMobile: boolean) {
  await expect(reply).toHaveAttribute("data-status", "complete");
  const summary = reply.getByTestId("citation-missing-warning");
  const next = reply.getByTestId("citation-missing-next");
  const marks = reply.getByTestId("citation-missing");
  const flagged = reply.getByRole("img", { name: "출처 표시 없음" });
  await expect(reply.getByTestId("citation-marker")).toHaveText(["1", "2", "3", "4"]);
  // A button once the marks are drawn — closed.
  await expect(summary).toHaveJSProperty("tagName", "BUTTON");
  await expect(summary).toHaveText("⚠️ 출처 표시 없는 문단 5개▸");
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await expect(summary).toHaveAccessibleName("⚠️ 출처 표시 없는 문단 5개 — 눌러서 본문에 표시");
  await bigEnough(summary);
  // What is flagged: what the run did and its four features — the link line, the box and the offer are not.
  await expect(marks).toHaveText(FLAGGED);
  for (const t of ["보고서 열기", "아티팩트 목록에서도", "PDF나 Word"]) {
    await expect(reply.getByText(t)).toBeVisible();
    await expect(marks.filter({ hasText: t })).toHaveCount(0);
  }
  // Closed: no mark shows, and none is read out.
  await expect.poll(() => shownMarks(reply)).toEqual(NONE);
  await expect(flagged).toHaveCount(0);
  await expect(next).toHaveCount(0);
  // Opened: the five show, the first is brought into view and focused; "다음 ↓" beside the line.
  await press(summary, isMobile);
  await expect(summary).toHaveAttribute("aria-expanded", "true");
  await expect(summary).toHaveText("⚠️ 출처 표시 없는 문단 5개▾");
  await expect(summary).toHaveAccessibleName("⚠️ 출처 표시 없는 문단 5개 — 눌러서 본문 표시 숨기기");
  await expect(marks.nth(0)).toBeFocused();
  await expect(marks.nth(0)).toBeInViewport();
  await expect.poll(() => shownMarks(reply)).toEqual(OPEN);
  await expect(flagged).toHaveCount(5);
  await expect(next).toHaveAccessibleName("다음 출처 표시 없는 문단으로 이동");
  await bigEnough(next);
  // Next, one by one, round again after the last.
  for (let i = 1; i <= 5; i++) {
    await press(next, isMobile);
    await expect(marks.nth(i % 5)).toBeFocused();
    await expect(marks.nth(i % 5)).toBeInViewport();
  }
  // Printed as shown: open, the five.
  await page.emulateMedia({ media: "print" });
  await expect.poll(() => shownMarks(reply)).toEqual(OPEN);
  await page.emulateMedia({ media: "screen" });
  // Closed again: none shows, the focus stays on the line.
  await press(summary, isMobile);
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await expect(summary).toBeFocused();
  await expect(next).toHaveCount(0);
  await expect.poll(() => shownMarks(reply)).toEqual(NONE);
  await expect(flagged).toHaveCount(0);
  // Printed as shown: closed, none.
  await page.emulateMedia({ media: "print" });
  await expect.poll(() => shownMarks(reply)).toEqual(NONE);
  await page.emulateMedia({ media: "screen" });
  // Opened again: from the first again.
  await press(summary, isMobile);
  await expect(marks.nth(0)).toBeFocused();
  await expect.poll(() => shownMarks(reply)).toEqual(OPEN);
}

test("C1·C9 the case with four web citations: five behind a closed summary line — open, next, close, print", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await useAccount(page, MOM);
  await answered(page, baseURL!, ["/guide-web"], "안내 문단 웹");
  await expectCase(page, page.getByTestId("assistant").last(), isMobile);
});

test("C9 keyboard: Tab reaches the summary line, Enter opens it (the first one focused), Space on it closes it", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, MOM);
  await answered(page, baseURL!, ["/guide-web"], "안내 문단 키보드");
  const reply = page.getByTestId("assistant").last();
  const summary = reply.getByTestId("citation-missing-warning");
  const marks = reply.getByTestId("citation-missing");
  await expect(summary).toHaveJSProperty("tagName", "BUTTON");
  // In the tab order: back one stop, then Tab comes to it again.
  await summary.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(summary).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(summary).toHaveAttribute("aria-expanded", "true");
  await expect(marks.nth(0)).toBeFocused();
  await expect.poll(() => shownMarks(reply)).toEqual(OPEN);
  await summary.focus();
  await page.keyboard.press("Space");
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await expect(summary).toBeFocused();
  await expect.poll(() => shownMarks(reply)).toEqual(NONE);
});

test("C9 each answer apart: one opened, the other closed; still open while the next answer is written; closed after a reload — the chips, #383's line and the sources as they were", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(90_000);
  await useAccount(page, MOM);
  await answered(page, baseURL!, ["/guide-web unlinked", "/guide-web"], "안내 문단 답마다");
  const [first, second] = [page.getByTestId("assistant").nth(0), page.getByTestId("assistant").nth(1)];
  const summary = (r: Locator) => r.getByTestId("citation-missing-warning");
  await expect(summary(first)).toHaveJSProperty("tagName", "BUTTON");
  await expect(summary(second)).toHaveJSProperty("tagName", "BUTTON");
  // What the toggle never touches: a ⚠️ chip (a number no citation stands for), #383's line right under the summary
  // line, and the sources' summary row.
  const steady = async () => {
    await expect(first.getByTestId("citation-marker").filter({ hasText: "5" })).toHaveText("5⚠️");
    await expect(first.getByTestId("citation-unlinked")).toHaveText("⚠️ 근거에 연결되지 않은 번호 1개: 5");
    await expect(first.getByTestId("citation-unlinked")).toBeVisible();
    await expect(first.getByTestId("citation-summary")).toHaveText("출처 4개 · 모두 확인됨");
    await expect(first.getByTestId("citation-summary")).toBeVisible();
    const order = await first
      .getByTestId("source-note")
      .evaluate((box) =>
        ["citation-missing-warning", "citation-unlinked", "citation-summary"].map((id) =>
          [...box.querySelectorAll("[data-testid]")].findIndex((e) => e.getAttribute("data-testid") === id),
        ),
      );
    expect(order).toEqual([...order].sort((a, b) => a - b));
  };
  await steady();
  await press(summary(first), isMobile);
  await expect(summary(first)).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => shownMarks(first)).toEqual(OPEN);
  await steady();
  // The other answer stays closed.
  await expect(summary(second)).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => shownMarks(second)).toEqual(NONE);
  // While the next answer is written on the same screen, the open one stays open.
  await sendMessage(page, "/long 80");
  const third = page.getByTestId("assistant").nth(2);
  await expect(third).toHaveAttribute("data-status", "streaming");
  await expect(summary(first)).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => shownMarks(first)).toEqual(OPEN);
  await expect(third).toHaveAttribute("data-status", "complete", { timeout: 30_000 });
  await expect(summary(first)).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => shownMarks(first)).toEqual(OPEN);
  // A new screen starts closed.
  await page.reload();
  await expect(summary(first)).toHaveJSProperty("tagName", "BUTTON");
  await expect(summary(first)).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => shownMarks(first)).toEqual(NONE);
  await steady();
});

test.describe("the case with a file (the spec's own, C1)", () => {
  // The e2e server extracts uploads in the macOS sandbox only (see `file-citations.spec.ts`); elsewhere the web case
  // above runs the same units, and the server tests extract in process on every machine.
  test.skip(
    process.platform !== "darwin",
    "file extraction needs macOS sandbox-exec on a production-mode server; the web case covers the same units",
  );

  test("C1·C9 an upload read and four of its passages cited: the same five behind the closed summary line", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await useAccount(page, SON);
    const c = await newConversation(page.request, baseURL!, `안내 문단 파일 ${Date.now()}`);
    const up = await page.request.post(`/api/conversations/${c.id}/files`, {
      headers: {
        ...csrf(baseURL!),
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent("report.pdf"),
        "x-upload-id": crypto.randomUUID(),
      },
      data: REPORT,
    });
    expect(up.status()).toBe(201);
    const file = (await up.json()) as { id: string };
    await answered(page, baseURL!, ["/guide-file"], "", [file.id], c);
    const reply = page.getByTestId("assistant").last();
    await expect(reply.getByTestId("citation-summary")).toHaveText("출처 4개 · 모두 확인됨");
    await expectCase(page, reply, isMobile);
  });
});
