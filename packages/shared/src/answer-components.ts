import type { ANSWER_CARDS } from "./answer-cards.js";
import { PLACE_LIMITS } from "./places.js";
import { VISUAL_LANGS } from "./visual/spec.js";
import { WEB_IMAGE_LIMITS } from "./web-images.js";

/**
 * 답변 구성 요소 레지스트리 (#367 규약 v1 — docs/decisions/answer-components.md). A component made to the convention
 * has an entry here: where it lives in a message (F2), whose values it draws (F3), its policies (F7), the security
 * bounds it is an agreed exception to (F6), and the tests behind each line of the common test template T1–T6 (F9) —
 * checked by apps/server/test/answer-components.test.ts. The first entry is the map (#362), the second the finance
 * chart (#306, #402), the third the visual blocks (#265, #412), then the answer's pictures and the diagrams (#608).
 * Kept small on purpose: what the code can check, not the whole document. A message part, or a field of one that may be
 * left out, or a field of the message itself that may be, is a component's here, a card's (`ANSWER_CARDS`,
 * answer-cards.ts, #725) or is in `NOT_COMPONENTS` with why (answer-catalog.test.ts); a card, a mark of the text or a
 * block goes into its place by a name that is here, in `ANSWER_CARDS` or in `TEXT_MARKS` (`catalogued`).
 */
export const ANSWER_COMPONENT_CONVENTION = "v1";

/** A test behind a template line: its file and words of its name (the check finds them in that file). */
export type ComponentTest = { file: string; test: string };

export type TemplateLine = "T1" | "T2" | "T3" | "T4" | "T5" | "T6";

export type AnswerComponent<Id extends string> = {
  /** F1: the component's id, its name on screen, its issue. */
  id: Id;
  name: string;
  issue: number;
  /** F2: (가) an optional field of an existing part (M2), (나) a fenced block in a text part, by its languages, (다) a part. */
  message:
    | { kind: "optional-field"; part: string; field: string }
    | { kind: "fence"; langs: readonly string[] }
    | { kind: "part"; part: string };
  /** F3: (가) only values the server checked from a tool's result, or (나) values the model wrote. */
  values: "server" | "model";
  /** F7: P1 youth accounts, P2 scheduled runs, P3 most per answer and who enforces it, P4 the switches (any one on; none — always on). */
  policy: {
    youth: "on" | "hidden" | "off";
    scheduled: "on" | "chosen" | "off";
    /** `null`: no limit is set, by anyone. */
    maxPerAnswer: number | null;
    enforcedBy: "server" | "instructions" | null;
    switchNames: readonly string[];
  };
  /** F6: the bounds (B1–B7) and principles (S7) this component is an agreed exception to — each in the document. */
  exceptions: readonly ("B1" | "B2" | "B3" | "B4" | "B5" | "B6" | "B7" | "S7")[];
  /** F9: the tests behind each template line. */
  tests: Readonly<Record<TemplateLine, readonly ComponentTest[]>>;
};

/** `map` — 장소 목록과 지도 (#362): the `table` part's optional `map` field, Naver's map in a frame of its own. */
export const MAP_COMPONENT: AnswerComponent<"map"> = {
  id: "map",
  name: "장소 목록과 지도",
  issue: 362,
  message: { kind: "optional-field", part: "table", field: "map" },
  values: "server",
  policy: {
    youth: "on",
    scheduled: "chosen",
    maxPerAnswer: PLACE_LIMITS.perAnswer,
    enforcedBy: "server",
    switchNames: ["map-places-skill"],
  },
  exceptions: ["B1", "B2", "B4", "S7"],
  tests: {
    // T1 every surface: the chat (S1, S7 — desktop and phone), shares and forks (S2, S3), a build from before (S8).
    T1: [
      { file: "e2e/places.spec.ts", test: "C1: a place list" },
      { file: "e2e/places.spec.ts", test: "C5: a family share" },
      { file: "apps/server/test/places-runs.test.ts", test: "C5: the same list in a live share and a fork" },
      // #429: one list and one map, whatever was searched.
      { file: "e2e/places.spec.ts", test: "#429 C1: two searches" },
      { file: "apps/server/test/places-runs.test.ts", test: "C1: two searches, one place of each" },
    ],
    // T2 the fallbacks of the map's own behaviour: a refused value, no permission, a mask, a map that cannot load.
    T2: [
      { file: "apps/server/test/places.test.ts", test: "refused search words never reach the skill" },
      { file: "apps/server/test/places.test.ts", test: "#429 C3: a refused choice changes nothing" },
      { file: "apps/server/test/places.test.ts", test: "who gets it (C10)" },
      { file: "apps/server/test/places-runs.test.ts", test: "stored and streamed: text cells masked" },
      { file: "apps/server/test/places-runs.test.ts", test: "C15: a coordinate the runner masked" },
      { file: "apps/server/test/places.test.ts", test: "C10 calls" },
      { file: "e2e/places.spec.ts", test: "C4 (a)(b)(c)(e)" },
      { file: "e2e/places.spec.ts", test: "C4 (d)(f)" },
      { file: "apps/web/test/map-frame.test.ts", test: "a late success changes nothing" },
    ],
    // T3 a build from before reads the answer (its `Message` and `SharedView` fixed in the test); so does #362's.
    T3: [
      { file: "apps/server/test/places-runs.test.ts", test: "a build from before reads the answer" },
      { file: "apps/server/test/places-runs.test.ts", test: "a new answer reads in a build of #362" },
    ],
    // T4 names (the frame's title, each link's), the touch switch's name and state, by keyboard.
    T4: [
      { file: "apps/web/test/place-list.test.ts", test: "rows by number" },
      { file: "e2e/places.spec.ts", test: "C3: dragging and the zoom buttons" },
    ],
    // T5 no request outside, masks, the public link's check, youth accounts and scheduled runs.
    T5: [
      { file: "e2e/places.spec.ts", test: "C8: a hostile map script" },
      { file: "apps/server/test/map-frame.test.ts", test: "production: two policies" },
      {
        file: "apps/server/test/public-links-location.test.ts",
        test: "counted over the title and the content",
      },
      { file: "apps/server/test/places.test.ts", test: "who gets it (C10)" },
      { file: "apps/server/test/places-runs.test.ts", test: "C8: the two search key values are nowhere" },
    ],
    // T6 what is not drawn, and why: search words, odd values from the provider, pins the frame checks again.
    T6: [
      { file: "apps/server/test/places.test.ts", test: "refuses blank, control and format characters" },
      { file: "apps/server/test/places.test.ts", test: "C9 through MCP" },
      { file: "apps/server/test/places-runs.test.ts", test: "C9: odd values" },
      { file: "apps/server/test/map-frame.test.ts", test: "checks the pins again" },
      { file: "e2e/places.spec.ts", test: "C9: odd values" },
    ],
  },
};

/**
 * `finance-chart` — 금융 차트 (#306), with its indicators and comparisons (#402): the `table` part's optional `chart`
 * field, the exact version of a chart artifact the server drew. An indicator is a part of this component, never one of
 * its own: a new one adds its tests to T1 and T6 here.
 */
export const FINANCE_CHART_COMPONENT: AnswerComponent<"finance-chart"> = {
  id: "finance-chart",
  name: "금융 차트",
  issue: 306,
  message: { kind: "optional-field", part: "table", field: "chart" },
  values: "server",
  policy: {
    youth: "hidden",
    scheduled: "chosen",
    maxPerAnswer: 3,
    enforcedBy: "instructions",
    switchNames: ["kr-stock-skill", "us-stock-skill"],
  },
  exceptions: [],
  tests: {
    // T1 every surface: the chat and the artifact page (S1, S4, S7), shares and forks (S2, S3), the original and a
    // public link (S5), PNG and PDF (S6) — one symbol with every indicator, a comparison with its two.
    T1: [
      { file: "e2e/finance-chart.spec.ts", test: '6개월 비교 차트": the chart in the answer' },
      { file: "e2e/finance-chart.spec.ts", test: "line, then candles, with every indicator in one chart" },
      { file: "e2e/finance-chart.spec.ts", test: "five symbols over a year, compared, with RSI and MACD" },
      { file: "e2e/finance-chart.spec.ts", test: "a live share of an RSI chart" },
      { file: "apps/server/test/finance-chart-rsi.test.ts", test: "the original, the public link, a share" },
      { file: "apps/server/test/finance-chart-rsi.test.ts", test: "a comparison with RSI: the original" },
      { file: "apps/server/test/artifact-export.test.ts", test: "the largest chart (one year of candles" },
      { file: "apps/server/test/artifact-export.test.ts", test: "a comparison of five over a year" },
    ],
    // T2 the notice and the table in its place: a chart this build refuses, no access, a masked version, a failed load.
    T2: [
      { file: "e2e/finance-chart.spec.ts", test: "a panel this build does not know" },
      { file: "e2e/finance-chart.spec.ts", test: "a version no longer readable drops the frame" },
      { file: "e2e/finance-chart.spec.ts", test: "an original refused when the frame loads it" },
      { file: "e2e/finance-chart.spec.ts", test: "a table no longer readable is a notice" },
      { file: "e2e/finance-chart.spec.ts", test: "offline when the tab comes back" },
    ],
    // T3 a build from before the component, and those from before each of its indicators.
    T3: [
      { file: "apps/server/test/finance-chart-rsi.test.ts", test: "T3: a build from before the chart" },
      { file: "apps/server/test/finance-chart-rsi.test.ts", test: "is read by an earlier build" },
      { file: "apps/server/test/finance-chart-rsi.test.ts", test: "its schema refuses the whole chart" },
    ],
    // T4 names, the table by keyboard, the indicator buttons.
    T4: [
      { file: "e2e/finance-chart.spec.ts", test: "T4, T5: the chart in the answer" },
      { file: "e2e/finance-chart.spec.ts", test: "an indicator off and on by pointer and keyboard" },
    ],
    // T5 no request outside, masks, the check before a public link, youth accounts and scheduled runs.
    T5: [
      { file: "e2e/finance-chart.spec.ts", test: "T4, T5: the chart in the answer" },
      {
        file: "apps/server/test/finance-chart-runs.test.ts",
        test: "a secret registered later is masked there",
      },
      { file: "apps/server/test/finance-chart-rsi.test.ts", test: "a known secret found in the chart later" },
      { file: "apps/server/test/finance-chart-rsi.test.ts", test: "the original, the public link, a share" },
      {
        file: "apps/server/test/finance-chart-runs.test.ts",
        test: "(youth, finance hidden) gets neither tool",
      },
      { file: "apps/server/test/schedule-run.test.ts", test: "only the selected skills" },
    ],
    // T6 what is not drawn, and why: unsupported requests, too short a history, a stored chart that does not fit.
    T6: [
      { file: "apps/server/test/finance-chart.test.ts", test: "what it does not support is refused" },
      {
        file: "apps/server/test/finance-chart-compare.test.ts",
        test: "a comparison takes exactly RSI and MACD",
      },
      { file: "apps/server/test/finance-chart.test.ts", test: "10 and 150 trading days with every one" },
      {
        file: "apps/server/test/finance-chart-compare.test.ts",
        test: "the symbols that are short of history",
      },
      { file: "apps/server/test/finance-chart.test.ts", test: "only the finance tool stores a panel" },
      { file: "apps/web/test/finance-chart.test.ts", test: "one that does not fit is a notice" },
    ],
  },
};

/**
 * `visual` — 시각 블록 (#265): charts and cards the model writes as JSON in a fenced block, one component whatever the
 * block's language. A chart type (the waterfall, the heatmap, the dumbbell, #412; the 100% stacked bar, #765) is a part of it: a new one adds its tests to T1 and T6 here.
 */
export const VISUAL_COMPONENT: AnswerComponent<"visual"> = {
  id: "visual",
  name: "시각 블록",
  issue: 265,
  message: { kind: "fence", langs: VISUAL_LANGS },
  values: "model",
  policy: {
    youth: "on",
    scheduled: "on",
    maxPerAnswer: 3,
    enforcedBy: "instructions",
    switchNames: [],
  },
  exceptions: [],
  tests: {
    // T1 every surface: the chat, desktop and phone (S1, S7), shares and forks (S2, S3), a Markdown artifact's page,
    // original and public link (S4, S5), PDF and PNG (S6), a deck, a build from before (S8).
    T1: [
      { file: "e2e/visual.spec.ts", test: "every chart type, the four cards and five callouts" },
      { file: "e2e/visual.spec.ts", test: "at 390px: charts are laid out for the column" },
      { file: "e2e/visual.spec.ts", test: "waterfall: no letter on another at the narrowest" },
      { file: "e2e/visual.spec.ts", test: "heatmap: no letter on another at the narrowest" },
      { file: "e2e/visual.spec.ts", test: "dumbbell: no letter on another at the narrowest" },
      { file: "e2e/visual.spec.ts", test: "100% stacked bar: no letter on another at three widths" },
      { file: "e2e/visual.spec.ts", test: "only answers and markdown artifacts draw" },
      { file: "e2e/visual.spec.ts", test: "public link and PDFs draw the same blocks" },
      {
        file: "apps/server/test/visual-blocks-runs.test.ts",
        test: "the same block in a live share and a fork",
      },
      { file: "apps/server/test/visual-blocks-runs.test.ts", test: "original and its public link draw it" },
      {
        file: "apps/server/test/artifact-deck-export.test.ts",
        test: "a waterfall of the most items is as high as",
      },
      {
        file: "apps/server/test/visual-blocks-runs.test.ts",
        test: "a heatmap in a Markdown artifact's original and its public link",
      },
      { file: "apps/server/test/artifact-deck.test.ts", test: "the largest heatmap, 24 rows of 31" },
      {
        file: "apps/server/test/artifact-deck-export.test.ts",
        test: "a heatmap of the most rows is as high",
      },
      {
        file: "apps/server/test/visual-blocks-runs.test.ts",
        test: "a dumbbell in a Markdown artifact's original and its public link",
      },
      { file: "apps/server/test/artifact-deck.test.ts", test: "the largest dumbbell, 60 items" },
      { file: "apps/server/test/artifact-deck-export.test.ts", test: "a dumbbell of 60 items is as high" },
      {
        file: "apps/server/test/visual-blocks-runs.test.ts",
        test: "a 100% stacked bar in a Markdown artifact's original and its public link",
      },
      { file: "apps/server/test/artifact-deck.test.ts", test: "the largest 100% stacked bar, 30 rows of 8" },
      { file: "apps/server/test/artifact-deck-export.test.ts", test: "and a 100% stacked bar (#765)" },
    ],
    // T2 the code and why in its place: refused, left open, masked. A block is text: no access or load of its own.
    T2: [
      { file: "e2e/visual.spec.ts", test: "an invalid block stays code with one reason" },
      { file: "e2e/visual.spec.ts", test: "streaming: a placeholder while a block is open" },
      { file: "apps/server/test/artifact-visual.test.ts", test: "a block that is not drawn keeps its code" },
      { file: "apps/server/test/artifact-deck.test.ts", test: "a block that is not drawn refuses no deck" },
      { file: "apps/server/test/visual-blocks-runs.test.ts", test: "is masked in the answer" },
    ],
    // T3 a build from before the waterfall, the heatmap and the dumbbell: the message is text to it, the types none of its nine (nor the 100%
    // stacked bar one of the twelve of the build right before it).
    T3: [
      {
        file: "apps/server/test/visual-blocks-runs.test.ts",
        test: "a build from before the waterfall reads each",
      },
    ],
    // T4 the drawing's name, the table by keyboard.
    T4: [
      { file: "e2e/visual.spec.ts", test: "표로 보기 by keyboard" },
      { file: "apps/web/test/visual.test.ts", test: "draws a chart as SVG with its tools" },
    ],
    // T5 no request outside, text escaped, no formula in a CSV, masks and the public link's check, youth and schedules.
    T5: [
      { file: "e2e/visual.spec.ts", test: "every chart type, the four cards and five callouts" },
      { file: "apps/server/test/artifact-visual.test.ts", test: "escapes every text from the spec" },
      {
        file: "packages/shared/test/visual-waterfall.test.ts",
        test: "that would run as a formula is defused",
      },
      {
        file: "apps/server/test/visual-blocks-runs.test.ts",
        test: "one registered later stops the public link",
      },
      { file: "apps/server/test/schedule-run.test.ts", test: "a scheduled run and a youth account" },
    ],
    // T6 what is not drawn, and why: syntax, fields, limits, each type's own rules.
    T6: [
      { file: "packages/shared/test/visual.test.ts", test: "says in one Korean line why" },
      { file: "packages/shared/test/visual.test.ts", test: "per type: what each type needs and refuses" },
      { file: "packages/shared/test/visual.test.ts", test: "the supported range" },
      { file: "packages/shared/test/visual-waterfall.test.ts", test: "2 to 20 items" },
      { file: "packages/shared/test/visual-heatmap.test.ts", test: "up to 24 rows and 31 columns" },
      { file: "packages/shared/test/visual-dumbbell.test.ts", test: "1 to 60 items" },
      { file: "packages/shared/test/visual-stacked100.test.ts", test: "1 to 30 items, 2 to 8 series" },
    ],
  },
};

/**
 * `picture` — 답변 그림 (#307, #328, #332): the `file_ref` part's optional `figure` field, the server's own copy of a
 * web picture. Its caption is text the model wrote; everything else is the server's record.
 */
export const PICTURE_COMPONENT: AnswerComponent<"picture"> = {
  id: "picture",
  name: "답변 그림",
  issue: 307,
  message: { kind: "optional-field", part: "file_ref", field: "figure" },
  values: "server",
  policy: {
    youth: "off",
    scheduled: "off",
    maxPerAnswer: WEB_IMAGE_LIMITS.perAnswer,
    enforcedBy: "server",
    switchNames: [],
  },
  exceptions: [],
  tests: {
    // T1 every surface: the chat, desktop and phone (S1, S7), shares and forks (S2, S3). Never in an artifact (S4–S6).
    T1: [
      { file: "e2e/web-images.spec.ts", test: "a question with no picture word" },
      { file: "e2e/web-images.spec.ts", test: "#315 an adult viewer" },
      { file: "e2e/web-images.spec.ts", test: "a youth viewer of a shared answer" },
      { file: "e2e/web-images.spec.ts", test: "#332 tall, very narrow" },
    ],
    // T2 the fallbacks: a file that is no picture, a youth viewer, a mask, a request that fails, an answer still written.
    T2: [
      { file: "apps/server/test/web-images.test.ts", test: "not a picture, or a broken one" },
      { file: "e2e/web-images.spec.ts", test: "a youth viewer of a shared answer" },
      { file: "apps/server/test/web-images.test.ts", test: "the same picture again is masked again" },
      { file: "e2e/web-images.spec.ts", test: "#332 a picture whose request fails" },
      {
        file: "apps/web/test/web-figure.test.ts",
        test: "while the answer is written its pictures are pending",
      },
      { file: "apps/server/test/web-images.test.ts", test: "#608: a registered value in a caption" },
    ],
    // T3 a build from before drops the field and shows the file.
    T3: [{ file: "apps/server/test/web-images.test.ts", test: "#608: a build from before the pictures" }],
    // T4 the picture's name and its link.
    T4: [
      { file: "e2e/web-images.spec.ts", test: "#332 a picture whose request fails" },
      { file: "apps/web/test/web-figure.test.ts", test: "a paragraph that is only the marker" },
    ],
    // T5 no request outside, masks, every response site, scheduled runs.
    T5: [
      { file: "e2e/web-images.spec.ts", test: "a question with no picture word" },
      { file: "apps/server/test/web-images.test.ts", test: "a picture address carrying a known secret" },
      { file: "apps/server/test/web-images.test.ts", test: "each response site of docs/ops.md" },
      { file: "apps/server/test/web-images.test.ts", test: "a scheduled run's scope" },
    ],
    // T6 what is not shown, and why: its bytes, the same one twice, a fourth.
    T6: [
      { file: "apps/server/test/web-images.test.ts", test: "sound, still, a size we show" },
      { file: "apps/server/test/web-images.test.ts", test: "limits: the same handle twice" },
      { file: "apps/server/test/web-images.test.ts", test: "a distinct fourth valid picture" },
    ],
  },
};

/** `mermaid` — 다이어그램 (#182, #200, #183): a diagram the model writes as code in a fenced block. */
export const MERMAID_COMPONENT: AnswerComponent<"mermaid"> = {
  id: "mermaid",
  name: "다이어그램",
  issue: 182,
  message: { kind: "fence", langs: ["mermaid"] },
  values: "model",
  policy: { youth: "on", scheduled: "on", maxPerAnswer: null, enforcedBy: null, switchNames: [] },
  exceptions: [],
  tests: {
    // T1 every surface: the chat, 390px and a share (S1, S2, S7), a fork (S3), the artifact page, original and public link
    // (S4, S5: code), PDF (S6).
    T1: [
      { file: "e2e/mermaid.spec.ts", test: "a diagram in an answer" },
      { file: "e2e/mermaid.spec.ts", test: "at 390px: a wide diagram" },
      { file: "e2e/mermaid.spec.ts", test: "a diagram on the artifact page" },
      { file: "e2e/mermaid.spec.ts", test: "a public link's original keeps" },
      { file: "apps/server/test/artifact-export.test.ts", test: "#183: the owner, a family member" },
      { file: "apps/server/test/artifact-export.test.ts", test: "nine kinds, in lists and quotes" },
      {
        file: "apps/server/test/visual-blocks-runs.test.ts",
        test: "#608: a diagram in a live share and a fork",
      },
    ],
    // T2 the code in its place: a syntax error, too long, still open, masked, the drawing program not loaded.
    T2: [
      { file: "e2e/mermaid.spec.ts", test: "a broken diagram: the code" },
      { file: "apps/web/test/mermaid.test.ts", test: "a source over the limit stays code" },
      { file: "apps/web/test/mermaid.test.ts", test: "an unfinished block (still streaming)" },
      { file: "apps/server/test/visual-blocks-runs.test.ts", test: "#608: a registered value in a diagram" },
      { file: "apps/web/test/mermaid.test.ts", test: "#608: the drawing program that cannot load" },
    ],
    // T3 a build from before reads the block as text.
    T3: [
      {
        file: "apps/server/test/visual-blocks-runs.test.ts",
        test: "#608: a diagram in a live share and a fork",
      },
    ],
    // T4 the drawing's name (also enlarged), code and enlarged view by keyboard.
    T4: [{ file: "e2e/mermaid.spec.ts", test: "a diagram in an answer" }],
    // T5 no request outside, the frame's isolation, hostile sources, masks and the public link's check, youth and schedules.
    T5: [
      { file: "e2e/mermaid.spec.ts", test: "a diagram in an answer" },
      { file: "e2e/mermaid.spec.ts", test: "a contaminated diagram frame" },
      { file: "e2e/mermaid.spec.ts", test: "hostile diagrams never run" },
      { file: "apps/server/test/artifact-export.test.ts", test: "known values, in several forms" },
      { file: "apps/server/test/visual-blocks-runs.test.ts", test: "#608: a registered value in a diagram" },
      { file: "apps/server/test/schedule-run.test.ts", test: "a scheduled run and a youth account" },
    ],
    // T6 what is not drawn, and why: length, size, a config.
    T6: [
      { file: "apps/web/test/mermaid.test.ts", test: "a source over the limit stays code" },
      { file: "apps/web/test/mermaid.test.ts", test: "a too-large SVG is refused" },
      { file: "apps/web/test/mermaid.test.ts", test: "the frame's refusal of a config" },
    ],
  },
};

/** The registry: components made to the convention. */
export const ANSWER_COMPONENTS = [
  MAP_COMPONENT,
  FINANCE_CHART_COMPONENT,
  VISUAL_COMPONENT,
  PICTURE_COMPONENT,
  MERMAID_COMPONENT,
] as const satisfies readonly AnswerComponent<string>[];

/**
 * The other message parts and the fields of one that may be left out — `part.field`, however deep, each by its own name —
 * with why they are no component (#608), and the message's own fields that may be left out (`message.field`, #725).
 * answer-catalog.test.ts compares the lists with the message schema: a new part or field is listed in one of them first.
 */
export const NOT_COMPONENTS: Readonly<Record<string, string>> = {
  text: "글",
  "text.plain": "쓴 그대로 보이라는 표시",
  tool_call: "도구 사용 줄",
  tool_result: "도구 사용 줄에 함께 보인다. 결과로 그리는 카드는 ANSWER_CARDS에 있다",
  "tool_result.isError": "실패 표시",
  citation_ref: "출처 표시",
  "citation_ref.label": "출처의 이름",
  artifact_ref: "아티팩트를 여는 카드",
  "artifact_ref.version": "아티팩트의 버전",
  "artifact_ref.finance": "금융 차트와 짝인 아티팩트라는 표시",
  file_ref: "파일을 내려받는 공통 표시(그림 미리보기, 소리 재생 포함)",
  "file_ref.name": "파일 이름",
  "file_ref.figure.width": "답변 그림의 크기",
  "file_ref.figure.height": "답변 그림의 크기",
  "file_ref.figure.withheld": "답변 그림을 보이지 않는다는 표시",
  table: "표",
  "table.columns.unit": "칸의 단위",
  "table.source": "표의 출처",
  "table.asOf": "표의 기준 시각",
  "table.artifactId": "같은 표의 아티팩트",
  "table.artifactVersion": "그 아티팩트의 버전",
  divider: "대화의 구분선",
  "divider.runtime": "구분선에 적는 런타임",
  "divider.model": "구분선에 적는 모델",
  finance_note: "출처 상자",
  "finance_note.sources.market": "출처의 시장",
  "finance_note.sources.queried": "출처의 조회 시각",
  "finance_note.more": "출처 상자의 나머지 줄",
  "finance_note.more.market": "출처의 시장",
  "finance_note.more.queried": "출처의 조회 시각",
  citation_note: "출처 상자",
  "citation_note.citations.fileId": "출처인 파일",
  "citation_note.citations.citationId": "출처의 id",
  "citation_note.citations.locator": "출처인 파일 안의 자리",
  "citation_note.citations.locator.page": "쪽",
  "citation_note.citations.locator.line": "줄",
  "citation_note.citations.locator.paragraph": "문단",
  "citation_note.citations.locator.table": "표의 차례",
  "citation_note.citations.locator.row": "표의 행",
  "citation_note.citations.locator.col": "표의 열",
  "citation_note.citations.locator.sheet": "시트 이름",
  "citation_note.citations.locator.range": "칸의 범위",
  "citation_note.citations.locator.slide": "슬라이드",
  "citation_note.citations.locator.footnote": "각주 번호",
  "citation_note.citations.locator.endnote": "미주 번호",
  "citation_note.citations.locator.bbox": "쪽 안의 네모",
  "citation_note.citations.locator.charRange": "글자의 범위",
  "citation_note.unbacked": "출처 없는 번호라는 표시",
  "citation_note.units": "문단을 센 방법의 판",
  "research.kind": "깊이 조사 카드인지 토론 카드인지",
  reasoning: "밖으로 나가지 않는 파트",
  "message.sendTag": "보내기 하나의 표시. 보낸 글이 목록에 두 번 보이지 않게 한다",
  "message.replacedSendTags": "고친 글이 대신한 앞 판들의 보내기 표시",
};

/** The marks of the text, which are no component, with why (#608). */
export const TEXT_MARKS = {
  "md.positions": "보이는 것 없음(글의 위치)",
  "md.base": "글의 기본 모양(문단, 목록, 표, 링크, 코드)",
  "md.html": "글에 든 HTML을 글자로 보인다. 표 칸의 줄바꿈 포함",
  "md.math": "수식",
  "md.highlight": "코드의 색",
  "md.citation": "출처 번호",
  "md.missing": "출처 없는 문단 표시",
} as const;

/** What to do with a name that is in no list (#608), written here alone: what `catalogued` and answer-catalog.test.ts say. */
export const listIt = <Others extends string>(others: Others) =>
  `답변에 그림, 차트, 지도, 카드처럼 보이는 요소이면 규약(docs/decisions/answer-components.md)대로 ANSWER_COMPONENTS(상태가 바뀌거나 누르는 카드는 ANSWER_CARDS)에 먼저 올리고, 요소가 아니면 packages/shared/src/answer-components.ts의 ${others}에 까닭을 한 줄 적는다.` as const;

/** The names a card, a mark or a block of an answer goes in by. */
export type CatalogId =
  (typeof ANSWER_COMPONENTS)[number]["id"] | (typeof ANSWER_CARDS)[number]["id"] | keyof typeof TEXT_MARKS;
type ListFirst<Name extends string> = `목록에 없는 것: ${Name} — ${ReturnType<typeof listIt<"TEXT_MARKS">>}`;
declare const inCatalogue: unique symbol;
/** A thing an answer draws that went through `catalogued`: nothing else makes one. */
export type Catalogued<T> = { readonly item: T; readonly [inCatalogue]: true };
/**
 * One thing an answer draws (#608) — a card of a tool's result, a step that reads its text, a block drawn from a fence —
 * by its name in the catalogue. A name that is not there, also one of several a condition chooses from, is a type error
 * at that very line, which names it and says how to list it.
 */
export const catalogued = <Name extends string, T>(
  _name: Name extends CatalogId ? Name : ListFirst<Name>,
  item: T,
) => ({ item }) as Catalogued<T>;
/**
 * The things themselves, in their order, for a library that takes a plain array: made right where it is handed over. A
 * place is kept as a `readonly Catalogued<T>[]`, so that nothing can be put into it once it is made.
 */
export const inOrder = <T>(...things: readonly Catalogued<T>[]): T[] => things.map((t) => t.item);
