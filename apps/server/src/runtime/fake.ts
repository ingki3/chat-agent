import crypto from "node:crypto";
import { TEST_MARKER, TEST_SKILL_TOOL, TEST_TOOL } from "../connections/tester.js";
import {
  FINANCE_DISCLAIMER,
  financeLabel,
  MEETING_MINUTES_PROMPT,
  type FinanceMeta,
  type RuntimeId,
} from "@agentlee/shared";
import { FX_USDKRW_TOOL } from "@agentlee/mcp-tools/finance";
import { isTradingDay } from "../finance/calendar.js";
import { chartDefaults, type ChartInput, type ChartKind, type Range } from "../finance/chart.js";
import { dayStamp, finalize, val, type Stamp } from "../finance/records.js";
import { OUR_TOOL_PREFIX, type McpConnection } from "./lockdown.js";
import {
  CITATION_SCENARIOS,
  fillRefs,
  IMAGE_QUESTION,
  resolveRefs,
  type CitationScenario,
  type CitationScenarioName,
} from "./fake-citations.js";
import { messageText, renderPriorContext, SUMMARY_MARKER } from "./context.js";
import { NEXT_MARKER } from "../conversations/next.js";
import { TITLE_MARKER } from "../conversations/title.js";
import { docScenario } from "./fake-docs.js";
import { xlsxFillScenario } from "./fake-xlsx.js";
import { pythonScenario, type PythonScenario } from "./fake-python.js";
import { FILE_SCENARIOS, type FileScenarioName } from "./fake-files.js";
import { guideCommand } from "./fake-guides.js";
import { readReferences, switchSteps, type ReadReferences } from "./fake-switch.js";
import { memorySteps } from "./fake-memory.js";
import { motionSeconds } from "../artifacts/motion.js";
import { dreamingSteps } from "./fake-dreaming.js";
import { discussionSteps } from "./fake-discussion.js";
import { researchSteps } from "./fake-research.js";
import { translationSteps } from "./fake-translate.js";
import {
  RuntimeFailure,
  SessionGoneError,
  type RuntimeAdapter,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimeSession,
  type RuntimeTurn,
  type StartContext,
  type TurnInput,
  type UsageReport,
} from "./adapter.js";

/**
 * Scripted runtime for tests and local development (FAKE_RUNTIME=1). Behaviour per turn comes from a script;
 * the default script answers by echoing, and understands commands typed as the message for manual testing:
 *   /tool <seconds>   a tool call that stays silent for that long (keep-alive check, #12)
 *   /error            the turn fails
 *   /limit            a usage-limit signal
 *   /long <n>         n words, slowly (to try the stop button)
 *   /artifact <kind> <title>          (next lines: the content; JSON for chart, table, document)
 *   /artifact-slow <kind> <title>     the same, then 4 s more of reply after the artifact is stored
 *                     (a moving picture, #758, reads its guide first, and waits as long after it)
 *   /artifact-twice <kind> <title>    (next lines: v1, a line "===", v2) creates v1, 2.5 s later stores v2 of it,
 *                     then 1.5 s more of reply (#172 review: the artifact page follows a run that goes on);
 *                     `/artifact-twice-slow`: v2 after 14 s (a page whose stream gave up meanwhile recovers)
 *   /artifact-update <id> <field>     (next lines: the new content of that field — content, chart, table, document)
 *                     real calls of our MCP tools `artifact_create` / `artifact_update` with the run's token
 *                     (needs `runTools`, as the FAKE_RUNTIME=1 server registers it; #27)
 *   /finance [cited]   scripted finance tool results (AAPL, 005930 — fixed numbers, no network) and an answer that
 *                     leaves out (or, with `cited`, states) the sources and as-of dates: the run manager's finance
 *                     check then adds its note (#30)
 *   /finance fx [cited]   the exchange rate alone (#256): one scripted `fx_usdkrw` result (the `fx_usdkrw-saturday`
 *                     fixture's rate, built as the tool builds it) and a cloud GPU cost converted to won — the note
 *                     has the rate's source and as-of, the warning unless `cited`, and no investment disclaimer
 *   /finance history  one scripted six-month `us_history` (#400): 127 daily closes of a synthetic stock, asked on
 *                     Saturday 2026-12-19 — the note stores them as one line "… (127개)"; the answer names no source
 *   "AAPL, 005930 6개월 비교 차트" (only the sentence shapes at `NEW_CHART`, #402)   a real call of our
 *                     `finance_chart` (#31): the table and chart artifacts, the table part and the finance note
 *                     come from the server (FAKE_RUNTIME=1 answers the finance URLs with synthetic data)
 *   /burst <n>        n words as fast as possible, in paragraphs (rendering performance, #14)
 *   /md               markdown sample: GFM table, code blocks, KaTeX math, links (#14)
 *   /xss              hostile markup that must never run (#14)
 *   /mdecho           (next lines: markdown) answers exactly that markdown, a few characters at a time; a line
 *                     `@@pause@@` is not sent but waits 1.5 s there (a diagram half-streamed, #182); a line
 *                     `@@tool@@` is a 1.5 s tool call there (the answer's text in two parts, #265)
 *   /secrettool       a tool call whose input and output carry secret-looking fields (#14)
 *   /places <words>   real calls of our place search (#362; the scripted scenes of fake-places.ts in this mode): the
 *                     search, then every place it found shown (#429; none found or a failure: no second call)
 *   /places-pick <words>   two searches (the words, then "다른 동네"), then the second's first place and the first's
 *                     second one shown, in that order (#429)
 *   /places-only <words>   the search alone: no place chosen, so none shown (#429)
 *   /cite <scenario>   real calls of our web and citation tools on the fixture pages (`fake-citations.ts`:
 *                     conflict, insufficient, partial, advice, reuse, image, shapes …) and the scenario's answer with `[n]`
 *                     markers: the run manager's citation check then adds its note (#25); `shapes` adds three pictures
 *                     of other shapes — 3:5, 1:5, 8:1 (#332)
 *   "성산일출봉은 어떻게 생겼어?" (`IMAGE_QUESTION`)   the `image` scenario of /cite (#328: a question with no
 *                     picture word — the runtime adds the page's picture on its own judgment)
 *   /cite-id <sourceId> <snippet>   one real `cite` of that id (e.g. another conversation's) and a cited sentence
 *   "매일 아침 8시 시장 브리핑" (매일/평일 + 시 + 브리핑·예약·알려줘)   a real call of our `schedule_create` with a
 *                     daily (or weekday) schedule at that hour, then a reply pointing at the confirmation card (#55)
 *   /doc <kind> [<fileId>]   "이 내용을 <kind> 보고서로" (#49): real calls of `doc_create` (the report of
 *                     `fake-docs.ts`, with the picture `fileId` when given) and `artifact_create` (a `document`
 *                     artifact of that file); kind docx|xlsx|pptx|pdf, or hwp for the refusal
 *   /xlsx-fill        "이 엑셀의 AB~BC 열을 채워 줘" (#329): real calls of `file_list` and ONE `xlsx_fill` — a block of
 *                     135 × 28 values (AB2:BC136 of the conversation's first upload, `fake-xlsx.ts`) — and an answer
 *                     quoting how many cells it wrote
 *   /python <scenario> [<fileId>]   a real call of our `python_run` (#47) with the fixed code of `fake-python.ts`
 *                     (sum — of the given CSV, writing 합계.csv —, loop, net) and a short answer
 *   /audio <fileId> [nodiarize]   a real call of our `audio_transcribe` (#173) on that audio file, and a short answer
 *   /youtube <url> [<start> <end>] [transcribe]   a real call of our `youtube_audio_fetch` (#191); with `transcribe`,
 *                     then `audio_transcribe` on the saved file (its fileId from the first call), and a short answer
 *   /image <prompt>   a real call of our `image_generate` (#238) with that prompt, and a short answer
 *   /speech <text>    a real call of our `speech_generate` (#238) with that text, and a short answer
 *   /video <prompt>   a real call of our `video_generate` (#238 stage 3) — its confirmation card — and a short answer
 *   /compose <fileId> a real call of our `compose_video` (#238 stage 4): that image for 2 s with one subtitle, and a
 *                     short answer pointing at the card
 *   /file-<scenario>   real calls of our file tools on the conversation's first upload (`fake-files.ts`: page12,
 *                     missing) and the scenario's answer with `[n]` markers (#48)
 *   /file-cite <fileId> <snippet>   one real `file_cite` of that id (e.g. another user's file) and a cited sentence
 *   /guide-web [boxed|unlinked], /guide-file [boxed|unlinked]   the case of #391 (`fake-guides.ts`): real calls that
 *                     read and cite four passages (two fixture pages, or the conversation's first upload) and make an
 *                     HTML report, then an answer with the report's real address in its link line, its features as a
 *                     list, a `[!NOTE]` box and a closing offer
 *   "기억해줘: …", "나에 대해 기억해줘: …", "기억 <n>번 잊어줘", "기억 <n>번 고쳐줘: …", /memory-inject, /memory-raw <json>
 *                     real calls of our `memory_list` / `memory_propose` (#145, `fake-memory.ts`)
 *   "회의가 끝났어요. 회의록을 작성해 주세요." (the server's minutes request, #273 stage ④)   real calls of our
 *                     `meeting_transcript` page by page (`next.cursor`) to the last page, `meeting_speaker_names`
 *                     when a speaker says "제 이름은 …입니다" (#660), then one `artifact_create`
 *                     (markdown: the six headings of meeting@2, with the first and the last line it read)
 *   /ref-file-cite, /ref-cite, /ref-refetch-cite, /ref-artifact-update   after a runtime switch (#53): real calls
 *                     with the ids this session read from its start context's conversation references
 *                     (`fake-switch.ts`)
 *
 * A 기억 정리 request (#146, `DREAMING_MARKER`) is answered by `fake-dreaming.ts` (from "기억: …" / "나: …" lines).
 * The run manager's summary request (`SUMMARY_REQUEST`, #45) is answered with `fakeSummary` of what the session
 * was given — deterministic, so tests can tell which messages a summary covers.
 */
export type FakeStep =
  | { text: string }
  /**
   * Text with `{{$<i>.<path>}}` filled in from the i-th call's output of this turn (#211: notes with a sourceId) —
   * `fillRefs`, the rule the replays fill their recorded answers by too.
   */
  | { textRefs: string }
  /**
   * 회의록 모드 (#273 stage ③): "근거: [mm:ss]" with the first time stamp of the i-th call's `content` (the
   * `meeting_transcript` answer) — the reply quotes what the real tool call returned.
   */
  | { quoteStamp: number }
  /**
   * 회의록 모드 (#273 stage ④): the minutes — `meeting_transcript` read page by page to the last one (real calls),
   * then one real `artifact_create` of a markdown artifact with the meeting@2 headings, quoting the first line read
   * and the last page's last line.
   */
  | { minutes: true }
  | { reasoning: string }
  | { delayMs: number }
  | { tool: string; ms: number; input?: unknown; output?: unknown; isError?: boolean }
  /**
   * A real call of one of our MCP server's tools with this run's token (StartContext.mcp). Input strings
   * `"$<i>.<path>"` are values of the i-th call's output of this turn (fake-citations.ts `resolveRefs`).
   */
  | { call: string; input: Record<string, unknown> }
  /** #429: every place of the last call's output shown — a real call of the place search with their ids; none: no call. */
  | { showPlaces: "all" }
  | { usage: UsageReport }
  | { notice: string }
  | { limit: string; resetsAt?: number; retryAfterMs?: number; modelFamily?: string }
  | { fail: string; code?: RuntimeFailure["code"] }
  /** Waits until a `release` step with the same name runs (in any run of this process) — tests order a run's end. */
  | { gate: string }
  | { release: string };

/** The input of a finance chart that was made, with the server's own defaults where it named no kind or range (#402). */
type LastChart = ChartInput & ReturnType<typeof chartDefaults>;
/** `lastChart`: the one finance chart the answer just before made (#402 C20), if it made just one. */
export type FakeScript = (
  input: TurnInput,
  memory: string[],
  lastChart?: LastChart | undefined,
) => FakeStep[];

/**
 * The connection test prompt (#17), answered like a real runtime would: our tool, the verification skill (its
 * output computed the way the skill does) and a short reply. A fake without tools has no MCP server to ask.
 */
function connectionTestSteps(text: string): FakeStep[] {
  const nonce = /with text "([^"]*)"/.exec(text)?.[1] ?? "";
  return [
    { tool: TEST_TOOL, ms: 0, output: { now: new Date().toISOString() } },
    {
      tool: TEST_SKILL_TOOL,
      ms: 0,
      output: {
        characters: [...nonce].length,
        sha256: crypto.createHash("sha256").update(nonce, "utf8").digest("hex"),
        reversed: [...nonce].reverse().join(""),
      },
    },
    { text: "OK" },
    // A test costs something too (#44): recorded with purpose `connection_test`.
    { usage: { inputTokens: 40, outputTokens: 1, costUsd: 0.0002 } },
  ];
}

/** Our place search (#362), as the runtime calls it. */
const PLACE_SEARCH = "skill_map-places-skill";

/** `/artifact …` and `/artifact-update …` (see the header comment), or undefined for any other text. */
function artifactSteps(t: string): FakeStep[] | undefined {
  const nl = t.indexOf("\n");
  const head = nl === -1 ? t : t.slice(0, nl);
  const body = nl === -1 ? "" : t.slice(nl + 1);
  const json = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  };
  const twice = /^\/artifact-twice(-slow)?\s+(\w+)\s+(.+)$/.exec(head);
  if (twice) {
    const [v1 = "", v2 = ""] = body.split("\n===\n");
    return [
      { text: "아티팩트를 만들게요. " },
      { call: "artifact_create", input: { kind: twice[2]!, title: twice[3]!, content: v1 } },
      { delayMs: twice[1] ? 14_000 : 2500 },
      { text: "조금 더 고칠게요. " },
      { call: "artifact_update", input: { artifactId: "$0.artifactId", content: v2 } },
      { delayMs: 1500 },
      { text: "다 고쳤어요." },
    ];
  }
  // `/artifact code:chart <title>`: a code artifact in that language (#265: a ```chart language stays code there).
  const created = /^\/artifact(-slow)?\s+(\w+)(?::([a-z0-9+#._-]+))?\s+(.+)$/.exec(head);
  if (created) {
    const slow = !!created[1];
    const kind = created[2]!;
    const language = created[3];
    const title = created[4]!;
    const field = ["chart", "table", "document"].includes(kind) ? kind : "content";
    // A moving picture (#758): its guide first.
    const guide = kind === "html" && motionSeconds(body) !== undefined;
    return [
      { text: "아티팩트를 만들게요. " },
      ...(guide ? [{ call: "motion_guide", input: {} }, { delayMs: slow ? 4000 : 0 }] : []),
      {
        call: "artifact_create",
        input: {
          kind,
          title,
          [field]: field === "content" ? body : json(body),
          ...(language ? { language } : {}),
        },
      },
      // `/artifact-slow`: the reply goes on for a few seconds after the artifact exists (#28: an open page joins
      // the run while it is still streaming).
      ...(slow ? [{ delayMs: 4000 }] : []),
      { text: "만들었어요." },
    ];
  }
  const m = /^\/artifact-update\s+(\S+)\s+(content|chart|table|document)$/.exec(head);
  if (m)
    return [
      { text: "새 버전을 만들게요. " },
      {
        call: "artifact_update",
        input: { artifactId: m[1]!, [m[2]!]: m[2] === "content" ? body : json(body) },
      },
      { text: "고쳤어요." },
    ];
  return undefined;
}

const parseOr = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return { error: text }; // the MCP SDK's own input validation answers in words
  }
};

/** The ids of a place search's candidates (#429). */
const foundIds = (output: unknown): string[] =>
  ((output as { places?: { id: string }[] } | undefined)?.places ?? []).map((p) => p.id);

/** One `tools/call` to our MCP server (stateless JSON-RPC over HTTP), as a runtime would make it. */
async function callOurTool(
  mcp: McpConnection | undefined,
  name: string,
  args: Record<string, unknown>,
): Promise<{ output: unknown; isError: boolean }> {
  if (!mcp) return { output: { error: "no_mcp" }, isError: true };
  try {
    const res = await fetch(mcp.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${mcp.token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const j = (await res.json()) as {
      result?: { content?: { text?: string }[]; isError?: boolean };
      error?: unknown;
    };
    // Refused before any tool (#569): as with both runtimes, the model gets the hint and the call counts as failed. No
    // more than that is alike: the shape of the output they record may differ.
    if (!res.ok) return { output: j, isError: true };
    const text = j.result?.content?.[0]?.text;
    return {
      output: text === undefined ? (j.error ?? { error: `http_${res.status}` }) : parseOr(text),
      isError: !!j.error || !!j.result?.isError,
    };
  } catch {
    return { output: { error: "mcp_unreachable" }, isError: true };
  }
}

/** A finance tool result in the shape the finance tools return (records with stamps, `sources`, disclaimer). */
function financeResult(tool: string, data: Record<string, unknown>, meta: FinanceMeta) {
  const value = (v: number, unit: string) => ({ value: v, unit, ...meta });
  return {
    tool,
    ...data,
    price: value(data.price as number, data.currency as string),
    sources: [{ ...meta, label: financeLabel(meta) }],
    warnings: [],
    disclaimer: FINANCE_DISCLAIMER,
  };
}

/** `/finance [cited]` (see the header comment). Fixed numbers of Friday 2026-11-13, asked on the weekend. */
function financeSteps(cited: boolean): FakeStep[] {
  const us: FinanceMeta = {
    source: "Yahoo Finance",
    asOf: "2026-11-13T16:00:00-05:00",
    timeZone: "America/New_York",
    delayed: false,
    kind: "close",
  };
  const kr: FinanceMeta = {
    source: "네이버 증권",
    asOf: "2026-11-13T15:30:00+09:00",
    timeZone: "Asia/Seoul",
    delayed: false,
    kind: "close",
  };
  return [
    {
      tool: `${OUR_TOOL_PREFIX}us_quote`,
      ms: 0,
      input: { symbol: "AAPL" },
      output: financeResult("us_quote", { symbol: "AAPL", currency: "USD", price: 348.51 }, us),
    },
    {
      tool: `${OUR_TOOL_PREFIX}kr_quote`,
      ms: 0,
      input: { code: "005930" },
      output: financeResult("kr_quote", { code: "005930", currency: "KRW", price: 206000 }, kr),
    },
    {
      text: cited
        ? "AAPL은 348.51달러(Yahoo Finance · 2026-11-13 16:00 ET 종가), 삼성전자는 206,000원(네이버 증권 · 2026-11-13 15:30 KST 종가)이에요."
        : "AAPL은 348.51달러, 삼성전자는 206,000원이에요.",
    },
  ];
}

/**
 * `/finance fx [cited]` (#256, see the header comment): the production case — a cloud GPU cost converted to won with
 * the exchange rate alone. The result is the `fx_usdkrw-saturday` fixture's rate, made by `val`/`finalize` as the tool
 * makes it (providers.ts `fxUsdKrw`) — so it carries no `disclaimer` either, and is labelled in KST (#324, `market`);
 * the cited answer quotes that label.
 */
function financeFxSteps(cited: boolean): FakeStep[] {
  const stamp: Stamp = {
    source: "Yahoo Finance",
    asOf: "2026-11-13T16:59:00-05:00",
    timeZone: "America/New_York",
    delayed: false,
    kind: "close",
    market: "FX",
  };
  return [
    {
      tool: `${OUR_TOOL_PREFIX}${FX_USDKRW_TOOL}`,
      ms: 0,
      input: {},
      output: finalize(FX_USDKRW_TOOL, { pair: "USD/KRW", rate: val(1462.35, stamp, "KRW per USD") }),
    },
    {
      text: cited
        ? "Yahoo Finance · 2026-11-13 종가 (11-14 06:59 KST) 환율 1,462.35원 기준으로, GPU 서버 한 달 비용 1,000달러는 약 146만 원이에요."
        : "GPU 서버 한 달 비용 1,000달러는 약 146만 원이에요.",
    },
  ];
}

/** `/finance history` (#400, see the header comment): every US trading day from 2026-06-22 to 2026-12-18, newest first. */
function financeHistorySteps(): FakeStep[] {
  const now = Date.parse("2026-12-19T10:00:00+09:00");
  const rows: object[] = [];
  for (let t = Date.parse("2026-12-18"); t >= Date.parse("2026-06-22"); t -= 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (!isTradingDay("US", day)) continue;
    const close = 220.5 - rows.length / 4;
    rows.push({ date: day, close, ...dayStamp({ market: "US", day, now, source: "Yahoo Finance" }) });
  }
  const input = { symbol: "TEST", range: "6mo", interval: "1d" };
  return [
    {
      tool: `${OUR_TOOL_PREFIX}us_history`,
      ms: 0,
      input,
      output: finalize("us_history", { ...input, currency: "USD", rows }),
    },
    { text: "TEST는 최근 6개월 동안 189달러에서 220.5달러로 올랐어요." },
  ];
}

/**
 * The words of a chart request (#31, #402), in the two sentence shapes below and nowhere else. Each indicator word is
 * one fixed entry, its days included: no number is read on its own, so none passes from one indicator to another.
 */
const CHART_RANGES: Record<string, Range> = { "1개월": "1mo", "3개월": "3mo", "6개월": "6mo", "1년": "1y" };
const CHART_KINDS: Record<string, ChartKind> = {
  가격: "line",
  봉: "candle",
  캔들: "candle",
  비교: "compare",
  재무: "financials",
};
const AVERAGES = ["sma20", "sma50", "sma200"];
/** "보조 지표", "지표 모두": every one the chart it is said of can have (`drawable`), known once its kind is. */
const EVERY = ["every"];
const CHART_INDICATORS: Record<string, string[]> = {
  RSI: ["rsi14"],
  "RSI(14)": ["rsi14"],
  MACD: ["macd"],
  이동평균: AVERAGES,
  볼린저: ["bollinger"],
  "볼린저 밴드": ["bollinger"],
  "보조 지표": EVERY,
  "지표 모두": EVERY,
  ...Object.fromEntries(
    [20, 50, 200].flatMap((n) => [`${n}일선`, `${n}일 이동평균`].map((word) => [word, [`sma${n}`]])),
  ),
};
const oneOf = (words: object) => `(?:${Object.keys(words).join("|").replace(/[()]/g, "\\$&")})`;
const JOIN = "(?:과|와|이랑|랑|,) ";
const INDICATORS = `${oneOf(CHART_INDICATORS)}(?:${JOIN}${oneOf(CHART_INDICATORS)})*`;
const SYMBOL = "(?!(?:RSI|MACD)\\d*(?![A-Z0-9.-]))(?:\\d{6}|[A-Z][A-Z0-9.-]{0,9})";
const RANGE = oneOf(CHART_RANGES);
/** "AAPL, 005930 6개월 비교 차트", "NVDA 캔들 차트 3개월", "AAPL 1년 봉 차트에 이동평균과 RSI 원화 기준". */
const NEW_CHART = new RegExp(
  `^(?<symbols>${SYMBOL}(?:, ?${SYMBOL}){0,4})(?: (?<range>${RANGE}))?(?: (?<on>${INDICATORS}))?` +
    `(?: (?<kind>${oneOf(CHART_KINDS)}))? 차트(?: (?<later>${RANGE}))?(?:에 (?<more>${INDICATORS}))?` +
    `(?: (?<basis>원화|달러) 기준)?$`,
);
/** "이동평균도 추가해줘", "앞 AAPL 차트에 20일선이랑 RSI도 추가해줘" (#402 C20). */
const ADD_TO_CHART = new RegExp(
  `^(?:앞 )?(?:(?:(?<symbol>${SYMBOL}) )?차트에 )?(?<added>${INDICATORS})[도만]? 추가해 ?(?:줘|주세요)[.]?$`,
);
const indicatorsIn = (...lists: (string | undefined)[]) =>
  lists.flatMap((x) => x?.split(new RegExp(JOIN)) ?? []).flatMap((word) => CHART_INDICATORS[word]!);
/** The indicators a chart can have (#402), as the tool's description says. */
const drawable = ({ symbols, chart }: Pick<ChartInput, "symbols" | "chart">) =>
  chart === "compare"
    ? ["rsi14", "macd"]
    : symbols.length === 1 && chart !== "financials"
      ? [...AVERAGES, "bollinger", "rsi14", "macd"]
      : [];

/**
 * A finance chart request in one of the two shapes above: one real `finance_chart` call. An indicator is added only to
 * the chart of the answer just before (`last`, there when that answer made exactly one) — of one symbol, line or
 * candles, the text may name that symbol again, no other; of a comparison it names none: one of its symbols alone is
 * not that chart. Any other text about a chart, or an indicator that chart cannot have, is not guessed at: no call, a
 * question. Undefined for a text that is not about one.
 */
function financeChartSteps(t: string, last: LastChart | undefined): FakeStep[] | undefined {
  const add = ADD_TO_CHART.exec(t)?.groups;
  const made = NEW_CHART.exec(t)?.groups;
  let input: ChartInput | undefined;
  let asked: string[] = [];
  if (add && last && (!add.symbol || (last.chart !== "compare" && add.symbol === last.symbols[0]))) {
    input = last;
    asked = [...(last.indicators ?? []), ...indicatorsIn(add.added)];
  } else if (made && !(made.range && made.later)) {
    const range = CHART_RANGES[made.range ?? made.later ?? ""];
    const named = { symbols: made.symbols!.split(/, ?/), chart: CHART_KINDS[made.kind ?? ""], range };
    asked = indicatorsIn(made.on, made.more);
    const { range: shown, ...rest } = chartDefaults(named);
    input = {
      ...rest,
      ...(rest.chart === "financials" ? {} : { range: shown }),
      ...(made.basis ? { currency: made.basis === "원화" ? "KRW" : "USD" } : {}),
    };
  }
  const can = input ? drawable(input) : [];
  const indicators = [...new Set(asked.flatMap((x) => (x === EVERY[0] ? can : [x])))];
  if (input && (!asked.length || (can.length && indicators.every((x) => can.includes(x)))))
    return [
      { text: add ? "앞 차트에 더해 새로 그릴게요. " : "표와 차트를 만들게요. " },
      { call: "finance_chart", input: { ...input, ...(indicators.length ? { indicators } : {}) } },
      {
        text: "같은 데이터로 표와 차트를 만들었어요. 모든 값의 출처와 기준 시각은 표의 열과 차트 아래에 적었어요.",
      },
    ];
  const asksNew = /차트/.test(t) && /\b(\d{6}|[A-Z][A-Z0-9.-]{0,9})\b/.test(t);
  const names = /RSI|이동평균|일선|MACD|볼린저|보조 지표|지표 모두/.test(t); // an indicator: of a stock, or to add
  if (!asksNew && !(/차트|추가해/.test(t) && names)) return undefined;
  return [
    {
      text: "어떤 차트인지 알 수 없어 그리지 않았어요. 종목과 기간을 알려 주세요. 지표는 20일·50일·200일 이동평균, 볼린저(20, 2σ), RSI(14), MACD(12, 26, 9)만, 한 종목의 가격 선이나 봉 차트에 그릴 수 있어요. 여러 종목 비교에는 RSI와 MACD만 그릴 수 있어요.",
    },
  ];
}

/** Markdown the chat screen must render (FR-3.2). */
export const FAKE_MARKDOWN = [
  "## 단진자 정리\n\n",
  "주기는 진폭이 작을 때 $T = 2\\pi\\sqrt{L/g}$ 로 근사해요.\n\n",
  "$$\ng = \\frac{4\\pi^2 L}{T^2}\n$$\n\n",
  "| 길이 (m) | 주기 (s) |\n|---:|---:|\n| 0.5 | 1.42 |\n| 1.0 | 2.01 |\n\n",
  "```python\nimport math\nprint(2 * math.pi * math.sqrt(1.0 / 9.8))\n```\n\n",
  "- **굵게**, *기울임*, `인라인 코드`, ~~취소선~~\n- [참고 링크](https://example.com/pendulum)\n",
];

/** Hostile output: none of it may run or reach the DOM as markup (FR-3.2 sanitize). */
export const FAKE_XSS = [
  '<img src="x" onerror="window.__xss=1">\n\n',
  "<script>window.__xss=1</script>\n\n",
  "[눌러 보세요](javascript:window.__xss=1) ",
  '<a href="javascript:window.__xss=1">raw</a>\n\n',
  "![그림](javascript:window.__xss=1)\n\n",
  "$\\href{javascript:window.__xss=1}{수식 링크}$\n\n",
  '<iframe src="javascript:window.__xss=1"></iframe> 끝',
];

/** `/cite <scenario>` and `/cite-id <sourceId> <snippet>` (see the header comment), or undefined. */
function citationSteps(t: string): FakeStep[] | undefined {
  // Words may follow the scenario's name (`/cite image 사진 보여줘`); `IMAGE_QUESTION` is the `image` scenario with no
  // picture word and no command in the user's text (#328).
  const name = t === IMAGE_QUESTION ? "image" : /^\/cite\s+(\w+)(?:\s+[^\n]*)?$/.exec(t)?.[1];
  if (name && Object.hasOwn(CITATION_SCENARIOS, name)) {
    const sc: CitationScenario = CITATION_SCENARIOS[name as CitationScenarioName];
    return [
      ...sc.calls.flatMap((c) => [
        ...(c.before ? [{ text: c.before }] : []),
        { call: c.tool, input: c.input },
      ]),
      { text: sc.answer },
    ];
  }
  const file = /^\/file-(\w+)$/.exec(t);
  if (file && Object.hasOwn(FILE_SCENARIOS, file[1]!)) {
    const sc = FILE_SCENARIOS[file[1] as FileScenarioName];
    return [...sc.calls.map((c) => ({ call: c.tool, input: c.input })), { text: sc.answer }];
  }
  const fileById = /^\/file-cite\s+(\S+)\s+([\s\S]+)$/.exec(t);
  if (fileById)
    return [
      { call: "file_cite", input: { fileId: fileById[1]!, snippet: fileById[2]! } },
      { text: "그 파일에 따르면 그렇다고 해요[1]." },
    ];
  const byId = /^\/cite-id\s+(\S+)\s+([\s\S]+)$/.exec(t);
  if (byId)
    return [
      { call: "cite", input: { sourceId: byId[1]!, snippet: byId[2]! } },
      { text: "그 자료에 따르면 그렇다고 해요[1]." },
    ];
  return undefined;
}

/**
 * The FakeRuntime's summary (#45): every earlier text of the session (a previous summary included) in order, each
 * on one line and cut to 40 characters.
 */
export const fakeSummary = (memory: readonly string[]): string =>
  `요약: ${memory
    .filter((m) => !m.startsWith(SUMMARY_MARKER))
    .map((m) => m.replace(/\s+/g, " ").slice(0, 40).trim())
    .join(" / ")}`;

/**
 * A schedule request in plain words (#55, FR-8.1): "매일 아침 8시 시장 브리핑", "평일 저녁 7시에 … 알려줘". A
 * real `schedule_create` call (the card), or undefined for any other text.
 */
export function scheduleSteps(t: string): FakeStep[] | undefined {
  const m = /^(매일|평일)\s*(아침|오전|낮|오후|저녁|밤)?\s*(\d{1,2})시(?:\s*(\d{1,2})분)?에?\s+(.+)$/.exec(t);
  if (!m || !/(브리핑|예약|알려|정리)/.test(m[5]!)) return undefined;
  let hour = Number(m[3]);
  if (["오후", "저녁", "밤"].includes(m[2] ?? "") && hour < 12) hour += 12;
  if (hour > 23 || Number(m[4] ?? 0) > 59) return undefined;
  const time = `${String(hour).padStart(2, "0")}:${String(Number(m[4] ?? 0)).padStart(2, "0")}`;
  const what = m[5]!.replace(/(해\s*줘|해\s*주세요|알려\s*줘|예약해\s*줘)[.!]*$/u, "").trim();
  const name = `${m[2] ? `${m[2]} ` : ""}${what}`.slice(0, 100);
  return [
    { text: "이렇게 예약해 둘까요? " },
    {
      call: "schedule_create",
      input: {
        name,
        prompt: `${what}해줘`,
        timing: { type: m[1] === "평일" ? "weekdays" : "daily", time },
        timeZone: "Asia/Seoul",
      },
    },
    { text: "아래 확인 카드에서 **만들기**를 누르면 예약이 만들어져요." },
  ];
}

/**
 * The turn's text without what the server put after it: a meeting's note (#273 stage ③ — always last, its own tag
 * defused inside, so its last opening is its start), then the attachment marker lines (#149). Scripts match the typed
 * text.
 */
export const typedText = (text: string) => {
  const close = "</meeting_status>";
  const at = text.lastIndexOf("<meeting_status>\n");
  const noted =
    at >= 0 && text.trimEnd().endsWith(close) && (at === 0 || text.slice(at - 2, at) === "\n\n")
      ? text.slice(0, Math.max(0, at - 2))
      : text;
  return noted.replace(/(?:\n*\[첨부 파일: [^\n]*\])+\s*$/u, "");
};

/**
 * `/mdecho`: the markdown streamed 12 characters at a time, waiting 1.5 s at each `@@pause@@` line; a `@@tool@@` line
 * is a tool call there instead (1.5 s — the text before and after it are two text parts, #265 R5).
 */
function mdEchoSteps(body: string): FakeStep[] {
  const steps: FakeStep[] = [];
  const emit = (text: string) => {
    for (let at = 0; at < text.length; at += 12)
      steps.push({ text: text.slice(at, at + 12) }, { delayMs: 10 });
  };
  let buf = "";
  let owed = false; // a line break before the next line
  for (const line of body.split("\n")) {
    if (line === "@@pause@@") {
      // The line break before the pause is sent before it (a fence line arrives whole).
      emit(owed ? `${buf}\n` : buf);
      buf = "";
      owed = false;
      steps.push({ delayMs: 1500 });
    } else if (line === "@@tool@@") {
      emit(buf);
      buf = "";
      owed = false;
      steps.push({ tool: "mdecho_wait", ms: 1500, input: {} });
    } else {
      buf += (owed ? "\n" : "") + line;
      owed = true;
    }
  }
  emit(buf);
  return steps;
}

export const defaultScript: FakeScript = (input, memory, lastChart) => {
  const t = input.text.trim();
  if (t.startsWith(SUMMARY_MARKER))
    return [
      { text: fakeSummary(memory) },
      { usage: { inputTokens: 20 * memory.length, outputTokens: 30, costUsd: 0.0001 } },
    ];
  // A title (#557): the one the question asks for (`(제목: …)`), else none — the title stays the question.
  if (t.startsWith(TITLE_MARKER)) {
    const want = /\(제목: (.+?)\)/.exec(t)?.[1];
    return want ? [{ text: want }, { usage: { inputTokens: 300, outputTokens: 12 } }] : [];
  }
  // What to do next (#668): the ones the question asks for (`(다음: … / …)`), else none.
  if (t.startsWith(NEXT_MARKER)) {
    const want = /\(다음: (.+?)\)/.exec(t)?.[1];
    return want
      ? [{ text: want.split(" / ").join("\n") }, { usage: { inputTokens: 1200, outputTokens: 80 } }]
      : [];
  }
  if (t.startsWith(TEST_MARKER)) return connectionTestSteps(t);
  // 회의록 모드 실시간 번역 (#287): a batch's lines, "translated".
  const translated = translationSteps(t);
  if (translated) return translated;
  const dreaming = dreamingSteps(t);
  if (dreaming) return dreaming;
  const research = researchSteps(t);
  if (research) return research;
  const discussion = discussionSteps(t);
  if (discussion) return discussion;
  const switched = switchSteps(t);
  if (switched) return switched;
  const remembered = memorySteps(t);
  if (remembered) return remembered;
  const cite = citationSteps(t);
  if (cite) return cite;
  const guide = guideCommand(t);
  if (guide)
    return [...guide.calls.map((c) => ({ call: c.tool, input: c.input })), { textRefs: guide.answer }];
  const fin = /^\/finance(\s+fx)?(\s+cited)?$/.exec(t);
  if (fin) return fin[1] ? financeFxSteps(!!fin[2]) : financeSteps(!!fin[2]);
  if (t === "/finance history") return financeHistorySteps();
  const artifact = artifactSteps(t);
  if (artifact) return artifact;
  const schedule = scheduleSteps(t);
  if (schedule) return schedule;
  const doc = /^\/doc\s+(docx|xlsx|pptx|pdf|hwp|hwpx)(?:\s+(\S+))?$/.exec(t);
  if (doc) {
    const sc = docScenario(doc[1]!, doc[2]);
    return [
      { text: "문서를 만들게요. " },
      ...sc.calls.map((c) => ({ call: c.tool, input: c.input })),
      { text: sc.answer },
    ];
  }
  if (t === "/xlsx-fill") {
    const sc = xlsxFillScenario();
    return [
      { text: "엑셀 칸을 채울게요. " },
      ...sc.calls.map((c) => ({ call: c.tool, input: c.input })),
      { textRefs: sc.answer },
    ];
  }
  const py = /^\/python\s+(sum|loop|net)(?:\s+(\S+))?$/.exec(t);
  if (py) {
    const sc = pythonScenario(py[1] as PythonScenario, py[2]);
    return [{ text: "계산해 볼게요. " }, { call: "python_run", input: sc.input }, { text: sc.answer }];
  }
  const audio = /^\/audio\s+(\S+)(\s+nodiarize)?$/.exec(t);
  if (audio)
    return [
      { text: "녹음을 화자별로 정리할게요. " },
      { call: "audio_transcribe", input: { fileId: audio[1]!, ...(audio[2] ? { diarize: false } : {}) } },
      { text: "대본을 만들었어요." },
    ];
  const yt = /^\/youtube\s+(\S+)(?:\s+(\d+)\s+(\d+))?(\s+transcribe)?$/.exec(t);
  if (yt)
    return [
      { text: "영상 음성을 받을게요. " },
      {
        call: "youtube_audio_fetch",
        input: { url: yt[1]!, ...(yt[2] ? { start: Number(yt[2]), end: Number(yt[3]) } : {}) },
      },
      ...(yt[4] ? [{ call: "audio_transcribe", input: { fileId: "$0.fileId" } }] : []),
      { text: yt[4] ? "화자별 대본을 만들었어요." : "음성 파일을 저장했어요." },
    ];
  // 회의록 모드 (#273 stage ④): the server's minutes request — the whole transcript read, one markdown artifact.
  if (t === MEETING_MINUTES_PROMPT)
    return [
      { text: "회의록을 정리할게요. " },
      { minutes: true },
      { text: "회의록을 만들었어요. 카드에서 열어 보세요." },
    ];
  // 회의록 모드 (#273 stage ③): `/meeting search <words>` and `/meeting read [fromSec toSec]` — a real
  // `meeting_transcript` call, then a reply quoting the first time it returned.
  const meeting = /^\/meeting\s+(search|read)(?:\s+([\s\S]+))?$/.exec(t);
  if (meeting) {
    const range = meeting[1] === "read" ? /^(\d{1,4})\s+(\d{1,4})$/.exec(meeting[2]?.trim() ?? "") : null;
    return [
      { text: "회의 대본을 볼게요. " },
      {
        call: "meeting_transcript",
        input:
          meeting[1] === "search"
            ? { query: meeting[2]?.trim() ?? "" }
            : range
              ? { fromSec: Number(range[1]), toSec: Number(range[2]) }
              : {},
      },
      { quoteStamp: 0 },
    ];
  }
  // A place search (#362): a real call of our MCP server's place search with the run's token — in the FakeRuntime mode
  // the scripted one (fake-places.ts: the scene by the words, e.g. "좌표 없는 장소", "실패 429").
  const places = /^\/places(-pick|-only)?\s+([\s\S]+)$/.exec(t);
  if (places) {
    const search = (query: string): FakeStep => ({ call: PLACE_SEARCH, input: { query } });
    return [
      { text: "장소를 찾아볼게요. " },
      search(places[2]!.trim()),
      ...(places[1] === "-pick"
        ? [search("다른 동네"), { call: PLACE_SEARCH, input: { show: ["$1.places.0.id", "$0.places.1.id"] } }]
        : places[1] === "-only"
          ? []
          : [{ showPlaces: "all" } as const]),
      { text: "찾은 장소를 정리했어요." },
    ];
  }
  const image = /^\/image\s+([\s\S]+)$/.exec(t);
  if (image)
    return [
      { text: "그림을 만들게요. " },
      { call: "image_generate", input: { prompt: image[1]!.trim() } },
      { text: "그림을 만들었어요." },
    ];
  const speech = /^\/speech\s+([\s\S]+)$/.exec(t);
  if (speech)
    return [
      { text: "읽어 드릴게요. " },
      { call: "speech_generate", input: { text: speech[1]!.trim() } },
      { text: "음성을 만들었어요." },
    ];
  const video = /^\/video\s+([\s\S]+)$/.exec(t);
  if (video)
    return [
      { text: "영상 확인 카드를 만들게요. " },
      { call: "video_generate", input: { prompt: video[1]!.trim() } },
      { text: "카드에서 길이와 예상 비용을 확인하고 승인해 주세요." },
    ];
  const framed = /^\/video-frame\s+(\S+)\s+([\s\S]+)$/.exec(t);
  if (framed)
    return [
      { text: "그림에서 시작하는 영상 카드를 만들게요. " },
      { call: "video_generate", input: { prompt: framed[2]!.trim(), firstFrameFileId: framed[1]! } },
      { text: "카드에서 그림과 예상 비용을 확인하고 승인해 주세요." },
    ];
  const compose = /^\/compose\s+(\S+)$/.exec(t);
  if (compose)
    return [
      { text: "영상을 합성할게요. " },
      {
        call: "compose_video",
        input: {
          timeline: {
            clips: [{ fileId: compose[1]!, durationSec: 2 }],
            subtitles: [{ startSec: 0, endSec: 1.5, text: "첫 장면이에요" }],
          },
        },
      },
      { text: "카드에서 진행 상황을 확인해 주세요." },
    ];
  const chart = financeChartSteps(t, lastChart);
  if (chart) return chart;
  if (t === "/md") return FAKE_MARKDOWN.flatMap((text) => [{ text }, { delayMs: 15 }]);
  if (t === "/xss") return FAKE_XSS.map((text) => ({ text }));
  if (t.startsWith("/mdecho\n")) return mdEchoSteps(typedText(input.text).trim().slice("/mdecho\n".length));
  if (t === "/secrettool")
    return [
      { text: "검색할게요. " },
      {
        tool: "web_search",
        ms: 200,
        input: { query: "단진자 주기", apiKey: "sk-fake-secret-123", nested: { password: "hunter2" } },
        output: { results: 3, token: "tok-fake-456" },
      },
      { text: "3건 찾았어요." },
    ];
  const burst = /^\/burst\s+(\d+)/.exec(t);
  if (burst) {
    const n = Number(burst[1]);
    const steps: FakeStep[] = [];
    for (let i = 1; i <= n; i++) {
      steps.push({ text: i % 60 === 0 ? `**단어${i}**\n\n` : `단어${i} ` });
      if (i % 20 === 0) steps.push({ delayMs: 1 });
    }
    return steps;
  }
  // `/gate <name>`: the reply waits half-way until `/release <name>` is sent (from any conversation) — so a test can
  // look at the reply while it is certainly unfinished, then let it end (#103).
  const gate = /^\/(gate|release)\s+([a-z0-9-]{1,64})$/.exec(t);
  if (gate?.[1] === "gate") return [{ text: "기다릴게요. " }, { gate: gate[2]! }, { text: "끝났어요." }];
  if (gate?.[1] === "release") return [{ release: gate[2]! }, { text: "풀었어요." }];
  const m = /^\/(tool|error|limit|long)\b\s*(\d+)?/.exec(t);
  if (m?.[1] === "tool")
    return [
      { text: "도구를 실행할게요. " },
      { tool: "slow_tool", ms: Number(m[2] ?? 5) * 1000, output: { ok: true } },
      { text: "끝났어요." },
    ];
  if (m?.[1] === "error") return [{ text: "잠시만요…" }, { fail: "fake failure" }];
  if (m?.[1] === "limit") return [{ limit: "사용 한도에 도달했어요 (가짜)" }];
  const words =
    m?.[1] === "long"
      ? Array.from({ length: Number(m[2] ?? 200) }, (_, i) => `단어${i + 1}`)
      : [`(가짜 응답 · ${input.model}${input.effort ? ` · ${input.effort}` : ""})`, ...t.split(/\s+/)];
  return [
    { reasoning: "사용자의 말을 되풀이한다." },
    ...words.flatMap((w) => [{ text: `${w} ` }, { delayMs: m?.[1] === "long" ? 50 : 15 }]),
    { text: memory.length > 1 ? `\n(이 세션에서 ${memory.length}번째 메시지예요)` : "" },
    { usage: { inputTokens: 10 * memory.length, outputTokens: words.length } },
  ];
};

/**
 * Gates of `/gate` runs: the waiting replies of each name, or a release that came first (then the next wait takes it).
 * Nothing is kept once used: a release frees its waiters and forgets the name, a stopped reply leaves its gate.
 */
const gates = new Map<string, { open: boolean; waiters: Set<() => void> }>();
export function releaseGate(name: string): void {
  const g = gates.get(name);
  if (!g || !g.waiters.size) return void gates.set(name, { open: true, waiters: new Set() });
  gates.delete(name);
  for (const w of g.waiters) w();
}
export const waitGate = (name: string, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const g = gates.get(name);
    if (g?.open) {
      gates.delete(name);
      return resolve();
    }
    if (signal.aborted) return resolve();
    const entry = g ?? { open: false, waiters: new Set<() => void>() };
    gates.set(name, entry);
    const done = () => {
      signal.removeEventListener("abort", stop);
      resolve();
    };
    const stop = () => {
      entry.waiters.delete(done);
      if (!entry.waiters.size && gates.get(name) === entry) gates.delete(name);
      resolve();
    };
    entry.waiters.add(done);
    signal.addEventListener("abort", stop, { once: true });
  });

/** How many gate names are held (tests). */
export const fakeGateCount = () => gates.size;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

export class FakeRuntime implements RuntimeAdapter {
  readonly id: RuntimeId;
  /** Sessions opened and closed — tests check that the run manager releases every session it opens. */
  opened = 0;
  closed = 0;
  /** Sessions resumed (not started). */
  resumed = 0;
  /** resume() calls, including those that found no session (the run manager must not even try some, #45). */
  resumeAttempts = 0;
  /** setModel() calls: model-only changes inside a resumed session (#45). */
  readonly setModels: { sessionId: string; model: string }[] = [];
  /**
   * What each session knows, in order (#45 contract tests): its start context (the summary, then each history
   * message with text) and every turn after it — the input, then the reply's text.
   */
  readonly transcripts = new Map<string, { role: string; text: string }[]>();
  /** Per turn: the session and what it knew right before the turn's input. */
  readonly turnLog: {
    sessionId: string;
    model: string;
    input: string;
    before: { role: string; text: string }[];
  }[] = [];
  /** System prompts of the sessions started, in order — tests check what the run manager assembled (#20). */
  readonly systemPrompts: string[] = [];
  /** Every StartContext passed to start/resume (tests check the connection the run manager chose). */
  readonly contexts: StartContext[] = [];
  /** Sessions this "runtime" remembers (forget() simulates a runtime that lost them). */
  private readonly sessions = new Map<
    string,
    {
      model: string;
      memory: string[];
      mcp?: McpConnection | undefined;
      /** The ids its start context named (#53), read back from the rendered text like a model would. */
      refs: ReadReferences;
      /** The one finance chart the answer just before made (#402 C20). */
      lastChart?: LastChart | undefined;
    }
  >();

  constructor(
    private readonly opts: {
      id?: RuntimeId;
      script?: FakeScript;
      models?: RuntimeCapabilities["models"];
      canResume?: boolean;
      usesTools?: boolean;
      /** Runs get our MCP server (for `call` steps) while the connection test stays scripted (FAKE_RUNTIME=1). */
      runTools?: boolean;
      /**
       * 회의록 모드 (#273 stage ④, FAKE_MEETING_HOLD=1 — the e2e run): the minutes request waits at this gate first,
       * until a `/release <name>` (the page is seen while the minutes are written).
       */
      minutesGate?: string;
      /** Act like a real runtime that needs a connection (#17). */
      needsConnection?: boolean;
      /** `canSwitchModelInSession` (default true): false = a model change needs a fresh session (#45). */
      canSwitchModel?: boolean;
    } = {},
  ) {
    this.id = opts.id ?? "claude-code";
  }

  capabilities(): RuntimeCapabilities {
    return {
      models: this.opts.models ?? [
        {
          id: "fake-large",
          label: "Fake Large",
          efforts: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
        { id: "fake-small", label: "Fake Small", efforts: [] },
      ],
      canSwitchModelInSession: this.opts.canSwitchModel ?? true,
      canResume: this.opts.canResume ?? true,
      usesTools: this.opts.usesTools ?? false,
      ...(this.opts.runTools ? { runTools: true } : {}),
      needsConnection: this.opts.needsConnection ?? false,
    };
  }

  /** Its sessions live in memory only: forgetting one (a test, or a deleted conversation, #54) drops it. */
  async forget(externalSessionId: string): Promise<void> {
    this.sessions.delete(externalSessionId);
  }

  async start(ctx: StartContext): Promise<RuntimeSession> {
    this.contexts.push(ctx);
    const id = `fake-${crypto.randomUUID()}`;
    this.systemPrompts.push(ctx.systemPrompt);
    const memory = [
      ...(ctx.summary ? [ctx.summary.text] : []),
      ...ctx.history.flatMap((h) => h.parts.map((p) => (p.type === "text" ? p.text : ""))),
    ].filter(Boolean);
    this.sessions.set(id, {
      model: ctx.model,
      memory,
      mcp: ctx.mcp,
      refs: readReferences(renderPriorContext(ctx)),
    });
    this.transcripts.set(id, [
      ...(ctx.summary ? [{ role: "summary", text: ctx.summary.text.trim() }] : []),
      ...ctx.history.flatMap((h) => {
        // As `renderPriorContext` hands it to a real runtime: a user message with its attachment markers (#149).
        const text = messageText(h.parts, { attachments: h.role === "user" });
        return text ? [{ role: h.role, text }] : [];
      }),
    ]);
    return this.session(id);
  }

  async resume(externalSessionId: string, ctx?: StartContext): Promise<RuntimeSession> {
    if (ctx) this.contexts.push(ctx);
    this.resumeAttempts++;
    if (this.opts.canResume === false) throw new Error("this runtime cannot resume");
    const known = this.sessions.get(externalSessionId);
    if (!known) throw new SessionGoneError();
    // Every run has its own MCP token: the resumed session calls tools with this run's.
    known.mcp = ctx?.mcp;
    this.resumed++;
    return this.session(externalSessionId);
  }

  private session(id: string): RuntimeSession {
    this.opened++;
    const state = this.sessions.get(id)!;
    const script = this.opts.script ?? defaultScript;
    return {
      externalSessionId: id,
      setModel: async (model) => {
        if (this.opts.canSwitchModel === false)
          throw new Error("this runtime cannot switch models in a session");
        this.setModels.push({ sessionId: id, model });
        state.model = model;
      },
      close: async () => {
        this.closed++;
      },
      turn: (input): RuntimeTurn => {
        const transcript = this.transcripts.get(id) ?? [];
        this.transcripts.set(id, transcript);
        this.turnLog.push({ sessionId: id, model: input.model, input: input.text, before: [...transcript] });
        transcript.push({ role: "user", text: input.text.trim() });
        const reply = { role: "assistant", text: "" };
        let raw = "";
        transcript.push(reply);
        state.memory.push(input.text);
        const ctrl = new AbortController();
        // Scripts match the typed text (their commands); `turnLog` keeps what the server really sent (#149).
        const steps = script(
          { ...input, text: typedText(input.text), model: input.model || state.model },
          state.memory,
          state.lastChart,
        );
        // Only a finished answer leaves its chart to the next one, and only when it made just one (#402 C20).
        state.lastChart = undefined;
        if (this.opts.minutesGate && typedText(input.text).trim() === MEETING_MINUTES_PROMPT)
          steps.unshift({ gate: this.opts.minutesGate });
        async function* events(): AsyncGenerator<RuntimeEvent> {
          let seq = 0;
          const outputs: unknown[] = [];
          const charts: ChartInput[] = [];
          for (const step of steps) {
            if (ctrl.signal.aborted) return;
            if ("text" in step) {
              raw += step.text;
              reply.text = raw.trim();
              if (step.text) yield { type: "text_delta", text: step.text };
            } else if ("textRefs" in step) {
              // The replays fill their recorded answers by the same rule (#391 D1).
              const text = fillRefs(step.textRefs, (i) => outputs[Number(i)]);
              raw += text;
              reply.text = raw.trim();
              if (text) yield { type: "text_delta", text };
            } else if ("quoteStamp" in step) {
              const out = outputs[step.quoteStamp] as { content?: unknown } | undefined;
              const found =
                typeof out?.content === "string"
                  ? /\[\d{1,2}:\d{2}(?::\d{2})?\]/.exec(out.content)?.[0]
                  : undefined;
              const text = found ? `근거: ${found}` : "대본에서 찾지 못했어요.";
              raw += text;
              reply.text = raw.trim();
              yield { type: "text_delta", text };
            } else if ("minutes" in step) {
              // Every page of the transcript, through the real tool, to the last one (`next.cursor`).
              const lines: string[] = [];
              let cursor: string | undefined;
              let speakers = "provisional";
              let pages = 0;
              // Read to the end (until no `next.cursor`): a failed read, or a cursor seen before (an answer that would
              // loop), makes no minutes — no page cap (PR #278 review r4: a 2-hour meeting is more than 100 pages).
              let whole = false;
              const seen = new Set<string>();
              for (;;) {
                const callId = `call-${++seq}`;
                const input = cursor ? { cursor } : {};
                yield { type: "tool_start", callId, name: `${OUR_TOOL_PREFIX}meeting_transcript`, input };
                const r = await callOurTool(state.mcp, "meeting_transcript", input);
                outputs.push(r.output);
                if (ctrl.signal.aborted) return;
                yield { type: "tool_end", callId, output: r.output, ...(r.isError ? { isError: true } : {}) };
                const out = r.output as
                  | { content?: unknown; next?: { cursor?: unknown }; status?: { speakers?: unknown } }
                  | undefined;
                if (r.isError || !out) break;
                pages++;
                if (typeof out.status?.speakers === "string") speakers = out.status.speakers;
                if (typeof out.content === "string")
                  lines.push(...out.content.split("\n").filter((l) => /^\[(\d|--)/.test(l)));
                cursor = typeof out.next?.cursor === "string" ? out.next.cursor : undefined;
                if (!cursor) {
                  whole = true;
                  break;
                }
                if (seen.has(cursor)) break;
                seen.add(cursor);
              }
              if (!whole) {
                const text = "대본을 끝까지 읽지 못해 회의록을 만들지 않았어요. ";
                raw += text;
                reply.text = raw.trim();
                yield { type: "text_delta", text };
                continue;
              }
              // #660: a speaker who says "제 이름은 …입니다" is named by a real call; the last answer's names are used.
              const intros = lines.flatMap((l) => {
                const m = /^\[([\d:]+)\] 화자 (\d+).*제 이름은 ([가-힣]{2,4})입니다/.exec(l);
                return m ? [{ speaker: Number(m[2]), name: m[3]!, at: [m[1]!], why: "자기소개" }] : [];
              });
              if (intros.length) {
                const callId = `call-${++seq}`;
                const input = { speakers: intros };
                yield { type: "tool_start", callId, name: `${OUR_TOOL_PREFIX}meeting_speaker_names`, input };
                const r = await callOurTool(state.mcp, "meeting_speaker_names", input);
                outputs.push(r.output);
                if (ctrl.signal.aborted) return;
                yield { type: "tool_end", callId, output: r.output, ...(r.isError ? { isError: true } : {}) };
              }
              const named = outputs
                .map((o) => (o as { names?: unknown } | undefined)?.names)
                .findLast((n) => typeof n === "string");
              const attendees = named?.split("\n").filter((l) => l.startsWith("화자 ")) ?? [
                "화자 1",
                "화자 2",
              ];
              const first = lines[0] ?? "(받아쓴 내용 없음)";
              const last = lines.at(-1) ?? "(받아쓴 내용 없음)";
              const stamp = /^\[[^\]]*\]/.exec(last)?.[0] ?? "[--:--]";
              const content = [
                "# 회의록",
                "",
                "## 한 줄 요약",
                `가짜 회의록이에요 — 대본 ${pages}쪽 ${lines.length}줄을 읽었어요. ${stamp}`,
                "",
                "## 참석자",
                ...attendees.map((a) => `- ${a}`),
                "",
                "## 주요 논의",
                `- 처음: ${first}`,
                `- 마지막: ${last}`,
                "",
                "## 결정 사항",
                "- 없음",
                "",
                "## 할 일",
                "| 할 일 | 담당 | 기한 | 근거 시각 |",
                "| --- | --- | --- | --- |",
                `| 회의록 확인 | 미정 | 미정 | ${stamp} |`,
                "",
                "## 미결 질문",
                "- 없음",
                "",
                speakers === "final" ? "화자 번호는 전체 녹음 기준이에요." : "화자 번호는 임시예요.",
              ].join("\n");
              const callId = `call-${++seq}`;
              const input = { kind: "markdown", title: "회의록", content };
              yield { type: "tool_start", callId, name: `${OUR_TOOL_PREFIX}artifact_create`, input };
              const r = await callOurTool(state.mcp, "artifact_create", input);
              outputs.push(r.output);
              if (ctrl.signal.aborted) return;
              yield { type: "tool_end", callId, output: r.output, ...(r.isError ? { isError: true } : {}) };
            } else if ("reasoning" in step) yield { type: "reasoning_delta", text: step.reasoning };
            else if ("delayMs" in step) await sleep(step.delayMs, ctrl.signal);
            else if ("tool" in step) {
              const callId = `call-${++seq}`;
              yield { type: "tool_start", callId, name: step.tool, input: step.input ?? { ms: step.ms } };
              await sleep(step.ms, ctrl.signal);
              if (ctrl.signal.aborted) return;
              yield {
                type: "tool_end",
                callId,
                output: step.output,
                ...(step.isError ? { isError: true } : {}),
              };
            } else if ("call" in step || "showPlaces" in step) {
              const call = "call" in step ? step.call : PLACE_SEARCH;
              const input =
                "call" in step
                  ? (resolveRefs(step.input, (i) =>
                      i === "refs" ? state.refs : outputs[Number(i)],
                    ) as Record<string, unknown>)
                  : { show: foundIds(outputs.at(-1)) };
              if ("showPlaces" in step && !(input.show as string[]).length) continue;
              const callId = `call-${++seq}`;
              yield { type: "tool_start", callId, name: `${OUR_TOOL_PREFIX}${call}`, input };
              const r = await callOurTool(state.mcp, call, input);
              outputs.push(r.output);
              if (call === "finance_chart" && !r.isError) charts.push(input as ChartInput);
              if (ctrl.signal.aborted) return;
              yield { type: "tool_end", callId, output: r.output, ...(r.isError ? { isError: true } : {}) };
            } else if ("usage" in step) yield { type: "usage", ...step.usage };
            else if ("notice" in step)
              yield { type: "notice", level: "info", code: "fake", message: step.notice };
            else if ("limit" in step) {
              yield {
                type: "limit",
                code: "usage_limit",
                message: step.limit,
                ...(step.resetsAt === undefined ? {} : { resetsAt: step.resetsAt }),
                ...(step.retryAfterMs === undefined ? {} : { retryAfterMs: step.retryAfterMs }),
                ...(step.modelFamily === undefined ? {} : { modelFamily: step.modelFamily }),
              };
              return;
            } else if ("fail" in step) throw step.code ? new RuntimeFailure(step.code) : new Error(step.fail);
            else if ("gate" in step) await waitGate(step.gate, ctrl.signal);
            else if ("release" in step) releaseGate(step.release);
          }
          const [chart, another] = charts;
          if (chart && !another) state.lastChart = { ...chart, ...chartDefaults(chart) };
        }
        return { events: events(), interrupt: async () => ctrl.abort() };
      },
    };
  }
}
