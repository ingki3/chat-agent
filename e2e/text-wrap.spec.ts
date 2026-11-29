import crypto from "node:crypto";
import { expect, test, type APIRequestContext, type Locator } from "@playwright/test";
import { MOM, csrf, newConversation, newMember, sendMessage as send, signIn, useAccount } from "./helpers.js";

/**
 * Line breaking of an answer (#261): Korean breaks only at spaces (never "모으 / 실"), a run with no break at all (a
 * long URL, unspaced Korean, a code string) is cut only where it would overflow, an answer's table folds its cells
 * at words only ("371.8", "mini" each on one line; "Raon-1" at most right after its hyphen, an ordinary break
 * opportunity — CSS only, the markup unchanged) and scrolls sideways when it is too wide — in the chat,
 * the family share view, a markdown artifact in the app and its public link. Measured with the text's own line
 * boxes (Range rects), on a phone width of 390 CSS px and on the desktop. Answers come from the FakeRuntime's
 * `/mdecho` (the markdown as typed). Synthetic text only.
 */

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };

const KOREAN =
  "가계부를 한곳에 모으실 때는 은행과 카드 내역을 자동 조회할 수 있는 금융기관 연동 앱이나 스프레드시트 " +
  "양식을 쓰면 편해요. 매달 같은 날짜에 내역을 내려받아 정리하면 빠진 항목도 금방 찾을 수 있어요.";
const ITEMS = [
  "금융기관 앱에서 거래 내역을 자동 조회할 수 있게 미리 연결해 두세요.",
  "스프레드시트에 월별 탭을 만들어 모으실 때마다 같은 양식을 쓰세요.",
];
const URL_TEXT = `https://example.com/report/${"a1b2c3d4e5".repeat(12)}`;
const UNSPACED = "가나다라마바사아자차카타파하".repeat(6);
const TABLE = [
  "| 모델 | 점수 | 입력 | 지연(ms) | 출시 | 요금제 | 비고 |",
  "|---|---:|---|---:|---|---|---|",
  "| Raon-1 mini | 371.8 | 텍스트+이미지 | 1,284.5 | 2026-11 | 스탠더드 | 경량 모델 |",
  "| Raon-1 | 402.5 | 텍스트+이미지+음성 | 2,031.0 | 2026-09 | 프리미엄 | 기본 모델 |",
].join("\n");
/** Ordinary inline math, and an inline matrix wider than a phone's column (it scrolls inside itself). */
const MATH = "보통 수식 $x^2 + y_1$ 과 $\\frac{a}{b}$, 합 $\\sum_{i=1}^n i$ 끝";
const MATRIX =
  "행렬 $\\begin{pmatrix} 123456 & 234567 & 345678 & 456789 & 567890 & 678901 & 789012 & 890123 \\\\ " +
  "a & b & c & d & e & f & g & h \\end{pmatrix}$ 끝";
/** A link, a short inline math and a link on lines of their own (hard breaks): each link keeps its whole hit area. */
const LINKS = [
  "[위쪽 링크 위쪽 링크 위쪽 링크](https://example.com/up)\\",
  "$x^2 + \\frac{a}{b}$ 짧은 수식\\",
  "[아래쪽 링크 아래쪽 링크 아래쪽 링크](https://example.com/down)",
].join("\n");
/** A long identifier in a table cell: scrolls with its table on screen, printed whole (to its `END`). */
const PRINT_ID = `ID_${"segment_".repeat(10)}END`;
const ID_TABLE = ["| 항목 | 값 |", "|---|---|", `| 식별자 | ${PRINT_ID} |`].join("\n");
const ANSWER = [
  KOREAN,
  "",
  ...ITEMS.map((t) => `- ${t}`),
  "",
  URL_TEXT,
  "",
  UNSPACED,
  "",
  TABLE,
  "",
  MATH,
  "",
  MATRIX,
  "",
  LINKS,
  "",
  ID_TABLE,
].join("\n");
/** A long code string: wrapped in a paragraph, kept on one line (the table scrolls) in a cell. */
const CODE = `averyLongIdentifier_${"without_breaks_".repeat(5)}0123456789`;
const DOC = [
  ANSWER,
  "",
  `코드 \`${CODE}\` 예시`,
  "",
  "| 이름 | 코드 |",
  "|---|---|",
  `| 예시 | \`${CODE}\` |`,
].join("\n");

/**
 * In the page: how many line boxes each text of `texts` (its first occurrence in `el`'s text) takes, -1 when absent.
 * Self-contained (it runs in the page).
 */
function lineCounts(el: Element, texts: string[]): number[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  const all = nodes.map((n) => n.data).join("");
  const at = (i: number): [Text, number] => {
    let k = i;
    for (const n of nodes) {
      if (k <= n.data.length) return [n, k];
      k -= n.data.length;
    }
    return [nodes[nodes.length - 1]!, nodes[nodes.length - 1]!.data.length];
  };
  return texts.map((t) => {
    const i = all.indexOf(t);
    if (i < 0) return -1;
    const r = document.createRange();
    r.setStart(...at(i));
    r.setEnd(...at(i + t.length));
    const tops: number[] = [];
    for (const rect of r.getClientRects())
      if (rect.width > 0 && !tops.some((y) => Math.abs(y - rect.top) < 4)) tops.push(rect.top);
    return tops.length;
  });
}

/**
 * In the page: where each occurrence of each text of `texts` in `el` moves to the next line, as "before/after" of
 * that text ("Raon-/1"); none when it stays on one line. Self-contained.
 */
function cutsIn(el: Element, texts: string[]): string[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  const all = nodes.map((n) => n.data).join("");
  const at = (i: number): [Text, number] => {
    let k = i;
    for (const n of nodes) {
      if (k < n.data.length) return [n, k];
      k -= n.data.length;
    }
    throw new Error("out of range");
  };
  const top = (i: number) => {
    const [n, k] = at(i);
    const r = document.createRange();
    r.setStart(n, k);
    r.setEnd(n, k + 1);
    return [...r.getClientRects()].find((x) => x.width > 0)?.top ?? NaN;
  };
  const cuts: string[] = [];
  for (const t of texts) {
    let found = 0;
    for (let i = all.indexOf(t); i >= 0; i = all.indexOf(t, i + 1)) {
      found++;
      for (let j = 1; j < t.length; j++)
        if (Math.abs(top(i + j) - top(i + j - 1)) > 4) cuts.push(`${t.slice(0, j)}/${t.slice(j)}`);
    }
    if (!found) cuts.push(`missing:${t}`);
  }
  return cuts;
}

/**
 * In the page: every place where `el`'s text moves to the next line between two letters or digits — a word cut in
 * the middle ("모으 / 실"). A break at a space or next to punctuation ("텍스트 / +이미지") is a word boundary; a
 * number or name with punctuation inside ("371.8", "Raon-1") is measured with `lineCounts` / `cutsIn`.
 * Self-contained.
 */
function midWordBreaks(el: Element): string[] {
  const chars: { ch: string; top: number }[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const r = document.createRange();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    for (let i = 0; i < t.data.length; i++) {
      r.setStart(t, i);
      r.setEnd(t, i + 1);
      const rect = [...r.getClientRects()].find((x) => x.width > 0);
      chars.push({ ch: t.data[i]!, top: rect ? rect.top : NaN });
    }
  }
  const cuts: string[] = [];
  for (let i = 1; i < chars.length; i++) {
    const a = chars[i - 1]!;
    const b = chars[i]!;
    if (!/[\p{L}\p{N}]/u.test(a.ch) || !/[\p{L}\p{N}]/u.test(b.ch)) continue;
    if (Number.isNaN(a.top) || Number.isNaN(b.top)) continue;
    if (Math.abs(a.top - b.top) > 4) cuts.push(`${a.ch}/${b.ch}`);
  }
  return cuts;
}

/** In the page: each line box of `el`'s text inside `box` (left and right, with half a pixel of rounding). */
function linesInside(el: Element, box: Element): { lines: number; outside: number } {
  const r = document.createRange();
  r.selectNodeContents(el);
  const b = box.getBoundingClientRect();
  const rects = [...r.getClientRects()].filter((x) => x.width > 0);
  const tops: number[] = [];
  for (const x of rects) if (!tops.some((y) => Math.abs(y - x.top) < 4)) tops.push(x.top);
  return {
    lines: tops.length,
    outside: rects.filter((x) => x.left < b.left - 0.5 || x.right > b.right + 0.5).length,
  };
}

/** `Raon-1`, `2026-11`, `2026-09` in `el`: on one line, or cut right after the hyphen only. */
async function expectHyphenCutsOnly(el: Locator) {
  const cuts = await el.evaluate(cutsIn, ["Raon-1", "2026-11", "2026-09"]);
  expect(cuts.filter((c) => !/^[^/]*-\/[^/]+$/.test(c))).toEqual([]);
}

/**
 * In the page: each inline math of `md` (`sel`: the app's `.katex`, the server's `.math-inline`) — wider than its
 * box (it scrolls), inside the answer, clipped (taller than its box), and how far it moved against the letter
 * before it compared with plain inline layout (the #261 rule switched off on it for a moment). Self-contained.
 */
function inlineMath(md: Element, sel: string) {
  const box = md.getBoundingClientRect();
  return [...md.querySelectorAll(sel)].map((el) => {
    const e = el as HTMLElement;
    // What is drawn: KaTeX's HTML in the app (its MathML copy is hidden), the MathML on the server's page.
    const inner = e.querySelector(".katex-html") ?? e.querySelector("math") ?? e;
    const r = e.getBoundingClientRect();
    // Against the letter just before it on its line: the whole line may move (a taller line box), never the math
    // on it.
    const prev = e.previousSibling as Text | null;
    const glyph = document.createRange();
    const k = prev?.data.trimEnd().length ?? 0;
    if (prev && k) {
      glyph.setStart(prev, k - 1);
      glyph.setEnd(prev, k);
    }
    const offset = () => inner.getBoundingClientRect().bottom - glyph.getBoundingClientRect().bottom;
    const before = offset();
    const plain: [string, string][] = [
      ["display", "inline"],
      ["overflow", "visible"],
      ["padding", "0"],
      ["margin", "0"],
    ];
    for (const [k, v] of plain) e.style.setProperty(k, v, "important");
    const after = offset();
    for (const [k] of plain) e.style.removeProperty(k);
    return {
      text: (e.textContent ?? "").slice(0, 12),
      matrix: (e.textContent ?? "").includes("123456"),
      wide: e.scrollWidth > e.clientWidth + 1,
      inside: r.left >= box.left - 0.5 && r.right <= box.right + 0.5,
      clipped: e.scrollHeight > e.clientHeight + 1,
      shift: Math.abs(before - after),
    };
  });
}

/** Inline math at the current width: inside the answer, never clipped, on the baseline; on a phone the matrix scrolls. */
async function checkMath(md: Locator, sel: string, phone: boolean) {
  const all = await md.evaluate(inlineMath, sel);
  expect(all).toHaveLength(5);
  for (const m of all) {
    expect(m.inside, m.text).toBe(true);
    expect(m.clipped, m.text).toBe(false);
  }
  // The ordinary ones: no scrollbar, on the baseline plain inline layout gives it (within the pixel an atomic
  // inline is snapped to; a scroll container on its bottom edge would be ~6px off).
  const ordinary = all.filter((m) => !m.matrix);
  expect(ordinary).toHaveLength(4);
  for (const m of ordinary) {
    expect(m.wide, m.text).toBe(false);
    expect(m.shift, m.text).toBeLessThanOrEqual(1);
  }
  expect(all.find((m) => m.matrix)!.wide).toBe(phone);
  // The links on the lines above and below a short math keep all of their hit area (its box never covers them).
  const p = md.locator("p", { hasText: "짧은 수식" });
  await p.scrollIntoViewIfNeeded();
  expect(await p.evaluate(linkHits)).toEqual({ links: 2, missed: [] });
}

/**
 * In the page: points across each link of `p` (top, middle and bottom edge, where it is level with the math) —
 * those `elementFromPoint` does not give to the link. Self-contained.
 */
function linkHits(p: Element): { links: number; missed: string[] } {
  const math = p.querySelector(".katex, .math-inline")!.getBoundingClientRect();
  const links = [...p.querySelectorAll("a")];
  const missed: string[] = [];
  for (const a of links)
    for (const r of a.getClientRects()) {
      const from = Math.max(r.left, math.left) + 1;
      const to = Math.min(r.right, math.right) - 1;
      for (let x = from; x <= to; x += 4)
        for (const y of [r.top + 0.5, (r.top + r.bottom) / 2, r.bottom - 0.5]) {
          const hit = document.elementFromPoint(x, y);
          if (hit?.closest("a") !== a)
            missed.push(`${a.textContent?.slice(0, 5)}@${Math.round(x)},${Math.round(y)}`);
        }
    }
  return { links: links.length, missed: missed.slice(0, 5) };
}

/** In print (no scrolling there): the long identifier's cell folds, its `END` inside the table's box. */
function printedWhole(wrap: Element, end: string): { fits: boolean; endInside: boolean } {
  const walker = document.createTreeWalker(wrap, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    const i = t.data.indexOf(end);
    if (i < 0) continue;
    const r = document.createRange();
    r.setStart(t, i);
    r.setEnd(t, i + end.length);
    const a = r.getBoundingClientRect();
    const b = wrap.getBoundingClientRect();
    return { fits: wrap.scrollWidth <= wrap.clientWidth, endInside: a.width > 0 && a.right <= b.right + 0.5 };
  }
  return { fits: false, endInside: false };
}

const noSideOverflow = (el: Locator) => el.evaluate((e) => e.scrollWidth - e.clientWidth);

/** Scrolls `wrap` sideways and back: how far it went (0 when it cannot scroll). */
const sideScroll = (wrap: Locator) =>
  wrap.evaluate((e) => {
    e.scrollLeft = 120;
    const went = e.scrollLeft;
    e.scrollLeft = 0;
    return went;
  });

/** The answer's text checks, in a `.md` (chat or shared view) at the page's current width. */
async function checkAnswer(md: Locator, scroller: Locator, phone: boolean) {
  const para = md.locator("p", { hasText: "가계부를 한곳에" });
  // A real paragraph of several lines, no word cut in it, the words of the report each on one line.
  expect((await para.evaluate(lineCounts, [KOREAN]))[0]).toBeGreaterThan(1);
  expect(await para.evaluate(midWordBreaks)).toEqual([]);
  expect(await para.evaluate(lineCounts, ["모으실", "스프레드시트", "조회할", "금융기관"])).toEqual([
    1, 1, 1, 1,
  ]);
  for (const li of await md.locator("li").all()) expect(await li.evaluate(midWordBreaks)).toEqual([]);
  // A long URL and unspaced Korean: cut where they would overflow, every line inside the answer.
  for (const text of [URL_TEXT, UNSPACED]) {
    const p = md.locator("p", { hasText: text.slice(0, 20) });
    const { lines, outside } = await p.evaluate(linesInside, await md.elementHandle());
    expect(lines).toBeGreaterThan(1);
    expect(outside).toBe(0);
  }
  // The table: numbers and short English never split; too wide for a phone, it scrolls in its wrapper.
  const wrap = md.locator(".tablewrap").first();
  const whole = ["371.8", "mini", "402.5", "1,284.5", "텍스트", "이미지", "스탠더드"];
  expect(await wrap.evaluate(lineCounts, whole)).toEqual(whole.map(() => 1));
  // Hyphen-joined: a break, if any, only right after the hyphen — never "Rao/n-1" or "202/6-11".
  await expectHyphenCutsOnly(wrap);
  for (const cell of await wrap.locator("td, th").all())
    expect(await cell.evaluate(midWordBreaks)).toEqual([]);
  if (phone) expect(await sideScroll(wrap)).toBeGreaterThan(0);
  await checkMath(md, ":not(.katex-display) > .katex", phone);
  // Never the page around it.
  expect(await noSideOverflow(scroller)).toBeLessThanOrEqual(0);
}

/** The sizes this project checks: the desktop project its own and a phone's; the phone project 390 CSS px. */
const sizes = (isMobile: boolean) => (isMobile ? [PHONE] : [DESKTOP, PHONE]);

test("an answer keeps Korean words whole, wraps long runs inside and scrolls a wide table (#261)", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await useAccount(page, MOM);
  const tag = crypto.randomUUID().slice(0, 8);
  const conv = await newConversation(page.request, baseURL!, `줄바꿈 ${tag}`);
  await page.goto(`/c/${conv.id}`);
  await send(page, `/mdecho\n${ANSWER}`);
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  await expect(reply.locator(".md table")).toHaveCount(2);
  for (const size of sizes(isMobile)) {
    await page.setViewportSize(size);
    await checkAnswer(reply.locator(".md"), page.locator(".thread"), size === PHONE);
  }
  // Printed (the browser's print, its PDF): the #261 rules are for the screen — the long cell folds as before and
  // prints whole, since a printed table cannot scroll.
  const idTable = reply.locator(".md .tablewrap").last();
  expect(await idTable.evaluate(printedWhole, "END")).toEqual({ fits: false, endInside: false });
  await page.emulateMedia({ media: "print" });
  expect(await idTable.evaluate(printedWhole, "END")).toEqual({ fits: true, endInside: true });
  expect(await reply.locator(".md").evaluate((e) => getComputedStyle(e).wordBreak)).not.toBe("keep-all");
  await page.emulateMedia({ media: "screen" });
});

test("the family share view: the same wrapping, the wide table scrolls inside the page (#261)", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const owner = await newMember(browser, baseURL!, "wrap261-owner");
  const viewer = await newMember(browser, baseURL!, "wrap261-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `줄바꿈 공유 ${Date.now()}`);
  await runText(page.request, baseURL!, conv.id, `/mdecho\n${ANSWER}`);
  const share = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const { id } = (await share.json()) as { id: string };
  const ctx = await browser.newContext({ baseURL: baseURL!, viewport: PHONE });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${id}`);
  const view = vpage.getByTestId("shared-view");
  const md = view.getByTestId("shared-message").locator(".md").last();
  await expect(md.locator("table")).toHaveCount(2);
  for (const size of sizes(isMobile)) {
    await vpage.setViewportSize(size);
    await checkAnswer(md, view, size === PHONE);
  }
  await ctx.close();
});

async function runText(request: APIRequestContext, baseURL: string, conversationId: string, text: string) {
  const r = await request.post(`/api/conversations/${conversationId}/messages`, {
    data: { text },
    headers: { ...csrf(baseURL), "Idempotency-Key": `e2e-${Date.now()}-${Math.random()}` },
  });
  expect(r.status()).toBe(201);
  const { run } = (await r.json()) as { run: { id: string } };
  await expect
    .poll(
      async () => ((await (await request.get(`/api/runs/${run.id}`)).json()) as { status: string }).status,
      { timeout: 15_000 },
    )
    .toBe("done");
}

/** A markdown artifact's checks (`.md` of the app's page or of the public frame): code wraps, a cell's does not. */
async function checkDoc(md: Locator, phone: boolean) {
  const para = md.locator("p", { hasText: "가계부를 한곳에" });
  expect((await para.evaluate(lineCounts, [KOREAN]))[0]).toBeGreaterThan(1);
  expect(await para.evaluate(midWordBreaks)).toEqual([]);
  expect(await para.evaluate(lineCounts, ["모으실", "스프레드시트", "조회할"])).toEqual([1, 1, 1]);
  const inPara = md.locator("p", { hasText: "예시" }).locator("code");
  const { lines, outside } = await inPara.evaluate(linesInside, await md.elementHandle());
  if (phone) expect(lines).toBeGreaterThan(1);
  expect(outside).toBe(0);
  const cell = md.locator("td code");
  expect(await cell.evaluate(lineCounts, [CODE])).toEqual([1]);
  const tables = md.locator("table");
  expect(await tables.first().evaluate(lineCounts, ["371.8", "mini"])).toEqual([1, 1]);
  await expectHyphenCutsOnly(tables.first());
}

test("a markdown artifact, in the app and by its public link: the same wrapping on screen; print unchanged (#261)", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  test.skip(isMobile, "the desktop project runs it at the desktop's width and at 390 CSS px");
  await useAccount(page, MOM);
  const tag = crypto.randomUUID().slice(0, 8);
  const conv = await newConversation(page.request, baseURL!, `줄바꿈 문서 ${tag}`);
  await runText(page.request, baseURL!, conv.id, `/artifact markdown 줄바꿈 ${tag}\n${DOC}`);
  const list = (await (await page.request.get(`/api/conversations/${conv.id}/artifacts`)).json()) as {
    items: { id: string }[];
  };
  const id = list.items[0]!.id;

  // In the app (the chat's renderer): the cell's code scrolls with its table, the paragraph's wraps.
  await page.goto(`/a/${id}`);
  const doc = page.getByTestId("artifact-text");
  const md = doc.locator(".md");
  await expect(md.locator("table")).toHaveCount(3);
  for (const size of [DESKTOP, PHONE]) {
    await page.setViewportSize(size);
    const phone = size === PHONE;
    await checkDoc(md, phone);
    await checkMath(md, ":not(.katex-display) > .katex", phone);
    if (phone)
      for (const wrap of await md.locator(".tablewrap").all())
        expect(await sideScroll(wrap)).toBeGreaterThan(0);
    expect(await noSideOverflow(doc)).toBeLessThanOrEqual(0);
    expect(await noSideOverflow(page.locator("html"))).toBeLessThanOrEqual(0);
  }

  // The public link: the server's page in its frame.
  const made = await page.request.post(`/api/artifacts/${id}/public-links`, {
    data: { version: 1, expiresInDays: 7 },
    headers: csrf(baseURL!),
  });
  expect(made.status()).toBe(201);
  const { path } = (await made.json()) as { path: string };
  const ctx = await browser.newContext({ baseURL: baseURL!, viewport: DESKTOP });
  const visitor = await ctx.newPage();
  await visitor.goto(path);
  const frame = visitor.frameLocator("[data-testid=public-frame]");
  const pmd = frame.locator("article.md");
  await expect(pmd.locator("table")).toHaveCount(3);
  for (const size of [DESKTOP, PHONE]) {
    await visitor.setViewportSize(size);
    const phone = size === PHONE;
    await checkDoc(pmd, phone);
    await checkMath(pmd, ".math-inline", phone);
    // A table is its own scroller there (`display:block`): it moves sideways, the page does not.
    if (phone)
      for (const t of await pmd.locator("table").all()) expect(await sideScroll(t)).toBeGreaterThan(0);
    expect(await noSideOverflow(frame.locator("html"))).toBeLessThanOrEqual(0);
  }
  // Print (and the PDF export): the cells as before.
  const cellWrap = () =>
    pmd
      .locator("td")
      .first()
      .evaluate((e) => getComputedStyle(e).overflowWrap);
  expect(await cellWrap()).toBe("break-word");
  await visitor.emulateMedia({ media: "print" });
  expect(await cellWrap()).toBe("anywhere");
  expect(await pmd.evaluate((e) => getComputedStyle(e).wordBreak)).not.toBe("keep-all");
  await ctx.close();
});
