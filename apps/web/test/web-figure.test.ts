import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { figureMarkers, type FileFigure, type PublicPart } from "@agentlee/shared";
import Markdown from "../src/chat/Markdown.js";
import { Parts } from "../src/chat/Parts.js";
import { AnswerFigures, figureBox, type FigureBox, type FigureRef } from "../src/chat/WebFigure.js";

/**
 * 답변 안 출처 이미지 (#307): a `[그림 N]` paragraph of an answer becomes the answer's own picture N — the server's stored
 * copy (same origin), its caption as text and its source page link. Nothing else requests a picture.
 */

const fig = (n: number, o: Partial<FileFigure> = {}): FileFigure => ({
  n,
  caption: "성산일출봉 전경",
  site: "travel.test",
  pageUrl: "https://travel.test/seongsan.html",
  width: 320,
  height: 200,
  ...o,
});

const render = (text: string, figures: FigureRef[], pending = false) =>
  renderToStaticMarkup(
    createElement(
      AnswerFigures.Provider,
      { value: { figures: new Map(figures.map((f) => [f.figure.n, f])), pending } },
      createElement(Markdown, { text, visual: true }),
    ),
  );

/** Every address an `<img>` of the markup would load. */
const imgSources = (html: string) => [...html.matchAll(/<img\b[^>]*\bsrc="([^"]*)"/g)].map((m) => m[1]);

describe("figure markers in an answer (#307)", () => {
  const one = { fileId: "11111111-1111-4111-8111-111111111111", figure: fig(1) };

  it("a paragraph that is only the marker becomes the figure: the stored copy, the caption, the source link", () => {
    const html = render("앞 문단이에요.\n\n[그림 1]\n\n뒤 문단이에요.", [one]);
    expect(imgSources(html)).toEqual([`/api/files/${one.fileId}/content?inline=1`]);
    expect(html).toContain("<figure");
    expect(html).toContain("성산일출봉 전경");
    expect(html).toContain('href="https://travel.test/seongsan.html"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).not.toContain("[그림 1]");
  });

  it("an escaped marker (`\\[그림 1\\]`) is the same marker for the body and for the preview under the answer", () => {
    const text = "설명이에요.\n\n\\[그림 1\\]";
    expect(imgSources(render(text, [one]))).toEqual([`/api/files/${one.fileId}/content?inline=1`]);
    const under = renderToStaticMarkup(
      createElement(Parts, {
        parts: [
          { type: "text", text },
          { type: "file_ref", fileId: one.fileId, figure: one.figure },
        ],
        visual: true,
      }),
    );
    // Placed by its (escaped) marker: drawn once at most (in the text, once its markdown has loaded), never again
    // under the answer.
    expect(imgSources(under).length).toBeLessThanOrEqual(1);
    expect(under.split('data-testid="web-figure"').length - 1).toBeLessThanOrEqual(1);
  });

  it("a marker written with character references (`&#91;그림 1&#93;`) is the same marker for body and preview", () => {
    const text = "설명이에요.\n\n&#91;그림 1&#93;";
    expect(imgSources(render(text, [one]))).toEqual([`/api/files/${one.fileId}/content?inline=1`]);
    const under = renderToStaticMarkup(
      createElement(Parts, {
        parts: [
          { type: "text", text },
          { type: "file_ref", fileId: one.fileId, figure: one.figure },
        ],
        visual: true,
      }),
    );
    expect(under.split('data-testid="web-figure"').length - 1).toBeLessThanOrEqual(1);
    expect(figureMarkers(text)).toEqual([1]);
  });

  it("only the answer's own numbers, only standalone paragraphs; never an outside address", () => {
    // Another number: text.
    const other = render("[그림 2]", [one]);
    expect(imgSources(other)).toEqual([]);
    expect(other).toContain("[그림 2]");
    // Inside a sentence, a list, a quote or code: text.
    for (const text of ["사진은 [그림 1]과 같아요.", "- [그림 1]", "> [그림 1]", "```\n[그림 1]\n```"])
      expect(imgSources(render(text, [one])), text).toEqual([]);
    // Image markdown pointing anywhere is a link, never a request (as before).
    const outside = render("![산](https://evil.test/x.png)\n\n![산](image:1)", [one]);
    expect(imgSources(outside)).toEqual([]);
    // Without the answer's figures (a user's message, another answer): text.
    const plain = renderToStaticMarkup(createElement(Markdown, { text: "[그림 1]", visual: true }));
    expect(imgSources(plain)).toEqual([]);
    expect(plain).toContain("[그림 1]");
  });

  it("while the answer is written its pictures are pending; withheld pictures keep caption and link only", () => {
    expect(render("[그림 1]", [], true)).toContain("그림 1 준비 중");
    const withheld = render("[그림 1]", [{ ...one, figure: fig(1, { withheld: true }) }]);
    expect(imgSources(withheld)).toEqual([]);
    expect(withheld).toContain("웹에서 가져온 그림을 볼 수 없어요");
    expect(withheld).toContain('href="https://travel.test/seongsan.html"');
    expect(withheld).not.toContain("내려받기");
    // A source address that is not http(s): no link at all.
    const bad = render("[그림 1]", [{ ...one, figure: fig(1, { pageUrl: "javascript:alert(1)" }) }]);
    expect(bad).not.toContain("javascript:");
  });
});

describe("Parts with a web picture (#307)", () => {
  const ref: PublicPart = {
    type: "file_ref",
    fileId: "22222222-2222-4222-8222-222222222222",
    name: "web-image.png",
    figure: fig(1),
  };
  const draw = (parts: PublicPart[]) => renderToStaticMarkup(createElement(Parts, { parts, visual: true }));

  it("placed by its marker: not drawn again under the answer; without a marker: drawn under it as a figure", () => {
    const placed = draw([{ type: "text", text: "설명이에요.\n\n[그림 1]" }, ref]);
    // The figure is drawn in the text (once its markdown has loaded) — the part itself draws nothing.
    expect(placed.split('data-testid="web-figure-image"').length - 1).toBeLessThanOrEqual(1);
    expect(placed.split('data-testid="web-figure"').length - 1).toBeLessThanOrEqual(1);
    expect(placed).not.toContain("file-ref-image");
    const under = draw([{ type: "text", text: "설명이에요." }, ref]);
    expect(imgSources(under)).toEqual([`/api/files/${ref.fileId}/content?inline=1`]);
    expect(under).toContain("성산일출봉 전경");
    expect(under).not.toContain("file-ref-image");
  });
});

/**
 * 답변 그림 비율 (#332): a picture's box has its own ratio limited to 1:4 … 4:1 — a limit itself is not cut, beyond it
 * only the excess is (a tall picture keeps its top, a wide one its centre) — and it is never drawn wider than at its
 * own scale. A size the server cannot have stored is "no size": only shrunk, never cut (C4). The sizes on screen are
 * e2e/web-images.spec.ts's (the column and the 설정 limits are CSS).
 */
describe("the box of a picture (#332)", () => {
  it("ratio limited to 1:4 … 4:1, the side that stays, the width at its own scale", () => {
    const cases: [number, number, FigureBox][] = [
      [960, 1599, { ratio: 960 / 1599, crop: null, naturalWidth: 960 }], // 0.60, the squashed one of #332
      [400, 1200, { ratio: 1 / 3, crop: null, naturalWidth: 400 }], // 1:3 as it is
      [300, 1200, { ratio: 1 / 4, crop: null, naturalWidth: 300 }], // 1:4: the limit, not cut
      [240, 1200, { ratio: 1 / 4, crop: "top", naturalWidth: 240 }], // 1:5 → 1:4, its top kept
      [48, 384, { ratio: 1 / 4, crop: "top", naturalWidth: 48 }], // 1:8 at the smallest side
      [1200, 300, { ratio: 4, crop: null, naturalWidth: 1200 }], // 4:1: the limit, not cut
      [1500, 300, { ratio: 4, crop: "center", naturalWidth: 1200 }], // 5:1 → 4:1, its centre kept
      [1600, 200, { ratio: 4, crop: "center", naturalWidth: 800 }], // 8:1 → 4:1
      [384, 48, { ratio: 4, crop: "center", naturalWidth: 192 }], // a small 8:1: 192×48 at most, never enlarged
      [100, 60, { ratio: 100 / 60, crop: null, naturalWidth: 100 }], // small: never enlarged
      [48, 48, { ratio: 1, crop: null, naturalWidth: 48 }],
      [1600, 1600, { ratio: 1, crop: null, naturalWidth: 1600 }],
    ];
    for (const [w, h, box] of cases) expect(figureBox(w, h), `${w}×${h}`).toEqual(box);
  });

  it("C4: no size, or one the server cannot have stored (a side outside 48–1600 px, or beyond 8:1) — no box", () => {
    const noBox: [number | undefined, number | undefined][] = [
      [undefined, undefined],
      [320, undefined],
      [undefined, 200],
      [47, 100],
      [100, 47],
      [1601, 800],
      [800, 1601],
      [900, 100],
      [100, 900],
      [1600, 199],
    ];
    for (const [w, h] of noBox) expect(figureBox(w, h), `${w}×${h}`).toBeUndefined();
  });

  const fileId = "33333333-3333-4333-8333-333333333333";
  const sized = (width: number, height: number): FigureRef => ({ fileId, figure: fig(1, { width, height }) });
  const draw = (f: FigureRef) => render("[그림 1]", [f]);
  /** The `<img>` tag of the markup. */
  const imgTag = (html: string) => /<img\b[^>]*>/.exec(html)?.[0] ?? "";

  it("markup: a stored size boxes the picture — its fit, ratio and own-scale width; the new tab and 내려받기 are the stored original", () => {
    const narrow = draw(sized(240, 1200));
    expect(imgTag(narrow)).toContain('data-fit="top"');
    expect(imgTag(narrow)).toContain('style="--figure-ratio:0.25;--figure-natural-width:240px"');
    expect(imgTag(narrow)).toMatch(/width="240"[^>]*height="1200"/);
    expect(imgTag(draw(sized(1600, 200)))).toContain('data-fit="center"');
    expect(imgTag(draw(sized(1600, 200)))).toContain("--figure-ratio:4;--figure-natural-width:800px");
    expect(imgTag(draw(sized(320, 200)))).toContain('data-fit="whole"');
    expect(imgTag(draw(sized(320, 200)))).toContain("--figure-ratio:1.6;--figure-natural-width:320px");
    // C5: the picture opens its stored copy in a new tab; 내려받기 downloads that same original — nothing of the box.
    expect(narrow).toContain(
      `<a href="/api/files/${fileId}/content?inline=1" target="_blank" rel="noopener noreferrer">`,
    );
    expect(narrow).toMatch(
      new RegExp(
        `<a href="/api/files/${fileId}/content" download="" data-testid="web-figure-download">내려받기</a>`,
      ),
    );
  });

  it("markup (C4): no usable size — drawn free: no size attributes, no box", () => {
    const noSize: FileFigure = {
      n: 1,
      caption: "성산일출봉 전경",
      site: "travel.test",
      pageUrl: "https://travel.test/seongsan.html",
    };
    for (const f of [
      { fileId, figure: noSize },
      { fileId, figure: fig(1, { width: 2000, height: 100 }) },
      { fileId, figure: fig(1, { width: 900, height: 100 }) },
    ]) {
      const tag = imgTag(draw(f));
      expect(tag).toContain('data-fit="free"');
      expect(tag).not.toMatch(/\b(width|height|style)=/);
    }
  });
});
