/**
 * The app's colours for drawings (#200, moved here from the web's mermaid config for #265): mermaid diagrams, the
 * answer charts and cards, and the server's pages of them. No DOM and no dependency — the diagram frame bundles this
 * module on its own (`@agentlee/shared/visual-palette`).
 */

/** Korean-friendly fonts (the system ones — an SVG shown as an image or saved as a file cannot use the page's web fonts). */
export const DIAGRAM_FONT =
  '-apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Pretendard", "Noto Sans KR", "Malgun Gothic", sans-serif';

/** The colours a drawing uses, by token name (camelCase: `accentWeak` = `--accent-weak`). */
export type DiagramPalette = Readonly<
  Record<
    | "bg"
    | "panel"
    | "line"
    | "fg"
    | "muted"
    | "accent"
    | "accentWeak"
    | "chip"
    | "ok"
    | "warn"
    | "warnWeak"
    | "error"
    | "errorWeak",
    string
  >
>;

/**
 * The app's colours (#200), the same values as the tokens of `apps/web/src/styles.css` (`:root` and the two dark
 * blocks — a unit test compares them): the diagram frame is another origin and the server's pages are another
 * document, neither can read the app's CSS variables, so they are written out here. Keys are the token names in
 * camelCase (`accentWeak` = `--accent-weak`).
 */
export const DIAGRAM_PALETTE: { readonly light: DiagramPalette; readonly dark: DiagramPalette } = {
  light: {
    bg: "#f7f6f3",
    panel: "#ffffff",
    line: "#dedad2",
    fg: "#23211d",
    muted: "#6f6a60",
    accent: "#2f5d8a",
    accentWeak: "#e3ecf5",
    chip: "#ece9e2",
    ok: "#2e7d4f",
    warn: "#a2581a",
    warnWeak: "#fbeedd",
    error: "#b3261e",
    errorWeak: "#fbe4e2",
  },
  dark: {
    bg: "#1d1c1a",
    panel: "#262522",
    line: "#3a3833",
    fg: "#ecebe7",
    muted: "#a09b90",
    accent: "#7fb0e0",
    accentWeak: "#24323f",
    chip: "#33312d",
    ok: "#6cc08f",
    warn: "#e3a066",
    warnWeak: "#3a2b1d",
    error: "#f08b84",
    errorWeak: "#3d2220",
  },
};

/** The palette a drawing of this theme uses (the PNG background of a saved picture comes from it too). */
export const diagramPalette = (dark: boolean): DiagramPalette =>
  dark ? DIAGRAM_PALETTE.dark : DIAGRAM_PALETTE.light;

/** The halfway colour of two `#rrggbb` colours. */
function mix(a: string, b: string): string {
  const ch = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2]
    .map((i) =>
      Math.round((ch(a, i) + ch(b, i)) / 2)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/**
 * Twelve series colours (pie slices — mermaid's pie uses twelve —, mindmap branches, timeline sections) from the app's:
 * accent, warn, ok, error, muted, the halfway colours of three pairs of them, and the first four halfway to the text
 * colour (darker on light, lighter on dark). Each one carries text in the panel colour at 4.5:1 or more (unit test).
 */
export function seriesColors(p: DiagramPalette): string[] {
  const base = [p.accent, p.warn, p.ok, p.error];
  return [
    ...base,
    p.muted,
    mix(p.accent, p.ok),
    mix(p.accent, p.error),
    mix(p.warn, p.ok),
    ...base.map((c) => mix(c, p.fg)),
  ];
}

/**
 * The categorical colours of answer charts (#265), in fixed order — series 1 is always the first, a chart never
 * cycles them (at most `CHART_SERIES_MAX` series or slices). Not `seriesColors`: those are tuned to carry white text
 * on mermaid's filled shapes, and as thin marks side by side several of them read grey and too close to each other
 * (the chart palette validator — lightness band, chroma floor, colour-blind separation of neighbours, contrast with
 * the panel — failed them). These pass it against each theme's panel colour; the first is the app's blue, a step
 * livelier than `--accent`. The unit test re-checks the contrast and distinctness.
 */
export const CHART_SERIES: { readonly light: readonly string[]; readonly dark: readonly string[] } = {
  light: ["#2f6db5", "#e0682e", "#1a9e72", "#b98500", "#d4628f", "#2f8a2a", "#6250d6", "#d64545"],
  dark: ["#4a8fe0", "#d95926", "#199e70", "#c98500", "#d55181", "#2f9a2f", "#9085e9", "#e66767"],
};

/** A heatmap's deepest cell, as much of its colour over the panel: the text colour still reads on it at 4.5:1 (a unit test). */
export const HEAT_DEEPEST = 0.6;

/** Most series (or pie slices) one chart may have: one colour each, never a generated ninth. */
export const CHART_SERIES_MAX = 8;

/** The chart colours of a theme. */
export const chartColors = (dark: boolean): readonly string[] =>
  dark ? CHART_SERIES.dark : CHART_SERIES.light;

/** Relative luminance of a `#rrggbb` colour (WCAG). */
export function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const x = parseInt(hex.slice(i, i + 2), 16) / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio of two `#rrggbb` colours. */
export function contrastRatio(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

/** Text drawn inside a filled mark (a pie slice): white or near-black, whichever reads better on that fill. */
export const inkOn = (fill: string): string =>
  contrastRatio("#ffffff", fill) >= contrastRatio("#1b1a17", fill) ? "#ffffff" : "#1b1a17";
