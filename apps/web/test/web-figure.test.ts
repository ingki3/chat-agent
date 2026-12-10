import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { figureMarkers, type FileFigure, type PublicPart } from "@agentlee/shared";
import Markdown from "../src/chat/Markdown.js";
import { Parts } from "../src/chat/Parts.js";
import { AnswerFigures, type FigureRef } from "../src/chat/WebFigure.js";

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
