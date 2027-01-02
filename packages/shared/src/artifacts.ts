import { z } from "zod";

/**
 * Artifacts (#27, PRD FR-6): pages, charts, diagrams, documents and code an agent makes. Each one has immutable
 * versions; a change or a revert adds a version. The address is `/a/<id>` and only the owner may open it until
 * family sharing (#29).
 */
export const ArtifactKind = z.enum(["html", "svg", "markdown", "code", "chart", "table", "document"]);
export type ArtifactKind = z.infer<typeof ArtifactKind>;

/** A deck's styles (#591), the first the default: each has its `apps/server/deck-styles/<id>/DESIGN.md`. */
export const DeckStyle = z.enum(["basic", "conclusion", "evidence", "bigword"]);
export type DeckStyle = z.infer<typeof DeckStyle>;
/** What the window that picks one shows (#591 ②): the name and the line its file gives, and one made-up slide as a page. */
export const DeckStylesResponse = z.object({
  styles: z.array(z.object({ id: DeckStyle, name: z.string(), description: z.string(), sample: z.string() })),
  /** Left out: their file is wrong. */
  broken: z.array(DeckStyle),
});
export type DeckStylesResponse = z.infer<typeof DeckStylesResponse>;

/** Bounds of what one artifact may hold. Content is measured in UTF-8 bytes of what is stored. */
export const ARTIFACT_LIMITS = {
  title: 200,
  /** Stored content of one version (html, svg, markdown and code text; chart, table and document JSON). */
  contentBytes: 512 * 1024,
  /** A deck (#478): its slides, and the characters of one slide's Markdown. */
  slides: 60,
  slideChars: 8000,
  versionsPerArtifact: 100,
  artifactsPerConversation: 200,
  chartLabels: 500,
  chartSeries: 10,
  /** Other series sets of one chart (원화·달러 기준, #31). */
  chartViews: 4,
  /** Source lines and notes under one chart. */
  chartNotes: 12,
  tableColumns: 50,
  tableRows: 5000,
  cellChars: 1000,
  language: 30,
} as const;

/** No control characters except tab (titles and labels are shown, never interpreted). */
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const LINE = /^[^\0-\x08\x0a-\x1f\x7f]*$/u;
const label = (max: number) => z.string().max(max).regex(LINE);

const ChartSeries = z.strictObject({
  name: label(100),
  values: z.array(z.number().finite().nullable()).max(ARTIFACT_LIMITS.chartLabels),
  /** `candle`: open, high, low and close per label (null where there is none). `values` are the closes. */
  ohlc: z
    .array(
      z
        .tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()])
        .nullable(),
    )
    .max(ARTIFACT_LIMITS.chartLabels)
    .optional(),
  /**
   * `candle` (#306): the traded quantity per label (shares — the same in every basis), null where the source gave
   * none; `0` is a day without a trade. Drawn as the volume panel under the candles.
   */
  volume: z
    .array(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable())
    .max(ARTIFACT_LIMITS.chartLabels)
    .optional(),
  /**
   * The as-of label of a value that is not that day's final close (#306: "2026-11-13 10:12 KST 장중 (지연)"), null
   * for the others — shown with the value in the tooltip.
   */
  asOf: z.array(label(100).nullable()).max(ARTIFACT_LIMITS.chartLabels).optional(),
});
export type ChartSeries = z.infer<typeof ChartSeries>;

/**
 * Another set of series over the same labels (#31): e.g. the same comparison 원화 기준 and 달러 기준. The page offers
 * a switch between the chart's own series (`seriesLabel`) and each view; the download is the chart's own series.
 */
export const ChartView = z.strictObject({
  label: label(40).min(1),
  yLabel: label(100).optional(),
  unit: label(20).optional(),
  series: z.array(ChartSeries).min(1).max(ARTIFACT_LIMITS.chartSeries),
});
export type ChartView = z.infer<typeof ChartView>;

/** A chart as data (`chart` kind): the server draws it as SVG, so no script runs for it. */
export const ChartSpec = z.strictObject({
  type: z.enum(["bar", "line", "candle"]),
  title: label(200).optional(),
  xLabel: label(100).optional(),
  yLabel: label(100).optional(),
  /** Unit of the values, shown in tooltips (e.g. `%`, `KRW`). */
  unit: label(20).optional(),
  labels: z.array(label(100)).min(1).max(ARTIFACT_LIMITS.chartLabels),
  series: z.array(ChartSeries).min(1).max(ARTIFACT_LIMITS.chartSeries),
  /** Name of the chart's own series set when `views` are given (e.g. "원화 기준"). */
  seriesLabel: label(40).optional(),
  views: z.array(ChartView).max(ARTIFACT_LIMITS.chartViews).optional(),
  /** Where the numbers come from and as of when (finance, FR-7.6): shown under the chart and in its download. */
  sources: z.array(label(200)).max(ARTIFACT_LIMITS.chartNotes).optional(),
  /** Short notes under the chart (e.g. which exchange rate converted the values, as of when). */
  notes: z.array(label(300)).max(ARTIFACT_LIMITS.chartNotes).optional(),
});
export type ChartSpec = z.infer<typeof ChartSpec>;

/** As a price series': the as-of label of a value that is not that day's final close. */
const paneAsOf = z.array(label(100).nullable()).max(ARTIFACT_LIMITS.chartLabels).optional();
/**
 * A panel under the price of a finance chart (#402), over the chart's labels — null where the history is too short for
 * a value (and where a known secret was masked). The same in every basis: RSI on its own 0–100 axis, a line a symbol;
 * MACD in the symbol's own currency (`unit`), its line, signal line and bars, each `name`d and drawn in its `style`.
 */
export const ChartPane = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("rsi"),
    label: label(40).min(1),
    series: z
      .array(
        z.strictObject({
          name: label(100),
          values: z.array(z.number().min(0).max(100).nullable()).max(ARTIFACT_LIMITS.chartLabels),
          asOf: paneAsOf,
        }),
      )
      .min(1)
      .max(ARTIFACT_LIMITS.chartSeries),
  }),
  z.strictObject({
    kind: z.literal("macd"),
    label: label(40).min(1),
    /** Whose values they are, where the chart compares several symbols: a panel a symbol. */
    symbol: label(100).min(1).optional(),
    unit: label(20).min(1),
    series: z
      .array(
        z.strictObject({
          name: label(40).min(1),
          style: z.enum(["solid", "dash", "bar"]),
          values: z.array(z.number().finite().nullable()).max(ARTIFACT_LIMITS.chartLabels),
          asOf: paneAsOf,
        }),
      )
      .length(3),
  }),
]);
export type ChartPane = z.infer<typeof ChartPane>;
/** Height of one panel in the drawing's units (the price drawing is 760×420): the server draws it, the app's frame adds it. */
export const CHART_PANE_HEIGHT = 140;

const overlayValues = z.array(z.number().finite().nullable()).max(ARTIFACT_LIMITS.chartLabels);
/**
 * A line over the price (#402: a moving average), on the price's own axis and in the basis of the series it is drawn
 * with — null where the history is too short (and where a known secret was masked). `style` is its colour and dash,
 * the same for one indicator whatever else is drawn. With `band` it is the middle line of a band (Bollinger) between
 * those two, and has the band's own look: one indicator, one name, one button.
 */
export const ChartOverlay = z.strictObject({
  name: label(40).min(1),
  style: z.enum(["solid", "dash", "dot"]),
  values: overlayValues,
  band: z.strictObject({ upper: overlayValues, lower: overlayValues }).optional(),
});
export type ChartOverlay = z.infer<typeof ChartOverlay>;
const overlays = z.array(ChartOverlay).min(1).max(10).optional();
export const FinanceChartView = ChartView.extend({ overlays });
export type FinanceChartView = z.infer<typeof FinanceChartView>;

/**
 * What `finance_chart` stores (#402): a chart, the lines over its price and its panels. Only the server writes them —
 * `ChartSpec`, which a model may write (`artifact_create`, `artifact_update`), has neither and refuses them (D4:
 * indicators are computed here).
 */
export const FinanceChartSpec = ChartSpec.extend({
  overlays,
  views: z.array(FinanceChartView).max(ARTIFACT_LIMITS.chartViews).optional(),
  panes: z.array(ChartPane).min(1).max(6).optional(),
});
export type FinanceChartSpec = z.infer<typeof FinanceChartSpec>;

/**
 * The indicators a chart draws, by name, each once (#402): the lines over the price, then the panels — one button
 * each on the chart page. From every basis: a line without any value in one is not stored there.
 */
export const chartIndicators = (c: FinanceChartSpec): string[] => [
  ...new Set([
    ...[c, ...(c.views ?? [])].flatMap((v) => (v.overlays ?? []).map((o) => o.name)),
    ...(c.panes ?? []).map((p) => p.label),
  ]),
];

/**
 * Every series of a chart (its own and its views') has one value per label, a candle chart's an OHLC per label —
 * what the schema cannot say on its own. Volumes (#306) belong to candles only, one per label; as-of labels one per
 * label. A panel's series and the lines over the price (#402) likewise.
 */
export function chartShapeOk(c: FinanceChartSpec): boolean {
  const all = [...c.series, ...(c.views ?? []).flatMap((v) => v.series)];
  const n = c.labels.length;
  return (
    all.every(
      (s) =>
        s.values.length === n &&
        (c.type === "candle" ? s.ohlc?.length === n : s.ohlc === undefined) &&
        (s.volume === undefined || (c.type === "candle" && s.volume.length === n)) &&
        (s.asOf === undefined || s.asOf.length === n),
    ) &&
    [c, ...(c.views ?? [])]
      .flatMap((v) => v.overlays ?? [])
      .every((o) =>
        [o.values, ...(o.band ? [o.band.upper, o.band.lower] : [])].every((x) => x.length === n),
      ) &&
    (c.panes ?? [])
      .flatMap((p) => p.series)
      .every((s) => s.values.length === n && (s.asOf === undefined || s.asOf.length === n))
  );
}

/** A table (`table` kind): shown as an HTML table, downloadable as CSV. */
export const TableData = z.strictObject({
  columns: z.array(label(200)).min(1).max(ARTIFACT_LIMITS.tableColumns),
  rows: z
    .array(
      z.array(z.union([z.string().max(ARTIFACT_LIMITS.cellChars), z.number().finite(), z.null()])).max(50),
    )
    .max(ARTIFACT_LIMITS.tableRows),
});
export type TableData = z.infer<typeof TableData>;

/**
 * A generated document file (`document` kind) — a DOCX, PDF, … made by file generation (#49) and stored with the
 * uploads (#22). Only the reference is kept here; the preview (pdf.js, PDF conversions) comes with those issues.
 */
export const DocumentRef = z.strictObject({
  fileId: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9_-]+$/),
  name: label(200).min(1),
  mimeType: z
    .string()
    .max(100)
    .regex(/^[a-z]+\/[a-z0-9.+-]+$/),
});
export type DocumentRef = z.infer<typeof DocumentRef>;

/** Code language label (`code` kind), e.g. `python`, `c++`, `c#`. */
export const CodeLanguage = z
  .string()
  .min(1)
  .max(ARTIFACT_LIMITS.language)
  .regex(/^[a-z0-9+#._-]+$/);

export const Artifact = z.object({
  id: z.string(),
  conversationId: z.string(),
  /** The assistant message whose run made it (null when that message is gone). */
  messageId: z.string().nullable(),
  runId: z.string().nullable(),
  kind: ArtifactKind,
  title: z.string(),
  language: z.string().nullable(),
  latestVersion: z.number().int().positive(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Artifact = z.infer<typeof Artifact>;

export const ArtifactVersionInfo = z.object({
  version: z.number().int().positive(),
  /** SHA-256 (hex) of the content as given out: of the placeholder, on a redacted version. */
  contentHash: z.string(),
  bytes: z.number().int().nonnegative(),
  title: z.string(),
  /** `code` kind: this version's language. */
  language: z.string().nullable(),
  runId: z.string().nullable(),
  /** Set when this version is a copy of an earlier one (revert). */
  revertedFrom: z.number().int().positive().nullable(),
  createdAt: z.number(),
  /**
   * This version's content cannot be read, so every content path answers 409 `artifact_redacted`: a known secret spans
   * its JSON (#53 review), or its page would show one (#423). Absent otherwise.
   */
  redacted: z.literal(true).optional(),
  /** Its owner's own detail, on a redacted version whose text is kept (#423): a new version can be written from it. */
  rewritable: z.literal(true).optional(),
  /** A 깊이 조사 report as the server wrote it, or a copy of one by a revert (#386): its name and frame. Computed, never stored. */
  report: z.literal(true).optional(),
  /** A deck as the server lays one out (#738): its name only. Read from its text, never stored. */
  deck: z.literal(true).optional(),
  /** A moving picture (#758): its length in seconds. Read from its text, never stored. */
  motion: z.number().int().positive().optional(),
});
/** What the viewer shows in place of a redacted version (#53 review). */
export const ARTIFACT_REDACTED_NOTICE = "이 버전은 알려진 비밀이 들어 있어 가렸어요. 내용을 볼 수 없어요.";
/** The same for its owner while the text is kept (#423): what to ask for, naming the very version on screen. */
export const artifactRewriteNotice = (id: string, version: number) =>
  `이 버전에는 지켜야 할 비밀 값이 보이는 곳이 있어 가렸어요. 문서는 지워지지 않았어요. 이 문서를 만든 대화에서 이렇게 부탁해 보세요: "아티팩트 ${artifactPath(id)}?v=${version} (버전 ${version})에서 비밀 값을 빼고 다시 써 줘."`;
export type ArtifactVersionInfo = z.infer<typeof ArtifactVersionInfo>;

export const ArtifactDetail = Artifact.extend({
  versions: z.array(ArtifactVersionInfo),
  /** The owner's own detail (`GET /api/artifacts/:id`) while speech can be made (#478): the page offers "음성" then. */
  speech: z.literal(true).optional(),
  /** The owner's own detail, a revert's answer too (#591 ②): the page offers "발표 자료" only then. */
  mine: z.literal(true).optional(),
  /** A moving picture's MP4 (#758) can be made on this server now: its button is offered only then. */
  mp4: z.literal(true).optional(),
});
export type ArtifactDetail = z.infer<typeof ArtifactDetail>;

export const ArtifactListResponse = z.object({ items: z.array(Artifact) });
export type ArtifactListResponse = z.infer<typeof ArtifactListResponse>;

/**
 * "내가 만든 것" (#28, FR-6.6): the caller's own artifacts across conversations, most recently changed first, with
 * the conversation's title. Paged by an opaque cursor.
 */
export const MyArtifact = Artifact.extend({
  conversationTitle: z.string(),
  /** Its newest version is a 깊이 조사 report (#386, as `ArtifactVersionInfo.report`). */
  report: z.literal(true).optional(),
  /** Its newest version is a deck (#738, as `ArtifactVersionInfo.deck`). */
  deck: z.literal(true).optional(),
  /** Its newest version is a moving picture (#758, as `ArtifactVersionInfo.motion`). */
  motion: z.number().int().positive().optional(),
});
export type MyArtifact = z.infer<typeof MyArtifact>;
export const MY_ARTIFACTS_PAGE = 50;
export const MyArtifactsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(MY_ARTIFACTS_PAGE),
  cursor: z
    .string()
    .max(200)
    .regex(/^[0-9]{1,16}:[A-Za-z0-9-]{1,100}$/)
    .optional(),
});
export const MyArtifactsResponse = z.object({
  items: z.array(MyArtifact),
  nextCursor: z.string().nullable(),
});
export type MyArtifactsResponse = z.infer<typeof MyArtifactsResponse>;

/**
 * One version's stored content as text (JSON text for chart, table and document). The app renders only markdown
 * and code from it, with the chat's safe markdown renderer (#172); everything else is shown in the sandboxed frame.
 */
export const ArtifactVersionContent = z.object({
  version: z.number().int().positive(),
  kind: ArtifactKind,
  content: z.string(),
});
export type ArtifactVersionContent = z.infer<typeof ArtifactVersionContent>;

export const RevertArtifactRequest = z.strictObject({ version: z.number().int().positive() });
export type RevertArtifactRequest = z.infer<typeof RevertArtifactRequest>;

/**
 * The only message the app accepts from an artifact's frame (#28): Escape was pressed inside it — the artifact page
 * goes back to its conversation (#172; before, the panel next to the chat closed).
 * Exactly `{ type: ARTIFACT_ESCAPE_MESSAGE }`, from the frame on screen.
 */
export const ARTIFACT_ESCAPE_MESSAGE = "agentlee:escape";
/**
 * A chart page served in the app's frame says it has loaded (#306): exactly `{ type: ARTIFACT_CHART_READY_MESSAGE }`,
 * sent once by the server's own page. An answer's chart frame that loads without it (a refused original — 403, 404,
 * 409 — is no chart page) is replaced by a notice.
 */
export const ARTIFACT_CHART_READY_MESSAGE = "agentlee:chart-ready";

/** In-app address of an artifact, and of one version's sandboxed original. */
export const artifactPath = (id: string) => `/a/${encodeURIComponent(id)}`;
export const artifactRawPath = (id: string, version: number) =>
  `/a/${encodeURIComponent(id)}/v/${version}/raw`;
export const artifactDownloadPath = (id: string, version: number, format?: "html") =>
  `/a/${encodeURIComponent(id)}/v/${version}/download${format ? `?format=${format}` : ""}`;
/**
 * Kinds whose original is not HTML but whose served page is (#28 "HTML·원본 내려받기"): the download route also
 * gives that page as a file (`?format=html`). An html artifact's original already is its HTML.
 */
export const ARTIFACT_HTML_DOWNLOAD: ReadonlySet<ArtifactKind> = new Set(["chart", "table", "markdown"]);

/** PNG/PDF export (#51): which formats each kind exports to (pictures → PNG, documents → PDF). */
export const ARTIFACT_EXPORT_FORMATS = ["png", "pdf"] as const;
export type ArtifactExportFormat = (typeof ARTIFACT_EXPORT_FORMATS)[number];
export const ARTIFACT_EXPORTS: Record<ArtifactKind, readonly ArtifactExportFormat[]> = {
  chart: ["png", "pdf"],
  svg: ["png"],
  html: ["png", "pdf"],
  table: ["pdf"],
  markdown: ["pdf"],
  code: ["pdf"],
  // A generated file's own preview and conversion are #49/#22.
  document: [],
};
/** On a PNG export that ends at the height limit: what is below it is not in the picture (#706). */
export const ARTIFACT_CUT_HEADER = "X-Artifact-Cut";
/** Server-rendered export of one version (the owner, and a person it is shared with who may see that version). */
export const artifactExportPath = (id: string, version: number, format: ArtifactExportFormat) =>
  `/a/${encodeURIComponent(id)}/v/${version}/${format}`;

/** A moving picture (#758): its length, its frames a second, its size. */
export const MOTION_LIMITS = { minSeconds: 3, maxSeconds: 30, fps: 30, width: 1280, height: 720 } as const;
