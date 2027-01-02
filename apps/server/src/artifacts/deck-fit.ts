import { readHtml } from "../public-links/html-links.js";

/**
 * How `deckHtml` starts its slides, before the styles and since: `main` with `tabindex` as its first attribute and right
 * in it a slide. Neither a `main` nor a `data-style` of a page of one's own is enough.
 */
const DECK =
  '<main tabindex="0"(?: class="st st-[a-z]+" data-style="[a-z]+")?><section class="md" aria-label="1 / [0-9]+">';

/**
 * Whether a page's text, from its first `<main` on, starts as a deck does (#738). For its name on screen only, never for
 * access or trust: the same text in a page of one's own would be called a deck too. One with none of that text left to
 * tell it by, an original or a copy, is called HTML (and the export takes it for a page too).
 */
export const startsDeck = (main: string): boolean => new RegExp(`^${DECK}`).test(main);
/** As many characters of it as that looks at, and more. */
export const DECK_START = 200;

/** Whether a page may be a deck: it has that text. In a comment or an example too, so `fitTables` asks the page itself. */
export const maybeDeck = (html: string): boolean => new RegExp(DECK).test(html);

/**
 * Whether a page is a deck, by its first `main` element as a browser's parser reads the page (#738): the text of one in a
 * comment before it is none. Only the page's start is read: what stands before a deck's `main` is under 1,000 of the
 * parser's steps in every style.
 */
export function isDeck(html: string): boolean {
  if (!maybeDeck(html)) return false;
  let main = "";
  const more = (text: string) => void (main &&= main + text);
  readHtml(
    html,
    {
      attribute: () => {},
      text: more,
      element: (name, attrs) => {
        const tag = `<${name}${attrs.map((a) => ` ${a.name}="${a.value}"`).join("")}>`;
        if (main) more(tag);
        else if (name === "main") main = tag;
      },
    },
    10_000,
  );
  return startsDeck(main);
}

/**
 * A deck's wide tables in its PNG and PDF (#621). On screen such a table scrolls; a picture and paper cannot. Run in the
 * page right before it is captured, so a deck stored earlier has it too. A table whose words fit the slide is left as it
 * is. A wider one goes on in as few tables as the smallest letters that can be read allow, one under the other and each
 * with the first column again, in the largest letters that need no more of them and cut no word. Cells are only copied
 * whole: no text of its own. When that would push out of the picture (`height`, CSS px) a slide or a row of such a table that was
 * whole in it, all of them get the smallest letters; it says "ok", or "tall" when even so one is pushed out. A page
 * whose own `main`, as the browser read it, is not a deck's is not touched. First, in a PDF of the report style, it
 * sees that neither a slide's first block right under the heading nor the space under its last one leaves a page empty
 * (steps longer than a page in one of two columns still do).
 */
export const fitTables = (height: number): string => `(() => {
  const main = document.querySelector("main");
  if (!main || !new RegExp(${JSON.stringify("^" + DECK)}).test(main.outerHTML)) return "ok";
  const print = matchMedia("print").matches, least = print ? 14 : 12, slides = [...main.children], made = [];
  const shown = (e) => print || e.getBoundingClientRect().bottom <= ${height};
  // The report style's page number stands before the heading: what has no room under it took the heading along, and left
  // the number alone on a page. A first block goes on to the next page between its items; a chart (one drawing), or an item,
  // moves there by itself: list items and rows are kept whole by the deck's styles, here a box's text and code, a card, and
  // a column's or a block's own text. One longer than a page is cut between its lines. Nor does the space under the last
  // block, which shows nothing, take a page.
  if (print) {
    for (const e of main.querySelectorAll(".st-conclusion header h2,.st-conclusion .bd>:is(.vz,.callout):first-child")) Object.assign(e.style, { breakInside: "auto", breakAfter: "auto" });
    for (const e of main.querySelectorAll(".st-conclusion .bd>:is(.vz,.callout):first-child :is(p,pre,h1,h3,h4,h5,h6,.vz-stat,.vz-col-title,.vz-foot>div)")) e.style.breakInside = "avoid";
    for (const e of main.querySelectorAll(".st-conclusion .bd>:last-child")) e.style.marginBottom = "0";
  }
  // Marked, not remembered: a row's copies have it too.
  for (const e of [...slides, ...main.querySelectorAll("tr")]) if (shown(e)) e.dataset.shown = "";
  const kept = () => [...slides, ...made.flatMap((p) => [...p.rows])].every((e) => !("shown" in e.dataset) || shown(e));
  // The window of the export is not the page: measured as wide as the paper.
  if (print) main.style.width = "1280px";
  // Code has rules of its own for where a word is cut; it keeps its spaces.
  const wrap = (cells, overflowWrap, wordBreak) => { for (const c of cells) for (const e of [c, ...c.querySelectorAll("code")]) Object.assign(e.style, { overflowWrap, wordBreak }); };
  // The words of a cell (not of a formula in it), each as its pieces of text: one may go on past a tag.
  const words = (c) => { const all = [], w = document.createTreeWalker(c, 4); let on = false;
    for (let n; (n = w.nextNode()); ) for (const m of n.data.matchAll(/[ \\t\\n\\u3000]+|[^ \\t\\n\\u3000]+/g)) {
      const p = new Range(); p.setStart(n, m.index); p.setEnd(n, m.index + m[0].length);
      if (!m[0].trim() || !(n.parentElement instanceof HTMLElement)) on = false;
      else { if (on) all.at(-1).push(p); else all.push([p]); on = true; } }
    return all; };
  // How wide the longest part of a word on one line is.
  const long = (word) => { let from = Infinity, last = Infinity, most = 0;
    for (const p of word) for (const q of p.getClientRects()) { if (q.left <= last) from = q.left; last = q.left; most = Math.max(most, q.right - from); }
    return most; };
  const inside = (e) => { const c = getComputedStyle(e); return e.clientWidth - parseFloat(c.paddingLeft) - parseFloat(c.paddingRight); };
  for (const t of main.querySelectorAll("section.md table")) {
    // A chart's own, closed.
    if (t.closest(".vz")) continue;
    const cells = [...t.querySelectorAll("th,td")], head = [...t.rows[0].cells];
    // One of two columns grows with its table: never past the slide.
    const room = (x) => Math.min(inside(x.parentElement), inside(x.closest(".in")));
    const fits = (x) => Math.max(x.scrollWidth, x.offsetWidth) <= room(x) + 1;
    wrap(cells, "break-word", "keep-all");
    if (fits(t)) { wrap(cells, "", ""); continue; }
    // A style's least width of a cell is for a table of few columns: the parts would have it only once they are apart.
    for (const c of cells) c.style.minWidth = "0";
    // Less than there is by the lines around the cells.
    const wide = room(t) - 2, px = Math.floor(parseFloat(getComputedStyle(t).fontSize)), half = Math.floor(wide / Math.min(2, head.length));
    // Every column as narrow as its longest word, in letters of this size.
    const widths = (s) => { t.style.width = "1px"; t.style.fontSize = s + "px"; return head.map((c) => c.getBoundingClientRect().width); };
    // Which columns go beside the first in each table; none when it or two alone are too wide.
    const plan = (s) => { const [first, ...w] = widths(s), all = [[]]; let x = first; if (first > wide) return;
      for (const [i, v] of w.entries()) { if (first + v > wide) return; if (x + v > wide) { all.push([]); x = first; } all.at(-1).push(i + 1); x += v; }
      return all; };
    // Too wide even alone beside the first: the one wider than half the slide gets at least that half (a table of one column, all of it), and its longest words may be cut, one by one until the two fit: no other word is, in larger letters neither.
    const left = {};
    for (let i = 0, w = widths(least); i < w.length; i++) while (w[i] + (i ? w[0] : 0) > wide) {
      const k = w[i] > w[0] ? i : 0, column = [...t.rows].map((r) => r.cells[k]);
      if (!left[k]) {
        for (const c of column) Object.assign(c.style, { whiteSpace: "normal", boxSizing: "border-box", minWidth: half + "px" });
        left[k] = column.flatMap(words).map((x) => [long(x), x]).sort((a, b) => a[0] - b[0]);
      } else {
        const next = left[k].pop();
        if (!next) throw new Error("too wide");
        for (const p of next[1]) { const e = document.createElement("span"); e.style.overflowWrap = "anywhere"; p.surroundContents(e); }
      }
      w = widths(least);
    }
    let s = least, best = plan(s);
    if (!best) throw new Error("too wide");
    for (let next; s < px && (next = plan(s + 1))?.length === best.length; s++) best = next;
    t.style.width = ""; t.style.fontSize = s + "px";
    const parts = best.map((keep) => { const x = t.cloneNode(true); for (const r of x.rows) for (const [i, c] of [...r.cells].entries()) if (i && !keep.includes(i)) c.remove(); return x; });
    t.replaceWith(...parts);
    made.push(...parts);
    for (const p of parts.slice(1)) p.style.marginTop = "1em";
    if (!parts.every(fits)) throw new Error("too wide");
  }
  if (print) main.style.width = "";
  if (!kept()) for (const p of made) p.style.fontSize = least + "px";
  return kept() ? "ok" : "tall";
})()`;
