/**
 * Names and dates joined by hyphens in an answer's table cell ("Raon-1", "2026-11", "GPT-4o-mini") kept on one line
 * (#261). A cell folds at words only (`styles.css`), but Chrome also breaks after a hyphen before a digit or letter
 * — "Raon- / 1" — and no CSS turns that off: each such run is wrapped in a `nobr` span (`white-space: nowrap`).
 * Display only: the text and its order are unchanged (copying gives the same text). Runs last, after the citation
 * markers; math (KaTeX) is left alone. The server's markdown page does the same (`artifacts/markdown.ts`).
 */

type Hast = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Hast[];
};

/** Letters or digits joined by hyphens, with no space: one unit on screen. */
export const HYPHEN_JOINED = /[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+/g;

const isMath = (el: Hast) => {
  const cls = el.properties?.className;
  return (Array.isArray(cls) ? cls : [cls]).some((c) => typeof c === "string" && /^katex/.test(c));
};

/** `text` split into plain text and `nobr` spans around each hyphen-joined run (the node itself when it has none). */
function split(text: string): Hast[] {
  const out: Hast[] = [];
  let at = 0;
  for (const m of text.matchAll(HYPHEN_JOINED)) {
    if (m.index > at) out.push({ type: "text", value: text.slice(at, m.index) });
    out.push({
      type: "element",
      tagName: "span",
      properties: { className: ["nobr"] },
      children: [{ type: "text", value: m[0] }],
    });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ type: "text", value: text.slice(at) });
  return out;
}

function walk(node: Hast, inCell: boolean) {
  const kids = node.children;
  if (!kids) return;
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i]!;
    if (k.type === "text" && inCell && k.value && /[A-Za-z0-9]-[A-Za-z0-9]/.test(k.value)) {
      const parts = split(k.value);
      kids.splice(i, 1, ...parts);
      i += parts.length - 1;
    } else if (k.type === "element" && !isMath(k) && k.tagName !== "pre") {
      walk(k, inCell || k.tagName === "td" || k.tagName === "th");
    }
  }
}

export function rehypeTableTokens() {
  return (tree: Hast) => walk(tree, false);
}
