import { readFileSync } from "node:fs";
import type { DeckStyle } from "@agentlee/shared";
import { chartColors, contrastRatio, HEAT_DEEPEST, inkOn } from "@agentlee/shared/visual-palette";

/**
 * A deck's style (#591): one `deck-styles/<id>/DESIGN.md` a style. Its front matter (colours, fonts, sizes, weights,
 * line heights, spacing) becomes the CSS here; three of its sections are what the model reads before it writes the
 * slides (`deck_style`). The file is ours, but one slip in it would break every deck, and its values go into CSS: every
 * name and every value is checked, and nothing of the file is written as it stands without one.
 */
type Tokens = ReadonlyMap<string, string>;
/** What a value is in CSS; undefined when it does not have its shape. */
type Read = (value: string) => string | undefined;
const like =
  (shape: RegExp): Read =>
  (v) =>
    shape.test(v) ? v : undefined;
const WORDS = "[가-힣A-Za-z0-9]+(?:-[가-힣A-Za-z0-9]+)*(?: [가-힣A-Za-z0-9]+(?:-[가-힣A-Za-z0-9]+)*)*";
const GENERIC = ["system-ui", "sans-serif", "serif", "monospace"];
/** One font: words, up to 40 characters, a Korean or a capital letter among them (small letters alone may be CSS's own). */
const FONT = new RegExp(`^(?=.{1,40}$)(?=.*[A-Z가-힣])${WORDS}$`);
/** Up to four fonts, none twice, a generic name only as the last. Quoted here; the device's own fonts always end the list. */
const fonts: Read = (v) => {
  const names = v.split(", ");
  const low = names.map((n) => n.toLowerCase());
  const ok = names.every((n, i) =>
    GENERIC.includes(low[i]!) ? n === low[i] && i === names.length - 1 : FONT.test(n),
  );
  if (!ok || names.length > 4 || new Set(low).size !== names.length) return undefined;
  const css = names.map((n) => (GENERIC.includes(n) ? n : `"${n}"`));
  return [...new Set([...css, "system-ui", "sans-serif"])].join(",");
};
const HEX = like(/^#[0-9a-f]{6}$/);
const EM = like(/^(?:0\.[5-9]\d?|[1-4](?:\.\d{1,2})?)em$/);
const COLORS =
  "surface on-surface muted line primary primary-soft link panel card table-head chart grid axis topic-1 topic-2 topic-3 ok ok-soft warn warn-soft no no-soft";
const VALUES: [string, Read][] = [
  ["version", like(/^alpha$/)],
  ["name", like(new RegExp(`^(?=.{1,20}$)${WORDS}$`))],
  ["description", like(/^[가-힣A-Za-z0-9][가-힣A-Za-z0-9 ,.()]{0,79}$/)],
  ...["light", "dark"].flatMap((m) =>
    COLORS.split(" ").map((c): [string, Read] => [`colors.${m}.${c}`, HEX]),
  ),
  ...["headline", "body", "label"].flatMap((t): [string, Read][] => [
    [`typography.${t}.fontFamily`, fonts],
    [`typography.${t}.fontSize`, EM],
    [`typography.${t}.fontWeight`, like(/^[1-9]00$/)],
    [`typography.${t}.lineHeight`, like(/^[12](?:\.\d{1,2})?$/)],
  ]),
  ["rounded.box", like(/^(?:0|[1-9]\d?)px$/)],
  ["spacing.page", EM],
];
/**
 * Every place a style's front matter has: a group's is null (it takes no value), a value's reads it. What the style's
 * layout does not use (`unused`) has no place: no value stands in a file and does nothing.
 */
export function placesOf(unused: readonly string[]): ReadonlyMap<string, Read | null> {
  const values = VALUES.filter(([k]) => !k.split(".").some((part) => unused.includes(part)));
  const groups = values.flatMap(([k]) =>
    [...k.matchAll(/\./g)].map((m): [string, null] => [k.slice(0, m.index), null]),
  );
  return new Map([...groups, ...values]);
}
/** Every section a file may have; true: it must, and the model reads it. */
export const SECTIONS: ReadonlyMap<string, boolean> = new Map([
  ["Overview", false],
  ["Colors", false],
  ["Typography", false],
  ["Layout", false],
  ["Voice & Content Strategy", true],
  ["Components", true],
  ["Do's and Don'ts", true],
]);
/** What is wrong with a style's file: the kind, a place known here, a line's number. Never what the file says, nor its path. */
export class StyleError extends Error {}
/** The one judge of a name, in the front matter and of a section: known, and not there yet. Its value is read after. */
function admit<T>(
  all: ReadonlyMap<string, T>,
  seen: ReadonlyMap<string, unknown>,
  name: string,
  line: number,
): T {
  const want = all.get(name);
  if (want === undefined) throw new StyleError(`unknown: line ${line}`);
  if (seen.has(name)) throw new StyleError(`twice: ${name}`);
  return want;
}
/** A DESIGN.md's values and its rules for the model; an error says what is wrong with it. */
export function parseDesign(source: string, unused: readonly string[] = []) {
  const places = placesOf(unused);
  const text = source.replace(/\r\n/g, "\n");
  // No character that does not show (a control, a direction, U+2028) stands anywhere.
  if (/[^\P{C}\n]|[\u2028\u2029]/u.test(text)) throw new StyleError("a character that does not show");
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new StyleError("no front matter");
  const tokens = new Map<string, string>();
  const at: string[] = [];
  const front = m[1]!.split("\n");
  for (const [i, line] of front.entries()) {
    // A bare `#` would begin a comment in YAML: a colour is quoted.
    const l = /^((?: {2})*)([A-Za-z0-9-]+):(?: (?:"([^"]*)"|([^"#\s].*)))?$/.exec(line);
    const depth = l ? l[1]!.length / 2 : 0;
    if (!l || depth > at.length) throw new StyleError(`bad line: ${i + 2}`);
    at.splice(depth, at.length, l[2]!);
    const key = at.join(".");
    const read = admit(places, tokens, key, i + 2);
    const v = l[3] ?? l[4];
    const css = read ? read(v ?? "") : v === undefined ? "" : undefined;
    if (css === undefined) throw new StyleError(`bad value: ${key}`);
    tokens.set(key, css);
  }
  for (const k of places.keys()) if (!tokens.has(k)) throw new StyleError(`missing: ${k}`);
  const sections = new Map<string, string>();
  let title = "";
  for (const [i, line] of m[2]!.split("\n").entries()) {
    // Every line Markdown could read as a heading is judged as a section's name.
    if (/^\s*(?:#|=+\s*$|-+\s*$)/.test(line)) {
      title = line.replace(/^## /, "");
      admit(SECTIONS, sections, title, front.length + 3 + i);
      sections.set(title, "");
    } else if (title) sections.set(title, `${sections.get(title)}${line}\n`);
    else if (line.trim()) throw new StyleError("text before the first section");
  }
  const rules: string[] = [];
  for (const [k, must] of SECTIONS) {
    const s = sections.get(k)?.trim();
    if (s === "" || (s === undefined && must))
      throw new StyleError(`${s === "" ? "empty" : "no"} section: ${k}`);
    if (must) rules.push(`## ${k}\n${s}`);
  }
  return { tokens, rules: rules.join("\n\n") };
}

const MARK = { "✓": "ok", "△": "warn", "✕": "no" } as const;
/**
 * A cell, an item or a heading that begins with a verdict's mark gets a class, no more: its text is neither changed nor
 * split (a value registered later is looked for in whole pieces of text, #423). A drawn block's own are passed over.
 */
const marks = (html: string) =>
  html.replace(
    /<figure class="vz [\s\S]*?<\/figure>|<div class="vz vz-compare"[\s\S]*?<\/section><\/div>|<(td|li|h1|h2)((?: align="\w+")?)>(?=\s*(?:<p>)?(?:<strong>)?([✓△✕])\s)/g,
    (all, t?: string, a?: string, s?: keyof typeof MARK) => (s ? `<${t}${a} class="v-${MARK[s]}">` : all),
  );

/** A slide's body: a box for each `###` when all are questions, else two columns when there are two (a quote's or a list's own are not counted). */
function columns(html: string): string {
  const cuts: number[] = [];
  let depth = 0;
  for (const m of html.matchAll(/<(\/?)(blockquote|ul|ol|aside|div|section|details|h3)\b[^>]*>/g)) {
    if (m[2] !== "h3") depth += m[1] ? -1 : 1;
    else if (!m[1] && depth === 0) cuts.push(m.index);
  }
  const parts = cuts.map((c, i) => html.slice(c, cuts[i + 1]));
  const asks = (part: string) => /[?\uff1f]$/.test(part.replace(/<\/h3>[\s\S]*/, "").replace(/<[^>]*>/g, ""));
  if (parts.length && parts.every(asks))
    return html.slice(0, cuts[0]) + parts.map((p) => `<div class="qa">${p}</div>`).join("");
  if (parts.length !== 2) return html;
  return `${html.slice(0, cuts[0])}<div class="cols">${parts.map((p) => `<div>${p}</div>`).join("")}</div>`;
}

/** Each slide in its box: the page number and the topic (a first paragraph of one line right before `##`), the heading, the body. The same topic has the same colour. */
function frame(slides: readonly string[]): string[] {
  const topics: string[] = [];
  return slides.map((s, i) => {
    const html = marks(s).replace(/<table>[\s\S]*?<\/table>/g, '<div class="tw">$&</div>');
    const m = /^\s*(?:<p>((?:(?!<\/p>|<br).)*)<\/p>\s*(?=<h2))?(<h[12][ >][\s\S]*?<\/h[12]>)/.exec(html);
    const k = m?.[1];
    if (k && !topics.includes(k)) topics.push(k);
    const t = k ? (topics.indexOf(k) % 3) + 1 : 0;
    const head = `<header><p class="k"><span class="n">${i + 1}</span> ${k ?? ""}</p>${m?.[2] ?? ""}</header>`;
    return `<div class="in" data-topic="${t}">${head}<div class="bd">${columns(html.slice(m ? m[0].length : 0))}</div></div>`;
  });
}

/** The drawn blocks' names of colours, and the file's. */
const PAINT =
  "vc-panel=panel vc-bg=card vc-line=line vc-fg=on-surface vc-muted=muted vc-accent=primary vc-accent-weak=primary-soft vc-ok=ok vc-ok-weak=ok-soft vc-warn=warn vc-warn-weak=warn-soft vc-error=no vc-error-weak=no-soft vz-fg=on-surface vz-muted=muted vz-grid=grid vz-axis=axis vz-panel=panel vz-s0=chart vz-on0=on0"
    .split(" ")
    .map((p) => `--${p.replace(/=(.*)/, ":var(--$1)")}`)
    .join(";");
/** Black or white, whichever stands out more: 4.58 on the worst fill there is, so 4.5 on any. */
const strongest = (fill: string): string =>
  contrastRatio("#ffffff", fill) >= contrastRatio("#000000", fill) ? "#ffffff" : "#000000";
/** What a heatmap's numbers are written in: the text's colour where it reads on the deepest cell, else the panel's strongest ink. */
const heatInk = (text: string, chart: string, panel: string): string => {
  const [top, under] = [chart, panel].map((c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)));
  const cell = top!.map((v, i) => Math.round(v * HEAT_DEEPEST + under![i]! * (1 - HEAT_DEEPEST)));
  const deepest = `#${cell.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  return contrastRatio(text, deepest) >= 4.5 ? text : strongest(panel);
};
/** `on0`, … are no places of the file: the inks that read on its `chart` and, in a framed style, on the other slices too. */
const paints = (t: Tokens, mode: "light" | "dark", framed: boolean, like: number): string => {
  const chart = t.get(`colors.${mode}.chart`)!;
  // The default look's drawings stay as they are.
  const [text, panel] = ["on-surface", "panel"].map((c) => t.get(`colors.${mode}.${c}`)!);
  // A panel may be dark on a light device too: the other colours are the ones made for a panel as dark as it is.
  const others = chartColors(strongest(panel!) === "#ffffff").filter((_, i) => i !== like);
  const inks = framed ? [chart, ...others].map(strongest) : [inkOn(chart)];
  return [...t]
    .filter(([k]) => k.startsWith(`colors.${mode}.`))
    .map(([k, v]) => `--${k.slice(8 + mode.length)}:${v}`)
    .concat(inks.map((ink, i) => `--on${i}:${ink}`))
    .concat(framed ? others.map((c, i) => `--s${i + 1}:${c}`) : [])
    .concat(framed ? `--on-heat:${heatInk(text!, chart, panel!)}` : [])
    .join(";");
};
/** The other values' names in the CSS: `hs` the headline's size, `bf` the body's font, `lw` the label's weight, …; the corners and the slide's padding. */
const SHORT: Record<string, string> = { "rounded.box": "r", "spacing.page": "pad" };
for (const t of ["headline", "body", "label"])
  for (const [n, s] of Object.entries({ fontFamily: "f", fontSize: "s", fontWeight: "w", lineHeight: "h" }))
    SHORT[`typography.${t}.${n}`] = t[0]! + s;
const sizes = (t: Tokens): string =>
  Object.entries(SHORT)
    .flatMap(([k, s]) => (t.has(k) ? `--${s}:${t.get(k)}` : []))
    .join(";") + `;--bn:${parseFloat(t.get("typography.body.fontSize")!)}`;

/** Every style's. Only proportions stand in the CSS: the values are the file's, on a phone and on paper too. */
const COMMON_CSS =
  `.md{${PAINT};font-family:var(--bf);font-weight:var(--bw)}` +
  ".md a{color:var(--link)}.md th{background:var(--table-head)}.md :is(th,td){border-color:var(--line)!important}.vz{border-radius:var(--r)}" +
  // The boxes in a block (`--ri`, a style's own proportion of the corners), a callout's two at its stripe, and code's.
  // A see-through quote is too faint for these colours.
  ".md blockquote{opacity:1}.vz-stat,.vz-col{border-radius:var(--ri)}.callout{border-radius:calc(var(--ri)*.4) var(--ri) var(--ri) calc(var(--ri)*.4)}.md pre{border-radius:calc(var(--ri)*.8)}" +
  // Code has the body's weight and line height, a headline's (`--hc`) the headline's: only its font is its own.
  ".md code{border-radius:calc(var(--ri)*.4);font-weight:var(--bw);line-height:var(--hc,var(--bh))}.vz-stat-value{line-height:calc(var(--bh)*.8)}";

/** A style with the heading and the body in boxes. */
const FRAME_CSS =
  // Korean breaks at spaces on paper too.
  `.st .md{${chartColors(false)
    .slice(1)
    .map((_, i) => `--vz-s${i + 1}:var(--s${i + 1});--vz-on${i + 1}:var(--on${i + 1})`)
    .join(";")};--ri:calc(var(--r)*1.25)}` +
  // A heatmap's numbers are the only texts of its drawing in the middle of a place and in the text's colour.
  '.st [data-chart=heatmap] [text-anchor=middle][style*="vz-fg"]{fill:var(--on-heat)!important}' +
  ".st .md{word-break:keep-all}.st .in{align-self:flex-start;max-width:none;margin:0;padding:calc(var(--pad)*var(--kp,1));min-height:100%;display:flex;flex-direction:column;box-sizing:border-box}" +
  ".st header :is(h1,h2){font-family:var(--hf);font-size:var(--hs);font-weight:var(--hw);line-height:var(--hh);--hc:calc(var(--hh)*1.153847);margin:0;text-wrap:pretty}" +
  ".st .k{font-family:var(--lf);font-size:calc(var(--ls)*var(--kl,1));color:var(--muted);margin:0 0 .5em;font-weight:var(--lw);line-height:var(--lh)}.st .n{margin-right:.9em;font-variant-numeric:tabular-nums}" +
  ".st .bd{font-size:calc(var(--bs)*var(--kb,1));line-height:var(--bh);flex:1;min-height:0;margin-top:1.1em}.st .bd :is(h1,h2){font-size:1.2em}" +
  ".st h3{font-size:.88em;color:var(--muted);font-weight:600;margin:0 0 .5em}.st li{margin:0}.st .bd :is(ul,ol):not(.vz-tl){padding-left:1.2em}" +
  ".st .cols{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:1.8em;align-items:start}" +
  // A table takes the whole width; one too wide scrolls in its box, on a phone too.
  ".st .tw{margin:0 0 12px}@media screen and (min-height:161px){.st .tw{overflow-x:auto}}.st .tw table{margin-bottom:0}" +
  // Nothing scrolls in the picture or on paper: two columns that a table leaves no room for stand one under the other.
  // Not a chart's own table: it is closed there.
  "@media print,screen and (max-height:160px){.st section.md{overflow:visible}.st .cols:has(.tw:not(.vz *)){display:flex;flex-wrap:wrap}.st .cols>div{flex:1 1 14em}.st .cols>:first-child{flex:1.15 1 16.1em}}" +
  ".st table{display:table;width:100%;border-collapse:collapse;font-size:1em}.st :is(th,td){border:0;border-bottom:1px solid var(--line);padding:.55em .5em;vertical-align:middle;overflow-wrap:break-word}.st th{color:var(--muted);font-weight:600;font-size:.88em}.st :is(th,td):not([align]){text-align:left}.st td:first-child{font-weight:600}" +
  ".st td:is(.v-ok,.v-warn,.v-no){font-weight:600;white-space:nowrap}.st td.v-ok{color:var(--ok)}.st td.v-warn{color:var(--warn)}.st td.v-no{color:var(--no)}" +
  // An item's and a heading's mark in a round spot: its first letter, by CSS alone.
  ".st li:is(.v-ok,.v-warn,.v-no){list-style:none;font-weight:var(--bw);margin:0 0 .7em -1.2em;padding-left:2em;text-indent:-2em}.st li:is(.v-ok,.v-warn,.v-no) *{text-indent:0}.st li:is(.v-ok,.v-warn,.v-no)::first-letter{font-weight:700}" +
  ".st :is(li,h1,h2):is(.v-ok,.v-warn,.v-no)::first-letter{padding:.12em .36em;margin-right:.2em;border-radius:1em}" +
  ".st :is(li,h1,h2).v-ok::first-letter{color:var(--ok);background:var(--ok-soft)}.st :is(li,h1,h2).v-warn::first-letter{color:var(--warn);background:var(--warn-soft)}.st :is(li,h1,h2).v-no::first-letter{color:var(--no);background:var(--no-soft)}" +
  // The drawn blocks grow with the body, not by `zoom`: `VISUAL_STYLE`'s px over the approved sample's body, 17.7px.
  ".st .vz{margin:0 0 .8em}.st .vz-title{font-size:.9em;padding:.75em .88em 0}.st .vz-foot{font-size:.75em;padding:0 1.05em .9em}.st .vz-data{font-size:.75em;margin:0 .9em .75em}.st .vz-data caption{font-size:.9em}" +
  ".st :is(.vz-step-title,.vz-list li,.vz-col-title){font-size:1em}.st :is(.vz-step-detail,.vz-col-sub,.vz-list-title,.vz-stat dt,.vz-stat-note){font-size:.85em}" +
  ".st :is(.vz-stat-grid,.vz-compare-grid){gap:.56em;padding:.68em .79em .79em}.st .vz-stat{padding:.56em .68em}.st .vz-stat-value{font-size:1.355em}.st .vz-stat-unit{font-size:.583em}.st :is(.vz-stat-delta,.vz-reason){font-size:.706em}" +
  "@media (min-width:561px){.st .vz-stat-grid{grid-template-columns:repeat(auto-fit,minmax(8.5em,1fr))}}" +
  ".st .vz-col{padding:.68em}.st .vz-list{margin-top:.56em}.st .vz-list li{padding-left:1.02em}" +
  ".st .vz-tl{padding:.68em .79em .23em 1.92em}.st .vz-tl::before{left:1.02em;top:1.13em;bottom:.79em}.st .vz-tl li{padding-bottom:.68em}.st .vz-tl-dot{left:-1.13em;top:.28em;width:.565em;height:.565em}.st .vz-tl-date{font-size:.678em}.st :is(.vz-tl-detail,.callout-title){font-size:.763em}" +
  // The shared violet is too faint for these colours; on a box's own, and in a verdict's, so is code on its grey.
  ".st .callout{margin:.68em 0;padding:.56em .79em}.st .callout-important{--c:var(--primary);--cw:var(--primary-soft)}:is(.st-conclusion,.st-evidence) :is(.callout,td[class^=v-]) code{background:none}" +
  "@media screen and (min-width:601px) and (min-height:620px){.st .cols svg{--c:37vh}}" +
  // Steps from left to right.
  ".st .vz-steps{border:0;background:none;overflow:visible}.st .vz-step-list{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:1.6em;padding:.2em 0!important}" +
  ".st .vz-step-list li{display:block;position:relative;border:1.5px solid var(--line);border-radius:var(--r);padding:.6em .7em;margin:0}.st .vz-step-n{width:auto;height:auto;background:none;color:var(--muted);font-size:.8em}.st .vz-step-title{padding:0}" +
  '.st .vz-step-list li+li::before{content:"→";position:absolute;left:-1.35em;top:50%;transform:translateY(-50%);color:var(--muted);font-weight:700}';
/** Steps from top to bottom, where there is no room for them side by side. */
const stepsDown = (of: string) =>
  `${of} .vz-step-list{grid-auto-flow:row}${of} .vz-step-list li+li::before{content:"↓";left:50%;top:-1.45em;transform:translateX(-50%)}`;
/** The same on a phone: one column, steps from top to bottom. */
const FRAME_PHONE =
  ".st .cols{grid-template-columns:minmax(0,1fr);gap:1.2em}.st table{font-size:.86em}.st :is(th,td){padding:.5em .35em}" +
  stepsDown(".st");

const C = ".st-conclusion";
const V = ".st-evidence";
const B = ".st-bigword";
/** A style with something at the bottom or in the middle of the slide: as high as the page on paper, as its place in the picture. */
const wholePage = (of: string) =>
  // A sentence longer than a page goes on on the next: kept whole, it would leave an empty page before it.
  `@media print{${of} .in{min-height:calc(7.5in - 1px)}${of} :is(header h2,.vz:not(.vz-chart)){break-inside:auto;break-after:auto}}@media screen and (max-height:160px){${of} .md .in{align-self:stretch;margin:0}}`;
/**
 * The page number in the slide's bottom corner, `of` the page's edge from it. With a topic, which may be of any length,
 * it is the last of the slide's column instead, as high as it is, and only moves down into the empty edge (`--edge`: in
 * the slide's em, not its own; `--pk`, how much of the file's padding it is).
 */
const corner = (of: string, side: "left" | "right", up: number) =>
  `@property --edge{syntax:"<length>";inherits:true;initial-value:0px}${of} .in{position:relative;--edge:calc(var(--pad)*var(--pk,1))}${of} header{display:contents}${of} .k{order:1;margin:0;break-before:avoid;position:relative;top:calc(var(--edge) - var(--pad)*${up});align-self:${side === "left" ? "flex-start" : "flex-end"}}` +
  `${of} [data-topic="0"] .k{position:absolute;top:auto;${side}:calc(var(--pad)*var(--kp,1));bottom:calc(var(--pad)*${up})}@media print{${of}{--pk:1.31869}}`;
/**
 * Nothing runs out to a side: steps in a place narrower than the slide (one of two columns, a box, a list) go down, and
 * where a table cannot scroll (paper, the picture) its verdicts take more lines too and a word is cut where a line has no
 * room for it — not one of four letters in up to seven columns. One of more columns has the slide's whole width.
 */
const within = (of: string) =>
  stepsDown(`${of} :not(.bd,.qa)>.vz-steps`) +
  `@media print,screen and (max-height:160px){${of} .md :is(th,td){white-space:normal}${of} .md :is(th,td,th code,td code){overflow-wrap:anywhere}${of} .md tr:not(:has(>:nth-child(8)))>*{min-width:4em}${of} .cols:has(.tw:not(.vz *) tr>:nth-child(8))>div{flex-basis:100%}}`;
type Layout = { unused: readonly string[]; framed: boolean; like: number; css: string; phone: string };
/**
 * Each style's layout, without a colour, a font or a size of its own. `unused`: the values it has no place for.
 * `like`: which of the app's chart colours the file's `chart` is like (0: its blue): that one is left out.
 * `phone`: how much of the file's sizes a phone takes (`k*`).
 */
export const LAYOUTS: Record<DeckStyle, Layout> = {
  basic: {
    unused: ["topic-1", "topic-2", "topic-3", "label"],
    framed: false,
    like: 0,
    // The sizes of before (1.9em of 1.45em, …) as proportions of the file's; `h5` and `h6` keep the browser's.
    css:
      // The shared violet is too faint for a small text on a dark device: the box keeps it, its title does not.
      ".callout-important>.callout-title{color:inherit}section.md{--ri:calc(var(--r)*5/6);line-height:var(--bh)}.in{padding:var(--pad) var(--pad) calc(var(--pad)*.42858)}" +
      ".md :is(h1,h2){font-family:var(--hf);font-weight:var(--hw);--hc:calc(var(--hh)*1.153847)}.md h1{font-size:calc(var(--hs)*1.310345);line-height:calc(var(--hh)*.96154)}.md h2{font-size:var(--hs);line-height:var(--hh)}.md h3{font-size:1.1em}" +
      ".in>:not(h1,h2,h3,h5,h6){font-size:var(--bs)}.in>h3{font-size:calc(var(--bs)*1.1)}.in>h5{font-size:calc(var(--bs)*.83)}.in>h6{font-size:calc(var(--bs)*.67)}" +
      // The drawn blocks' small letters (`VISUAL_STYLE`'s px) grow with the body too.
      ".md :is(.vz-foot,.vz-data caption,.vz-stat-note,.vz-list-title,.vz-tl-date){font-size:calc(12px*var(--bn))}.md :is(.vz-stat dt,.vz-stat-delta,.vz-reason){font-size:calc(12.5px*var(--bn))}.md :is(.vz-data,.vz-step-n){font-size:calc(13px*var(--bn))}" +
      // … and so do the circle and the room that hold one.
      ".md .vz-step-list li{grid-template-columns:calc(28px*var(--bn)) 1fr}.md .vz-step-n{width:calc(28px*var(--bn));height:calc(28px*var(--bn))}.md .vz-list li{padding-left:calc(18px*var(--bn))}" +
      ".md :is(.vz-step-detail,.vz-tl-detail,.vz-col-sub,.vz-list li,.callout-title){font-size:calc(13.5px*var(--bn))}.md .vz-stat-unit{font-size:calc(14px*var(--bn))}.md .vz-stat-value{font-size:calc(24px*var(--bn))}" +
      "@media screen and (min-width:1100px) and (min-height:620px){.vz-stats,.vz-steps,.vz-compare,.vz-timeline,.callout{zoom:1.4}}",
    phone: "",
  },
  conclusion: {
    unused: [],
    framed: true,
    like: 0,
    css:
      `${C} .in{border-top:.28em solid var(--muted);padding-top:calc(var(--pad)*.6875)}${C} .in[data-topic="1"]{border-top-color:var(--topic-1)}${C} .in[data-topic="2"]{border-top-color:var(--topic-2)}${C} .in[data-topic="3"]{border-top-color:var(--topic-3)}` +
      `${C} .qa{margin:0 0 .9em}${C} .qa h3{color:var(--on-surface);font-size:1.05em;margin:0 0 .2em}${C} .qa h3::before{content:"Q";color:var(--primary);background:var(--primary-soft);border-radius:.35em;padding:.05em .5em;margin-right:.6em;font-size:.85em}${C} .qa h3+p{color:var(--primary);font-weight:600;margin:0 0 .2em 2.2em}${C} .qa ul{margin:0 0 0 2.2em;color:var(--muted);font-size:.92em}` +
      // The muted colour of an answer's list is too faint for a block of code on a box's own colour.
      `${C} .callout pre{color:var(--on-surface)}` +
      // More steps than the file advises have the slide's whole width: two columns stand one under the other, beside a
      // table on paper and in the picture too (there `FRAME_CSS` has them in a row of boxes).
      `${C} .cols:has(.vz-step-list>:nth-child(6)){display:grid;grid-template-columns:minmax(0,1fr)}`,
    phone: `${C}{--kb:calc(1/.72);--kl:calc(.8/.58);--kp:calc(1.2/1.6)}`,
  },
  evidence: {
    unused: ["topic-1", "topic-2", "topic-3"],
    framed: true,
    like: 1,
    css:
      `${V} header :is(h1,h2){border-left:.133333em solid var(--primary);padding-left:.484848em}${corner(V, "right", 0.555556)}` +
      `${V} .bd{display:flex;flex-direction:column}${V} .bd:has(>:is(.vz,.tw)){justify-content:center}${V} .bd>.vz{border:0;flex:none}${V} .bd>.tw{margin:0}${V} .bd>p{color:var(--muted);margin:.3em 0 0}` +
      // On a box's own colour the file's fainter colours are too much.
      `${V} .callout :is(h3,td[class^=v-],.vz-steps *){color:inherit}` +
      // The chart fills what the sentence and the line under it leave, down to where its letters are 10px: then the slide scrolls.
      `@media print,screen and (min-width:601px) and (min-height:161px) and (orientation:landscape){${V} .bd>.vz-chart,${V} .bd>.vz-chart>.vz-n{display:flex;flex-direction:column;flex:1 1 auto}` +
      `${V} .bd>.vz-chart svg{--c:100vh;flex:1 1 max(36vh,min(var(--h)*.9,1800px));min-height:0}}${wholePage(V)}${within(V)}`,
    phone: `${V}{--kb:calc(1/.85);--kl:calc(.8/.68);--kp:calc(1.2/1.8);--pk:calc(3/1.8)}${V} header :is(h1,h2){font-size:calc(var(--hs)*1.45/1.65);border-left-width:.151724em;padding-left:.551724em}${V} .in{padding-bottom:calc(var(--pad)*3/1.8)}`,
  },
  bigword: {
    unused: ["topic-1", "topic-2", "topic-3"],
    framed: true,
    like: 3,
    css:
      // The empty edge above and below is as high as the page number: a long text ends over it.
      `${B}{--pk:1.3}${corner(B, "left", 0.666667)}${B} .in{justify-content:center;text-align:center;padding-block:var(--edge)}${B} .in:not([data-topic="0"]) h2{margin-top:auto}${B} .in:not([data-topic="0"]) .bd{margin-bottom:auto}${B} header :is(h1,h2){letter-spacing:-.02em}${B} header strong{color:var(--primary)}` +
      `${B} .bd{flex:none;margin-top:1.2em;color:var(--muted)}${B} .bd p{margin:0}` +
      // Its sources, and what its rules do not ask for: a list in the middle, its lines from the left.
      `${B} .bd>:not(p,h3){text-align:left}${B} .bd>:is(ul,ol){width:fit-content;max-width:100%;margin:0 auto}@media screen and (min-height:161px){${B} .bd>.vz svg{--c:42vh}}@media print{${B} .bd>.vz svg{max-height:3.7in}}${wholePage(B)}${within(B)}`,
    phone: `${B}{--kb:calc(1/1.1);--kp:calc(1.2/1.5)}${B} header :is(h1,h2){font-size:calc(var(--hs)*2.5/3.6)}`,
  },
};
/** Paper and the PDF: the padding of before (.5in .7in) for a file's 1.4em. */
const PRINT = "@media print{.in{padding:calc(var(--pad)*1.31869) calc(var(--pad)*1.84616)!important}}";

/** What a style's file makes: the page's CSS, the rules the model reads, and what the window that picks one says. */
export function fromDesign(id: DeckStyle, source: string) {
  const { unused, framed, like, css, phone } = LAYOUTS[id];
  const { tokens, rules } = parseDesign(source, unused);
  const values =
    `body{${sizes(tokens)};${paints(tokens, "light", framed, like)};background:var(--surface);color:var(--on-surface)}` +
    `@media screen and (prefers-color-scheme:dark){body{${paints(tokens, "dark", framed, like)}}}`;
  // A drawing's letters, too. `system-ui` is the device's own font, which a drawing asks for by a longer list of its own.
  const own = tokens.get("typography.body.fontFamily") === fonts("system-ui");
  const drawn = own ? "" : ".vz svg{font-family:inherit}";
  const small = `@media screen and (max-width:600px){${framed ? FRAME_PHONE : ""}${phone}}`;
  return {
    css: values + COMMON_CSS + drawn + (framed ? FRAME_CSS : "") + css + small + PRINT,
    rules,
    name: tokens.get("name")!,
    description: tokens.get("description")!,
  };
}

/** What each style's file was read as, or why it could not be: read once, when first asked for, until a restart. */
export const readStyles = new Map<DeckStyle, ReturnType<typeof fromDesign> | StyleError>();
/** A style, or its file's error: only what asks for that style fails. */
export function deckStyle(id: DeckStyle): ReturnType<typeof fromDesign> {
  let got = readStyles.get(id);
  if (!got) {
    try {
      const file = new URL(`../../deck-styles/${id}/DESIGN.md`, import.meta.url);
      got = fromDesign(id, readFileSync(file, "utf8"));
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      got = e instanceof StyleError ? e : new StyleError(`cannot be read: ${code ?? "error"}`);
    }
    readStyles.set(id, got);
  }
  if (got instanceof StyleError) throw got;
  return got;
}

/** The slides' HTML in the style's boxes. */
export const layOut = (id: DeckStyle, slides: readonly string[]): string[] =>
  LAYOUTS[id].framed ? frame(slides) : slides.map((s) => `<div class="in">${s}</div>`);
