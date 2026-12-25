import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { DocContent, type DocBlock } from "@agentlee/shared";
import { loadConfig } from "../src/config.js";
import {
  DOC_FONT_PACKAGE,
  DOC_PACKAGES,
  DOC_WORKER_DIR,
  docLibraries,
  docRunnerKind,
  inProcessDocRunner,
} from "../src/docgen/runner.js";
import { WORKER_CODES } from "../src/docgen/service.js";
import { DOC_FIXTURE } from "../src/runtime/fake-docs.js";
import {
  decodeJpeg,
  distinctSamples,
  jpegOfSize,
  pdfImages,
  png,
  pngRgba,
  readPdfItems,
  readPptx,
  withoutSegments,
  zipFiles,
} from "./helpers/doc-parse.js";
import { emOf, graphemesOf, overflows, tableColumns } from "./helpers/pptx-fit.js";
import { PRODUCTION_SETTINGS } from "./setup/production-settings.js";

// Documents are made for real (fonts, layout, zip) and re-read: generous under a busy machine.
vi.setConfig({ testTimeout: 60_000 });

/**
 * Document generation, review round 1 (#49): nothing of a document is lost to layout (PDF table cells, PPTX
 * paragraphs and headings), only XML-safe text goes in and every XML part is parsed after making, the in-process
 * runner is never a production path, and every worker library is a production dependency.
 */

const runner = inProcessDocRunner();
const make = async (kind: "pdf" | "pptx" | "docx" | "xlsx", blocks: DocBlock[], title = "레이아웃 시험") => {
  const r = await runner({ kind, doc: { title, blocks }, images: {} });
  if (!r.ok) throw new Error(r.code);
  return r.data;
};
const strip = (s: string) => s.replace(/\s+/g, "");
const count = (s: string, c: string) => s.split(c).length - 1;

describe("PDF tables keep every character of every cell", () => {
  /** The table's text on the pages (page numbers and the title left out), whitespace removed. */
  async function tableText(buf: Buffer, title: string) {
    const items = await readPdfItems(buf);
    return strip(
      items
        .filter((i) => i.y > 50 && i.str !== title && !/^— \d+ —$/.test(i.str))
        .map((i) => i.str)
        .join(""),
    );
  }

  it("30 columns × 1 row of 1,000 characters each: all 30,000 characters (each cell its own letter)", async () => {
    const letters = Array.from({ length: 30 }, (_, i) => String.fromCharCode(0xac00 + i * 28));
    const buf = await make("pdf", [
      { type: "table", columns: letters.map((_, i) => `c${i}`), rows: [letters.map((l) => l.repeat(1000))] },
    ]);
    const text = await tableText(buf, "레이아웃 시험");
    for (const l of letters) expect(count(text, l), l).toBe(1000);
    for (let i = 0; i < 30; i++) expect(text).toContain(`c${i}`);
  });

  it("one cell of 499 lines: all 499 lines", async () => {
    const buf = await make("pdf", [{ type: "table", columns: ["줄"], rows: [["가\n".repeat(499)]] }]);
    expect(count(await tableText(buf, "레이아웃 시험"), "가")).toBe(499);
  });

  it("a long header and many rows: every cell's whole text, in order within its column", async () => {
    const rows = Array.from({ length: 120 }, (_, r) => [`행${r}`, `값${r}-${"나".repeat(r % 7)}`, r * 3]);
    const header = ["머리".repeat(400), "둘", "셋"];
    const buf = await make("pdf", [{ type: "table", columns: header, rows }]);
    const text = await tableText(buf, "레이아웃 시험");
    expect(count(text, "머리")).toBe(400);
    for (const r of rows) for (const c of r) expect(text).toContain(strip(String(c)));
  });

  it("a long cell without spaces is kept whole too", async () => {
    const buf = await make("pdf", [{ type: "table", columns: ["a"], rows: [["x".repeat(1000)]] }]);
    expect(count(await tableText(buf, "레이아웃 시험"), "x")).toBe(1000);
  });
});

describe("PPTX text never runs off a slide — checked by an independent verifier (helpers/pptx-fit.ts)", () => {
  const BODY_Y = 1188720; // 1.3 in, in EMU
  const TITLE_Y = 274320; // 0.3 in
  const deck = async (blocks: DocBlock[], title = "레이아웃 시험") => {
    const p = await readPptx(await make("pptx", blocks, title));
    expect(overflows(p.xml)).toEqual([]);
    return p;
  };
  const body = (p: Awaited<ReturnType<typeof readPptx>>) =>
    p.slides.flatMap((_, i) => p.shapeAt(i, BODY_Y) ?? []);

  it("one 7,800-character paragraph of W (the widest Latin capital): every character kept, every slide fits", async () => {
    const text = "W".repeat(7800);
    const p = await deck([
      { type: "heading", text: "넓은 글자" },
      { type: "paragraph", text },
    ]);
    expect(body(p).join("")).toBe(text);
    expect(p.shapeAt(2, TITLE_Y)).toEqual(["넓은 글자 (계속)"]);
  });

  it("Hangul, mixed Hangul/Latin, tabs and @ — every character kept in order, every slide fits", async () => {
    const texts = [
      "가나다라마바사아자차".repeat(780),
      "Agent Lee 보고서 MW@ 가족 여행 ".repeat(300),
      "열\t이름\t값\t".repeat(400),
    ];
    for (const text of texts) expect(body(await deck([{ type: "paragraph", text }])).join("")).toBe(text);
  });

  it("a list item with 150 line breaks: continued over slides, every line kept, every slide fits", async () => {
    const item = Array.from({ length: 150 }, (_, i) => `${i}번 줄`).join("\n");
    const p = await deck([{ type: "list", items: [item, "다음 항목"] }]);
    expect(body(p)).toEqual([...item.split("\n"), "다음 항목"]);
    expect(p.slides.length).toBeGreaterThan(5);
  });

  /** A table's columns over all its slides: the header repeated on each, the data cells in order per column. */
  const columnsOf = (p: Awaited<ReturnType<typeof readPptx>>, header: string[]) => {
    const tables = tableColumns(p.xml);
    for (const t of tables) expect(t[0]!.map(strip)).toEqual(header.map(strip));
    return header.map((_, j) => strip(tables.flatMap((t) => t.slice(1).map((r) => r[j]!)).join("")));
  };

  it("30 columns × 1,000 Hangul characters per cell: split by column width onto slides, all kept per column", async () => {
    const letters = Array.from({ length: 30 }, (_, i) => String.fromCharCode(0xac00 + i * 28));
    const header = letters.map((_, i) => `열${i}`);
    const p = await deck([{ type: "table", columns: header, rows: [letters.map((l) => l.repeat(1000))] }]);
    expect(columnsOf(p, header)).toEqual(letters.map((l) => l.repeat(1000)));
    expect(p.slides.length).toBeGreaterThan(5);
  });

  it("long headers, a long cell without spaces and many rows: every cell kept in its column, every slide fits", async () => {
    const header = ["머리".repeat(60), "W".repeat(90), "셋"];
    const rows = Array.from({ length: 80 }, (_, r) => [
      `행${r}`,
      r % 9 === 0 ? "x".repeat(1000) : `값 ${r}`,
      r * 7,
    ]);
    const p = await deck([{ type: "table", columns: header, rows }]);
    const cols = columnsOf(p, header);
    expect(cols).toEqual([0, 1, 2].map((j) => strip(rows.map((r) => String(r[j])).join(""))));
  });

  it("a header taller than half a slide is refused, not cut; table text is never below 8 pt", async () => {
    // Fits on a slide but would leave too little room under it on every slide.
    await expect(
      make("pptx", [{ type: "table", columns: ["가".repeat(600), "b"], rows: [["x", "y"]] }]),
    ).rejects.toThrow("doc_too_large");
    // The narrowest columns the input allows (30) still get two characters per line at a legible size.
    const p = await deck([
      {
        type: "table",
        columns: Array.from({ length: 30 }, (_, i) => `c${i}`),
        rows: [Array(30).fill("가나다")],
      },
    ]);
    const sizes = p.xml.flatMap((x) =>
      [...(/<a:tbl>[\s\S]*<\/a:tbl>/.exec(x)?.[0] ?? "").matchAll(/\bsz="(\d+)"/g)].map((m) => Number(m[1])),
    );
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(800);
  });

  it("heading A → heading B → paragraph, and a trailing heading: every heading is on a slide", async () => {
    const p = await deck([
      { type: "heading", text: "제목 A" },
      { type: "heading", text: "제목 B" },
      { type: "paragraph", text: "본문" },
      { type: "heading", text: "마지막 제목" },
    ]);
    const titles = p.slides.map((_, i) => p.shapeAt(i, TITLE_Y)?.join(""));
    expect(titles.slice(1)).toEqual(["제목 A", "제목 B", "마지막 제목"]);
    expect(p.shapeAt(2, BODY_Y)).toEqual(["본문"]);
  });

  it("a heading too long for the title box opens the body instead (and is kept whole)", async () => {
    const long = "아주 긴 제목 ".repeat(40).trim();
    const p = await deck([
      { type: "heading", text: long },
      { type: "paragraph", text: "본문" },
    ]);
    expect(body(p).join("")).toContain(long);
  });

  it("an ordered list keeps its numbers across a continuation slide", async () => {
    const items = Array.from({ length: 40 }, (_, i) => `항목 ${i + 1}`);
    const p = await deck([{ type: "list", ordered: true, items }]);
    expect(body(p)).toEqual(items.map((t, i) => `${i + 1}. ${t}`));
  });

  it("the fixture report and its picture caption fit too", async () => {
    const r = await runner({
      kind: "pptx",
      doc: {
        ...DOC_FIXTURE,
        blocks: [...DOC_FIXTURE.blocks, { type: "image", fileId: "p", caption: "사진 ".repeat(60) }],
      },
      images: { p: { kind: "png", data: png(400, 300).toString("base64") } },
    });
    if (!r.ok) throw new Error(r.code);
    expect(overflows((await readPptx(r.data)).xml)).toEqual([]);
  });
});

describe("graphemes are never split, and only boundable text goes on a slide (#49 review 3)", () => {
  const MIXED = ["e\u0301", "👨‍👩‍👧‍👦", "🇰🇷", "\u1112\u1161\u11ab", "가", "W", "😀", "a\u0308\u0301"];
  const long = (n: number) => Array.from({ length: n }, (_, i) => MIXED[i % MIXED.length]).join("");
  /** Offsets where the pieces meet are grapheme boundaries of the whole, and the pieces give the whole back. */
  const expectCutsOnGraphemes = (whole: string, pieces: string[]) => {
    expect(pieces.join("")).toBe(whole);
    const bounds = new Set<number>([0]);
    let at = 0;
    for (const g of graphemesOf(whole)) bounds.add((at += g.length));
    at = 0;
    for (const p of pieces) {
      expect(bounds.has(at), `cut at ${at}`).toBe(true);
      at += p.length;
    }
  };
  const BODY_Y = 1188720;

  it("PPTX body: combining marks, ZWJ families, flags and jamo sequences continue over slides whole", async () => {
    const text = long(3000);
    const p = await readPptx(await make("pptx", [{ type: "paragraph", text }]));
    expect(overflows(p.xml)).toEqual([]);
    const pieces = p.slides.flatMap((_, i) => p.shapeAt(i, BODY_Y) ?? []);
    expect(pieces.length).toBeGreaterThan(3);
    expectCutsOnGraphemes(text, pieces);
  });

  it("PPTX table: continuation cells are cut between graphemes only", async () => {
    const cell = long(2000);
    const p = await readPptx(
      await make("pptx", [{ type: "table", columns: ["a", "b"], rows: [[cell, "짧은 칸"]] }]),
    );
    expect(overflows(p.xml)).toEqual([]);
    const tables = tableColumns(p.xml);
    expect(tables.length).toBeGreaterThan(1);
    expectCutsOnGraphemes(
      cell,
      tables.flatMap((t) => t.slice(1).map((r) => r[0]!)),
    );
  });

  it("PDF table cells: lines and row pieces are cut between graphemes only", async () => {
    const require = createRequire(import.meta.url);
    const PDFDocument = (await import(require.resolve("pdfkit"))).default as new (o?: object) => {
      registerFont(n: string, f: string): void;
      page: { contentHeight: number };
    };
    const { cellSplitter } = (await import(path.join(DOC_WORKER_DIR, "pdf.mjs"))) as {
      cellSplitter(
        pdf: unknown,
        o: object,
      ): {
        pieces(font: string, t: string): string[];
        lines(font: string, t: string): { text: string }[];
      };
    };
    const pdf = new PDFDocument();
    pdf.registerFont("R", docLibraries().fonts.regular);
    const split = cellSplitter(pdf, { size: 9.5, inner: 30, pad: 2, limit: 200 });
    const text = long(1500);
    expectCutsOnGraphemes(
      text,
      split.lines("R", text).map((l) => l.text),
    );
    // Pieces are the lines joined by "\n" (drawn line by line): their lines are cut between graphemes too.
    const pieces = split.pieces("R", text);
    expect(pieces.length).toBeGreaterThan(3);
    expectCutsOnGraphemes(
      text,
      pieces.flatMap((p) => p.split("\n")),
    );
    // A grapheme wider than the column is refused, not cut.
    const narrow = cellSplitter(pdf, { size: 9.5, inner: 5, pad: 2, limit: 200 });
    expect(() => narrow.lines("R", "가")).toThrow("doc_too_large");
  });

  it("PDF drawn lines: jamo sequences and syllables are never split across the lines on the page (pdf.js positions)", async () => {
    const units = [
      "\u1100\u1161",
      "\u1100\u1161\u11a8",
      "\u1100\uac00",
      "\u1112\u1161\u11ab",
      "가\u11a8",
      "가",
    ];
    const text = Array.from({ length: 600 }, (_, i) => units[i % units.length]).join("");
    const cols = Array.from({ length: 10 }, (_, i) => `c${i}`);
    const buf = await make("pdf", [{ type: "table", columns: cols, rows: [[text, ...Array(9).fill("")]] }]);
    // Column 0 of a 10-column A4 table: x from the left margin to a tenth of the text width.
    const items = (await readPdfItems(buf))
      .filter(
        (i) => i.str.trim() && i.x < 56 + 483 / 10 && i.y > 50 && i.str !== "레이아웃 시험" && i.str !== "c0",
      )
      .sort((a, b) => a.page - b.page || b.y - a.y);
    expect(items.length).toBeGreaterThan(50);
    expect(
      items
        .map((i) => i.str)
        .join("")
        .normalize("NFC"),
    ).toBe(text.normalize("NFC"));
    for (let k = 1; k < items.length; k++) {
      const a = items[k - 1]!.str;
      const b = items[k]!.str;
      expect(graphemesOf(a + b).length, `${a}|${b}`).toBe(graphemesOf(a).length + graphemesOf(b).length);
    }
  });

  it("PPTX refuses ‰ ‱, two- and three-em dashes and Arabic presentation forms (anywhere)", async () => {
    for (const bad of ["1‰", "‱", "⸺", "⸻", "\ufdfd", "\ufb50", "\ufe70", "\ufefc"]) {
      for (const blocks of [
        [{ type: "paragraph", text: `앞 ${bad} 뒤` }],
        [{ type: "table", columns: ["a"], rows: [[bad]] }],
        [{ type: "list", items: [bad] }],
      ] as DocBlock[][])
        await expect(make("pptx", blocks), bad).rejects.toThrow("doc_unsupported_text");
      await expect(make("pptx", [], `제목 ${bad}`)).rejects.toThrow("doc_unsupported_text");
      // The other formats reflow or use real metrics: made.
      for (const kind of ["docx", "xlsx", "pdf"] as const)
        await expect(make(kind, [{ type: "paragraph", text: bad }])).resolves.toBeTruthy();
    }
  });

  it("a BOM / zero-width no-break space (U+FEFF) in Korean text is not refused and takes no width", async () => {
    for (const text of ["\ufeff가족 여행", "가족\ufeff여행", "가족\u200b여행"]) {
      const p = await readPptx(await make("pptx", [{ type: "paragraph", text }], text));
      expect(overflows(p.xml)).toEqual([]);
      expect(p.slides.flatMap((_, i) => p.shapeAt(i, BODY_Y) ?? []).join("")).toBe(text);
    }
  });

  it("emoji, other scripts and wide symbols are counted two em, and still fit", async () => {
    const texts = ["😀".repeat(900), "\u0e01\u0e32".repeat(900), "☀\ufe0f".repeat(700), "ﬃ".repeat(900)];
    for (const text of texts) {
      const p = await readPptx(await make("pptx", [{ type: "paragraph", text }]));
      expect(overflows(p.xml)).toEqual([]);
      expect(p.slides.flatMap((_, i) => p.shapeAt(i, BODY_Y) ?? []).join("")).toBe(text);
    }
  });

  it("font check: every code point counted one em is drawn within one em by the embedded Gothic A1 (regular and bold), and nothing it draws wider than two em is let through", async () => {
    const require = createRequire(createRequire(import.meta.url).resolve("pdfkit"));
    type Font = {
      unitsPerEm: number;
      characterSet: number[];
      hasGlyphForCodePoint(c: number): boolean;
      glyphForCodePoint(c: number): { advanceWidth: number };
    };
    const fontkit = require("fontkit") as { openSync(p: string): Font };
    const widths = (await import(path.join(DOC_WORKER_DIR, "widths.mjs"))) as {
      ONE_EM_RANGES: [number, number][];
      REFUSED_RANGES: [number, number][];
      graphemeEm(g: string): number;
    };
    const fonts = docLibraries().fonts;
    const refused = (c: number) => widths.REFUSED_RANGES.some(([a, b]) => c >= a && c <= b);
    let measured = 0;
    for (const file of [fonts.regular, fonts.bold]) {
      const font = fontkit.openSync(file);
      const em = (c: number) => font.glyphForCodePoint(c).advanceWidth / font.unitsPerEm;
      const over: string[] = [];
      for (const [a, b] of widths.ONE_EM_RANGES)
        for (let c = a; c <= b; c++) {
          if (widths.graphemeEm(String.fromCodePoint(c)) !== 1 || !font.hasGlyphForCodePoint(c)) continue;
          measured++;
          if (em(c) > 1) over.push(c.toString(16));
        }
      expect(over, file).toEqual([]);
      // Anything the font draws wider than two em is refused (the two-em class bounds the rest).
      expect(
        font.characterSet.filter((c) => em(c) > 2 && !refused(c)).map((c) => c.toString(16)),
        file,
      ).toEqual([]);
    }
    expect(measured).toBeGreaterThan(20_000);
    // The verifier's own classes agree on samples of each one-em class.
    for (const g of [
      "가",
      "힣",
      "ㄱ",
      "\u1100\u1161\u11a8",
      "가\u11a8",
      "漢",
      "あ",
      "ア",
      "W",
      "M",
      "é",
      "Ω",
      "Ж",
      "0",
      "“",
      "∑",
      "Ａ",
      "ｶ",
      "─",
    ])
      expect([emOf(g), widths.graphemeEm(g)], g).toEqual([1, 1]);
    // Emoji: Gothic A1 has none and no fallback font is bundled — they are counted two em by both (the policy); a
    // viewer's substitute may differ (an accepted limitation, docs/decisions/isolation.md).
    const font = fontkit.openSync(fonts.regular);
    const skipped: string[] = [];
    for (const g of ["😀", "👨‍👩‍👧‍👦", "☀\ufe0f", "1\ufe0f\u20e3"]) {
      expect([emOf(g), widths.graphemeEm(g)], g).toEqual([2, 2]);
      if (Array.from(g).some((c) => !font.hasGlyphForCodePoint(c.codePointAt(0)!))) skipped.push(g);
    }
    // Sums (review #110 4): a flag is two two-em code points, Thai base + vowel two, a lone zero-width character none.
    for (const [g, want] of [
      ["🇰🇷", 4],
      ["\u0e01\u0e32", 4],
      ["\ufeff", 0],
      ["\u200b", 0],
      ["\u200d", 0],
    ] as const)
      expect([emOf(g), widths.graphemeEm(g)], g).toEqual([want, want]);
    // The verifier's own exceptions, measured from the font here: what Gothic A1 draws wider counts two em.
    for (const g of ["…", "%", "㈜", "㎏", "①", "→"]) expect(emOf(g), g).toBe(2);
    // Codex's graphemes and samples of base + marks and of jamo, shaped by fontkit: measured ≤ counted, both rules.
    for (const file of [fonts.regular, fonts.bold]) {
      const f = fontkit.openSync(file) as Font & { layout(t: string): { advanceWidth: number } };
      for (const g of [
        "O\u0309",
        "\u1100\uac00",
        "e\u0301",
        "a\u0308",
        "n\u0303",
        "a\u0308\u0301",
        "A\u030a",
        "\u1100\u1161",
        "\u1100\u1161\u11a8",
        "가\u11a8",
        "\u1112\u1161\u11ab",
        "\u1100\u1100",
      ]) {
        if (!Array.from(g).every((c) => f.hasGlyphForCodePoint(c.codePointAt(0)!))) {
          skipped.push(g);
          continue;
        }
        const measured = f.layout(g).advanceWidth / f.unitsPerEm;
        expect(measured, `${g} in ${path.basename(file)}`).toBeLessThanOrEqual(widths.graphemeEm(g));
        expect(measured, `${g} in ${path.basename(file)}`).toBeLessThanOrEqual(emOf(g));
      }
    }
    expect(widths.graphemeEm("O\u0309")).toBe(1.5);
    expect(widths.graphemeEm("\u1100\uac00")).toBe(2);
    console.info(
      `font check: ${measured} one-em code points measured; not in Gothic A1 (skipped): ${skipped.join(" ")}`,
    );
  });
});

describe("size caps (memory of the sandbox): PPTX 500 slides and a volume cap, PDF 1,000 pages and decoded pixels", () => {
  const nl = (n: number) => "가\n".repeat(n - 1) + "끝";
  const big = (lines: number) =>
    Array.from({ length: Math.ceil(lines / 5000) }, (_, i) => ({
      type: "paragraph" as const,
      text: nl(Math.min(5000, lines - i * 5000)),
    }));
  const table30 = (rows: number) => ({
    type: "table" as const,
    columns: Array.from({ length: 30 }, (_, i) => `c${i}`),
    rows: Array.from({ length: rows }, () => Array.from({ length: 30 }, () => nl(250))),
  });
  const refused = { ok: false, code: "doc_too_large" };
  it("PPTX: past 500 slides → doc_too_large; 460 slides are made", async () => {
    expect(await runner({ kind: "pptx", doc: { title: "많은 줄", blocks: big(8000) }, images: {} })).toEqual(
      refused,
    );
    const ok = await runner({ kind: "pptx", doc: { title: "많은 줄", blocks: big(6900) }, images: {} });
    expect(ok.ok && ok.checks.slides).toBeGreaterThan(450);
  });
  it("PPTX: a table whose cells and lines pass the volume cap → doc_too_large (before the file is written)", async () => {
    expect(await runner({ kind: "pptx", doc: { title: "표", blocks: [table30(5)] }, images: {} })).toEqual(
      refused,
    );
    expect((await runner({ kind: "pptx", doc: { title: "표", blocks: [table30(3)] }, images: {} })).ok).toBe(
      true,
    );
  });
  it("PDF: 150,000 lines → doc_too_large (stopped at page 1,001); page numbers are on every page", async () => {
    expect(
      await runner({ kind: "pdf", doc: { title: "많은 줄", blocks: big(150_000) }, images: {} }),
    ).toEqual(refused);
    const r = await runner({ kind: "pdf", doc: { title: "쪽", blocks: big(200) }, images: {} });
    if (!r.ok) throw new Error(r.code);
    const numbers = (await readPdfItems(r.data)).filter((i) => /^— \d+ —$/.test(i.str));
    expect(numbers.map((i) => [i.page, i.str])).toEqual(
      Array.from({ length: r.checks.pages! }, (_, k) => [k + 1, `— ${k + 1} —`]),
    );
  }, 120_000);
  it("PDF: pictures pdfkit must decode (alpha) over 20 megapixels together → doc_too_large; 16 are made", async () => {
    const doc = (n: number): DocContent => ({
      title: "그림",
      blocks: Array.from({ length: n }, (_, i) => ({ type: "image", fileId: `p${i}` })),
    });
    const imgs = (n: number, side: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          `p${i}`,
          { kind: "png" as const, data: pngRgba(side, side).toString("base64") },
        ]),
      );
    expect(await runner({ kind: "pdf", doc: doc(2), images: imgs(2, 3500) })).toEqual(refused);
    expect((await runner({ kind: "pdf", doc: doc(1), images: imgs(1, 4000) })).ok).toBe(true);
    // The other formats embed the file as it is: not limited this way.
    expect((await runner({ kind: "pptx", doc: doc(2), images: imgs(2, 3500) })).ok).toBe(true);
  }, 120_000);
  it("PDF: decoded pixels are counted per placement — one 3500×3500 RGBA picture placed twice → doc_too_large", async () => {
    const one = { p: { kind: "png" as const, data: pngRgba(3500, 3500).toString("base64") } };
    const placed = (n: number): DocContent => ({
      title: "그림",
      blocks: Array.from({ length: n }, () => ({ type: "image", fileId: "p" })),
    });
    expect((await runner({ kind: "pdf", doc: placed(1), images: one })).ok).toBe(true);
    expect(await runner({ kind: "pdf", doc: placed(2), images: one })).toEqual(refused);
  }, 120_000);
  it("DOCX, XLSX and PDF volume budgets: lines, cells and picture placements (per KB) — over the cap → doc_too_large", async () => {
    const { VOLUME, volumeOf } = (await import(path.join(DOC_WORKER_DIR, "common.mjs"))) as {
      VOLUME: Record<
        "docx" | "xlsx" | "pdf",
        { line: number; cell: number; image(kb: number): number; max: number }
      >;
      volumeOf(doc: DocContent, images: Map<string, { buf: Buffer }>, w: object): number;
    };
    // DOCX: lines count (a 120,000-line document is over; 100,000 is not).
    const lines = (n: number): DocContent => ({ title: "줄", blocks: big(n) });
    expect(volumeOf(lines(120_000), new Map(), VOLUME.docx)).toBeGreaterThan(VOLUME.docx.max);
    expect(await runner({ kind: "docx", doc: lines(125_000), images: {} })).toEqual(refused);
    expect((await runner({ kind: "docx", doc: lines(100_000), images: {} })).ok).toBe(true);
    // Picture placements count each time: the same 9 MB picture placed n times costs n times.
    const pic = Buffer.concat([png(2, 2), Buffer.alloc(9 * 1024 * 1024)]);
    const placed = (n: number): DocContent => ({
      title: "그림",
      blocks: Array.from({ length: n }, () => ({ type: "image", fileId: "p" })),
    });
    const one = new Map([["p", { buf: pic }]]);
    const empty = volumeOf({ title: "그림", blocks: [] }, one, VOLUME.xlsx);
    expect(volumeOf(placed(4), one, VOLUME.xlsx) - empty).toBeCloseTo(
      4 * (volumeOf(placed(1), one, VOLUME.xlsx) - empty),
    );
    const images = { p: { kind: "png" as const, data: pic.toString("base64") } };
    expect(await runner({ kind: "xlsx", doc: placed(4), images })).toEqual(refused);
    expect(await runner({ kind: "pdf", doc: placed(2), images })).toEqual(refused);
    expect(volumeOf(placed(3), one, VOLUME.xlsx)).toBeLessThan(VOLUME.xlsx.max);
    expect(volumeOf(placed(1), one, VOLUME.pdf)).toBeLessThan(VOLUME.pdf.max);
  });
  it("PDF: a photo report — three 5.5 MiB JPEGs (embedded as they are) — is made; JPEGs cost linearly per placement", async () => {
    const photo = jpegOfSize(3200, 2400, Math.round(5.53 * 1024 * 1024));
    const images = Object.fromEntries(
      [0, 1, 2].map((i) => [`p${i}`, { kind: "jpg" as const, data: photo.toString("base64") }]),
    );
    const doc: DocContent = {
      title: "사진 보고서",
      blocks: [0, 1, 2].flatMap((i) => [
        { type: "heading" as const, text: `사진 ${i + 1}` },
        { type: "image" as const, fileId: `p${i}`, caption: `현장 사진 ${i + 1}` },
      ]),
    };
    const r = await runner({ kind: "pdf", doc, images });
    expect(r.ok, JSON.stringify(r.ok ? {} : r)).toBe(true);
    if (r.ok) expect(r.checks.pages).toBe(3);
    // The photos are really there: pdf.js decodes each one to its 3200 × 2400 pixels (noise — many distinct values).
    const shown = r.ok ? await pdfImages(r.data) : [];
    expect(shown.map((i) => [i.width, i.height])).toEqual([0, 1, 2].map(() => [3200, 2400]));
    for (const img of shown) expect(distinctSamples(img)).toBeGreaterThan(200);
    const { VOLUME } = (await import(path.join(DOC_WORKER_DIR, "common.mjs"))) as {
      VOLUME: { pdf: { image(kb: number, img: { kind: string }): number; max: number } };
    };
    const kb = 5.53 * 1024;
    // Linear for JPEG (twice the placements, twice the cost); a PNG of the same size costs more and grows faster.
    expect(VOLUME.pdf.image(2 * kb, { kind: "jpg" })).toBeCloseTo(2 * VOLUME.pdf.image(kb, { kind: "jpg" }));
    expect(VOLUME.pdf.image(kb, { kind: "png" })).toBeGreaterThan(VOLUME.pdf.image(kb, { kind: "jpg" }));
    expect(3 * VOLUME.pdf.image(kb, { kind: "jpg" })).toBeLessThan(VOLUME.pdf.max);
  }, 120_000);
  it("the JPEG fixture decodes (and a JPEG that only looks right does not): a picture in DOCX, XLSX, PPTX and PDF decodes", async () => {
    const photo = jpegOfSize(640, 480, 300 * 1024);
    expect(photo.length).toBe(300 * 1024);
    const decoded = await decodeJpeg(photo);
    expect(decoded && [decoded.width, decoded.height]).toEqual([640, 480]);
    expect(distinctSamples(decoded!)).toBeGreaterThan(200);
    // The check has teeth: the same file without its quantisation and Huffman tables (what the old fixture was —
    // markers around bytes no decoder can read) does not decode.
    expect(await decodeJpeg(withoutSegments(photo, [0xdb, 0xc4]))).toBeUndefined();

    const doc: DocContent = { title: "사진", blocks: [{ type: "image", fileId: "p", caption: "현장 사진" }] };
    const images = { p: { kind: "jpg" as const, data: photo.toString("base64") } };
    const media = { docx: /^word\/media\//, xlsx: /^xl\/media\//, pptx: /^ppt\/media\// } as const;
    for (const kind of ["docx", "xlsx", "pptx"] as const) {
      const r = await runner({ kind, doc, images });
      expect(r.ok, `${kind} ${JSON.stringify(r.ok ? {} : r)}`).toBe(true);
      if (!r.ok) continue;
      const files = await zipFiles(r.data, media[kind]);
      expect(files.length, kind).toBe(1);
      const embedded = files[0]!;
      expect(embedded.equals(photo), kind).toBe(true);
      const img = await decodeJpeg(embedded);
      expect(img && [img.width, img.height], kind).toEqual([640, 480]);
    }
    const r = await runner({ kind: "pdf", doc, images });
    expect(r.ok).toBe(true);
    const shown = r.ok ? await pdfImages(r.data) : [];
    expect(shown.map((i) => [i.width, i.height])).toEqual([[640, 480]]);
    expect(distinctSamples(shown[0]!)).toBeGreaterThan(200);
  });
  it("the service passes the worker's layout refusal on (doc_too_large, not doc_failed)", async () => {
    // Every code the worker files can give is on the service's list.
    const codes = new Set<string>();
    for (const f of fs.readdirSync(DOC_WORKER_DIR).filter((n) => n.endsWith(".mjs")))
      for (const m of fs.readFileSync(path.join(DOC_WORKER_DIR, f), "utf8").matchAll(/"(doc_[a-z_]+)"/g))
        codes.add(m[1]!);
    for (const m of fs
      .readFileSync(path.join(DOC_WORKER_DIR, "..", "src", "docgen", "runner.ts"), "utf8")
      .matchAll(/"(doc_[a-z_]+)"/g))
      codes.add(m[1]!);
    expect([...codes].sort()).toEqual([...WORKER_CODES].sort());
  });
});

describe("only XML-safe text, and every XML part parsed after making", () => {
  it("U+FFFE, U+FFFF, a lone surrogate or a C0 control in any text is refused at input", () => {
    const ok = { title: "t", blocks: [{ type: "paragraph", text: "a\tb\nc\r😀" }] };
    expect(DocContent.safeParse(ok).success).toBe(true);
    for (const bad of ["A￾B", "A￿", "x\uD800y", "y\uDC00", "\u0001", "\u000b", "\u007f"]) {
      const docs = [
        { title: bad, blocks: [] },
        { title: "t", blocks: [{ type: "paragraph", text: bad }] },
        { title: "t", blocks: [{ type: "table", columns: [bad], rows: [] }] },
        { title: "t", blocks: [{ type: "table", columns: ["a"], rows: [[bad]] }] },
        { title: "t", blocks: [{ type: "list", items: [bad] }] },
        { title: "t", blocks: [{ type: "references", items: [bad] }] },
        { title: "t", author: bad, blocks: [] },
      ];
      for (const d of docs) expect(DocContent.safeParse(d).success, JSON.stringify(d)).toBe(false);
    }
  });

  it("the worker's re-open parses every part: a forbidden character or broken XML in any part is doc_invalid", async () => {
    const { verify } = (await import(path.join(DOC_WORKER_DIR, "verify.mjs"))) as {
      verify(kind: string, buf: Buffer, doc: DocContent, ctx: object): Promise<unknown>;
    };
    const libs = docLibraries();
    const lib = async (n: keyof typeof libs.modules) =>
      ((m: { default?: unknown }) => m.default ?? m)(await import(libs.modules[n]));
    const JSZip = (await lib("jszip")) as {
      loadAsync(b: Buffer): Promise<{
        files: Record<string, unknown>;
        file(n: string): { async(t: "string"): Promise<string> } | null;
        file(n: string, d: string): unknown;
        generateAsync(o: { type: "nodebuffer" }): Promise<Buffer>;
      }>;
    };
    const doc: DocContent = { title: "검사", blocks: [{ type: "table", columns: ["a"], rows: [["b"]] }] };
    const parts = {
      docx: "docProps/core.xml",
      xlsx: "xl/styles.xml",
      pptx: "ppt/slides/slide1.xml",
    } as const;
    for (const kind of ["docx", "xlsx", "pptx"] as const) {
      const good = await make(kind, doc.blocks, doc.title);
      await expect(verify(kind, good, doc, { lib })).resolves.toBeTruthy();
      for (const damage of [
        (x: string) => x.replace("검사", "검￾사").replace("</", "￿</"),
        (x: string) => x.replace(/<\/[^>]+>\s*$/, ""),
      ]) {
        const zip = await JSZip.loadAsync(good);
        // Parts other than the main one too (here: one the title check never reads).
        const name = parts[kind];
        zip.file(name, damage(await zip.file(name)!.async("string")));
        const bad = await zip.generateAsync({ type: "nodebuffer" });
        await expect(verify(kind, bad, doc, { lib }), `${kind} ${name}`).rejects.toMatchObject({
          code: "doc_invalid",
        });
      }
    }
  });
});

describe("the in-process runner is never a production path (#49 review 1)", () => {
  const base = {
    ...PRODUCTION_SETTINGS,
    DATA_DIR: "/tmp/agentlee-x/data",
    MASTER_KEY_PATH: "/tmp/agentlee-x/master.key",
    BACKUP_DIR: "/tmp/agentlee-bk",
  };
  it("production refuses the test switch; production with FAKE_RUNTIME always uses the sandbox", () => {
    expect(() =>
      loadConfig({ ...base, NODE_ENV: "production", ISOLATION_IN_PROCESS_FOR_TESTS: "1" }),
    ).toThrow(/ISOLATION_IN_PROCESS_FOR_TESTS/);
    const fakeProd = loadConfig({
      ...base,
      NODE_ENV: "production",
      FAKE_RUNTIME: "1",
      FAKE_RUNTIME_IN_PRODUCTION: "e2e",
    });
    expect(docRunnerKind(fakeProd)).toBe("sandbox");
    // Even a config object claiming the switch in production is sandboxed (the check is made twice).
    expect(docRunnerKind({ ...fakeProd, isolationInProcessForTests: true })).toBe("sandbox");
  });

  it("production refuses the scripted runtimes unless it is the e2e run (#53 review P2)", () => {
    for (const flags of [
      { FAKE_RUNTIME: "1" },
      { FAKE_RUNTIME_CODEX: "1" },
      { FAKE_RUNTIME: "1", FAKE_RUNTIME_CODEX: "1" },
    ])
      expect(() => loadConfig({ ...base, NODE_ENV: "production", ...flags })).toThrow(/FAKE_RUNTIME/);
    expect(() =>
      loadConfig({ ...base, NODE_ENV: "production", FAKE_RUNTIME: "1", FAKE_RUNTIME_IN_PRODUCTION: "yes" }),
    ).toThrow();
    const e2e = loadConfig({
      ...base,
      NODE_ENV: "production",
      FAKE_RUNTIME: "1",
      FAKE_RUNTIME_CODEX: "1",
      FAKE_RUNTIME_IN_PRODUCTION: "e2e",
    });
    expect([e2e.fakeRuntime, e2e.fakeCodex]).toEqual([true, true]);
    // Outside production nothing more is needed; FAKE_RUNTIME_CODEX alone is nothing.
    expect(loadConfig({ ...base, NODE_ENV: "development", FAKE_RUNTIME_CODEX: "1" }).fakeCodex).toBe(false);
    expect(loadConfig({ ...base, NODE_ENV: "production" }).fakeRuntime).toBe(false);
  });

  it("FAKE_RUNTIME alone never picks it; only the explicit switch outside production does", () => {
    for (const env of ["development", "test"] as const) {
      expect(docRunnerKind(loadConfig({ ...base, NODE_ENV: env, FAKE_RUNTIME: "1" }))).toBe("sandbox");
      expect(docRunnerKind(loadConfig({ ...base, NODE_ENV: env, ISOLATION_IN_PROCESS_FOR_TESTS: "1" }))).toBe(
        "in-process",
      );
    }
  });
});

describe("every library the worker loads is a production dependency", () => {
  it("docx, exceljs, pptxgenjs, pdfkit, jszip, saxes and the font are in dependencies, pinned exactly", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
    ) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    for (const name of [...DOC_PACKAGES, DOC_FONT_PACKAGE]) {
      expect(pkg.dependencies[name], name).toMatch(/^\d+\.\d+\.\d+$/);
      expect(pkg.devDependencies[name], name).toBeUndefined();
    }
  });
});
