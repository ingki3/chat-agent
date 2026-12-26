import { PLACE_LIMITS } from "./places.js";

/**
 * 답변 구성 요소 레지스트리 (#367 규약 v1 — docs/decisions/answer-components.md). A component made to the convention
 * has an entry here: where it lives in a message (F2), whose values it draws (F3), its policies (F7), the security
 * bounds it is an agreed exception to (F6), and the tests behind each line of the common test template T1–T6 (F9) —
 * checked by apps/server/test/answer-components.test.ts. The first entry is the map (#362), the second the finance
 * chart (#306, #402); the other three earlier components are in the document's gap table and come in when they are
 * next changed (#367 Q1·Q2). Kept small on purpose: what the code can check, not the whole document.
 */
export const ANSWER_COMPONENT_CONVENTION = "v1";

/** A test behind a template line: its file and words of its name (the check finds them in that file). */
export type ComponentTest = { file: string; test: string };

export type TemplateLine = "T1" | "T2" | "T3" | "T4" | "T5" | "T6";

export type AnswerComponent = {
  /** F1: the component's id, its name on screen, its issue. */
  id: string;
  name: string;
  issue: number;
  /** F2: (가) an optional field of an existing part (M2), or (나) a fenced block in a text part. */
  message: { kind: "optional-field"; part: string; field: string } | { kind: "fence"; lang: string };
  /** F3: (가) only values the server checked from a tool's result, or (나) values the model wrote. */
  values: "server" | "model";
  /** F7: P1 youth accounts, P2 scheduled runs, P3 most per answer and who enforces it, P4 the switches (any one on). */
  policy: {
    youth: "on" | "hidden" | "off";
    scheduled: "on" | "chosen" | "off";
    maxPerAnswer: number;
    enforcedBy: "server" | "instructions";
    switchNames: readonly string[];
  };
  /** F6: the bounds (B1–B7) and principles (S7) this component is an agreed exception to — each in the document. */
  exceptions: readonly ("B1" | "B2" | "B3" | "B4" | "B5" | "B6" | "B7" | "S7")[];
  /** F9: the tests behind each template line. */
  tests: Readonly<Record<TemplateLine, readonly ComponentTest[]>>;
};

/** `map` — 장소 목록과 지도 (#362): the `table` part's optional `map` field, Naver's map in a frame of its own. */
export const MAP_COMPONENT: AnswerComponent = {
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
export const FINANCE_CHART_COMPONENT: AnswerComponent = {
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

/** The registry: components made to the convention. */
export const ANSWER_COMPONENTS: readonly AnswerComponent[] = [MAP_COMPONENT, FINANCE_CHART_COMPONENT];
