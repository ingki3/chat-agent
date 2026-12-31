/**
 * How `deckHtml` starts its slides, before the styles and since: `main` with `tabindex` as its first attribute and right
 * in it a slide. Neither a `main` nor a `data-style` of a page of one's own is enough.
 */
const DECK =
  '<main tabindex="0"(?: class="st st-[a-z]+" data-style="[a-z]+")?><section class="md" aria-label="1 / [0-9]+">';

/** Whether a page may be a deck: it has that text. In a comment or an example too, so `fitTables` asks the page itself. */
export const maybeDeck = (html: string): boolean => new RegExp(DECK).test(html);

/**
 * A deck's wide tables in its PNG and PDF (#621). On screen such a table scrolls; a picture and paper cannot. Run in the
 * page right before it is captured, so a deck stored earlier has it too. A table whose words fit the slide is left as it
 * is. A wider one goes on in as few tables as the smallest letters that can be read allow, one under the other and each
 * with the first column again, in the largest letters that need no more of them. Cells are only copied whole: no text
 * of its own. When that would push out of the picture (`height`, CSS px) a slide or a row of such a table that was
 * whole in it, all of them get the smallest letters; it says "ok", or "tall" when even so one is pushed out. A page
 * whose own `main`, as the browser read it, is not a deck's is not touched.
 */
export const fitTables = (height: number): string => `(() => {
  const main = document.querySelector("main");
  if (!main || !new RegExp(${JSON.stringify("^" + DECK)}).test(main.outerHTML)) return "ok";
  const print = matchMedia("print").matches, least = print ? 14 : 12, slides = [...main.children], made = [];
  const shown = (e) => print || e.getBoundingClientRect().bottom <= ${height};
  // Marked, not remembered: a row's copies have it too.
  for (const e of [...slides, ...main.querySelectorAll("tr")]) if (shown(e)) e.dataset.shown = "";
  const kept = () => [...slides, ...made.flatMap((p) => [...p.rows])].every((e) => !("shown" in e.dataset) || shown(e));
  // The window of the export is not the page: measured as wide as the paper.
  if (print) main.style.width = "1280px";
  const set = (cells, style) => { for (const c of cells) for (const e of [c, ...c.querySelectorAll("code")]) Object.assign(e.style, style); };
  const inside = (e) => { const c = getComputedStyle(e); return e.clientWidth - parseFloat(c.paddingLeft) - parseFloat(c.paddingRight); };
  for (const t of main.querySelectorAll("section.md table")) {
    // A chart's own, closed.
    if (t.closest(".vz")) continue;
    const cells = [...t.querySelectorAll("th,td")], head = [...t.rows[0].cells];
    // One of two columns grows with its table: never past the slide.
    const room = (x) => Math.min(inside(x.parentElement), inside(x.closest(".in")));
    const fits = (x) => Math.max(x.scrollWidth, x.offsetWidth) <= room(x) + 1;
    set(cells, { overflowWrap: "break-word", wordBreak: "keep-all" });
    if (fits(t)) { set(cells, { overflowWrap: "", wordBreak: "" }); continue; }
    // A style's least width of a cell is for a table of few columns: the parts would have it only once they are apart.
    set(cells, { minWidth: "0" });
    // Less than there is by the lines around the cells.
    const wide = room(t) - 2, px = Math.floor(parseFloat(getComputedStyle(t).fontSize)), half = Math.floor(wide / Math.min(2, head.length));
    // Every column as narrow as its longest word, in letters of this size.
    const widths = (s) => { t.style.width = "1px"; t.style.fontSize = s + "px"; return head.map((c) => c.getBoundingClientRect().width); };
    // Which columns go beside the first in each table; none when it or two alone are too wide.
    const plan = (s) => { const [first, ...w] = widths(s), all = [[]]; let x = first; if (first > wide) return;
      for (const [i, v] of w.entries()) { if (first + v > wide) return; if (x + v > wide) { all.push([]); x = first; } all.at(-1).push(i + 1); x += v; }
      return all; };
    const w = widths(least);
    // Too wide even alone beside the first: the one wider than half the slide gets at least that half (a table of one column, all of it), and only a word longer than its line is cut.
    for (let i = 0; i < w.length; i++) if (w[i] + (i ? w[0] : 0) > wide) for (const k of new Set([0, i])) if (w[k] > half)
      set([...t.rows].map((r) => r.cells[k]), { overflowWrap: "anywhere", whiteSpace: "normal", boxSizing: "border-box", minWidth: half + "px" });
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
