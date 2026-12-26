import { describe, expect, it } from "vitest";
import { FinanceChartSpec } from "@agentlee/shared";
import type { FinanceWorker } from "../src/finance/service.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { defaultScript, FakeRuntime, type FakeScript } from "../src/runtime/fake.js";
import { fixtureFinanceWorker } from "../src/runtime/fake-finance.js";
import { SATURDAY, start } from "./helpers/finance-chart-app.js";

/**
 * The chart's indicators under the run manager (#402): adding an indicator to the chart of the answer before.
 * The calculation and the drawing are in `finance-chart.test.ts`. No network (`helpers/finance-chart-app.ts`).
 */

describe("adding an indicator to the chart of the answer before (#402 C20)", { timeout: 20_000 }, () => {
  const ASK =
    "어떤 차트인지 알 수 없어 그리지 않았어요. 종목과 기간을 알려 주세요. 지표는 20일·50일·200일 이동평균, 볼린저(20, 2σ), RSI(14), MACD(12, 26, 9)만, 한 종목의 가격 선이나 봉 차트에 그릴 수 있어요. 여러 종목 비교에는 RSI와 MACD만 그릴 수 있어요.";
  async function talk(o: { worker?: FinanceWorker; script?: FakeScript } = {}) {
    const runtimes = new RuntimeRegistry();
    runtimes.register(new FakeRuntime({ runTools: true, ...(o.script ? { script: o.script } : {}) }));
    const s = await start(runtimes, o.worker ? { worker: o.worker } : {});
    const c = s.app.conversations!.create(s.f.users.owner.id);
    const stored = (id: string) => s.app.artifacts!.version(id, 1)!.content;
    return {
      stored,
      say: async (text: string) => {
        const r = await s.send(s.f.cookies.owner, c.id, text);
        expect(r.run.status).toBe("done");
        const charts = r.parts.flatMap((p) => (p.type === "table" && p.chart ? [p.chart.artifactId] : []));
        return {
          calls: r.parts.flatMap((p) => (p.type === "tool_call" ? [p.input] : [])),
          pairs: s.app.artifacts!.financePairs(r.run.id).length,
          charts,
          text: r.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""),
        };
      },
    };
  }

  it("the last chart's symbol, range, kind, basis and indicators, and the new one: one call, one chart; the earlier chart stays", async () => {
    const { say, stored } = await talk();
    await say("NVDA 3개월 차트"); // another chart further back
    const before = await say("AAPL 1개월 RSI 봉 차트 원화 기준");
    const content = stored(before.charts[0]!);
    const r = await say("20일 이동평균도 추가해줘");
    const input = { symbols: ["AAPL"], chart: "candle", range: "1mo", currency: "KRW" };
    expect(r.calls).toEqual([{ ...input, indicators: ["rsi14", "sma20"] }]);
    expect([r.pairs, r.charts.length]).toEqual([1, 1]);
    const [old, spec] = [content, stored(r.charts[0]!)].map((x) => FinanceChartSpec.parse(JSON.parse(x)));
    expect(spec!.title).toBe("AAPL 1개월 캔들·이동평균·RSI");
    expect(spec!.overlays!.map((o) => o.name)).toEqual(["20일 이동평균"]);
    expect([spec!.labels, spec!.series, spec!.panes]).toEqual([old!.labels, old!.series, old!.panes]);
    expect(stored(before.charts[0]!)).toBe(content);
    // On to the next: the chart just made is the last one now, and one it already has is not asked twice.
    const more = await say("200일선이랑 RSI랑 MACD도 추가해줘");
    expect(more.calls).toEqual([{ ...input, indicators: ["rsi14", "sma20", "sma200", "macd"] }]);
    const last = FinanceChartSpec.parse(JSON.parse(stored(more.charts[0]!)));
    expect(last.panes!.map((p) => p.label)).toEqual(["RSI(14)", "MACD(12, 26, 9)"]);
    expect([last.labels, last.series, last.panes![0]]).toEqual([old!.labels, old!.series, old!.panes![0]]);
    const made = stored(more.charts[0]!);
    const band = await say("볼린저도 추가해줘");
    expect(band.calls).toEqual([{ ...input, indicators: ["rsi14", "sma20", "sma200", "macd", "bollinger"] }]);
    const every = FinanceChartSpec.parse(JSON.parse(stored(band.charts[0]!)));
    expect(every.overlays!.map((o) => o.name)).toEqual(["볼린저(20, 2σ)", "20일 이동평균", "200일 이동평균"]);
    expect([every.panes, every.overlays!.slice(1)]).toEqual([last.panes, last.overlays]);
    expect(stored(more.charts[0]!)).toBe(made);
  });

  it("no chart, a failed one or two of them in the answer just before: no call, and it asks which — the symbol named again or not", async () => {
    let fail = false;
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const chart = {
      call: "finance_chart",
      input: { symbols: ["AAPL"], chart: "candle", range: "1mo" },
    };
    const { say } = await talk({
      worker: async (job, proxy) =>
        fail
          ? { ok: true, responses: [{ status: 500, contentType: "application/json", body: "{}" }] }
          : fixture(job, proxy),
      script: (input, memory, last) =>
        input.text === "둘" ? [chart, chart] : defaultScript(input, memory, last),
    });
    // Each chart is seconds on a loaded CI machine: only what the runtime itself must tell apart is drawn here, the
    // rest of the texts and last charts are the script's own (below).
    const [plain, named] = ["20일선도 추가해줘", "앞 AAPL 차트에 20일선도 추가해줘"];
    const asks = async (why: string, text: string) => {
      const r = await say(text);
      expect([r.calls, r.pairs, r.text], `${why}: ${text}`).toEqual([[], 0, ASK]);
    };
    const draw = async (text: string, charts: number) =>
      expect((await say(text)).charts, text).toHaveLength(charts);
    await asks("a new conversation", plain);
    await asks("a new conversation", named);
    await draw("AAPL 1개월 차트", 1);
    await say("고마워");
    await asks("an answer without a chart after one with it", named);
    fail = true;
    await draw("AAPL 1개월 차트", 0);
    fail = false;
    await asks("the last chart failed", named);
    await draw("둘", 2);
    await asks("two charts", named);
    await draw("둘", 2);
    await asks("two charts", plain);
  });

  it("another range, or a period an indicator is not drawn with: no call, nothing stored", async () => {
    const { say } = await talk();
    expect((await say("AAPL 1개월 봉 차트")).charts).toHaveLength(1);
    for (const text of [
      "1년으로 바꿔서 20일선도 추가해줘", // the one with a last chart; the others by the script's own tests below
      "60일선도 추가해줘",
      "AAPL 3개월 RSI 차트에 60일 이동평균",
      "AAPL 3개월 RSI(20)와 50일선 차트",
    ]) {
      const r = await say(text);
      expect([r.calls, r.pairs, r.text], text).toEqual([[], 0, ASK]);
    }
  });

  it("a chart that named no kind or range is kept with the server's own: line, 6 months", async () => {
    const { say, stored } = await talk({
      script: (input, memory, last) =>
        input.text === "하나"
          ? [{ call: "finance_chart", input: { symbols: ["AAPL"] } }]
          : defaultScript(input, memory, last),
    });
    const before = await say("하나");
    const r = await say("20일선만 추가해줘");
    expect(r.calls).toEqual([{ symbols: ["AAPL"], chart: "line", range: "6mo", indicators: ["sma20"] }]);
    const [old, spec] = [before, r].map((x) => FinanceChartSpec.parse(JSON.parse(stored(x.charts[0]!))));
    expect([spec!.labels, spec!.series]).toEqual([old!.labels, old!.series]);
  });

  it("C8: several symbols without a kind are kept as the server's comparison: RSI, then MACD, is added to the whole of it, an average is not", async () => {
    const { say, stored } = await talk({
      script: (input, memory, last) =>
        input.text === "여러"
          ? [{ call: "finance_chart", input: { symbols: ["AAPL", "NVDA"], range: "1mo" } }]
          : defaultScript(input, memory, last),
    });
    const before = await say("여러");
    expect(before.charts).toHaveLength(1);
    const content = stored(before.charts[0]!);
    const r = await say("RSI도 추가해줘");
    expect(r.calls).toEqual([
      { symbols: ["AAPL", "NVDA"], chart: "compare", range: "1mo", indicators: ["rsi14"] },
    ]);
    expect([r.pairs, r.charts.length]).toEqual([1, 1]);
    const [old, spec] = [content, stored(r.charts[0]!)].map((x) => FinanceChartSpec.parse(JSON.parse(x)));
    expect([spec!.labels, spec!.series]).toEqual([old!.labels, old!.series]);
    expect(spec!.panes![0]!.series.map((s) => s.name)).toEqual(["AAPL", "NVDA"]);
    const made = stored(r.charts[0]!);
    const more = await say("MACD도 추가해줘");
    expect(more.calls).toEqual([
      { symbols: ["AAPL", "NVDA"], chart: "compare", range: "1mo", indicators: ["rsi14", "macd"] },
    ]);
    expect([more.pairs, more.charts.length]).toEqual([1, 1]);
    const both = FinanceChartSpec.parse(JSON.parse(stored(more.charts[0]!)));
    expect([both.labels, both.series, both.panes![0]]).toEqual([spec!.labels, spec!.series, spec!.panes![0]]);
    expect(both.panes!.slice(1).map((p) => p.kind === "macd" && p.symbol)).toEqual(["AAPL", "NVDA"]);
    expect([stored(before.charts[0]!), stored(r.charts[0]!)]).toEqual([content, made]);
    const no = await say("20일선만 추가해줘");
    expect([no.calls, no.text]).toEqual([[], ASK]);
  });

  const LAST = { symbols: ["AAPL"], chart: "candle", range: "3mo", indicators: ["rsi14"] } as const;
  const said = (text: string, last: object | undefined) => {
    const steps = defaultScript({ text } as Parameters<FakeScript>[0], [], last as Parameters<FakeScript>[2]);
    const calls = steps.flatMap((s) => ("call" in s ? [s.input] : []));
    return calls.length ? calls : steps.flatMap((s) => ("text" in s ? [s.text] : [])).join("");
  };
  const AVERAGES = ["sma20", "sma50", "sma200"];
  const ALL = [...AVERAGES, "bollinger", "rsi14", "macd"];
  const chart = (kind: string, range: string, ...indicators: string[]) => ({
    symbols: ["AAPL"],
    chart: kind,
    range,
    ...(indicators.length ? { indicators } : {}),
  });

  it.each<[string, string[]]>([
    ["20일선도 추가해줘", ["sma20"]],
    ["20일선만 추가해 주세요.", ["sma20"]],
    ["이동평균도 추가해줘", AVERAGES],
    ["RSI(14)랑 50일 이동평균 추가해줘", ["sma50"]],
    ["앞 차트에 20일선이랑 200일선도 추가해줘", ["sma20", "sma200"]],
    ["앞 AAPL 차트에 20일선도 추가해줘", ["sma20"]],
    ["AAPL 차트에 20일선도 추가해줘", ["sma20"]],
    ["MACD도 추가해줘", ["macd"]],
    ["앞 차트에 MACD랑 20일선도 추가해줘", ["macd", "sma20"]],
    ["볼린저도 추가해줘", ["bollinger"]],
    ["볼린저 밴드랑 20일선도 추가해줘", ["bollinger", "sma20"]],
    ["지표 모두 추가해줘", [...AVERAGES, "bollinger", "macd"]],
    ["보조 지표도 추가해줘", [...AVERAGES, "bollinger", "macd"]],
  ])("the shape that adds: %s", (text, more) => {
    expect(said(text, LAST)).toEqual([{ ...LAST, indicators: ["rsi14", ...more] }]);
    expect(said(text, { ...LAST, currency: "KRW" })).toEqual([
      { ...LAST, currency: "KRW", indicators: ["rsi14", ...more] },
    ]);
    expect(said(text, undefined)).toBe(ASK);
    expect(said(text, { ...LAST, symbols: ["AAPL", "NVDA"], chart: "line" })).toBe(ASK);
    // To a comparison only what it can have: every one of them is RSI and MACD there, and an average named is not left
    // out without a word.
    const compared = { ...LAST, symbols: ["AAPL", "NVDA"], chart: "compare" };
    expect(said(text, compared)).toEqual(
      /^MACD도|지표 모두|보조 지표/.test(text) ? [{ ...compared, indicators: ["rsi14", "macd"] }] : ASK,
    );
  });

  const COMPARED = { symbols: ["AAPL", "005930"], chart: "compare", range: "1y", currency: "USD" };
  it.each<[string, string[]]>([
    ["RSI도 추가해줘", ["rsi14"]],
    ["RSI(14) 추가해줘", ["rsi14"]],
    ["앞 차트에 RSI도 추가해줘", ["rsi14"]],
    ["MACD도 추가해줘", ["macd"]],
    ["RSI랑 MACD도 추가해줘", ["rsi14", "macd"]],
    ["지표 모두 추가해줘", ["rsi14", "macd"]],
    ["보조 지표도 추가해줘", ["rsi14", "macd"]],
    ["지표 모두랑 RSI 추가해줘", ["rsi14", "macd"]],
  ])("C8, C10: added to a comparison, the whole of it, with RSI and MACD only: %s", (text, indicators) => {
    expect(said(text, COMPARED)).toEqual([{ ...COMPARED, indicators }]);
  });
  it.each([
    "MACD랑 20일선도 추가해줘",
    "볼린저도 추가해줘",
    "지표 모두랑 20일선도 추가해줘",
    "이동평균도 추가해줘",
    // One of its symbols alone, the first or another: a chart of that one, or the comparison? It asks.
    "앞 AAPL 차트에 RSI도 추가해줘",
    "앞 AAPL 차트에 MACD도 추가해줘",
    "AAPL 차트에 지표 모두 추가해줘",
    "앞 005930 차트에 RSI도 추가해줘",
  ])("C8, C10: asked about after a comparison, not drawn without a word: %s", (text) => {
    expect(said(text, COMPARED)).toBe(ASK);
  });

  it.each<[string, object]>([
    ["AAPL 차트", chart("line", "6mo")],
    ["AAPL 1년 RSI 차트", chart("line", "1y", "rsi14")],
    ["AAPL 가격 차트 1개월", chart("line", "1mo")],
    ["AAPL 3개월 RSI 봉 차트 원화 기준", { ...chart("candle", "3mo", "rsi14"), currency: "KRW" }],
    ["AAPL 봉 차트에 이동평균과 RSI", chart("candle", "6mo", ...AVERAGES, "rsi14")],
    ["AAPL 20일선, 200일 이동평균 차트에 RSI(14)", chart("line", "6mo", "sma20", "sma200", "rsi14")],
    ["AAPL 6개월 MACD 차트", chart("line", "6mo", "macd")],
    ["AAPL 3개월 RSI와 MACD 봉 차트", chart("candle", "3mo", "rsi14", "macd")],
    ["AAPL 볼린저 차트", chart("line", "6mo", "bollinger")],
    ["AAPL 3개월 봉 차트에 볼린저 밴드와 RSI", chart("candle", "3mo", "bollinger", "rsi14")],
    ["AAPL 지표 모두 차트", chart("line", "6mo", ...ALL)],
    ["AAPL 1년 보조 지표 봉 차트", chart("candle", "1y", ...ALL)],
    ["AAPL 1년 봉 차트에 지표 모두", chart("candle", "1y", ...ALL)],
    ["AAPL,NVDA 차트", { symbols: ["AAPL", "NVDA"], chart: "compare", range: "6mo" }],
    // A comparison (C17): RSI and MACD, and every one it can have is the two.
    ...(
      [
        ["AAPL, NVDA 3개월 RSI 비교 차트", "3mo", "rsi14"],
        ["AAPL, NVDA 차트에 RSI(14)", "6mo", "rsi14"],
        ["AAPL, NVDA 3개월 MACD 비교 차트", "3mo", "macd"],
        ["AAPL, NVDA 3개월 RSI와 MACD 비교 차트", "3mo", "rsi14", "macd"],
        ["AAPL, NVDA 1년 지표 모두 비교 차트", "1y", "rsi14", "macd"],
        ["AAPL, NVDA 1년 비교 차트에 보조 지표", "1y", "rsi14", "macd"],
      ] as const
    ).map(([text, range, ...indicators]): [string, object] => [
      text,
      { symbols: ["AAPL", "NVDA"], chart: "compare", range, indicators },
    ]),
    ["AAPL 재무 차트", { symbols: ["AAPL"], chart: "financials" }],
    // A ticker that only begins like an indicator's name is a stock.
    ["RSIX 차트", { ...chart("line", "6mo"), symbols: ["RSIX"] }],
    ["MACDX 3개월 차트", { ...chart("line", "3mo"), symbols: ["MACDX"] }],
  ])("the shape of a new chart: %s", (text, input) => {
    expect(said(text, LAST)).toEqual([input]); // nothing of the last chart is taken over
  });

  it.each([
    // Adding, with more than the shape has: another range, kind, basis or symbol, or a word it does not know.
    "1년으로 바꿔서 20일선도 추가해줘",
    "3개월로 바꿔서 50일 이동평균 추가해줘",
    "12개월 20일선도 추가해줘",
    "봉 차트에 20일선도 추가해줘",
    "달러 기준 200일선도 추가해줘",
    "NVDA 차트에 20일선도 추가해줘",
    "NVDA 20일선도 추가해줘",
    "AAPL 1년으로 바꿔서 20일선도 추가해줘",
    "삼성전자에도 20일선 추가해줘",
    "RSI 빼고 20일선만 추가해줘",
    // Every indicator with its own days: one that is not drawn is enough.
    "RSI(20)도 추가해줘",
    "RSI(20)와 50일선 추가해줘",
    "50일선이랑 RSI(20) 추가해줘",
    "RSI(14)랑 60일선 추가해줘",
    "20일선이랑 60일선도 추가해줘",
    "20주 이동평균도 추가해줘",
    "앞 차트에 60일선도 추가해줘",
    "MACD(5, 35, 5)도 추가해줘",
    "볼린저(10, 2σ)도 추가해줘",
    "볼린저(20, 2σ)도 추가해줘", // its name with its numbers is no word of the two shapes, as MACD's is not
    "볼린저(20, 3σ)랑 20일선도 추가해줘",
    "60일 볼린저 밴드도 추가해줘",
    "AAPL 볼린저(20, 1σ) 차트",
    "AAPL, NVDA 3개월 볼린저 비교 차트",
    "볼린저 차트",
    "AAPL 3개월 RSI(20)와 50일선 차트",
    "AAPL 3개월 RSI 20일선 차트",
    "AAPL 3개월 5·20일선 봉 차트",
    "AAPL, NVDA 3개월 MACD와 20일선 비교 차트",
    // An indicator's word with a number is no stock, and a stock by its Korean name is asked about, not repeated.
    "RSI20 차트",
    "RSI 차트",
    "MACD9 3개월 차트",
    "삼성전자 3개월 이동평균 차트",
    "삼성전자 지표 모두 차트",
    // A new chart that no shape has, or that takes no indicator.
    "AAPL 5년 RSI 차트",
    "AAPL 1년 차트 3개월",
    "AAPL, NVDA 3개월 비교 차트에 지표 모두와 20일선",
    "AAPL, NVDA 가격 차트에 RSI",
    "AAPL, NVDA 가격 차트에 지표 모두",
    "AAPL 재무 차트에 RSI",
    "AAPL 재무 차트에 지표 모두",
  ])("any other text is asked about, not guessed at: %s", (text) => {
    for (const last of [LAST, undefined]) expect(said(text, last)).toBe(ASK);
  });

  it("a text that is not about a chart is left to the other scripts", () => {
    for (const text of [
      "우유를 장보기에 추가해줘",
      "RSI가 뭐야?",
      "MACD가 뭐야?",
      "볼린저 밴드가 뭐야?",
      "차트가 뭐야?",
    ])
      expect(said(text, LAST), text).not.toBe(ASK);
  });
});
