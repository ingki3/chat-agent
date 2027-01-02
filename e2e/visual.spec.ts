import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { csrf, MOM, newConversation, newMember, sendMessage as send, signIn, useAccount } from "./helpers.js";

/**
 * Charts, cards and callouts in answers (#265). Answers come from the FakeRuntime's `/mdecho` (the markdown as typed;
 * `@@pause@@` waits, `@@tool@@` is a tool call there) and `/cite visual`; artifacts from `/artifact`. What a real model
 * writes is not tested here — only that what it writes is drawn, everywhere it should be and nowhere else.
 */

const fence = (lang: string, spec: unknown) => `\`\`\`${lang}\n${JSON.stringify(spec)}\n\`\`\``;

/** The chart colours of each theme (the shared palette; its unit test checks contrast) and the panel under them. */
const THEME = {
  light: { panel: "#ffffff", s0: "#2f6db5" },
  dark: { panel: "#262522", s0: "#4a8fe0" },
} as const;
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;

const BAR = {
  type: "bar",
  title: "월별 매출",
  labels: ["1월", "2월", "3월"],
  series: [{ name: "매출", values: [120, -20, null] }],
  unit: "억 원",
  source: "가나다 신문",
};
const CHARTS: Record<string, unknown> = {
  bar: BAR,
  hbar: {
    type: "hbar",
    title: "만족도",
    labels: ["배송 속도", "가격", "품질", "고객 응대"],
    series: [{ name: "점수", values: [4.6, 4.1, 4.4, -0.5] }],
    unit: "점",
  },
  stacked: {
    type: "stacked",
    title: "분기별 구성",
    labels: ["1분기", "2분기", "3분기"],
    series: [
      { name: "원자력", values: [30, 32, 31] },
      { name: "석탄", values: [35, 30, 28] },
      { name: "손실", values: [-5, -4, null] },
    ],
    unit: "%",
  },
  line: {
    type: "line",
    title: "기준금리",
    labels: ["2022", "2023", "2024", "2025"],
    series: [
      { name: "한국", values: [3.25, 3.5, null, 2.5] },
      { name: "미국", values: [4.5, 5.5, 4.5, 3.75] },
    ],
    unit: "%",
  },
  area: {
    type: "area",
    title: "일별 방문자",
    labels: Array.from({ length: 20 }, (_, i) => `11/${i + 1}`),
    series: [{ name: "방문자", values: Array.from({ length: 20 }, (_, i) => 12000 + ((i * 1700) % 7000)) }],
    unit: "명",
  },
  pie: {
    type: "pie",
    title: "지출 구성",
    labels: ["주거", "식비", "교통", "기타"],
    series: [{ name: "지출", values: [120, 80, 30, 15] }],
    unit: "만 원",
  },
  donut: {
    type: "donut",
    title: "포트폴리오",
    labels: ["국내 주식", "해외 주식", "채권"],
    series: [{ name: "평가액", values: [4200, 3100, 2000] }],
    unit: "만 원",
  },
  scatter: {
    type: "scatter",
    title: "광고비와 매출",
    xLabel: "광고비",
    yLabel: "매출",
    unit: "억 원",
    series: [
      {
        name: "회사",
        points: [
          { x: 1, y: 12, label: "가사" },
          { x: 2.5, y: 18 },
          { x: 4, y: 25, label: "나사" },
        ],
      },
    ],
  },
  combo: {
    type: "combo",
    title: "매출과 이익률",
    labels: ["2023", "2024", "2025"],
    series: [
      { name: "매출", values: [1350, 1500, 1720], mark: "bar" },
      { name: "이익률", values: [7.2, -1.5, 11.3], mark: "line", axis: "right" },
    ],
    unit: "억 원",
    unit2: "%",
  },
  waterfall: {
    type: "waterfall",
    title: "생활비가 달라진 까닭",
    labels: ["10월", "식비", "통신", "교통"],
    series: [{ name: "생활비", values: [234, 26.5, -3, 0] }],
    totalLabel: "11월",
    unit: "만 원",
    source: "가계부",
  },
  heatmap: {
    type: "heatmap",
    title: "요일별 걸음 수",
    labels: ["월", "화", "수"],
    series: [
      { name: "오전", values: [1200, null, 300] },
      { name: "오후", values: [0, 2500, 4200] },
    ],
    xLabel: "요일",
    yLabel: "시간대",
    unit: "보",
  },
  dumbbell: {
    type: "dumbbell",
    title: "지난달과 이번 달에 쓴 돈",
    labels: ["식비", "교육", "통신", "의료"],
    series: [
      { name: "10월", values: [92, 60, 18, null] },
      { name: "11월", values: [118.5, 60, 15, 21] },
    ],
    unit: "만 원",
  },
  stacked100: {
    type: "stacked100",
    title: "달마다 생활비의 구성",
    labels: ["10월", "11월", "12월", "1월"],
    series: [
      { name: "식비", values: [90, 120, 80, 0] },
      { name: "주거", values: [60, 60, null, 0] },
      { name: "교통", values: [30, 20, 25, 0] },
    ],
    unit: "만 원",
  },
};
/** As many rows and series as a 100% stacked bar may have (#765). */
const FULL_STACK = {
  type: "stacked100",
  title: "날마다 쓴 시간",
  labels: Array.from({ length: 30 }, (_, i) => `${i + 1}일`),
  series: Array.from({ length: 8 }, (_, k) => ({
    name: `일 ${k + 1}`,
    values: Array.from({ length: 30 }, (_, i) => 5 + ((i * 7 * (k + 1) + k * 11) % 40)),
  })),
  unit: "분",
};
const CARDS: Record<string, unknown> = {
  stats: {
    title: "핵심 수치",
    items: [
      { label: "매출", value: 1720, unit: "억 원", delta: "+14.7%", trend: "up", tone: "good" },
      { label: "이익률", value: "11.3", unit: "%", delta: "+1.5%p", trend: "up" },
      {
        label: "부채비율",
        value: 82,
        unit: "%",
        delta: "-3%p",
        trend: "down",
        tone: "good",
        note: "업계 평균 95%",
      },
    ],
  },
  steps: {
    title: "설치 순서",
    steps: [{ title: "앱 받기", detail: "스토어에서 검색해요" }, { title: "로그인" }, { title: "알림 켜기" }],
  },
  compare: {
    title: "요금제",
    columns: [
      { title: "기본", summary: "월 9,900원", pros: ["저렴해요"], cons: ["광고가 있어요"] },
      {
        title: "프리미엄",
        summary: "월 14,900원",
        pros: ["광고 없음", "오프라인 저장"],
        points: ["가족 6명"],
      },
    ],
  },
  timeline: {
    title: "연혁",
    events: [
      { date: "2024-03", title: "창업" },
      { date: "2025-01", title: "첫 제품", detail: "베타 1만 명" },
      { date: "2026-11", title: "해외 진출" },
    ],
  },
};
const CALLOUTS = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]
  .map((m) => `> [!${m}]\n> ${m} 상자의 내용이에요.`)
  .join("\n\n");
const EVERYTHING = [
  "모든 시각 요소예요.",
  ...Object.values(CHARTS).map((c) => fence("chart", c)),
  ...Object.entries(CARDS).map(([k, c]) => fence(k, c)),
  CALLOUTS,
  "> 그냥 인용문이에요.",
  "끝.",
].join("\n\n");

const lastAssistant = (page: Page) => page.getByTestId("assistant").last();

/** Fails the test on a CSP report, a dialog or a page error. */
function watchPage(page: Page) {
  const problems: string[] = [];
  page.on("dialog", (d) => {
    problems.push(`dialog: ${d.message()}`);
    void d.dismiss();
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) problems.push(`csp: ${m.text().slice(0, 200)}`);
  });
  return problems;
}

/** Posts a message through the API and waits for its run to end. */
async function runAndWait(request: APIRequestContext, baseURL: string, conversationId: string, text: string) {
  const r = await request.post(`/api/conversations/${conversationId}/messages`, {
    data: { text },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  const { run } = (await r.json()) as { run: { id: string } };
  await expect
    .poll(
      async () => ((await (await request.get(`/api/runs/${run.id}`)).json()) as { endedAt: unknown }).endedAt,
      {
        timeout: 20_000,
      },
    )
    .not.toBeNull();
}

/** A conversation of MOM's with one finished `/mdecho` reply, open in the page. */
async function answered(page: Page, baseURL: string, markdown: string) {
  await useAccount(page, MOM);
  const conv = await newConversation(page.request, baseURL, `시각 ${crypto.randomUUID().slice(0, 8)}`);
  await runAndWait(page.request, baseURL, conv.id, `/mdecho\n${markdown}`);
  await page.goto(`/c/${conv.id}`);
  const reply = lastAssistant(page);
  await expect(reply).toHaveAttribute("data-status", "complete");
  return { reply, conv };
}

/** `inner` lies within `outer`'s width (a pixel of rounding allowed). */
async function within(inner: Locator, outer: Locator, what: string) {
  const a = (await inner.boundingBox())!;
  const b = (await outer.boundingBox())!;
  expect(a.x, `${what}: left`).toBeGreaterThanOrEqual(b.x - 1);
  expect(a.x + a.width, `${what}: right`).toBeLessThanOrEqual(b.x + b.width + 1);
}

/** The colour of a PNG's pixel. A point outside the picture is an error — the canvas would read it as black. */
async function pngPixel(browser: Browser, png: Buffer, x: number, y: number) {
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage();
    return await p.evaluate(
      async ({ b64, x, y }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        if (x < 0 || y < 0 || x >= img.width || y >= img.height)
          throw new Error(`pixel (${x}, ${y}) is outside the ${img.width}x${img.height} picture`);
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const g = canvas.getContext("2d")!;
        g.drawImage(img, 0, 0);
        const [r, gr, b] = g.getImageData(x, y, 1, 1).data;
        return { rgb: `rgb(${r}, ${gr}, ${b})`, width: img.width, height: img.height };
      },
      { b64: png.toString("base64"), x, y },
    );
  } finally {
    await ctx.close();
  }
}

/**
 * The topmost filled run of a colour in a PNG (±16 per channel — a rendered page's colour management): from its first
 * pixel, how far it goes down and across. Null when the colour is not there.
 */
async function pngColumn(browser: Browser, png: Buffer, hex: string) {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  const want = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const r = await p.evaluate(
    async ({ b64, want }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const g = canvas.getContext("2d")!;
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, img.width, img.height).data;
      const is = (x: number, y: number) => {
        const i = (y * img.width + x) * 4;
        return [0, 1, 2].every((c) => Math.abs(d[i + c]! - want[c]!) <= 16);
      };
      for (let y = 0; y < img.height; y++)
        for (let x = 0; x < img.width; x++)
          if (is(x, y)) {
            // From a point a little inside the run: its height and width.
            let h = 0;
            while (y + h < img.height && is(x + 2, y + h)) h++;
            const mid = y + Math.floor(h / 2);
            let w = 0;
            while (x + w < img.width && is(x + w, mid)) w++;
            return { x, y, width: w, height: h };
          }
      return null;
    },
    { b64: png.toString("base64"), want },
  );
  await ctx.close();
  return r;
}

async function saved(page: Page, chart: Locator, which: "svg" | "png" | "csv") {
  const dl = page.waitForEvent("download");
  await chart.getByTestId(`chart-save-${which}`).click();
  const file = await dl;
  return { name: file.suggestedFilename(), bytes: fs.readFileSync((await file.path())!) };
}

test("every chart type, the four cards and five callouts: drawn in an answer, light and dark, inside the column", async ({
  page,
  baseURL,
}) => {
  const problems = watchPage(page);
  // Nothing is asked of anyone but this server while they are drawn (#412 C8).
  const outside: string[] = [];
  page.on("request", (r) => {
    if (/^(?:https?|wss?):/.test(r.url()) && new URL(r.url()).host !== new URL(baseURL!).host)
      outside.push(new URL(r.url()).host);
  });
  const { reply } = await answered(page, baseURL!, EVERYTHING);
  const drawn = reply.locator("[data-visual-state=drawn]");
  await expect(drawn).toHaveCount(Object.keys(CHARTS).length + Object.keys(CARDS).length);
  await expect(reply.locator("[data-visual-state=error]")).toHaveCount(0);
  for (const type of Object.keys(CHARTS)) {
    const chart = reply.locator(`[data-chart=${type}]`);
    await expect(chart.getByTestId("chart-svg"), type).toBeVisible();
    // Its accessible name says what it is.
    await expect(chart.getByTestId("chart-svg")).toHaveAttribute("aria-label", / 차트, /);
    await within(chart, reply, type);
  }
  for (const kind of Object.keys(CARDS)) await within(reply.locator(`[data-kind=${kind}]`), reply, kind);
  const callouts = reply.getByTestId("callout");
  await expect(callouts).toHaveCount(5);
  await expect(callouts.locator(".callout-title")).toHaveText(["참고", "팁", "중요", "주의", "경고"]);
  await expect(reply.locator("blockquote")).toHaveText("그냥 인용문이에요.");
  await expect(reply).not.toContainText("[!NOTE]");
  // The theme: the first bar in the series colour of each mode, the card on the panel colour.
  const bar = reply.locator("[data-chart=bar] [data-testid=chart-svg] path").first();
  for (const mode of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: mode });
    await expect(bar).toHaveAttribute("fill", THEME[mode].s0);
    await expect(reply.locator("[data-chart=bar]")).toHaveCSS("background-color", rgb(THEME[mode].panel));
  }
  // Nothing sticks out sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
  expect(outside).toEqual([]);
  expect(problems).toEqual([]);
});

test("at 390px: charts are laid out for the column, compare cards stack, nothing scrolls sideways", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { reply } = await answered(page, baseURL!, EVERYTHING);
  await expect(reply.locator("[data-visual-state=drawn]")).toHaveCount(
    Object.keys(CHARTS).length + Object.keys(CARDS).length,
  );
  for (const type of Object.keys(CHARTS)) {
    const chart = reply.locator(`[data-chart=${type}]`);
    await within(chart.getByTestId("chart-svg"), chart, `${type} svg`);
    await within(chart.locator(".vz-tools button").last(), chart, `${type} tools`);
  }
  const cols = reply.locator(".vz-col");
  const [a, b] = [(await cols.nth(0).boundingBox())!, (await cols.nth(1).boundingBox())!];
  expect(b.y).toBeGreaterThan(a.y + a.height - 1); // one under the other
  // Number cards too: the second under the first, not beside it (#265 review).
  const stats = reply.locator(".vz-stat");
  const [s1, s2] = [(await stats.nth(0).boundingBox())!, (await stats.nth(1).boundingBox())!];
  expect(s2.y).toBeGreaterThan(s1.y + s1.height - 1);
  expect(Math.abs(s2.x - s1.x)).toBeLessThan(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

/** The electric bus answer the shape was chosen with (#663): four numbers, one with a long note. */
const BUS = {
  title: "전기버스 시범 운행",
  items: [
    { label: "운행 거리", value: 21, unit: "만 km", note: "여섯 달 동안 12대" },
    {
      label: "1km당 연료비",
      value: 312,
      unit: "원",
      delta: "46% 적음",
      trend: "down",
      tone: "good",
      note: "경유 버스와 견줌. 전기 요금이 싼 밤에만 충전했을 때의 값이고, 낮에 충전하면 더 듭니다",
    },
    { label: "운행을 멈춘 고장", value: 9, unit: "건", note: "그중 7건이 충전기 문제" },
    { label: "승객 만족도", value: 4.3, unit: "점", note: "5점 만점" },
  ],
};
/** Every text as long as the format allows (`spec.ts`), with and without places to break. */
const LONGEST = {
  title: "가장 긴 글",
  items: [
    {
      label: "가".repeat(40),
      value: "9".repeat(24),
      unit: "원".repeat(20),
      delta: "8".repeat(24),
      trend: "up",
      note: "나".repeat(160),
    },
    {
      label: "W".repeat(40),
      value: "W".repeat(24),
      unit: "W".repeat(20),
      delta: "W".repeat(24),
      trend: "down",
      tone: "bad",
      note: "W".repeat(160),
    },
    { label: "긴 이름 ".repeat(8).trim(), value: "긴 값 ".repeat(6).trim(), unit: "km", trend: "flat" },
    { label: "짧음", value: "9".repeat(24), note: "긴 설명 ".repeat(32).trim() },
  ],
};
/** One to six numbers: the four pairs of with and without a change and a note, then two more. */
const COUNTS = Array.from({ length: 6 }, (_, n) => ({
  title: `값 ${n + 1}개`,
  items: [
    { label: "부스", value: 34, unit: "곳" },
    { label: "방문", value: 1280, unit: "명", delta: "+210명", trend: "up", note: "지난 장터보다" },
    { label: "기부", value: 103, unit: "만 원", note: "판매액의 4분의 1" },
    { label: "판매", value: 412, unit: "만 원", delta: "-3%", trend: "down", tone: "bad" },
    { label: "남은 물건", value: 58, unit: "점" },
    { label: "자원봉사", value: 20, unit: "명", trend: "flat" },
  ].slice(0, n + 1),
}));

/**
 * Number cards as thin rows (#663), measured in the page — the app's or the server's: one number a row, its name and
 * note at the left edge, its value and change at the right edge in at most 55%, the note across both without a change,
 * 560px at most, and no text outside the row or over another.
 */
async function thinRows(card: Locator, what: string) {
  const r = await card.evaluate((el) => {
    const grid = el.querySelector(".vz-stat-grid")!;
    const box = (b: DOMRect) => ({ l: b.left, r: b.right, t: b.top, b: b.bottom });
    return {
      // The whole card, its border and title too.
      width: el.getBoundingClientRect().width,
      overflow: el.scrollWidth - el.clientWidth,
      rows: [...grid.querySelectorAll(".vz-stat")].map((row) => ({
        ...box(row.getBoundingClientRect()),
        parts: Object.fromEntries(
          ["dt", ".vz-stat-value", ".vz-stat-delta", ".vz-stat-note"].flatMap((s) => {
            const part = row.querySelector(s);
            if (!part) return [];
            // The letters themselves, not the element's box.
            const range = document.createRange();
            range.selectNodeContents(part);
            return [[s, { ...box(range.getBoundingClientRect()), box: box(part.getBoundingClientRect()) }]];
          }),
        ),
      })),
    };
  });
  expect(r.width, `${what}: width`).toBeLessThanOrEqual(560.5);
  expect(r.overflow, `${what}: overflow`).toBeLessThanOrEqual(0);
  for (const [i, row] of r.rows.entries()) {
    const at = `${what}, row ${i + 1}`;
    const { dt, ".vz-stat-value": value, ".vz-stat-delta": delta, ".vz-stat-note": note } = row.parts;
    if (i) {
      expect(row.t, `${at}: under the one before`).toBeGreaterThanOrEqual(r.rows[i - 1]!.b - 0.5);
      expect(Math.abs(row.l - r.rows[0]!.l), `${at}: same left`).toBeLessThan(1);
      expect(Math.abs(row.r - r.rows[0]!.r), `${at}: same right`).toBeLessThan(1);
    }
    const near = (a: number, b: number, side: string) =>
      expect(Math.abs(a - b), `${at}: ${side}`).toBeLessThan(3);
    near(dt!.l, row.l, "name at the left");
    near(value!.r, row.r, "value at the right");
    if (delta) near(delta.r, row.r, "change at the right");
    if (note) near(note.l, row.l, "note at the left");
    // The first lines of the name and the value are beside each other; the second row is under both.
    expect(value!.t, `${at}: value beside the name`).toBeLessThan(dt!.b);
    for (const p of [delta, note])
      if (p) expect(p.t, `${at}: second row`).toBeGreaterThanOrEqual(Math.max(dt!.b, value!.b) - 4);
    for (const p of [value, delta])
      if (p) expect(p.box.r - p.box.l, `${at}: at most 55%`).toBeLessThanOrEqual((row.r - row.l) * 0.55 + 1);
    if (note && !delta) near(note.box.r, row.r, "note across both");
    const parts = Object.entries(row.parts);
    for (const [j, [name, p]] of parts.entries()) {
      expect(p.l, `${at}: ${name} inside`).toBeGreaterThanOrEqual(row.l - 1);
      expect(p.r, `${at}: ${name} inside`).toBeLessThanOrEqual(row.r + 1);
      expect(p.b, `${at}: ${name} inside`).toBeLessThanOrEqual(row.b + 1);
      for (const [other, q] of parts.slice(j + 1))
        // Side by side, or one under the other (the line boxes of two sizes may touch by a pixel or two).
        expect(
          p.r <= q.l + 1 || q.r <= p.l + 1 || p.b <= q.t + 4 || q.b <= p.t + 4,
          `${at}: ${name} and ${other} apart`,
        ).toBe(true);
    }
  }
  return r.rows.length;
}

test("number cards are thin rows: 1 to 6 numbers and the longest texts, 320, 390 and 900px, light and dark (#663)", async ({
  page,
  baseURL,
}) => {
  const all = [BUS, ...COUNTS, LONGEST, { title: undefined, items: COUNTS[2]!.items }];
  const { reply } = await answered(page, baseURL!, all.map((s) => fence("stats", s)).join("\n\n"));
  const cards = reply.locator(".vz-stats");
  await expect(cards).toHaveCount(all.length);
  for (const width of [320, 390, 900])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      for (const [i, s] of all.entries())
        expect(await thinRows(cards.nth(i), `${s.title} at ${width} ${colorScheme}`)).toBe(s.items.length);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      // 492px as cards, 281px in the sample the shape was chosen from.
      if (width === 390) expect((await cards.first().boundingBox())!.height).toBeLessThan(320);
    }
  // A mark at the corner of a card without a title (`Badge`): every row makes room for it, not the first alone.
  await cards.last().evaluate((el) => {
    const mark = document.createElement("span");
    mark.className = "vz-badge";
    mark.textContent = "⚠️";
    el.prepend(mark);
  });
  await expect(cards.last().locator(".vz-badge")).toHaveCSS("float", "right");
  expect(await thinRows(cards.last(), "no title, marked")).toBe(3);
});

test("hover shows the value with its unit; 표로 보기 by keyboard; SVG, PNG and CSV in the theme's colours", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const { reply } = await answered(page, baseURL!, `매출이에요.\n\n${fence("chart", BAR)}`);
  const chart = reply.locator("[data-chart=bar]");
  const hits = chart.getByTestId("chart-hit");
  await expect(hits).toHaveCount(3);
  const point = async (i: number) => {
    if (isMobile) await hits.nth(i).tap();
    else await hits.nth(i).hover();
  };
  await point(0);
  const tip = chart.getByTestId("chart-tooltip");
  await expect(tip).toBeVisible();
  await expect(tip).toContainText("1월");
  await expect(tip).toContainText("120억 원");
  await expect(chart.getByTestId("chart-band")).toBeVisible();
  await point(2);
  await expect(tip).toContainText("값 없음");
  await within(tip, chart, "tooltip");
  // …and up and down: the whole tooltip inside the chart card.
  {
    const [t, c] = [(await tip.boundingBox())!, (await chart.boundingBox())!];
    expect(t.y).toBeGreaterThanOrEqual(c.y - 1);
    expect(t.y + t.height).toBeLessThanOrEqual(c.y + c.height + 1);
  }

  // The table, by keyboard: the raw values, a missing one as "—", the unit in the header.
  const toggle = chart.getByTestId("chart-table-toggle");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const table = chart.getByTestId("chart-table");
  await expect(table.locator("th")).toHaveText(["항목", "매출 (억 원)"]);
  await expect(table.locator("tbody tr")).toHaveText(["1월120", "2월-20", "3월—"]);
  await page.keyboard.press("Enter");
  await expect(chart.getByTestId("chart-svg")).toBeVisible();

  const csv = await saved(page, chart, "csv");
  expect(csv.name).toBe("월별 매출.csv");
  expect(csv.bytes.toString("utf8")).toBe("﻿항목,매출 (억 원)\r\n1월,120\r\n2월,-20\r\n3월,\r\n");
  for (const mode of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: mode });
    await expect(chart.getByTestId("chart-svg").locator("path").first()).toHaveAttribute(
      "fill",
      THEME[mode].s0,
    );
    const svg = await saved(page, chart, "svg");
    expect(svg.name).toBe("월별 매출.svg");
    const text = svg.bytes.toString("utf8");
    expect(text).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(text).toContain(`<rect width="`);
    expect(text).toContain(`style="fill:${THEME[mode].panel}"`);
    expect(text).toContain(`fill:${THEME[mode].s0}`);
    expect(text).toContain(">월별 매출</text>");
    expect(text).not.toMatch(/<script|on\w+=/i);
    const png = await saved(page, chart, "png");
    expect(png.name).toBe("월별 매출.png");
    const corner = await pngPixel(browser, png.bytes, 1, 1);
    expect(corner.rgb, mode).toBe(rgb(THEME[mode].panel));
    expect(corner.width).toBeGreaterThan(400);
    // Not only the background: the middle of the first bar is in the series colour (the PNG is the drawing at 2×).
    // Both measured in one go: the thread may still be following down to its end, and a move between two
    // measurements puts the point off the picture (#325).
    const { svgBox, barBox } = await chart.getByTestId("chart-svg").evaluate((el) => ({
      svgBox: el.getBoundingClientRect().toJSON() as DOMRect,
      barBox: el.querySelector("path")!.getBoundingClientRect().toJSON() as DOMRect,
    }));
    const scale = corner.width / svgBox.width;
    const inside = await pngPixel(
      browser,
      png.bytes,
      Math.round((barBox.x + barBox.width / 2 - svgBox.x) * scale),
      Math.round((barBox.y + barBox.height / 2 - svgBox.y) * scale),
    );
    expect(inside.rgb, `${mode} bar`).toBe(rgb(THEME[mode].s0));
  }
});

/**
 * The letters as this browser draws them, not as the layout estimates them (#412 C5): which texts of a drawing are out of
 * it or on another. CI's Linux has none of the fonts the drawing names, and draws Hangul and "…" a full em wide; Apple's
 * font draws digits wider than most.
 */
const crossings = (chart: Locator) =>
  chart.evaluate((svg) => {
    const box = svg.getBoundingClientRect();
    const texts = [...svg.querySelectorAll("text")].map((t) => {
      const r = t.getBoundingClientRect();
      return { t: t.textContent!, x0: r.left, x1: r.right, y0: r.top, y1: r.bottom };
    });
    return texts.flatMap((p, k) => [
      ...(p.x0 < box.left || p.x1 > box.right || p.y0 < box.top || p.y1 > box.bottom
        ? [`${p.t} is out`]
        : []),
      ...texts
        .slice(k + 1)
        .filter((q) => p.x0 < q.x1 && q.x0 < p.x1 && p.y0 < q.y1 && q.y0 < p.y1)
        .map((q) => `${p.t} × ${q.t}`),
    ]);
  });

test("waterfall: no letter on another at the narrowest, in either form; the total and the unit in the drawing, the table and the files", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const long = "대중교통과자동차에쓴돈".repeat(4).slice(0, 40);
  const crowded = {
    type: "waterfall",
    labels: [long, "통신", "2026".repeat(10)],
    series: [{ name: long, values: [999_999_999_999_999, 0.123456789, -98_765_432.123456] }],
    totalLabel: long,
    xLabel: "CNGOQ".repeat(8),
    yLabel: long,
    unit: "가나다라마바사아자차카타파하거너더러머버",
  };
  await page.setViewportSize({ width: 320, height: 800 });
  const { reply } = await answered(
    page,
    baseURL!,
    [CHARTS.waterfall, crowded].map((c) => fence("chart", c)).join("\n\n"),
  );
  const charts = reply.locator("[data-chart=waterfall]");
  await expect(charts).toHaveCount(2);
  for (const width of [320, 390, 760]) {
    await page.setViewportSize({ width, height: 800 });
    for (const i of [0, 1])
      await expect
        .poll(() => crossings(charts.nth(i).getByTestId("chart-svg")), { message: `${width} ${i}` })
        .toEqual([]);
    const texts = charts.nth(1).locator("[data-testid=chart-svg] text");
    await expect(texts.filter({ hasText: `단위: ${crowded.unit}` })).toHaveCount(1);
    await expect(texts.filter({ hasText: "999,999,901,234,567.000000789" })).toHaveCount(1);
    await expect(texts.filter({ hasText: /^통신$/ })).toHaveCount(1);
  }

  const chart = charts.first();
  const hit = chart.getByTestId("chart-hit").nth(1);
  if (isMobile) await hit.tap();
  else await hit.hover();
  await expect(chart.getByTestId("chart-tooltip")).toHaveText("식비변화+26.5만 원여기까지260.5만 원");
  await chart.getByTestId("chart-table-toggle").click();
  await expect(chart.locator("tbody tr")).toHaveText([
    "10월234234",
    "식비26.5260.5",
    "통신-3257.5",
    "교통0257.5",
    "11월—257.5",
  ]);
  await chart.getByTestId("chart-table-toggle").click();
  expect((await saved(page, chart, "csv")).bytes.toString("utf8")).toBe(
    "\uFEFF항목,생활비 (만 원),누계 (만 원)\r\n10월,234,234\r\n식비,26.5,260.5\r\n통신,-3,257.5\r\n교통,0,257.5\r\n11월,,257.5\r\n",
  );
  const svg = (await saved(page, chart, "svg")).bytes.toString("utf8");
  for (const t of [">257.5</text>", ">+26.5</text>", ">단위: 만 원</text>"]) expect(svg).toContain(t);
  const png = await saved(page, chart, "png");
  // Both changes are in the picture, each in its own colour (light: green up, orange down).
  await page.emulateMedia({ colorScheme: "light" });
  for (const colour of ["#1a9e72", "#e0682e"])
    expect(await pngColumn(browser, png.bytes, colour), colour).not.toBeNull();
});

test("a combo's units are whole on a phone however long the names: a line for each axis, on no other letter (#575)", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const name = "가구원 한 사람이 한 달 동안 먹고 입고 배우는 데 쓴 돈을 더한 값";
  const { reply } = await answered(
    page,
    baseURL!,
    fence("chart", {
      ...(CHARTS.combo as object),
      yLabel: name,
      unit: "백만 원",
      y2Label: name,
      unit2: "천 명",
    }),
  );
  const svg = reply.locator("[data-chart=combo]").getByTestId("chart-svg");
  await expect(svg.locator("text").filter({ hasText: /^가구원 .*… \(백만 원\)$/ })).toHaveCount(1);
  await expect(svg.locator("text").filter({ hasText: /^가구원 .*… \(천 명\)$/ })).toHaveCount(1);
  await expect.poll(() => crossings(svg)).toEqual([]);
});

test("a combo of one unit: bars and the goal on one scale with 0 in it, a Pareto chart too — an answer, a family share, a public link, the table and the files (#765)", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const goal = {
    type: "combo",
    title: "모은 책과 목표",
    labels: ["1월", "2월", "3월", "4월"],
    series: [
      { name: "모은 책", values: [12, 21, 33, 52], mark: "bar" },
      { name: "목표", values: [20, 40, 40, 40], mark: "line" },
    ],
    unit: "권",
  };
  const pareto = {
    type: "combo",
    title: "늦은 까닭",
    labels: ["늦잠", "버스", "준비물", "기타"],
    series: [
      { name: "비율", values: [50, 25, 15, 10], mark: "bar" },
      { name: "누적 비율", values: [50, 75, 90, 100], mark: "line" },
    ],
    unit: "%",
  };
  const md = [goal, pareto].map((c) => fence("chart", c)).join("\n\n");
  const problems = watchPage(page);
  const { reply, conv } = await answered(page, baseURL!, md);
  /** How far each of a line's dots is from the tick of its value (null: no such tick), and the ticks' sides. */
  const scale = (svg: Locator, values: number[]) =>
    svg.evaluate((el, values) => {
      const texts = [...el.querySelectorAll("text")];
      const tick = (v: number) =>
        texts.find((t) => t.getAttribute("text-anchor") === "end" && t.textContent === `${v}`);
      const dots = [...el.querySelectorAll("circle")].slice(-values.length);
      return {
        zero: !!tick(0),
        axes: texts.filter((t) => t.textContent!.includes("축")).length,
        off: values.map((v, i) =>
          tick(v)
            ? Math.round(
                Math.abs(Number(tick(v)!.getAttribute("y")) - 4 - Number(dots[i]!.getAttribute("cy"))),
              )
            : null,
        ),
      };
    }, values);
  const charts = reply.locator("[data-chart=combo]");
  await expect(charts).toHaveCount(2);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const i of [0, 1])
      await expect
        .poll(() => crossings(charts.nth(i).getByTestId("chart-svg")), { message: `${width} ${i}` })
        .toEqual([]);
    const at = await scale(charts.first().getByTestId("chart-svg"), goal.series[1]!.values);
    expect(at, `${width}`).toEqual({ zero: true, axes: 0, off: [0, 0, 0, 0] });
    const shares = await scale(charts.nth(1).getByTestId("chart-svg"), pareto.series[1]!.values);
    expect(shares, `${width}`).toMatchObject({ zero: true, axes: 0 });
    // 100% has a tick at every width, the others where the ticks are close enough.
    expect(shares.off.at(-1), `${width}`).toBe(0);
    expect(
      shares.off.filter((v) => v),
      `${width}`,
    ).toEqual([]);
  }

  const chart = charts.first();
  const hit = chart.getByTestId("chart-hit").nth(1);
  if (isMobile) await hit.tap();
  else await hit.hover();
  await expect(chart.getByTestId("chart-tooltip")).toHaveText("2월모은 책21권목표40권");
  await chart.getByTestId("chart-table-toggle").click();
  await expect(chart.locator("tbody tr")).toHaveText(["1월1220", "2월2140", "3월3340", "4월5240"]);
  await chart.getByTestId("chart-table-toggle").click();
  expect((await saved(page, chart, "csv")).bytes.toString("utf8")).toBe(
    "\uFEFF항목,모은 책 (권),목표 (권)\r\n1월,12,20\r\n2월,21,40\r\n3월,33,40\r\n4월,52,40\r\n",
  );
  const svg = (await saved(page, chart, "svg")).bytes.toString("utf8");
  for (const t of [">모은 책</text>", ">목표</text>"]) expect(svg).toContain(t);
  // Both the first bar and the line's first dot are in the picture, each in its colour at its place (light: blue and
  // orange) — in the drawing they come after the key's.
  await page.emulateMedia({ colorScheme: "light" });
  const png = await saved(page, chart, "png");
  const marks = await chart.getByTestId("chart-svg").evaluate((el) => {
    const box = el.getBoundingClientRect();
    return ["path", "circle"].map((of) => {
      const b = el.querySelectorAll(of)[1]!.getBoundingClientRect();
      return { x: b.x + b.width / 2 - box.x, y: b.y + b.height / 2 - box.y, width: box.width };
    });
  });
  const { width: wide } = await pngPixel(browser, png.bytes, 1, 1);
  for (const [i, colour] of [THEME.light.s0, "#e0682e"].entries()) {
    const [x, y] = [marks[i]!.x, marks[i]!.y].map((v) => Math.round((v * wide) / marks[i]!.width));
    expect((await pngPixel(browser, png.bytes, x!, y!)).rgb, i ? "line" : "bar").toBe(rgb(colour));
  }
  expect(problems).toEqual([]);

  const viewer = await newMember(browser, baseURL!, "vz-combo");
  const share = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const { id } = (await share.json()) as { id: string };
  const vctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await vctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${id}`);
  const seen = vpage.getByTestId("shared-message").nth(1).locator("[data-chart=combo]");
  await expect(seen).toHaveCount(2);
  expect(await scale(seen.first().getByTestId("chart-svg"), goal.series[1]!.values)).toEqual({
    zero: true,
    axes: 0,
    off: [0, 0, 0, 0],
  });

  // A public link, to a visitor with no account.
  await runAndWait(page.request, baseURL!, conv.id, `/artifact markdown 책 ${conv.id}\n${md}`);
  const list = (await (await page.request.get(`/api/conversations/${conv.id}/artifacts`)).json()) as {
    items: { id: string }[];
  };
  const made = await page.request.post(`/api/artifacts/${list.items[0]!.id}/public-links`, {
    data: { version: 1, expiresInDays: 7 },
    headers: csrf(baseURL!),
  });
  expect(made.status()).toBe(201);
  await vctx.clearCookies();
  await vpage.goto(((await made.json()) as { path: string }).path);
  const drawn = vpage.frameLocator("[data-testid=public-frame]").locator("figure[data-chart=combo]");
  await expect(drawn).toHaveCount(2);
  const shown = drawn.first().locator("svg").filter({ visible: true });
  await expect(shown).toHaveCount(1);
  expect(await scale(shown, goal.series[1]!.values)).toEqual({
    zero: true,
    axes: 0,
    off: [0, 0, 0, 0],
  });
  await vctx.close();
});

test("heatmap: no letter on another at the narrowest; a number in every cell or in none; an empty cell; the table and the files", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const long = "대중교통과자동차에쓴돈".repeat(4).slice(0, 40);
  const crowded = {
    type: "heatmap",
    title: "제목이길다".repeat(20),
    labels: [long, "2026".repeat(10), "CNGOQ".repeat(8)],
    series: [
      { name: long, values: [-999_999_999_999_999, 0.123456789, null] },
      { name: "2026".repeat(10), values: [98_765_432.123456, 1, 2] },
    ],
    xLabel: "CNGOQ".repeat(8),
    yLabel: long,
    unit: "가나다라마바사아자차카타파하거너더러머버",
    source: "출처가길다".repeat(40),
    note: `${"가".repeat(66)}123456명`,
  };
  const month = {
    type: "heatmap",
    labels: Array.from({ length: 31 }, (_, c) => `${c + 1}일`),
    series: Array.from({ length: 24 }, (_, r) => ({
      name: `${r}시`,
      values: Array.from({ length: 31 }, (_, c) => (r * 37 + c * 53) % 900),
    })),
  };
  await page.setViewportSize({ width: 320, height: 800 });
  const { reply } = await answered(
    page,
    baseURL!,
    [CHARTS.heatmap, crowded, month].map((c) => fence("chart", c)).join("\n\n"),
  );
  const charts = reply.locator("[data-chart=heatmap]");
  await expect(charts).toHaveCount(3);
  /** The numbers written over a chart's cells. */
  const written = (chart: Locator) =>
    chart.getByTestId("chart-svg").evaluate((svg) => {
      const cells = [...svg.querySelectorAll("[data-testid=chart-hit]")].map((c) =>
        c.getBoundingClientRect(),
      );
      return [...svg.querySelectorAll("text")].filter((t) => {
        const r = t.getBoundingClientRect();
        const [x, y] = [(r.left + r.right) / 2, (r.top + r.bottom) / 2];
        return cells.some((c) => x > c.left && x < c.right && y > c.top && y < c.bottom);
      }).length;
    });
  // Of 5, 5 and 744 values: all of a chart's, or none.
  for (const [width, numbers] of [
    [320, [5, 0, 0]],
    [390, [5, 0, 0]],
    [760, [5, 5, 0]],
  ] as const) {
    await page.setViewportSize({ width, height: 800 });
    await expect
      .poll(() => Promise.all([0, 1, 2].map((i) => written(charts.nth(i)))), { message: `${width}` })
      .toEqual(numbers);
    for (const i of [0, 1, 2])
      await expect
        .poll(() => crossings(charts.nth(i).getByTestId("chart-svg")), { message: `${width} ${i}` })
        .toEqual([]);
    const texts = charts.nth(1).locator("[data-testid=chart-svg] text");
    await expect(texts.filter({ hasText: `단위: ${crowded.unit}` })).toHaveCount(1);
    await expect(texts.filter({ hasText: /123456명$/ })).toHaveCount(1);
    // Whole beside its colour, whether the cells have the room for it or not.
    await expect(texts.filter({ hasText: /^98,765,432\.123456$/ }).last()).toBeVisible();
    await expect(
      charts
        .first()
        .locator("[data-testid=chart-svg] text")
        .filter({ hasText: /^2,500$/ }),
    ).toHaveCount(1);
  }

  const chart = charts.first();
  const tip = chart.getByTestId("chart-tooltip");
  for (const [i, text] of [
    [1, "오전 · 화값값 없음"],
    [4, "오후 · 화값2,500보"],
  ] as const) {
    const hit = chart.getByTestId("chart-hit").nth(i);
    if (isMobile) await hit.tap();
    else await hit.hover();
    await expect(tip).toHaveText(text);
  }
  await chart.getByTestId("chart-table-toggle").click();
  await expect(chart.locator("tbody tr")).toHaveText(["월1,2000", "화—2,500", "수3004,200"]);
  await chart.getByTestId("chart-table-toggle").click();
  expect((await saved(page, chart, "csv")).bytes.toString("utf8")).toBe(
    "\uFEFF요일,오전 (보),오후 (보)\r\n월,1200,0\r\n화,,2500\r\n수,300,4200\r\n",
  );
  await page.emulateMedia({ colorScheme: "light" });
  await expect(chart.locator("[data-testid=chart-svg] path").last()).toHaveAttribute("fill", THEME.light.s0);
  const svg = (await saved(page, chart, "svg")).bytes.toString("utf8");
  for (const t of [">4,200</text>", ">세로: 시간대 · 가로: 요일</text>", ">단위: 보</text>"])
    expect(svg).toContain(t);
  // The deepest cell in the picture: the light theme's blue, 60% over white.
  const deep = await pngColumn(browser, (await saved(page, chart, "png")).bytes, "#82a7d3");
  expect(deep).not.toBeNull();
});

test("dumbbell: no letter on another at the narrowest, in either form; two dots, one as a ring, a side missing; the table and the files", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const long = "대중교통과자동차에쓴돈".repeat(4).slice(0, 40);
  const crowded = {
    type: "dumbbell",
    title: "제목이길다".repeat(20),
    labels: [long, "통신", "2026".repeat(10)],
    series: [
      { name: long, values: [-1_000_000_000_000_000, 5, null] },
      { name: "CNGOQ".repeat(8), values: [0.000000001, 5, -98_765_432.123456] },
    ],
    xLabel: "CNGOQ".repeat(8),
    yLabel: long,
    unit: "가나다라마바사아자차카타파하거너더러머버",
    note: `${"가".repeat(66)}123456명`,
  };
  await page.setViewportSize({ width: 320, height: 800 });
  const { reply } = await answered(
    page,
    baseURL!,
    [CHARTS.dumbbell, crowded].map((c) => fence("chart", c)).join("\n\n"),
  );
  const charts = reply.locator("[data-chart=dumbbell]");
  await expect(charts).toHaveCount(2);
  for (const width of [320, 390, 760]) {
    await page.setViewportSize({ width, height: 800 });
    for (const i of [0, 1])
      await expect
        .poll(() => crossings(charts.nth(i).getByTestId("chart-svg")), { message: `${width} ${i}` })
        .toEqual([]);
    const texts = charts.nth(1).locator("[data-testid=chart-svg] text");
    await expect(texts.filter({ hasText: `단위: ${crowded.unit}` })).toHaveCount(1);
    await expect(texts.filter({ hasText: "+1,000,000,000,000,000.000000001" })).toHaveCount(1);
    await expect(texts.filter({ hasText: /^통신$/ })).toHaveCount(1);
    await expect(texts.filter({ hasText: /123456명$/ })).toHaveCount(1);
  }

  const chart = charts.first();
  const svg = chart.getByTestId("chart-svg");
  await page.emulateMedia({ colorScheme: "light" });
  // (The first 0 below is the axis's.) Two in the key, then 식비 and 통신 two each, 교육 one in a ring of the other's colour, 의료 the later one alone.
  await expect(svg.locator("circle")).toHaveCount(2 + 2 + 1 + 2 + 1);
  await expect(svg.locator(`path[stroke="${THEME.light.s0}"]`)).toHaveCount(1);
  await expect(svg.locator("text").filter({ hasText: /^(\+26\.5|0|-3)$/ })).toHaveText([
    "0",
    "+26.5",
    "0",
    "-3",
  ]);
  const tip = chart.getByTestId("chart-tooltip");
  for (const [i, text] of [
    [0, "식비10월92만 원11월118.5만 원변화+26.5만 원"],
    [3, "의료10월값 없음11월21만 원"],
  ] as const) {
    const hit = chart.getByTestId("chart-hit").nth(i);
    if (isMobile) await hit.tap();
    else await hit.hover();
    await expect(tip).toHaveText(text);
  }
  await chart.getByTestId("chart-table-toggle").click();
  await expect(chart.locator("tbody tr")).toHaveText([
    "식비92118.526.5",
    "교육60600",
    "통신1815-3",
    "의료—21—",
  ]);
  await chart.getByTestId("chart-table-toggle").click();
  expect((await saved(page, chart, "csv")).bytes.toString("utf8")).toBe(
    "\uFEFF항목,10월 (만 원),11월 (만 원),변화 (만 원)\r\n식비,92,118.5,26.5\r\n교육,60,60,0\r\n통신,18,15,-3\r\n의료,,21,\r\n",
  );
  const file = (await saved(page, chart, "svg")).bytes.toString("utf8");
  for (const t of [">+26.5</text>", ">단위: 만 원</text>", ">10월</text>"]) expect(file).toContain(t);
  const png = await saved(page, chart, "png");
  // The first item's two dots are in the picture, each in its colour at its place (light: blue before, orange after) —
  // in the drawing they come after the key's two.
  const dots = await svg.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll("circle")].slice(2, 4).map((c) => {
      const b = c.getBoundingClientRect();
      return { x: b.x + b.width / 2 - box.x, y: b.y + b.height / 2 - box.y, width: box.width };
    });
  });
  expect(dots).toHaveLength(2);
  const { width } = await pngPixel(browser, png.bytes, 1, 1);
  for (const [i, colour] of [THEME.light.s0, "#e0682e"].entries()) {
    const [x, y] = [dots[i]!.x, dots[i]!.y].map((v) => Math.round((v * width) / dots[i]!.width));
    expect((await pngPixel(browser, png.bytes, x!, y!)).rgb, i ? "after" : "before").toBe(rgb(colour));
  }
});

test("100% stacked bar: no letter on another at three widths; a row pressed at its name, bar and total; the table by keyboard; the files", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const long = "대중교통과자동차에쓴돈".repeat(4).slice(0, 40);
  const crowded = {
    type: "stacked100",
    title: "제목이길다".repeat(20),
    labels: [long, "통신", "2026".repeat(10)],
    series: Array.from({ length: 8 }, (_, k) => ({
      name: `${k}${k % 2 ? "CNGOQ".repeat(8) : long}`.slice(0, 40),
      values: [999_999_999_999_999, k === 7 ? null : 5, [98_765_432.123456, 0.000000001][k] ?? k],
    })),
    xLabel: "CNGOQ".repeat(8),
    yLabel: long,
    unit: "가나다라마바사아자차카타파하거너더러머버",
    note: `${"가".repeat(66)}123456명`,
  };
  await page.setViewportSize({ width: 320, height: 800 });
  const { reply } = await answered(
    page,
    baseURL!,
    [CHARTS.stacked100, crowded].map((c) => fence("chart", c)).join("\n\n"),
  );
  const charts = reply.locator("[data-chart=stacked100]");
  await expect(charts).toHaveCount(2);
  for (const width of [320, 390, 1280])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ colorScheme });
      for (const i of [0, 1])
        await expect
          .poll(() => crossings(charts.nth(i).getByTestId("chart-svg")), { message: `${width} ${i}` })
          .toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      // Nothing is cut in the plain one; in the other the items' names, and where it is narrow the series' and the axes'.
      await expect(
        charts.first().locator("[data-testid=chart-svg] text").filter({ hasText: "…" }),
      ).toHaveCount(0);
      const texts = charts.nth(1).locator("[data-testid=chart-svg] text");
      await expect(texts.filter({ hasText: "…" })).toHaveCount(width < 1280 ? 2 + 8 + 2 : 2);
      for (const whole of [
        `단위: ${crowded.unit}`,
        "비중 (%) · 오른쪽 숫자는 합계",
        "7,999,999,999,999,992",
        /^통신$/,
        /123456명$/,
      ])
        await expect(texts.filter({ hasText: whole })).toHaveCount(1);
    }

  const chart = charts.first();
  const tip = chart.getByTestId("chart-tooltip");
  const hits = chart.getByTestId("chart-hit");
  const press = async (row: number, x: number) => {
    const box = (await hits.nth(row).boundingBox())!;
    const position = { x: x < 0 ? box.width + x : x, y: box.height / 2 };
    if (isMobile) await hits.nth(row).tap({ position });
    else await hits.nth(row).hover({ position });
  };
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const x of [20, width / 3, -16]) {
      // Another row between, so that each place opens it anew.
      await press(1, x);
      await expect(tip).toHaveText("11월식비120만 원 · 60%주거60만 원 · 30%교통20만 원 · 10%합계200만 원");
      await press(0, x);
      await expect(tip).toHaveText("10월식비90만 원 · 50%주거60만 원 · 33.3%교통30만 원 · 16.7%합계180만 원");
    }
    await press(2, -16);
    await expect(tip).toHaveText("12월식비80만 원주거값 없음교통25만 원");
    await press(3, 20);
    await expect(tip).toHaveText("1월식비0만 원주거0만 원교통0만 원합계0만 원");
  }

  const toggle = chart.getByTestId("chart-table-toggle");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(chart.locator("tbody tr")).toHaveText([
    "10월9050%6033.3%3016.7%180",
    "11월12060%6030%2010%200",
    "12월80———25——",
    "1월0—0—0—0",
  ]);
  await page.keyboard.press("Enter");
  expect((await saved(page, chart, "csv")).bytes.toString("utf8")).toBe(
    "\uFEFF항목,식비 (만 원),식비 비중,주거 (만 원),주거 비중,교통 (만 원),교통 비중,합계 (만 원)\r\n" +
      "10월,90,50%,60,33.3%,30,16.7%,180\r\n11월,120,60%,60,30%,20,10%,200\r\n12월,80,,,,25,,\r\n1월,0,,0,,0,,0\r\n",
  );
  await page.emulateMedia({ colorScheme: "light" });
  const file = (await saved(page, chart, "svg")).bytes.toString("utf8");
  for (const t of [">33.3%</text>", ">180</text>", ">단위: 만 원</text>"]) expect(file).toContain(t);
  const png = await saved(page, chart, "png");
  // The first row's three parts are in the picture, each in its colour near its start (the key's three come before).
  const parts = await chart.getByTestId("chart-svg").evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll("path")].slice(3, 6).map((c) => {
      const b = c.getBoundingClientRect();
      return { x: b.x + 4 - box.x, y: b.y + 3 - box.y, width: box.width, fill: c.getAttribute("fill")! };
    });
  });
  expect(new Set(parts.map((p) => p.fill)).size).toBe(3);
  const { width } = await pngPixel(browser, png.bytes, 1, 1);
  for (const { x, y, width: w, fill } of parts) {
    const [X, Y] = [x, y].map((v) => Math.round((v * width) / w));
    expect((await pngPixel(browser, png.bytes, X!, Y!)).rgb).toBe(rgb(fill));
  }
});

test("a tooltip taller than a short chart is shown whole: nothing around it clips its last row", async ({
  page,
  baseURL,
  isMobile,
}) => {
  const label = "서울특별시교육청산하공립 중학교방과후프로그램참여 학생가구연평균부담비용";
  const spec = {
    type: "hbar",
    labels: [label],
    series: [{ name: "연간 금액", values: [125000] }],
    unit: "원",
  };
  const { reply } = await answered(page, baseURL!, fence("chart", spec));
  const chart = reply.locator("[data-chart=hbar]");
  // Text enlarged as a reader's minimum font size would (the default size leaves this tooltip a little shorter than
  // the drawing): the tooltip must then run past the drawing, whole.
  await page.addStyleTag({ content: ".vz-tip { font-size: 22px !important; }" });
  const hit = chart.getByTestId("chart-hit").first();
  if (isMobile) await hit.tap();
  else await hit.hover();
  const tip = chart.getByTestId("chart-tooltip");
  await expect(tip).toBeVisible();
  await expect(tip).toContainText("125,000원");
  // The input does what it is for: the tooltip is taller than the drawing — and its own box is not capped or clipped.
  const [tipBox, svgBox] = [
    (await tip.boundingBox())!,
    (await chart.getByTestId("chart-svg").boundingBox())!,
  ];
  expect(tipBox.height).toBeGreaterThan(svgBox.height);
  const own = await tip.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { maxHeight: cs.maxHeight, overflowY: cs.overflowY, scroll: el.scrollHeight - el.clientHeight };
  });
  expect(own).toEqual({ maxHeight: "none", overflowY: "visible", scroll: 0 });
  // Every element around it in the answer that could clip (overflow other than visible) holds its last row whole.
  const clipped = await tip.evaluate((el) => {
    const row = el.lastElementChild!.getBoundingClientRect();
    const out: string[] = [];
    // Up to the answer's text (the page's own scrolling is not clipping).
    for (let a = el.parentElement; a && !a.classList.contains("md"); a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.overflowY === "visible" && cs.overflowX === "visible") continue;
      const r = a.getBoundingClientRect();
      if (row.top < r.top - 1 || row.bottom > r.bottom + 1) out.push(`${a.className} ${cs.overflowY}`);
    }
    return out;
  });
  expect(clipped).toEqual([]);
});

test("streaming: a placeholder while a block is open, drawn once closed; stopped or cut by a tool call, the code and why; the same after reload", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, MOM);
  const problems = watchPage(page);
  const conv = await newConversation(page.request, baseURL!, `흐름 ${crypto.randomUUID().slice(0, 8)}`);
  await page.goto(`/c/${conv.id}`);
  const json = JSON.stringify(BAR);
  const cut = json.indexOf('"series"');
  await send(
    page,
    `/mdecho\n앞 문단이에요.\n\n\`\`\`chart\n${json.slice(0, cut)}\n@@pause@@\n${json.slice(cut)}\n\`\`\`\n\n끝.`,
  );
  const reply = lastAssistant(page);
  const block = reply.locator("[data-kind=chart]");
  await expect(block).toHaveAttribute("data-state", "pending");
  await expect(block).toContainText("차트 준비 중…");
  await expect(reply.locator("pre")).toHaveCount(0); // no half JSON flashing by
  await expect(reply.locator("[data-chart=bar]")).toBeVisible({ timeout: 15_000 });
  await expect(reply).toHaveAttribute("data-status", "complete");

  // Stopped while the block is open: the code and the reason — not a placeholder forever.
  await send(
    page,
    `/mdecho\n카드예요.\n\n\`\`\`stats\n{"items":[\n@@pause@@\n@@pause@@\n{"label":"a","value":1}]}\n\`\`\``,
  );
  const stopped = lastAssistant(page);
  await expect(stopped.locator("[data-kind=stats]")).toHaveAttribute("data-state", "pending");
  await page.getByRole("button", { name: "■ 중지" }).click();
  await expect(stopped.getByText("중지됨")).toBeVisible();
  const failed = stopped.locator("[data-visual-state=error]");
  await expect(failed).toBeVisible();
  await expect(failed.getByTestId("visual-notice")).toHaveText(
    "숫자 카드를 그리지 못했어요: 블록이 닫히지 않았어요(끝의 ``` 줄이 없어요)",
  );

  // A tool call cuts the text: the closed chart before it is drawn while the tool runs; an open block before it is
  // no longer the growing end — its code and why; the block after the call streams as usual.
  await send(
    page,
    `/mdecho\n${fence("chart", { ...BAR, title: "도구 앞" })}\n\n\`\`\`timeline\n{"events":[\n@@tool@@\n뒤 문단.\n\n\`\`\`steps\n{"steps":[\n@@pause@@\n{"title":"하나"}]}\n\`\`\``,
  );
  const split = lastAssistant(page);
  await expect(split.getByTestId("tools")).toContainText("실행 중", { timeout: 10_000 });
  await expect(split.locator("[data-chart=bar]")).toBeVisible();
  await expect(split.locator("[data-kind=timeline][data-visual-state=error]")).toBeVisible();
  await expect(split.locator("[data-kind=steps]")).toHaveAttribute("data-state", "pending", {
    timeout: 10_000,
  });
  await expect(split.locator("[data-kind=steps][data-visual-state=drawn]")).toBeVisible({ timeout: 15_000 });
  await expect(split).toHaveAttribute("data-status", "complete");

  // Reopened: the same — drawn, drawn, and the stopped one's code with its reason.
  await page.reload();
  await expect(page.locator("[data-chart=bar]")).toHaveCount(2);
  await expect(page.locator("[data-kind=stats][data-visual-state=error]")).toContainText(
    "블록이 닫히지 않았어요",
  );
  await expect(page.locator("[data-kind=timeline][data-visual-state=error]")).toHaveCount(1);
  await expect(page.locator("[data-kind=steps][data-visual-state=drawn]")).toHaveCount(1);
  await expect(page.locator("[data-state=pending]")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("an invalid block stays code with one reason; the answer around it is unchanged", async ({
  page,
  baseURL,
}) => {
  const { reply } = await answered(
    page,
    baseURL!,
    [
      "위 문단.",
      fence("chart", { type: "pie", labels: ["a", "b"], series: [{ name: "x", values: [1, -2] }] }),
      "```timeline\n{oops\n```",
      fence("chart", { type: "radar" }),
      '```json\n{"type":"bar"}\n```',
      "아래 문단.",
    ].join("\n\n"),
  );
  const failed = reply.locator("[data-visual-state=error]");
  await expect(failed.getByTestId("visual-notice")).toHaveText([
    "차트를 그리지 못했어요: series[0].values[1]: 원·도넛 차트에는 음수를 쓸 수 없어요",
    "타임라인을 그리지 못했어요: JSON 문법 오류예요 (1번째 줄)",
    /^차트를 그리지 못했어요: 지원하지 않는 차트 종류예요: "radar"/,
  ]);
  await expect(failed.locator("pre")).toHaveCount(3);
  // An ordinary code block is just that.
  await expect(reply.locator(".codeblk:not(.vz-failed) pre")).toContainText('{"type":"bar"}');
  await expect(reply).toContainText("아래 문단.");
});

test("citations: a drawing without one is marked as a whole — summary count, badges and jump targets agree; the table view keeps the mark", async ({
  page,
  isMobile,
}) => {
  await useAccount(page, MOM);
  await page.goto("/");
  await send(page, "/cite visual");
  const reply = lastAssistant(page);
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  const summary = reply.getByTestId("citation-missing-warning");
  await expect(summary).toHaveText(/^⚠️ 출처 표시 없는 문단 2개/);
  const marks = reply.getByTestId("citation-missing");
  await expect(marks).toHaveCount(2);
  await expect(marks.nth(0)).toHaveText("월별로 보면 이래요.⚠️");
  // The uncited chart: its outer wrapper is the target, the badge in its bar; its JSON's [1] no chip.
  const line = marks.nth(1);
  await expect(line).toHaveAttribute("data-chart", "line");
  await expect(line).toHaveAttribute("data-visual-state", "drawn");
  await expect(line.locator(".cite-missing-badge")).toHaveCount(1);
  await expect(reply.locator(".cite-missing-badge")).toHaveCount(2);
  // The cited bar chart and number card are not marked; the callout's citation is a chip.
  await expect(reply.locator("[data-chart=bar]")).not.toHaveAttribute("data-cite-missing", /./);
  await expect(reply.locator("[data-kind=stats]")).not.toHaveAttribute("data-cite-missing", /./);
  await expect(reply.getByTestId("callout")).toHaveCount(1);
  // Moving through the targets: the summary line opens the marks at the first (#391), "다음 ↓" moves on.
  await expect(summary).toHaveJSProperty("tagName", "BUTTON");
  for (let i = 0; i <= 2; i++) {
    const press = i === 0 ? summary : reply.getByTestId("citation-missing-next");
    if (isMobile) await press.tap();
    else await press.click();
    await expect(marks.nth(i % 2)).toBeFocused();
  }
  // The table view: the same wrapper is the target.
  await line.getByTestId("chart-table-toggle").click();
  await expect(line.getByTestId("chart-table")).toBeVisible();
  await expect(marks).toHaveCount(2);
  await expect(marks.nth(1)).toHaveAttribute("data-chart", "line");
});

test("only answers and markdown artifacts draw: a user's message, a family share's user message and a code artifact keep the code", async ({
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "vz-owner");
  const viewer = await newMember(browser, baseURL!, "vz-viewer");
  const octx = await browser.newContext({ baseURL: baseURL! });
  const page = await octx.newPage();
  await signIn(page, baseURL!, owner);
  const tag = crypto.randomUUID().slice(0, 6);
  const conv = await newConversation(page.request, baseURL!, `범위 ${tag}`);
  const md = `${fence("chart", BAR)}\n\n${fence("chart", CHARTS.waterfall)}\n\n${fence("chart", CHARTS.heatmap)}\n\n${fence("chart", CHARTS.dumbbell)}\n\n${fence("chart", CHARTS.stacked100)}\n\n> [!WARNING]\n> 주의 ${tag}`;
  await runAndWait(page.request, baseURL!, conv.id, `/mdecho\n${md}`);
  await page.goto(`/c/${conv.id}`);
  const user = page.getByTestId("user-message").last();
  await expect(user).toContainText('```chart\n{"type":"bar"');
  await expect(user.locator("[data-visual-state], svg, .callout")).toHaveCount(0);
  await expect(lastAssistant(page).locator("[data-chart=bar]")).toBeVisible();
  await expect(lastAssistant(page).getByTestId("callout")).toHaveCount(1);

  // A family share: the assistant's message draws, the user's keeps its code.
  const share = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const { id } = (await share.json()) as { id: string };
  const vctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await vctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${id}`);
  const items = vpage.getByTestId("shared-message");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0).locator("[data-visual-state], .callout")).toHaveCount(0);
  await expect(items.nth(0).locator("pre")).toContainText([
    '"type":"bar"',
    '"type":"waterfall"',
    '"type":"heatmap"',
    '"type":"dumbbell"',
    '"type":"stacked100"',
  ]);
  for (const type of ["bar", "waterfall", "heatmap", "dumbbell", "stacked100"])
    await expect(items.nth(1).locator(`[data-chart=${type}] [data-testid=chart-svg]`)).toBeVisible();
  await expect(items.nth(1).getByTestId("callout")).toHaveCount(1);

  // Artifacts: markdown draws, code (even in the language "chart") is code.
  await runAndWait(page.request, baseURL!, conv.id, `/artifact markdown 문서 ${tag}\n# 문서 ${tag}\n\n${md}`);
  await runAndWait(
    page.request,
    baseURL!,
    conv.id,
    `/artifact code:chart 코드 ${tag}\n${JSON.stringify(BAR)}`,
  );
  const list = (await (await page.request.get(`/api/conversations/${conv.id}/artifacts`)).json()) as {
    items: { id: string; title: string }[];
  };
  const byTitle = (t: string) => list.items.find((a) => a.title === t)!.id;
  await page.goto(`/a/${byTitle(`문서 ${tag}`)}`);
  const doc = page.getByTestId("artifact-text");
  await expect(doc).toHaveAttribute("data-kind", "markdown");
  for (const type of ["bar", "waterfall", "heatmap", "dumbbell", "stacked100"])
    await expect(doc.locator(`[data-chart=${type}] [data-testid=chart-svg]`)).toBeVisible();
  await expect(doc.getByTestId("callout")).toHaveCount(1);
  await page.goto(`/a/${byTitle(`코드 ${tag}`)}`);
  const code = page.getByTestId("artifact-text");
  await expect(code).toHaveAttribute("data-kind", "code");
  await expect(code.locator("pre")).toContainText('"type":"bar"');
  await expect(code.locator("[data-visual-state]")).toHaveCount(0);
  await octx.close();
  await vctx.close();
});

test("print: the drawing prints, its tools do not", async ({ page, baseURL }) => {
  const { reply } = await answered(page, baseURL!, fence("chart", BAR));
  const chart = reply.locator("[data-chart=bar]");
  await page.emulateMedia({ media: "print" });
  await expect(chart.getByTestId("chart-svg")).toBeVisible();
  await expect(chart.locator(".vz-tools")).toBeHidden();
});

/** The text and the number of filled paths of a PDF's first page (pdfjs, the server's own copy). */
async function pdfPage(bytes: Buffer) {
  const dir = path.resolve("apps/server/node_modules/pdfjs-dist");
  const pdfjs = (await import(pathToFileURL(path.join(dir, "legacy/build/pdf.mjs")).href)) as {
    getDocument: (o: object) => {
      promise: Promise<{ numPages: number; getPage: (n: number) => Promise<PdfPage> }>;
    };
    OPS: Record<string, number>;
  };
  type PdfPage = {
    getTextContent: () => Promise<{ items: { str?: string }[] }>;
    getOperatorList: () => Promise<{ fnArray: number[] }>;
  };
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: `${path.join(dir, "cmaps")}/`,
    cMapPacked: true,
    standardFontDataUrl: `${path.join(dir, "standard_fonts")}/`,
  }).promise;
  let text = "";
  let fills = 0;
  for (let n = 1; n <= doc.numPages; n++) {
    const p = await doc.getPage(n);
    text += (await p.getTextContent()).items.map((i) => i.str ?? "").join("");
    const ops = await p.getOperatorList();
    fills += ops.fnArray.filter(
      (f) => f === pdfjs.OPS.fill || f === pdfjs.OPS.eoFill || f === pdfjs.OPS.constructPath,
    ).length;
  }
  return { text: text.replace(/\s+/g, ""), fills, pages: doc.numPages };
}

const SERVER_RENDERS = process.platform === "darwin";

test("a markdown artifact's public link and PDFs draw the same blocks (no script); dark on screen, light in print @heavy", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await useAccount(page, MOM);
  const tag = crypto.randomUUID().slice(0, 8);
  const conv = await newConversation(page.request, baseURL!, `공개 시각 ${tag}`);
  const md = [
    `# 보고서 ${tag}`,
    "",
    fence("chart", BAR),
    "",
    fence("chart", CHARTS.donut),
    "",
    fence("chart", CHARTS.waterfall),
    "",
    fence("chart", CHARTS.heatmap),
    "",
    fence("chart", CHARTS.dumbbell),
    "",
    fence("chart", CHARTS.stacked100),
    "",
    fence("chart", FULL_STACK),
    "",
    fence("stats", CARDS.stats),
    "",
    "> [!WARNING]",
    "> 주의할 점이에요.",
    "",
    fence("stats", LONGEST),
  ].join("\n");
  await runAndWait(page.request, baseURL!, conv.id, `/artifact markdown 공개 시각 ${tag}\n${md}`);
  const list = (await (await page.request.get(`/api/conversations/${conv.id}/artifacts`)).json()) as {
    items: { id: string }[];
  };
  const artifactId = list.items[0]!.id;
  const made = await page.request.post(`/api/artifacts/${artifactId}/public-links`, {
    data: { version: 1, expiresInDays: 7 },
    headers: csrf(baseURL!),
  });
  expect(made.status()).toBe(201);
  const { path: link } = (await made.json()) as { path: string };

  // The original: fixed markup, the drawings and their values, no script.
  const raw = await (await page.request.get(`${link}/raw`)).text();
  expect(raw).toContain('<figure class="vz vz-chart" data-kind="chart" data-chart="bar">');
  expect(raw).toContain('<div class="vz vz-stats" data-kind="stats">');
  expect(raw).toContain('<aside class="callout callout-warning"');
  expect(raw).not.toMatch(/<script/i);

  // A visitor with no account: the frame shows them, light and dark.
  const stranger = await browser.newContext({ baseURL: baseURL! });
  const visitor = await stranger.newPage();
  await visitor.goto(link);
  const frame = visitor.frameLocator("[data-testid=public-frame]");
  await expect(frame.locator("figure.vz-chart")).toHaveCount(7);
  await expect(frame.locator(".callout-warning .callout-title")).toHaveText("주의");
  const firstBar = frame.locator("figure[data-chart=bar] .vz-w svg path").first();
  for (const mode of ["light", "dark"] as const) {
    await visitor.emulateMedia({ colorScheme: mode });
    await expect(firstBar).toHaveCSS("fill", rgb(THEME[mode].s0));
    await expect(frame.locator("figure[data-chart=bar]")).toHaveCSS(
      "background-color",
      rgb(THEME[mode].panel),
    );
  }
  // At 390px the narrow drawing.
  await visitor.setViewportSize({ width: 390, height: 844 });
  await expect(frame.locator("figure[data-chart=bar] .vz-n svg")).toBeVisible();
  await expect(frame.locator("figure[data-chart=bar] .vz-w svg")).toBeHidden();
  // The fullest 100% stacked bar (#765): no letter on another, nothing cut, nothing sideways.
  const full = frame.locator("figure[data-chart=stacked100]").nth(1).locator("svg:visible");
  for (const width of [320, 390, 1280])
    for (const colorScheme of ["light", "dark"] as const) {
      await visitor.setViewportSize({ width, height: 844 });
      await visitor.emulateMedia({ colorScheme });
      await expect.poll(() => crossings(full), { message: `public, ${width}` }).toEqual([]);
      await expect(full.locator("text").filter({ hasText: "…" })).toHaveCount(0);
      expect(
        await full.evaluate((e) => e.ownerDocument.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(0);
    }
  // Number cards are the app's thin rows (#663), on a phone, on a wide screen and on paper.
  const numbers = frame.locator(".vz-stats");
  await expect(numbers).toHaveCount(2);
  for (const width of [390, 900]) {
    await visitor.setViewportSize({ width, height: 844 });
    expect(await thinRows(numbers.first(), `public at ${width}`)).toBe(3);
    expect(await thinRows(numbers.last(), `public, longest at ${width}`)).toBe(LONGEST.items.length);
  }
  await stranger.close();

  // Where January's bar is when the page is laid out for print at the PDF's content width.
  const printCtx = await browser.newContext({ viewport: { width: 717, height: 1000 } });
  const printPage = await printCtx.newPage();
  await printPage.emulateMedia({ media: "print", colorScheme: "light" });
  await printPage.setContent(raw);
  const expected = (await printPage.locator("figure[data-chart=bar] .vz-w svg path").first().boundingBox())!;
  expect(await thinRows(printPage.locator(".vz-stats").first(), "print")).toBe(3);
  expect(await thinRows(printPage.locator(".vz-stats").last(), "print, longest")).toBe(LONGEST.items.length);
  await printCtx.close();
  if (!SERVER_RENDERS) return;
  // PDFs (owner's and the public link's): drawn shapes and Korean labels on the page, in the light print colours.
  const owner = await page.request.get(`/a/${artifactId}/v/1/pdf`);
  expect(owner.status()).toBe(200);
  const pub = await page.request.get(`${link}/download?format=pdf`);
  expect(pub.status()).toBe(200);
  for (const [what, res] of [
    ["owner", owner],
    ["public", pub],
  ] as const) {
    const bytes = await res.body();
    expect(bytes.subarray(0, 5).toString("latin1"), what).toBe("%PDF-");
    const pdfFile = test.info().outputPath(`${what}.pdf`);
    fs.writeFileSync(pdfFile, bytes);
    // The first page as an image (macOS `sips`): the first bar of the bar chart ("1월", 120) — the topmost run of the
    // light theme's series colour on the page — is a filled column of that colour, not a hairline or a blank.
    const pngFile = test.info().outputPath(`${what}-page1.png`);
    execFileSync("sips", ["-s", "format", "png", pdfFile, "--out", pngFile], { stdio: "ignore" });
    const bar = await pngColumn(browser, fs.readFileSync(pngFile), THEME.light.s0);
    expect(bar, `${what}: a bar in the series colour on the page`).not.toBeNull();
    expect(bar!.height, what).toBeGreaterThan(30);
    expect(bar!.width, what).toBeGreaterThan(6);
    // …and it is where the layout puts January's bar: the same page laid out for print at the PDF's content width
    // (A4 less 0.4in margins = 717 CSS px), its first bar's box at 72/96 scale from the 0.4in (28.8pt) margin. A bar
    // drawn in another category's column fails this.
    expect(Math.abs(bar!.x - (28.8 + expected.x * 0.75)), `${what}: bar x`).toBeLessThanOrEqual(3);
    expect(Math.abs(bar!.width - expected.width * 0.75), `${what}: bar width`).toBeLessThanOrEqual(3);
    const p = await pdfPage(bytes);
    for (const t of [
      "월별매출",
      "1월",
      "2월",
      "단위:억원",
      "출처:가나다신문",
      "포트폴리오",
      "생활비가달라진까닭",
      "+26.5",
      "257.5",
      "단위:만원",
      "요일별걸음수",
      "4,200",
      "단위:보",
      "지난달과이번달에쓴돈",
      "교육",
      "달마다생활비의구성",
      "비중(%)·오른쪽숫자는합계",
      "33.3%",
      "빈값있음",
      "30일",
      "핵심수치",
      "1,720",
      "주의할점이에요",
    ])
      expect(p.text, `${what}: ${t}`).toContain(t);
    expect(p.fills, what).toBeGreaterThan(10);
  }
});
