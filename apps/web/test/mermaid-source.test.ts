import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import Markdown from "../src/chat/Markdown.js";
import { diagramSources } from "../../server/src/artifacts/diagrams.js";
import { exportDocument } from "../../server/src/artifacts/export.js";

/** What the app hands its diagram block: the source it counts and draws, and whether the block is finished. */
const handed = vi.hoisted(() => ({ last: undefined as { source: string; closed: boolean } | undefined }));
vi.mock("../src/chat/MermaidBlock.js", () => ({
  MermaidBlock: ({ source, closed }: { source: string; closed: boolean }) => {
    handed.last = { source, closed };
    return null;
  },
}));

it.each([
  ["on its own", "", ""],
  ["in a quote", "> ", "> "],
  ["in a list", "- ", "  "],
  ["indented", "   ", "   "],
])(
  "a diagram's source and its end (#183): the PDF reads them as the app does, whatever the line breaks — %s",
  (_, first, prefix) => {
    const breaks = ["\n", "\r\n", "\r"];
    const lines = ["```mermaid", "", "flowchart LR", "", "```"];
    let drawn = 0;
    for (let n = 0; n < breaks.length ** (lines.length - 1); n++) {
      const nl = (i: number) => breaks[Math.floor(n / breaks.length ** i) % breaks.length]!;
      const md = lines.map((l, i) => (i ? prefix : first) + l + (i < lines.length - 1 ? nl(i) : "")).join("");
      handed.last = undefined;
      renderToStaticMarkup(createElement(Markdown, { text: md }));
      const { source, closed } = handed.last!;
      const expected = closed ? [source] : [];
      drawn += expected.length;
      expect(diagramSources(exportDocument("markdown", "글", md)!.body), JSON.stringify(md)).toEqual(
        expected,
      );
    }
    expect(drawn).toBeGreaterThan(40);
  },
);
