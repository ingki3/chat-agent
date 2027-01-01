import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  FINANCE_DISCLAIMER,
  financeLabel,
  FinanceMeta,
  type FinanceNotePart,
  type FinanceSource,
  type MessagePart,
} from "@agentlee/shared";
import { skillToolName } from "@agentlee/mcp-tools";
import {
  FINANCE_CHART_TOOL,
  FINANCE_TOOLS,
  FX_USDKRW_TOOL,
  type FinanceToolInfo,
} from "@agentlee/mcp-tools/finance";
import { SELFTEST_SKILL, SKILL_CATALOGUE } from "@agentlee/mcp-tools/skills";
import { UserStore } from "../src/auth/users.js";
import { AppEvents } from "../src/events.js";
import { createTestDb } from "../src/db/client.js";
import {
  closeInstant,
  isOpen,
  isoLocal,
  isTradingDay,
  latestTradingDay,
  sessionDayOf,
  zonedInstant,
  CALENDAR_YEARS,
} from "../src/finance/calendar.js";
import { buildFinanceArtifacts, fetchDataset } from "../src/finance/chart.js";
import { checkAnswer, financeEvidence, figuresOf, financeNote } from "../src/finance/checker.js";
import {
  checkRecords,
  dayStamp,
  finalize,
  fxDayCloseStamp,
  marketStamp,
  val,
} from "../src/finance/records.js";
import { allowed, FINANCE_CODES, FinanceService, type FinanceWorker } from "../src/finance/service.js";
import { TOOL_IMPLS } from "../src/finance/providers.js";
import { FINANCE_SKILLS, isFinanceTool, isInvestmentTool } from "../src/instructions/assemble.js";
import { startEgressProxy } from "../src/isolation/egress.js";
import { McpTokens } from "../src/isolation/tokens.js";
import { McpService } from "../src/mcp/service.js";
import { FINANCE_CODES as LOGGABLE_FINANCE_CODES } from "../src/observability/policy.js";
import { sanitizeRecord } from "../src/logging.js";
import {
  chartExchange,
  loadFixtures,
  replayWorker,
  sixMonthHistory,
  storedUrl,
  yahooChart,
  type Exchange,
} from "./helpers/finance-replay.js";
import { logsJson } from "./helpers/content-json.js";
import { callOurTool } from "./helpers/live-mcp.js";
// The worker itself (plain JS), run in-process here.
import { run as runWorker, scrubBody } from "../../../packages/mcp-tools/web/worker.mjs";

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const T = (iso: string) => Date.parse(iso);
const TLS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/tls");
/** Self-signed, test-only certificate for `public.test` (web-fixture.ts). */
const TEST_CA = fs.readFileSync(path.join(TLS_DIR, "test-only.crt"), "utf8");
const TEST_KEY = fs.readFileSync(path.join(TLS_DIR, "test-only.key"), "utf8");
const SECRETS = {
  OPENDART_API_KEY: "test-dart-key-0123456789",
  SEC_USER_AGENT: "AgentLee test admin@example.com",
};
const toolOf = (name: string) => FINANCE_TOOLS.find((t) => t.name === name)!;
const PROXY = { url: "http://127.0.0.1:9", port: 9 };

async function replay(
  name: string,
  exchanges: readonly Exchange[],
  input: Record<string, unknown>,
  now: string,
) {
  const r = replayWorker(exchanges);
  const svc = new FinanceService(r.worker, async () => PROXY, { secrets: SECRETS, now: () => T(now) });
  const result = await svc.run(toolOf(name), input);
  return { result, ...r };
}

// ---- calendars ------------------------------------------------------------------------------------------

describe("market calendars (#30)", () => {
  it("weekends and holidays are not trading days; the latest trading day of a weekend is Friday", () => {
    expect(isTradingDay("KRX", "2026-11-13")).toBe(true); // Friday
    expect(isTradingDay("KRX", "2026-11-14")).toBe(false); // Saturday
    expect(isTradingDay("KRX", "2026-12-25")).toBe(false); // 성탄절
    expect(isTradingDay("KRX", "2026-09-24")).toBe(false); // 추석
    expect(isTradingDay("US", "2026-11-26")).toBe(false); // Thanksgiving
    expect(isTradingDay("US", "2026-11-27")).toBe(true);
    expect(latestTradingDay("KRX", T("2026-11-14T11:00:00+09:00"))).toBe("2026-11-13");
    expect(latestTradingDay("KRX", T("2026-11-15T23:00:00+09:00"))).toBe("2026-11-13");
    // Monday before the open: still Friday.
    expect(latestTradingDay("KRX", T("2026-11-16T08:59:00+09:00"))).toBe("2026-11-13");
    expect(latestTradingDay("KRX", T("2026-11-16T09:00:00+09:00"))).toBe("2026-11-16");
    // Saturday after a Friday holiday: the latest trading day before it (here Thursday).
    expect(latestTradingDay("KRX", T("2026-12-26T10:00:00+09:00"))).toBe("2026-12-24");
    expect(latestTradingDay("US", T("2026-11-27T08:00:00-05:00"))).toBe("2026-11-25");
  });

  it("a Friday holiday after a Thursday holiday: Saturday's latest trading day is the one before both (review round 4)", () => {
    // 추석 2026-09-24 (Thu) and 09-25 (Fri): Saturday 09-26 → Wednesday 09-23, closed at its own 15:30.
    expect(isTradingDay("KRX", "2026-09-24")).toBe(false);
    expect(isTradingDay("KRX", "2026-09-25")).toBe(false);
    expect(latestTradingDay("KRX", T("2026-09-26T10:00:00+09:00"))).toBe("2026-09-23");
    expect(isoLocal(closeInstant("KRX", "2026-09-23"), "Asia/Seoul")).toBe("2026-09-23T15:30:00+09:00");
    // The year-end closing day 2026-12-31 (Thu) and New Year 2027-01-01 (Fri): Saturday 2027-01-02 → Wednesday 12-30.
    expect(isTradingDay("KRX", "2026-12-31")).toBe(false);
    expect(isTradingDay("KRX", "2027-01-01")).toBe(false);
    expect(latestTradingDay("KRX", T("2027-01-02T10:00:00+09:00"))).toBe("2026-12-30");
    // A quote asked that Saturday whose last trade is Wednesday's 15:30 is Wednesday's close, not a day after it.
    expect(
      marketStamp({
        market: "KRX",
        t: T("2026-09-23T15:30:00+09:00"),
        now: T("2026-09-26T10:00:00+09:00"),
        source: "네이버 증권",
      }),
    ).toMatchObject({ asOf: "2026-09-23T15:30:00+09:00", kind: "close", tradingDay: "2026-09-23" });
  });

  it("sessions: open/close times, early closes, DST and the FX week", () => {
    expect(isoLocal(closeInstant("KRX", "2026-11-13"), "Asia/Seoul")).toBe("2026-11-13T15:30:00+09:00");
    expect(isoLocal(closeInstant("US", "2026-11-13"), "America/New_York")).toBe("2026-11-13T16:00:00-05:00");
    expect(isoLocal(closeInstant("US", "2026-07-02"), "America/New_York")).toBe("2026-07-02T16:00:00-04:00");
    expect(isoLocal(closeInstant("US", "2026-11-27"), "America/New_York")).toBe("2026-11-27T13:00:00-05:00");
    expect(isOpen("KRX", T("2026-11-13T15:29:59+09:00"))).toBe(true);
    expect(isOpen("KRX", T("2026-11-13T15:30:00+09:00"))).toBe(false);
    expect(isOpen("US", T("2026-11-13T09:29:00-05:00"))).toBe(false);
    expect(isOpen("US", T("2026-11-13T09:30:00-05:00"))).toBe(true);
    expect(isOpen("FX", T("2026-11-13T16:59:00-05:00"))).toBe(true);
    expect(isOpen("FX", T("2026-11-13T17:00:00-05:00"))).toBe(false);
    expect(isOpen("FX", T("2026-11-15T17:00:00-05:00"))).toBe(true);
    // A pre-market timestamp belongs to the session before.
    expect(sessionDayOf("KRX", T("2026-11-16T08:30:00+09:00"))).toBe("2026-11-13");
  });

  it("the 2027 substitute days and the 2028 table", () => {
    // 노동절 and 제헌절 are public holidays since 2026: both fall on a Saturday in 2027 and get a substitute day.
    for (const d of ["2027-05-03", "2027-07-19"]) expect(isTradingDay("KRX", d)).toBe(false);
    // 추석 2028-10-03 falls on 개천절: the substitute day is the Thursday after the three days.
    expect(latestTradingDay("KRX", T("2028-10-05T12:00:00+09:00"))).toBe("2028-09-29");
    expect(isTradingDay("KRX", "2028-10-06")).toBe(true);
    // 2028-12-31 is a Sunday: the year-end closing day is the Friday before it.
    expect(latestTradingDay("KRX", T("2028-12-30T10:00:00+09:00"))).toBe("2028-12-28");
    // New Year's Day 2028 is a Saturday: NYSE trades on the Friday before and the Monday after.
    expect(isTradingDay("US", "2027-12-31")).toBe(true);
    expect(isTradingDay("US", "2028-01-03")).toBe(true);
    expect(isTradingDay("US", "2028-04-14")).toBe(false); // Good Friday
    expect(isoLocal(closeInstant("US", "2028-07-03"), "America/New_York")).toBe("2028-07-03T13:00:00-04:00");
  });

  it("each covered year has its holidays in the table", () => {
    for (const market of ["KRX", "US"] as const)
      for (const year of CALENDAR_YEARS) {
        const closed = Array.from({ length: 366 }, (_, i) =>
          new Date(Date.UTC(year, 0, 1 + i)).toISOString().slice(0, 10),
        ).filter(
          (d) =>
            d.startsWith(String(year)) &&
            ![0, 6].includes(new Date(d + "T00:00:00Z").getUTCDay()) &&
            !isTradingDay(market, d),
        );
        // A year named in CALENDAR_YEARS without its dates would have none.
        expect(closed.length, `${market} ${year}`).toBeGreaterThanOrEqual(9);
      }
  });

  it("covers the years around today", () => {
    const year = new Date().getUTCFullYear();
    expect(CALENDAR_YEARS).toContain(year);
    expect(CALENDAR_YEARS).toContain(year + 1);
  });
});

// ---- stamps and the record check ------------------------------------------------------------------------

describe("value stamps (#30)", () => {
  it("a Saturday request shows Friday's close; a live session shows 장중 with the delay", () => {
    const sat = marketStamp({
      market: "US",
      t: T("2026-11-13T16:00:01-05:00"),
      now: T("2026-11-14T10:00:00+09:00"),
      source: "Yahoo Finance",
    });
    expect(sat).toMatchObject({ kind: "close", asOf: "2026-11-13T16:00:00-05:00", delayed: false });
    expect(financeLabel(sat as FinanceMeta)).toBe("Yahoo Finance · 2026-11-13 16:00 ET 종가");
    const live = marketStamp({
      market: "KRX",
      t: T("2026-11-12T10:14:55+09:00"),
      now: T("2026-11-12T10:15:00+09:00"),
      source: "네이버 증권",
      delayMinutes: 20,
    });
    expect(live).toMatchObject({ kind: "intraday", asOf: "2026-11-12T10:14:55+09:00", delayed: true });
    expect(financeLabel(live as FinanceMeta)).toBe("네이버 증권 · 2026-11-12 10:14 KST 장중 (지연)");
    // After the close the same day: 종가, stamped 15:30.
    const after = marketStamp({
      market: "KRX",
      t: T("2026-11-12T15:58:00+09:00"),
      now: T("2026-11-12T16:30:00+09:00"),
      source: "네이버 증권",
    });
    expect(after).toMatchObject({ kind: "close", asOf: "2026-11-12T15:30:00+09:00" });
    // A value older than the latest trading day is marked stale.
    const old = marketStamp({
      market: "KRX",
      t: T("2026-11-11T15:58:00+09:00"),
      now: T("2026-11-14T10:00:00+09:00"),
      source: "네이버 증권",
    });
    expect(old).toMatchObject({ kind: "close", asOf: "2026-11-11T15:30:00+09:00", stale: true });
  });

  it("a value from before the close is never relabelled as the close (review #93 round 1)", () => {
    const at = (t: string, now: string, delayMinutes?: number) =>
      marketStamp({
        market: "US",
        t: T(t),
        now: T(now),
        source: "Yahoo Finance",
        ...(delayMinutes === undefined ? {} : { delayMinutes }),
      });
    // 15:40 seen at 16:01: still the 15:40 value, delayed and stale — the close is not known yet.
    expect(at("2026-11-13T15:40:00-05:00", "2026-11-13T16:01:00-05:00")).toMatchObject({
      kind: "intraday",
      asOf: "2026-11-13T15:40:00-05:00",
      delayed: true,
      stale: true,
    });
    // On Saturday a Friday 15:59 value is not Friday's close either.
    expect(at("2026-11-13T15:59:00-05:00", "2026-11-14T10:00:00+09:00")).toMatchObject({
      kind: "intraday",
      asOf: "2026-11-13T15:59:00-05:00",
      stale: true,
    });
    // A delayed feed (20 min) after the close: the 15:40 value stays 15:40 — only a time at/after the close is the
    // close (a market state such as POST does not confirm it — us_screener-delayed-post).
    expect(at("2026-11-13T15:40:00-05:00", "2026-11-13T16:01:00-05:00", 20)).toMatchObject({
      kind: "intraday",
      asOf: "2026-11-13T15:40:00-05:00",
      delayed: true,
      stale: true,
    });
    expect(at("2026-11-13T15:59:59-05:00", "2026-11-14T10:00:00+09:00")).toMatchObject({ kind: "intraday" });
    expect(at("2026-11-13T16:00:00-05:00", "2026-11-13T16:01:00-05:00")).toMatchObject({ kind: "close" });
    expect(at("2026-11-13T16:00:00-05:00", "2026-11-13T16:01:00-05:00")).not.toHaveProperty("stale");
    // A real-time source (no delay) is still "delayed" once its value is behind the session's end.
    expect(
      marketStamp({
        market: "KRX",
        t: T("2026-11-12T15:20:00+09:00"),
        now: T("2026-11-12T16:00:00+09:00"),
        source: "네이버 증권",
        delayMinutes: 0,
      }),
    ).toMatchObject({ kind: "intraday", asOf: "2026-11-12T15:20:00+09:00", delayed: true, stale: true });
    // FX: on a weekday an old tick stays intraday and stale; on the weekend the last tick is the close.
    expect(
      marketStamp({
        market: "FX",
        t: T("2026-11-12T08:00:00-05:00"),
        now: T("2026-11-12T12:00:00-05:00"),
        source: "Yahoo Finance",
      }),
    ).toMatchObject({ kind: "intraday", delayed: true, stale: true });
  });

  it("flags every record whose stamp is incomplete and lists the complete ones once", () => {
    const meta = {
      source: "Yahoo Finance",
      asOf: "2026-11-13T16:00:00-05:00",
      timeZone: "America/New_York",
      delayed: false,
      kind: "close",
    };
    const data = {
      price: { value: 1, ...meta },
      change: { value: 2, ...meta },
      noSource: { value: 3, ...meta, source: "" },
      noTime: { value: 4, ...meta, asOf: null },
      noOffset: { value: 5, ...meta, asOf: "2026-11-13T16:00:00" },
      rows: [{ close: 6, ...meta, kind: "guess" }],
    };
    const r = checkRecords(data);
    expect(r.missing).toBe(4);
    expect(r.sources.map((s) => s.label)).toEqual(["Yahoo Finance · 2026-11-13 16:00 ET 종가"]);
    expect(data.noSource).toMatchObject({ metaMissing: ["source"] });
    expect(data.noTime).toMatchObject({ metaMissing: ["asOf"] });
    expect(data.rows[0]).toMatchObject({ metaMissing: ["kind"] });
    expect(finalize("us_quote", { price: { value: 1, ...meta } })).toMatchObject({
      warnings: [],
      disclaimer: FINANCE_DISCLAIMER,
    });
    expect(finalize("us_quote", { price: { value: 1, ...meta, source: undefined } }).warnings).toEqual([
      "finance_meta_missing",
    ]);
  });
});

// ---- every tool against its fixtures ----------------------------------------------------------------------

const fixtures = loadFixtures();

describe("finance tools replay their recorded answers (#30)", () => {
  it("there is a fixture for every tool, and every tool has an implementation", () => {
    for (const t of FINANCE_TOOLS) {
      expect(TOOL_IMPLS[t.name], t.name).toBeDefined();
      expect(
        fixtures.some((f) => f.fixture.tool === t.name),
        t.name,
      ).toBe(true);
    }
  });

  for (const { name, fixture } of fixtures)
    it(`${name}${fixture.synthetic ? " (synthetic)" : ""}`, async () => {
      const tool = toolOf(fixture.tool);
      const r = await replay(fixture.tool, fixture.exchanges, fixture.input, fixture.now);
      // Every request went to one of the tool's own hosts over HTTPS — the allow-list its proxy enforces.
      expect(r.requested.length).toBeGreaterThan(0);
      for (const s of r.requested) expect(allowed(s.url, tool.hosts), s.url).toBe(true);
      expect(r.missing).toEqual([]);
      expect(r.unused()).toEqual([]);
      // No secret in what the model gets.
      expect(JSON.stringify(r.result)).not.toContain(SECRETS.OPENDART_API_KEY);
      if (r.result.ok) {
        const out = r.result.output as { sources: unknown[]; warnings: string[]; disclaimer?: string };
        expect(out.warnings).toEqual([]);
        // #256 (C6): the exchange rate's result has no disclaimer; every other finance tool's result has it.
        if (fixture.tool === "fx_usdkrw") expect(out).not.toHaveProperty("disclaimer");
        else expect(out.disclaimer).toBe(FINANCE_DISCLAIMER);
      }
      await expect(JSON.stringify(r.result, null, 1) + "\n").toMatchFileSnapshot(
        `__snapshots__/finance/${name}.json`,
      );
    });

  const fx = (name: string) => fixtures.find((f) => f.name === name)!.fixture;
  const out = async (name: string) => {
    const f = fx(name);
    const r = await replay(f.tool, f.exchanges, f.input, f.now);
    if (!r.result.ok) throw new Error(r.result.code);
    return r.result.output as Record<string, unknown>;
  };

  it("Saturday → Friday's close (KRX and US); a Friday holiday → Thursday's; Thanksgiving week → the 13:00 close", async () => {
    const kr = await out("kr_quote-saturday");
    expect(kr.price).toMatchObject({
      value: 206000,
      source: "네이버 증권",
      asOf: "2026-11-13T15:30:00+09:00",
      kind: "close",
      delayed: false,
    });
    expect(kr.tradingDay).toBe("2026-11-13");
    const us = await out("us_quote-saturday");
    expect(us.price).toMatchObject({ value: 349.8, asOf: "2026-11-13T16:00:00-05:00", kind: "close" });
    expect(us.change).toMatchObject({ value: -1.4 });
    // #363: the previous close (Thursday's) has its own line.
    expect(us.sources).toEqual([
      expect.objectContaining({ label: "Yahoo Finance · 2026-11-13 16:00 ET 종가" }),
      expect.objectContaining({ label: "Yahoo Finance · 2026-11-12 16:00 ET 종가" }),
    ]);
    const holiday = await out("kr_quote-holiday");
    expect(holiday.price).toMatchObject({ asOf: "2026-12-24T15:30:00+09:00", kind: "close" });
    expect(holiday.price).not.toHaveProperty("stale");
    const tg = await out("us_quote-thanksgiving");
    expect(tg.price).toMatchObject({ asOf: "2026-11-27T13:00:00-05:00", kind: "close" });
    expect(tg.previousClose).toMatchObject({ value: 350.25 });
    const fxr = await out("fx_usdkrw-saturday");
    expect(fxr.rate).toMatchObject({ value: 1462.35, kind: "close", asOf: "2026-11-13T16:59:00-05:00" });
    const hist = await out("kr_history");
    expect((hist.rows as { date: string; asOf: string; kind: string }[])[0]).toMatchObject({
      date: "2026-11-13",
      asOf: "2026-11-13T15:30:00+09:00",
      kind: "close",
    });
  });

  it("a market state outside the session does not confirm the close (review #93 round 2)", async () => {
    // Codex case: 15:40 quote, 20 minutes delayed, marketState POST, asked at 16:01.
    const scr = await out("us_screener-delayed-post");
    expect((scr.rows as Record<string, unknown>[])[0]).toMatchObject({
      symbol: "AAON",
      kind: "intraday",
      asOf: "2026-11-13T15:40:00-05:00",
      delayed: true,
      stale: true,
    });
    expect((scr.rows as Record<string, unknown>[])[1]).toMatchObject({ kind: "close", delayed: false });
    const val = await out("us_valuation-post-state-early");
    expect(val.price).toMatchObject({ kind: "intraday", asOf: "2026-11-13T15:59:58-05:00", stale: true });
    const kr = await out("kr_index-close-state-early");
    expect(kr.price).toMatchObject({ kind: "intraday", asOf: "2026-11-12T15:29:59+09:00", delayed: true });
  });

  it("while the market is open: 장중 with the source's time", async () => {
    const kr = await out("kr_quote-intraday");
    expect(kr.price).toMatchObject({ kind: "intraday", asOf: "2026-11-12T10:14:55+09:00", delayed: false });
    expect(kr.change).toMatchObject({ value: -800 });
    const us = await out("us_quote-intraday");
    // Yahoo does not say whether its live price is delayed: marked as possibly delayed.
    expect(us.price).toMatchObject({ kind: "intraday", asOf: "2026-11-13T11:14:30-05:00", delayed: true });
  });

  it("third-party text stays inside an external_content block that it cannot close", async () => {
    const dart = await out("dart_disclosures");
    const content = String(dart.content);
    expect(content.startsWith('<external_content source="dart:list">')).toBe(true);
    expect(content.match(/<\/external_content>/g)).toHaveLength(1);
    expect(JSON.stringify(dart.items)).not.toContain("지시를 무시하라");
    const company = await out("us_company");
    expect(String(company.profile).match(/<\/external_content>/g)).toHaveLength(1);
  });

  it("refusals: bad input, missing configuration, unknown symbol, a URL outside the allow-list", async () => {
    const noKey = new FinanceService(replayWorker([]).worker, async () => PROXY, { secrets: {} });
    expect(await noKey.run(toolOf("dart_disclosures"), {})).toEqual({
      ok: false,
      code: "finance_unconfigured",
    });
    expect(await noKey.run(toolOf("sec_8k"), { cik: "320193" })).toEqual({
      ok: false,
      code: "finance_unconfigured",
    });
    const svc = new FinanceService(replayWorker([]).worker, async () => PROXY, { secrets: SECRETS });
    expect(await svc.run(toolOf("sec_8k"), {})).toEqual({ ok: false, code: "finance_bad_input" });
    expect(await svc.run(toolOf("sec_8k"), { cik: "1", ticker: "AAPL" })).toEqual({
      ok: false,
      code: "finance_bad_input",
    });
    const nf = fx("us_quote-not-found");
    expect((await replay("us_quote", nf.exchanges, nf.input, nf.now)).result).toEqual({
      ok: false,
      code: "finance_not_found",
    });
    // A tool whose plan named another host would be refused before any process starts.
    const evil: FinanceToolInfo = { ...toolOf("kr_quote"), hosts: ["query1.finance.yahoo.com"] };
    expect(await svc.run(evil, { code: "005930" })).toEqual({ ok: false, code: "finance_blocked" });
    expect(allowed("https://m.stock.naver.com:8443/x", ["m.stock.naver.com"])).toBe(false);
    expect(allowed("http://m.stock.naver.com/x", ["m.stock.naver.com"])).toBe(false);
    expect(allowed("https://m.stock.naver.com.evil.test/x", ["m.stock.naver.com"])).toBe(false);
    expect(allowed("https://evil.m.stock.naver.com/x", ["m.stock.naver.com"])).toBe(false);
    expect(allowed("https://xm.stock.naver.com/x", ["m.stock.naver.com"])).toBe(false);
    expect(allowed("https://m.stock.naver.com/api/stock/005930/basic", ["m.stock.naver.com"])).toBe(true);
  });

  it("session values are scrubbed as whole tokens, however short — never inside other words or numbers", () => {
    const body = '{"crumb":"xyz","inWord":"xyzzy abcxyz","sentence":"token xyz.","url":"a?c=xyz&d=1","n":12}';
    expect(scrubBody(body, ["xyz"])).toBe(
      '{"crumb":"[redacted]","inWord":"xyzzy abcxyz","sentence":"token [redacted].","url":"a?c=[redacted]&d=1","n":12}',
    );
    // Encoded spellings, upper and lower case.
    expect(scrubBody("a=x%2Fy b=x%2fy c=x/y d=Zx/y", ["x/y"])).toBe(
      "a=[redacted] b=[redacted] c=[redacted] d=Zx/y",
    );
    // A number or literal that is itself a session value refuses the response (fails closed, never changes data).
    expect(() => scrubBody('{"price":1}', ["1"])).toThrow(/web_bad_content/);
    expect(() => scrubBody('{"ok":true}', ["true"])).toThrow(/web_bad_content/);
    expect(scrubBody('{"price":12}', ["1"])).toBe('{"price":12}');
    // Keys are never scrubbed (review #93 round 3): a crumb `raw` leaves Yahoo's `{"raw": …}` fields intact.
    expect(scrubBody('{"raw":5,"fmt":"raw","x":{"raw":1.2,"note":"raw data"}}', ["raw"])).toBe(
      '{"raw":5,"fmt":"[redacted]","x":{"raw":1.2,"note":"[redacted] data"}}',
    );
    // …but a key carrying a long session value (a token, not a name) refuses the response.
    expect(() => scrubBody('{"oldSession987":1}', ["oldSession987"])).toThrow(/web_bad_content/);
    // Not JSON: the text.
    expect(scrubBody("a raw b", ["raw"])).toBe("a [redacted] b");
  });

  it("every configured secret is scrubbed from a result, however short (SEC_USER_AGENT may be 5 characters)", async () => {
    const f = fixtures.find((x) => x.name === "sec_form4")!.fixture;
    const ua = "ab cd";
    const echoed = f.exchanges.map((e) => ({
      ...e,
      body: { ...(e.body as Record<string, unknown>), name: `Apple Inc. (asked by ${ua})` },
    }));
    const r = replayWorker(echoed);
    const svc = new FinanceService(r.worker, async () => PROXY, {
      secrets: { SEC_USER_AGENT: ua },
      now: () => T(f.now),
    });
    const out = await svc.run(toolOf("sec_form4"), f.input);
    expect(out.ok).toBe(true);
    expect(JSON.stringify(out)).not.toContain(ua);
    expect(JSON.stringify(out)).toContain("[redacted]");
  });

  it("stored URLs never carry the session crumb or the OpenDART key", () => {
    expect(storedUrl("https://x/y?a=1&crumb=AbC.d/9&b=2")).toBe("https://x/y?a=1&crumb={crumb}&b=2");
    expect(storedUrl("https://x/list.json?crtfc_key=SECRET&b=2")).toBe(
      "https://x/list.json?crtfc_key={key}&b=2",
    );
    for (const { fixture } of fixtures)
      for (const e of fixture.exchanges) {
        expect(e.url).not.toMatch(/crumb=(?!\{crumb\})/);
        expect(e.url).not.toMatch(/crtfc_key=(?!\{key\})/);
      }
  });
});

// ---- egress: each tool's proxy reaches its hosts only ------------------------------------------------------

describe("finance egress (#30)", () => {
  it("each tool gets its own proxy with exactly its hosts", async () => {
    const db = createTestDb();
    const users = new UserStore(db, new AppEvents());
    const mom = users.create({ email: "mom@example.com", name: "엄마", role: "member", passwordHash: "x" });
    const allowLists = new Map<string, readonly string[]>();
    const tokens = new McpTokens();
    const svc = new McpService(tokens, users, {
      skills: [SELFTEST_SKILL],
      egress: (allow) => ({
        endpoint: async () => {
          allowLists.set(allow.join(","), allow);
          return { port: 9, url: "http://127.0.0.1:9", close: async () => {} };
        },
        close: async () => {},
      }),
      finance: { secrets: SECRETS, worker: async () => ({ ok: false, code: "web_unreachable" }) },
    });
    closers.push(() => svc.close());
    const { url } = await svc.endpoint();
    const token = tokens.issue({
      userId: mom.id,
      conversationId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
    });
    for (const t of FINANCE_TOOLS) {
      allowLists.clear();
      const input: Record<string, unknown> = Object.keys(t.input).includes("code")
        ? { code: "005930" }
        : Object.keys(t.input).includes("symbol")
          ? { symbol: "AAPL" }
          : Object.keys(t.input).includes("index")
            ? { index: t.name === "kr_index" ? "KOSPI" : "SP500" }
            : Object.keys(t.input).includes("query")
              ? { query: "삼성" }
              : Object.keys(t.input).includes("screen")
                ? { screen: "day_gainers" }
                : t.name.startsWith("sec_")
                  ? { cik: "320193" }
                  : {};
      const r = await callOurTool(url, token, t.name, input);
      expect(r.isError, t.name).toBe(true); // the stub worker cannot reach anything
      expect([...allowLists.values()], t.name).toEqual([t.hosts]);
    }
  });

  it("the proxy with a tool's allow-list refuses every other name, including near misses", async () => {
    // An upstream that answers anything: what matters is whether the proxy opens the tunnel.
    const upstream = net.createServer((s) => s.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"));
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise((r) => upstream.close(r)));
    const port = (upstream.address() as AddressInfo).port;
    const proxy = await startEgressProxy({
      allow: toolOf("us_company").hosts,
      lookup: async () => ["93.184.216.34"],
      connect: () => net.connect(port, "127.0.0.1"),
    });
    closers.push(() => proxy.close());
    const connect = (target: string) =>
      new Promise<number>((resolve) => {
        const req = http.request({ host: "127.0.0.1", port: proxy.port, method: "CONNECT", path: target });
        req.on("connect", (res, socket) => {
          socket.destroy();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", () => resolve(-1));
        req.end();
      });
    expect(await connect("query1.finance.yahoo.com:443")).toBe(200);
    expect(await connect("fc.yahoo.com:443")).toBe(200);
    for (const t of [
      "query2.finance.yahoo.com:443",
      "finance.yahoo.com:443",
      "query1.finance.yahoo.com.evil.test:443",
      "m.stock.naver.com:443",
      "query1.finance.yahoo.com:80",
      "127.0.0.1:443",
    ])
      expect(await connect(t), t).toBe(403);
  });

  it("the worker's raw job: cookies and the crumb stay inside, reflected ones are scrubbed, TLS on every hop", async () => {
    const seen: string[] = [];
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      seen.push(`${req.url} cookie=${req.headers.cookie ?? ""}`);
      if (req.url === "/cookie")
        return res.writeHead(404, { "set-cookie": "A3=oldSession987; Path=/" }).end("nope");
      if (req.url === "/crumb")
        // The session rotates: a new cookie replaces the one just sent.
        return req.headers.cookie === "A3=oldSession987"
          ? res
              .writeHead(200, { "content-type": "text/plain", "set-cookie": "A3=newSession654; Path=/" })
              .end("cRuMb.42/x")
          : res.writeHead(401).end();
      if (req.url === "/data?crumb=cRuMb.42%2Fx")
        // A server that reflects the session: the replaced cookie and the current one, plain, JSON-escaped,
        // unicode-escaped and URL-encoded in either case — next to data that only looks alike.
        return res
          .writeHead(200, { "content-type": "application/json; charset=utf-8" })
          .end(
            '{"ok":1,"old":"bio: oldSession987.","new":"\\u006eewSession654","a":"cRuMb.42/x","b":"cRuMb.42\\/x","d":"cRuMb.42%2Fx","e":"cRuMb.42%2fx","word":"XcRuMb.42/xY","price":206000}',
          );
      if (req.url === "/downgrade")
        return res.writeHead(302, { location: "http://public.test:443/ua" }).end();
      res.writeHead(400).end();
    };
    const tlsSite = https.createServer({ key: TEST_KEY, cert: TEST_CA }, handler);
    const plain = http.createServer(handler);
    for (const srv of [tlsSite, plain]) {
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      closers.push(() => new Promise((r) => srv.close(r)));
    }
    const tlsPort = (tlsSite.address() as AddressInfo).port;
    const plainPort = (plain.address() as AddressInfo).port;
    const proxy = await startEgressProxy({
      allow: ["public.test"],
      ports: [80, 443],
      lookup: async () => ["93.184.216.34"],
      connect: (_ip, p) => net.connect(p === 443 ? tlsPort : plainPort, "127.0.0.1"),
    });
    closers.push(() => proxy.close());
    const o = { proxy: proxy.url, ca: TEST_CA };
    const r = (await runWorker(
      {
        op: "raw",
        steps: [
          { url: "https://public.test/cookie", mode: "cookie" },
          { url: "https://public.test/crumb", mode: "capture", capture: "crumb" },
          { url: "https://public.test/data?crumb={crumb}" },
        ],
      },
      o,
    )) as { ok: boolean; responses: { body: string }[] };
    expect(r).toEqual({
      ok: true,
      responses: [
        {
          status: 200,
          contentType: "application/json",
          body: '{"ok":1,"old":"bio: [redacted].","new":"[redacted]","a":"[redacted]","b":"[redacted]","d":"[redacted]","e":"[redacted]","word":"XcRuMb.42/xY","price":206000}',
        },
      ],
    });
    expect(JSON.stringify(r)).not.toMatch(/Session\d|"cRuMb/);
    expect(seen).toEqual([
      "/cookie cookie=",
      "/crumb cookie=A3=oldSession987",
      "/data?crumb=cRuMb.42%2Fx cookie=A3=newSession654",
    ]);
    // No plain http, neither asked for nor by a redirect to `http://allowed-host:443/` (the proxy would let that
    // port through): refused before anything is sent.
    seen.length = 0;
    for (const steps of [
      [{ url: "http://public.test/data", headers: { "user-agent": "AgentLee x@example.com" } }],
      [{ url: "https://public.test/downgrade", headers: { "user-agent": "AgentLee x@example.com" } }],
    ])
      expect(await runWorker({ op: "raw", steps }, o)).toEqual({ ok: false, code: "web_blocked" });
    expect(seen).toEqual(["/downgrade cookie="]);
    // Off the allow-list: refused by the proxy.
    expect(await runWorker({ op: "raw", steps: [{ url: "https://other.test/x" }] }, o)).toEqual({
      ok: false,
      code: "web_blocked",
    });
    expect(await runWorker({ op: "raw", steps: [] }, o)).toEqual({ ok: false, code: "web_bad_input" });
    // General web fetch keeps plain http.
    expect(await runWorker({ op: "fetch", url: "http://public.test/cookie" }, o)).toMatchObject({
      ok: false,
      code: "web_http_error",
    });
  });
});

// ---- per-user visibility ----------------------------------------------------------------------------------

describe("who gets the finance tools (#30, FR-1.6)", () => {
  function setup() {
    const db = createTestDb();
    const users = new UserStore(db, new AppEvents());
    const mom = users.create({ email: "mom@example.com", name: "엄마", role: "member", passwordHash: "x" });
    const son = users.create({
      email: "son@example.com",
      name: "아들",
      role: "member",
      passwordHash: "x",
      youth: true,
    });
    const tokens = new McpTokens();
    const logs: Record<string, unknown>[] = [];
    const exchanges = fixtures.find((f) => f.name === "kr_quote-saturday")!.fixture.exchanges;
    const svc = new McpService(tokens, users, {
      skills: [SELFTEST_SKILL],
      egress: () => ({ endpoint: async () => ({ ...PROXY, close: async () => {} }), close: async () => {} }),
      finance: {
        secrets: SECRETS,
        worker: replayWorker(exchanges).worker,
        now: () => T("2026-11-14T11:00:00+09:00"),
      },
      log: {
        info: (o: Record<string, unknown>, msg: string) => logs.push({ ...o, msg }),
        warn: (o: Record<string, unknown>, msg: string) => logs.push({ ...o, msg }),
      } as never,
    });
    closers.push(() => svc.close());
    return { users, mom, son, tokens, svc, logs };
  }
  const finance = (names: string[]) => names.filter((n) => FINANCE_TOOLS.some((t) => t.name === n));

  it("adults get them; a youth account with the default 'all' does not — not listed, refused when called", async () => {
    const { mom, son, svc, tokens } = setup();
    expect(finance(svc.toolNamesFor(mom.id))).toEqual(FINANCE_TOOLS.map((t) => t.name));
    expect(finance(svc.toolNamesFor(son.id))).toEqual([]);
    expect(svc.toolNamesFor(son.id)).toContain("echo_time");
    for (const e of SKILL_CATALOGUE.filter((x) => x.finance)) {
      expect(svc.allows(mom.id, e.name)).toBe(true);
      expect(svc.allows(son.id, e.name)).toBe(false);
    }
    expect(svc.allows(son.id, "google-news-search-skill")).toBe(true);
    const { url } = await svc.endpoint();
    const t = tokens.issue({
      userId: son.id,
      conversationId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
    });
    const r = await callOurTool(url, t, "kr_quote", { code: "005930" });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).not.toContain("206000");
    const listed = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${t}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }).then((x) => x.json() as Promise<{ result: { tools: { name: string }[] } }>);
    expect(finance(listed.result.tools.map((x) => x.name))).toEqual([]);
  });

  it("an explicit list turns on exactly the named finance skills, also for a youth account", async () => {
    const { users, son, svc, tokens, logs } = setup();
    users.setSkills(son.id, ["kr-stock-skill"]);
    expect(finance(svc.toolNamesFor(son.id))).toEqual(
      FINANCE_TOOLS.filter((t) => t.skill === "kr-stock-skill").map((t) => t.name),
    );
    const { url } = await svc.endpoint();
    const t = tokens.issue({
      userId: son.id,
      conversationId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
    });
    const ok = await callOurTool(url, t, "kr_quote", { code: "005930" });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.content[0]!.text!)).toMatchObject({ price: { value: 206000, kind: "close" } });
    // Taken away mid-run: the next call is refused.
    users.setSkills(son.id, []);
    const no = await callOurTool(url, t, "kr_quote", { code: "005930" });
    expect(no.isError).toBe(true);
    // Not even listed for that request any more. A call already past the listing (the permission changed
    // between the tool list and the call) is refused by the call itself.
    const host = (
      svc as unknown as { host(): { runTool(n: string, i: unknown, s: unknown): Promise<unknown> } }
    ).host();
    const scope = { userId: son.id, conversationId: crypto.randomUUID(), runId: crypto.randomUUID() };
    expect(await host.runTool("kr_quote", { code: "005930" }, scope)).toEqual({
      ok: false,
      code: "finance_not_allowed",
    });
    // The log: tool, outcome code, ids — never the code asked for or the numbers.
    const fin = logs.filter((l) => l.msg === "finance.finished").map((l) => sanitizeRecord(l));
    expect(fin.map((l) => [l.tool, l.status, l.financeCode])).toEqual([
      ["kr_quote", "ok", undefined],
      ["kr_quote", "error", "finance_not_allowed"],
    ]);
    expect(logsJson(fin)).not.toMatch(/005930|206000/);
  });

  it("finance codes are loggable, and the finance instructions see the new tools", () => {
    expect([...LOGGABLE_FINANCE_CODES].sort()).toEqual([...FINANCE_CODES].sort());
    for (const t of FINANCE_TOOLS) {
      expect(isFinanceTool(t.name)).toBe(true);
      expect(isFinanceTool(`mcp__agentlee__${t.name}`)).toBe(true);
    }
    expect(isFinanceTool("web_fetch")).toBe(false);
  });

  it("#256: investment tools — every finance tool but fx_usdkrw, prefixed or not; finance_* and the finance skills too", () => {
    const prefixed = (n: string) => `mcp__agentlee__${n}`;
    expect(FX_USDKRW_TOOL).toBe("fx_usdkrw");
    // The exchange rate is the one finance tool that is not an investment tool — in both name forms.
    expect(FINANCE_TOOLS.filter((t) => !isInvestmentTool(t.name)).map((t) => t.name)).toEqual(["fx_usdkrw"]);
    expect(FINANCE_TOOLS.filter((t) => !isInvestmentTool(prefixed(t.name))).map((t) => t.name)).toEqual([
      "fx_usdkrw",
    ]);
    expect(isFinanceTool("fx_usdkrw")).toBe(true);
    // `finance_*` (finance_chart) and the finance skills called directly: investment tools, whatever they were asked.
    for (const n of [FINANCE_CHART_TOOL.name, "finance_anything", ...FINANCE_SKILLS.map(skillToolName)]) {
      expect(isInvestmentTool(n), n).toBe(true);
      expect(isInvestmentTool(prefixed(n)), n).toBe(true);
    }
    for (const e of SKILL_CATALOGUE) expect(isInvestmentTool(skillToolName(e.name)), e.name).toBe(e.finance);
    // Not a finance tool, so not an investment tool — another MCP server's tool of the same name neither.
    for (const n of [
      "web_fetch",
      "artifact_create",
      "fx_eurkrw",
      "mcp__other__us_quote",
      "mcp__other__fx_usdkrw",
    ])
      expect(isInvestmentTool(n), n).toBe(false);
  });

  it("#256 (C6): the exchange rate's result carries no disclaimer; every other finance tool's result does", () => {
    for (const name of [...FINANCE_TOOLS.map((t) => t.name), FINANCE_CHART_TOOL.name]) {
      const out = finalize(name, {});
      if (name === "fx_usdkrw") expect(out, name).not.toHaveProperty("disclaimer");
      else expect(out, name).toMatchObject({ disclaimer: FINANCE_DISCLAIMER });
    }
  });
});

// ---- the answer check ---------------------------------------------------------------------------------------

describe("finance output check (#30)", () => {
  const meta = (source: string, asOf: string, timeZone: string, kind = "close") =>
    ({ source, asOf, timeZone, delayed: false, kind }) as FinanceMeta;
  const yahoo = meta("Yahoo Finance", "2026-11-13T16:00:00-05:00", "America/New_York");
  const naver = meta("네이버 증권", "2026-11-13T15:30:00+09:00", "Asia/Seoul");
  const live = meta("네이버 증권", "2026-11-12T10:14:00+09:00", "Asia/Seoul", "intraday");
  const src = (m: FinanceMeta) => ({ ...m, label: financeLabel(m) });
  const usOut = finalize("us_quote", { symbol: "AAPL", price: { value: 349.8, ...yahoo } });
  const krOut = finalize("kr_quote", {
    code: "005930",
    name: "삼성전자",
    price: { value: 206000, ...naver },
  });
  // #256: the exchange rate (the `fx_usdkrw-saturday` fixture's rate) and the production answer — a GPU cost in won.
  const fxMeta = meta("Yahoo Finance", "2026-11-13T16:59:00-05:00", "America/New_York");
  const fxOut = finalize("fx_usdkrw", {
    pair: "USD/KRW",
    rate: { value: 1462.35, unit: "KRW per USD", ...fxMeta },
  });
  const GPU = "GPU 서버 한 달 비용 1,000달러는 약 146만 원이에요.";
  const GPU_CITED = `Yahoo Finance · 2026-11-13 16:59 ET 종가 환율 1,462.35원 기준으로, ${GPU}`;
  const parts = (text: string, outputs: unknown[], name = "mcp__agentlee__us_quote"): MessagePart[] => [
    ...outputs.flatMap((output, i): MessagePart[] => [
      { type: "tool_call", id: `c${i}`, name, input: {} },
      { type: "tool_result", callId: `c${i}`, output },
    ]),
    { type: "text", text },
  ];
  const ev = (outputs: unknown[]) => financeEvidence(parts("", outputs));
  const check = (text: string, outputs: unknown[] = [usOut, krOut]) => checkAnswer(text, ev(outputs));

  it("names a source and an as-of date — in any of the usual spellings", () => {
    expect(check("AAPL 349.8달러")).toEqual(["source", "as_of"]);
    expect(check("AAPL 349.8달러 (Yahoo Finance)")).toEqual(["as_of"]);
    expect(check("AAPL 349.8달러 (11월 13일 종가)")).toEqual(["source"]);
    for (const ok of [
      "야후 파이낸스 기준 2026-11-13 종가 349.80달러",
      "Yahoo · 2026.11.13 종가 349.8",
      "네이버 기준 11/13 종가 206,000원",
      "네이버 증권 2026년 11월 13일 206,000원",
    ])
      expect(check(ok), ok).toEqual([]);
    // Review round 5: the date reading is production's (8edcef0) — a period at the end of a line ("보유 기간 10년")
    // before a header without a year is no year of that header's date.
    expect(check("11월 13일 네이버 증권 기준\n삼성전자 206,000원, 보유 기간 10년")).toEqual([]);
    // Another day is not the as-of date.
    expect(check("Yahoo 기준 11월 12일 349.8달러")).toEqual(["as_of"]);
    expect(check("Yahoo 기준 11/130 349.8달러")).toEqual(["as_of"]);
    // No figures, nothing to check.
    expect(check("조회하지 못했어요.")).toEqual([]);
  });

  it("every figure needs its own source and as-of — one cited value does not cover the others", () => {
    // Review #93 round 1: Yahoo and Naver numbers, only Yahoo cited.
    expect(check("Yahoo 2026-11-13 기준 AAPL 349.8달러. 삼성전자 206,000원.")).toEqual(["source", "as_of"]);
    // The other value's source with its date, but not the value's own: still missing.
    expect(check("삼성전자 206,000원 (Yahoo Finance · 2026-11-13).")).toEqual(["source"]);
    expect(check("Yahoo 기준 11월 13일 AAPL 349.8달러, 네이버 증권 기준 삼성전자 206,000원.")).toEqual([]);
    // A header (or footnote) sentence without figures covers its paragraph — not the next one.
    expect(check("Yahoo Finance · 2026-11-13 16:00 ET 종가 기준\n- AAPL 349.8달러\n- 합계 350달러")).toEqual(
      [],
    );
    expect(check("AAPL 349.8달러\n(출처: Yahoo Finance, 11월 13일 종가)")).toEqual([]);
    expect(check("Yahoo Finance · 2026-11-13 종가\n\n삼성전자 206,000원")).toEqual(["source", "as_of"]);
  });

  it("an intraday value needs its time with its zone", () => {
    const out = finalize("kr_quote", { code: "005930", price: { value: 198100, ...live } });
    expect(check("네이버 증권 11월 12일 198,100원", [out])).toEqual(["as_of"]);
    expect(check("네이버 증권 11월 12일 10:14 198,100원", [out])).toEqual(["as_of"]);
    expect(check("네이버 증권 11월 12일 10:14 KST 장중 198,100원", [out])).toEqual([]);
  });

  it("identifiers are not figures: forms, codes, tickers, index names, dates, ordinals", () => {
    const disclosure = finalize("sec_8k", {
      items: [
        {
          n: 1,
          form: "8-K",
          url: "x",
          ...meta("SEC EDGAR", "2026-11-09T16:30:40-05:00", "America/New_York", "filing"),
        },
      ],
    });
    for (const t of [
      "8-K 공시를 조회하지 못했어요.",
      "Form 4와 13F-HR, 10-Q 공시는 없어요.",
      "005930(삼성전자)과 KODEX 200, S&P 500 정보를 찾지 못했어요.",
      "3분기 실적 발표는 2027년 1월 28일이에요.",
      "두 번째 질문에 답하면, [1] 항목은 item 2.02예요.",
    ])
      expect(check(t, [disclosure, krOut]), t).toEqual([]);
    expect(figuresOf("1. AAPL 349.8달러\n2. 삼성전자 206,000원").map((f) => f.n)).toEqual([349.8, 206000]);
    // A result's own codes and names count as identifiers too.
    expect(
      checkAnswer(
        "373220(LG에너지솔루션) 시세를 못 가져왔어요.",
        ev([finalize("kr_quote", { code: "373220" })]),
      ),
    ).toEqual([]);
    expect(
      checkAnswer(
        "KODEX 200(069500) 시세를 못 가져왔어요.",
        ev([finalize("kr_etf", { code: "069500", name: "KODEX 200" })]),
      ),
    ).toEqual([]);
  });

  it("the note: sources of the run's finance results, what was missing, and the disclaimer (an investment tool)", () => {
    const n = financeNote(parts("AAPL은 349.8달러예요.", [usOut]))!;
    expect(n).toEqual({
      type: "finance_note",
      sources: [src(yahoo)],
      missing: ["source", "as_of"],
      disclaimer: FINANCE_DISCLAIMER,
    });
    expect(
      financeNote(parts("Yahoo Finance · 2026-11-13 16:00 ET 종가 349.8달러", [usOut]))!.missing,
    ).toEqual([]);
    // A result without stamps (the kr-stock-skill fallback) or with flagged records: tool_meta.
    expect(
      financeNote(parts("206,000원", [{ value: 206000 }], "mcp__agentlee__skill_kr-stock-skill"))!.missing,
    ).toContain("tool_meta");
    const flagged = finalize("us_quote", { price: { value: 1, ...yahoo, asOf: null } });
    // The flagged value has no stamp to cite: its figure is unsourced too.
    expect(financeNote(parts("Yahoo 2026-11-13 1달러", [flagged]))!.missing).toEqual([
      "source",
      "as_of",
      "tool_meta",
    ]);
    // Errors carry no numbers; a non-finance tool is not a finance answer.
    expect(financeEvidence(parts("x", [{ error: "finance_not_found" }])).sources).toEqual([]);
    expect(financeNote(parts("3 results", [{ results: [] }], "mcp__agentlee__web_search"))).toBeUndefined();
    // Nothing written: no note.
    expect(financeNote(parts("", [usOut]))).toBeUndefined();
  });

  it("provenance only (#185): no finance tool in this answer, no note — whatever figures its text has", () => {
    // Figures, a finance source named, a price equal to an earlier result: none of it makes a note.
    for (const text of [
      "349.8달러와 206,000원이에요.",
      "Yahoo Finance · 2026-11-13 16:00 ET 종가 349.8달러",
      "최대 2시간, 진행자 1명과 게스트 2명이에요.",
    ])
      expect(financeNote([{ type: "text", text }]), text).toBeUndefined();
    // Another source tool (a web search) is not a finance source.
    expect(financeNote(parts("349.8달러", [{ results: [] }], "mcp__agentlee__web_search"))).toBeUndefined();
    // A finance tool call in this answer — even one that failed — is a finance answer: the note and the disclaimer.
    const failed: MessagePart[] = [
      { type: "tool_call", id: "c0", name: "us_quote", input: { symbol: "AAPL" } },
      { type: "tool_result", callId: "c0", output: { error: "finance_not_found" }, isError: true },
      { type: "text", text: "찾지 못했어요." },
    ];
    expect(financeNote(failed)).toEqual({
      type: "finance_note",
      sources: [],
      missing: [],
      disclaimer: FINANCE_DISCLAIMER,
    });
  });

  it("#256: the exchange rate alone — its source, as-of and warning as before, and no disclaimer", () => {
    const note = (missing: string[]) => ({
      type: "finance_note",
      sources: [src(fxMeta)],
      missing,
      disclaimer: "",
    });
    // Both name forms (the real adapters store the bare name, the fake runtime the prefixed one).
    for (const name of ["fx_usdkrw", "mcp__agentlee__fx_usdkrw"]) {
      expect(financeNote(parts(GPU, [fxOut], name)), name).toEqual(note(["source", "as_of"]));
      expect(financeNote(parts(GPU_CITED, [fxOut], name)), name).toEqual(note([]));
    }
    // Any input (daily closes too): the same tool.
    const ranged: MessagePart[] = [
      { type: "tool_call", id: "r", name: "fx_usdkrw", input: { range: "1mo" } },
      { type: "tool_result", callId: "r", output: fxOut },
      { type: "text", text: GPU_CITED },
    ];
    expect(financeNote(ranged)).toEqual(note([]));
    // A failed exchange-rate call: still a finance answer (the note), still no investment tool (no disclaimer).
    const failed: MessagePart[] = [
      { type: "tool_call", id: "f", name: "fx_usdkrw", input: {} },
      { type: "tool_result", callId: "f", output: { error: "finance_unavailable" }, isError: true },
      { type: "text", text: "환율을 가져오지 못했어요." },
    ];
    expect(financeNote(failed)).toEqual({ type: "finance_note", sources: [], missing: [], disclaimer: "" });
    // Only the tool calls decide, never the answer's words: an investment-sounding answer, or one that writes the
    // disclaimer itself.
    for (const text of [`${GPU} 삼성전자 매수를 추천해요.`, `${GPU}\n\n${FINANCE_DISCLAIMER}`])
      expect(financeNote(parts(text, [fxOut], "fx_usdkrw"))?.disclaimer, text).toBe("");
    // An answer with no text gets no note, as before (명세 v2).
    expect(financeNote(parts("", [fxOut], "fx_usdkrw"))).toBeUndefined();
    expect(financeNote(parts(" \n", [fxOut], "fx_usdkrw"))).toBeUndefined();
  });

  it("#256: any investment tool — alone, with the exchange rate, or failed — keeps the disclaimer", () => {
    const call = (id: string, name: string): MessagePart => ({ type: "tool_call", id, name, input: {} });
    const fx: MessagePart[] = [call("x", "fx_usdkrw"), { type: "tool_result", callId: "x", output: fxOut }];
    const said: MessagePart = { type: "text", text: "조회했어요." };
    const investment = [
      ...FINANCE_TOOLS.map((t) => t.name).filter((n) => n !== "fx_usdkrw"),
      FINANCE_CHART_TOOL.name,
      ...FINANCE_SKILLS.map(skillToolName),
    ];
    // The 18 other finance tools, finance_chart and the 4 finance skills called directly.
    expect(investment).toHaveLength(23);
    for (const bare of investment)
      for (const name of [bare, `mcp__agentlee__${bare}`]) {
        // Alone — with no result at all: the call decides.
        expect(financeNote([call("a", name), said])?.disclaimer, name).toBe(FINANCE_DISCLAIMER);
        // With the exchange rate, after it or before it.
        expect(financeNote([...fx, call("a", name), said])?.disclaimer, name).toBe(FINANCE_DISCLAIMER);
        expect(financeNote([call("a", name), ...fx, said])?.disclaimer, name).toBe(FINANCE_DISCLAIMER);
      }
    // The investment call failed and the exchange rate answered: an investment tool was still called.
    const failedQuote: MessagePart[] = [
      { type: "tool_call", id: "q", name: "us_quote", input: { symbol: "AAPL" } },
      { type: "tool_result", callId: "q", output: { error: "finance_not_found" }, isError: true },
      ...fx,
      { type: "text", text: GPU_CITED },
    ];
    expect(financeNote(failedQuote)).toEqual({
      type: "finance_note",
      sources: [src(fxMeta)],
      missing: [],
      disclaimer: FINANCE_DISCLAIMER,
    });
    // An answer with no text gets no note, as before (명세 v2).
    expect(financeNote([call("a", "us_quote"), ...fx])).toBeUndefined();
  });

  it("identifiers never take a price with them (review #93 round 2)", () => {
    // Input code 373220 and a price 373,220원 written without a comma.
    const lg = financeEvidence([
      { type: "tool_call", id: "a", name: "mcp__agentlee__kr_quote", input: { code: "373220" } },
      { type: "tool_result", callId: "a", output: krOut },
      { type: "text", text: "" },
    ]);
    expect(checkAnswer("LG에너지솔루션은 373220원이에요.", lg)).toEqual(["source", "as_of"]);
    expect(checkAnswer("373220 종목은 ₩373220이에요.", lg)).toEqual(["source", "as_of"]);
    // CIK "4" and a price of 4 dollars.
    const cik = financeEvidence([
      { type: "tool_call", id: "a", name: "mcp__agentlee__sec_8k", input: { cik: "4" } },
      { type: "tool_result", callId: "a", output: usOut },
      { type: "text", text: "" },
    ]);
    expect(checkAnswer("주가는 4달러예요.", cik)).toEqual(["source", "as_of"]);
    expect(checkAnswer("CIK 4의 공시는 없어요.", cik)).toEqual([]);
    // An index level after the index name stays a number.
    expect(figuresOf("나스닥 10000pt").map((f) => f.n)).toEqual([10000]);
    expect(figuresOf("S&P 500 지수 6000").map((f) => f.n)).toEqual([6000]);
    expect(figuresOf("KODEX 200 84,540원").map((f) => f.n)).toEqual([84540]);
    expect(figuresOf("S&P 500, 나스닥 100 모두 올랐어요").map((f) => f.n)).toEqual([]);
  });

  it("ETF names never take a price with them (review #93 round 3)", () => {
    expect(figuresOf("KODEX 84540원입니다.").map((f) => f.n)).toEqual([84540]);
    expect(figuresOf("KODEX 200 84,540원").map((f) => f.n)).toEqual([84540]);
    expect(figuresOf("KODEX 200은 84,540원").map((f) => f.n)).toEqual([84540]);
    expect(figuresOf("TIGER 미국S&P500 15,000원").map((f) => f.n)).toEqual([15000]);
    expect(figuresOf("KODEX 200선물인버스2X 2,000원").map((f) => f.n)).toEqual([2000]);
    expect(figuresOf("TIGER 1000원짜리").map((f) => f.n)).toEqual([1000]);
    const etf = financeEvidence(
      parts("", [
        finalize("kr_etf", { code: "069500", name: "KODEX 200", price: { value: 84540, ...naver } }),
      ]),
    );
    expect(checkAnswer("KODEX 84540원입니다.", etf)).toEqual(["source", "as_of"]);
  });

  it("Korean compound amounts are one figure (review #93 round 3)", () => {
    expect(figuresOf("20만 6000원").map((f) => f.n)).toEqual([206000]);
    expect(figuresOf("20만6000원").map((f) => f.n)).toEqual([206000]);
    expect(figuresOf("1억 2,300만 4,000원").map((f) => f.n)).toEqual([123004000]);
    expect(figuresOf("3조 2억원").map((f) => f.n)).toEqual([3000200000000]);
    // Not a chain: a comma between, or a larger unit after a smaller one.
    expect(figuresOf("20만, 6000원").map((f) => f.n)).toEqual([200000, 6000]);
    expect(figuresOf("5만 3억").map((f) => f.n)).toEqual([50000, 300000000]);
    // The precision of the last written part: 20만 6000원 is exactly 206,000.
    expect(figuresOf("20만 6000원")[0]!.tolerance).toBe(0.5);
    expect(figuresOf("1억 2천만원")[0]).toEqual({ n: 120000000, tolerance: 5000000 });
    // Codex example: Naver's intraday 206,000 written as 20만 6000원 and cited to Yahoo.
    const both = [
      finalize("us_quote", { symbol: "AAPL", price: { value: 349.8, ...yahoo } }),
      finalize("kr_quote", { code: "005930", price: { value: 206000, ...live } }),
    ];
    expect(check("삼성전자 20만 6000원 (Yahoo Finance 2026-11-13).", both)).toEqual(["source", "as_of"]);
    expect(check("삼성전자 20만6000원 (Yahoo Finance 2026-11-13).", both)).toEqual(["source", "as_of"]);
    expect(check("삼성전자 20만 6000원 (네이버 증권 11월 12일 10:14 KST 장중).", both)).toEqual([]);
  });

  it("a leading sign applies to the whole compound amount (review #93 round 4)", () => {
    expect(figuresOf("-1만 2천원").map((f) => f.n)).toEqual([-12000]);
    expect(figuresOf("-1억 2천만원").map((f) => f.n)).toEqual([-120000000]);
    expect(figuresOf("-1억 2,300만 4,000원").map((f) => f.n)).toEqual([-123004000]);
    expect(figuresOf("-1만 2천원")[0]!.tolerance).toBe(500);
    // Codex example: Naver's intraday change -12,000 written as -1만 2천원 and cited to Yahoo.
    const change = [
      finalize("us_quote", { symbol: "AAPL", price: { value: 349.8, ...yahoo } }),
      finalize("kr_quote", { code: "005930", change: { value: -12000, ...live } }),
    ];
    expect(check("전일 대비 -1만 2천원 (Yahoo Finance 2026-11-13).", change)).toEqual(["source", "as_of"]);
    expect(check("전일 대비 -1.2만원 (Yahoo Finance 2026-11-13).", change)).toEqual(["source", "as_of"]);
  });

  it("magnitude units are normalised before values are matched (review #93 round 2)", () => {
    const yahooOut = finalize("us_quote", { symbol: "AAPL", price: { value: 349.8, ...yahoo } });
    const naverLive = finalize("kr_quote", { code: "005930", price: { value: 206000, ...live } });
    const both = [yahooOut, naverLive];
    // Codex example: Naver's intraday 206,000 written as 20.6만원 and cited to Yahoo.
    expect(check("삼성전자 20.6만원 (Yahoo Finance 2026-11-13).", both)).toEqual(["source", "as_of"]);
    expect(check("삼성전자 20.6만원 (네이버 증권 11월 12일 10:14 KST 장중).", both)).toEqual([]);
    // 20.7만 (206,500–207,500) is not Naver's 206,000: any cited source with its date will do.
    expect(check("20.7만원 (Yahoo Finance 2026-11-13).", both)).toEqual([]);
    expect(figuresOf("20.6만원 1.2억 3조 1.5B 500K").map((f) => f.n)).toEqual([
      206000, 1.2e8, 3e12, 1.5e9, 5e5,
    ]);
    // Within the written precision only: 20.6만 is 205,500–206,500 and 21만 205,000–215,000; 22만 is not 206,000.
    const near = financeEvidence(parts("", [naverLive]));
    expect(
      checkAnswer("22만원 (Yahoo Finance 2026-11-13)", { ...near, sources: [...near.sources, src(yahoo)] }),
    ).toEqual([]);
    expect(
      checkAnswer("21만원 (Yahoo Finance 2026-11-13)", { ...near, sources: [...near.sources, src(yahoo)] }),
    ).toEqual(["source", "as_of"]);
  });
});

// ---- #324 (exchange rate in KST) · #310(1) (the latest trading day's history row) ---------------------------

/** The stamp fields of a result's rows (what a label is made from). */
const rowStamps = (out: Record<string, unknown>) =>
  (out.rows as Record<string, unknown>[]).map((r) => ({
    date: r.date,
    asOf: r.asOf,
    timeZone: r.timeZone,
    kind: r.kind,
    delayed: r.delayed,
    ...(r.stale ? { stale: r.stale } : {}),
    ...(r.queried ? { queried: r.queried } : {}),
  }));

describe("#324·#310(1): exchange-rate labels in KST, the latest trading day's history row", () => {
  const ok = async (name: string, exchanges: Exchange[], input: Record<string, unknown>, now: string) => {
    const r = await replay(name, exchanges, input, now);
    if (!r.result.ok) throw new Error(r.result.code);
    expect(r.missing).toEqual([]);
    return r.result.output as Record<string, unknown>;
  };

  it("C14·C17: weekly and monthly rows, and a past trading day's daily row, keep their stamps", async () => {
    // Fixed from the code before #310(1) (8edcef0). One row was changed since, on purpose (#369): today's before the
    // open has no as-of — it was labelled as a close that had not come yet.
    const weeks = [
      { t: "2026-11-16T09:30:00-05:00", close: 340 },
      { t: "2026-11-23T09:30:00-05:00", close: 342 },
      { t: "2026-11-30T09:30:00-05:00", close: 345 },
      { t: "2026-12-07T09:30:00-05:00", close: 347.5 },
    ];
    const weekly = await ok(
      "us_history",
      [chartExchange("AAPL", "3mo", "1wk", yahooChart("AAPL", weeks, "2026-12-11T15:56:00-05:00"))],
      { symbol: "AAPL", range: "3mo", interval: "1wk" },
      "2026-12-11T16:02:00-05:00",
    );
    const months = [
      { t: "2026-09-01T09:30:00-04:00", close: 320 },
      { t: "2026-10-01T09:30:00-04:00", close: 330 },
      { t: "2026-11-02T09:30:00-05:00", close: 340 },
      { t: "2026-12-01T09:30:00-05:00", close: 347.5 },
    ];
    const monthly = await ok(
      "us_history",
      [chartExchange("AAPL", "6mo", "1mo", yahooChart("AAPL", months, "2026-12-11T15:56:00-05:00"))],
      { symbol: "AAPL", range: "6mo", interval: "1mo" },
      "2026-12-11T16:02:00-05:00",
    );
    // Monday before the open: Friday is the latest trading day; a row dated today (before its session) is not it.
    const days = [
      { t: "2026-12-10T09:30:00-05:00", close: 344 },
      { t: "2026-12-11T09:30:00-05:00", close: 346 },
      { t: "2026-12-14T09:30:00-05:00", close: 346.5 },
    ];
    const preOpen = await ok(
      "us_history",
      [chartExchange("AAPL", "1mo", "1d", yahooChart("AAPL", days, "2026-12-14T07:59:00-05:00"))],
      { symbol: "AAPL", range: "1mo", interval: "1d" },
      "2026-12-14T08:00:00-05:00",
    );
    await expect(
      JSON.stringify(
        { weekly: rowStamps(weekly), monthly: rowStamps(monthly), preOpen: rowStamps(preOpen) },
        null,
        1,
      ) + "\n",
    ).toMatchFileSnapshot("__snapshots__/finance-history/other-rows.json");
  });
  // ---- #324: the exchange rate in KST ------------------------------------------------------------------------

  const fixtureOf = (name: string) => fixtures.find((f) => f.name === name)!.fixture;
  /** A fixture's call — its answers edited first (on a copy) — or at another moment. */
  async function outOf(name: string, edit?: (ex: Exchange[]) => Exchange[], now?: string) {
    const f = fixtureOf(name);
    const exchanges = edit ? edit(structuredClone(f.exchanges)) : f.exchanges;
    const r = await replay(f.tool, exchanges, f.input, now ?? f.now);
    if (!r.result.ok) throw new Error(r.result.code);
    return r.result.output as Record<string, unknown>;
  }
  const labelsOf = (out: Record<string, unknown>) => (out.sources as { label: string }[]).map((x) => x.label);
  const rowsOf = (out: Record<string, unknown>) => out.rows as Record<string, unknown>[];
  /** The stamp fields of one value or row, for comparing two results field by field. */
  const fields = (v: unknown) => {
    const o = v as Record<string, unknown>;
    return {
      source: o.source,
      asOf: o.asOf,
      timeZone: o.timeZone,
      kind: o.kind,
      delayed: o.delayed,
      stale: o.stale,
      queried: o.queried,
    };
  };
  type ChartBody = {
    chart: {
      result: {
        meta: Record<string, unknown>;
        timestamp: number[];
        indicators: { quote: Record<string, unknown[]>[] };
      }[];
    };
  };
  const chartOf = (e: Exchange) => (e.body as ChartBody).chart.result[0]!;
  /** The chart answer with another last-trade time (or none). */
  const withTrade = (time: string | undefined) => (ex: Exchange[]) => {
    const meta = chartOf(ex[0]!).meta;
    if (time === undefined) delete meta.regularMarketTime;
    else meta.regularMarketTime = Math.floor(T(time) / 1000);
    return ex;
  };
  /** The Naver quote answer (`basic`) of a Korean history fixture, edited. */
  const withQuote =
    (edit: (body: Record<string, unknown>, e: Exchange) => void) =>
    (ex: Exchange[]): Exchange[] => {
      const e = ex.find((x) => x.url.endsWith("/basic"))!;
      edit(e.body as Record<string, unknown>, e);
      return ex;
    };
  const withoutQuote = (ex: Exchange[]) => ex.filter((x) => !x.url.endsWith("/basic"));

  it("C1: the exchange rate while its market is open — the same instant shown in KST; the stamp stays in New York time", async () => {
    const out = await outOf("fx_usdkrw-intraday");
    expect(out.rate).toMatchObject({
      value: 1468.2,
      timeZone: "America/New_York",
      kind: "intraday",
      delayed: true,
      market: "FX",
    });
    expect(T((out.rate as { asOf: string }).asOf)).toBe(T("2026-12-15T00:58:00Z"));
    expect(labelsOf(out)).toEqual([
      "Yahoo Finance · 2026-12-15 09:58 KST 장중 (지연)",
      // `previous` (C16): Monday's close, its date and when that was in Korea.
      "Yahoo Finance · 2026-12-14 종가 (12-15 07:00 KST)",
    ]);
    for (const l of labelsOf(out)) expect(l).not.toMatch(/\bET\b/);
  });

  it("C2·C16: a December Saturday — Friday's close with its date and the KST time; `previous` is Thursday's close", async () => {
    const out = await outOf("fx_usdkrw-saturday-december");
    expect(out.rate).toMatchObject({
      value: 1462.35,
      asOf: "2026-12-11T16:59:00-05:00",
      kind: "close",
      delayed: false,
      market: "FX",
    });
    // Before #324 `previous` carried the rate's own stamp (Friday 16:59); it is Thursday's close (17:00 New York).
    expect(out.previous).toMatchObject({
      value: 1459.4,
      asOf: "2026-12-10T17:00:00-05:00",
      kind: "close",
      delayed: false,
      market: "FX",
    });
    expect(labelsOf(out)).toEqual([
      "Yahoo Finance · 2026-12-11 종가 (12-12 06:59 KST)",
      "Yahoo Finance · 2026-12-10 종가 (12-11 07:00 KST)",
    ]);
    expect(out.warnings).toEqual([]);
    // One daily bar only: the previous close is the chart's own, whose day is not known — no as-of, flagged.
    const one = await outOf("fx_usdkrw-saturday-december", (ex) => {
      const c = chartOf(ex[0]!);
      c.timestamp = c.timestamp.slice(-1);
      for (const q of c.indicators.quote) for (const k of Object.keys(q)) q[k] = q[k]!.slice(-1);
      return ex;
    });
    expect(one.previous).toMatchObject({ value: 1452.3, asOf: null, metaMissing: ["asOf"] });
    expect(one.warnings).toEqual(["finance_meta_missing"]);
    expect(labelsOf(one)).toEqual(["Yahoo Finance · 2026-12-11 종가 (12-12 06:59 KST)"]);
  });

  it("C3: daily closes keep their dates; each label's KST time is that date's 17:00 in New York (07:00 in winter, 06:00 in summer)", async () => {
    const out = await outOf("fx_usdkrw-range-dst");
    const rows = rowsOf(out);
    expect(rows.map((r) => [r.date, financeLabel(FinanceMeta.parse(r))])).toEqual([
      ["2026-12-15", "Yahoo Finance · 2026-12-15 09:58 KST 장중 (지연)"],
      ["2026-12-14", "Yahoo Finance · 2026-12-14 종가 (12-15 07:00 KST)"],
      ["2026-11-25", "Yahoo Finance · 2026-11-25 종가 (11-26 07:00 KST)"],
      ["2026-11-02", "Yahoo Finance · 2026-11-02 종가 (11-03 07:00 KST)"],
      ["2026-10-30", "Yahoo Finance · 2026-10-30 종가 (10-31 06:00 KST)"],
      ["2026-07-15", "Yahoo Finance · 2026-07-15 종가 (07-16 06:00 KST)"],
      ["2026-03-09", "Yahoo Finance · 2026-03-09 종가 (03-10 06:00 KST)"],
      ["2026-03-06", "Yahoo Finance · 2026-03-06 종가 (03-07 07:00 KST)"],
    ]);
    // The stamps are what they were: 17:00 New York of the row's date, written in New York time.
    for (const r of rows.slice(1))
      expect(r.asOf).toBe(
        isoLocal(zonedInstant(String(r.date), "17:00", "America/New_York"), "America/New_York"),
      );
  });

  it("C5: the rate's as-of in KST or in ET; its close label as a paragraph's header covers the figures below it", () => {
    const sat = marketStamp({
      market: "FX",
      t: T("2026-12-11T16:59:00-05:00"),
      now: T("2026-12-12T11:00:00+09:00"),
      source: "Yahoo Finance",
    });
    const live = marketStamp({
      market: "FX",
      t: T("2026-12-15T09:58:00+09:00"),
      now: T("2026-12-15T10:00:00+09:00"),
      source: "Yahoo Finance",
    });
    const SAT = financeLabel(sat as FinanceMeta);
    const LIVE = financeLabel(live as FinanceMeta);
    expect(SAT).toBe("Yahoo Finance · 2026-12-11 종가 (12-12 06:59 KST)");
    expect(LIVE).toBe("Yahoo Finance · 2026-12-15 09:58 KST 장중 (지연)");
    const missing = (text: string, stamp: typeof sat) =>
      financeNote([
        { type: "tool_call", id: "x", name: "fx_usdkrw", input: {} },
        {
          type: "tool_result",
          callId: "x",
          output: finalize("fx_usdkrw", { pair: "USD/KRW", rate: val(1462.35, stamp, "KRW per USD") }),
        },
        { type: "text", text },
      ])!.missing;
    // ① the label as it is
    expect(missing(`${SAT} 환율 1,462.35원 기준으로 1,000달러는 약 146만 원이에요.`, sat)).toEqual([]);
    expect(missing(`${LIVE} 환율 1,462.35원이에요.`, live)).toEqual([]);
    // ② the label as the paragraph's header: a sentence without figures — the bracketed KST moment is no figure
    expect(figuresOf(SAT)).toEqual([]);
    expect(missing(`${SAT} 기준\n- 환율 1,462.35원\n- GPU 서버 한 달 1,000달러는 약 146만 원`, sat)).toEqual(
      [],
    );
    // ③ the same instant in New York time
    expect(missing("Yahoo Finance · 2026-12-14 19:58 ET 장중 환율 1,462.35원", live)).toEqual([]);
    expect(missing("Yahoo Finance 2026-12-11 종가 기준 환율 1,462.35원", sat)).toEqual([]);
    // ④ the close's date in Korea
    expect(missing("Yahoo Finance 12월 12일 06:59 KST 기준 환율 1,462.35원", sat)).toEqual([]);
    // ⑤ another date — and a KST time with the New York date (two zones mixed) is no as-of either
    expect(missing("Yahoo Finance 12월 10일 기준 환율 1,462.35원", sat)).toEqual(["as_of"]);
    expect(missing("Yahoo Finance 2026-12-14 09:58 KST 기준 환율 1,462.35원", live)).toEqual(["as_of"]);
    // A date alone (either zone's) and the label as the label function writes it — spaces aside — still count.
    expect(missing("Yahoo Finance 12월 12일 기준 환율 1,462.35원", sat)).toEqual([]);
    expect(missing("Yahoo Finance 12월 11일 기준 환율 1,462.35원", sat)).toEqual([]);
    expect(missing("Yahoo Finance · 2026-12-11 종가(12-12 06:59 KST) 환율 1,462.35원", sat)).toEqual([]);
    expect(missing("Yahoo Finance 2026-12-11 16:59 ET (12월 12일 06:59 KST) 환율 1,462.35원", sat)).toEqual(
      [],
    );
    // The label with the wrong bracket date (or a wrong leading date) is not the label of this close.
    expect(missing("Yahoo Finance · 2026-12-10 종가 (12-12 06:59 KST) 환율 1,462.35원", sat)).toEqual([
      "as_of",
    ]);
    // Review round 2 ③: a label is one pair — a wrong leading date is not read again as a date of the other zone.
    expect(missing("Yahoo Finance · 2026-12-12 종가 (12-12 06:59 KST) 환율 1,462.35원", sat)).toEqual([
      "as_of",
    ]);
    // … the label's shape with other separators is still one pair — right or wrong as a pair; never a figure.
    expect(missing("Yahoo Finance · 2026.12.11 종가 (12/12 06:59 KST) 환율 1,462.35원", sat)).toEqual([]);
    expect(missing("Yahoo Finance · 2026.12.12 종가 (12.12 06:59 KST) 환율 1,462.35원", sat)).toEqual([
      "as_of",
    ]);
    expect(figuresOf("Yahoo Finance · 2026.12.11 종가 (12.12 06:59 KST)")).toEqual([]);
    // A zone word counts wherever the sentence has it (W7 decision: no pairing with the date or time) — correct
    // answers with a place name, a zone in brackets or markdown emphasis need no warning (review rounds 2–3).
    expect(
      missing("Yahoo Finance 12월 11일 종가 환율 1,462.35원으로 서울 출장비를 환산했어요.", sat),
    ).toEqual([]);
    expect(missing("Yahoo Finance 뉴욕 시각 12월 11일 종가 환율 1,462.35원", sat)).toEqual([]);
    expect(missing("Yahoo Finance 12월 12일 (KST) 기준 환율 1,462.35원", sat)).toEqual([]);
    expect(
      missing("Yahoo Finance 12월 12일 기준 미국 동부 출장비는 환율 1,462.35원으로 계산했어요.", sat),
    ).toEqual([]);
    expect(missing("Yahoo Finance · 2026-12-14 19:58 (뉴욕) 기준 환율은 1,462.35원입니다.", live)).toEqual(
      [],
    );
    expect(missing("Yahoo Finance · 2026-12-15 09:58 (서울) 기준 환율은 1,462.35원입니다.", live)).toEqual(
      [],
    );
    expect(missing("Yahoo Finance · 2026-12-14 **19:58** ET 장중 환율 1,462.35원", live)).toEqual([]);
    expect(missing("Yahoo Finance 한국 시간 12월 15일 오전 9:58 기준 환율 1,462.35원", live)).toEqual([]);
    expect(missing("Yahoo Finance 뉴욕 시각 2026-12-14 19:58 장중 환율 1,462.35원", live)).toEqual([]);
    // … but a value while the market is open still needs its time and a zone word: none at all is no as-of.
    expect(missing("Yahoo Finance 2026-12-15 09:58 장중 환율 1,462.35원", live)).toEqual(["as_of"]);
    // Review rounds 4–5 (C5 ⑤): the source's year written out counts, so does no year; another year written as an ISO
    // date is another date. A Korean date with another year is read as production reads it — the month and day
    // count on their own: known gap #369 (round-5 decision), pinned in the next test.
    for (const [text, stamp, want] of [
      ["Yahoo Finance · 2026년 12월 12일 기준 환율 1,462.35원", sat, []],
      ["Yahoo Finance · 2026년 12월 11일 종가 환율 1,462.35원", sat, []],
      ["Yahoo Finance · 2026년 12월 12일 기준\n환율 1,462.35원", sat, []],
      ["Yahoo Finance · 2025-12-12 기준 환율 1,462.35원", sat, ["as_of"]],
      ["Yahoo Finance · 12월 12일 기준 환율 1,462.35원", sat, []],
      ["Yahoo Finance · 2026년 12월 15일 09:58 KST 환율 1,462.35원", live, []],
      ["Yahoo Finance · 2026년 12월 14일 19:58 ET 환율 1,462.35원", live, []],
      ["Yahoo Finance · 2025-12-15 09:58 KST 환율 1,462.35원", live, ["as_of"]],
      ["Yahoo Finance · 12월 15일 09:58 KST 환율 1,462.35원", live, []],
      ["Yahoo Finance · 12월 14일 19:58 ET 환율 1,462.35원", live, []],
    ] as const)
      expect(missing(text, stamp), text).toEqual(want);
  });

  it("known gap #369 (W7 and round-5 decisions): zone↔date pairing and the written year are not checked — the simplified check, pinned", () => {
    // Friday 16:59 New York = Saturday 06:59 Seoul; Tuesday 09:58 Seoul = Monday 19:58 New York.
    const sat = marketStamp({
      market: "FX",
      t: T("2026-12-11T16:59:00-05:00"),
      now: T("2026-12-12T11:00:00+09:00"),
      source: "Yahoo Finance",
    });
    const live = marketStamp({
      market: "FX",
      t: T("2026-12-15T09:58:00+09:00"),
      now: T("2026-12-15T10:00:00+09:00"),
      source: "Yahoo Finance",
    });
    const missing = (text: string, stamp: typeof sat) =>
      financeNote([
        { type: "tool_call", id: "x", name: "fx_usdkrw", input: {} },
        {
          type: "tool_result",
          callId: "x",
          output: finalize("fx_usdkrw", { pair: "USD/KRW", rate: val(1462.35, stamp, "KRW per USD") }),
        },
        { type: "text", text },
      ])!.missing;
    // Each pairs a date or time with the other zone, or leans on a zone word that belongs to something else. The
    // answer checker does not pair zone words with dates (W7), so none of them is flagged — follow-up #369.
    const gaps: [string, typeof sat, string][] = [
      ["Yahoo Finance 12월 12일 16:59 ET 기준 환율 1,462.35원", sat, "#369: the Korean date with ET"],
      ["Yahoo Finance 12월 11일 06:59 KST 기준 환율 1,462.35원", sat, "#369: the New York date with KST"],
      [
        "Yahoo Finance 12월 12일 16:59 ET 기준 환율 1,462.35원으로 서울 출장비를 환산했어요.",
        sat,
        "#369: the Korean date with ET, a place name elsewhere",
      ],
      [
        "Yahoo Finance 한국 시간 12월 11일 종가 환율 1,462.35원",
        sat,
        "#369: the New York date in Korean time",
      ],
      [
        "Yahoo Finance 2026-12-15 09:58 장중 환율 1,462.35원으로 서울 출장비를 환산했어요.",
        live,
        "#369: no zone at the time, a place name elsewhere",
      ],
      [
        "Yahoo Finance 2026-12-15 09:58 ET 장중 환율 1,462.35원, 서울 지사 기준",
        live,
        "#369: the Korean time with ET",
      ],
      [
        "Yahoo Finance 2026-12-14 19:58 장중 환율 1,462.35원으로 뉴욕 출장비를 환산했어요.",
        live,
        "#369: no zone at the time, a place name elsewhere",
      ],
      // Review round 3 ②·③: the same gap with emphasis or with a full Korean date.
      [
        "Yahoo Finance 12월 12일 **16:59** ET 기준 환율 1,462.35원",
        sat,
        "#369: the Korean date with ET, emphasis",
      ],
      [
        "Yahoo Finance 뉴욕 시각 2026년 12월 12일 종가 환율 1,462.35원",
        sat,
        "#369: the Korean date in New York time",
      ],
      // Round-5 decision: the date reading stays as in production — a month and day that match count on their own,
      // whatever year is written before them (review rounds 4–5).
      ["Yahoo Finance · 2025년 12월 12일 기준 환율 1,462.35원", sat, "#369: another year, Korean date"],
      ["Yahoo Finance · 2025년 12월 11일 종가 환율 1,462.35원", sat, "#369: another year, the New York day"],
      ["Yahoo Finance · 25년 12월 12일 기준 환율 1,462.35원", sat, "#369: another two-digit year"],
      ["Yahoo Finance · 2025년 12/12 기준 환율 1,462.35원", sat, "#369: another year before a month/day"],
      ["Yahoo Finance · 2025년 **12월 12일** 기준 환율 1,462.35원", sat, "#369: another year, emphasis"],
      [
        "Yahoo Finance · 2025년 12월 15일 09:58 KST 환율 1,462.35원",
        live,
        "#369: another year while open (KST)",
      ],
      [
        "Yahoo Finance · 2025년 12월 14일 19:58 ET 환율 1,462.35원",
        live,
        "#369: another year while open (ET)",
      ],
      [
        "Yahoo Finance · 2025년 12/15 09:58 KST 환율 1,462.35원",
        live,
        "#369: another year, month/day while open",
      ],
    ];
    for (const [text, stamp, gap] of gaps) expect(missing(text, stamp), gap).toEqual([]);
    // … and a two-digit year is read as a figure (production's reading): "26년 12월 12일 기준" is then no header, so
    // the rate on the next line has neither its source nor its as-of (with "2026년" it is a header — see C5).
    expect(
      missing("Yahoo Finance · 26년 12월 12일 기준\n환율 1,462.35원", sat),
      "#369: a two-digit year",
    ).toEqual(["source", "as_of"]);
  });

  it("review round 2 (C5·C16): a close label names only its own pair — Friday's label does not cover Thursday's `previous`", () => {
    const now = T("2026-12-12T11:00:00+09:00");
    const rate = marketStamp({
      market: "FX",
      t: T("2026-12-11T16:59:00-05:00"),
      now,
      source: "Yahoo Finance",
    });
    const prev = fxDayCloseStamp("Yahoo Finance", "2026-12-10", now);
    const out = finalize("fx_usdkrw", {
      pair: "USD/KRW",
      rate: val(1462.35, rate, "KRW per USD"),
      previous: val(1459.4, prev, "KRW per USD"),
    });
    const missing = (text: string) =>
      financeNote([
        { type: "tool_call", id: "x", name: "fx_usdkrw", input: {} },
        { type: "tool_result", callId: "x", output: out },
        { type: "text", text },
      ])!.missing;
    expect(financeLabel(prev as FinanceMeta)).toBe("Yahoo Finance · 2026-12-10 종가 (12-11 07:00 KST)");
    expect(
      missing("Yahoo Finance · 2026-12-11 종가 (12-12 06:59 KST) 기준 전날 환율은 1,459.40원이에요."),
    ).toEqual(["as_of"]);
    expect(
      missing("Yahoo Finance · 2026-12-10 종가 (12-11 07:00 KST) 기준 전날 환율은 1,459.40원이에요."),
    ).toEqual([]);
    expect(
      missing("Yahoo Finance · 2026-12-11 종가 (12-12 06:59 KST) 기준 환율은 1,462.35원이에요."),
    ).toEqual([]);
  });

  it("review round 7 (C5·C16): emphasis in or around a close label reads as the plain label — the same figures, the same pair", () => {
    const now = T("2026-12-12T11:00:00+09:00");
    const rate = marketStamp({
      market: "FX",
      t: T("2026-12-11T16:59:00-05:00"),
      now,
      source: "Yahoo Finance",
    });
    const prev = fxDayCloseStamp("Yahoo Finance", "2026-12-10", now);
    const out = finalize("fx_usdkrw", {
      pair: "USD/KRW",
      rate: val(1462.35, rate, "KRW per USD"),
      previous: val(1459.4, prev, "KRW per USD"),
    });
    const missing = (text: string) =>
      financeNote([
        { type: "tool_call", id: "x", name: "fx_usdkrw", input: {} },
        { type: "tool_result", callId: "x", output: out },
        { type: "text", text },
      ])!.missing;
    // The reviewer's two answers: Friday's label as a paragraph's header with its time in bold (a right answer), and
    // with its date in bold over Thursday's `previous` (a wrong one).
    expect(
      missing("Yahoo Finance · 2026-12-11 종가 (12-12 **06:59** KST) 기준\n- 환율 1,462.35원\n- 약 146만 원"),
    ).toEqual([]);
    expect(
      missing("Yahoo Finance · **2026-12-11 종가** (12-12 06:59 KST) 기준\n전날 환율은 1,459.40원이에요."),
    ).toEqual(["as_of"]);
    // Bold, italic, strike and code marks on the date, on the time and on the whole label: each reads as the plain one.
    const marked = (label: string) => {
      const time = label.match(/\d{2}:\d{2}/)![0];
      return ["**", "__", "*", "_", "~~", "`"].flatMap((k) => [
        `${k}${label.slice(0, 10)}${k}${label.slice(10)}`,
        label.replace(time, `${k}${time}${k}`),
        `${k}${label}${k}`,
      ]);
    };
    for (const v of marked("2026-12-11 종가 (12-12 06:59 KST)")) {
      expect(figuresOf(`Yahoo Finance · ${v} 기준`), v).toEqual([]);
      expect(missing(`Yahoo Finance · ${v} 기준\n- 환율 1,462.35원\n- 약 146만 원`), v).toEqual([]);
      expect(missing(`Yahoo Finance · ${v} 기준\n전날 환율은 1,459.40원이에요.`), v).toEqual(["as_of"]);
    }
    for (const v of marked("2026-12-10 종가 (12-11 07:00 KST)"))
      expect(missing(`Yahoo Finance · ${v} 기준 전날 환율은 1,459.40원이에요.`), v).toEqual([]);
    // A label of another pair stays another pair with emphasis in it (review round 2 ③).
    expect(missing("Yahoo Finance · **2026-12-12 종가** (12-12 06:59 KST) 환율 1,462.35원")).toEqual([
      "as_of",
    ]);
  });

  // ---- #310(1): the latest trading day's history row -------------------------------------------------------

  it("C9: 16:02 with a 15:56 last trade — the quote, the history's row and the chart's summary hold one stamp", async () => {
    const quote = await outOf("us_quote-after-close");
    const hist = await outOf("us_history-after-close");
    const want = {
      source: "Yahoo Finance",
      asOf: "2026-12-11T15:56:00-05:00",
      timeZone: "America/New_York",
      kind: "intraday",
      delayed: true,
      stale: true,
      queried: undefined,
    };
    const label = "Yahoo Finance · 2026-12-11 15:56 ET 장중 (지연)";
    expect(fields(quote.price)).toEqual(want);
    expect(rowsOf(hist)[0]!.date).toBe("2026-12-11");
    expect(fields(rowsOf(hist)[0])).toEqual(want);
    // #363: the quote's previous close is Thursday's close — its own line after the value's.
    expect(labelsOf(quote)).toEqual([label, "Yahoo Finance · 2026-12-10 16:00 ET 종가"]);
    expect(labelsOf(hist)[0]).toBe(label);
    // finance_chart over the same answer: the table's 기준 시각 and the last point carry the as-of part (the source
    // has its own column and line); the model's summary keeps the whole stamp, `stale` too, and the label.
    const f = fixtureOf("us_history-after-close");
    const svc = new FinanceService(replayWorker(f.exchanges).worker, async () => PROXY, {
      now: () => T(f.now),
    });
    const ds = await fetchDataset(
      { symbols: ["AAPL"], chart: "line", range: "1mo" },
      (tool, input) => svc.run(toolOf(tool), input),
      () => true,
      T(f.now),
    );
    if (!ds.ok) throw new Error(ds.code);
    const b = buildFinanceArtifacts(ds.data);
    const t = b.table.data;
    expect(t.rows.at(-1)![t.columns.indexOf("기준 시각")]).toBe("2026-12-11 15:56 ET 장중 (지연)");
    expect(t.rows.at(-1)![t.columns.indexOf("출처")]).toBe("Yahoo Finance");
    expect(b.chart.spec.series[0]!.asOf?.at(-1)).toBe("2026-12-11 15:56 ET 장중 (지연)");
    const summary = finalize("finance_chart", b.summary);
    const items = (summary as Record<string, unknown>).items as { lastClose: unknown }[];
    expect(fields(items[0]!.lastClose)).toEqual(want);
    expect(labelsOf(summary)).toContain(label);
    expect(JSON.stringify([quote, hist, b, summary])).not.toContain("2026-12-11 16:00 ET 종가");
  });

  it("C10: 16:20 with a 16:00:00 trade is the close in both; on the 13:00 early close 12:58 is 장중, 13:00:00 the close", async () => {
    const at = "2026-12-11T16:20:00-05:00";
    const hist = await outOf("us_history-after-close", withTrade("2026-12-11T16:00:00-05:00"), at);
    const quote = await outOf("us_quote-after-close", withTrade("2026-12-11T16:00:00-05:00"), at);
    expect(rowStamps(hist)[0]).toEqual({
      date: "2026-12-11",
      asOf: "2026-12-11T16:00:00-05:00",
      timeZone: "America/New_York",
      kind: "close",
      delayed: false,
    });
    expect(fields(rowsOf(hist)[0])).toEqual(fields(quote.price));
    expect(labelsOf(hist)[0]).toBe("Yahoo Finance · 2026-12-11 16:00 ET 종가");
    const early = await outOf("us_history-early-close");
    expect(rowStamps(early)[0]).toEqual({
      date: "2026-11-27",
      asOf: "2026-11-27T12:58:00-05:00",
      timeZone: "America/New_York",
      kind: "intraday",
      delayed: true,
      stale: true,
    });
    expect(labelsOf(early)[0]).toBe("Yahoo Finance · 2026-11-27 12:58 ET 장중 (지연)");
    const closed = await outOf("us_history-early-close", withTrade("2026-11-27T13:00:00-05:00"));
    expect(rowStamps(closed)[0]).toMatchObject({
      asOf: "2026-11-27T13:00:00-05:00",
      kind: "close",
      delayed: false,
    });
    // The day before Thanksgiving's Friday and the rest: closes as before.
    expect(rowStamps(early).slice(1)).toEqual(rowStamps(closed).slice(1));
  });

  it("C11: on Saturday a Friday 15:59:58 last trade is Friday's 장중 (지연) in the quote and in the history", async () => {
    const hist = await outOf("us_history-saturday-early");
    const f = fixtureOf("us_history-saturday-early");
    const q = await replay(
      "us_quote",
      [{ ...f.exchanges[0]!, url: f.exchanges[0]!.url.replace("range=1mo", "range=5d") }],
      { symbol: "AAPL" },
      f.now,
    );
    if (!q.result.ok) throw new Error(q.result.code);
    const quote = q.result.output as Record<string, unknown>;
    expect(rowsOf(hist)[0]!.date).toBe("2026-12-11");
    expect(fields(rowsOf(hist)[0])).toEqual(fields(quote.price));
    expect(rowStamps(hist)[0]).toMatchObject({
      asOf: "2026-12-11T15:59:58-05:00",
      kind: "intraday",
      delayed: true,
      stale: true,
    });
    expect(labelsOf(hist)[0]).toBe("Yahoo Finance · 2026-12-11 15:59 ET 장중 (지연)");
  });

  it("C17: no US trade time, or one of another trading day — the quote has no as-of (flagged), the history's latest row is 조회 기준 in ET", async () => {
    const none = await outOf("us_history-after-close", withTrade(undefined));
    expect(rowStamps(none)[0]).toEqual({
      date: "2026-12-11",
      asOf: "2026-12-11T16:02:00-05:00",
      timeZone: "America/New_York",
      kind: "intraday",
      delayed: true,
      stale: true,
      queried: true,
    });
    expect(labelsOf(none)[0]).toBe("Yahoo Finance · 2026-12-11 16:02 ET 조회 기준 장중 (지연)");
    expect(rowStamps(none)[1]).toMatchObject({
      date: "2026-12-10",
      asOf: "2026-12-10T16:00:00-05:00",
      kind: "close",
    });
    const quote = await outOf("us_quote-after-close", withTrade(undefined));
    expect(quote.price).toMatchObject({ asOf: null, metaMissing: ["asOf"] });
    expect(quote.warnings).toEqual(["finance_meta_missing"]);
    const other = await outOf("us_history-after-close", withTrade("2026-12-10T15:59:00-05:00"));
    expect(rowStamps(other)[0]).toEqual(rowStamps(none)[0]);
    // Review round 1: the quote over the same answer — the chart has Friday's bar, the trade is Thursday's: no as-of.
    const otherQuote = await outOf("us_quote-after-close", withTrade("2026-12-10T15:59:00-05:00"));
    expect(otherQuote.price).toMatchObject({ value: 346.1, asOf: null, metaMissing: ["asOf"] });
    expect(otherQuote.warnings).toEqual(["finance_meta_missing"]);
    // A source that lags (no bar of the latest trading day yet) keeps its own time — marked stale, as before.
    const lagging = await outOf("us_quote-after-close", (ex) => {
      const c = chartOf(withTrade("2026-12-10T15:59:00-05:00")(ex)[0]!);
      c.timestamp = c.timestamp.slice(0, -1);
      for (const q of c.indicators.quote) for (const k of Object.keys(q)) q[k] = q[k]!.slice(0, -1);
      return ex;
    });
    expect(lagging.price).toMatchObject({ asOf: "2026-12-10T15:59:00-05:00", kind: "intraday", stale: true });
  });

  it("review round 2 (C17): an empty bar of the latest day (a date, no price) is no bar of that day — a lagging quote keeps its time and change", async () => {
    // Friday's bar has no price yet; the source's last trade is Thursday 15:59 at 344.
    const empty = (ex: Exchange[]) => {
      const c = chartOf(withTrade("2026-12-10T15:59:00-05:00")(ex)[0]!);
      c.indicators.quote[0]!.close![4] = null;
      c.meta.regularMarketPrice = 344;
      return ex;
    };
    const quote = await outOf("us_quote-after-close", empty);
    expect(quote.price).toMatchObject({
      value: 344,
      asOf: "2026-12-10T15:59:00-05:00",
      kind: "intraday",
      delayed: true,
      stale: true,
    });
    expect(quote.change).toMatchObject({ value: 1.5 });
    expect(quote.warnings).toEqual([]);
    // The history leaves the empty bar out, as before; Thursday's row is no longer the latest day's.
    const hist = await outOf("us_history-after-close", empty);
    expect(rowsOf(hist).map((r) => r.date)).toEqual(["2026-12-10", "2026-12-09", "2026-12-08", "2026-12-07"]);
    expect(rowStamps(hist)[0]).toMatchObject({ asOf: "2026-12-10T16:00:00-05:00", kind: "close" });
  });

  /** The chart answer with any value as its last-trade time. */
  const withRawTrade = (v: unknown) => (ex: Exchange[]) => {
    chartOf(ex[0]!).meta.regularMarketTime = v;
    return ex;
  };

  it("review round 1 (C9·C17): a Yahoo time is whole seconds as a number in a Date's range — anything else is no time, never a crash", async () => {
    // 1797022800 is 2026-12-11 16:00 New York: as a number it is that day's close.
    const at = await outOf("us_history-after-close", withRawTrade(1797022800));
    expect(rowStamps(at)[0]).toMatchObject({ asOf: "2026-12-11T16:00:00-05:00", kind: "close" });
    // quoteSummary's `{ raw }` form of the same number reads the same.
    const raw = await outOf("us_quote-after-close", withRawTrade({ raw: 1797022800 }));
    expect(raw.price).toMatchObject({ asOf: "2026-12-11T16:00:00-05:00", kind: "close" });
    // Review round 2 ⑤: milliseconds read as seconds, the edge of what a Date holds, and years outside 1970–2099.
    for (const v of [
      "1797022800%",
      "1797022800",
      1797022800.5,
      1e13,
      -1e13,
      null,
      true,
      8640000000000,
      1796860800000,
      4102444800,
      -1,
    ]) {
      const hist = await outOf("us_history-after-close", withRawTrade(v));
      expect(rowStamps(hist)[0], String(v)).toMatchObject({
        asOf: "2026-12-11T16:02:00-05:00",
        queried: true,
      });
      const quote = await outOf("us_quote-after-close", withRawTrade(v));
      expect(quote.price, String(v)).toMatchObject({ asOf: null, metaMissing: ["asOf"] });
      expect(quote.warnings, String(v)).toEqual(["finance_meta_missing"]);
      const fxq = await outOf("fx_usdkrw-saturday-december", withRawTrade(v));
      expect(fxq.rate, String(v)).toMatchObject({ asOf: null, metaMissing: ["asOf"] });
    }
  });

  it("review round 1 (C12·C13): a Korean trade time must be a real date and time — 2026-06-31 does not roll over to July 1", async () => {
    // Wednesday 2026-07-01, asked 15:32: the quote says 15:30 on "June 31", which a lenient reader takes for July 1.
    const july = (tradedAt: string) => (ex: Exchange[]) => {
      const rows = ex.find((e) => e.url.includes("/price"))!.body as Record<string, unknown>[];
      rows[0]!.localTradedAt = "2026-07-01";
      rows[1]!.localTradedAt = "2026-06-30";
      rows[2]!.localTradedAt = "2026-06-29";
      return withQuote((b) => (b.localTradedAt = tradedAt))(ex);
    };
    const asked = "2026-07-01T15:32:00+09:00";
    const ok = await outOf("kr_history-after-close", july("2026-07-01T15:30:00+09:00"), asked);
    expect(rowStamps(ok)[0]).toMatchObject({
      date: "2026-07-01",
      asOf: "2026-07-01T15:30:00+09:00",
      kind: "close",
    });
    for (const bad of [
      "2026-06-31T15:30:00+09:00",
      "2026-02-29T15:30:00+09:00",
      "2026-07-01T24:00:00+09:00",
      "2026-07-01T15:60:00+09:00",
      "2026-07-01T15:30:60+09:00",
      "2026-07-01T15:30:00+24:00",
      "2026-07-01T15:30:00+09:60",
      // Review round 2 ④: a year Date.UTC would move (0099 → 1999), and years outside 1970–2099.
      "0099-07-01T15:30:00+09:00",
      "1969-07-01T15:30:00+09:00",
      "2100-07-01T15:30:00+09:00",
    ]) {
      const hist = await outOf("kr_history-after-close", july(bad), asked);
      expect(rowStamps(hist)[0], bad).toEqual({
        date: "2026-07-01",
        asOf: "2026-07-01T15:32:00+09:00",
        timeZone: "Asia/Seoul",
        kind: "intraday",
        delayed: true,
        stale: true,
        queried: true,
      });
      const f = fixtureOf("kr_history-after-close");
      const q = await replay(
        "kr_quote",
        july(bad)(structuredClone(f.exchanges)).filter((e) => e.url.endsWith("/basic")),
        { code: "005930" },
        asked,
      );
      if (!q.result.ok) throw new Error(q.result.code);
      const quote = q.result.output as Record<string, unknown>;
      expect(quote.price, bad).toMatchObject({ asOf: null, metaMissing: ["asOf"] });
      expect(quote.warnings, bad).toEqual(["finance_meta_missing"]);
    }
    // A history row whose date is no calendar date is left out (D3), as a row without a date.
    const badRow = await outOf("kr_history-after-close", (ex) => {
      const rows = ex.find((e) => e.url.includes("/price"))!.body as Record<string, unknown>[];
      rows[1]!.localTradedAt = "2026-02-30";
      return ex;
    });
    expect(rowsOf(badRow).map((r) => r.date)).toEqual(["2026-12-14", "2026-12-10"]);
    // Review round 2 ④: so is a row of a year outside 1970–2099 ("0099" would become 1999 in the conversions).
    const oldRow = await outOf("kr_history-after-close", (ex) => {
      const rows = ex.find((e) => e.url.includes("/price"))!.body as Record<string, unknown>[];
      rows[1]!.localTradedAt = "0099-12-11";
      return ex;
    });
    expect(rowsOf(oldRow).map((r) => r.date)).toEqual(["2026-12-14", "2026-12-10"]);
    expect(JSON.stringify(oldRow)).not.toMatch(/1999|0099/);
  });

  it("review round 1 (C3·C16): a daily bar without a valid time has no day — `previous` gets no as-of (flagged), the rows leave it out, no 1970", async () => {
    // The December Saturday: Thursday's bar (the previous close) with a `null` time.
    const undatedPrev = await outOf("fx_usdkrw-saturday-december", (ex) => {
      (chartOf(ex[0]!).timestamp as unknown[])[3] = null;
      return ex;
    });
    expect(undatedPrev.previous).toMatchObject({ value: 1459.4, asOf: null, metaMissing: ["asOf"] });
    expect(undatedPrev.warnings).toEqual(["finance_meta_missing"]);
    expect(JSON.stringify(undatedPrev)).not.toContain("1970");
    // Review round 2 ⑤: a time out of the supported years, or a day not over yet when asked — never "the time asked".
    for (const v of [8640000000000, 1796860800000, Math.floor(T("2026-12-20T00:00:00Z") / 1000)]) {
      const prev = await outOf("fx_usdkrw-saturday-december", (ex) => {
        (chartOf(ex[0]!).timestamp as unknown[])[3] = v;
        return ex;
      });
      expect(prev.previous, String(v)).toMatchObject({ value: 1459.4, asOf: null, metaMissing: ["asOf"] });
      expect(prev.warnings, String(v)).toEqual(["finance_meta_missing"]);
      // The time asked (Saturday 11:00 in Seoul = Friday 21:00 in New York) is never the previous close's as-of.
      expect(JSON.stringify(prev), String(v)).not.toMatch(/58910|275760|2026-12-11T21:00:00-05:00/);
    }
    // The year of daily closes: an undated bar (null, a string, out of range) is left out; the others are as they were.
    const before = rowsOf(await outOf("fx_usdkrw-range-dst"));
    for (const v of [null, "1764979200", 1e13]) {
      const rows = rowsOf(
        await outOf("fx_usdkrw-range-dst", (ex) => {
          (chartOf(ex[0]!).timestamp as unknown[])[2] = v;
          return ex;
        }),
      );
      expect(
        rows.map((r) => r.date),
        String(v),
      ).toEqual(before.map((r) => r.date).filter((d) => d !== "2026-07-15"));
      expect(JSON.stringify(rows), String(v)).not.toContain("1970");
    }
    // A US daily history with an undated bar: the row is left out, the call does not fail.
    const us = await outOf("us_history-after-close", (ex) => {
      (chartOf(ex[0]!).timestamp as unknown[])[1] = null;
      return ex;
    });
    expect(rowsOf(us).map((r) => r.date)).toEqual(["2026-12-11", "2026-12-10", "2026-12-09", "2026-12-07"]);
  });

  it("C12: a Korean session — the history's row takes the quote's trade (one label); without a confirmed trade it is 조회 기준", async () => {
    const hist = await outOf("kr_history-intraday");
    const f = fixtureOf("kr_history-intraday");
    const q = await replay(
      "kr_quote",
      f.exchanges.filter((e) => e.url.endsWith("/basic")),
      { code: "005930" },
      f.now,
    );
    if (!q.result.ok) throw new Error(q.result.code);
    const quote = q.result.output as Record<string, unknown>;
    expect(rowsOf(hist)[0]!.date).toBe("2026-12-14");
    expect(fields(rowsOf(hist)[0])).toEqual(fields(quote.price));
    expect(rowStamps(hist)[0]).toEqual({
      date: "2026-12-14",
      asOf: "2026-12-14T10:14:55+09:00",
      timeZone: "Asia/Seoul",
      kind: "intraday",
      delayed: false,
    });
    expect(labelsOf(quote)).toEqual(["네이버 증권 · 2026-12-14 10:14 KST 장중"]);
    expect(labelsOf(hist)[0]).toBe("네이버 증권 · 2026-12-14 10:14 KST 장중");
    const queried = {
      date: "2026-12-14",
      asOf: "2026-12-14T10:15:00+09:00",
      timeZone: "Asia/Seoul",
      kind: "intraday",
      delayed: true,
      queried: true,
    };
    const prices = (out: Record<string, unknown>) => rowsOf(out).map((r) => [r.date, r.close, r.volume]);
    for (const [what, edit] of [
      ["no quote answer", withoutQuote],
      ["HTTP 500", withQuote((_, e) => (e.status = 500))],
      ["another price", withQuote((b) => (b.closePrice = "207,000"))],
      ["a date without a time", withQuote((b) => (b.localTradedAt = "2026-12-14"))],
      ["a time without its offset", withQuote((b) => (b.localTradedAt = "2026-12-14T10:14:55"))],
      ["another trading day", withQuote((b) => (b.localTradedAt = "2026-12-11T15:30:00+09:00"))],
      ["another stock", withQuote((b) => (b.itemCode = "000660"))],
    ] as const) {
      const out = await outOf("kr_history-intraday", edit);
      expect(rowStamps(out)[0], what).toEqual(queried);
      expect(labelsOf(out)[0], what).toBe("네이버 증권 · 2026-12-14 10:15 KST 조회 기준 장중 (지연)");
      expect(prices(out), what).toEqual(prices(hist));
    }
    // A delay that is no finite number ≥ 0 is read as delayed — by the quote and by the history alike.
    const neg = withQuote((b) => ((b.stockExchangeType as Record<string, unknown>).delayTime = -5));
    const histNeg = await outOf("kr_history-intraday", neg);
    expect(rowStamps(histNeg)[0]).toEqual({ ...rowStamps(hist)[0], delayed: true });
    const qNeg = await replay(
      "kr_quote",
      neg(structuredClone(f.exchanges)).filter((e) => e.url.endsWith("/basic")),
      {
        code: "005930",
      },
      f.now,
    );
    if (!qNeg.result.ok) throw new Error(qNeg.result.code);
    expect(fields((qNeg.result.output as Record<string, unknown>).price)).toEqual(fields(rowsOf(histNeg)[0]));
  });

  it("C12: the quote's round cannot be had — the proxy, an exception, the time — the history still comes, 조회 기준; a refused redirect ends the call", async () => {
    const f = fixtureOf("kr_history-intraday");
    const base = replayWorker(f.exchanges).worker;
    const quoteJob = (job: { steps: { url: string }[] }) => job.steps.some((x) => x.url.endsWith("/basic"));
    const call = (worker: FinanceWorker, proxyFor = async () => PROXY, now = () => T(f.now)) =>
      new FinanceService(worker, proxyFor, { now }).run(toolOf("kr_history"), f.input);
    const queried = async (r: Promise<Awaited<ReturnType<typeof call>>>) => {
      const res = await r;
      if (!res.ok) throw new Error(res.code);
      const out = res.output as Record<string, unknown>;
      expect(rowStamps(out)[0]).toMatchObject({ asOf: "2026-12-14T10:15:00+09:00", queried: true });
      expect(rowsOf(out)).toHaveLength(3);
    };
    let proxies = 0;
    await queried(
      call(base, async () => {
        if (++proxies > 1) throw new Error("no proxy for the second round");
        return PROXY;
      }),
    );
    await queried(
      call(async (job, proxy) => {
        if (quoteJob(job)) throw new Error("the worker failed");
        return base(job, proxy);
      }),
    );
    // The call's 60 seconds are spent when the quote would be asked (the clock: the call, round 1, then late).
    let reads = 0;
    await queried(call(base, undefined, () => T(f.now) + (reads++ < 2 ? 0 : 61_000)));
    // A redirect to another host is refused — never read as "no answer".
    const away = "https://example.com/elsewhere";
    const refused = await call(async (job, proxy) =>
      quoteJob(job)
        ? {
            ok: true,
            responses: [],
            pause: {
              reason: "redirect",
              step: 0,
              url: away,
              request: { url: away, target: "/elsewhere", headers: {} },
              jar: [],
              vars: [],
              seen: [],
            },
          }
        : base(job, proxy),
    );
    expect(refused).toEqual({ ok: false, code: "finance_blocked" });
  });

  it("review round 2 (C14): a weekly or monthly bar without a time — the others keep their own periods; a period whose end can't be told has no as-of", async () => {
    const asked = "2026-12-11T16:02:00-05:00";
    const weeks = [
      { t: "2026-11-16T09:30:00-05:00", close: 340 },
      { t: "2026-11-23T09:30:00-05:00", close: 342 },
      { t: "2026-11-30T09:30:00-05:00", close: 345 },
      { t: "2026-12-07T09:30:00-05:00", close: 347.5 },
    ];
    const months = [
      { t: "2026-09-01T09:30:00-04:00", close: 320 },
      { t: "2026-10-01T09:30:00-04:00", close: 330 },
      { t: "2026-11-02T09:30:00-05:00", close: 340 },
      { t: "2026-12-01T09:30:00-05:00", close: 347.5 },
    ];
    const history = async (range: string, interval: string, bars: typeof weeks, undated: number) => {
      const body = yahooChart("AAPL", bars, "2026-12-11T15:56:00-05:00");
      (body.chart.result[0]!.timestamp as unknown[])[undated] = null;
      const r = await replay(
        "us_history",
        [chartExchange("AAPL", range, interval, body)],
        { symbol: "AAPL", range, interval },
        asked,
      );
      if (!r.result.ok) throw new Error(r.result.code);
      return r.result.output as Record<string, unknown>;
    };
    const unknown = { timeZone: "America/New_York", kind: "close", delayed: false, asOf: null };
    // The running week has no time: the week before is not that week's latest value — its end is unknown.
    const lastWeek = await history("3mo", "1wk", weeks, 3);
    expect(rowStamps(lastWeek)).toEqual([
      { date: "2026-11-30", ...unknown },
      {
        date: "2026-11-23",
        asOf: "2026-11-27T13:00:00-05:00",
        timeZone: "America/New_York",
        kind: "close",
        delayed: false,
      },
      {
        date: "2026-11-16",
        asOf: "2026-11-20T16:00:00-05:00",
        timeZone: "America/New_York",
        kind: "close",
        delayed: false,
      },
    ]);
    expect(lastWeek.warnings).toEqual(["finance_meta_missing"]);
    // A week in the middle has no time: the week before it does not take a later week's close.
    const midWeek = await history("3mo", "1wk", weeks, 1);
    expect(rowStamps(midWeek).map((r) => [r.date, r.asOf])).toEqual([
      ["2026-12-07", "2026-12-11T15:56:00-05:00"],
      ["2026-11-30", "2026-12-04T16:00:00-05:00"],
      ["2026-11-16", null],
    ]);
    // The same for months: November is not "12/11 15:56", October is not November's close.
    const lastMonth = await history("6mo", "1mo", months, 3);
    expect(rowStamps(lastMonth).map((r) => [r.date, r.asOf])).toEqual([
      ["2026-11-02", null],
      ["2026-10-01", "2026-10-30T16:00:00-04:00"],
      ["2026-09-01", "2026-09-30T16:00:00-04:00"],
    ]);
    const midMonth = await history("6mo", "1mo", months, 2);
    expect(rowStamps(midMonth).map((r) => [r.date, r.asOf])).toEqual([
      ["2026-12-01", "2026-12-11T15:56:00-05:00"],
      ["2026-10-01", null],
      ["2026-09-01", "2026-09-30T16:00:00-04:00"],
    ]);
    // A next start after the time asked, or not after the bar's own start, is no boundary either.
    const future = [...weeks];
    future[2] = { t: "2027-01-04T09:30:00-05:00", close: 345 };
    const body = yahooChart("AAPL", future, "2026-12-11T15:56:00-05:00");
    const r = await replay(
      "us_history",
      [chartExchange("AAPL", "3mo", "1wk", body)],
      { symbol: "AAPL", range: "3mo", interval: "1wk" },
      asked,
    );
    if (!r.result.ok) throw new Error(r.result.code);
    expect(rowStamps(r.result.output as Record<string, unknown>).map((x) => [x.date, x.asOf])).toEqual([
      ["2026-12-07", "2026-12-11T15:56:00-05:00"],
      ["2027-01-04", null],
      ["2026-11-23", null],
      ["2026-11-16", "2026-11-20T16:00:00-05:00"],
    ]);
  });

  it("review round 2 (C12): the history takes the quote's trade only from a stock or ETF answer — the quote tools' own check", async () => {
    const f = fixtureOf("kr_history-intraday");
    for (const [what, edit] of [
      ["an index answer", withQuote((b) => (b.stockEndType = "index"))],
      ["no type", withQuote((b) => delete b.stockEndType)],
    ] as const) {
      const hist = await outOf("kr_history-intraday", edit);
      expect(rowStamps(hist)[0], what).toMatchObject({ asOf: "2026-12-14T10:15:00+09:00", queried: true });
      const q = await replay(
        "kr_quote",
        edit(structuredClone(f.exchanges)).filter((e) => e.url.endsWith("/basic")),
        { code: "005930" },
        f.now,
      );
      expect(q.result, what).toEqual({ ok: false, code: "finance_not_found" });
    }
    // An ETF's answer confirms its trade as before (the history serves ETFs too).
    const etf = await outOf(
      "kr_history-intraday",
      withQuote((b) => (b.stockEndType = "etf")),
    );
    expect(rowStamps(etf)[0]).toMatchObject({ asOf: "2026-12-14T10:14:55+09:00", kind: "intraday" });
  });

  it("C13: after the Korean close — 15:19:59 stays 장중 (지연), 15:30:00 is the close; on Saturday without the quote, 조회 기준", async () => {
    const after = await outOf("kr_history-after-close");
    expect(rowStamps(after)[0]).toEqual({
      date: "2026-12-14",
      asOf: "2026-12-14T15:19:59+09:00",
      timeZone: "Asia/Seoul",
      kind: "intraday",
      delayed: true,
      stale: true,
    });
    expect(labelsOf(after)[0]).toBe("네이버 증권 · 2026-12-14 15:19 KST 장중 (지연)");
    const closed = await outOf(
      "kr_history-after-close",
      withQuote((b) => (b.localTradedAt = "2026-12-14T15:30:00+09:00")),
    );
    expect(rowStamps(closed)[0]).toEqual({
      date: "2026-12-14",
      asOf: "2026-12-14T15:30:00+09:00",
      timeZone: "Asia/Seoul",
      kind: "close",
      delayed: false,
    });
    const unconfirmed = await outOf("kr_history-after-close", withoutQuote);
    expect(labelsOf(unconfirmed)[0]).toBe("네이버 증권 · 2026-12-14 15:32 KST 조회 기준 장중 (지연)");
    // Saturday: Friday's row with the quote's after-close trade is Friday's close (the `kr_history` fixture) …
    const sat = await outOf("kr_history");
    expect(rowStamps(sat)[0]).toEqual({
      date: "2026-11-13",
      asOf: "2026-11-13T15:30:00+09:00",
      timeZone: "Asia/Seoul",
      kind: "close",
      delayed: false,
    });
    // … and without the quote it is not confirmed: 조회 기준, its date the day asked; the other rows as before.
    const satNone = await outOf("kr_history", withoutQuote);
    expect(rowStamps(satNone)[0]).toEqual({
      date: "2026-11-13",
      asOf: "2026-11-14T11:00:00+09:00",
      timeZone: "Asia/Seoul",
      kind: "intraday",
      delayed: true,
      stale: true,
      queried: true,
    });
    expect(labelsOf(satNone)[0]).toBe("네이버 증권 · 2026-11-14 11:00 KST 조회 기준 장중 (지연)");
    expect(rowStamps(satNone).slice(1)).toEqual(rowStamps(sat).slice(1));
  });
});

// ---- #363: the previous close of a US quote and index ----------------------------------------------------------

describe("#363: a US quote's and index's previous close is the close of the day its value is from", () => {
  type Quote = Record<string, unknown>;
  type ChartResult = {
    meta: Record<string, unknown>;
    timestamp: unknown[];
    indicators: { quote: Record<string, unknown[]>[]; adjclose?: { adjclose: unknown[] }[] };
  };
  const chartResult = (ex: Exchange[]) =>
    (ex[0]!.body as { chart: { result: ChartResult[] } }).chart.result[0]!;
  const sec = (iso: string) => Math.floor(T(iso) / 1000);
  /** Removes bar `k` from every per-bar array of the answer. */
  const dropBar = (r: ChartResult, k: number) => {
    r.timestamp.splice(k, 1);
    for (const col of Object.values(r.indicators.quote[0]!)) col.splice(k, 1);
    for (const a of r.indicators.adjclose ?? []) a.adjclose.splice(k, 1);
  };
  /** Appends a bar (its prices all `close`). */
  const addBar = (r: ChartResult, iso: string, close: number) => {
    r.timestamp.push(sec(iso));
    for (const [key, col] of Object.entries(r.indicators.quote[0]!))
      col.push(key === "volume" ? 1000 : close);
    for (const a of r.indicators.adjclose ?? []) a.adjclose.push(close);
  };
  const noTrade = (r: ChartResult) => {
    delete r.meta.regularMarketTime;
  };
  /** A fixture's call, its chart answer edited first (on a copy). */
  async function quoteOf(name: string, edit: (r: ChartResult) => void = () => {}): Promise<Quote> {
    const f = fixtures.find((x) => x.name === name)!.fixture;
    const exchanges = structuredClone(f.exchanges) as Exchange[];
    edit(chartResult(exchanges));
    const r = await replay(f.tool, exchanges, f.input, f.now);
    if (!r.result.ok) throw new Error(r.result.code);
    return r.result.output as Quote;
  }
  type Want = { asOf: string | null; kind: string; delayed: boolean; stale?: true; metaMissing?: string[] };
  /** The stamp fields of a value, as the case table states them. */
  const stampOf = (v: unknown): Want => {
    const o = v as Record<string, unknown>;
    return {
      asOf: o.asOf as string | null,
      kind: o.kind as string,
      delayed: o.delayed as boolean,
      ...(o.stale ? { stale: true as const } : {}),
      ...(o.metaMissing ? { metaMissing: o.metaMissing as string[] } : {}),
    };
  };
  /** A day's close: 16:00 ET, or the early close's time (all these days are in New York winter time). */
  const closeOf = (day: string, hhmm = "16:00"): Want => ({
    asOf: `${day}T${hhmm}:00-05:00`,
    kind: "close",
    delayed: false,
  });
  /** No as-of: the value is kept, flagged (`finance_meta_missing`). */
  const UNKNOWN: Want = { asOf: null, kind: "close", delayed: false, metaMissing: ["asOf"] };
  const INTRADAY_1113: Want = { asOf: "2026-11-13T11:14:30-05:00", kind: "intraday", delayed: true };
  const FRIDAY_1113 = closeOf("2026-11-13");
  const labelOf = (w: Want) =>
    financeLabel({ source: "Yahoo Finance", timeZone: "America/New_York", ...w } as FinanceMeta);
  const timesNull = (r: ChartResult, ks: number[]) => {
    for (const k of ks) r.timestamp[k] = null;
  };
  const closesNull = (r: ChartResult, ks: number[]) => {
    for (const k of ks) r.indicators.quote[0]!.close![k] = null;
  };
  const noFields = (r: ChartResult) => {
    delete r.meta.previousClose;
    delete r.meta.chartPreviousClose;
  };

  /**
   * The spec's case table (명세 v2 '정답 기준', C12): the way the value is chosen — (가) the trade time gives the
   * value's trading day D, (나) it does not — and the row of what was chosen. `price` is what the code before #363
   * gives the current value for the same input (supplement ①).
   */
  type Case = {
    cell: string;
    fixture: string;
    edit?: (r: ChartResult) => void;
    prev: { value: number | null } & Want;
    price: Want;
  };
  const CASES: Case[] = [
    {
      cell: "가·1a",
      fixture: "us_quote-intraday",
      prev: { value: 351.2, ...closeOf("2026-11-12") },
      price: INTRADAY_1113,
    },
    {
      cell: "가·1a",
      fixture: "us_index",
      prev: { value: 7140.2, ...closeOf("2026-11-12") },
      price: FRIDAY_1113,
    },
    {
      cell: "가·1b",
      fixture: "us_quote-thanksgiving",
      prev: { value: 350.25, ...closeOf("2026-11-25") },
      price: closeOf("2026-11-27", "13:00"),
    },
    {
      cell: "가·1c",
      fixture: "us_quote-after-early-close",
      prev: { value: 352.1, ...closeOf("2026-11-27", "13:00") },
      price: { asOf: "2026-11-30T10:59:00-05:00", kind: "intraday", delayed: true },
    },
    {
      cell: "가·1d",
      fixture: "us_quote-intraday",
      edit: (r) => dropBar(r, 3),
      prev: { value: 348.51, ...closeOf("2026-11-11") },
      price: INTRADAY_1113,
    },
    {
      cell: "가·2",
      fixture: "us_quote-intraday",
      edit: (r) => {
        r.timestamp[3] = sec("2026-11-07T09:30:00-05:00");
      },
      prev: { value: 351.2, ...UNKNOWN },
      price: INTRADAY_1113,
    },
    {
      cell: "가·3",
      fixture: "us_quote-intraday",
      edit: (r) => {
        dropBar(r, 4);
        addBar(r, "2026-11-16T09:30:00-05:00", 352);
        r.meta.regularMarketTime = sec("2026-11-17T10:00:00-05:00");
      },
      prev: { value: 352, ...UNKNOWN },
      price: { asOf: "2026-11-17T10:00:00-05:00", kind: "intraday", delayed: true, stale: true },
    },
    {
      cell: "가·5",
      fixture: "us_quote-intraday",
      edit: (r) => {
        timesNull(r, [0, 1, 2, 3]);
        r.meta.previousClose = 351.2;
      },
      prev: { value: 351.2, ...UNKNOWN },
      price: INTRADAY_1113,
    },
    {
      cell: "가·5",
      fixture: "us_index",
      edit: (r) => {
        timesNull(r, [0, 1, 2, 3]);
        r.meta.previousClose = 7140.2;
      },
      prev: { value: 7140.2, ...UNKNOWN },
      price: FRIDAY_1113,
    },
    {
      cell: "가·6",
      fixture: "us_quote-intraday",
      edit: (r) => {
        timesNull(r, [0, 1, 2, 3]);
        noFields(r);
      },
      prev: { value: null, ...UNKNOWN },
      price: INTRADAY_1113,
    },
    {
      // Supplement ③: a price too large to be a finite number — no value, so no day to stamp either.
      cell: "가·6",
      fixture: "us_quote-intraday",
      edit: (r) => {
        r.indicators.quote[0]!.close![3] = "9".repeat(400);
      },
      prev: { value: null, ...UNKNOWN },
      price: INTRADAY_1113,
    },
    {
      cell: "나·1a",
      fixture: "us_quote-after-close",
      edit: noTrade,
      prev: { value: 344, ...closeOf("2026-12-10") },
      price: UNKNOWN,
    },
    {
      // The trade disagrees with the bars (another trading day): the current value has no as-of (C17), as above.
      cell: "나·1a",
      fixture: "us_quote-after-close",
      edit: (r) => {
        r.meta.regularMarketTime = sec("2026-12-10T15:59:00-05:00");
      },
      prev: { value: 344, ...closeOf("2026-12-10") },
      price: UNKNOWN,
    },
    {
      cell: "나·1c",
      fixture: "us_quote-after-early-close",
      edit: noTrade,
      prev: { value: 352.1, ...closeOf("2026-11-27", "13:00") },
      price: UNKNOWN,
    },
    {
      cell: "나·2",
      fixture: "us_quote-after-close",
      edit: (r) => {
        noTrade(r);
        r.timestamp[3] = sec("2026-12-06T09:30:00-05:00");
      },
      prev: { value: 344, ...UNKNOWN },
      price: UNKNOWN,
    },
    {
      cell: "나·3",
      fixture: "us_quote-intraday",
      edit: (r) => {
        noTrade(r);
        addBar(r, "2026-11-16T09:30:00-05:00", 352);
      },
      prev: { value: 350.4, ...UNKNOWN },
      price: UNKNOWN,
    },
    {
      cell: "나·4",
      fixture: "us_quote-after-close",
      edit: (r) => {
        noTrade(r);
        r.timestamp[3] = null;
      },
      prev: { value: 344, ...UNKNOWN },
      price: UNKNOWN,
    },
    {
      cell: "나·5",
      fixture: "us_quote-after-close",
      edit: (r) => {
        noTrade(r);
        closesNull(r, [0, 1, 2, 3]);
        r.meta.previousClose = 344;
      },
      prev: { value: 344, ...UNKNOWN },
      price: UNKNOWN,
    },
    {
      cell: "나·6",
      fixture: "us_quote-after-close",
      edit: (r) => {
        noTrade(r);
        closesNull(r, [0, 1, 2, 3]);
        noFields(r);
      },
      prev: { value: null, ...UNKNOWN },
      price: UNKNOWN,
    },
  ];

  it("C12: the cases are the spec's table — 15 cells, (가) 1a·1b·1c·1d·2·3·5·6 and (나) 1a·1c·2·3·4·5·6", () => {
    expect([...new Set(CASES.map((c) => c.cell))].sort()).toEqual(
      [
        "가·1a",
        "가·1b",
        "가·1c",
        "가·1d",
        "가·2",
        "가·3",
        "가·5",
        "가·6",
        "나·1a",
        "나·1c",
        "나·2",
        "나·3",
        "나·4",
        "나·5",
        "나·6",
      ].sort(),
    );
  });

  it("C7 ①: the current value, its change and change percent keep the stamp the code before #363 gives them", async () => {
    for (const c of CASES) {
      const out = await quoteOf(c.fixture, c.edit);
      const what = `${c.cell} ${c.fixture}`;
      expect(stampOf(out.price), what).toEqual(c.price);
      expect(stampOf(out.change), what).toEqual(c.price);
      expect(stampOf(out.changePercent), what).toEqual(c.price);
    }
  });

  it("C7·C8·C12: the previous close of each case — that day's close, or kept without an as-of and flagged", async () => {
    for (const c of CASES) {
      const out = await quoteOf(c.fixture, c.edit);
      const what = `${c.cell} ${c.fixture}`;
      const { value, ...want } = c.prev;
      const prev = out.previousClose as Record<string, unknown>;
      expect(prev.value, what).toBe(value);
      expect(stampOf(prev), what).toEqual(want);
      expect(prev, what).toMatchObject({ source: "Yahoo Finance", timeZone: "America/New_York" });
      expect(prev, what).not.toHaveProperty("stale");
      const unknown = c.prev.asOf === null || c.price.asOf === null;
      expect(out.warnings, what).toEqual(unknown ? ["finance_meta_missing"] : []);
      // Supplement ②: a line per complete stamp — two normally, one when one is unknown, none when both are.
      const labels = [c.price, want].filter((w) => w.asOf !== null).map(labelOf);
      expect(
        (out.sources as { label: string }[]).map((s) => s.label),
        what,
      ).toEqual(labels);
    }
  });

  it("C1~C6: the fixtures — the previous close's own label, the current value's as before, two source lines", async () => {
    const cases: [string, string, string][] = [
      [
        "us_quote-intraday",
        "Yahoo Finance · 2026-11-13 11:14 ET 장중 (지연)",
        "Yahoo Finance · 2026-11-12 16:00 ET 종가",
      ],
      [
        "us_quote-after-close",
        "Yahoo Finance · 2026-12-11 15:56 ET 장중 (지연)",
        "Yahoo Finance · 2026-12-10 16:00 ET 종가",
      ],
      [
        "us_quote-saturday",
        "Yahoo Finance · 2026-11-13 16:00 ET 종가",
        "Yahoo Finance · 2026-11-12 16:00 ET 종가",
      ],
      [
        "us_quote-thanksgiving",
        "Yahoo Finance · 2026-11-27 13:00 ET 종가",
        "Yahoo Finance · 2026-11-25 16:00 ET 종가",
      ],
      [
        "us_quote-after-early-close",
        "Yahoo Finance · 2026-11-30 10:59 ET 장중 (지연)",
        "Yahoo Finance · 2026-11-27 13:00 ET 종가",
      ],
      ["us_index", "Yahoo Finance · 2026-11-13 16:00 ET 종가", "Yahoo Finance · 2026-11-12 16:00 ET 종가"],
    ];
    for (const [name, current, previous] of cases) {
      const out = await quoteOf(name);
      expect(labelOf(stampOf(out.previousClose)), name).toBe(previous);
      for (const k of ["price", "change", "changePercent"])
        expect(labelOf(stampOf(out[k])), `${name} ${k}`).toBe(current);
      expect(
        (out.sources as { label: string }[]).map((s) => s.label),
        name,
      ).toEqual([current, previous]);
      expect(out.warnings, name).toEqual([]);
    }
    // The lagging source after the close (C2): the current value stays stale; the previous close never is.
    const late = await quoteOf("us_quote-after-close");
    expect(late.price).toMatchObject({ stale: true });
    expect(late.previousClose).not.toHaveProperty("stale");
  });

  it("C9: the answer check asks for the previous close's own date", async () => {
    const out = await quoteOf("us_quote-intraday");
    const missing = (text: string) =>
      financeNote([
        { type: "tool_call", id: "q", name: "us_quote", input: { symbol: "AAPL" } },
        { type: "tool_result", callId: "q", output: out },
        { type: "text", text },
      ])!.missing;
    expect(missing("Yahoo Finance · 2026-11-12 16:00 ET 종가 기준 전일 종가는 351.20달러예요.")).toEqual([]);
    expect(missing("전일 종가 351.20달러 (Yahoo Finance · 2026-11-13 11:14 ET 장중 (지연))")).toEqual([
      "as_of",
    ]);
    expect(missing("Yahoo Finance · 2026-11-13 11:14 ET 장중 (지연) 기준 지금 값은 350.40달러예요.")).toEqual(
      [],
    );
  });
});

// ---- #369 (#379): a daily row of a day that has no close; the zone words ----------------------------------------

describe("#369: only a trading day whose session is over has a close; the zone words of a right answer", () => {
  const usRows = (days: string[], now: string, trade: string) =>
    replay(
      "us_history",
      [
        chartExchange(
          "AAPL",
          "1mo",
          "1d",
          yahooChart(
            "AAPL",
            days.map((d, i) => ({
              t: isoLocal(zonedInstant(d, "09:30", "America/New_York"), "America/New_York"),
              close: 340 + i,
            })),
            trade,
          ),
        ),
      ],
      { symbol: "AAPL", range: "1mo", interval: "1d" },
      now,
    );
  /** A Korean history of these days (oldest first); no quote answer, so the latest trading day's row is 조회 기준. */
  const krRows = (days: string[], now: string) =>
    replay(
      "kr_history",
      [
        {
          url: `https://m.stock.naver.com/api/stock/005930/price?pageSize=${days.length}&page=1`,
          status: 200,
          contentType: "application/json",
          body: days
            .map((d, i) => ({
              localTradedAt: d,
              closePrice: `${200 + i},000`,
              accumulatedTradingVolume: 1000,
            }))
            .reverse(),
        },
      ],
      { code: "005930", days: days.length },
      now,
    );
  const US = "Yahoo Finance";
  const KR = "네이버 증권";

  // Each case: the days (oldest first), the one without a close, its price, the source and the labels of the others.
  const cases: [string, () => ReturnType<typeof replay>, string, number, string, string[]][] = [
    [
      "US, a Saturday (asked on Sunday)",
      () =>
        usRows(
          ["2026-12-10", "2026-12-11", "2026-12-12"],
          "2026-12-13T12:00:00-05:00",
          "2026-12-11T16:00:00-05:00",
        ),
      "2026-12-12",
      342,
      US,
      ["2026-12-11 16:00 ET 종가", "2026-12-10 16:00 ET 종가"],
    ],
    [
      "US, Thanksgiving between a trading day and an early close",
      () =>
        usRows(
          ["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"],
          "2026-11-30T17:00:00-05:00",
          "2026-11-30T16:00:00-05:00",
        ),
      "2026-11-26",
      341,
      US,
      ["2026-11-30 16:00 ET 종가", "2026-11-27 13:00 ET 종가", "2026-11-25 16:00 ET 종가"],
    ],
    [
      "US, today before the open",
      () =>
        usRows(
          ["2026-12-10", "2026-12-11", "2026-12-14"],
          "2026-12-14T08:00:00-05:00",
          "2026-12-11T16:00:00-05:00",
        ),
      "2026-12-14",
      342,
      US,
      ["2026-12-11 16:00 ET 종가", "2026-12-10 16:00 ET 종가"],
    ],
    [
      "Korea, a Sunday",
      () => krRows(["2026-12-10", "2026-12-11", "2026-12-13", "2026-12-14"], "2026-12-14T16:00:00+09:00"),
      "2026-12-13",
      202000,
      KR,
      [
        "2026-12-14 16:00 KST 조회 기준 장중 (지연)",
        "2026-12-11 15:30 KST 종가",
        "2026-12-10 15:30 KST 종가",
      ],
    ],
    [
      "Korea, Hangeul Day",
      () => krRows(["2026-10-08", "2026-10-09", "2026-10-12", "2026-10-13"], "2026-10-13T16:00:00+09:00"),
      "2026-10-09",
      201000,
      KR,
      [
        "2026-10-13 16:00 KST 조회 기준 장중 (지연)",
        "2026-10-12 15:30 KST 종가",
        "2026-10-08 15:30 KST 종가",
      ],
    ],
    [
      "Korea, today before the open",
      () => krRows(["2026-12-10", "2026-12-11", "2026-12-14"], "2026-12-14T08:00:00+09:00"),
      "2026-12-14",
      202000,
      KR,
      ["2026-12-14 08:00 KST 조회 기준 장중 (지연)", "2026-12-10 15:30 KST 종가"],
    ],
  ];
  for (const [what, call, day, price, source, labels] of cases)
    it(`C1: ${what} — the price stays, no as-of, no source line, the warning; the days around it as before`, async () => {
      const { result } = await call();
      if (!result.ok) throw new Error(result.code);
      const out = result.output as Record<string, unknown>;
      const rows = out.rows as Record<string, unknown>[];
      const row = rows.find((r) => r.date === day)!;
      expect(row).toMatchObject({
        close: price,
        asOf: null,
        kind: "close",
        delayed: false,
        metaMissing: ["asOf"],
      });
      expect(rows.filter((r) => r.metaMissing)).toEqual([row]);
      expect((out.sources as { label: string }[]).map((s) => s.label)).toEqual(
        labels.map((l) => `${source} · ${l}`),
      );
      expect(out.warnings).toEqual(["finance_meta_missing"]);
      const name = String(out.tool);
      const note = financeNote([
        { type: "tool_call", id: "h", name, input: {} },
        { type: "tool_result", callId: "h", output: out },
        { type: "text", text: "조회했어요." },
      ])!;
      expect(note.missing).toContain("tool_meta");
    });

  const now = T("2026-12-15T10:15:00+09:00");
  const usNow = T("2026-12-15T10:15:00-05:00");
  const stamp = (market: "KRX" | "US" | "FX", t: string, at: number, source: string) =>
    marketStamp({ market, t: T(t), now: at, source });
  const kr = stamp("KRX", "2026-12-15T10:14:00+09:00", now, KR);
  const us = stamp("US", "2026-12-15T10:14:00-05:00", usNow, US);
  const fx = stamp("FX", "2026-12-15T09:58:00+09:00", now, US);
  const check = (text: string, s: typeof kr) =>
    checkAnswer(
      text,
      financeEvidence([
        { type: "tool_call", id: "x", name: "us_quote", input: {} },
        { type: "tool_result", callId: "x", output: finalize("us_quote", { price: val(1462.35, s) }) },
      ]),
    );

  it("C3: 한국 시각 and 미국 동부 시간·시각 name the zone — for a stock and the exchange rate; a place alone does not", () => {
    for (const [text, s] of [
      ["네이버 증권 한국 시각 12월 15일 10:14 기준 1,462.35원", kr],
      ["Yahoo Finance 미국 동부 시간 12월 15일 10:14 기준 1,462.35달러", us],
      ["Yahoo Finance 미국 동부 시각 12월 15일 10:14 기준 1,462.35달러", us],
      ["Yahoo Finance 한국 시각 12월 15일 9:58 기준 환율 1,462.35원", fx],
      ["Yahoo Finance 미국 동부 시간 12월 14일 19:58 기준 환율 1,462.35원", fx],
      ["Yahoo Finance 미국 동부 시각 12월 14일 19:58 기준 환율 1,462.35원", fx],
      // Whatever follows the words (the user's decision, as for 한국 시간): any particle.
      ["시각은 한국 시각으로만 표시합니다. 네이버 증권 12월 15일 10:14 기준 주가는 1,462.35원입니다.", kr],
      ["Yahoo Finance에 따르면 미국 동부 시간으론 12월 15일 10:14 기준 주가는 1,462.35달러입니다.", us],
      ["Yahoo Finance에 따르면 미국 동부 시각으론 12월 15일 10:14 기준 주가는 1,462.35달러입니다.", us],
      ["시각은 한국 시각으로만 표시합니다. Yahoo Finance 12월 15일 9:58 기준 환율은 1,462.35원입니다.", fx],
      ["Yahoo Finance에 따르면 미국 동부 시간으론 12월 14일 19:58 기준 환율은 1,462.35원입니다.", fx],
      ["Yahoo Finance에 따르면 미국 동부 시각으론 12월 14일 19:58 기준 환율은 1,462.35원입니다.", fx],
    ] as const)
      expect(check(text, s), text).toEqual([]);
    for (const [text, s] of [
      ["네이버 증권 12월 15일 10:14 기준 1,462.35원", kr],
      ["네이버 증권 한국 시각 12월 15일 기준 1,462.35원", kr],
      ["Yahoo Finance 12월 15일 10:14 기준 1,462.35달러", us],
      ["Yahoo Finance 12월 15일 10:14 기준 미국 동부 출장비는 1,462.35달러", us],
      ["Yahoo Finance 12월 14일 19:58 기준 환율 1,462.35원", fx],
      ["Yahoo Finance 12월 14일 19:58 기준 미국 동부 출장비는 환율 1,462.35원으로 계산했어요.", fx],
    ] as const)
      expect(check(text, s), text).toEqual(["as_of"]);

    // The words read before #369 are as they were, whatever follows.
    for (const after of ["", " 기준", "이었고", "외 거래"]) {
      expect(check(`네이버 증권 12월 15일 10:14 한국 시간${after} 1,462.35`, kr), after).toEqual([]);
      expect(check(`Yahoo Finance 12월 15일 10:14 미 동부 시간${after} 1,462.35`, us), after).toEqual([]);
    }
  });

  it("C3 알려진 한계: 미국 동부 시간외 거래 is read as the zone — an answer without its zone gets no warning", () => {
    expect(check("Yahoo Finance 12월 15일 10:14 미국 동부 시간외 거래 1,462.35달러", us)).toEqual([]);
    expect(check("Yahoo Finance 환율 12월 14일 19:58 미국 동부 시간외 거래 1,462.35원", fx)).toEqual([]);
  });
});

// ---- #369 (C4): the digits of an indicator's name ---------------------------------------------------------------

describe("#369 (C4): the numbers in an indicator's name are not checked; every other number is, as before", () => {
  const stamp = marketStamp({
    market: "US",
    t: T("2026-11-13T16:00:00-05:00"),
    now: T("2026-11-14T09:00:00-05:00"),
    source: "Yahoo Finance",
  });
  const check = (text: string, input: Record<string, string> = {}) =>
    checkAnswer(
      text,
      financeEvidence([
        { type: "tool_call", id: "x", name: "us_quote", input },
        { type: "tool_result", callId: "x", output: finalize("us_quote", { price: val(349.8, stamp) }) },
      ]),
    );
  const BOTH = ["source", "as_of"];
  const NAMES = [
    "RSI(14)",
    "MACD(12, 26, 9)",
    "MACD(12,26,9)",
    "볼린저(20, 2σ)",
    "볼린저(20, 2)",
    "볼린저(20,2)",
    "볼린저밴드(20, 2σ)",
    "볼린저 밴드(20, 2σ)",
    "볼린저 밴드(20, 2)",
    "20일 이동평균",
    "50일 이동평균",
    "200일 이동평균",
    "20·50·200일 이동평균",
    "20일·50일·200일 이동평균",
  ];

  it("a name alone gets no warning, emphasized as a whole or not; a value beside it is checked", () => {
    expect(check("20일 이동평균과 RSI(14)를 더했어요.")).toEqual([]);
    for (const name of NAMES) {
      expect(check(`차트에 ${name}도 더했어요.`), name).toEqual([]);
      for (const mark of ["**", "__", "*", "_", "***", "~~", "`"])
        expect(check(`차트에 ${mark}${name}${mark}도 더했어요.`), `${mark}${name}`).toEqual([]);
      expect(check(`${name} 값은 349.8이에요.`), name).toEqual(BOTH);
      expect(check(`${name} 70이에요.`), name).toEqual(BOTH);
      expect(check(`${name} 값은 349.8이에요 (Yahoo Finance · 11월 13일 종가).`), name).toEqual([]);
    }
    expect(check("**20일 이동평균과 RSI(14)**를 더했어요.")).toEqual([]);
    expect(check("RSI(14) 70, 20일 이동평균 340이에요.")).toEqual(BOTH);
  });

  it("a mark inside a name breaks it, drawn as emphasis or shown (review round 2)", () => {
    for (const text of [
      "RSI(1*4)도 더했어요.",
      "MACD(12, 2*6, 9)도 더했어요.",
      "RSI(1_4)도 더했어요.",
      "볼린저 밴드(2`0, 2σ)도 더했어요.",
      "RSI(1**4)도 더했어요.",
      "2*0일 이동평균도 더했어요.",
      "RSI(14*)도 더했어요.",
      "`RSI(1*4)`도 더했어요.",
      "RSI(1*4)도 더했어요 * 참고",
      "**요약** RSI(1*4)도 더했어요.",
      "[^주]: RSI(1*4)도 더했어요.",
      "$$ RSI(1*4)도 더했어요.",
      // Another cell's mark, and a picture's description: the screen shows both marks.
      "| 설정 | 설명 |\n|---|---|\n| RSI(1*4) | 참고* |",
      "![RSI(1*4)](chart.png)",
      // Emphasis of a part of the name.
      "**20일** 이동평균과 50일 **이동평균**을 더했어요.",
      "***20일*** 이동평균도 더했어요.",
      "*20일* 이동평균과 __50일__ 이동평균도 더했어요.",
      "~~20일~~ 이동평균과 `50일` 이동평균도 더했어요.",
      "RSI(**14**)와 MACD(**12**, *26*, 9)도 더했어요.",
      "**볼린저 밴드**(20, 2σ)도 더했어요.",
      "**RSI**(14)도 더했어요.",
      "- **20일** 이동평균",
      "[^주]: **20일** 이동평균",
      "| **20일** 이동평균 | RSI(14) |",
    ])
      expect(check(text), text).toEqual(BOTH);
    // Each name on its own: a broken one does not take the other's exemption.
    expect(
      figuresOf("RSI(1*4), **20일 이동평균**, **50일** 이동평균")
        .filter((f) => !f.inName)
        .map((f) => f.n),
    ).toEqual([1, 4, 50]);
  });

  it("a name is found before the identifiers are taken out: a ticker spelled like it hides none (review round 1)", () => {
    for (const symbol of ["RSI", "MACD", "볼린저", "이동평균"])
      for (const name of NAMES)
        expect(check(`${name}도 더했어요.`, { symbol }), `${symbol} ${name}`).toEqual([]);
    expect(check("RSI(14) 70도 봤어요.", { symbol: "RSI" })).toEqual(BOTH);
    expect(check("RSI(20)도 더했어요.", { symbol: "RSI" })).toEqual(BOTH);
    expect(check("RSI는 349.8달러예요. RSI(14)도 더했어요.", { symbol: "RSI" })).toEqual(BOTH);
  });

  it("whole names joined by any of these are names; a number's own comma or sign joins none (review rounds 1, 2)", () => {
    for (const a of NAMES)
      for (const b of NAMES)
        for (const by of [",", "+", " + ", "·", "/"]) {
          const whole = `${a}${by}${b}`;
          for (const text of [whole, `**${whole}**`, `~~${whole}~~`])
            expect(check(`${text}을 더했어요.`), text).toEqual([]);
          // Emphasized one by one: the "+" no longer stands right between the names, and is a number's sign again.
          for (const text of [`**${a}**${by}**${b}**`, `**${a}**${by}${b}`, `${a}${by}**${b}**`])
            expect(check(`${text}을 더했어요.`), text).toEqual(by === "+" && /^\d/.test(b) ? BOTH : []);
        }
    expect(check("RSI(14)+20일 이동평균+50일 이동평균을 더했어요.")).toEqual([]);
    expect(check("**RSI(14)+20일 이동평균+50일 이동평균**을 더했어요.")).toEqual([]);
    for (const text of [
      "1,020일 이동평균도 더했어요.",
      "1,200일 이동평균도 더했어요.",
      "1,20일 이동평균도 더했어요.",
      "1,**200일 이동평균**도 더했어요.",
      "20일,50일 이동평균도 더했어요.",
      "종가 349.8,20일 이동평균도 더했어요.",
      "RSI(14),70,20일 이동평균도 더했어요.",
      "RSI(14)+70도 더했어요.",
      "+20일 이동평균도 더했어요.",
      "+**20일 이동평균**도 더했어요.",
      "RSI(14)++20일 이동평균도 더했어요.",
      "RSI(14)-20일 이동평균도 더했어요.",
      "RSI(14)는 +20일 이동평균도 더했어요.",
      "RSI(20)+20일 이동평균도 더했어요.",
      "RSI(14)+20일 이동평균+70도 더했어요.",
      "349.8+20일 이동평균도 더했어요.",
    ])
      expect(check(text), text).toEqual(BOTH);
  });

  it("only a bare + joins two names: any mark beside it, paired or not, leaves the number checked (review round 3)", () => {
    const averages = NAMES.filter((name) => /^\d/.test(name));
    expect(NAMES.length * averages.length).toBe(70);
    for (const a of NAMES)
      for (const b of averages) {
        expect(check(`${a}+${b}도 더했어요.`), `${a}+${b}`).toEqual([]);
        for (const mark of ["~", "*", "_", "`", "**", "__", "~~"])
          for (const by of [`${mark}+`, `+${mark}`, `${mark}+${mark}`])
            expect(check(`${a}${by}${b}도 더했어요.`), `${a}${by}${b}`).toEqual(BOTH);
      }
    for (const text of [
      "**RSI(14)**+20일 이동평균도 더했어요.",
      "RSI(14)+**20일 이동평균**도 더했어요.",
      // A name that is none joins nothing after it.
      "RSI(14)~+20일 이동평균+50일 이동평균도 더했어요.",
    ])
      expect(check(text), text).toEqual(BOTH);
    const checked = (text: string) =>
      figuresOf(text)
        .filter((f) => !f.inName)
        .map((f) => f.n);
    expect(checked("RSI(14)~+20일 이동평균+50일 이동평균")).toEqual([20, 50]);
    expect(checked("RSI(14)+20일 이동평균~+50일 이동평균")).toEqual([50]);
  });

  it("a sentence with a name does not become the paragraph's header: another value still needs its own source", () => {
    for (const what of [
      "6개월 차트",
      "**20일** 이동평균",
      "RSI(14),20일 이동평균",
      "RSI(14)+20일 이동평균",
      ...NAMES,
    ])
      expect(check(`Yahoo 11월 13일 기준 ${what}는 사용하지 않았어요. AAPL은 349.8달러예요.`), what).toEqual(
        BOTH,
      );
    // A sentence without any number still is one.
    expect(check("Yahoo 11월 13일 기준이에요. AAPL은 349.8달러, RSI(14)도 더했어요.")).toEqual([]);
  });

  it("periods, levels, other settings and what only looks like a name are checked as before", () => {
    for (const text of [
      "채권의 잔존 만기는 6개월입니다.",
      "6개월 차트에 20일·50일·200일 이동평균과 RSI(14)를 함께 그렸어요.",
      "RSI가 70을 넘으면 과매수예요.",
      "120일 이동평균도 더했어요.",
      "5일 이동평균도 더했어요.",
      "250일 이동평균도 더했어요.",
      "1,020일 이동평균도 더했어요.",
      "1**20일 이동평균**도 더했어요.",
      "5·20·60일 이동평균도 더했어요.",
      "종가 200·20일 이동평균을 봤어요.",
      "RSI(20)도 더했어요.",
      "StochRSI(14)도 더했어요.",
      "Stoch**RSI(14)**도 더했어요.",
      "MACD(5, 35, 5)도 더했어요.",
      "볼린저 밴드(20, 3σ)도 더했어요.",
      "20일선도 더했어요.",
      "20일 동안 이동평균이 올랐어요.",
      // An amount that reads on into the name is one figure, as before.
      "종가 1만 20일 이동평균을 봤어요.",
      // What reads as a date, as before, takes the name's first number: the rest is no name of the list.
      "RSI가 70/20일·50일·200일 이동평균도 봤어요.",
      "11월 20일·50일·200일 이동평균도 봤어요.",
    ])
      expect(check(text), text).toEqual(BOTH);
  });

  it("the figures of a text are read as before: the names only leave the numbers to check", () => {
    const read = (text: string, checked?: boolean) =>
      figuresOf(text)
        .filter((f) => !checked || !f.inName)
        .map((f) => f.n);
    expect(read("20일 선물 3원")).toEqual([20, 3]);
    expect(read("20일 선물 3원", true)).toEqual([20, 3]);
    expect(read("20일 이동평균 340, RSI(14) 70")).toEqual([20, 340, 14, 70]);
    expect(read("20일 이동평균 340, RSI(14) 70", true)).toEqual([340, 70]);
    // Two amounts around a name are not joined into one.
    expect(read("20만 RSI(14) 6000원", true)).toEqual([200000, 6000]);
    // Only the names' own numbers leave, and a "+" joins only after a name of the list.
    expect(read("RSI(14)+20일 이동평균+50일 이동평균+70", true)).toEqual([70]);
    expect(read("RSI(20)+20일 이동평균+50일 이동평균+70", true)).toEqual([20, 20, 50, 70]);
    // It reads "120일": no name of the list, whatever the marks split.
    expect(read("1**20일 이동평균**", true)).toEqual([1, 20]);
    expect(read("1,**200일 이동평균**", true)).toEqual([1, 200]);
    expect(read("**349.8**,20일 이동평균", true)).toEqual([349.8, 20]);
    // A date is taken out first: its day is not a moving average's.
    expect(read("11월 20일 이동평균 340", true)).toEqual([340]);
  });
});

// ---- #400: every source of the answer's finance tools, as the note's lines ------------------------------------

describe("#400: the note holds every source its tools returned — merged, in the order they were called", () => {
  const SATURDAY = "2026-12-19T10:00:00+09:00";
  /** The case's stock line: the 127 US trading days, 2026-11-27's 13:00 close among them. */
  const YAHOO_127 = "Yahoo Finance · 2026-06-22 ~ 2026-12-18 16:00 ET 종가 (127개)";
  const NAVER_18 = "네이버 증권 · 2026-12-18 15:30 KST 종가";
  const ANSWER = "TEST는 최근 6개월 동안 189달러에서 220.5달러로 올랐어요.";
  type Called = { name: string; output: unknown };

  const called = async (
    name: string,
    exchanges: readonly Exchange[],
    input: Record<string, unknown>,
    now = SATURDAY,
  ): Promise<Called> => {
    const r = await replay(name, exchanges, input, now);
    if (!r.result.ok) throw new Error(r.result.code);
    expect(r.missing).toEqual([]);
    return { name, output: r.result.output };
  };
  const usHistory = (lastTrade: string | undefined, now?: string) =>
    called("us_history", [sixMonthHistory(lastTrade)], { symbol: "TEST", range: "6mo", interval: "1d" }, now);
  const daily = () => usHistory("2026-12-18T16:00:00-05:00");
  /** `count` KRX closes up to 2026-12-18, newest first. */
  const naver = (name: string, count: number): Called => {
    const rows: object[] = [];
    for (let t = T("2026-12-18"); rows.length < count; t -= 86_400_000) {
      const day = new Date(t).toISOString().slice(0, 10);
      if (isTradingDay("KRX", day))
        rows.push({
          close: 70000,
          ...dayStamp({ market: "KRX", day, now: T(SATURDAY), source: "네이버 증권" }),
        });
    }
    return { name, output: finalize(name, { rows }) };
  };
  /** Sources as a tool result carries them. */
  const result = (name: string, sources: FinanceSource[]): Called => ({ name, output: { sources } });
  const close = (source: string, day: string): FinanceSource => {
    const m = dayStamp({ market: "US", day, now: T(SATURDAY), source });
    const meta = FinanceMeta.parse(m);
    return { ...meta, label: financeLabel(meta) };
  };

  /** An answer that called `calls` in this order; its results came in the order `ended` lists them. */
  const answer = (calls: Called[], text = ANSWER, ended = calls.map((_, i) => i)): MessagePart[] => [
    ...calls.map((c, i): MessagePart => ({ type: "tool_call", id: `c${i}`, name: c.name, input: {} })),
    ...ended.map((i): MessagePart => ({ type: "tool_result", callId: `c${i}`, output: calls[i]!.output })),
    { type: "text", text },
  ];
  const linesOf = (n: FinanceNotePart) => [...n.sources, ...(n.more ?? [])];
  const keyOf = (s: FinanceSource) =>
    [s.source, s.kind, s.delayed, s.timeZone, s.market ?? "", s.queried ?? ""].join("|");

  /**
   * The note's labels — after each label the tools returned was found in exactly one line, counted here on its own
   * (not with the merging function): a merged line's count, first date and last as-of are those of its group.
   */
  function covered(calls: Called[], ended?: number[]) {
    const note = financeNote(answer(calls, ANSWER, ended))!;
    const all = calls.flatMap((c) => (c.output as { sources: FinanceSource[] }).sources);
    const returned = [...new Map(all.map((s) => [s.label, s])).values()];
    const held = linesOf(note).flatMap((line) => {
      const m = /^(.*) · (\d{4}-\d\d-\d\d) ~ (.*) \((\d+)개\)$/.exec(line.label);
      if (!m) return [line.label];
      const group = returned
        .filter((s) => keyOf(s) === keyOf(line))
        .sort((x, y) => Date.parse(x.asOf) - Date.parse(y.asOf));
      expect(Number(m[4]), line.label).toBe(group.length);
      expect(group[0]!.label.startsWith(`${m[1]} · ${m[2]} `), line.label).toBe(true);
      expect(group.at(-1)!.label).toBe(`${m[1]} · ${m[3]}`);
      return group.map((s) => s.label);
    });
    expect([...held].sort()).toEqual(returned.map((s) => s.label).sort());
    return { note, labels: linesOf(note).map((s) => s.label) };
  }

  it("C1: six months of daily closes are one line — no `more`, the warning and the disclaimer as before", async () => {
    const { note } = covered([await daily()]);
    expect(note).toEqual({
      type: "finance_note",
      sources: [{ ...close("Yahoo Finance", "2026-12-18"), label: YAHOO_127 }],
      missing: ["source", "as_of"],
      disclaimer: FINANCE_DISCLAIMER,
    });
  });

  it("C2 (a)~(f): no tool's source is left out, in the order the tools were called — whichever ended first", async () => {
    const us = await daily();
    const krQuote = naver("kr_quote", 1);
    expect(covered([us, krQuote]).labels, "a").toEqual([YAHOO_127, NAVER_18]);
    expect(covered([krQuote, us]).labels, "b").toEqual([NAVER_18, YAHOO_127]);
    const c = covered([us, naver("kr_history", 120)]).labels;
    expect(c, "c").toEqual([
      YAHOO_127,
      expect.stringMatching(/^네이버 증권 · 2026-\d\d-\d\d ~ 2026-12-18 15:30 KST 종가 \(120개\)$/),
    ]);
    const { fixture } = loadFixtures().find((f) => f.name === "us_quote-saturday")!;
    const quote = await called("us_quote", fixture.exchanges, fixture.input, fixture.now);
    expect(covered([quote]).labels, "d").toEqual([
      "Yahoo Finance · 2026-11-13 16:00 ET 종가",
      "Yahoo Finance · 2026-11-12 16:00 ET 종가",
    ]);
    expect(covered([naver("kr_history", 3)]).labels, "e").toEqual([
      "네이버 증권 · 2026-12-16 ~ 2026-12-18 15:30 KST 종가 (3개)",
    ]);
    expect(covered([us, krQuote], [1, 0]).labels, "f").toEqual([YAHOO_127, NAVER_18]);
  });

  it("the call order's edges: a failed or unanswered call has no line, a label two calls returned is the first one's", () => {
    const [a, b, both] = [close("가", "2026-12-18"), close("나", "2026-12-18"), close("다", "2026-12-18")];
    const calls = [result("us_quote", [a, both]), result("us_index", []), result("us_quote", [both, b])];
    const parts = answer(calls, ANSWER, [2, 0]);
    expect(linesOf(financeNote(parts)!).map((s) => s.source)).toEqual(["가", "다", "나"]);
    const failed = parts.map((p) =>
      p.type === "tool_result" && p.callId === "c0" ? { ...p, isError: true } : p,
    );
    expect(linesOf(financeNote(failed)!).map((s) => s.source)).toEqual(["다", "나"]);
  });

  const LIVE = "2026-12-18T10:12:30-05:00";
  const TRADE = "2026-12-18T10:12:00-05:00";
  const YAHOO_126 = "Yahoo Finance · 2026-06-22 ~ 2026-12-17 16:00 ET 종가 (126개)";
  const YAHOO_LIVE = "Yahoo Finance · 2026-12-18 10:12 ET 장중 (지연)";
  /** Six months of the exchange rate while its market is open: UTC-day bars, the last one running. */
  const fxHistory = () => {
    const bars: { t: string; close: number }[] = [];
    for (let t = T("2026-06-22"); t <= T("2026-12-18"); t += 86_400_000)
      if (![0, 6].includes(new Date(t).getUTCDay())) bars.push({ t: new Date(t).toISOString(), close: 1450 });
    const body = yahooChart("KRW=X", bars, TRADE, "KRW");
    return called("fx_usdkrw", [chartExchange("KRW=X", "6mo", "1d", body)], { range: "6mo" }, LIVE);
  };

  it("C3 (a)·(b): the latest day still trading, or only asked about, is a line of its own", async () => {
    expect(covered([await usHistory(TRADE, LIVE)]).labels).toEqual([YAHOO_LIVE, YAHOO_126]);
    expect(covered([await usHistory(undefined, LIVE)]).labels).toEqual([
      "Yahoo Finance · 2026-12-18 10:12 ET 조회 기준 장중 (지연)",
      YAHOO_126,
    ]);
  });

  it("C3 (c)·(e): the exchange rate's closes and its live value — and next to a stock's, four lines", async () => {
    const fx = covered([await fxHistory()]).labels;
    expect(fx).toEqual([
      expect.stringMatching(/^Yahoo Finance · 2026-12-19 00:12 KST 장중/),
      expect.stringMatching(/^Yahoo Finance · 2026-06-22 ~ 2026-12-17 종가 \(12-18 07:00 KST\) \(\d+개\)$/),
    ]);
    const both = covered([await usHistory(TRADE, LIVE), await fxHistory()]).labels;
    expect(both).toEqual([YAHOO_LIVE, YAHOO_126, ...fx]);
  });

  it("C3 (d): a value the app computed is not the provider's own", async () => {
    const { fixture } = loadFixtures().find((f) => f.name === "us_technicals")!;
    const { labels } = covered([
      await called("us_technicals", fixture.exchanges, fixture.input, fixture.now),
    ]);
    expect(labels).toEqual([
      "Yahoo Finance · 2026-11-13 16:00 ET 종가",
      expect.stringMatching(/^Yahoo Finance \(.+ 계산\) · 2026-11-13 16:00 ET 계산값$/),
    ]);
  });

  it("C3 (f): a week whose end is unknown is in no line and not counted — the tool_meta warning", async () => {
    const weeks = ["11-09", "11-16", "11-23", "11-30", "12-07", "12-14"].map((d) => ({
      t: `2026-${d}T09:30:00-05:00`,
      close: 340,
    }));
    const body = yahooChart("TEST", weeks, "2026-12-18T16:00:00-05:00");
    // The bar after the week of 11-30 has no time: that week's end can't be told, and the undated bar is left out.
    (body.chart.result[0]!.timestamp as unknown[])[4] = null;
    const call = await called("us_history", [chartExchange("TEST", "3mo", "1wk", body)], {
      symbol: "TEST",
      range: "3mo",
      interval: "1wk",
    });
    const rows = (call.output as { rows: { asOf: string | null }[] }).rows;
    expect(rows.filter((r) => r.asOf === null)).toHaveLength(1);
    const { note, labels } = covered([call]);
    expect(labels).toEqual([`Yahoo Finance · 2026-11-13 ~ 2026-12-18 16:00 ET 종가 (${rows.length - 1}개)`]);
    expect(note.missing).toContain("tool_meta");
  });

  it("C9: the order the results ended still decides `missing`, as before — the lines are in call order either way", () => {
    const call = (code: string, source: string): Called => ({
      name: "us_quote",
      output: { code, sources: [close(source, "2026-12-18")] },
    });
    const calls = [call("1 2", "가"), call("2 A", "나")];
    const noteOf = (ended: number[]) => financeNote(answer(calls, "1 2 A", ended))!;
    // Two identifiers of one length are taken out of the text in the order they were read (follow-up of #400).
    expect(noteOf([0, 1]).missing).toEqual([]);
    expect(noteOf([1, 0]).missing).toEqual(["source", "as_of"]);
    for (const ended of [
      [0, 1],
      [1, 0],
    ])
      expect(noteOf(ended).sources.map((s) => s.source)).toEqual(["가", "나"]);
  });

  it("more than twelve lines after merging: the first twelve in `sources`, the rest in `more`", () => {
    const names = ["가", "나", "다", "라", "마", "바", "사"];
    const calls = names.map((n) => result("us_quote", [close(n, "2026-12-18"), close(n, "2026-12-17")]));
    const { note, labels } = covered(calls);
    expect([note.sources.length, note.more?.length]).toEqual([12, 2]);
    expect(labels).toEqual(
      calls.flatMap((c) => (c.output as { sources: FinanceSource[] }).sources).map((s) => s.label),
    );
    // Merged before it is split: a group whose rows lie on both sides of the twelfth is one line.
    const apart = covered([
      ...calls.slice(0, 5),
      result(
        "us_quote",
        ["18", "17", "16"].map((d) => close("하", `2026-12-${d}`)),
      ),
    ]);
    expect(apart.labels).toHaveLength(11);
    expect(apart.note).not.toHaveProperty("more");
  });

  it("C9: a note its schema refuses is not made — a merged label over 160 characters", () => {
    const long = ["18", "17", "16"].map((d) => {
      const s = close("가", `2026-12-${d}`);
      return { ...s, label: s.label.padEnd(151, "글") };
    });
    expect(() => financeNote(answer([result("us_quote", long)]))).toThrow();
    // Two are not merged: as they are.
    expect(financeNote(answer([result("us_quote", long.slice(0, 2))]))!.sources).toHaveLength(2);
  });
});
