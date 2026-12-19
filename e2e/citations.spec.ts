import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  csrf,
  MOM,
  newConversation,
  newMember,
  openSources,
  signIn,
  SON,
  sourceStatuses,
  useAccount,
} from "./helpers.js";

/**
 * Citations (#25, PRD FR-5.1–5.5, 수용 기준 3): `[n]` markers (side by side ones one chip, #150), the source list
 * under the answer — folded behind its summary, failures always listed — with each citation's server-checked
 * status, the preview (hover on desktop, tap on mobile), the missing-citation warning, numbers carried over to a
 * follow-up (#150) and the research-mode toggle. The FakeRuntime `/cite <scenario>` command makes real `web_fetch` / `cite` calls
 * on the citation fixture pages (served in-process — no network); the check and the screen are the real ones.
 */

const PAGE_A = "https://fixture.agentlee.test/news/chips-a.html";
const SNIPPET =
  "산업통상자원부는 10일 10월 반도체 수출이 전년 같은 달보다 32% 늘어난 142억 달러로 집계됐다고 밝혔다.";
const OK = "원문 구절 확인";

async function ask(page: Page, text: string, timeout = 15_000) {
  const before = await page.getByTestId("source-note").count();
  const replies = await page.getByTestId("assistant").count();
  await page.getByLabel("메시지 입력").fill(text);
  await page.getByRole("button", { name: "보내기" }).click();
  // The reply runs to its end (allow for a busy machine: all specs run in parallel), then the note is there.
  await expect(page.getByTestId("assistant")).toHaveCount(replies + 1, { timeout });
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout });
  await expect(page.getByTestId("source-note")).toHaveCount(before + 1);
  return reply;
}

async function newChat(page: Page, text: string, timeout?: number) {
  await page.goto("/");
  const reply = await ask(page, text, timeout);
  await page.waitForURL(/\/c\/[^/]+$/);
  return { reply, id: page.url().split("/c/")[1]! };
}

test("verified citations: markers, the source list and the preview with 원문 열기", async ({
  page,
  isMobile,
}) => {
  await useAccount(page, MOM);
  const { reply } = await newChat(page, "/cite conflict");
  const markers = reply.getByTestId("citation-marker");
  await expect(markers).toHaveText(["1", "2", "3"]);
  for (const m of await markers.all()) await expect(m).toHaveAttribute("data-status", "verified");
  // Folded: the summary only (#150).
  await expect(reply.getByTestId("citation-summary")).toHaveText("출처 3개 · 모두 확인됨");
  const rows = reply.getByTestId("citation-source");
  await expect(rows).toHaveCount(0);
  await openSources(reply);
  await expect(rows).toHaveCount(3);
  // Title (the link to the original), site and date — no URL text, no "원문 구절 확인" in the list.
  const title = rows.nth(0).getByTestId("citation-link");
  await expect(title).toHaveText("10월 반도체 수출 32% 증가");
  await expect(title).toHaveAttribute("href", PAGE_A);
  await expect(rows.nth(0)).toContainText("가나다 신문 · 2026-11-10");
  await expect(rows.nth(0)).not.toContainText(PAGE_A);
  await expect(reply.getByTestId("source-note")).not.toContainText(OK);
  await expect(reply.getByTestId("citation-status")).toHaveCount(0);
  await expect(reply.getByTestId("citation-missing-warning")).toHaveCount(0);

  // Preview: hover on desktop, tap on mobile.
  const first = markers.nth(0);
  if (isMobile) await first.tap();
  else await first.hover();
  const preview = reply.getByTestId("citation-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText(OK);
  await expect(preview).toContainText(SNIPPET);
  const open = preview.getByRole("link", { name: /원문 열기/ });
  await expect(open).toHaveAttribute("href", PAGE_A);
  await expect(open).toHaveAttribute("target", "_blank");
  await expect(open).toHaveAttribute("rel", /noopener/);
  if (isMobile) {
    await first.tap();
    await expect(preview).toHaveCount(0);
  } else {
    await page.mouse.move(0, 0);
    await expect(preview).toHaveCount(0);
    // A click pins it; Esc closes.
    await first.click();
    await page.mouse.move(0, 0);
    await expect(reply.getByTestId("citation-preview")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(reply.getByTestId("citation-preview")).toHaveCount(0);
  }
});

test("failed citations are never shown as normal: ⚠️ in the marker, the list and the preview", async ({
  page,
  isMobile,
}) => {
  await useAccount(page, MOM);
  const { reply } = await newChat(page, "/cite insufficient");
  await expect(reply.getByTestId("citation-marker")).toHaveText(["1", "2⚠️", "3⚠️"]);
  // Folded, the failures still show: in the summary and as rows (#150, FR-5.2).
  await expect(reply.getByTestId("citation-summary")).toHaveText("출처 3개 · ⚠️ 확인 안 된 출처 2개");
  await expect(reply.getByTestId("citation-status")).toHaveText([
    "⚠️ 출처에서 이 내용을 찾지 못했어요",
    "⚠️ 출처를 가져오지 못했어요",
  ]);
  await expect(reply.locator('[data-testid="citation-source"][data-status="verified"]')).toHaveCount(0);
  await openSources(reply);
  await expect(reply.locator('[data-testid="citation-source"][data-status="verified"]')).toHaveCount(1);
  const failed = reply.getByTestId("citation-marker").nth(1);
  if (isMobile) await failed.tap();
  else await failed.hover();
  const preview = reply.getByTestId("citation-preview");
  await expect(preview).toContainText("⚠️ 출처에서 이 내용을 찾지 못했어요");
  await expect(preview).not.toContainText(OK);
  await expect(preview).toContainText("인용하려던 구절");
  // "출처가 충분하지 않아요." is not a claim: no missing-citation warning here.
  await expect(reply.getByTestId("citation-missing-warning")).toHaveCount(0);
  // #383 C1 (a)·C3 (b): a source that could not be read keeps its words — in its chip, its preview and its row; every
  // number here has a source, so no line for unlinked numbers.
  if (isMobile) await failed.tap();
  else await page.mouse.move(0, 0);
  await expect(preview).toHaveCount(0);
  const unread = reply.getByTestId("citation-marker").nth(2);
  await expect(unread).toHaveAttribute("aria-label", "출처 3: ⚠️ 출처를 가져오지 못했어요");
  if (isMobile) await unread.tap();
  else await unread.hover();
  await expect(preview).toContainText("⚠️ 출처를 가져오지 못했어요");
  await expect(reply.getByTestId("citation-unlinked")).toHaveCount(0);
});

test("paragraphs without a citation are marked in the answer, counted in one line (#202)", async ({
  page,
  isMobile,
}) => {
  await useAccount(page, MOM);
  const { reply } = await newChat(page, "/cite partial");
  await expect(reply.getByTestId("citation-missing-warning")).toHaveText(/^⚠️ 출처 표시 없는 문단 2개/);
  // #391: the marks show once the summary line is pressed.
  await openMarks(reply, isMobile);
  // Marked where they are (a paragraph, a list item) — the note does not repeat them.
  await expect(reply.getByTestId("citation-missing")).toHaveText([
    "업계는 내년에도 두 자릿수 증가를 예상해요.⚠️",
    "미국 수출 비중이 가장 컸어요⚠️",
  ]);
  await expect(reply.getByTestId("source-note")).not.toContainText("두 자릿수");
  // Its text starts where its neighbours' does (#261: the bar is in the gutter, not between marker and text).
  const md = reply.locator(".md");
  const x = (sel: string, text: string) => md.locator(sel, { hasText: text }).first().evaluate(firstGlyphX);
  expect(await x("p", "업계는 내년에도")).toBeCloseTo(await x("p", "10월 반도체 수출은"), 1);
  expect(await x("li", "미국 수출 비중이")).toBeCloseTo(await x("li", "증가의 배경은"), 1);
  for (const m of await reply.getByTestId("citation-missing").all())
    await expect(gutterBars(m)).resolves.toEqual({ beforeText: true, outsideMarker: true, visible: true });
});

/** In the page: where the first letter of `el`'s text starts on screen (its Range rect). Self-contained. */
function firstGlyphX(el: Element): number {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    const i = t.data.search(/\S/);
    if (i < 0) continue;
    const r = document.createRange();
    r.setStart(t, i);
    r.setEnd(t, i + 1);
    return r.getBoundingClientRect().left;
  }
  return NaN;
}

/**
 * A marked element's bar (#261): left of its text, left of a list item's marker glyph (the marker's width measured
 * by drawing it inside for a moment: the text moves right by exactly that much), and within the conversation's
 * scroller (never cut off).
 */
const gutterBars = (mark: Locator) =>
  mark.evaluate((e) => {
    const box = e.getBoundingClientRect();
    const left = box.left + parseFloat(getComputedStyle(e, "::before").left);
    const right = left + parseFloat(getComputedStyle(e, "::before").width);
    const textX = () => {
      const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = n as Text;
        const i = t.data.search(/\S/);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(t, i);
        r.setEnd(t, i + 1);
        return r.getBoundingClientRect().left;
      }
      return NaN;
    };
    let markerLeft = Infinity;
    if (e.tagName === "LI") {
      const outside = textX();
      (e as HTMLElement).style.listStylePosition = "inside";
      const inside = textX();
      (e as HTMLElement).style.listStylePosition = "";
      markerLeft = outside - (inside - outside);
    }
    const scroller = e.closest(".thread, .page") ?? document.documentElement;
    return {
      beforeText: right <= box.left - 4,
      outsideMarker: right <= markerLeft - 1,
      visible: left >= scroller.getBoundingClientRect().left,
    };
  });

test("#261: on a phone, a flagged item's bar stays outside its marker — 100., a nested item, years; a resumed 3. keeps its place", async ({
  page,
  isMobile,
}) => {
  await useAccount(page, MOM);
  await page.setViewportSize({ width: 390, height: 844 });
  const { reply } = await newChat(page, "/cite lists");
  await openMarks(reply, isMobile);
  const marks = reply.getByTestId("citation-missing");
  await expect(marks).toHaveText([
    "업계는 내년에도 두 자릿수 증가를 예상해요⚠️",
    "미국 수출 비중이 가장 컸어요⚠️",
    "올해도 증가가 이어질 것으로 예상돼요⚠️",
  ]);
  await expect(reply.locator('.md ol[start="100"] > li')).toHaveCount(2);
  await expect(reply.locator('.md ol[start="2025"] > li')).toHaveCount(2);
  for (const m of await marks.all()) {
    await expect(m).toHaveJSProperty("tagName", "LI");
    await expect(gutterBars(m)).resolves.toEqual({ beforeText: true, outsideMarker: true, visible: true });
  }
  const md = reply.locator(".md");
  const li = (text: string) =>
    text === "2025"
      ? md.locator('ol[start="2025"] > li').first()
      : md.locator("li", { hasText: text }).first();
  const x = (text: string) => li(text).evaluate(firstGlyphX);
  // A flagged item's text starts where its neighbour's does; the widest markers ("100.", "2025.") are not cut off.
  expect(await x("업계는 내년에도")).toBeCloseTo(await x("메모리 가격 회복이"), 1);
  expect(await x("올해도 증가가")).toBeCloseTo(await x("2025"), 1);
  for (const text of ["메모리 가격 회복이", "2025"])
    expect(
      await li(text).evaluate((li) => {
        const start = () => {
          const r = document.createRange();
          r.selectNodeContents(li);
          return r.getClientRects()[0]!.left;
        };
        const outside = start();
        (li as HTMLElement).style.listStylePosition = "inside";
        const width = start() - outside;
        (li as HTMLElement).style.listStylePosition = "";
        return outside - width >= li.closest(".thread")!.getBoundingClientRect().left;
      }),
      text,
    ).toBe(true);
  // A list resumed at "3." (one digit) keeps a short list's indent, as before #261 (22px)…
  const mdLeft = await md.evaluate((e) => e.getBoundingClientRect().left);
  expect((await x("생산량")) - mdLeft).toBeCloseTo(22, 0);
  // Each citation preview, opened, stays inside the conversation (#261 3차 재계획): a short item indented for
  // four-digit years, the resumed "3.", a marker at the end of a long line — no sideways scroll.
  for (const text of ["2025", "생산량", "메모리 가격 회복이"])
    await previewStaysInside(
      page,
      li(text).getByTestId("citation-marker"),
      page.locator(".thread"),
      isMobile,
    );
  // Opened in a wide table, it stays in view while the table scrolls sideways under it.
  await previewFollowsTableScroll(page, md, page.locator(".thread"));
  // On the desktop a preview that fits opens where it always did: at its marker.
  if (!isMobile) {
    await page.setViewportSize({ width: 1280, height: 800 });
    const chip = li("메모리 가격 회복이").getByTestId("citation-marker");
    await chip.click();
    const at = await page.getByTestId("citation-preview").evaluate((p) => ({
      fromAnchor: Math.round(p.getBoundingClientRect().left - p.parentElement!.getBoundingClientRect().left),
      moved: p.style.left,
    }));
    expect(at).toEqual({ fromAnchor: 0, moved: "" });
    await page.keyboard.press("Escape");
  }
});

/**
 * Opens a marker's preview (tap on mobile, click on desktop) and checks it lies inside `area` — the conversation
 * or the share page — which does not scroll sideways; closes it again with Esc.
 */
async function previewStaysInside(page: Page, chip: Locator, area: Locator, isMobile: boolean) {
  if (isMobile) await chip.tap();
  else await chip.click();
  const preview = page.getByTestId("citation-preview");
  await expect(preview).toBeVisible();
  const fit = await area.evaluate(
    (a, p) => {
      const box = a.getBoundingClientRect();
      const left = box.left + a.clientLeft;
      const r = (p as Element).getBoundingClientRect();
      return {
        inside: r.left >= left - 0.5 && r.right <= left + a.clientWidth + 0.5,
        sideways: a.scrollWidth - a.clientWidth,
      };
    },
    await preview.elementHandle(),
  );
  expect(fit).toEqual({ inside: true, sideways: 0 });
  await page.keyboard.press("Escape");
  if (!isMobile) await page.mouse.move(0, 0);
  await expect(preview).toHaveCount(0);
}

/**
 * A citation in the wide table, opened by keyboard (focus, Enter); the table then scrolled sideways under it — as
 * the arrow keys do, by a set distance (their smooth scroll ends where it likes) — while its marker stays in view
 * (4차 리뷰): the preview's edges stay inside what can be seen (the table's wrapper within `area`) and its "원문
 * 열기" is what a tap at its centre reaches.
 */
async function previewFollowsTableScroll(page: Page, md: Locator, area: Locator) {
  const wrap = md.locator(".tablewrap").filter({ hasText: "가격 회복" });
  const chip = wrap.getByTestId("citation-marker").first();
  await chip.focus();
  await page.keyboard.press("Enter");
  const preview = page.getByTestId("citation-preview");
  await expect(preview).toBeVisible();
  // Scrolled sideways as far as keeps the marker in view (30px in): a real distance, measured.
  await wrap.evaluate(
    (w, c) => {
      const at = (c as Element).getBoundingClientRect().left - w.getBoundingClientRect().left;
      w.scrollLeft += at - 30;
    },
    await chip.elementHandle(),
  );
  expect(await wrap.evaluate((w) => w.scrollLeft)).toBeGreaterThanOrEqual(120);
  // The conversation (or share page) scrolled down to the preview's link, as a person does — vertically only, so
  // the table keeps its sideways scroll (the window too, where the page itself scrolls).
  await area.evaluate(
    (a, l) => {
      const mid = () => {
        const r = (l as Element).getBoundingClientRect();
        return (r.top + r.bottom) / 2;
      };
      const box = a.getBoundingClientRect();
      a.scrollTop += mid() - (box.top + box.bottom) / 2;
      window.scrollBy(0, mid() - window.innerHeight / 2);
    },
    await preview.getByRole("link", { name: /원문 열기/ }).elementHandle(),
  );
  const state = async () =>
    area.evaluate(
      (a, [w, c, p]) => {
        const seen = (el: Element) => {
          const r = el.getBoundingClientRect();
          return { left: r.left + el.clientLeft, right: r.left + el.clientLeft + el.clientWidth };
        };
        const wa = seen(w as Element);
        const aa = seen(a);
        const left = Math.max(wa.left, aa.left, 0);
        const right = Math.min(wa.right, aa.right, document.documentElement.clientWidth);
        const chipBox = (c as Element).getBoundingClientRect();
        const box = (p as Element).getBoundingClientRect();
        const link = [...(p as Element).querySelectorAll("a")].find((x) =>
          /원문 열기/.test(x.textContent ?? ""),
        );
        const lr = link?.getBoundingClientRect();
        const hit = lr && document.elementFromPoint((lr.left + lr.right) / 2, (lr.top + lr.bottom) / 2);
        return {
          tableScrolled: (w as Element).scrollLeft >= 120,
          chipVisible: chipBox.left >= left && chipBox.right <= right,
          inside: box.left >= left - 0.5 && box.right <= right + 0.5,
          linkClickable: !!link && hit?.closest("a") === link,
        };
      },
      [await wrap.elementHandle(), await chip.elementHandle(), await preview.elementHandle()] as const,
    );
  await expect
    .poll(state)
    .toEqual({ tableScrolled: true, chipVisible: true, inside: true, linkClickable: true });
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await wrap.evaluate((w) => (w.scrollLeft = 0));
}

test("#261: on a phone, the family share view keeps every citation preview inside its page", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const owner = await newMember(browser, baseURL!, "cite261-owner");
  const viewer = await newMember(browser, baseURL!, "cite261-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `출처 미리보기 공유 ${Date.now()}`);
  const sent = await page.request.post(`/api/conversations/${conv.id}/messages`, {
    data: { text: "/cite lists" },
    headers: csrf(baseURL!),
  });
  expect(sent.status()).toBe(201);
  const { run } = (await sent.json()) as { run: { id: string } };
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/api/runs/${run.id}`)).json()) as { endedAt: unknown }).endedAt,
      { timeout: 15_000 },
    )
    .not.toBeNull();
  const share = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const { id } = (await share.json()) as { id: string };
  const use = test.info().project.use;
  const ctx = await browser.newContext({
    baseURL: baseURL!,
    viewport: { width: 390, height: 844 },
    ...(use.userAgent ? { userAgent: use.userAgent } : {}),
    isMobile: use.isMobile ?? false,
    hasTouch: use.hasTouch ?? false,
  });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${id}`);
  const view = vpage.getByTestId("shared-view");
  const md = view.locator(".md").filter({ hasText: "이어지는 목록" });
  await expect(md.getByTestId("citation-missing")).toHaveCount(3);
  for (const item of [
    md.locator('ol[start="2025"] > li').first(),
    md.locator("li", { hasText: "생산량" }),
    md.locator("li", { hasText: "메모리 가격 회복이" }),
  ])
    await previewStaysInside(vpage, item.getByTestId("citation-marker"), view, isMobile);
  await previewFollowsTableScroll(vpage, md, view);
  await ctx.close();
});

/**
 * #391: the summary line pressed open (a button once the marks are drawn — plain text before: nowhere to move to yet),
 * unless it is open already. Opening moves to the first marked paragraph.
 */
async function openMarks(reply: Locator, isMobile: boolean) {
  const summary = reply.getByTestId("citation-missing-warning");
  await expect(summary).toHaveJSProperty("tagName", "BUTTON");
  if ((await summary.getAttribute("aria-expanded")) === "true") return;
  if (isMobile) await summary.tap();
  else await summary.click();
  await expect(summary).toHaveAttribute("aria-expanded", "true");
}

/**
 * The marked paragraphs of a reply and the summary line that moves to them (#202): opened (#391 — from closed, so the
 * move starts at the first), then "다음 ↓" one by one — round again after the last; each brought into view.
 */
async function jumpThrough(reply: Locator, isMobile: boolean) {
  const marks = reply.getByTestId("citation-missing");
  const summary = reply.getByTestId("citation-missing-warning");
  await expect(summary).toHaveJSProperty("tagName", "BUTTON");
  if ((await summary.getAttribute("aria-expanded")) === "true") {
    if (isMobile) await summary.tap();
    else await summary.click();
    await expect(summary).toHaveAttribute("aria-expanded", "false");
  }
  const n = await marks.count();
  await openMarks(reply, isMobile);
  await expect(marks.nth(0)).toBeFocused();
  await expect(marks.nth(0)).toBeInViewport();
  const next = reply.getByTestId("citation-missing-next");
  for (let i = 1; i <= n; i++) {
    if (isMobile) await next.tap();
    else await next.click();
    await expect(marks.nth(i % n)).toBeFocused();
    await expect(marks.nth(i % n)).toBeInViewport();
  }
}

test("#202 production shape: progress notes, a cited table, an opinion said so and the closing offer are not flagged", async ({
  page,
  isMobile,
}) => {
  await useAccount(page, MOM);
  const { reply } = await newChat(page, "/cite advice");
  await expect(reply.getByTestId("citation-marker")).toHaveText(["1", "2", "3", "1"]);
  const marks = reply.getByTestId("citation-missing");
  await expect(marks).toHaveText([
    "전망: 업계는 내년에도 두 자릿수 증가를 예상해요⚠️",
    "미국 수출 비중이 가장 컸어요.⚠️",
  ]);
  await expect(marks.nth(0)).toHaveJSProperty("tagName", "LI");
  await expect(marks.nth(1)).toHaveJSProperty("tagName", "P");
  await expect(reply.getByTestId("citation-missing-warning")).toHaveText(/^⚠️ 출처 표시 없는 문단 2개/);
  // Nothing of the answer is repeated in the note; the table is drawn as a table, never as markdown rows.
  const note = reply.getByTestId("source-note");
  await expect(note).not.toContainText("미국 수출");
  await expect(reply).not.toContainText("|---|");
  await expect(reply.locator("table")).toHaveCount(1);
  // Not flagged: the progress notes, the table, the opinion, the offer.
  for (const t of [
    "자료를 찾아 볼게요.",
    "이제 다음 자료를 확인하고 있어요.",
    "제 판단으로는",
    "원하시면 품목별로",
  ])
    await expect(reply.locator('[data-testid="citation-missing"]', { hasText: t })).toHaveCount(0);
  await expect(reply.getByText("원하시면 품목별로 더 자세히 정리해 드릴게요.")).toBeVisible();
  // #391: shown once the summary line is open.
  await openMarks(reply, isMobile);
  // The bar (#261: drawn in the gutter, `::before`) is 3px of the theme's warning colour, light and dark; the
  // paragraph itself has no inset shadow or extra padding any more.
  for (const el of [marks.nth(0), marks.nth(1)]) {
    const bar = await el.evaluate((e) => {
      const b = getComputedStyle(e, "::before");
      const own = getComputedStyle(e);
      return { content: b.content, width: b.width, position: b.position, shadow: own.boxShadow };
    });
    expect(bar).toEqual({ content: '""', width: "3px", position: "absolute", shadow: "none" });
  }
  // Its colour is the theme's `--warn` itself (as RGB), light and dark.
  const colours = () =>
    marks.nth(1).evaluate((el) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--warn)";
      el.append(probe);
      const warn = getComputedStyle(probe).color;
      probe.remove();
      return { bar: getComputedStyle(el, "::before").backgroundColor, warn };
    });
  await page.emulateMedia({ colorScheme: "light" });
  const light = await colours();
  expect(light.bar).toBe(light.warn);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(async () => (await colours()).warn).not.toBe(light.warn);
  const dark = await colours();
  expect(dark.bar).toBe(dark.warn);
  await page.emulateMedia({ colorScheme: "light" });
  // Not over the list's marker: the item's bar is left of its marker glyph.
  await expect(gutterBars(marks.nth(0))).resolves.toEqual({
    beforeText: true,
    outsideMarker: true,
    visible: true,
  });
  await expect(gutterBars(marks.nth(1))).resolves.toEqual({
    beforeText: true,
    outsideMarker: true,
    visible: true,
  });
  await jumpThrough(reply, isMobile);
});

test("#202: a shared view marks the same paragraphs and its summary line moves to them", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const owner = await newMember(browser, baseURL!, "cite202-owner");
  const viewer = await newMember(browser, baseURL!, "cite202-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `출처 표시 공유 ${Date.now()}`);
  const sent = await page.request.post(`/api/conversations/${conv.id}/messages`, {
    data: { text: "/cite partial" },
    headers: csrf(baseURL!),
  });
  expect(sent.status()).toBe(201);
  const { run } = (await sent.json()) as { run: { id: string } };
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/api/runs/${run.id}`)).json()) as { endedAt: unknown }).endedAt,
      {
        timeout: 15_000,
      },
    )
    .not.toBeNull();
  const share = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const { id } = (await share.json()) as { id: string };
  // The viewer on the same device as the project (desktop, or the phone).
  const use = test.info().project.use;
  const ctx = await browser.newContext({
    baseURL: baseURL!,
    ...(use.viewport ? { viewport: use.viewport } : {}),
    ...(use.userAgent ? { userAgent: use.userAgent } : {}),
    isMobile: use.isMobile ?? false,
    hasTouch: use.hasTouch ?? false,
  });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${id}`);
  const view = vpage.getByTestId("shared-view");
  await expect(view.getByTestId("citation-missing")).toHaveText([
    "업계는 내년에도 두 자릿수 증가를 예상해요.⚠️",
    "미국 수출 비중이 가장 컸어요⚠️",
  ]);
  await expect(view.getByTestId("citation-missing-warning")).toHaveText(/^⚠️ 출처 표시 없는 문단 2개/);
  // #391 (C6): the same summary line, closed at first — no ⚠️ shows until it is pressed.
  await expect(view.getByTestId("citation-missing-warning")).toHaveJSProperty("tagName", "BUTTON");
  await expect(view.getByTestId("citation-missing-warning")).toHaveAttribute("aria-expanded", "false");
  await expect(view.getByRole("img", { name: "출처 표시 없음" })).toHaveCount(0);
  await jumpThrough(view, isMobile);
  await expect(view.getByRole("img", { name: "출처 표시 없음" })).toHaveCount(2);
  await ctx.close();
});

/** #383: the words of a number no citation of the answer stands for, in its chip, preview and the one line. */
const UNLINKED = "⚠️ 근거에 연결되지 않은 번호";
const UNREAD = "출처를 가져오지 못했어요";

/** Opens a chip's preview (tap on a phone, hover on desktop) and returns it. */
async function previewOf(reply: Locator, marker: Locator, isMobile: boolean) {
  if (isMobile) await marker.tap();
  else await marker.hover();
  const preview = reply.getByTestId("citation-preview");
  await expect(preview).toBeVisible();
  return preview;
}

test("existing sources are reused in the same conversation; another conversation's or user's id is unknown", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  await useAccount(page, MOM);
  const { id } = await newChat(page, "/cite conflict");
  const reuse = await ask(page, "/cite reuse");
  await expect(reuse.getByTestId("citation-marker")).toHaveText(["1", "2", "3⚠️"]);
  // #383 C1 (b): [3] stands for no citation of this answer — not a source that failed to load: no row of its own, not
  // counted as a source, one line with its number; its chip and preview say so.
  await expect(reuse.getByTestId("citation-summary")).toHaveText("출처 2개 · 모두 확인됨");
  await expect(reuse.getByTestId("citation-unlinked")).toHaveText(`${UNLINKED} 1개: 3`);
  await expect.poll(() => sourceStatuses(reuse)).toEqual(["verified", "verified"]);
  await expect(reuse.getByTestId("citation-status")).toHaveCount(0);
  const third = reuse.getByTestId("citation-marker").nth(2);
  await expect(third).toHaveAttribute("aria-label", `출처 3: ${UNLINKED}`);
  await expect(await previewOf(reuse, third, isMobile)).toContainText(UNLINKED);
  await expect(reuse).not.toContainText(UNREAD);

  const list = await page.request.get(`/api/conversations/${id}/sources`);
  const sourceId = ((await list.json()) as { items: { id: string }[] }).items[0]!.id;
  // Same user, another conversation: the id is not this conversation's — nothing of that page shows.
  const other = await newChat(page, `/cite-id ${sourceId} ${SNIPPET}`);
  const chip = other.reply.getByTestId("citation-marker");
  await expect(chip).toHaveText(["1⚠️"]);
  await expect(chip).toHaveAttribute("aria-label", `출처 1: ${UNLINKED}`);
  await expect(other.reply.getByTestId("citation-unlinked")).toHaveText(`${UNLINKED} 1개: 1`);
  await expect(other.reply.getByTestId("citation-source")).toHaveCount(0);
  await expect(other.reply.getByTestId("citation-summary")).toHaveCount(0);
  const otherPreview = await previewOf(other.reply, chip, isMobile);
  await expect(otherPreview).toContainText(UNLINKED);
  // Nothing of that page — not in the words, and no link at all (its address would be a link's href: 원문 열기).
  for (const shown of [other.reply.getByTestId("source-note"), otherPreview]) {
    await expect(shown.locator("a[href]")).toHaveCount(0);
    for (const v of [PAGE_A, "10월 반도체 수출 32% 증가", "가나다 신문"])
      await expect(shown).not.toContainText(v);
  }
  await expect(other.reply).not.toContainText(UNREAD);

  // Another user.
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const son = await ctx.newPage();
  await useAccount(son, SON);
  const theirs = await newChat(son, `/cite-id ${sourceId} ${SNIPPET}`);
  await expect(theirs.reply.getByTestId("citation-unlinked")).toHaveText(`${UNLINKED} 1개: 1`);
  await expect(theirs.reply.getByTestId("citation-source")).toHaveCount(0);
  await expect(theirs.reply.getByTestId("citation-summary")).toHaveCount(0);
  await expect(theirs.reply.getByTestId("source-note").locator("a[href]")).toHaveCount(0);
  await expect(theirs.reply).not.toContainText(UNREAD);
  await ctx.close();
});

test(
  "thirty sources (#150): one chip per marker group, the list folded, the failing source shown while folded",
  { tag: "@heavy" },
  async ({ page, isMobile }, testInfo) => {
    test.setTimeout(90_000);
    await useAccount(page, MOM);
    // The thirty pages first, then the answer citing them (two light runs instead of one with sixty tool calls).
    // Each step waits for its run to finish, whatever the machine (the test budget is 90 s).
    await newChat(page, "/cite fetchmany", 40_000);
    const reply = await ask(page, "/cite many", 40_000);
    // Ten paragraphs of `[a][b][c]`: ten chips of three numbers, each its own button.
    const chips = reply.getByTestId("citation-chip");
    await expect(chips).toHaveCount(10);
    await expect(chips.nth(0).getByTestId("citation-marker")).toHaveText(["1", "2", "3"]);
    await expect(chips.nth(0)).toHaveAttribute("aria-label", "출처 1, 2, 3");
    await expect(chips.nth(0).getByTestId("citation-marker").nth(1)).toHaveAttribute(
      "aria-label",
      `출처 2: ${OK}`,
    );
    await expect(chips.nth(2).getByTestId("citation-marker")).toHaveText(["7⚠️", "8", "9"]);
    await expect(reply.getByTestId("citation-marker")).toHaveCount(30);

    // Folded: the summary and the one failing row — never hidden.
    const toggle = reply.getByTestId("citation-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(reply.getByTestId("citation-summary")).toHaveText("출처 30개 · ⚠️ 확인 안 된 출처 1개");
    const rows = reply.getByTestId("citation-source");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("data-status", "snippet_not_found");
    await expect(rows.first()).toContainText("지표 7번 동향");
    await expect(rows.first().getByTestId("citation-status")).toHaveText(
      "⚠️ 출처에서 이 내용을 찾지 못했어요",
    );
    await reply.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("citations-folded.png"), fullPage: true });

    // A number in a chip opens its own preview and link while the list is folded.
    const second = chips.nth(1).getByTestId("citation-marker").nth(2);
    if (isMobile) await second.tap();
    else await second.click();
    const preview = reply.getByTestId("citation-preview");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("지표 6번 동향");
    await expect(preview.getByRole("link", { name: /원문 열기/ })).toHaveAttribute(
      "href",
      "https://fixture.agentlee.test/news/many-6.html",
    );
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);

    // Unfolded: all thirty, in order, title·site·date only.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(rows).toHaveCount(30);
    await expect(rows.nth(5).getByTestId("citation-link")).toHaveText("지표 6번 동향");
    await expect(rows.nth(5)).toContainText("뉴스6 일보 · 2026-11-07");
    await expect(rows.nth(5)).not.toContainText("https://");
    await expect(reply.getByTestId("citation-status")).toHaveCount(1);
    await page.screenshot({ path: testInfo.outputPath("citations-open.png"), fullPage: true });
    // Folded again: the failure is still there.
    await toggle.click();
    await expect(rows).toHaveCount(1);
  },
);

test("a follow-up that reuses the previous answer's numbers shows them verified, not ⚠️ (#150)", async ({
  page,
}) => {
  await useAccount(page, MOM);
  await newChat(page, "/cite conflict");
  const recap = await ask(page, "/cite recap");
  // [1][3] one chip; [9] was never a number of the previous answer.
  await expect(recap.getByTestId("citation-marker")).toHaveText(["1", "3", "2", "9⚠️"]);
  await expect(recap.getByTestId("citation-chip").first().getByTestId("citation-marker")).toHaveText([
    "1",
    "3",
  ]);
  // #383 C6 (a): the carried numbers are the sources; [9] stands for nothing — its one line, not a source.
  await expect(recap.getByTestId("citation-summary")).toHaveText("출처 3개 · 모두 확인됨");
  await expect(recap.getByTestId("citation-unlinked")).toHaveText("⚠️ 근거에 연결되지 않은 번호 1개: 9");
  await expect.poll(() => sourceStatuses(recap)).toEqual(["verified", "verified", "verified"]);
  await expect(recap.getByTestId("citation-source").nth(0).getByTestId("citation-link")).toHaveAttribute(
    "href",
    PAGE_A,
  );
});

/** `uncited` (#383): its markers in order — eleven numbers, `[1]` written twice, none standing for a citation. */
const UNCITED_CHIPS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "1", "11"].map((n) => `${n}⚠️`);
const UNCITED_LINE = `${UNLINKED} 11개: 1·2·3·4·5·6·7·8·9·10·11`;

test("#383: pages read and numbers written without a citation — every chip ⚠️, one line with the numbers, no rows", async ({
  page,
  isMobile,
}) => {
  await useAccount(page, MOM);
  const { reply } = await newChat(page, "/cite uncited");
  const markers = reply.getByTestId("citation-marker");
  await expect(markers).toHaveText(UNCITED_CHIPS);
  // One line instead of a row each — shown without unfolding anything: no list, no summary row, no toggle.
  const line = reply.getByTestId("citation-unlinked");
  await expect(line).toHaveText(UNCITED_LINE);
  await expect(line).toBeVisible();
  await expect(reply.getByTestId("citation-source")).toHaveCount(0);
  await expect(reply.getByTestId("citation-summary")).toHaveCount(0);
  await expect(reply.getByTestId("citation-toggle")).toHaveCount(0);
  await expect(reply).not.toContainText(UNREAD);
  // A chip says the same in its label and its preview.
  const last = markers.nth(11);
  await expect(last).toHaveAttribute("aria-label", `출처 11: ${UNLINKED}`);
  await expect(await previewOf(reply, last, isMobile)).toContainText(UNLINKED);
});

test("#383: a family member's shared view of that answer shows the same line and chips", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  test.skip(isMobile, "one window size is enough (the shared view draws the same parts on a phone)");
  const owner = await newMember(browser, baseURL!, "cite383-owner");
  const viewer = await newMember(browser, baseURL!, "cite383-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `연결 안 된 번호 공유 ${Date.now()}`);
  const sent = await page.request.post(`/api/conversations/${conv.id}/messages`, {
    data: { text: "/cite uncited" },
    headers: csrf(baseURL!),
  });
  expect(sent.status()).toBe(201);
  const { run } = (await sent.json()) as { run: { id: string } };
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/api/runs/${run.id}`)).json()) as { endedAt: unknown }).endedAt,
      { timeout: 15_000 },
    )
    .not.toBeNull();
  const share = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const { id } = (await share.json()) as { id: string };
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${id}`);
  const view = vpage.getByTestId("shared-view");
  await expect(view.getByTestId("citation-unlinked")).toHaveText(UNCITED_LINE);
  await expect(view.getByTestId("citation-marker")).toHaveText(UNCITED_CHIPS);
  await expect(view.getByTestId("citation-source")).toHaveCount(0);
  await expect(view).not.toContainText(UNREAD);
  await ctx.close();
});

test("research mode is a per-conversation toggle kept by the server", async ({ page, baseURL }) => {
  await useAccount(page, MOM);
  const { id } = await newChat(page, "/cite partial");
  const toggle = page.getByTestId("research-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const conv = await page.request.get(`/api/conversations/${id}`, { headers: csrf(baseURL!) });
  expect(((await conv.json()) as { researchMode: boolean }).researchMode).toBe(true);
  await page.reload();
  await expect(page.getByTestId("research-toggle")).toHaveAttribute("aria-pressed", "true");
  // Another conversation is not affected.
  await newChat(page, "/cite partial");
  await expect(page.getByTestId("research-toggle")).toHaveAttribute("aria-pressed", "false");
});

test("an answer that used no source: no source box, its made-up [n] flagged ⚠️ with a notice (#185, review #190)", async ({
  page,
}) => {
  await useAccount(page, MOM);
  await page.goto("/");
  // The fake echoes the message: no tool, a sentence-end [1] and an array index.
  await page.getByLabel("메시지 입력").fill("최신 수출은 32% 증가했다[1]. 배열 a[2] 은 그대로예요");
  await page.getByRole("button", { name: "보내기" }).click();
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  await expect(reply).toContainText("최신 수출은 32% 증가했다");
  await expect(reply.getByTestId("source-note")).toHaveCount(0);
  await expect(reply.getByTestId("citation-unbacked")).toContainText("근거에 연결되지 않은 출처 표시");
  await expect(reply.getByTestId("citation-marker")).toHaveText(["1⚠️"]);
  await expect(reply).toContainText("a[2]");
  await expect(reply).not.toContainText(OK);
});
