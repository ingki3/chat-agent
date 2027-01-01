import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  cellText,
  chartLayout,
  chartTable,
  csvText,
  niceTicks,
  parseVisualBlock,
  svgMarkup,
  textWidth,
  uncitedUnits,
  citationUnits,
  shownMarkers,
  type InlineChart,
  type MessagePart,
} from "@agentlee/shared";
import Markdown from "../src/chat/Markdown.js";
import { MAX_SOURCE, prepareSource } from "../src/chat/mermaid-config.js";
import { tipPlacement } from "../src/chat/visual/VisualBlock.js";
import { markdownHtml } from "../../server/src/artifacts/markdown.js";
import { diagramSources } from "../../server/src/artifacts/diagrams.js";
import { exportDocument } from "../../server/src/artifacts/export.js";
import { answerText, citationNote, missingUnits } from "../../server/src/citations/checker.js";

/**
 * The same stored markdown in the app (react-markdown) and on the server's pages (micromark) — #265 review 2차: the
 * reviewer's regression cases, kept. Each one rendered both ways where both draw it.
 */
const app = (text: string, live = false) =>
  renderToStaticMarkup(createElement(Markdown, { text, visual: true, live }));
const chart = (type: string, values: (number | null)[]) =>
  ({ type, labels: ["1분기", "2분기"], series: [{ name: "실적", values }] }) as unknown as InlineChart;
const fence = (lang: string, body: string, nl = "\n") => [`\`\`\`${lang}`, body, "```"].join(nl);
const STAT = '{"items":[{"label":"값","value":1}]}';

describe("numbers (one rule set)", () => {
  it("two different inputs never read the same in the table; inputs outside the supported range are refused", () => {
    const c = chart("bar", [0.123456789, 0.123456788]);
    expect(parseVisualBlock("chart", JSON.stringify(c)).ok).toBe(true);
    expect(chartTable(c).rows.map((r) => cellText(r[1]!))).toEqual(["0.123456789", "0.123456788"]);
    // Replan: at most 9 decimals, a nonzero |v| of at least 10⁻⁹ — anything finer is refused with a reason.
    const precise = parseVisualBlock("chart", JSON.stringify(chart("bar", [1.234567890123456e-7, 1])));
    expect(precise.ok ? "" : precise.reason).toBe(
      "값 1.234567890123456e-7: 유효숫자가 너무 많아요 (15자리까지만 그려요)",
    );
    const decimals = parseVisualBlock(
      "chart",
      '{"type":"bar","labels":["a"],"series":[{"name":"x","values":[0.0000000015]}]}',
    );
    expect(decimals.ok ? "" : decimals.reason).toBe(
      "series[0].values[0]: 소수점 아래가 너무 길어요 (9자리까지만 그려요)",
    );
    for (const tiny of [5e-324, 1e-22]) {
      const r = parseVisualBlock("chart", JSON.stringify(chart("line", [tiny, 1])));
      expect(r.ok ? "" : r.reason).toBe(
        "series[0].values[0]: 값이 너무 작아요 (0이 아니면 절댓값 0.000000001 이상만 그려요)",
      );
    }
  });

  it("an integer range a double can step through is drawn (1,800,000,000–1,800,000,010)", () => {
    const vals = [1800000000, 1800000010];
    expect(niceTicks(vals[0]!, vals[1]!, 4).ticks.length).toBeGreaterThan(1);
    const r = parseVisualBlock("chart", JSON.stringify(chart("line", vals)));
    expect(r.ok).toBe(true);
    const svg = svgMarkup(chartLayout(chart("line", vals), 360), () => "#000");
    expect(svg).not.toMatch(/NaN|Infinity/);
  });

  it("a stack's total: computed without float noise; nothing to add up is no total", () => {
    const stack = {
      type: "stacked",
      labels: ["1분기", "2분기"],
      series: [
        { name: "A", values: [0.1, null] },
        { name: "B", values: [0.2, null] },
      ],
    } as unknown as InlineChart;
    const l = chartLayout(stack, 360);
    expect(l.hits[0]!.tip.rows.at(-1)!.value).toBe("0.3");
    expect(l.hits[1]!.tip.rows.at(-1)!.value).toBe("값 없음");
  });
});

describe("the same body, the same verdict in the app and on the server", () => {
  it("CRLF: line breaks counted as one character on both sides", () => {
    // 20,000 characters once CRLF is LF: drawn on both sides; one more character: refused on both.
    for (const [extra, drawn] of [
      [0, true],
      [1, false],
    ] as const) {
      const body = `${" ".repeat(20_000 - STAT.length - 1 + extra)}\r\n${STAT}`;
      const doc = fence("stats", body, "\r\n");
      const web = app(doc);
      const server = markdownHtml(doc);
      expect(web.includes('data-visual-state="drawn"'), `app ${extra}`).toBe(drawn);
      expect(server.includes('class="vz vz-stats"'), `server ${extra}`).toBe(drawn);
      if (!drawn) {
        expect(web).toContain("20,001자");
        expect(server).toContain("20,001자");
      }
    }
  });

  it("CR-only line breaks: a closed card is drawn on both sides", () => {
    const doc = fence("stats", STAT, "\r");
    expect(markdownHtml(doc)).toContain('class="vz vz-stats"');
    expect(app(doc)).toContain('data-visual-state="drawn"');
  });

  it.each([
    ["LF", ["\n"], ""],
    ["CRLF", ["\r\n"], ""],
    ["CR", ["\r"], ""],
    ["mixed", ["\r\n", "\n", "\r"], ""],
    ["CRLF, in a quote", ["\r\n"], "> "],
  ])("a diagram's length (#183): each line break counted as written — %s", (_, breaks, prefix) => {
    /** A diagram of `n` characters, a blank line and an empty last line in it. */
    const doc = (n: number) => {
      const nl = (i: number) => breaks[i % breaks.length]!;
      const start = `flowchart LR${nl(1)} A --> B${nl(2)}${nl(3)}%% `;
      const source = start.padEnd(n - nl(4).length, "x") + nl(4);
      const lines = [
        "```mermaid",
        "flowchart LR",
        " A --> B",
        "",
        `%% ${source.slice(start.length, -nl(4).length)}`,
        "",
        "```",
      ];
      return { source, md: lines.map((l, i) => prefix + l + (i < lines.length - 1 ? nl(i) : "")).join("") };
    };
    for (const n of [MAX_SOURCE, MAX_SOURCE + 1]) {
      const { source, md } = doc(n);
      expect(source).toHaveLength(n);
      // The app says it is too long; the PDF's drawing asks the same function about the source it is handed.
      const refused = n > MAX_SOURCE;
      expect(app(md).includes("너무 길어 그리지 않았어요"), `app ${n}`).toBe(refused);
      expect(app(md).includes("원본 20,001자"), `app ${n}`).toBe(refused);
      const handed = diagramSources(exportDocument("markdown", "글", md)!.body);
      expect(handed).toEqual([source]);
      expect(prepareSource(handed[0]!).ok, `PDF ${n}`).toBe(!refused);
    }
  });

  it("a marker line that makes a heading (`> [!WARNING]` / `> ---`) is no callout, and nothing of the quote is lost", () => {
    const doc = "> [!WARNING]\n> ---\n> 복구 전에는 전원을 끄지 마세요.";
    const server = markdownHtml(doc);
    const web = app(doc);
    for (const html of [server, web]) {
      expect(html).toContain("복구 전에는 전원을 끄지 마세요.");
      expect(html).toContain("<blockquote>");
      expect(html).not.toContain("callout");
    }
  });

  it("a fence left open in a quote, the quote ended by blank lines: not 'being written' any more", () => {
    const doc = `> \`\`\`stats\n> ${STAT}\n\n`;
    expect(app(`${doc}> \`\`\``)).not.toContain('data-visual-state="drawn"');
    expect(app(doc, true)).toContain("블록이 닫히지 않았어요");
  });

  it("an encoded language is the language (`st&#97;ts`), on both sides", () => {
    const doc = fence("st&#97;ts", STAT);
    expect(markdownHtml(doc)).toContain('class="vz vz-stats"');
    expect(app(doc)).toContain('data-visual-state="drawn"');
  });
});

/** #265 review 3차의 회귀 사례 (재계획: 지원 범위 밖 입력은 이유와 함께 거절). */
describe("review 3: exact ticks and totals, streaming in quotes, captions, references", () => {
  const layout = (spec: unknown, width: number) => {
    const r = parseVisualBlock("chart", JSON.stringify(spec));
    if (!r.ok) throw new Error(r.reason);
    return chartLayout(r.block.spec as InlineChart, width);
  };
  const category = (type: string, values: number[], labels = ["가", "나", "다"].slice(0, values.length)) => ({
    type,
    labels,
    series: [{ name: "실적", values }],
  });

  it("a 10,250 input lands on the tick that names it exactly at 360px", () => {
    const l = layout(category("line", [10000, 10250, 10700]), 360);
    const point = l.shapes.filter((s) => s.k === "circle")[1] as { cy: number };
    const label = l.shapes.find(
      (s) => s.k === "text" && s.anchor === "end" && Math.abs(s.y - 4 - point.cy) < 0.11,
    ) as { t: string } | undefined;
    expect(["1.025만", "10,250"]).toContain(label?.t);
  });

  it("a decimal stack balancing to zero shows zero", () => {
    const c = {
      type: "stacked",
      labels: ["순변동"],
      series: [0.1, 0.2, -0.3].map((v, i) => ({ name: String(i), values: [v] })),
    };
    expect(layout(c, 360).hits[0]!.tip.rows.at(-1)!.value).toBe("0");
  });

  it("a donut total is the exact computed integer", () => {
    const c = { ...category("donut", [10000, 49]), unit: "건" };
    const shape = layout(c, 640).shapes.find((s) => s.k === "text" && s.size === 16) as { t: string };
    expect(shape.t).toBe("10,049건");
  });

  it("a left axis spread under 10⁻⁹ of its size is refused; within range, the right axis' 100 is the bar's top", () => {
    const narrow = {
      type: "combo",
      labels: ["가", "나"],
      series: [
        { name: "잔액", values: [1000000000047, 1000000000134], axis: "left", mark: "line" },
        { name: "건수", values: [0, 100], axis: "right", mark: "bar" },
      ],
    };
    const r = parseVisualBlock("chart", JSON.stringify(narrow));
    expect(r.ok ? "" : r.reason).toMatch(/^왼쪽 축: 값의 범위가 차트로 그리기에 너무 좁아요/);
    const ok = {
      ...narrow,
      series: [{ ...narrow.series[0], values: [1000000047, 1000000134] }, narrow.series[1]],
    };
    const l = layout(ok, 520);
    const right = l.axes.find((a) => a.side === "right")!;
    const k = right.ticks.indexOf(100);
    expect(k).toBeGreaterThanOrEqual(0);
    expect(right.px[k]).toBeCloseTo(l.hits[1]!.at.y, 1);
  });

  it("a quoted fence awaiting its closing line stays pending; a blank line ends it", () => {
    const partial = `> \`\`\`stats\n> ${STAT}\n`;
    expect(app(`${partial}> \`\`\``, true)).toContain('data-visual-state="drawn"');
    expect(app(`${partial}\n`, true)).toContain("블록이 닫히지 않았어요");
    expect(app(partial, true)).toContain('data-state="pending"');
  });

  it("a citation directly below counts even when a sentence follows in the same paragraph", () => {
    const body = fence("stats", STAT);
    const caption = "출처: 통계청 [1]";
    expect(uncitedUnits(`${body}\n${caption}`)).toEqual([]);
    const u = uncitedUnits(`${body}\n${caption}\n다음 항목입니다.`);
    expect(u.some((r) => r.start === 0 && r.end === body.length)).toBe(false);
  });

  it("scatter x labels stay inside a 360px drawing", () => {
    const c = {
      type: "scatter",
      xUnit: "초",
      series: [
        {
          name: "측정",
          points: [
            { x: 1800000000, y: 20 },
            { x: 1800000010, y: 25 },
          ],
        },
      ],
    };
    const l = layout(c, 360);
    const x = l.axes.find((a) => a.side === "x")!;
    for (const [k, t] of x.labels.entries()) {
      const w = textWidth(t, 11);
      expect(x.px[k]! - w / 2, t).toBeGreaterThanOrEqual(0);
      expect(x.px[k]! + w / 2, t).toBeLessThanOrEqual(l.width);
    }
  });

  it("a CR-only callout is a box in both renders", () => {
    const doc = "> [!WARNING]\r> 기록을 보관하세요.";
    expect([app(doc), markdownHtml(doc)].map((h) => h.includes("<aside"))).toEqual([true, true]);
    expect(markdownHtml(doc)).toContain("기록을 보관하세요.");
    expect(app(doc)).toContain("기록을 보관하세요.");
  });

  it("a reference definition named like the marker makes it a link on both sides", () => {
    const doc = "> [!NOTE]\n> 안내입니다.\n\n[!NOTE]: /details";
    const a = app(doc);
    const b = markdownHtml(doc);
    expect([a.includes("<aside"), a.includes('href="/details"')]).toEqual([false, true]);
    expect([b.includes("<aside"), b.includes('href="/details"')]).toEqual([false, true]);
  });
});

/** #265 review 4차의 회귀 사례. */
describe("review 4: exact tokens, the exact range limit, quotes while streaming, label room, totals", () => {
  const spec = (type: string, values: string) =>
    `{"type":"${type}","labels":["가","나"],"series":[{"name":"집계","values":[${values}]}]}`;
  const parsed = (raw: string) => {
    const r = parseVisualBlock("chart", raw);
    if (!r.ok) throw new Error(r.reason);
    return r.block.spec as InlineChart;
  };

  it("a token over 15 significant digits is refused (as written), on both sides; 15 are kept exactly", () => {
    const raw = spec("bar", "12345678.123456781,12345678.123456782");
    const r = parseVisualBlock("chart", raw);
    expect(r.ok ? "" : r.reason).toBe("값 12345678.123456781: 유효숫자가 너무 많아요 (15자리까지만 그려요)");
    expect(markdownHtml(fence("chart", raw))).toContain("유효숫자가 너무 많아요");
    expect(app(fence("chart", raw))).toContain("유효숫자가 너무 많아요");
    // A number inside a string is text, never counted.
    expect(parseVisualBlock("chart", spec("bar", "1,2").replace('"집계"', '"12345678.123456781"')).ok).toBe(
      true,
    );
    const ok = parsed(spec("bar", "1234567.12345678,1234567.12345679"));
    const t = chartTable(ok);
    expect(csvText(t.columns, t.rows)).toContain("가,1234567.12345678\r\n나,1234567.12345679");
    expect(chartLayout(ok, 360).hits.map((h) => h.tip.rows[0]!.value)).toEqual([
      "1,234,567.12345678",
      "1,234,567.12345679",
    ]);
  });

  it("a range exactly at the limit is drawn ([0.999999999, 1])", () => {
    const r = parseVisualBlock("chart", spec("line", "0.999999999,1"));
    expect(r.ok ? "" : r.reason).toBe("");
  });

  it("a donut's whole total: in the hole when it fits, else under the chart — and in the table", () => {
    const c = { ...parsed(spec("donut", "1234567890,12345")), unit: "원" } as InlineChart;
    for (const width of [360, 640]) {
      const texts = chartLayout(c, width)
        .shapes.filter((s) => s.k === "text")
        .map((s) => (s as { t: string }).t);
      expect(
        texts.some((t) => t === "1,234,580,235원" || t === "합계 1,234,580,235원"),
        String(width),
      ).toBe(true);
      expect(texts.some((t) => t.includes("…") && t.includes("1,234"))).toBe(false);
    }
    expect(chartTable(c).rows.at(-1)).toEqual(["합계", 1234580235, "100%"]);
  });

  it("neighbouring scatter tick labels never touch at 360px", () => {
    const c = parsed(
      JSON.stringify({
        type: "scatter",
        xUnit: "초",
        series: [
          {
            name: "측정",
            points: [
              { x: 1800000000, y: 20 },
              { x: 1800000010, y: 25 },
            ],
          },
        ],
      }),
    );
    const x = chartLayout(c, 360).axes.find((a) => a.side === "x")!;
    const shown = x.labels.map((_, i) => i).filter((i) => x.show?.[i] ?? true);
    for (let q = 1; q < shown.length; q++) {
      const [i, j] = [shown[q - 1]!, shown[q]!];
      expect(
        x.px[j]! - x.px[i]! - (textWidth(x.labels[i]!, 11) + textWidth(x.labels[j]!, 11)) / 2,
      ).toBeGreaterThanOrEqual(0);
    }
  });

  it("streaming in a quote: the next line's prefix keeps it pending; a blank line (any line break) ends it", () => {
    const before = `> \`\`\`stats\n> ${STAT}\n> `;
    expect(app(`${before}\`\`\``, true)).toContain('data-visual-state="drawn"');
    expect(app(before, true)).toContain('data-state="pending"');
    expect(app(`> \`\`\`stats\r\n> ${STAT}\r\n> `, true)).toContain('data-state="pending"');
    for (const nl of ["\n", "\r\n", "\r"])
      expect(app(`> \`\`\`stats${nl}> ${STAT}${nl}${nl}`, true), JSON.stringify(nl)).toContain(
        "닫히지 않았어요",
      );
  });

  it("refuses each earlier out-of-range input with its reason", () => {
    for (const [values, reason] of [
      ["1e-22,2e-22", "작아요"],
      ["5e-324,1e-323", "작아요"],
      ["1800000000000,1800000000010", "좁아요"],
      ["1.234567890123456e-7,1.234567890123457e-7", "유효숫자"],
    ] as const) {
      const r = parseVisualBlock("chart", spec("line", values));
      expect(r.ok ? "" : r.reason).toContain(reason);
    }
  });

  it("the citation check counts the LF-normalized length too", () => {
    for (const extra of [0, 1]) {
      const raw = `${" ".repeat(20000 - STAT.length - 1 + extra)}\r\n${STAT}`;
      const md = ["```stats", raw, "```"].join("\r\n");
      expect(uncitedUnits(md).length).toBe(1 - extra);
    }
  });
});

/** The area an SVG path encloses (M, L, circular A, Z — what slices are made of), arcs sampled finely. */
function pathArea(d: string): number {
  let total = 0;
  let pts: [number, number][] = [];
  let cur: [number, number] = [0, 0];
  const close = () => {
    let a = 0;
    for (let i = 0; i < pts.length; i++) {
      const [x0, y0] = pts[i]!;
      const [x1, y1] = pts[(i + 1) % pts.length]!;
      a += x0 * y1 - x1 * y0;
    }
    total += a / 2;
    pts = [];
  };
  for (const m of d.matchAll(/([MLAZ])([^MLAZ]*)/g)) {
    const n = (m[2] ?? "").trim().split(/[ ,]+/).filter(Boolean).map(Number);
    if (m[1] === "M") {
      if (pts.length) close();
      cur = [n[0]!, n[1]!];
      pts.push(cur);
    } else if (m[1] === "L") {
      cur = [n[0]!, n[1]!];
      pts.push(cur);
    } else if (m[1] === "A") {
      const [r0, , , large, sweep, x, y] = n as [number, number, number, number, number, number, number];
      const [x0, y0] = cur;
      if (x0 === x && y0 === y) continue; // an arc that ends where it starts is not drawn (SVG)
      const hx = (x0 - x) / 2;
      const hy = (y0 - y) / 2;
      let r = r0;
      const lam = (hx * hx + hy * hy) / (r * r);
      if (lam > 1) r *= Math.sqrt(lam);
      const sign = large !== sweep ? 1 : -1;
      const k = sign * Math.sqrt(Math.max(0, (r * r - hx * hx - hy * hy) / (hx * hx + hy * hy)));
      const cxp = k * hy;
      const cyp = -k * hx;
      const ccx = cxp + (x0 + x) / 2;
      const ccy = cyp + (y0 + y) / 2;
      const t1 = Math.atan2((hy - cyp) / r, (hx - cxp) / r);
      let dt = Math.atan2((-hy - cyp) / r, (-hx - cxp) / r) - t1;
      if (sweep === 0 && dt > 0) dt -= 2 * Math.PI;
      if (sweep === 1 && dt < 0) dt += 2 * Math.PI;
      for (let i = 1; i <= 256; i++) {
        const t = t1 + (dt * i) / 256;
        pts.push([ccx + r * Math.cos(t), ccy + r * Math.sin(t)]);
      }
      cur = [x, y];
    } else close();
  }
  if (pts.length) close();
  return Math.abs(total);
}

/** #265 review 5차의 회귀 사례. */
describe("review 5: near-full slices, edge labels, exact shares, list fences, unreadable tokens", () => {
  const spec = (type: string, values: string, extra: object = {}) => {
    const r = parseVisualBlock(
      "chart",
      `{"type":"${type}","labels":["A","B"],"series":[{"name":"S","values":[${values}]}]}`,
    );
    if (!r.ok) throw new Error(r.reason);
    return { ...r.block.spec, ...extra } as InlineChart;
  };
  const slices = (c: InlineChart, width: number) =>
    chartLayout(c, width).hits.map((h) => pathArea((h.area as { d: string }).d));

  it("a dominant slice keeps its area — pie and donut, near-full and full", () => {
    for (const type of ["pie", "donut"])
      for (const width of [360, 640]) {
        const whole = slices(spec(type, "1,1"), width).reduce((a, b) => a + b, 0);
        expect(whole).toBeGreaterThan(1000);
        for (const [values, share] of [
          ["99,1", 0.99],
          ["20000,1", 20000 / 20001],
          ["1234567890,12345", 1234567890 / 1234580235],
          ["5,0", 1],
        ] as const) {
          const area = slices(spec(type, values), width)[0]!;
          expect(area / whole, `${type} ${values} ${width}`).toBeCloseTo(share, 1);
        }
      }
  });

  it("every drawn label is inside the drawing — a long negative first tick of a horizontal bar too", () => {
    const l = chartLayout(spec("hbar", "-100000000,100000000", { unit: "천원" }), 360);
    const a = l.axes[0]!;
    expect(a.px[0]! - textWidth(a.labels[0]!, 11) / 2).toBeGreaterThanOrEqual(0);
    for (const s of l.shapes)
      if (s.k === "text") {
        const w = textWidth(s.t, s.size);
        const x0 = s.anchor === "start" ? s.x : s.anchor === "end" ? s.x - w : s.x - w / 2;
        expect(x0, s.t).toBeGreaterThanOrEqual(0);
        expect(x0 + w, s.t).toBeLessThanOrEqual(l.width);
      }
  });

  it("the same share whatever the scale, rounded half up (18.75% → 18.8%)", () => {
    const share = (v: string) => chartTable(spec("pie", v)).rows[0]![2];
    expect(share("0.15,0.65")).toBe("18.8%");
    expect(share("15,65")).toBe("18.8%");
  });

  it("a list item's fence ends when a new top-level quote begins; its own indentation keeps it open", () => {
    const s = `- \`\`\`stats\n  ${STAT}\n`;
    expect(app(`${s}> `, true)).toContain("닫히지 않았어요");
    expect(app(`${s}> \`\`\``, true)).toContain("닫히지 않았어요");
    expect(app(`${s}  `, true)).toContain('data-state="pending"');
    expect(app(s, true)).toContain('data-state="pending"');
  });

  it("a nonzero token a double reads as 0 (or Infinity) is refused, on every side", () => {
    for (const [token, reason] of [
      ["1e-400", "값이 너무 작아요"],
      ["1e400", "값이 너무 커요"],
    ] as const) {
      const json = `{"type":"bar","labels":["A","B"],"series":[{"name":"S","values":[${token},1]}]}`;
      const r = parseVisualBlock("chart", json);
      expect(r.ok ? "" : r.reason).toBe(
        `값 ${token}: ${reason} (${reason.includes("작") ? "0이 아니면 절댓값 0.000000001 이상만 그려요" : "절댓값 1,000조 이하만 그려요"})`,
      );
      const doc = fence("chart", json);
      expect(app(doc)).toContain("그리지 못했어요");
      expect(markdownHtml(doc)).toContain("그리지 못했어요");
      expect(uncitedUnits(doc)).toHaveLength(0);
    }
  });
});

/** #265 review 6차의 회귀 사례. */
describe("review 6: source lines, scatter targets, indented quotes, CR sentences, hbar captions", () => {
  const card = ["```stats", STAT, "```"].join("\n");
  const missing = (t: string) => uncitedUnits(t).map((r) => t.slice(r.start, r.end));

  it("only a `출처:` line under a card cites it — a `※` note does not", () => {
    expect(missing(`${card}\n\n출처: 통계[1]`)).toEqual([]);
    expect(missing(`${card}\n\n사무실은 금요일에 문을 닫습니다[1].`)).toContain(card);
    expect(missing(`${card}\n\n※ 사무실은 금요일에 문을 닫습니다[1].`)).toContain(card);
    // A table keeps its own captions (`※`, `표 1.` …).
    const table = "| a | b |\n|---|---|\n| 1 | 2 |";
    expect(missing(`${table}\n\n※ 자료: 통계[1]`)).toEqual([]);
  });

  it("the centre of every drawn scatter point is that point's own hover target (app and server)", () => {
    const s = {
      type: "scatter",
      series: [
        {
          name: "측정",
          points: [
            { x: 0, y: 0 },
            { x: 40, y: 5, label: "A" },
            { x: 43, y: 5, label: "B" },
            { x: 100, y: 10 },
          ],
        },
      ],
    };
    const r = parseVisualBlock("chart", JSON.stringify(s));
    if (!r.ok) throw new Error(r.reason);
    const l = chartLayout(r.block.spec as InlineChart, 360);
    for (const [i, h] of l.hits.entries()) {
      const covering = l.hits.map((o, j) => ({ j, o })).filter(({ o }) => inTarget(o.area, h.at.x, h.at.y));
      expect(
        covering.map((x) => x.j),
        `point ${i}`,
      ).toEqual([i]);
    }
    const svg = svgMarkup(l, () => "#000", { titles: true });
    const targets = [...svg.matchAll(/<path d="[^"]+" style="fill:transparent"><title>([^\n<]+)/g)];
    expect(targets.map((m) => m[1])).toEqual(["측정", "A", "B", "측정"]);
  });

  it("streaming: an indented ` > ` is the same quote — still pending until its closing fence", () => {
    const live = ["> ```stats", `> ${STAT}`, " > "].join("\n");
    expect(app(live, true)).toContain('data-state="pending"');
    expect(app(`${live}\`\`\``, true)).toContain('data-visual-state="drawn"');
    expect(markdownHtml(`${live}\`\`\``)).toContain('class="vz vz-stats"');
    // Back out of the quote (a new top-level paragraph line has begun): ended.
    expect(app(["> ```stats", `> ${STAT}`, "", ""].join("\n"), true)).toContain("닫히지 않았어요");
  });

  it("the sentence right before a card: LF, CRLF and CR read alike", () => {
    for (const nl of ["\n", "\r\n", "\r"]) {
      const block = card.replaceAll("\n", nl);
      const t = ["지난달 결과[1]", "이번 달 매출", "", block].join(nl);
      expect(
        citationUnits(t).some((u) => u.visual === "stats"),
        JSON.stringify(nl),
      ).toBe(true);
      expect(missing(t), JSON.stringify(nl)).toEqual([block]);
    }
  });

  it("a horizontal bar names its categories without the value unit; the unit goes with the values", () => {
    const s = {
      type: "hbar",
      labels: ["1분기", "2분기"],
      xLabel: "분기",
      unit: "원",
      series: [{ name: "매출", values: [120, 150] }],
    };
    const r = parseVisualBlock("chart", JSON.stringify(s));
    if (!r.ok) throw new Error(r.reason);
    expect(chartTable(r.block.spec as InlineChart).columns).toEqual(["분기", "매출 (원)"]);
    const texts = chartLayout(r.block.spec as InlineChart, 360)
      .shapes.filter((x) => x.k === "text")
      .map((x) => (x as { t: string }).t);
    expect(texts).toContain("분기");
    expect(texts).toContain("단위: 원");
    expect(texts).not.toContain("분기 (원)");
    const html = markdownHtml(fence("chart", JSON.stringify(s)));
    expect(html).not.toContain(">분기 (원)</text>");
    expect(html).toContain(">단위: 원</text>");
  });
});

/** Whether a point is inside a hover target (a circle or a polygon path). */
function inTarget(
  a: { k: string; cx?: number; cy?: number; r?: number; d?: string },
  x: number,
  y: number,
): boolean {
  if (a.k === "circle") return Math.hypot(a.cx! - x, a.cy! - y) <= a.r!;
  if (a.k !== "path") return false;
  const pts = [...a.d!.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map(
    (m) => [Number(m[1]), Number(m[2])] as const,
  );
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]!;
    const [xj, yj] = pts[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** #265 review 7차의 회귀 사례. */
describe("review 7: tooltips inside the card, nearest-point targets, list + quote streaming, long source links", () => {
  it("a tooltip with five or eight series stays inside a 360px drawing", () => {
    for (const count of [5, 8]) {
      const spec = {
        type: "bar",
        labels: ["1분기", "2분기", "3분기"],
        series: Array.from({ length: count }, (_, i) => ({ name: `팀${i + 1}`, values: [50, 100 - i, 0] })),
      };
      const r = parseVisualBlock("chart", JSON.stringify(spec));
      if (!r.ok) throw new Error(r.reason);
      const l = chartLayout(r.block.spec as InlineChart, 360);
      // The tooltip's height: a title and a row per series at 12px × 1.45, plus padding and border.
      const size = { w: 130, h: Math.round((count + 1) * 12 * 1.45 + 18) };
      for (const hit of l.hits) {
        const p = tipPlacement(hit.at, size, l);
        expect(p.top, `${count} top`).toBeGreaterThanOrEqual(2);
        expect(p.top + size.h, `${count} bottom`).toBeLessThanOrEqual(l.height - 2);
        expect(p.left).toBeGreaterThanOrEqual(4);
        expect(p.left + size.w).toBeLessThanOrEqual(l.width - 4);
      }
      // One taller than the drawing starts at its top and runs on below it, whole (the figure does not clip it).
      const tall = tipPlacement(l.hits[0]!.at, { w: 130, h: l.height * 2 }, l);
      expect(tall.top).toBe(2);
    }
  });

  it("the visible part of a scatter point outside its neighbour selects it (app and public narrow SVG)", () => {
    const spec = {
      type: "scatter",
      series: [
        {
          name: "측정",
          points: [
            { x: 0, y: 0 },
            { x: 42, y: 5, label: "B" },
            { x: 40, y: 5, label: "A" },
            { x: 100, y: 10 },
          ],
        },
      ],
    };
    const r = parseVisualBlock("chart", JSON.stringify(spec));
    if (!r.ok) throw new Error(r.reason);
    for (const width of [360, 720]) {
      const l = chartLayout(r.block.spec as InlineChart, width);
      const a = l.hits[2]!.at;
      // Left of A's centre (B is to its right): on A's drawn disc, not on B's.
      for (const dx of [-3.2, -1, 0]) {
        const hits = l.hits.filter((h) => inTarget(h.area, a.x + dx, a.y)).map((h) => h.tip.title);
        expect(hits, `${width} ${dx}`).toEqual(["A"]);
      }
      const b = l.hits[1]!.at;
      expect(l.hits.filter((h) => inTarget(h.area, b.x, b.y)).map((h) => h.tip.title)).toEqual(["B"]);
    }
    const html = markdownHtml(fence("chart", JSON.stringify(spec)));
    const narrow = html.split('<div class="vz-n">')[1]!.split("</svg>")[0]!;
    const targets = [...narrow.matchAll(/<path d="([^"]+)" style="fill:transparent"><title>([^\n<]+)/g)];
    const l360 = chartLayout(r.block.spec as InlineChart, 360);
    const a = l360.hits[2]!.at;
    expect(targets.filter((m) => inTarget({ k: "path", d: m[1]! }, a.x - 3.2, a.y)).map((m) => m[2])).toEqual(
      ["A"],
    );
  });

  it("streaming in a quote inside a list item: its own indentation continues; a top-level quote ends it", () => {
    const ordered = ["10. > ```stats", `    > ${STAT}`, "    > "].join("\n");
    expect(app(ordered, true)).toContain('data-state="pending"');
    expect(app(`${ordered}\`\`\``, true)).toContain('data-visual-state="drawn"');
    expect(markdownHtml(`${ordered}\`\`\``)).toContain('class="vz vz-stats"');
    const left = ["- > ```stats", `  > ${STAT}`, "> "].join("\n");
    expect(app(left, true)).toContain("닫히지 않았어요");
    expect(app(`${left}\`\`\``, true)).toContain("닫히지 않았어요");
    expect(markdownHtml(`${left}\`\`\``)).not.toContain('class="vz vz-stats"');
    // A list that begins with U+FEFF (#370): the parser's byte order mark, no column of the item's indentation — the
    // same as without it, while streaming and once closed.
    const bom = "\uFEFF";
    expect(app(`${bom}${ordered}`, true)).toContain('data-state="pending"');
    expect(app(`${bom}${ordered}\`\`\``, true)).toContain('data-visual-state="drawn"');
    const dash = ["- > ```stats", `  > ${STAT}`, "  > "].join("\n");
    expect(app(dash, true)).toContain('data-state="pending"');
    expect(app(`${bom}${dash}`, true)).toContain('data-state="pending"');
    expect(app(`${bom}${left}`, true)).toContain("닫히지 않았어요");
    // Earlier cases still hold.
    expect(app(["> ```stats", `> ${STAT}`, " > "].join("\n"), true)).toContain('data-state="pending"');
    expect(app(`- \`\`\`stats\n  ${STAT}\n> `, true)).toContain("닫히지 않았어요");
    expect(app(`- \`\`\`stats\n  ${STAT}\n  `, true)).toContain('data-state="pending"');
  });

  it("a `출처:` line under a card cites it however long its link's address", () => {
    const card = ["```stats", STAT, "```"].join("\n");
    for (const url of [
      "https://example.org/report",
      `https://example.org/reports/${encodeURIComponent("지역별 사업체 분기 매출액 조사 결과 통계표")}`,
    ]) {
      const t = `${card}\n출처: [분기 통계](${url}) [1]`;
      expect(uncitedUnits(t), url.length.toString()).toEqual([]);
    }
  });
});

/** #265 review 8차의 회귀 사례. */
describe("review 8: visible source markers, a single series' name, list ancestry, tall tooltips, one bar", () => {
  const card = ["```stats", STAT, "```"].join("\n");

  it("a `출처:` line cites a card only by a marker the reader sees there", () => {
    const missing = (t: string) => uncitedUnits(t).map((r) => t.slice(r.start, r.end));
    expect(missing(`${card}\n출처: [분기 통계](https://example.org/report) [1]`)).toEqual([]);
    // A reference link's label is a link, not a citation.
    expect(missing(`${card}\n출처: [분기 통계][1]\n\n[1]: https://example.org/report`)).toContain(card);
    // `[1]` only inside the link's address.
    const url = `https://example.org/reports/[1]/${encodeURIComponent("지역별 사업체 분기 매출액 조사 결과 통계표")}`;
    expect(missing(`${card}\n출처: [분기 통계](${url})`)).toContain(card);
    // A visible marker at the end of a long line (a 225-character address before it).
    const long = `https://example.org/reports/${encodeURIComponent("지역별 사업체 분기 매출액 조사 결과 통계표")}`;
    const line = `출처: [분기 통계](${long}) [1]`;
    expect(line.length).toBeGreaterThan(200);
    expect(missing(`${card}\n${line}`)).toEqual([]);
  });

  it("one series without a title or a value-axis name: its name is in the drawing (saved file and server print)", () => {
    const spec = (name: string) => ({
      type: "bar",
      labels: ["1분기", "2분기"],
      unit: "원",
      series: [{ name, values: [120, 150] }],
    });
    const drawn = (name: string) => {
      const r = parseVisualBlock("chart", JSON.stringify(spec(name)));
      if (!r.ok) throw new Error(r.reason);
      return svgMarkup(chartLayout(r.block.spec as InlineChart, 360), () => "#222", { background: "#fff" });
    };
    expect(drawn("매출")).toContain(">매출</text>");
    expect(drawn("매출")).not.toBe(drawn("영업이익"));
    const printed = (name: string) =>
      markdownHtml(fence("chart", JSON.stringify(spec(name))))
        .split('<div class="vz-n">')[0]!
        .replace(/<title>[\s\S]*?<\/title>/g, "");
    expect(printed("매출")).toContain(">매출</text>");
    expect(printed("매출")).not.toBe(printed("영업이익"));
  });

  it("streaming: a fence in a quote under a list item begun on an earlier line keeps the item's indentation", () => {
    const ordered = ["10. 매출", "    > ```stats", `    > ${STAT}`, "    > "].join("\n");
    expect(app(`${ordered}\`\`\``, true)).toContain('data-visual-state="drawn"');
    expect(markdownHtml(`${ordered}\`\`\``)).toContain('class="vz vz-stats"');
    expect(app(ordered, true)).toContain('data-state="pending"');
    const bullet = ["- 매출", "  > ```stats", `  > ${STAT}`, "> "].join("\n");
    expect(markdownHtml(`${bullet}\`\`\``)).not.toContain('class="vz vz-stats"');
    expect(app(bullet, true)).toContain("닫히지 않았어요");
  });

  it("a marked card has one warning bar on screen (the answer's own, outside the card)", () => {
    const vcss = fs.readFileSync(new URL("../src/chat/visual/visual.css", import.meta.url), "utf8");
    const ccss = fs.readFileSync(new URL("../src/citations/citations.css", import.meta.url), "utf8");
    expect(ccss).toMatch(/\.md \.cite-missing-block::before\s*\{[^}]*left: -8px;/);
    // No second bar of the card's own (an inset shadow) on screen.
    expect(vcss).not.toMatch(/cite-missing-block[^{]*\{[^}]*box-shadow/);
    expect(vcss).toMatch(/\.vz-chart \{\s*overflow: visible;/);
  });
});

/** #265 review 9차의 회귀 사례. */
describe("review 9: one citation rule for drawings, task items, exact stacks, names", () => {
  const card = ["```stats", STAT, "```"].join("\n");
  const tool = { type: "tool_call" as const, id: "t", name: "web_fetch", input: {} };
  const tx = (text: string) => ({ type: "text" as const, text });
  const missingOf = (parts: Parameters<typeof missingUnits>[1]) => {
    const all = answerText(parts);
    return missingUnits(all, parts).map((r) => all.slice(r.start, r.end));
  };

  it("a `출처:` line under a card in the text part after a tool call cites it (part boundaries as the screen's)", () => {
    for (const lead of ["자료를 확인할게요.\n", "자료를 확인할게요."])
      expect(
        missingOf([tx(lead), tool, tx(`${card}\n출처: 분기 통계 [1]`)]),
        JSON.stringify(lead),
      ).not.toContain(card);
  });

  it("a sentence before a card with only a reference link `[분기 통계][1]` does not cite it", () => {
    const parts = [tool, tx(`집계 근거는 [분기 통계][1].\n\n${card}\n\n[1]: https://example.org/report`)];
    expect(missingOf(parts)).toContain(card);
    // A visible marker there does.
    expect(missingOf([tool, tx(`집계 근거는 분기 통계예요[1].\n\n${card}`)])).not.toContain(card);
  });

  it("streaming under list items of every kind: pending exactly when the next line would continue the fence", () => {
    const cases = [
      ["check box", "- [x] 집계", "  > ", "  > "],
      ["strong", "- **집계**", "  > ", "  > "],
      ["quote changing indentation", "  > - 집계", ">   > ", ">   > "],
      ["tab indent", "- 집계", "\t> ", "\t> "],
      ["extra fence indent", "-     예시", "  > ", "  > "],
      ["blank list opening", "10.", "    > ", "    > "],
      ["link definition first", "- [r]: https://example.org", "    > ", "  > "],
      ["footnote", "자료[^a]\n\n[^a]: 집계", "    > ", "    > "],
    ] as const;
    for (const [name, first, prefix, tail] of cases) {
      const t = [first, `${prefix}\`\`\`stats`, `${prefix}${STAT}`, tail].join("\n");
      const closes = markdownHtml(`${t}\`\`\``).includes('class="vz vz-stats"');
      const drawn = app(`${t}\`\`\``, true).includes('data-visual-state="drawn"');
      expect(closes, name).toBe(drawn);
      // Both directions (review 10): pending exactly when the next line could still close the fence.
      if (closes) expect(app(t, true), name).toContain('data-state="pending"');
      else expect(app(t, true), name).not.toContain('data-state="pending"');
    }
  });

  it("stacks reaching the same total reach the same level (exact sums on the axis and the bars)", () => {
    const ticks = (vals: number[]) => {
      const spec = {
        type: "stacked",
        labels: ["1분기", "2분기"],
        series: vals.map((x, i) => ({ name: `항목${i}`, values: [x, x] })),
      };
      const r = parseVisualBlock("chart", JSON.stringify(spec));
      if (!r.ok) throw new Error(r.reason);
      return chartLayout(r.block.spec as InlineChart, 360).axes[0]!.ticks;
    };
    expect(ticks([0.1, 0.2])).toEqual(ticks([0.15, 0.15]));
  });

  it("the accessible name says which measure a single series is; a scatter's table and CSV name its series", () => {
    const bar = (name: string) =>
      chartLayout(
        {
          type: "bar",
          unit: "원",
          labels: ["1분기", "2분기"],
          series: [{ name, values: [120, 150] }],
        } as InlineChart,
        360,
      ).label;
    expect(bar("매출")).toContain("매출");
    expect(bar("매출")).not.toBe(bar("영업이익"));
    const csv = (name: string) => {
      const t = chartTable({
        type: "scatter",
        series: [
          {
            name,
            points: [
              { x: 10, y: 40 },
              { x: 20, y: 50 },
            ],
          },
        ],
      } as InlineChart);
      return csvText(t.columns, t.rows);
    };
    expect(csv("강남점")).toContain("강남점");
    expect(csv("강남점")).not.toBe(csv("성수점"));
  });
});

describe("review 10 (replan 2): judged on the visible text; chips and the check one set", () => {
  const card = fence("stats", STAT);
  const tool = { type: "tool_call", id: "t", name: "web_fetch", input: {} } as unknown as MessagePart;
  const tx = (text: string) => ({ type: "text", text }) as MessagePart;
  /** The answer on screen with a verified source [1]: chips drawn, and whether the card is marked. */
  const observed = (parts: MessagePart[]) => {
    const note = citationNote("r", parts, {
      forRun: () => [
        {
          id: "r1",
          n: 1,
          status: "verified",
          sourceId: "s1",
          snippet: "통계 보고서 수치",
          source: {
            id: "s1",
            title: "분기 통계",
            site: "통계",
            url: "https://example.org/report",
            publishedAt: null,
          },
        },
      ],
    } as never)!;
    const cite = {
      numbers: new Set(note.markers.map((x) => x.n)),
      markers: note.markers,
      missing: note.missing,
      markId: "r",
      render: () => createElement("sup", { "data-chip": "yes" }),
    };
    let offset = 0;
    const html = parts
      .flatMap((p) => {
        if (p.type !== "text") return [];
        const x = renderToStaticMarkup(createElement(Markdown, { text: p.text, visual: true, offset, cite }));
        offset += p.text.length;
        return [x];
      })
      .join("");
    return {
      chips: (html.match(/data-chip/g) ?? []).length,
      warning: /vz vz-stats cite-missing-block/.test(html),
      drawn: html.includes('data-visual-state="drawn"'),
    };
  };

  it("a `출처` line counts by what it shows: the word bold, or the word and its colon", () => {
    for (const caption of [
      "출처: 분기 통계 [1]",
      "**출처:** 분기 통계 [1]",
      "**출처**: 분기 통계 [1]",
      "_출처_ : 분기 통계 [1]",
    ]) {
      const z = observed([tool, tx(`${card}\n${caption}`)]);
      expect(z.drawn, caption).toBe(true);
      expect(z.chips, caption).toBe(1);
      expect(z.warning, caption).toBe(false);
    }
    // Still only a `출처` line: a `**참고**: … [1]` line under it does not cite the card.
    expect(observed([tool, tx(`${card}\n**참고**: 분기 통계 [1]`)]).warning).toBe(true);
  });

  it("a link's address never cuts the sentence before a card (`?` in a query string)", () => {
    for (const link of [
      "[원문](https://example.org/report)",
      "[원문](https://example.org/report?year=2026)",
      "<https://example.org/a?b=1>",
    ]) {
      const z = observed([tool, tx(`분기 집계 [1] (${link}).\n\n${card}`)]);
      expect(z.chips, link).toBe(1);
      expect(z.warning, link).toBe(false);
    }
    // The last sentence is still the last one shown: an earlier sentence's marker does not cite the card.
    expect(observed([tool, tx(`분기 집계 [1]. 지점별 값은 아래와 같다.\n\n${card}`)]).warning).toBe(true);
  });

  it("no chip inside a link (its text or an autolink's address), and the check agrees", () => {
    for (const link of ["[분기 통계 [1]](https://example.org)", "<https://example.org/archives/[1]/>"]) {
      const z = observed([tool, tx(`${card}\n출처: ${link}`)]);
      expect(z.chips, link).toBe(0);
      expect(z.warning, link).toBe(true);
    }
  });

  it("entities beside a real marker: the real `[1]` is a chip, `&#91;2&#93;` is none", () => {
    const z = observed([tool, tx(`${card}\n출처: 보고서 &#91;2&#93; 수치 [1]`)]);
    expect(z.warning).toBe(false);
    expect(z.chips).toBe(1);
    const t = `${card}\n출처: 보고서 &#91;1&#93; \\[1\\] 수치`;
    expect(shownMarkers(t)).toEqual([]);
    expect(observed([tool, tx(t)]).warning).toBe(true);
  });

  it("a two-level list: pending exactly when the fence can still close (2 spaces ends it, 4 or 6 go on)", () => {
    const head = "- 판매\n  - 지역별";
    for (const [tail, canClose] of [
      ["  > ", false],
      ["    > ", true],
      ["      > ", true],
    ] as const) {
      const t = [head, `    > \`\`\`stats`, `    > ${STAT}`, tail].join("\n");
      expect(app(`${t}\`\`\``, true).includes('data-visual-state="drawn"'), tail).toBe(canClose);
      expect(markdownHtml(`${t}\`\`\``).includes('class="vz vz-stats"'), tail).toBe(canClose);
      expect(app(t, true).includes('data-state="pending"'), tail).toBe(canClose);
    }
  });

  it("a single series is named in the drawing and its accessible name even when its axes are named", () => {
    const render = (name: string) => {
      const s = {
        type: "scatter",
        xLabel: "방문자 수",
        yLabel: "매출",
        unit: "만 원",
        series: [
          {
            name,
            points: [
              { x: 10, y: 40 },
              { x: 20, y: 50 },
            ],
          },
        ],
      } as unknown as InlineChart;
      expect(parseVisualBlock("chart", JSON.stringify(s)).ok).toBe(true);
      const l = chartLayout(s, 360);
      const print = markdownHtml(fence("chart", JSON.stringify(s)))
        .split("<details")[0]!
        .replace(/<title>[\s\S]*?<\/title>/g, "");
      return { svg: svgMarkup(l, () => "#222", { background: "#fff" }), print, label: l.label };
    };
    const a = render("강남점");
    const b = render("성수점");
    expect(a.svg).not.toBe(b.svg);
    expect(a.svg).toContain("강남점");
    expect(a.print).toContain("강남점");
    expect(a.label).toContain("강남점");
    // A bar chart too.
    const bar = { ...chart("bar", [1, 2]), yLabel: "매출" } as InlineChart;
    expect(chartLayout(bar, 360).label).toContain("실적");
  });

  it("a stack's top tick covers its exact total (`20000000 + 40000000 + 1e-9`)", () => {
    const vs = [20000000, 40000000, 1e-9];
    const s = {
      type: "stacked",
      labels: ["합계"],
      series: vs.map((x, i) => ({ name: `계열${i}`, values: [x] })),
    } as unknown as InlineChart;
    expect(parseVisualBlock("chart", JSON.stringify(s)).ok).toBe(true);
    const l = chartLayout(s, 360);
    expect(l.hits[0]!.tip.rows.at(-1)!.value).toBe("60,000,000.000000001");
    const top = String(l.axes[0]!.ticks.at(-1)!);
    const [int, frac = ""] = top.split(".");
    expect(
      BigInt(int!) * 1000000000n + BigInt(frac.padEnd(9, "0").slice(0, 9) || "0"),
    ).toBeGreaterThanOrEqual(60000000000000001n);
  });
});

describe("review 11: one per-part parse for markers, chips, sentences and the line after — every unit", () => {
  const card = fence("stats", STAT);
  const tool = (id = "t") =>
    ({ type: "tool_call", id, name: "web_fetch", input: {} }) as unknown as MessagePart;
  const tx = (text: string) => ({ type: "text", text }) as MessagePart;
  const observed = (parts: MessagePart[]) => {
    const all = answerText(parts);
    const note = citationNote("r", parts, {
      forRun: () => [
        {
          id: "r1",
          n: 1,
          status: "verified",
          sourceId: "s1",
          snippet: "통계 보고서 수치",
          source: {
            id: "s1",
            title: "분기 통계",
            site: "통계",
            url: "https://example.org/report",
            publishedAt: null,
          },
        },
      ],
    } as never)!;
    const cite = {
      numbers: new Set(note.markers.map((x) => x.n)),
      markers: note.markers,
      missing: note.missing,
      markId: "r",
      render: () => createElement("sup", { "data-chip": "yes" }),
    };
    let offset = 0;
    const html = parts
      .flatMap((p) => {
        if (p.type !== "text") return [];
        const x = renderToStaticMarkup(createElement(Markdown, { text: p.text, visual: true, offset, cite }));
        offset += p.text.length;
        return [x];
      })
      .join("");
    return {
      chips: (html.match(/data-chip/g) ?? []).length,
      warning: /vz vz-stats cite-missing-block/.test(html),
      targets: (html.match(/data-cite-missing="r"/g) ?? []).length,
      missing: note.missing.map((x) => all.slice(x.start, x.end)),
      drawn: html.includes('data-visual-state="drawn"'),
      html,
    };
  };
  const see = (text: string) => observed([tool(), tx(text)]);

  it("a tool call between parts: a part's last `[1]` before the next part's `(` is a marker, not a link", () => {
    const first = `작년 매출은 2억 원입니다[1].\n\n이번 분기 매출입니다.\n\n${card}\n출처: 분기 보고서 [1]`;
    for (const next of ["잠정 집계입니다.", "(잠정 집계입니다.)"]) {
      const z = observed([tool(), tx(first), tool("t2"), tx(next)]);
      expect(z.drawn, next).toBe(true);
      expect(z.chips, next).toBe(2);
      expect(z.warning, next).toBe(false);
    }
  });

  it("a paragraph or a table cited only inside a link's words: no chip, and missing (as a card's line)", () => {
    const link = "[보고서 [1]](https://example.org)";
    for (const t of [
      `연매출은 3억 원입니다 ${link}.`,
      `| 지표 | 금액 |\n|---|---|\n| 매출 | 3억 원 ${link} |`,
    ]) {
      const z = see(t);
      expect(z.chips, t).toBe(0);
      expect(z.missing, t).toHaveLength(1);
      expect(z.targets, t).toBe(1);
    }
    // The same words with the marker outside the link: a chip, and cited.
    const ok = see(`연매출은 3억 원입니다 [보고서](https://example.org) [1].`);
    expect(ok.chips).toBe(1);
    expect(ok.missing).toHaveLength(0);
  });

  it("a link's own words end their sentence; only an address shown as text does not", () => {
    for (const label of ["확정입니다.", "[확정입니다.](https://example.org)"]) {
      const z = see(`작년 집계 [1]은 ${label} 올해는 잠정치입니다.\n\n${card}`);
      expect(z.chips, label).toBe(1);
      expect(z.warning, label).toBe(true);
    }
    const url = see(`분기 집계는 https://example.org/a?b=1 에 있습니다 [1].\n\n${card}`);
    expect(url.warning).toBe(false);
  });

  it("the line after a card is its first visible line: a table's header row, an image's `🖼` label", () => {
    const table = see(`${card}\n\n| 출처: | 금액 |\n|---|---|\n| 별도 항목 [1] | 3억 |`);
    expect(table.drawn).toBe(true);
    expect(table.chips).toBe(1);
    expect(table.warning).toBe(true);
    const cited = see(`${card}\n\n| 출처: 분기 통계 [1] | 금액 |\n|---|---|\n| 별도 항목 | 3억 |`);
    expect(cited.warning).toBe(false);
    const image = see(`${card}\n![참고](/image.png) 출처: 기관 [1]`);
    expect(image.html).toContain("imglink");
    expect(image.chips).toBe(1);
    expect(image.warning).toBe(true);
  });

  it("literal brackets and entities: `\\[1]` is none; a real `[1]` beside entities is a chip (callouts too)", () => {
    const escaped = see(`${card}\n출처: 항목 \\[1]`);
    expect(escaped.chips).toBe(0);
    expect(escaped.warning).toBe(true);
    const callout = see(`> [!NOTE]\n> 근거 &#91;2&#93; 보고서 [1].\n\n${card}`);
    expect(callout.html).toContain("callout-note");
    expect(callout.chips).toBe(1);
    expect(callout.warning).toBe(false);
    for (const line of [
      "출처: &amp;amp; &#91;2&#93; 보고서 [1]",
      "출처: &copy; &#128512; &#91;2&#93; 보고서 [1]",
    ]) {
      const z = see(`${card}\n${line}`);
      expect(z.chips, line).toBe(1);
      expect(z.warning, line).toBe(false);
    }
  });

  it("one series' name: under a title in the drawing and its name; in the name when only the axis shows it", () => {
    const build = (name: string) => {
      const s = {
        type: "scatter",
        title: "방문자 수와 매출",
        xLabel: "방문자 수",
        yLabel: "매출",
        unit: "만 원",
        series: [
          {
            name,
            points: [
              { x: 10, y: 40 },
              { x: 20, y: 50 },
            ],
          },
        ],
      } as unknown as InlineChart;
      const l = chartLayout(s, 360);
      const print = markdownHtml(fence("chart", JSON.stringify(s)))
        .split("<details")[0]!
        .replace(/<title>[\s\S]*?<\/title>/g, "");
      return { svg: svgMarkup(l, () => "#222", { background: "#fff" }), print, label: l.label };
    };
    const a = build("강남점");
    const b = build("성수점");
    expect(a.svg).not.toBe(b.svg);
    expect(a.print).not.toBe(b.print);
    expect(a.svg).toContain("강남점");
    expect(a.label).toContain("방문자 수와 매출");
    expect(a.label).toContain("강남점");
    for (const name of ["매출", "영업이익"]) {
      const s = {
        type: "bar",
        labels: ["1분기", "2분기"],
        yLabel: name,
        series: [{ name, values: [10, 20] }],
      };
      const raw = JSON.stringify(s);
      const tags = [
        app(fence("chart", raw)),
        markdownHtml(fence("chart", raw)),
        svgMarkup(chartLayout(s as InlineChart, 360), () => "#777"),
      ].map((h) => /<svg[^>]*role="img"[^>]*aria-label="([^"]+)"/.exec(h)?.[1]);
      for (const label of tags) expect(label, name).toContain(name);
      // Shown once in the drawing: on the axis, not again as a title.
      const texts = chartLayout(s as InlineChart, 360).shapes.filter((x) => x.k === "text" && x.t === name);
      expect(texts, name).toHaveLength(1);
    }
  });
});

describe("review 12: block boundaries, per-part carry-over, a single series always named, shown footnotes", () => {
  const card = fence("stats", STAT);
  const tool = (name = "web_fetch") =>
    ({ type: "tool_call", id: name, name, input: {} }) as unknown as MessagePart;
  const tx = (text: string) => ({ type: "text", text }) as MessagePart;
  const observed = (parts: MessagePart[]) => {
    const note = citationNote("r", parts, {
      forRun: () => [
        {
          id: "r1",
          n: 1,
          status: "verified",
          sourceId: "s1",
          snippet: "통계 보고서 수치",
          source: {
            id: "s1",
            title: "분기 통계",
            site: "통계",
            url: "https://example.org/report",
            publishedAt: null,
          },
        },
      ],
    } as never)!;
    const cite = {
      numbers: new Set(note.markers.map((x) => x.n)),
      markers: note.markers,
      missing: note.missing,
      markId: "r",
      render: () => createElement("sup", { "data-chip": "yes" }),
    };
    let offset = 0;
    const html = parts
      .flatMap((p) => {
        if (p.type !== "text") return [];
        const x = renderToStaticMarkup(createElement(Markdown, { text: p.text, visual: true, offset, cite }));
        offset += p.text.length;
        return [x];
      })
      .join("");
    return {
      note,
      chips: (html.match(/data-chip/g) ?? []).length,
      warning: /vz vz-stats cite-missing-block/.test(html),
      drawn: html.includes('data-visual-state="drawn"'),
    };
  };
  const see = (text: string) => observed([tool(), tx(text)]);

  it("the `출처:` line under a card cites it with or without a blank line before the fence, with definitions, CRLF", () => {
    const cases = [
      `분기별 실적입니다.\n\n${card}\n출처: 분기 보고서 [1]`,
      `분기별 실적입니다.\n${card}\n출처: 분기 보고서 [1]`,
      `[분기 보고서][r]입니다.\n\n${card}\n출처: 분기 보고서 [1]\n\n[r]: https://example.org/`,
      `[분기 보고서][r]입니다.\n${card}\n출처: 분기 보고서 [1]\n\n[r]: https://example.org/`,
      `분기별 실적입니다.\r\n${fence("stats", STAT, "\r\n")}\r\n출처: 분기 보고서 [1]`,
      `분기별 실적입니다.\r\n\r\n${fence("stats", STAT, "\r\n")}\r\n**출처**: 분기 보고서 [1]`,
    ];
    for (const t of cases) {
      const z = see(t);
      expect(z.drawn, JSON.stringify(t)).toBe(true);
      expect(z.chips, JSON.stringify(t)).toBe(1);
      expect(z.warning, JSON.stringify(t)).toBe(false);
    }
    // Still the paragraph's own first line: a second line `출처:` does not cite it.
    expect(see(`분기별 실적입니다.\n${card}\n참고 자료입니다.\n출처: 분기 보고서 [1]`).warning).toBe(true);
  });

  it("a carried-over file citation under a card survives a tool call and a next part", () => {
    const previous = {
      n: 1,
      status: "verified",
      fileId: "f",
      citationId: "c1",
      sourceId: null,
      title: "분기 보고서.pdf",
      site: "12쪽",
      quote: "이전 분기 매출은 3억 원",
      url: null,
      publishedAt: null,
    };
    const row = {
      id: "c1",
      fileId: "f",
      status: "verified",
      sourceId: null,
      snippet: previous.quote,
      locator: null,
      unitHash: null,
    };
    const store = { forRun: () => [], rowFor: () => row };
    const carry = {
      conversationId: "c",
      userId: "u",
      previous: () => [previous],
      recheckFile: () => ({
        status: "verified",
        file: { name: previous.title },
        quote: row.snippet,
        locator: null,
      }),
    };
    for (const next of ["", "(잠정 집계입니다.)", "잠정 집계입니다."]) {
      const parts = [tx(`${card}\n출처: 분기 보고서 [1]`), tool("mcp__agentlee__artifact_create"), tx(next)];
      const note = citationNote("next", parts, store as never, carry as never);
      expect(note?.citations[0]?.fileId, next).toBe("f");
      expect(note?.citations[0]?.status, next).toBe("verified");
    }
  });

  it("one series is named under any title (a title naming both places too), and in its accessible name", () => {
    const draw = (name: string, title: string) => {
      const s = {
        type: "scatter",
        title,
        xLabel: "방문자 수",
        yLabel: "매출",
        series: [
          {
            name,
            points: [
              { x: 10, y: 1 },
              { x: 20, y: 2 },
            ],
          },
        ],
      } as unknown as InlineChart;
      const l = chartLayout(s, 360);
      return {
        label: l.label,
        texts: l.shapes.flatMap((x) => (x.k === "text" ? [x.t] : [])),
        svg: svgMarkup(l, () => "#222"),
      };
    };
    const a = draw("강남점", "강남점·성수점 방문자 수와 매출");
    const b = draw("성수점", "강남점·성수점 방문자 수와 매출");
    expect(a.svg).not.toBe(b.svg);
    expect(a.texts).toContain("강남점");
    expect(a.label).toContain("방문자 수와 매출, 강남점");
    // The title exactly the series' name: shown once, named once.
    const same = draw("강남점", "강남점");
    expect(same.texts.filter((t) => t === "강남점")).toHaveLength(1);
    expect(same.label.startsWith("강남점 — ")).toBe(true);
  });

  it("an unreferenced or second footnote definition is no marker: no chip, no number in the note", () => {
    for (const t of [
      "분기별 실적입니다.\n\n[^미사용]: 통계 [1].",
      "분기별 실적입니다[^m].\n\n[^m]: 첫 설명.\n\n[^m]: 둘째 설명 [1].",
    ]) {
      const z = see(t);
      expect(z.chips, t).toBe(0);
      expect(z.note.markers, t).toEqual([]);
      expect(z.note.citations, t).toEqual([]);
    }
    // A shown footnote's `[1]` is a chip and a marker.
    const shown = see("분기별 실적입니다[^m].\n\n[^m]: 통계 [1].");
    expect(shown.chips).toBe(1);
    expect(shown.note.markers.map((m) => m.n)).toEqual([1]);
  });

  it("ordinary chips still map: a task item, inline math, a quote, a table cell, plain prose", () => {
    for (const t of [
      "- [x] 매출은 3억입니다 [1].",
      "**매출**은 $a+b$입니다 [1].",
      "> 실적입니다.\n> 영업이익은 2억입니다 [1].",
      "| 항목 | 결과 |\n|---|---|\n| 액수 | 근거 [1] |",
      "매출은 3억입니다 [1].",
    ]) {
      const z = see(t);
      expect(z.chips, t).toBe(1);
      expect(z.note.missing, t).toHaveLength(0);
    }
  });
});

describe("review 13: marker groups, emphasis and part ends in the carry-over, a table's rows", () => {
  const card = fence("stats", STAT);
  const tool = (name = "web_fetch") =>
    ({ type: "tool_call", id: name, name, input: {} }) as unknown as MessagePart;
  const tx = (text: string) => ({ type: "text", text }) as MessagePart;
  const rows = (ns: number[]) =>
    ns.map((n) => ({
      id: `r${n}`,
      n,
      status: "verified",
      sourceId: `s${n}`,
      snippet: "통계 보고서 수치",
      source: {
        id: `s${n}`,
        title: "분기 통계",
        site: "통계",
        url: `https://example.org/${n}`,
        publishedAt: null,
      },
    }));
  const observed = (text: string, ns = [1]) => {
    const parts = [tool(), tx(text)];
    const note = citationNote("r", parts, { forRun: () => rows(ns) } as never)!;
    const cite = {
      numbers: new Set(note.markers.map((x) => x.n)),
      markers: note.markers,
      missing: note.missing,
      markId: "r",
      render: (n: number[]) => createElement("sup", { "data-chip": n.join(",") }),
    };
    const html = renderToStaticMarkup(createElement(Markdown, { text, visual: true, cite }));
    return {
      groups: [...html.matchAll(/data-chip="([^"]+)"/g)].map((m) => m[1]),
      warning: /vz vz-stats cite-missing-block/.test(html),
    };
  };
  const carried = (parts: MessagePart[]) => {
    const previous = {
      n: 1,
      status: "verified",
      fileId: "f",
      citationId: "c1",
      sourceId: null,
      title: "분기 보고서.pdf",
      site: "12쪽",
      quote: "이전 분기 매출은 3억 원",
      url: null,
      publishedAt: null,
    };
    const row = {
      id: "c1",
      fileId: "f",
      status: "verified",
      sourceId: null,
      snippet: previous.quote,
      locator: null,
      unitHash: null,
    };
    return citationNote(
      "next",
      parts,
      { forRun: () => [], rowFor: () => row } as never,
      {
        conversationId: "c",
        userId: "u",
        previous: () => [previous],
        recheckFile: () => ({
          status: "verified",
          file: { name: previous.title },
          quote: row.snippet,
          locator: null,
        }),
      } as never,
    );
  };

  it("markers drawn as one chip with a sentence's end belong to it, not to the sentence before a card", () => {
    const two = observed(`작년 매출은 2억입니다.[1] [2] 올해 매출은 3억입니다.\n${card}`, [1, 2]);
    expect(two.groups).toEqual(["1,2"]);
    expect(two.warning).toBe(true);
    for (const gap of ["", " "]) {
      const z = observed(`작년 매출은 2억입니다.${gap}[1] 올해 매출은 3억입니다.\n${card}`);
      expect(z.groups, gap).toEqual(["1"]);
      expect(z.warning, gap).toBe(true);
    }
    // The card's own sentence with its group after the period still cites it.
    for (const t of [`올해 매출은 3억입니다. [1]\n\n${card}`, `올해 매출은 3억입니다.[1] [2]\n${card}`]) {
      expect(observed(t, [1, 2]).warning, t).toBe(false);
    }
  });

  it("a carried-over file citation at a `출처:` line's end, emphasis around it or not", () => {
    for (const cap of [
      "출처: 분기 보고서 [1]",
      "**출처: 분기 보고서 [1]**",
      "출처: *분기 보고서 [1]*",
      "_출처: 분기 보고서 [1]_",
    ]) {
      const note = carried([
        tx(`${card}\n${cap}`),
        tool("mcp__agentlee__artifact_create"),
        tx("파일을 만들었습니다."),
      ]);
      expect(note?.citations[0]?.status, cap).toBe("verified");
      expect(note?.citations[0]?.fileId, cap).toBe("f");
    }
  });

  it("markers side by side never join across a tool call", () => {
    const a = tx(`${card}\n출처: 분기 보고서 [1]`);
    const b = tx("[2] 항목의 수치는 다음 단계에서 집계합니다.");
    expect(carried([b])?.markers ?? []).toHaveLength(0);
    expect((carried([a, tool("mcp__agentlee__artifact_create"), b])?.markers ?? []).map((m) => m.n)).toEqual([
      1,
    ]);
  });

  it("a table's first line is its header row, even an empty one", () => {
    for (const pref of ["", "개요입니다.\n", "개요입니다.\n\n"]) {
      const empty = observed(`${pref}${card}\n| | |\n|---|---|\n| 출처: 월간 보고서 | [1] |`);
      expect(empty.groups, pref).toEqual(["1"]);
      expect(empty.warning, pref).toBe(true);
      const header = observed(`${pref}${card}\n| 출처: 월간 보고서 [1] | |\n|---|---|\n| 매출 | 3억 |`);
      expect(header.warning, pref).toBe(false);
    }
  });
});

describe("review 14: a table row's cells past the header's count are not shown", () => {
  it("their `[n]` is no chip and no marker — no note for an answer without sources", () => {
    const t = "| 가 | 나 |\n|---|---|\n| 값 | 사실 | 숨은[1] |";
    const parts = [{ type: "text", text: t }] as MessagePart[];
    expect(citationNote("r", parts, { forRun: () => [] } as never)).toBeUndefined();
    expect(shownMarkers(t)).toEqual([]);
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: t,
        visual: true,
        cite: {
          numbers: new Set([1]),
          markers: [{ start: t.indexOf("[1]"), end: t.indexOf("[1]") + 3, n: 1 }],
          missing: [],
          markId: "r",
          render: () => createElement("sup", { "data-chip": "yes" }),
        } as never,
      }),
    );
    expect(html).not.toContain("숨은");
    expect(html).not.toContain("data-chip");
    // A cell within the header's count still is one.
    const ok = "| 가 | 나 |\n|---|---|\n| 값 | 사실[1] |";
    expect(shownMarkers(ok).map((m) => m.n)).toEqual([1]);
  });
});

describe("number cards (#663)", () => {
  it("are read in the same order on both sides — name, value, change, note — with the change's spoken name", () => {
    const doc = fence(
      "stats",
      JSON.stringify({
        items: [
          { label: "연료비", value: 312, unit: "원", delta: "46% 적음", trend: "down", note: "경유와 견줌" },
          { label: "방문", value: 1280, trend: "up" },
          { label: "고장", value: 9, trend: "flat", note: "충전기" },
        ],
      }),
    );
    for (const [side, html] of [
      ["app", app(doc)],
      ["server", markdownHtml(doc)],
    ] as const) {
      const rows = html.split('<div class="vz-stat">').slice(1);
      const spoken = rows.map((r) =>
        r
          .replace(/<\/dl>[\s\S]*/, "")
          .replace(/<span(?=[^>]*role="img")[^>]*aria-label="([^"]*)"[^>]*>[^<]*<\/span>/g, "($1)")
          .replace(/<\/d[td]>/g, "|")
          .replace(/<[^>]*>/g, "")
          .replace(/\s+/g, " ")
          .replace(/ ?\| ?/g, "|"),
      );
      expect(spoken, side).toEqual([
        "연료비|312원|(감소) 46% 적음|경유와 견줌|",
        "방문|1,280|(증가)|",
        "고장|9|(변화 없음)|충전기|",
      ]);
    }
  });
});
