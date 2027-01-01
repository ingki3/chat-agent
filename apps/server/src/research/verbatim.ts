import { GFM_OPTIONS } from "@agentlee/shared";
import { parse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";
import { math } from "micromark-extension-math";

/** What the parser takes as a mark: every character of these is escaped … */
const WHOLE = new Set([
  "codeFencedFenceSequence",
  "codeTextSequence",
  "emphasisSequence",
  "strongSequence",
  "strikethroughSequence",
  "mathFlowFenceSequence",
  "mathTextSequence",
]);
/** … and of these the first that can be (an escaped one makes the rest text). */
const FIRST: Readonly<Record<string, RegExp>> = {
  atxHeadingSequence: /#/,
  setextHeadingLineSequence: /[=-]/,
  thematicBreakSequence: /[*_-]/,
  listItemMarker: /[*+.)-]/,
  blockQuoteMarker: />/,
  htmlFlow: /</,
  htmlText: /</,
  autolink: /</,
  characterReference: /&/,
  characterEscape: /\\/,
};
/** A bare address is shown as it is written, a backslash in it too: one that got one is made no address here. */
const ADDRESS: Readonly<Record<string, RegExp>> = {
  literalAutolinkHttp: /:/,
  literalAutolinkWww: /\./,
  literalAutolinkEmail: /@/,
};

/**
 * Someone's words as a Markdown quote that shows them as they were written (#665): every mark and every line, in the
 * app and in the downloaded page. The renderers' own parser says what in it would be a mark (a heading, a list,
 * emphasis, a formula, HTML, a character reference, …), that is escaped, and it is asked again until it finds none;
 * what is no mark where it stands is left as it is. A `[` is always escaped when a `]` follows: whether it is a link, a
 * footnote or a callout is for the rest of the document to say. Lines lose the spaces at their ends.
 */
export function quoted(text: string): string {
  const lines = text.split(/\r\n?|\n/).map((l) => l.trim());
  const src = lines.join("\n");
  const escaped = new Set<number>();
  for (const m of src.matchAll(/\[(?=[^]*\])/g)) escaped.add(m.index);
  // A table is one by its second line, of these characters alone: every such line, not asked for (a table that is found
  // takes those after it for its rows).
  for (const m of src.matchAll(/^(?=.*-)[- \t>]*?([|:])[- \t|:]*$/gm))
    escaped.add(m.index + m[0].indexOf(m[1]!));
  for (;;) {
    // The quote, and where each of its characters is in `src` (-1: put there here).
    let md = "";
    const at: number[] = [];
    const put = (s: string, from = -1) => {
      for (let k = 0; k < s.length; k++) at.push(from < 0 ? -1 : from + k);
      md += s;
    };
    let i = 0;
    for (const [n, line] of lines.entries()) {
      if (n) put("\n");
      put(line ? "> " : ">");
      for (let k = 0; k < line.length; k++, i++) {
        if (escaped.has(i)) put("\\");
        put(line[k]!, i);
      }
      i++;
      if (line) put("  "); // a hard break: lines stay lines
    }
    const before = escaped.size;
    const escape = (a: number, b: number, what: RegExp, all = false) => {
      for (let k = a; k < b; k++)
        if (at[k]! >= 0 && what.test(md[k]!)) {
          escaped.add(at[k]!);
          if (!all) return;
        }
    };
    const events = postprocess(
      parse({ extensions: [gfm(GFM_OPTIONS), math()] })
        .document()
        .write(preprocess()(md, undefined, true)),
    );
    for (const [when, token] of events) {
      if (when !== "enter") continue;
      const [a, b] = [token.start.offset, token.end.offset];
      const type: string = token.type;
      if (WHOLE.has(type)) escape(a, b, /[^]/, true);
      else if (type === "characterEscape") {
        if (at[a]! >= 0) escape(a, a + 1, FIRST[type]!);
      } else if (FIRST[type]) escape(a, b, FIRST[type]);
      else if (ADDRESS[type] && at.slice(a, b).includes(-1)) escape(a, b, ADDRESS[type]);
    }
    if (escaped.size === before) return md;
  }
}
