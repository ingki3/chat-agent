import { DIAGRAM_FONT, diagramPalette, seriesColors } from "@agentlee/shared/visual-palette";

/**
 * What the app and the diagram frame (#182, `src/mermaid-frame/main.ts`) share: limits, the mermaid config, source
 * cleaning and the error text. No DOM and no mermaid here — the frame bundles this module, the app imports it too.
 * The palette is the app's (#200), kept in `@agentlee/shared` since #265 (answer charts and the server's pages use it
 * too) — imported from its own entry, so the frame bundles only the colours.
 */
export {
  DIAGRAM_FONT,
  DIAGRAM_PALETTE,
  diagramPalette,
  seriesColors,
  type DiagramPalette,
} from "@agentlee/shared/visual-palette";

/** Longest source drawn (characters); a longer one stays a code block with a notice. */
export const MAX_SOURCE = 20_000;
/** Largest SVG shown (characters); a larger one stays a code block with a notice. */
export const MAX_SVG = 2_000_000;
/** Error text sent with "다이어그램 고치기" (and from the frame) is cut to this. */
export const MAX_FIX_ERROR = 500;

/** The frame's answer when mermaid still finds a config in the cleaned source (see the frame). */
export const CONFIG_REFUSED =
  "다이어그램 안의 설정(--- 머리말, %%{init}%% 지시문)은 쓸 수 없어요. 빼고 다시 그려 주세요.";

export type Prepared = { ok: true; text: string } | { ok: false; reason: "too-long"; length: number };

/**
 * A leading front matter, cut wider than mermaid reads one (`matchFrontMatter`): mermaid takes any whitespace but a
 * line break (NBSP, `\v` … too), `---`, and runs to the **last** later line that starts with the same indent and
 * `---`. Here: `---` after any whitespace at all, up to the last later line that is `---` after any whitespace —
 * or only the first line when there is none. Whatever mermaid would read as front matter is gone.
 */
function stripFrontMatter(t: string): string {
  const lead = /^\s*/.exec(t)![0].length;
  if (!t.startsWith("---", lead)) return t;
  const lines = t.slice(lead).split("\n");
  let last = 0;
  for (let i = 1; i < lines.length; i++) if (/^\s*---/.test(lines[i]!)) last = i;
  return lines.slice(last + 1).join("\n");
}

/**
 * The source as it is drawn: line endings normalised (mermaid's own line breaks are `\n` and `\r`), front matter
 * and every `%%{ … }%%` directive removed (closed or not — mermaid reads an unclosed one to the end of the text; a
 * removal that joins `%%` and `{` into a new one is removed too). Over the limit: not drawn. The frame checks the
 * result once more with mermaid's own parser and refuses any config it still finds.
 */
export function prepareSource(source: string): Prepared {
  if (source.length > MAX_SOURCE) return { ok: false, reason: "too-long", length: source.length };
  let t = source.replace(/\r\n?/g, "\n");
  for (;;) {
    const before = t;
    t = stripFrontMatter(t);
    t = t.replace(/%%\{[\s\S]*?\}%%/g, "").replace(/%%\{[^\n]*/g, "");
    if (t === before) break;
  }
  return { ok: true, text: t.trim() };
}

/** mermaid's error as one short text. */
export function errorText(e: unknown): string {
  const raw =
    e instanceof Error
      ? e.message
      : typeof e === "object" && e && "message" in e
        ? String((e as { message: unknown }).message)
        : typeof e === "object" && e && "str" in e
          ? String((e as { str: unknown }).str)
          : String(e);
  const t = raw.replace(/\r\n?/g, "\n").trim() || "알 수 없는 오류";
  return t.length > MAX_FIX_ERROR ? `${t.slice(0, MAX_FIX_ERROR)}…` : t;
}

/** mermaid's `base` theme filled in with the app's colours. */
export function themeVariables(dark: boolean): Record<string, string | boolean> {
  const p = diagramPalette(dark);
  const series = seriesColors(p);
  // Text on a series colour: the panel colour (white on light, near-black on dark) reads on all twelve.
  const onSeries = p.panel;
  const v: Record<string, string | boolean> = {
    darkMode: dark,
    fontFamily: DIAGRAM_FONT,
    fontSize: "14px",
    background: p.panel,
    primaryColor: p.accentWeak,
    primaryBorderColor: p.accent,
    primaryTextColor: p.fg,
    secondaryColor: p.chip,
    secondaryBorderColor: p.line,
    secondaryTextColor: p.fg,
    tertiaryColor: p.panel,
    tertiaryBorderColor: p.line,
    tertiaryTextColor: p.fg,
    lineColor: p.muted,
    arrowheadColor: p.muted,
    textColor: p.fg,
    mainBkg: p.accentWeak,
    nodeBkg: p.accentWeak,
    nodeBorder: p.accent,
    nodeTextColor: p.fg,
    clusterBkg: p.bg,
    clusterBorder: p.line,
    edgeLabelBackground: p.panel,
    titleColor: p.fg,
    noteBkgColor: p.warnWeak,
    noteBorderColor: p.warn,
    noteTextColor: p.fg,
    errorBkgColor: p.errorWeak,
    errorTextColor: p.error,
    // neo look: a soft shadow like the app's cards (mermaid's default is a light grey glow, odd on dark)
    dropShadow: dark
      ? "drop-shadow(0 1px 2px rgba(0, 0, 0, 0.45))"
      : "drop-shadow(0 1px 2px rgba(0, 0, 0, 0.1))",
    // sequence
    actorBkg: p.accentWeak,
    actorBorder: p.accent,
    actorTextColor: p.fg,
    actorLineColor: p.muted,
    signalColor: p.fg,
    signalTextColor: p.fg,
    labelBoxBkgColor: p.accentWeak,
    labelBoxBorderColor: p.accent,
    labelTextColor: p.fg,
    loopTextColor: p.fg,
    activationBkgColor: p.chip,
    activationBorderColor: p.muted,
    sequenceNumberColor: p.panel,
    // state, class, ER
    labelColor: p.fg,
    stateBkg: p.accentWeak,
    stateLabelColor: p.fg,
    transitionColor: p.muted,
    transitionLabelColor: p.fg,
    labelBackgroundColor: p.panel,
    compositeBackground: p.bg,
    compositeTitleBackground: p.accentWeak,
    compositeBorder: p.line,
    altBackground: p.bg,
    classText: p.fg,
    rowOdd: p.panel,
    rowEven: p.bg,
    attributeBackgroundColorOdd: p.panel,
    attributeBackgroundColorEven: p.bg,
    relationColor: p.muted,
    relationLabelBackground: p.panel,
    relationLabelColor: p.fg,
    // gantt
    sectionBkgColor: p.accentWeak,
    sectionBkgColor2: p.chip,
    altSectionBkgColor: p.panel,
    excludeBkgColor: p.bg,
    taskBkgColor: p.accent,
    taskBorderColor: p.accent,
    taskTextColor: onSeries,
    taskTextLightColor: onSeries,
    taskTextDarkColor: p.fg,
    taskTextOutsideColor: p.fg,
    activeTaskBkgColor: p.accentWeak,
    activeTaskBorderColor: p.accent,
    doneTaskBkgColor: p.chip,
    doneTaskBorderColor: p.muted,
    critBkgColor: p.error,
    critBorderColor: p.error,
    gridColor: p.line,
    todayLineColor: p.warn,
    // a date marked with `vert` (base's default is navy: invisible on the dark panel)
    vertLineColor: p.warn,
    // pie
    pieTitleTextColor: p.fg,
    pieSectionTextColor: onSeries,
    pieLegendTextColor: p.fg,
    pieStrokeColor: p.panel,
    pieOuterStrokeColor: p.line,
    pieOpacity: "1",
    pieTitleTextSize: "18px",
    pieSectionTextSize: "14px",
    pieLegendTextSize: "14px",
  };
  series.forEach((c, i) => (v[`pie${i + 1}`] = c));
  // mindmap: the root (git0) in the accent, the branches (and timeline sections) in the series colours.
  v.git0 = p.accent;
  for (let i = 0; i < 12; i++) {
    v[`cScale${i}`] = series[i]!;
    v[`cScaleLabel${i}`] = onSeries;
  }
  return v;
}

/**
 * The few things mermaid 12.3.0 draws in colours no theme variable reaches (#200 review):
 * - an edge's label sits on the edge with a half transparent background, so the line shows through the text
 *   ("아니오" crossed out) — made opaque;
 * - a timeline's axis and event lines take the last section's label colour (the panel colour here: invisible) —
 *   given the line colour instead; its events are drawn through a `brightness(120%)` filter, which took the white
 *   text on the light theme's warn colour under 4.5:1 — no filter, the events in the series colours as they are;
 * - a gantt's grid lines are drawn in `currentColor` (black, whatever the theme) — given the app's border colour,
 *   faint guides as in its tables.
 */
export function themeCSS(dark: boolean): string {
  const p = diagramPalette(dark);
  return [
    ".edgeLabel rect { opacity: 1; }",
    `.lineWrapper line { stroke: ${p.muted}; }`,
    ".eventWrapper { filter: none; }",
    `.grid .tick line { stroke: ${p.line}; }`,
  ].join(" ");
}

/** The config every drawing uses: the app decides theme, look, layout and security, never the diagram. */
export function mermaidConfig(dark: boolean): Record<string, unknown> {
  return {
    startOnLoad: false,
    securityLevel: "strict",
    htmlLabels: false,
    // Flowcharts (#200): dagre — mermaid 12's default (ELK) ran the three "아니오" edges of a login flow as close
    // parallel lines into one node, their labels on top of each other's lines; dagre keeps them apart. Rounded
    // corners on the edges. Labels wrap at 180px (14px text): up to about 13 Korean characters stay on one line
    // ("엑셀 내보내기 (월 1회)", "증권사 Open API (잔고 자동)"), a longer one breaks at a space; wider made a
    // left-to-right flow shrink too much in the column. Other diagrams keep mermaid's own layout.
    flowchart: {
      htmlLabels: false,
      layout: "dagre",
      curve: "rounded",
      nodeSpacing: 40,
      rankSpacing: 40,
      padding: 12,
      wrappingWidth: 180,
    },
    suppressErrorRendering: true,
    maxTextSize: MAX_SOURCE,
    maxEdges: 500,
    logLevel: "fatal",
    theme: "base",
    look: "neo",
    themeCSS: themeCSS(dark),
    darkMode: dark,
    fontFamily: DIAGRAM_FONT,
    themeVariables: themeVariables(dark),
    // Keys a directive could never change, even if one slipped past prepareSource (mermaid removes them at any
    // depth of a directive, so a diagram's own section — `flowchart: { theme }` — cannot set them either).
    secure: [
      "secure",
      "securityLevel",
      "startOnLoad",
      "maxTextSize",
      "maxEdges",
      "suppressErrorRendering",
      "htmlLabels",
      "flowchart",
      "theme",
      "themeVariables",
      "themeCSS",
      "look",
      "layout",
      "handDrawnSeed",
      "darkMode",
      "fontFamily",
      "dompurifyConfig",
    ],
  };
}

export type SvgImage = { svg: string; width: number; height: number };

/**
 * mermaid's SVG made fit for an `<img>`: a fixed width and height from its viewBox (mermaid writes
 * `width="100%"` + a max-width style, which an image has no use for) and the SVG namespace.
 */
export function svgForImage(svg: string): SvgImage | null {
  const open = /<svg\b[^>]*>/i.exec(svg);
  if (!open) return null;
  let tag = open[0];
  const vb = /\sviewBox\s*=\s*["']\s*([-\d.e]+)[\s,]+([-\d.e]+)[\s,]+([\d.e]+)[\s,]+([\d.e]+)\s*["']/i.exec(
    tag,
  );
  const w = vb ? Math.ceil(Number(vb[3])) : 0;
  const h = vb ? Math.ceil(Number(vb[4])) : 0;
  if (!(w > 0 && h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  tag = tag.replace(/\s(?:width|height|style)\s*=\s*("[^"]*"|'[^']*')/gi, "");
  if (!/\sxmlns\s*=/.test(tag)) tag = tag.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  tag = tag.replace(/^<svg\b/i, `<svg width="${w}" height="${h}"`);
  return {
    svg: svg.slice(0, open.index) + tag + svg.slice(open.index + open[0].length),
    width: w,
    height: h,
  };
}

/** Messages between the app and the diagram frame (both sides check every field). */
export const FRAME_BOOT = "agentlee:mermaid-boot";
export const FRAME_CODE = "agentlee:mermaid-code";
export const FRAME_READY = "agentlee:mermaid-ready";
export const FRAME_RENDER = "agentlee:mermaid-render";
export const FRAME_RESULT = "agentlee:mermaid-result";
export type FrameRender = { type: typeof FRAME_RENDER; id: number; text: string; dark: boolean };
export type FrameResult = { type: typeof FRAME_RESULT; id: number; svg?: string; error?: string };
