import crypto from "node:crypto";
import {
  ARTIFACT_CHART_READY_MESSAGE,
  ARTIFACT_ESCAPE_MESSAGE,
  axisLabels,
  csvText,
  exactNumber,
  niceTicks,
  wrapText,
  type ArtifactKind,
  type ChartOverlay,
  type ChartSeries,
  CHART_PANE_HEIGHT,
  chartIndicators,
  type ChartPane,
  type ChartSpec,
  type FinanceChartSpec,
  type TableData,
} from "@agentlee/shared";
import { scrubKnown } from "../secrets/known.js";
import { MARKDOWN_STYLE, markdownHtml, REPORT_STYLE } from "./markdown.js";
import { hasDiagram } from "./diagrams.js";
import { readHtml, type HtmlSink } from "../public-links/html-links.js";
import { MOTION_DRAW, MOTION_WITHIN, motionPlayer, motionSeconds, motionStill } from "./motion.js";
import { STAT_ROWS_STYLE, VISUAL_STYLE } from "./visual.js";

/**
 * How an artifact version is served (#27, PRD FR-6.5, docs/decisions/isolation.md "아티팩트 서빙").
 *
 * The original (`/a/:id/v/:ver/raw`) is always sent with a CSP whose first directive is `sandbox allow-scripts`:
 * the document gets an opaque origin wherever it is opened — in the app's `<iframe sandbox="allow-scripts">` or
 * as a top-level page — so it cannot read the app's cookies, storage or DOM, and `connect-src 'none'` stops every
 * request it could make from script. Scripts: each inline `<script>` of an HTML artifact is allowed by its
 * SHA-256 (computed here, at serve time), external ones only from the exact URLs of `CDN_ALLOW_LIST`. Inline
 * event-handler attributes (`onclick=…`) and `javascript:` URLs never run (no 'unsafe-inline' / 'unsafe-hashes').
 */

/**
 * External scripts an HTML artifact may load: exact, versioned URLs (CSP path match is exact for a path that does
 * not end in "/"), each with its Subresource Integrity hash, which is added to the `<script src>` tag at serve
 * time when the tag has none. To add one, see docs/ops.md "아티팩트" (download the file, `openssl dgst -sha384`).
 */
export const CDN_ALLOW_LIST: readonly { name: string; url: string; integrity: string }[] = [
  {
    name: "Chart.js 4.4.1",
    url: "https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js",
    integrity: "sha384-9nhczxUqK87bcKHh20fSQcTGD4qq5GhayNYSYWqwBkINBhOfQLg/P5HG5lF1urn4",
  },
];

/** More inline scripts than this in one document: the rest are not allowed (keeps the header bounded). */
export const MAX_SCRIPT_HASHES = 256;

export type ScriptTag = {
  /** Offsets of the opening tag `<script …>` in the document. */
  tagStart: number;
  tagEnd: number;
  attrs: Map<string, string>;
  /** Inline text (scripts without `src`), as the HTML parser hands it to the script engine. */
  text: string | undefined;
};

const WS = /[\t\n\f\r ]/;

/** Parses the attributes of a start tag from `i` (just after the tag name) to its `>`. Returns the end offset. */
function parseAttrs(html: string, i: number, attrs: Map<string, string>): number {
  const n = html.length;
  for (;;) {
    while (i < n && (WS.test(html[i]!) || html[i] === "/")) i++;
    if (i >= n) return n;
    if (html[i] === ">") return i + 1;
    let name = "";
    // The first character of a name may be "=" (HTML tokenizer); after that "=" ends it.
    do name += html[i++]!;
    while (i < n && !WS.test(html[i]!) && html[i] !== "/" && html[i] !== ">" && html[i] !== "=");
    while (i < n && WS.test(html[i]!)) i++;
    let value = "";
    if (html[i] === "=") {
      i++;
      while (i < n && WS.test(html[i]!)) i++;
      const q = html[i];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, i + 1);
        value = html.slice(i + 1, close === -1 ? n : close);
        i = close === -1 ? n : close + 1;
      } else {
        const start = i;
        while (i < n && !WS.test(html[i]!) && html[i] !== ">") i++;
        value = html.slice(start, i);
      }
    }
    const key = name.toLowerCase();
    if (!attrs.has(key)) attrs.set(key, value); // the first of duplicate attributes wins, as in the parser
  }
}

/**
 * Finds the `<script>` elements of an HTML document the way the HTML tokenizer does for the common cases: comments
 * are skipped, attributes may be quoted and contain `>`, and script text runs to the first `</script` followed by
 * whitespace, `/` or `>`. Line endings are normalised (CRLF/CR → LF) and NUL becomes U+FFFD before hashing, as the
 * parser does. Where this differs from a browser (e.g. the "double-escaped" `<!--<script>` state, `<script>` in
 * SVG or inside `<textarea>`), the computed hash simply does not match and that script is blocked — a mismatch
 * never lets anything else run.
 */
export function findScripts(html: string): ScriptTag[] {
  const out: ScriptTag[] = [];
  const re = /<!--|<script(?=[\t\n\f\r />])/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[0] === "<!--") {
      const end = html.indexOf("-->", m.index + 4);
      if (end === -1) break;
      re.lastIndex = end + 3;
      continue;
    }
    const attrs = new Map<string, string>();
    const tagEnd = parseAttrs(html, m.index + 7, attrs);
    let text: string | undefined;
    const close = /<\/script[\t\n\f\r />]/gi;
    close.lastIndex = tagEnd;
    const c = close.exec(html);
    const bodyEnd = c ? c.index : html.length;
    if (!attrs.has("src")) text = normalise(html.slice(tagEnd, bodyEnd));
    out.push({ tagStart: m.index, tagEnd, attrs, text });
    re.lastIndex = c ? c.index + 8 : html.length;
  }
  return out;
}

/**
 * The `<meta name="motion">` tags that begin in a page's first `before` characters (#758), a comment's too: every tag is
 * read by `parseAttrs`, so what only stands in another attribute's value, or in a script's or a style's text, is none.
 */
function motionMarks(html: string, before: number): number {
  let marks = 0;
  const re = /<!--|<([a-z][^\t\n\f\r />]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && m.index < before) {
    if (m[0] === "<!--") {
      const end = html.indexOf("-->", m.index + 4);
      const inside = html.slice(m.index + 4, end === -1 ? undefined : end);
      marks += motionMarks(inside, before - m.index - 4);
      if (end === -1) break;
      re.lastIndex = end + 3;
      continue;
    }
    const attrs = new Map<string, string>();
    re.lastIndex = parseAttrs(html, m.index + m[0].length, attrs);
    const name = m[1]!.toLowerCase();
    if (name === "meta" && attrs.get("name")?.trim().toLowerCase() === "motion") marks++;
    if (!/^(script|style|title|textarea)$/.test(name)) continue;
    const close = new RegExp(`</${name}[\\t\\n\\f\\r />]`, "gi");
    close.lastIndex = re.lastIndex;
    re.lastIndex = close.exec(html)?.index ?? html.length;
  }
  return marks;
}

const normalise = (s: string) => s.replace(/\r\n?/g, "\n").replace(/\0/g, "�");

const hashOf = (s: string) => `'sha256-${crypto.createHash("sha256").update(s, "utf8").digest("base64")}'`;

/** CSP of every served original. `scripts` = the `script-src` sources ('none' when empty). */
export function artifactCsp(scripts: readonly string[]): string {
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${scripts.length ? scripts.join(" ") : "'none'"}`,
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "connect-src 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
  ].join("; ");
}

/**
 * The second, independent policy sent with an HTML artifact. Under CSP3 a hash source also admits an *external*
 * script whose `integrity` names that hash (§ "allowing external JavaScript via hashes"), so policy A alone would
 * let `<script src="https://anywhere/x.js" integrity="sha256-<hash of an inline script>">` run. The browser
 * enforces every policy it receives; this one admits external scripts only from the exact CDN URLs, and leaves
 * inline scripts to policy A (which still demands the hash and blocks event-handler attributes).
 */
export const cdnOnlyCsp = () => `script-src 'unsafe-inline' ${CDN_ALLOW_LIST.map((c) => c.url).join(" ")}`;

/**
 * An HTML artifact ready to serve: its inline scripts' hashes and the allow-listed CDN URLs in `script-src` (policy
 * A) plus the CDN-only policy B (`cdnOnlyCsp`) — sent as two CSP headers, enforced together — and the SRI
 * `integrity` (+ `crossorigin`) added to `<script src>` tags of allow-listed URLs that have none.
 */
export function prepareHtml(html: string): { body: string; csp: readonly string[] } {
  const scripts = findScripts(html);
  const hashes = new Set<string>();
  const edits: { at: number; text: string }[] = [];
  for (const s of scripts) {
    if (s.text !== undefined) {
      if (hashes.size < MAX_SCRIPT_HASHES) hashes.add(hashOf(s.text));
      continue;
    }
    const src = (s.attrs.get("src") ?? "").trim();
    const cdn = CDN_ALLOW_LIST.find((c) => c.url === src);
    if (!cdn || s.attrs.has("integrity") || html[s.tagEnd - 1] !== ">") continue;
    // Before the tag's closing ">" (or "/>"): a value-less attribute right before it stays intact.
    let at = s.tagEnd - 1;
    if (html[at - 1] === "/") at--;
    const cross = s.attrs.has("crossorigin") ? "" : ' crossorigin="anonymous"';
    edits.push({ at, text: ` integrity="${cdn.integrity}"${cross}` });
  }
  let body = html;
  for (const e of edits.reverse()) body = body.slice(0, e.at) + e.text + body.slice(e.at);
  return {
    body,
    csp: [artifactCsp([...hashes, ...CDN_ALLOW_LIST.map((c) => c.url)]), cdnOnlyCsp()],
  };
}

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const PAGE_STYLE =
  "body{margin:0;padding:16px;font:14px/1.5 system-ui,-apple-system,'Apple SD Gothic Neo',sans-serif;color:#23211d;background:#fff}" +
  "@media (prefers-color-scheme:dark){body{color:#ecebe7;background:#1d1c1a}svg text{fill:#ecebe7}table th{background:#262522}td,th{border-color:#3a3833!important}}" +
  "h1{font-size:16px;margin:0 0 12px}table{border-collapse:collapse}th,td{border:1px solid #dedad2;padding:4px 8px;text-align:left;vertical-align:top}" +
  "th{background:#f3f1ec;position:sticky;top:0}td.n{text-align:right;font-variant-numeric:tabular-nums}";

/** A plain page around server-made markup (charts, tables, exported text). */
export const page = (title: string, inner: string) =>
  `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head><body>${inner}</body></html>`;

/** Series colours (distinct in light and dark, colour-blind friendly order). */
const COLOURS = [
  "#2f6fb0",
  "#d9822b",
  "#3d8b5a",
  "#b8423a",
  "#7b5ea7",
  "#8a6d3b",
  "#c2559c",
  "#5f6b73",
  "#a4a42a",
  "#2a9fa4",
];
/** Candles (Korean convention): rising red, falling blue. */
const UP = "#d9443a";
const DOWN = "#2f6fb0";

const fmt = (v: number) =>
  Math.abs(v) >= 1e6 || (Math.abs(v) < 1e-3 && v !== 0) ? v.toExponential(2) : `${+v.toFixed(3)}`;
/**
 * A value in a tooltip: every digit the spec has, `String(v)`'s (#306: a converted 0.12345 USD close is never rounded
 * to a few decimals; `1e-13` stays `1e-13`), with thousands separators as before.
 */
const tip = { format: exactNumber };
/** Footer lines (sources, notes) of the drawing: font size, and the width they wrap at (never cut, #306). */
const FOOTER_FONT = 11;
const FOOTER_LINES = 20;

/** What one drawing shows: a chart's own series or one of its views, over all labels or a zoomed window. */
type Drawing = {
  type: ChartSpec["type"];
  title?: string | undefined;
  xLabel?: string | undefined;
  yLabel?: string | undefined;
  unit?: string | undefined;
  labels: readonly string[];
  series: readonly ChartSeries[];
  /** Lines and bands over the price (#402), over the same labels. */
  overlays?: readonly ChartOverlay[] | undefined;
  /** Panels under the price drawing (#402), over the same labels. */
  panes?: readonly ChartPane[] | undefined;
  /** The page's indicator names (#402): each one's drawing is in a group of class `i<its index>`, to hide it by. */
  marks?: readonly string[] | undefined;
  /** Text lines under the plot (the download carries the sources this way); long ones wrap. */
  footer?: readonly string[];
};

/** Round ticks from `min` to `max` with 0 among them (만·억 when exact, #265's axis rule), as `[value, label]`. */
function zeroTicks(min: number, max: number, count: number): [number, string][] {
  const t = niceTicks(min, max, count, true);
  const labels = axisLabels(t);
  return t.ticks.map((v, i) => [v, labels[i]!] as [number, string]);
}

/** How each line over the price looks (#402): told apart by its dash as well as its colour. */
const OVERLAY_STYLE: Record<ChartOverlay["style"], { colour: string; dash: string }> = {
  solid: { colour: COLOURS[1]!, dash: "" },
  dash: { colour: COLOURS[2]!, dash: ' stroke-dasharray="7 3"' },
  dot: { colour: "currentColor", dash: ' stroke-dasharray="2 3"' },
};

/** A band over the price (#402: Bollinger): the text's colour, pale between two thin lines, its middle line thinner. */
const BAND_LOOK = { colour: "currentColor", fill: 0.08, edge: 1, middle: 0.6 };

/**
 * An indicator's line (#402): a day without a value is skipped, as in the price line; a value with none on either side
 * is also a dot — alone it has no line. With several symbols (`many`) only a line's single value is: between two
 * holidays of its market a day stands alone in a line that goes through it.
 */
function indicatorLine(
  values: readonly (number | null)[],
  x: (i: number) => number,
  y: (v: number) => string,
  o: { cls: string; colour: string; width: number; dash?: string; many?: boolean },
): string[] {
  const pts = values.flatMap((v, i) => (v === null ? [] : [`${x(i).toFixed(2)},${y(v)}`]));
  const joined = (i: number) => (o.many ? pts.length > 1 : (values[i - 1] ?? values[i + 1] ?? null) !== null);
  return [
    `<polyline class="line ${o.cls}" points="${pts.join(" ")}" fill="none" stroke="${o.colour}" stroke-width="${o.width}"${o.dash ?? ""}/>`,
    ...values.flatMap((v, i) =>
      v === null || joined(i)
        ? []
        : [`<circle class="dot ${o.cls}" cx="${x(i).toFixed(2)}" cy="${y(v)}" r="2.5" fill="${o.colour}"/>`],
    ),
  ];
}

/** The inside of a band and its two edges (#402), under its middle line; a day without both edges is not in the area. */
function drawBand(
  band: NonNullable<ChartOverlay["band"]>,
  x: (i: number) => number,
  y: (v: number) => string,
): string[] {
  const edges = [band.upper, band.lower];
  const [up, down] = edges.map((edge) =>
    edge.flatMap((v, i) =>
      v === null || edges.some((e) => e[i] === null) ? [] : [`${x(i).toFixed(2)},${y(v)}`],
    ),
  );
  const { colour, fill, edge: width } = BAND_LOOK;
  return [
    `<polygon class="band" points="${[...up!, ...down!.reverse()].join(" ")}" fill="${colour}" fill-opacity="${fill}"/>`,
    ...edges.flatMap((edge) => indicatorLine(edge, x, y, { cls: "band-edge", colour, width })),
  ];
}

/** What a day says when pointed at (`tips`, one per label, escaped; "" for none), over `[y, y + h]`. */
const hoverBands = (tips: readonly string[], x: (i: number) => number, band: number, y: number, h: number) =>
  tips.flatMap((t, i) =>
    t
      ? [
          `<rect class="hit" x="${(x(i) - band / 2).toFixed(2)}" y="${y}" width="${band.toFixed(2)}" height="${h}" fill="#888" fill-opacity="0"><title>${t}</title></rect>`,
        ]
      : [],
  );

type MacdPane = Extract<ChartPane, { kind: "macd" }>;
/** How MACD's values look (#402): its line, the dashed signal line, and bars in neither colour of the candles. */
const MACD_STYLE: Record<MacdPane["series"][number]["style"], { colour: string; dash: string }> = {
  solid: { colour: COLOURS[0]!, dash: "" },
  dash: { colour: COLOURS[1]!, dash: ' stroke-dasharray="5 3"' },
  bar: { colour: "#888", dash: "" },
};

/** The panel's name: with its symbol where there is a panel a symbol. */
const macdName = (p: MacdPane) => (p.symbol ? `${p.symbol} ${p.label}` : p.label);

/**
 * The inside of MACD's panel: bars from the zero line up or down, that line over them, then the two lines — and the
 * three names at the right of the panel's own. `colour`: its symbol's, where several are compared — its line in that,
 * the signal line in the text's: every other colour is another symbol's there. `many`: as `indicatorLine`'s.
 */
function drawMacd(
  p: MacdPane,
  x: (i: number) => number,
  y: (v: number) => string,
  o: { left: number; right: number; top: number; band: number; many: boolean; colour?: string | undefined },
): string[] {
  const look = (style: MacdPane["series"][number]["style"]) =>
    o.colour && style !== "bar"
      ? { ...MACD_STYLE[style], colour: style === "solid" ? o.colour : "currentColor" }
      : MACD_STYLE[style];
  const bw = Math.max(Math.min(o.band * 0.7, 14), 1);
  const zero = `<line class="zero" x1="${o.left}" x2="${o.right}" y1="${y(0)}" y2="${y(0)}" stroke="currentColor" stroke-opacity=".6" stroke-width="1"/>`;
  const bars = p.series.flatMap((s) =>
    s.style === "bar"
      ? s.values.flatMap((v, i) => {
          if (v === null) return [];
          const [from, to] = [Number(y(Math.max(v, 0))), Number(y(Math.min(v, 0)))];
          return `<rect class="macd-bar" x="${(x(i) - bw / 2).toFixed(2)}" y="${from}" width="${bw.toFixed(2)}" height="${(to - from).toFixed(2)}" fill="${MACD_STYLE.bar.colour}"/>`;
        })
      : [],
  );
  const lines = p.series.flatMap((s) =>
    s.style === "bar"
      ? []
      : indicatorLine(s.values, x, y, { cls: "macd", width: 2, many: o.many, ...look(s.style) }),
  );
  const legend = p.series.flatMap((s, i) => {
    const { colour, dash } = look(s.style);
    const at = o.right - (p.series.length - i) * 72;
    return [
      s.style === "bar"
        ? `<rect class="key" x="${at + 12}" y="${o.top + 2}" width="12" height="12" fill="${colour}"/>`
        : `<line class="key" x1="${at}" x2="${at + 24}" y1="${o.top + 8}" y2="${o.top + 8}" stroke="${colour}" stroke-width="2"${dash}/>`,
      `<text x="${at + 28}" y="${o.top + 12}" font-size="12">${escapeHtml(s.name)}</text>`,
    ];
  });
  return [...bars, zero, ...lines, ...legend];
}

/**
 * One panel (#402) from `top` down, `CHART_PANE_HEIGHT` tall: RSI on its own 0–100 axis with the 30 and 70 guides, one
 * line per series; MACD on an axis of its own values and 0. Then the days' hover bands (the same text as over the
 * price). `names`: the symbols of the lines over it — under several, each one's RSI line and MACD panel in its colour
 * there: that legend names them all.
 */
function drawPane(
  p: ChartPane,
  tips: readonly string[],
  left: number,
  pw: number,
  top: number,
  names: readonly string[],
  mark = "",
): string[] {
  const many = names.length > 1;
  const y0 = top + 20;
  const ph = CHART_PANE_HEIGHT - 40;
  const values = p.series.flatMap((s) => s.values).filter((v): v is number => v !== null);
  const ticks: [number, string][] =
    p.kind === "rsi"
      ? [0, 30, 70, 100].map((v) => [v, String(v)])
      : zeroTicks(Math.min(0, ...values), Math.max(0, ...values), 3);
  const [lo, hi] = [ticks[0]![0], ticks.at(-1)![0]];
  const y = (v: number) => (y0 + ph - ((v - lo) / (hi - lo)) * ph).toFixed(2);
  const band = pw / tips.length;
  const x = (i: number) => left + band * (i + 0.5);
  const name = p.kind === "macd" ? `${macdName(p)} · ${p.unit}` : p.label;
  const parts = [`<text x="${left}" y="${top + 12}" font-size="12">${escapeHtml(name)}</text>`];
  for (const [v, text] of ticks) {
    const guide = p.kind === "rsi" && v % 100 !== 0;
    parts.push(
      `<line${guide ? ' class="guide" stroke-dasharray="4 3"' : ""} x1="${left}" x2="${left + pw}" y1="${y(v)}" y2="${y(v)}" stroke="${guide ? "#888" : "#8884"}" stroke-width="1"/>`,
      `<text x="${left - 6}" y="${Number(y(v)) + 4}" text-anchor="end" font-size="11">${escapeHtml(text)}</text>`,
    );
  }
  if (p.kind === "macd") {
    const colour = p.symbol && COLOURS[names.indexOf(p.symbol) % COLOURS.length];
    parts.push(...drawMacd(p, x, y, { left, right: left + pw, top, band, many, colour }));
  } else
    p.series.forEach((s, si) =>
      parts.push(
        ...indicatorLine(s.values, x, y, {
          cls: "rsi",
          colour: COLOURS[(many ? si : si + 4) % COLOURS.length]!,
          width: 2,
          many,
        }),
      ),
    );
  parts.push(...hoverBands(tips, x, band, y0, ph));
  return [`<g class="pane${mark}">${parts.join("")}</g>`];
}

/**
 * Draws one chart as an SVG document fragment (no script). Every text — title, labels, series names, tooltips,
 * footer — comes from the spec and is escaped. Tooltips are SVG `<title>`s: one hover band per label naming every
 * value of that day — the series', the lines' over them and the panels' (#402).
 */
function drawSvg(d: Drawing): string {
  const W = 760;
  // Every source and note in full (#306: a finance source line is never cut) — wrapped to the drawing's width.
  const footer = (d.footer ?? []).flatMap((l) => wrapText(l, FOOTER_FONT, W - 16, FOOTER_LINES));
  // The drawing itself, then the panels (#402), then the footer: the drawing is the same with and without them.
  const DH = 420;
  const panes = d.panes ?? [];
  const overlays = d.overlays ?? [];
  const H = DH + panes.length * CHART_PANE_HEIGHT + footer.length * 16;
  const m = { top: d.title ? 40 : 16, right: 16, bottom: 64, left: 72 };
  const pw = W - m.left - m.right;
  const ph = DH - m.top - m.bottom;
  // Candles with volumes (#306): the volume panel takes the plot's lower quarter, on its own axis from 0 — a little
  // more with indicators (#402 C8: 40px or more on a phone; a chart without them stays as it was).
  const volumes =
    d.type === "candle"
      ? d.series.flatMap((s) => (s.volume ?? []).filter((v): v is number => v !== null))
      : [];
  const volH = volumes.length ? Math.round(ph * (overlays.length || panes.length ? 0.3 : 0.25)) : 0;
  const gap = volumes.length ? 18 : 0;
  const priceH = ph - volH - gap;
  const vals = [
    ...d.series.flatMap((s) => [
      ...s.values,
      ...(d.type === "candle" ? (s.ohlc ?? []).flatMap((q) => (q ? [q[1], q[2]] : [])) : []),
    ]),
    ...overlays.flatMap((o) => [...o.values, ...(o.band ? [...o.band.upper, ...o.band.lower] : [])]),
  ].filter((v): v is number => v !== null);
  let lo: number;
  let hi: number;
  if (d.type === "bar" || !vals.length) {
    lo = Math.min(0, ...vals);
    hi = Math.max(0, ...vals);
  } else {
    lo = Math.min(...vals);
    hi = Math.max(...vals);
  }
  if (lo === hi) hi = lo + 1;
  const pad = (hi - lo) * 0.05;
  if (d.type !== "bar" || hi > 0) hi += pad;
  if (d.type !== "bar" || lo < 0) lo -= pad;
  const y = (v: number) => m.top + priceH - ((v - lo) / (hi - lo)) * priceH;
  const n = d.labels.length;
  const band = pw / n;
  const x = (i: number) => m.left + band * (i + 0.5);
  const unit = d.unit ? ` ${d.unit}` : "";
  const parts: string[] = [];
  if (d.title)
    parts.push(
      `<text x="${W / 2}" y="24" text-anchor="middle" font-size="16" font-weight="600">${escapeHtml(d.title)}</text>`,
    );
  // Tick labels as precise as their spacing needs (no "35.373" on a 0–40 axis).
  const digits = Math.min(4, Math.max(0, 1 - Math.floor(Math.log10((hi - lo) / 4))));
  const tick = (v: number) =>
    Math.abs(v) >= 1e9 || (Math.abs(v) < 1e-3 && v !== 0)
      ? fmt(v)
      : v.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: 0 });
  // The volume panel: its own ticks from 0, under the candles.
  const vTicks = volumes.length ? zeroTicks(0, Math.max(...volumes), 2) : [];
  const vMax = vTicks.at(-1)?.[0] || 1;
  const vBase = m.top + ph;
  const vy = (v: number) => vBase - (v / vMax) * volH;
  if (volumes.length) {
    parts.push(
      `<line class="vol-sep" x1="${m.left}" x2="${W - m.right}" y1="${(vBase - volH - gap / 2).toFixed(2)}" y2="${(vBase - volH - gap / 2).toFixed(2)}" stroke="#8886" stroke-width="1"/>`,
      `<text x="${m.left + 4}" y="${(vBase - volH + 10).toFixed(2)}" font-size="10" opacity=".7">거래량</text>`,
    );
    for (const [v, label] of vTicks)
      parts.push(
        `<text class="vol-tick" x="${m.left - 6}" y="${(vy(v) + 4).toFixed(2)}" text-anchor="end" font-size="10">${escapeHtml(label)}</text>`,
      );
  }
  for (let t = 0; t <= 4; t++) {
    const v = lo + ((hi - lo) * t) / 4;
    parts.push(
      `<line x1="${m.left}" x2="${W - m.right}" y1="${y(v)}" y2="${y(v)}" stroke="#8884" stroke-width="1"/>`,
      `<text x="${m.left - 6}" y="${y(v) + 4}" text-anchor="end" font-size="11">${tick(v)}</text>`,
    );
  }
  const step = Math.ceil(n / 8);
  d.labels.forEach((l, i) => {
    if (i % step === 0)
      parts.push(
        `<text x="${x(i)}" y="${m.top + ph + 18}" text-anchor="middle" font-size="11">${escapeHtml(l.slice(0, 16))}</text>`,
      );
  });
  const k = d.series.length;
  d.series.forEach((s, si) => {
    const colour = COLOURS[si % COLOURS.length]!;
    if (d.type === "bar") {
      const bw = (band * 0.8) / k;
      s.values.forEach((v, i) => {
        if (v === null) return;
        const top = Math.min(y(v), y(0));
        const h = Math.max(Math.abs(y(v) - y(0)), 0.5);
        parts.push(
          `<rect class="bar" x="${(x(i) - band * 0.4 + bw * si).toFixed(2)}" y="${top.toFixed(2)}" width="${bw.toFixed(2)}" height="${h.toFixed(2)}" fill="${colour}"><title>${escapeHtml(`${s.name} · ${d.labels[i]}: ${tip.format(v)}${unit}`)}</title></rect>`,
        );
      });
    } else if (d.type === "candle") {
      const bw = Math.max(Math.min((band * 0.7) / k, 14), 1);
      const cxOf = (i: number) => x(i) - (band * 0.35 * (k - 1)) / Math.max(k, 1) + bw * si;
      (s.ohlc ?? []).forEach((q, i) => {
        const cx = cxOf(i);
        if (!q) {
          // A day with a close but no open/high/low: its close only, as a dot (no candle, review #111).
          const v = s.values[i];
          if (v !== null && v !== undefined)
            parts.push(
              `<circle class="close-only" cx="${cx.toFixed(2)}" cy="${y(v).toFixed(2)}" r="2.5" fill="#888"/>`,
            );
          return;
        }
        const [o, h, l, c] = q;
        const col = c >= o ? UP : DOWN;
        const top = Math.min(y(o), y(c));
        parts.push(
          `<line class="wick" x1="${cx.toFixed(2)}" x2="${cx.toFixed(2)}" y1="${y(h).toFixed(2)}" y2="${y(l).toFixed(2)}" stroke="${col}" stroke-width="1"/>`,
          `<rect class="candle" x="${(cx - bw / 2).toFixed(2)}" y="${top.toFixed(2)}" width="${bw.toFixed(2)}" height="${Math.max(Math.abs(y(o) - y(c)), 0.8).toFixed(2)}" fill="${col}"/>`,
        );
      });
      // Volume bars (#306): the day's colour (rising red, falling blue; grey without a candle), none for 0.
      (s.volume ?? []).forEach((v, i) => {
        if (v === null || v <= 0) return;
        const q = s.ohlc?.[i];
        const col = q ? (q[3] >= q[0] ? UP : DOWN) : "#888";
        const cx = cxOf(i);
        parts.push(
          `<rect class="vol" x="${(cx - bw / 2).toFixed(2)}" y="${vy(v).toFixed(2)}" width="${bw.toFixed(2)}" height="${Math.max(vBase - vy(v), 0.8).toFixed(2)}" fill="${col}" fill-opacity=".45"/>`,
        );
      });
    } else {
      const pts = s.values
        .map((v, i) => (v === null ? null : `${x(i).toFixed(2)},${y(v).toFixed(2)}`))
        .filter(Boolean)
        .join(" ");
      parts.push(`<polyline class="line" points="${pts}" fill="none" stroke="${colour}" stroke-width="2"/>`);
    }
    parts.push(
      `<rect x="${m.left + si * 130}" y="${DH - 22}" width="12" height="12" fill="${d.type === "candle" ? UP : colour}"/>`,
      `<text x="${m.left + si * 130 + 16}" y="${DH - 12}" font-size="12">${escapeHtml(s.name.slice(0, 16))}</text>`,
    );
  });
  // The lines over the price (#402), each with its own dash in the legend too.
  overlays.forEach((o, oi) => {
    const { colour, dash } = o.band ? { colour: BAND_LOOK.colour, dash: "" } : OVERLAY_STYLE[o.style];
    const width = o.band ? BAND_LOOK.middle : 1.5;
    const yOf = (v: number) => y(v).toFixed(2);
    const at = m.left + (k + oi) * 130;
    const [open, close] = d.marks ? [`<g class="i${d.marks.indexOf(o.name)}">`, "</g>"] : ["", ""];
    parts.push(
      open,
      ...(o.band ? drawBand(o.band, x, yOf) : []),
      ...indicatorLine(o.values, x, yOf, { cls: "overlay", colour, width, dash }),
      // In the legend a small band: filled, a line above and below (the dashes leave out its sides).
      o.band
        ? `<rect class="key" x="${at}" y="${DH - 22}" width="24" height="12" fill="${colour}" fill-opacity="${BAND_LOOK.fill}" stroke="${colour}" stroke-width="${BAND_LOOK.edge}" stroke-dasharray="24 12"/>`
        : `<line class="key" x1="${at}" x2="${at + 24}" y1="${DH - 16}" y2="${DH - 16}" stroke="${colour}" stroke-width="2"${dash}/>`,
      `<text x="${at + 28}" y="${DH - 12}" font-size="12">${escapeHtml(o.name.slice(0, 16))}</text>`,
      close,
    );
  });
  if (lo <= 0 && hi >= 0)
    parts.push(
      `<line x1="${m.left}" x2="${W - m.right}" y1="${y(0)}" y2="${y(0)}" stroke="#888" stroke-width="1"/>`,
    );
  // Hover bands (line and candle): the date and every value there — exact (#306), with the volume and, for a value
  // that is not the day's final close, its as-of (장중 · 지연); then the indicators' values of that day (#402). The
  // price and the panels say the same.
  const tips = d.labels.map((l, i) => {
    if (d.type === "bar") return "";
    const lines = d.series.flatMap((s) => {
      const vol = s.volume
        ? ` · 거래량 ${s.volume[i] === null || s.volume[i] === undefined ? "없음" : tip.format(s.volume[i])}`
        : "";
      const asOf = s.asOf?.[i] ? ` · ${s.asOf[i]}` : "";
      const q = d.type === "candle" ? s.ohlc?.[i] : undefined;
      if (q)
        return [
          `${s.name}: 시가 ${tip.format(q[0])} · 고가 ${tip.format(q[1])} · 저가 ${tip.format(q[2])} · 종가 ${tip.format(q[3])}${unit}${vol}${asOf}`,
        ];
      const v = s.values[i];
      if (v === null || v === undefined)
        // No price in this basis (a date before the first exchange rate): its volume is still read (#306).
        return s.volume?.[i] !== null && s.volume?.[i] !== undefined
          ? [`${s.name}: 환산 가격 없음 · 거래량 ${tip.format(s.volume[i])}${asOf}`]
          : [];
      // A candle day with a close but no open/high/low: no candle is drawn — say why (review #111).
      const none = d.type === "candle" ? " (시가·고가·저가 없음)" : "";
      return [`${s.name}: ${tip.format(v)}${unit}${none}${vol}${asOf}`];
    });
    const stamp = d.series[0]?.asOf?.[i] ? ` · ${d.series[0].asOf[i]}` : "";
    for (const o of overlays) {
      // A band's three values in one line.
      const day: [string, number | null | undefined][] = o.band
        ? [
            ["위 ", o.band.upper[i]],
            ["가운데 ", o.values[i]],
            ["아래 ", o.band.lower[i]],
          ]
        : [["", o.values[i]]];
      const said = day.flatMap(([name, v]) => (typeof v === "number" ? [`${name}${tip.format(v)}`] : []));
      if (said.length) lines.push(`${o.name}: ${said.join(" · ")}${unit}${stamp}`);
    }
    for (const p of panes) {
      if (p.kind === "macd") {
        // Its values in one line, the as-of once.
        const said = p.series.flatMap((s) => {
          const v = s.values[i] ?? null;
          return v === null ? [] : [`${s.name} ${tip.format(v)}`];
        });
        const asOf = p.series[0]?.asOf?.[i];
        if (said.length)
          lines.push(`${macdName(p)}: ${said.join(" · ")} ${p.unit}${asOf ? ` · ${asOf}` : ""}`);
        continue;
      }
      for (const s of p.series) {
        const v = s.values[i] ?? null;
        if (v !== null)
          lines.push(`${s.name} ${p.label}: ${tip.format(v)}${s.asOf?.[i] ? ` · ${s.asOf[i]}` : ""}`);
      }
    }
    return lines.length ? escapeHtml([l, ...lines].join("\n")) : "";
  });
  parts.push(...hoverBands(tips, x, band, m.top, ph));
  if (d.yLabel)
    parts.push(
      `<text transform="translate(14 ${m.top + ph / 2}) rotate(-90)" text-anchor="middle" font-size="12">${escapeHtml(d.yLabel)}</text>`,
    );
  if (d.xLabel)
    parts.push(
      `<text x="${m.left + pw / 2}" y="${m.top + ph + 38}" text-anchor="middle" font-size="12">${escapeHtml(d.xLabel)}</text>`,
    );
  const names = d.series.map((s) => s.name);
  panes.forEach((p, i) => {
    const mark = d.marks ? ` i${d.marks.indexOf(p.label)}` : "";
    parts.push(...drawPane(p, tips, m.left, pw, DH + i * CHART_PANE_HEIGHT, names, mark));
  });
  footer.forEach((l, i) =>
    parts.push(
      `<text x="8" y="${H - 6 - (footer.length - 1 - i) * 16}" font-size="${FOOTER_FONT}">${escapeHtml(l)}</text>`,
    ),
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${escapeHtml(d.title ?? "chart")}" font-family="system-ui,sans-serif" fill="currentColor">${parts.join("")}</svg>`;
}

/** Sources and notes as lines (finance: "출처 …", FR-7.6). */
const footerOf = (spec: ChartSpec) => [
  ...(spec.sources ?? []).map((s) => `출처 ${s}`),
  ...(spec.notes ?? []),
];

/**
 * The chart's own series as one SVG, with its sources and notes under it: the SVG download, and the PNG the browser
 * draws from it. The server's PNG and PDF are made from the page (`chartPage`), its buttons included.
 */
export function chartSvg(spec: FinanceChartSpec): string {
  return drawSvg({ ...spec, footer: footerOf(spec) });
}

/** One series set to switch to: the chart's own (first) and its views (원화·달러 기준, #31). */
function seriesSets(spec: FinanceChartSpec) {
  return [
    {
      label: spec.seriesLabel ?? "기본",
      yLabel: spec.yLabel,
      unit: spec.unit,
      series: spec.series,
      overlays: spec.overlays,
    },
    ...(spec.views ?? []).map((v) => ({
      label: v.label,
      yLabel: v.yLabel ?? spec.yLabel,
      unit: v.unit ?? spec.unit,
      series: v.series,
      overlays: v.overlays,
    })),
  ];
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** `ymd` minus `months` (clamped to the month's last day). */
function monthsBefore(ymd: string, months: number): string {
  const [yy, mm, dd] = ymd.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(yy, mm - 1 - months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(dd, last));
  return t.toISOString().slice(0, 10);
}

/**
 * Zoom windows of a line or candle chart (#31 "확대"): the whole range and, for long ones, the latest part — by
 * calendar months when the labels are dates (3개월, 1개월), else the latest half and quarter. A window is the same
 * values (never re-based), drawn on its own axis.
 */
export function zoomWindows(spec: ChartSpec): { label: string; start: number }[] {
  const n = spec.labels.length;
  const out = [{ label: "전체", start: 0 }];
  if (spec.type === "bar" || n < 30) return out;
  if (spec.labels.every((l) => ISO_DAY.test(l))) {
    const last = spec.labels[n - 1]!;
    for (const [months, label] of [
      [3, "3개월"],
      [1, "1개월"],
    ] as const) {
      const cut = monthsBefore(last, months);
      const start = spec.labels.findIndex((l) => l > cut);
      if (start > 0 && n - start >= 5) out.push({ label, start });
    }
  } else {
    out.push(
      { label: "최근 절반", start: Math.floor(n / 2) },
      { label: "최근 1/4", start: Math.floor((n * 3) / 4) },
    );
  }
  return out;
}

const CHART_STYLE =
  ".chart{position:relative}.chart>input{position:absolute;opacity:0;width:1px;height:1px;margin:0}" +
  ".controls{display:flex;flex-wrap:wrap;gap:8px 16px;margin:0 0 8px}.seg{display:flex;gap:4px;align-items:center}" +
  ".seg span{font-size:12px;opacity:.7;margin-right:2px}.seg label{border:1px solid #8886;border-radius:999px;padding:2px 10px;font-size:13px;cursor:pointer;user-select:none}" +
  ".cv{display:none}.hit:hover{fill-opacity:.14}" +
  ".src{margin:8px 0 0;padding-left:18px;font-size:12px}.note{margin:4px 0 0;font-size:12px;opacity:.85}";
/** The indicators' own row (#402; its height is counted in the app's `chartFrameHeight`). The ✓ always has its place. */
const INDICATOR_STYLE =
  ".ind{flex:0 0 100%;flex-wrap:wrap;gap:8px 4px}" +
  ".ind label{box-sizing:border-box;min-height:36px;display:inline-flex;align-items:center}" +
  '.ind label::before{content:"✓";width:16px;visibility:hidden}';

/**
 * The chart page (served original, HTML download, exports): the drawing, a 기준 switch over the series sets, a zoom
 * switch (#31) and a button per drawn indicator (#402) — radio buttons, checkboxes and CSS only, so it needs no
 * script (the artifact's CSP allows none but the Escape bridge) and a PNG/PDF export shows the first set over the
 * whole range with every indicator — then the sources and notes.
 */
export function chartPage(title: string, spec: FinanceChartSpec): string {
  const sets = seriesSets(spec);
  const zooms = zoomWindows(spec);
  const indicators = chartIndicators(spec);
  const draw = (si: number, zi: number) => {
    const set = sets[si]!;
    const start = zooms[zi]!.start;
    return drawSvg({
      type: spec.type,
      title: spec.title,
      xLabel: spec.xLabel,
      yLabel: set.yLabel,
      unit: set.unit,
      labels: spec.labels.slice(start),
      // A window is the same values (never re-based), volumes and as-of labels at the same indexes (#306).
      series: set.series.map((s) => ({
        name: s.name,
        values: s.values.slice(start),
        ...(s.ohlc ? { ohlc: s.ohlc.slice(start) } : {}),
        ...(s.volume ? { volume: s.volume.slice(start) } : {}),
        ...(s.asOf ? { asOf: s.asOf.slice(start) } : {}),
      })),
      // The indicators (#402): the same window — the lines over the price in this basis, the panels the same in every.
      overlays: set.overlays?.map((o) => ({
        ...o,
        values: o.values.slice(start),
        ...(o.band ? { band: { upper: o.band.upper.slice(start), lower: o.band.lower.slice(start) } } : {}),
      })),
      panes: spec.panes?.map(
        (p) =>
          ({
            ...p,
            series: p.series.map((s) => ({
              ...s,
              values: s.values.slice(start),
              ...(s.asOf ? { asOf: s.asOf.slice(start) } : {}),
            })),
          }) as ChartPane,
      ),
      marks: indicators.length ? indicators : undefined,
    });
  };
  const notes =
    (spec.sources?.length
      ? `<ul class="src" aria-label="출처·기준 시각">${spec.sources.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul>`
      : "") + (spec.notes ?? []).map((n) => `<p class="note">${escapeHtml(n)}</p>`).join("");
  if (sets.length === 1 && zooms.length === 1 && !indicators.length)
    return `<style>${CHART_STYLE}</style>${draw(0, 0)}${notes}`;
  // Inputs first (siblings of .controls and .views, so `:checked ~` selects), labels in .controls. With indicators
  // a switch of one choice has no label: its radio is `hidden`, so the keyboard does not stop at it.
  const radio = (g: string, i: number, of: readonly unknown[]) =>
    `<input type="radio" name="${g}" id="${g}${i}"${i === 0 ? " checked" : ""}${indicators.length && of.length === 1 ? " hidden" : ""}>`;
  const seg = (g: string, aria: string, items: readonly { label: string }[]) =>
    items.length > 1
      ? `<div class="seg" role="radiogroup" aria-label="${aria}"><span>${aria}</span>${items.map((it, i) => `<label for="${g}${i}">${escapeHtml(it.label)}</label>`).join("")}</div>`
      : "";
  const css: string[] = [CHART_STYLE];
  for (const [g, items] of [
    ["cv", sets],
    ["cz", zooms],
    ["ci", indicators],
  ] as const) {
    if (g === "ci" && items.length) css.push(INDICATOR_STYLE);
    items.forEach((_, i) =>
      css.push(
        `#${g}${i}:checked~.controls label[for=${g}${i}]{background:#2f6fb0;border-color:#2f6fb0;color:#fff}`,
        `#${g}${i}:focus-visible~.controls label[for=${g}${i}]{outline:2px solid #d9822b;outline-offset:1px}`,
        ...(g === "ci"
          ? [
              `#ci${i}:checked~.controls label[for=ci${i}]::before{visibility:visible}`,
              `#ci${i}:not(:checked)~.views .i${i}{display:none}`,
            ]
          : []),
      ),
    );
  }
  const views: string[] = [];
  sets.forEach((_, si) =>
    zooms.forEach((__, zi) => {
      css.push(`#cv${si}:checked~#cz${zi}:checked~.views .v${si}.z${zi}{display:block}`);
      views.push(`<div class="cv v${si} z${zi}">${draw(si, zi)}</div>`);
    }),
  );
  return (
    `<style>${css.join("")}</style><div class="chart">` +
    sets.map((_, i) => radio("cv", i, sets)).join("") +
    zooms.map((_, i) => radio("cz", i, zooms)).join("") +
    // `autocomplete="off"`: a page loaded again starts with all of them on (the browser does not restore them).
    indicators
      .map(
        (name, i) =>
          `<input type="checkbox" id="ci${i}" aria-label="${escapeHtml(name)}" autocomplete="off" checked>`,
      )
      .join("") +
    `<div class="controls">${seg("cv", "기준", sets)}${seg("cz", "확대", zooms)}` +
    (indicators.length
      ? `<div class="seg ind" role="group" aria-label="지표"><span>지표</span>${indicators.map((name, i) => `<label for="ci${i}">${escapeHtml(name)}</label>`).join("")}</div>`
      : "") +
    "</div>" +
    `<div class="views">${views.join("")}</div></div>${notes}`
  );
}

export function tableHtml(t: TableData): string {
  const head = t.columns.map((c) => `<th scope="col">${escapeHtml(c)}</th>`).join("");
  const rows = t.rows
    .map(
      (r) =>
        `<tr>${r.map((v) => (typeof v === "number" ? `<td class="n">${v}</td>` : `<td>${escapeHtml(v ?? "")}</td>`)).join("")}</tr>`,
    )
    .join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
}

/**
 * CSV of a table (RFC 4180), with a BOM so spreadsheet apps read UTF-8 (Korean). A text cell starting with
 * `= + - @` or a tab/CR is prefixed with `'`, so a spreadsheet does not run it as a formula (CSV injection).
 */
export function tableCsv(t: TableData): string {
  // The same writer as an answer chart's "CSV 저장" (#265, `@agentlee/shared`).
  return csvText(t.columns, t.rows);
}

/** `csp`: the policies to send, one `Content-Security-Policy` header each (all are enforced). */
/** `diagrams`: the body has marked mermaid blocks (PDF export only, #183). */
export type Served = { type: string; body: string; csp: readonly string[]; diagrams?: true };

/**
 * The one message an artifact page sends the app (#28): Escape pressed inside the sandboxed frame, so the panel can
 * close (key events in a frame never reach the parent page). Added to the HTML documents served in the app's frame
 * only — an HTML original and the server-drawn chart and table pages; not to downloads or exports — as an inline
 * script allowed by its hash (policy A for HTML; the chart and table pages allow that hash and nothing else). It
 * carries nothing but its type; the app accepts it only from the frame it shows, in exactly this shape, and only
 * closes. An artifact that handles Escape itself (`preventDefault`) keeps it.
 */
const escapeScript = (but = "") =>
  `addEventListener("keydown",function(e){if(e.key==="Escape"${but}&&!e.defaultPrevented&&window.parent!==window)window.parent.postMessage({type:"${ARTIFACT_ESCAPE_MESSAGE}"},"*")})`;
const ESCAPE_SCRIPT = escapeScript();
export const ESCAPE_BRIDGE = `<script>${ESCAPE_SCRIPT}</script>`;
/** The bridge's `script-src` source. */
export const ESCAPE_BRIDGE_HASH = hashOf(ESCAPE_SCRIPT);
/**
 * An HTML original's own (its hash in policy A like any script's): an Escape still held sends nothing. Only HTML has full
 * view (#478): the browser keeps the Escape that ends it to itself, and only that one's repeats come to the frame.
 */
export const HTML_ESCAPE_BRIDGE = `<script>${escapeScript("&&!e.repeat")}</script>`;
/**
 * A chart page in the app's frame says it has loaded (#306, `ARTIFACT_CHART_READY_MESSAGE`): the answer's chart frame
 * shows only a page that said so — a refused original (403, 404, 409: no such script) becomes its notice. One fixed
 * message, nothing else; allowed by its hash like the Escape bridge, before it.
 */
const CHART_READY_SCRIPT = `if(window.parent!==window)window.parent.postMessage({type:"${ARTIFACT_CHART_READY_MESSAGE}"},"*")`;
export const CHART_READY_BRIDGE = `<script>${CHART_READY_SCRIPT}</script>`;
export const CHART_READY_HASH = hashOf(CHART_READY_SCRIPT);

/** In these an element is in no page, or not seen. */
const UNSEEN = /\/(template|canvas|video|audio|select|datalist|meter|progress|details|dialog|title|rp)\//;

/**
 * Whether an HTML page written now may be stored (#758): any page with no mark of a moving picture where one begins; one
 * with it, when that is the only one, as its first line, one line starts the drawing, and the app's own scripts (its bar,
 * the Escape bridge) can run in it, its bar standing there whole. Nothing of it is run.
 */
export function motionOk(content: string): boolean {
  const marks = motionMarks(content, MOTION_WITHIN);
  if (!marks) return true;
  const seconds = motionSeconds(content);
  if (marks > 1 || seconds === undefined || content.match(MOTION_DRAW)?.length !== 1) return false;
  const own = motionPlayer(seconds) + HTML_ESCAPE_BRIDGE;
  const allowed = prepareHtml(content + own).csp[0]!;
  if (!findScripts(own).every((s) => allowed.includes(hashOf(s.text!)))) return false;
  // The bar and what follows it, as a browser's parser makes them of the whole page.
  const made: string[] = [];
  const element: HtmlSink["element"] = (name, attrs, up) => {
    if (made.length || attrs.some((a) => a.name === "id" && a.value === "motion-bar"))
      made.push(`${up}/${name}`);
  };
  readHtml(content + own, { attribute: () => {}, text: () => {}, element });
  const parts = ["", "/button", "/input", "/output"];
  return !!made.length && !UNSEEN.test(made[0]!) && parts.every((p, i) => made[i] === made[0] + p);
}

const PRE_STYLE =
  "pre{white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Menlo,monospace}";

/**
 * What `/a/:id/v/:ver/raw` sends for one version: HTML with its scripts allowed by hash, SVG as an image document
 * (scripts never allowed), chart, table, markdown and code as pages made by the server (no script; markdown
 * rendered by `markdown.ts`, code escaped in a `<pre>`). The app shows markdown and code itself (#172) — these
 * pages are for opening the original directly and for the PDF export. Before #172 markdown and code were sent as
 * text/plain: the browser's plain-text view follows the system's dark mode (light text, transparent background),
 * which on the frame's white background was a blank page.
 * `file`: the page as an HTML file to keep, where a table cell's `<br>` stays text (#598, `markdownHtml`).
 * `document` has no original yet (#49/#22): undefined.
 */
export function serveVersion(
  kind: ArtifactKind,
  title: string,
  content: string,
  opts: { escapeBridge?: boolean; report?: boolean; diagrams?: boolean; file?: boolean } = {},
): Served | undefined {
  const none = [artifactCsp([])];
  switch (kind) {
    case "html": {
      // Appended at the end: parsed into the body, never before a doctype (no quirks mode).
      const seconds = motionSeconds(content);
      // `diagrams`: the exporter's document — a moving picture (#758) at rest there, with its bar everywhere else.
      const motion = seconds === undefined ? "" : (opts.diagrams ? motionStill : motionPlayer)(seconds);
      const { body, csp } = prepareHtml(content + motion + (opts.escapeBridge ? HTML_ESCAPE_BRIDGE : ""));
      return { type: "text/html; charset=utf-8", body, csp };
    }
    case "svg":
      return { type: "image/svg+xml; charset=utf-8", body: content, csp: none };
    // Server-drawn pages (everything in them escaped, so the bridge at the end always runs): no script, or in the
    // app's frame exactly the bridge.
    case "markdown":
    case "code":
    case "chart":
    case "table": {
      const body =
        kind === "chart"
          ? page(title, chartPage(title, JSON.parse(content) as FinanceChartSpec))
          : kind === "table"
            ? page(title, `<h1>${escapeHtml(title)}</h1>${tableHtml(JSON.parse(content) as TableData)}`)
            : kind === "markdown"
              ? page(
                  title,
                  `<style>${MARKDOWN_STYLE}${VISUAL_STYLE}${STAT_ROWS_STYLE}${opts.report ? REPORT_STYLE : ""}</style><article class="md${opts.report ? " report" : ""}">${markdownHtml(content, opts.diagrams, !opts.file)}</article>`,
                )
              : page(
                  title,
                  `<style>${PRE_STYLE}</style><h1>${escapeHtml(title)}</h1><pre>${escapeHtml(content)}</pre>`,
                );
      return opts.escapeBridge
        ? {
            type: "text/html; charset=utf-8",
            body: body + (kind === "chart" ? CHART_READY_BRIDGE : "") + ESCAPE_BRIDGE,
            csp: [
              artifactCsp(kind === "chart" ? [CHART_READY_HASH, ESCAPE_BRIDGE_HASH] : [ESCAPE_BRIDGE_HASH]),
            ],
          }
        : {
            type: "text/html; charset=utf-8",
            body,
            csp: none,
            ...(kind === "markdown" && opts.diagrams && hasDiagram(body) ? { diagrams: true as const } : {}),
          };
    }
    case "document":
      return undefined;
  }
}

/** Download of one version: the original file (the stored text), CSV for a table, SVG for a chart. */
export function downloadVersion(
  kind: ArtifactKind,
  content: string,
  language: string | null,
): { type: string; body: string; ext: string } | undefined {
  switch (kind) {
    case "html":
      return { type: "text/html; charset=utf-8", body: content, ext: "html" };
    case "svg":
      return { type: "image/svg+xml; charset=utf-8", body: content, ext: "svg" };
    case "markdown":
      return { type: "text/markdown; charset=utf-8", body: content, ext: "md" };
    case "code":
      return { type: "text/plain; charset=utf-8", body: content, ext: codeExt(language) };
    case "chart":
      return {
        type: "image/svg+xml; charset=utf-8",
        body: chartSvg(JSON.parse(content) as FinanceChartSpec),
        ext: "svg",
      };
    case "table":
      return {
        type: "text/csv; charset=utf-8",
        body: tableCsv(JSON.parse(content) as TableData),
        ext: "csv",
      };
    case "document":
      return undefined;
  }
}

const EXT: Record<string, string> = {
  python: "py",
  javascript: "js",
  typescript: "ts",
  bash: "sh",
  shell: "sh",
  ruby: "rb",
  rust: "rs",
  kotlin: "kt",
  markdown: "md",
  "c++": "cpp",
  "c#": "cs",
};
const codeExt = (l: string | null) => {
  if (!l) return "txt";
  const e = EXT[l] ?? l;
  return /^[a-z0-9]{1,10}$/.test(e) ? e : "txt";
};

/**
 * `Content-Disposition` for a download: an ASCII fallback name and the title as RFC 5987 `filename*`. Characters
 * that file systems or headers do not take are replaced. A name that holds a known secret once it is complete (#292)
 * goes as the fixed `artifact.<ext>`, and without a name if that one holds one too: the file always goes.
 * `cut` (#706): the file does not hold the whole document, and its name says so — before the title, whose end goes
 * when it is long.
 */
export function attachment(title: string, ext: string, cut = false): string {
  return (
    namedAttachment(cut ? `(일부) ${title}` : title, ext) ?? namedAttachment("artifact", ext) ?? "attachment"
  );
}

/** Percent-encoded as RFC 5987 takes it: `encodeURIComponent` leaves `'`, `(`, `)` and `*` as they are. */
const encoded = (name: string) =>
  encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The header; undefined when a name in it — whole, ASCII, percent-encoded; not the header's own words — holds a known secret. */
function namedAttachment(title: string, ext: string): string | undefined {
  const clean = title
    // A lone surrogate cannot be percent-encoded (encodeURIComponent throws): replace it.
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
    // eslint-disable-next-line no-control-regex -- control characters are not allowed in a file name
    .replace(/[\\/:*?"<>|\0-\x1f\x7f]+/g, "_");
  // Cut by code points, never inside a surrogate pair.
  const base = Array.from(clean).slice(0, 100).join("") || "artifact";
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/[%;]/g, "_");
  const full = `${base}.${ext}`;
  const names = [full, `${ascii}.${ext}`, encoded(full)];
  if (names.some((n) => scrubKnown(n, { tail: false }) !== n)) return undefined;
  return `attachment; filename="${names[1]}"; filename*=UTF-8''${names[2]}`;
}
