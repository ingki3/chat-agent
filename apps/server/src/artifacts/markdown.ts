import { type Catalogued, GFM_OPTIONS, catalogued, inOrder, isBreakTag } from "@agentlee/shared";
import { type Options, micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";
import { math, mathHtml } from "micromark-extension-math";
import { visualHtmlExtension } from "./visual.js";

type HtmlExtension = NonNullable<Options["htmlExtensions"]>[number];

/**
 * A markdown artifact as HTML, made by the server (#172): the served original (`/a/:id/v/:ver/raw`) and the PDF
 * export. The app itself renders markdown with the chat's renderer (react-markdown); this is the same policy for
 * the pages the server sends:
 * - raw HTML in the markdown is shown as text, never parsed (micromark's `allowDangerousHtml` stays off), so
 *   `<script>` or `<img onerror=…>` are inert text;
 * - link URLs are limited to safe protocols (`allowDangerousProtocol` off: `javascript:`, `data:` … become empty);
 * - images become links (no request to wherever the markdown points — the CSP refuses them anyway);
 * - math is KaTeX as MathML only (no stylesheet needed), with `trust: false` (no `\href`, `\url`, `\html…`);
 * - charts, cards and callouts (#265) are drawn from their fenced blocks and quotes (`visual.ts`, styles
 *   `VISUAL_STYLE`); a block that is not drawn stays code with its reason;
 * - `diagrams` (the PDF export, #183): finished mermaid blocks are marked for the renderer (`diagrams.ts`);
 * - `breaks` (#598): a table cell's `<br>` is a line break. Off for what is kept as HTML — a deck, a downloaded page —
 *   where it stays the text it was.
 * The page around it has no script (`serve.ts`).
 */
export function markdownHtml(markdown: string, diagrams = false, breaks = false): string {
  // In order, each by the name of what it writes (#608): a new mark's extension goes in here.
  const steps: readonly Catalogued<HtmlExtension>[] = [
    catalogued("md.base", gfmHtml()),
    ...(breaks ? [catalogued("md.html", cellBreaks)] : []),
    catalogued(
      "md.math",
      mathHtml({ output: "mathml", throwOnError: false, trust: false, strict: "ignore" }),
    ),
    catalogued("visual", visualHtmlExtension(markdown, diagrams)),
  ];
  const html = micromark(markdown, {
    allowDangerousHtml: false,
    allowDangerousProtocol: false,
    extensions: [gfm(GFM_OPTIONS), math()],
    htmlExtensions: inOrder(...steps),
  });
  // Every `<img` in the output is micromark's own (raw HTML is escaped), with its attributes escaped.
  return html.replace(IMG, (_, src: string, alt: string) =>
    src
      ? `<a href="${src}" class="imglink">🖼 ${alt || "그림"}</a>`
      : `<span class="badlink">🖼 ${alt || "그림"}</span>`,
  );
}

/** `<br>` in a table cell is a line break (#598); every other tag, and one in a picture's description, is text. */
const cellBreaks: HtmlExtension = {
  exit: {
    htmlTextData(token) {
      const html = this.sliceSerialize(token);
      // `tableAlign`: set by the GFM extension while it writes a table (its own code handler asks it too).
      if (this.getData("tableAlign" as never) && isBreakTag(html)) {
        this.setData("lastWasTag");
        this.tag(html); // one of the three forms `isBreakTag` knows: no attribute, nothing else of the text
        if (this.getData("lastWasTag")) return; // not written in a picture's description, which holds no tags
      }
      this.raw(this.encode(html));
    },
  },
};

const IMG = /<img src="([^"]*)" alt="([^"]*)"(?: title="[^"]*")? \/>/g;

/** Styles of a rendered markdown page (light and dark, as the server's other pages). */
export const MARKDOWN_STYLE =
  ".md{max-width:820px;margin:0 auto;font-size:15px;line-height:1.65;overflow-wrap:anywhere}" +
  ".md h1{font-size:24px;margin:8px 0 14px}.md h2{font-size:20px;margin:22px 0 10px}.md h3{font-size:17px;margin:18px 0 8px}" +
  ".md p,.md ul,.md ol,.md blockquote,.md pre,.md table{margin:0 0 12px}" +
  ".md blockquote{padding:2px 12px;border-left:3px solid #8886;opacity:.9}" +
  ".md code{font:13px/1.5 ui-monospace,Menlo,monospace;background:#8882;border-radius:4px;padding:1px 4px}" +
  ".md pre{padding:10px 12px;background:#8881;border:1px solid #8884;border-radius:8px;overflow:auto;white-space:pre-wrap;word-break:break-word}" +
  ".md pre code{background:none;padding:0}.md table{display:block;overflow:auto}" +
  // Inline code keeps its spaces (a 깊이 조사 report shows names and passages as code, #233) and still wraps.
  ".md :not(pre)>code{white-space:pre-wrap;overflow-wrap:anywhere}" +
  ".md th{position:static}.md img{max-width:100%}.md .math-display{overflow:auto;margin:0 0 12px}" +
  ".md a{color:#2f6fb0}.md hr{border:0;border-top:1px solid #8886;margin:16px 0}" +
  // On screen as in the app (#261): Korean breaks only at spaces; a table cell folds at words only (its minimum
  // width never shrinks to one letter), so a wide table scrolls; inline code in a cell follows the cell; inline
  // math wider than the page scrolls inside itself, on the text's baseline, links above its box (where
  // `baseline-source` is known — not Safari, where wide inline math overflows as before: a known limit).
  // Print and the PDF export keep their layout.
  "@media screen{.md{word-break:keep-all}.md :is(th,td){overflow-wrap:break-word;word-break:keep-all}" +
  ".md :is(th,td) code{overflow-wrap:break-word}" +
  "@supports (baseline-source:last){.md .math-inline{display:inline-block;max-width:100%;overflow-x:auto;" +
  "overflow-y:hidden;baseline-source:last;box-sizing:border-box;padding:4px 3px 4px 0;" +
  "margin:-4px -3px -4px 0}.md a{position:relative;z-index:1}}}";

/**
 * The frame of a 깊이 조사 report (#386, `ArtifactStore.isReport`), after `MARKDOWN_STYLE`: its four parts as
 * `renderReport` writes them — the head (title and the job's line), the body, "출처" and "한계" (always the last two
 * top-level `h2`; a footnote section has one of its own, inside it). Looks only: it never adds, hides, moves or joins
 * text (no `content`, no `display`), so nothing shows that the scrubbing of the text has not seen. The app's own is
 * in `styles.css`.
 */
export const REPORT_STYLE =
  ".report>h1:first-child{font-size:28px;line-height:1.3;margin:8px 0 10px}" +
  // The title is written as code (kept verbatim, #233): shown as a title.
  ".report>h1:first-child>code{font:inherit;background:none;padding:0}" +
  ".report>h1:first-child+blockquote{margin:0 0 24px;padding:0 0 4px;border-left:0;border-bottom:1px solid #8886;font-size:13px}" +
  ".report>h2:nth-last-of-type(-n+2){margin-top:32px;padding-top:16px;border-top:1px solid #8886;font-size:17px;break-after:avoid}" +
  ".report>h2:nth-last-of-type(-n+2)~:not(h2){font-size:13px}" +
  "@media print{.report>h2:nth-last-of-type(-n+2)~ol>li{break-inside:avoid}}" +
  "@media screen and (prefers-color-scheme:dark){.report a{color:#7fb0e0}}";
