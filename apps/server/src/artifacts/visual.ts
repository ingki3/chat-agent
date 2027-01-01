import {
  CALLOUT_ICON,
  CALLOUT_TITLE,
  UNCLOSED_REASON,
  calloutType,
  catalogued,
  type Catalogued,
  markerIsLink,
  normalizeLabel,
  cellText,
  chartLayout,
  chartPaints,
  chartTable,
  fenceClosed,
  formatNumber,
  isVisualLang,
  parseVisualBlock,
  svgMarkup,
  visualFailText,
  type CalloutType,
  type CompareBlock,
  type InlineChart,
  type Paint,
  type StatsBlock,
  type StepsBlock,
  type TimelineBlock,
  type VisualBlock,
} from "@agentlee/shared";
import type { Options } from "micromark";
import { diagramBlock } from "./diagrams.js";

/**
 * Charts, cards and callouts in the server's markdown pages (#265): the served original of a markdown artifact
 * (`/a/:id/v/:ver/raw` — also what a public link shows) and its PDF. A micromark HTML extension — never a pass over
 * the HTML afterwards (R3): a fenced code block's language and code come from its tokens, a block quote's marker from
 * its own source. The markup is fixed tags and attributes with coordinates from the shared layout; every text (labels,
 * titles, notes, reasons) is escaped where it is written. A block that is not drawn stays the code block micromark
 * made, with the one-line reason under it. No script: hover on a chart is the browser's own tooltip (SVG `<title>`,
 * none on a heatmap's cells), the values are a `<details>` table.
 */

type HtmlExtension = NonNullable<Options["htmlExtensions"]>[number];
type Handle = NonNullable<NonNullable<HtmlExtension["enter"]>["paragraph"]>;
type Ctx = ThisParameterType<Handle>;
type Token = Parameters<Handle>[0];

export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The two widths a chart is drawn at: the wide one for screens and print, the narrow one under 560px. */
const WIDE = 720;
const NARROW = 360;
const paintVar = (p: Paint) => `var(--vz-${p})`;

const foot = (source?: string, note?: string) =>
  source || note
    ? `<div class="vz-foot">${source ? `<div>출처: ${esc(source)}</div>` : ""}${note ? `<div>${esc(note)}</div>` : ""}</div>`
    : "";
const title = (t?: string) => (t ? `<div class="vz-title">${esc(t)}</div>` : "");

function chartHtml(spec: InlineChart): string {
  const wide = chartLayout(spec, WIDE);
  const narrow = chartLayout(spec, NARROW);
  const t = chartTable(spec);
  // A heatmap's hundreds of cells would say every value twice over: the table under it has them (#412).
  const titles = spec.type !== "heatmap";
  const head = t.columns
    .map((c, i) => `<th scope="col"${t.numeric[i] ? ' class="n"' : ""}>${esc(c)}</th>`)
    .join("");
  const rows = t.rows
    .map(
      (r) =>
        `<tr>${r.map((v, i) => `<td${t.numeric[i] ? ' class="n"' : ""}>${esc(cellText(v))}</td>`).join("")}</tr>`,
    )
    .join("");
  return (
    `<figure class="vz vz-chart" data-kind="chart" data-chart="${esc(spec.type)}">` +
    `<div class="vz-w">${svgMarkup(wide, paintVar, { fluid: true, titles })}</div>` +
    `<div class="vz-n">${svgMarkup(narrow, paintVar, { fluid: true, titles })}</div>` +
    `<details class="vz-data"><summary>표로 보기</summary><table><caption>${esc(wide.label)}</caption><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></details>` +
    `</figure>`
  );
}

const TREND = { up: ["▲", "증가"], down: ["▼", "감소"], flat: ["–", "변화 없음"] } as const;

function statsHtml(s: StatsBlock): string {
  const items = s.items
    .map((it) => {
      const value = typeof it.value === "number" ? formatNumber(it.value) : it.value;
      const unit = it.unit
        ? `<span class="vz-stat-unit">${/^[%‰°\p{Script=Hangul}]/u.test(it.unit) ? "" : " "}${esc(it.unit)}</span>`
        : "";
      const trend = it.trend
        ? `<span role="img" aria-label="${TREND[it.trend][1]}">${TREND[it.trend][0]}</span> `
        : "";
      const delta =
        it.delta || it.trend
          ? `<dd class="vz-stat-delta tone-${it.tone ?? "neutral"}">${trend}${esc(it.delta ?? "")}</dd>`
          : "";
      const note = it.note ? `<dd class="vz-stat-note">${esc(it.note)}</dd>` : "";
      return `<div class="vz-stat"><dt>${esc(it.label)}</dt><dd class="vz-stat-value">${esc(value)}${unit}</dd>${delta}${note}</div>`;
    })
    .join("");
  return `<div class="vz vz-stats" data-kind="stats">${title(s.title)}<dl class="vz-stat-grid">${items}</dl>${foot(s.source, s.note)}</div>`;
}

function stepsHtml(s: StepsBlock): string {
  const items = s.steps
    .map(
      (st, i) =>
        `<li><span class="vz-step-n" aria-hidden="true">${i + 1}</span><div><div class="vz-step-title">${esc(st.title)}</div>${st.detail ? `<div class="vz-step-detail">${esc(st.detail)}</div>` : ""}</div></li>`,
    )
    .join("");
  return `<div class="vz vz-steps" data-kind="steps">${title(s.title)}<ol class="vz-step-list">${items}</ol>${foot(undefined, s.note)}</div>`;
}

function compareHtml(s: CompareBlock): string {
  const list = (name: string, kind: string, items?: string[]) =>
    items?.length
      ? `<div class="vz-list vz-${kind}"><div class="vz-list-title">${name}</div><ul>${items.map((t) => `<li>${esc(t)}</li>`).join("")}</ul></div>`
      : "";
  const cols = s.columns
    .map(
      (c) =>
        `<section class="vz-col" aria-label="${esc(c.title)}"><div class="vz-col-title">${esc(c.title)}</div>` +
        (c.summary ? `<p class="vz-col-sub">${esc(c.summary)}</p>` : "") +
        list("장점", "pro", c.pros) +
        list("단점", "con", c.cons) +
        list("특징", "point", c.points) +
        (c.note ? `<p class="vz-col-sub">${esc(c.note)}</p>` : "") +
        `</section>`,
    )
    .join("");
  return `<div class="vz vz-compare" data-kind="compare">${title(s.title)}<div class="vz-compare-grid n${s.columns.length}">${cols}</div>${foot(s.source, s.note)}</div>`;
}

function timelineHtml(s: TimelineBlock): string {
  const items = s.events
    .map(
      (e) =>
        `<li><span class="vz-tl-dot" aria-hidden="true"></span><time class="vz-tl-date">${esc(e.date)}</time><div class="vz-tl-title">${esc(e.title)}</div>${e.detail ? `<div class="vz-tl-detail">${esc(e.detail)}</div>` : ""}</li>`,
    )
    .join("");
  return `<div class="vz vz-timeline" data-kind="timeline">${title(s.title)}<ol class="vz-tl">${items}</ol>${foot(s.source, s.note)}</div>`;
}

/** A drawn block's markup. */
export function visualBlockHtml(b: VisualBlock): string {
  switch (b.lang) {
    case "chart":
      return chartHtml(b.spec);
    case "stats":
      return statsHtml(b.spec);
    case "steps":
      return stepsHtml(b.spec);
    case "compare":
      return compareHtml(b.spec);
    case "timeline":
      return timelineHtml(b.spec);
  }
}

const calloutOpen = (type: CalloutType) =>
  `<aside class="callout callout-${type}" role="note" aria-label="${CALLOUT_TITLE[type]}"><div class="callout-title"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" class="callout-icon"><path d="${CALLOUT_ICON[type]}"/></svg>${CALLOUT_TITLE[type]}</div>`;

/**
 * The micromark extension. One per document (it keeps the state of the block being compiled). Handlers it replaces
 * do exactly what micromark's own do (micromark 4.0.3 `lib/compile.js`), plus:
 * - fenced code: compiled into a buffer of its own while its language, fence lines and code values are collected from the
 *   tokens; at its end, a visual block that is closed and valid is written in place of the code, any other visual
 *   block as the code plus its reason, everything else unchanged; with `diagrams` (the PDF export, #183) a closed
 *   mermaid block is marked for the renderer (`diagramBlock`), its code from the tokens too;
 * - block quote: compiled into a buffer; one whose own source (`markdown`, by the token's offsets) starts with a
 *   callout marker line (`calloutType`) and whose first paragraph starts at that marker is written as an `<aside>`
 *   with icon and title, the text of that paragraph up to its first line ending (the marker) dropped — the whole
 *   paragraph when the marker is all it holds. Anything else stays a `<blockquote>`.
 */
export function visualHtmlExtension(markdown: string, diagrams = false): HtmlExtension {
  type Fence = { lang: string; values: { line: number; text: string }[]; fences: number[] };
  let fence: Fence | null = null;
  /** The document's line breaks in order, once a marked block needs them. */
  let breaks: string[] | undefined;
  /** Each open block quote: a callout's type and where its marker is, whether it turned out to be one. */
  const quotes: { type: CalloutType | null; markerAt: number; callout: boolean; skipping: boolean }[] = [];

  /** Every line between the two fences, blank ones too (#265 review): the same code the app and the citation check
   *  parse — the same error line, the same length. (In a tight list the HTML has lost the line breaks.) */
  const codeOf = (f: Fence, written?: string[]) => {
    const [open, close] = f.fences as [number, number];
    const lines: string[] = Array.from({ length: Math.max(0, close - open - 1) }, () => "");
    for (const v of f.values) if (v.line > open && v.line < close) lines[v.line - open - 1] = v.text;
    if (!written) return lines.join("\n");
    // With the document's line breaks as written, for a diagram's length (#183): the app's parser drops the first and
    // the last of them from the whole, a CR and the LF of the next line as one where the prefix between them is gone.
    const all = lines.map((l, i) => written[open + i - 1]! + l).join("") + (written[close - 2] ?? "");
    return all.replace(/^(\r?\n|\r)|(\r?\n|\r)$/g, "");
  };

  /** The blocks written from a fence (#608): the first that takes it writes it, else it is code. A new one goes in here. */
  type Written = Fence & {
    /** What is written when no block takes it. */
    html: string;
    /** Its own markdown, fences included. */
    source: string;
    /** Its closing fence is missing. */
    open: boolean;
  };
  const BLOCKS: readonly Catalogued<(f: Written) => string | undefined>[] = [
    catalogued("mermaid", (f) => {
      if (!diagrams || f.lang !== "mermaid" || f.fences.length < 2) return undefined;
      const code = codeOf(f, (breaks ??= markdown.match(/\r\n?|\n/g) ?? []));
      // Finished as the app sees it: the same function over the same source.
      return fenceClosed(f.source, code) ? diagramBlock(esc(code)) : undefined;
    }),
    catalogued("visual", (f) => {
      const { lang } = f;
      if (!isVisualLang(lang)) return undefined;
      const failed = (reason: string) =>
        `<div class="vz-failed">${f.html}<p class="vz-reason">${esc(visualFailText(lang, reason))}</p></div>`;
      if (f.open) return failed(UNCLOSED_REASON);
      const r = parseVisualBlock(lang, codeOf(f));
      return r.ok ? visualBlockHtml(r.block) : failed(r.reason);
    }),
  ];

  const tight = (ctx: Ctx) => {
    const stack = ctx.getData("tightStack");
    return stack[stack.length - 1];
  };

  return {
    enter: {
      codeFenced(this: Ctx) {
        this.lineEndingIfNeeded();
        fence = { lang: "", values: [], fences: [] };
        this.buffer();
        this.tag("<pre><code");
        this.setData("fencesCount", 0);
      },
      blockQuote(this: Ctx, token: Token) {
        // Its source from the document (a container token cannot be serialized on its own): its first line may be a
        // marker. It is a callout only if a paragraph starts right at that marker (as the app and the citation check
        // decide: `> [!WARNING]` then `> ---` is a heading, not a callout — #265 review), so the quote is compiled
        // into a buffer and opened as a box or a quote at its end.
        const src = markdown.slice(token.start.offset, token.end.offset);
        const found = calloutType(src);
        // A marker the document defines as a link reference (`[!NOTE]: /url`) is that link (micromark gathers every
        // definition before compiling), as in the app.
        const defs = this.getData("definitions");
        const type =
          found && markerIsLink(found, (l) => Object.hasOwn(defs, normalizeLabel(l))) ? null : found;
        quotes.push({
          type,
          markerAt: type ? token.start.offset + src.indexOf("[") : -1,
          callout: false,
          skipping: false,
        });
        this.getData("tightStack").push(false);
        this.lineEndingIfNeeded();
        this.buffer();
        this.tag("<blockquote>");
      },
      paragraph(this: Ctx, token: Token) {
        const q = quotes[quotes.length - 1];
        const marker = !!q?.type && token.start.offset === q.markerAt;
        if (marker) q!.callout = true;
        if (!tight(this)) {
          this.lineEndingIfNeeded();
          // The marker paragraph: everything up to its first line ending goes to a buffer that is dropped.
          if (marker) {
            q!.skipping = true;
            this.buffer();
          }
          this.tag("<p>");
        }
        this.setData("slurpAllLineEndings");
      },
    },
    exit: {
      codeFencedFenceInfo(this: Ctx) {
        const value = this.resume();
        this.tag(` class="language-${value}"`);
        // The language as markdown reads it (character references decoded, `st&#97;ts` is `stats` — as in the app):
        // micromark's value, its own four escapes undone.
        if (fence)
          fence.lang = value.replace(
            /&(?:amp|lt|gt|quot);/g,
            (e) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"' })[e]!,
          );
      },
      codeFencedFence(this: Ctx, token: Token) {
        const count = this.getData("fencesCount") ?? 0;
        if (!count) {
          this.tag(">");
          this.setData("slurpOneLineEnding", true);
        }
        this.setData("fencesCount", count + 1);
        fence?.fences.push(token.start.line);
      },
      codeFlowValue(this: Ctx, token: Token) {
        const text = this.sliceSerialize(token);
        this.raw(this.encode(text));
        this.setData("flowCodeSeenData", true);
        fence?.values.push({ line: token.start.line, text });
      },
      codeFenced(this: Ctx, token: Token) {
        const count = this.getData("fencesCount");
        if (
          count !== undefined &&
          count < 2 &&
          this.getData("tightStack").length > 0 &&
          !this.getData("lastWasTag")
        )
          this.raw("\n");
        if (this.getData("flowCodeSeenData")) this.lineEndingIfNeeded();
        this.tag("</code></pre>");
        if (count !== undefined && count < 2) this.lineEndingIfNeeded();
        this.setData("flowCodeSeenData");
        this.setData("fencesCount");
        this.setData("slurpOneLineEnding");
        const html = this.resume();
        const f = fence && {
          ...fence,
          html,
          source: markdown.slice(token.start.offset, token.end.offset),
          open: count === undefined || count < 2,
        };
        fence = null;
        for (const { item: block } of f ? BLOCKS : []) {
          const drawn = block(f!);
          if (drawn !== undefined) return this.raw(drawn);
        }
        this.raw(html);
      },
      blockQuote(this: Ctx) {
        const q = quotes.pop();
        this.getData("tightStack").pop();
        this.lineEndingIfNeeded();
        // The buffer starts with the `<blockquote>` written above: a callout's box in its place.
        const inner = this.resume();
        this.raw(
          q?.callout && q.type
            ? `${calloutOpen(q.type)}${inner.slice("<blockquote>".length)}</aside>`
            : `${inner}</blockquote>`,
        );
        this.setData("slurpAllLineEndings");
      },
      paragraph(this: Ctx) {
        const q = quotes[quotes.length - 1];
        if (q?.skipping) {
          // The marker was the whole paragraph.
          q.skipping = false;
          this.resume();
          return;
        }
        if (tight(this)) this.setData("slurpAllLineEndings", true);
        else this.tag("</p>");
      },
      lineEnding(this: Ctx, token: Token) {
        const q = quotes[quotes.length - 1];
        if (q?.skipping) {
          // The end of the marker line: drop it and open the paragraph again for the rest.
          q.skipping = false;
          this.resume();
          this.tag("<p>");
          return;
        }
        if (this.getData("slurpAllLineEndings")) return;
        if (this.getData("slurpOneLineEnding")) {
          this.setData("slurpOneLineEnding");
          return;
        }
        if (this.getData("inCodeText")) {
          this.raw(" ");
          return;
        }
        this.raw(this.encode(this.sliceSerialize(token)));
      },
    },
  };
}

const vars = (dark: boolean) =>
  Object.entries(chartPaints(dark))
    .map(([k, v]) => `--vz-${k}:${v}`)
    .join(";");

const LIGHT = {
  panel: "#ffffff",
  bg: "#f7f6f3",
  line: "#dedad2",
  fg: "#23211d",
  muted: "#6f6a60",
  accent: "#2f5d8a",
  accentWeak: "#e3ecf5",
  ok: "#2e7d4f",
  okWeak: "#e5f2ea",
  warn: "#a2581a",
  warnWeak: "#fbeedd",
  error: "#b3261e",
  errorWeak: "#fbe4e2",
  violet: "#6250d6",
  violetWeak: "#ecebfb",
};
const DARK: typeof LIGHT = {
  panel: "#262522",
  bg: "#1d1c1a",
  line: "#3a3833",
  fg: "#ecebe7",
  muted: "#a09b90",
  accent: "#7fb0e0",
  accentWeak: "#24323f",
  ok: "#6cc08f",
  okWeak: "#22332a",
  warn: "#e3a066",
  warnWeak: "#3a2b1d",
  error: "#f08b84",
  errorWeak: "#3d2220",
  violet: "#9085e9",
  violetWeak: "#2e2b45",
};
const tokens = (t: typeof LIGHT) =>
  Object.entries(t)
    .map(([k, v]) => `--vc-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${v}`)
    .join(";");

/**
 * Styles of the drawn blocks in a server page: the app's colours, light by default and dark with the system's
 * choice (the page's own dark mode); print always light. Kept apart from `MARKDOWN_STYLE`.
 */
export const VISUAL_STYLE =
  `.md{${vars(false)};${tokens(LIGHT)}}` +
  `@media screen and (prefers-color-scheme:dark){.md{${vars(true)};${tokens(DARK)}}}` +
  ".vz{margin:14px 0;border:1px solid var(--vc-line);border-radius:12px;background:var(--vc-panel);color:var(--vc-fg);break-inside:avoid;overflow:hidden}" +
  ".vz svg{display:block;max-width:100%;height:auto}.vz svg text{font-family:inherit}.vz-chart{padding:4px 0}" +
  ".vz-n{display:none}@media screen and (max-width:560px){.vz-w{display:none}.vz-n{display:block}}" +
  ".vz-data{margin:0 12px 10px;font-size:13px}.vz-data summary{cursor:pointer;color:var(--vc-muted)}" +
  ".vz-data table{margin-top:6px}.vz-data caption{text-align:left;color:var(--vc-muted);font-size:12px}" +
  ".vz-data td.n,.vz-data th.n{text-align:right;font-variant-numeric:tabular-nums}" +
  "@media print{.vz-data{display:none}}" +
  ".vz-title{padding:12px 14px 0;font-weight:600}.vz-foot{padding:0 14px 12px;font-size:12px;color:var(--vc-muted)}" +
  ".vz-stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:0;padding:12px 14px 14px}" +
  ".vz-stat{padding:10px 12px;border-radius:10px;background:var(--vc-bg)}.vz-stat dt{font-size:12.5px;color:var(--vc-muted)}.vz-stat dd{margin:0}" +
  ".vz-stat-value{margin-top:2px!important;font-size:24px;font-weight:650;line-height:1.2}.vz-stat-unit{font-size:14px;font-weight:500;color:var(--vc-muted)}" +
  ".vz-stat-delta{margin-top:4px!important;font-size:12.5px;color:var(--vc-muted)}.vz-stat-delta.tone-good{color:var(--vc-ok)}.vz-stat-delta.tone-bad{color:var(--vc-error)}" +
  ".vz-stat-note{margin-top:4px!important;font-size:12px;color:var(--vc-muted)}" +
  ".vz-step-list,.vz-tl{list-style:none;margin:0!important;padding:12px 14px 4px}" +
  ".vz-step-list li{display:grid;grid-template-columns:28px 1fr;gap:10px;padding-bottom:12px}" +
  ".vz-step-n{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:50%;background:var(--vc-accent-weak);color:var(--vc-accent);font-weight:650;font-size:13px}" +
  ".vz-step-title{font-weight:600;padding-top:3px}.vz-step-detail,.vz-tl-detail,.vz-col-sub{font-size:13.5px;color:var(--vc-muted)}" +
  ".vz-compare-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;padding:12px 14px 14px}.vz-compare-grid.n3{grid-template-columns:repeat(3,minmax(0,1fr))}" +
  "@media screen and (max-width:560px){.vz-compare-grid,.vz-compare-grid.n3,.vz-stat-grid{grid-template-columns:minmax(0,1fr)}}" +
  ".vz-col{padding:12px;border:1px solid var(--vc-line);border-radius:10px}.vz-col-title{font-weight:650}.vz-col-sub{margin:4px 0 0!important}" +
  ".vz-list{margin-top:10px}.vz-list-title{font-size:12px;color:var(--vc-muted)}.vz-list ul{list-style:none;margin:0!important;padding:0}" +
  ".vz-list li{position:relative;padding-left:18px;font-size:13.5px}.vz-list li::before{position:absolute;left:2px;font-weight:700}" +
  ".vz-pro li::before{content:'✓';color:var(--vc-ok)}.vz-con li::before{content:'✕';color:var(--vc-error)}.vz-point li::before{content:'•';color:var(--vc-muted)}" +
  ".vz-tl{position:relative;padding-left:34px}.vz-tl::before{content:'';position:absolute;left:18px;top:20px;bottom:14px;width:2px;background:var(--vc-line)}" +
  ".vz-tl li{position:relative;padding-bottom:12px}.vz-tl-dot{position:absolute;left:-20px;top:5px;width:10px;height:10px;border-radius:50%;background:var(--vc-accent);box-shadow:0 0 0 3px var(--vc-panel)}" +
  ".vz-tl-date{display:block;font-size:12px;color:var(--vc-muted)}.vz-tl-title{font-weight:600}" +
  ".vz-failed{margin:0 0 12px}.vz-failed pre{margin:0}.vz-reason{margin:4px 0 0!important;font-size:12.5px;color:var(--vc-warn)}" +
  ".callout{--c:var(--vc-accent);--cw:var(--vc-accent-weak);margin:12px 0;padding:10px 14px;border-left:4px solid var(--c);border-radius:4px 10px 10px 4px;background:var(--cw);break-inside:avoid}" +
  ".callout-tip{--c:var(--vc-ok);--cw:var(--vc-ok-weak)}.callout-important{--c:var(--vc-violet);--cw:var(--vc-violet-weak)}" +
  ".callout-warning{--c:var(--vc-warn);--cw:var(--vc-warn-weak)}.callout-caution{--c:var(--vc-error);--cw:var(--vc-error-weak)}" +
  ".callout-title{display:flex;align-items:center;gap:6px;margin-bottom:4px;font-weight:650;font-size:13.5px;color:var(--c)}" +
  ".callout-icon{fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}.callout>:last-child{margin-bottom:0}";

/**
 * Number cards as the app's thin rows (#663, `visual.css`), after `VISUAL_STYLE` and only in a served markdown
 * document (page, public link, PDF, HTML download). A deck keeps `VISUAL_STYLE`'s cards: its styles are built on them
 * and its HTML is stored. Not for the screen only: a printed page has the rows too.
 */
export const STAT_ROWS_STYLE =
  ".vz-stats{box-sizing:border-box;max-width:560px}.vz-stat-grid{display:flow-root;padding:2px 14px 8px}" +
  ".vz-stat{display:grid;grid-template-columns:minmax(0,1fr) fit-content(55%);column-gap:12px;align-items:baseline;padding:7px 0;border-radius:0;background:none;overflow-wrap:anywhere}" +
  ".vz-stat+.vz-stat{border-top:1px solid var(--vc-line)}.vz-stat dt{font-size:14px;color:inherit}" +
  ".vz-stat-value{grid-area:1/2;margin-top:0!important;font-size:17px;letter-spacing:-.01em;text-align:right}" +
  ".vz-stat-delta{grid-area:2/2;margin-top:0!important;font-variant-numeric:tabular-nums;text-align:right}" +
  ".vz-stat-note{grid-area:2/1;margin-top:0!important;line-height:1.45}.vz-stat-value+.vz-stat-note{grid-column:1/-1}";
