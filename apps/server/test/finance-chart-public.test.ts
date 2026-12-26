import { describe, expect, it } from "vitest";
import { FinanceChartSpec, type PublicLinkCheck } from "@agentlee/shared";
import { buildFinanceArtifacts, type BuiltArtifacts, type FinanceDataset } from "../src/finance/chart.js";
import { checkVersion } from "../src/public-links/check.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { knownSecrets } from "../src/secrets/known.js";
import { start } from "./helpers/finance-chart-app.js";
import { dataset, day, priceRow } from "./helpers/finance-chart-data.js";

/**
 * The check before a public link, of a finance chart and its table (#524): the numbers the server stored are no
 * coordinates; every text, and every version without the server's record, is counted as before.
 */

const PLACE = "37.5665, 126.9780";

/** Fixed closes around `at`, with four decimals, and every line over the price. */
const priced = (at: number): FinanceDataset => ({
  kind: "candle",
  indicators: ["bollinger", "sma20", "macd"],
  range: "6mo",
  currency: undefined,
  fx: undefined,
  symbols: [
    {
      symbol: "TEST",
      market: "US",
      currency: "USD",
      rows: Array.from({ length: 120 }, (_, i) =>
        priceRow(day(i), Number((at + Math.sin(i) / 3).toFixed(4))),
      ),
      earlier: [],
    },
  ],
});
const macd = () => dataset({ symbols: ["AAPL"], chart: "candle", range: "6mo", indicators: ["macd"] });

async function setup() {
  const { app, f, headers } = await start(new RuntimeRegistry());
  const store = app.artifacts!;
  const owner = f.users.owner.id;
  const conversationId = app.conversations!.create(owner).id;
  const scope = (runId: string) => ({ userId: owner, conversationId, runId });
  /** Stored as `finance_chart` stores it: the two versions and their record. */
  const stored = (b: BuiltArtifacts, runId = "run-1") => {
    const s = store.createFinanceSet(
      scope(runId),
      { title: b.table.title, table: b.table.data },
      { title: b.chart.title, chart: b.chart.spec },
      true,
    );
    return { chart: s.chart.artifact.id, table: s.table.artifact.id };
  };
  const asked = async (id: string, version = 1) => {
    const res = await app.inject({
      url: `/api/artifacts/${id}/public-links/check?version=${version}`,
      headers: { host: "localhost:3000", cookie: f.cookies.owner },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as PublicLinkCheck;
  };
  const link = (id: string, version = 1) =>
    app.inject({
      method: "POST",
      url: `/api/artifacts/${id}/public-links`,
      headers: headers(f.cookies.owner),
      payload: { version, expiresInDays: 7 },
    });
  /** The same version counted without the record: what the check found before #524. */
  const whole = (id: string, version = 1) => {
    const v = store.version(id, version)!;
    return checkVersion({ version, title: v.title, content: v.content, kind: store.get(id)!.kind });
  };
  return { store, scope, conversationId, owner, stored, asked, link, whole };
}

describe("a finance chart's numbers are no coordinates (#524)", { timeout: 20_000 }, () => {
  it("C1, C6: one symbol, a comparison, both bases and low prices — none in the chart nor in the table, asked and when the link is made", async () => {
    const { stored, asked, link, whole } = await setup();
    const sets: [string, FinanceDataset][] = [
      ["one symbol", await macd()],
      [
        "in KRW",
        await dataset({
          symbols: ["AAPL"],
          chart: "candle",
          range: "6mo",
          currency: "KRW",
          indicators: ["macd"],
        }),
      ],
      [
        "a comparison",
        await dataset({ symbols: ["AAPL", "MSFT"], chart: "compare", range: "6mo", indicators: ["macd"] }),
      ],
      ["prices near 45", priced(45)],
      ["prices near 8", priced(8)],
    ];
    for (const [i, [name, ds]] of sets.entries()) {
      const ids = stored(buildFinanceArtifacts(ds), `run-${i}`);
      for (const [kind, id] of Object.entries(ids)) {
        expect(whole(id).coordinates, `${name}, ${kind}: without the record`).toBeGreaterThan(0);
        const found = await asked(id);
        expect(found, `${name}, ${kind}`).not.toHaveProperty("coordinates");
        const made = await link(id);
        expect(made.statusCode, made.body).toBe(201);
        expect((made.json() as { check: unknown }).check).toEqual(found);
      }
    }
  });

  it("C2: a title with a coordinate is counted, where it is stored and in the chart", async () => {
    const { stored, asked } = await setup();
    const ids = stored(buildFinanceArtifacts(await macd(), `가격 ${PLACE}`));
    expect((await asked(ids.chart)).coordinates).toBe(2);
    expect(await asked(ids.table)).not.toHaveProperty("coordinates");
  });

  it("C2: every other text of the chart and the table is counted, and a labelled pair no more often than before", async () => {
    const { chart, table } = buildFinanceArtifacts(await macd());
    const count = (kind: "chart" | "table", data: unknown) =>
      checkVersion({ version: 1, title: "t", content: JSON.stringify(data), kind, finance: true })
        .coordinates;
    const { spec } = chart;
    expect(count("chart", spec)).toBeUndefined();
    expect(count("chart", { ...spec, series: [{ ...spec.series[0]!, name: PLACE }] })).toBe(1);
    expect(count("chart", { ...spec, sources: [PLACE] })).toBe(1);
    expect(count("chart", { ...spec, notes: [PLACE, `lat: 37.5665, lng: 126.9780`] })).toBe(2);
    const { columns, rows } = table.data;
    expect(count("table", { columns, rows })).toBeUndefined();
    expect(count("table", { columns, rows: [[PLACE, ...rows[0]!.slice(1)], ...rows.slice(1)] })).toBe(1);
    expect(count("table", { columns: [PLACE, ...columns.slice(1)], rows })).toBe(1);
    // Two labelled texts with a number between them are no pair, with the numbers or without.
    const apart = { columns: ["a", "b", "c"], rows: [["lat: 37.5665", 1, "lng: 126.9780"]] };
    expect(
      checkVersion({ version: 1, title: "t", content: JSON.stringify(apart) }).coordinates,
    ).toBeUndefined();
    expect(count("table", apart)).toBeUndefined();
  });

  it("C3: a version a model wrote, the same content without the record and a copy are counted as before", async () => {
    const { store, scope, conversationId, owner, stored, asked, whole } = await setup();
    const built = buildFinanceArtifacts(await macd());
    const { chart, table } = stored(built);
    const same = async (id: string, version = 1) => {
      const found = await asked(id, version);
      expect(found).toEqual(whole(id, version));
      expect(found.coordinates).toBeGreaterThan(0);
      return found.coordinates!;
    };
    // Changed by a later run, and in the run that stored the chart.
    const plain = {
      type: "line" as const,
      labels: ["a", "b"],
      series: [{ name: "x", values: [37.5665, 126.978] }],
    };
    const places = { ...plain, series: [{ name: "x", values: [37.5665, 126.9781] }] };
    store.update(scope("run-2"), chart, { chart: places });
    expect(await same(chart, 2)).toBe(1);
    store.update(scope("run-1"), chart, { title: "곳", chart: places });
    expect(await same(chart, 3)).toBe(1);
    store.update(scope("run-1"), table, { table: { columns: ["a", "b"], rows: [[37.5665, 126.9781]] } });
    expect(await same(table, 2)).toBe(1);
    // The versions the server stored are still its own.
    expect(await asked(chart, 1)).not.toHaveProperty("coordinates");
    expect(await asked(table, 1)).not.toHaveProperty("coordinates");

    // The same content, title and kind, in the same run: no record of it.
    const twin = store.create(
      scope("run-1"),
      { kind: "chart", title: built.chart.title, chart: built.chart.spec },
      FinanceChartSpec,
    ).artifact.id;
    expect(store.version(twin, 1)!.content).toBe(store.version(chart, 1)!.content);
    await same(twin);
    const v = store.version(table, 1)!;
    const copy = store.copyInto({ userId: owner, conversationId }, { kind: "table" }, [
      { title: v.title, language: null, content: v.content },
    ]);
    await same(copy.id);
  });

  it("C4: a revert follows the version it copied, through more than one revert", async () => {
    const { store, scope, stored, asked, whole } = await setup();
    const { chart } = stored(buildFinanceArtifacts(await macd()));
    const places = {
      type: "line" as const,
      labels: ["a", "b"],
      series: [{ name: "x", values: [37.5665, 126.9781] }],
    };
    store.update(scope("run-1"), chart, { chart: places }); // 2: a model's
    const back = (to: number) => store.revert(chart, to).version.version;
    const third = back(1);
    expect(await asked(chart, third)).not.toHaveProperty("coordinates");
    expect(whole(chart, third).coordinates).toBeGreaterThan(0);
    const fourth = back(2);
    expect((await asked(chart, fourth)).coordinates).toBe(1);
    const fifth = back(third);
    expect(store.version(chart, fifth)!.revertedFrom).toBe(third);
    expect(await asked(chart, fifth)).not.toHaveProperty("coordinates");
    expect((await asked(chart, back(fourth))).coordinates).toBe(1);
  });

  it("C5: everything but the coordinates is the same with the record and without; unreadable content is read whole", () => {
    const secret = "8273645190.5";
    // The numbers alone hold a phone number's digits and the secret: the other checks still read them.
    const data = {
      columns: ["글", "값", "값"],
      rows: [
        ["someone@example.com 010-1234-5678", 0.01012345678, Number(secret)],
        ["합성대로 110 https://example.org/a", 37.5665, 126.9781],
        ["https://maps.google.com/maps?q=1", 37.5665, 126.9781],
      ],
    };
    const v = { version: 1, title: "표", content: JSON.stringify(data), kind: "table" as const };
    knownSecrets.add(secret);
    try {
      const { coordinates, ...before } = checkVersion(v);
      expect(coordinates).toBe(2);
      expect(before).toMatchObject({ secret: true, emails: 1, phones: 2, addresses: 1, mapLinks: 1 });
      expect(before.externalHosts).toHaveLength(2);
      expect(checkVersion({ ...v, finance: true })).toEqual(before);
      expect(checkVersion({ ...v, finance: false })).toEqual({ ...before, coordinates });
    } finally {
      knownSecrets.remove(secret);
    }
    const broken = { ...v, content: `${v.content.slice(0, -1)} [숨김]` };
    expect(checkVersion({ ...broken, finance: true })).toEqual(checkVersion(broken));
    expect(checkVersion({ ...broken, finance: true }).coordinates).toBe(2);
  });

  it("C6: a secret registered after the check refuses the link, as before", async () => {
    const { store, stored, asked, link } = await setup();
    const { chart } = stored(buildFinanceArtifacts(await macd(), "합성 비밀 차트 이름"));
    expect(await asked(chart)).toMatchObject({ secret: false });
    const secret = "합성 비밀 차트 이름";
    knownSecrets.add(secret);
    try {
      const made = await link(chart);
      expect(made.statusCode, made.body).toBe(422);
      expect(made.json()).toMatchObject({ error: "public_link_secret" });
      expect(store.version(chart, 1)!.title).not.toContain(secret);
    } finally {
      knownSecrets.remove(secret);
    }
  });
});
