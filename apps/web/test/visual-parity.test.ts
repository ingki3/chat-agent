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
  type InlineChart,
} from "@agentlee/shared";
import Markdown from "../src/chat/Markdown.js";
import { markdownHtml } from "../../server/src/artifacts/markdown.js";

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
