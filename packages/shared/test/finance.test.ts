import { describe, expect, it } from "vitest";
import { financeAsOfLabel, financeLabel, FinanceMeta, isoLocal, localDate } from "../src/index.js";

/** #324·#310: how a finance as-of reads — the exchange rate in KST, a time that is only when the tool asked. */

const fx = (asOf: string, kind: "close" | "intraday", delayed = false) =>
  FinanceMeta.parse({
    source: "Yahoo Finance",
    asOf,
    timeZone: "America/New_York",
    delayed,
    kind,
    market: "FX",
  });

describe("finance labels (#324, #310)", () => {
  it("an exchange rate's close keeps its FX day's date and says when that was in Korea (07:00 in winter, 06:00 in summer)", () => {
    for (const [asOf, label] of [
      ["2026-11-25T17:00:00-05:00", "2026-11-25 종가 (11-26 07:00 KST)"],
      ["2026-07-15T17:00:00-04:00", "2026-07-15 종가 (07-16 06:00 KST)"],
      // Around the US DST changes (2026-03-08, 2026-11-01).
      ["2026-03-06T17:00:00-05:00", "2026-03-06 종가 (03-07 07:00 KST)"],
      ["2026-03-09T17:00:00-04:00", "2026-03-09 종가 (03-10 06:00 KST)"],
      ["2026-10-30T17:00:00-04:00", "2026-10-30 종가 (10-31 06:00 KST)"],
      ["2026-11-02T17:00:00-05:00", "2026-11-02 종가 (11-03 07:00 KST)"],
      // A weekend's close is the last tick's time (Friday 16:59 New York).
      ["2026-12-11T16:59:00-05:00", "2026-12-11 종가 (12-12 06:59 KST)"],
      // The bracket names the month and day only, also across a year's end.
      ["2026-12-31T17:00:00-05:00", "2026-12-31 종가 (01-01 07:00 KST)"],
    ] as const)
      expect(financeAsOfLabel(fx(asOf, "close")), asOf).toBe(label);
  });

  it("an exchange rate while its market is open: the same instant in KST — its date in Korea", () => {
    expect(financeLabel(fx("2026-12-14T19:58:00-05:00", "intraday", true))).toBe(
      "Yahoo Finance · 2026-12-15 09:58 KST 장중 (지연)",
    );
    expect(financeAsOfLabel(fx("2026-07-15T11:30:00-04:00", "intraday"))).toBe("2026-07-16 00:30 KST 장중");
  });

  it("the shown KST time is the instant of the stamp (the shared conversion: same instant, either zone)", () => {
    const t = Date.parse("2026-11-25T17:00:00-05:00");
    expect(isoLocal(t, "Asia/Seoul")).toBe("2026-11-26T07:00:00+09:00");
    expect(localDate(t, "America/New_York")).toBe("2026-11-25");
    expect(Date.parse(isoLocal(t, "Asia/Seoul"))).toBe(t);
  });

  it("a time that is only when the tool asked says so — in the market's zone", () => {
    const queried = (asOf: string, timeZone: string, source: string) =>
      financeLabel(
        FinanceMeta.parse({ source, asOf, timeZone, delayed: true, kind: "intraday", queried: true }),
      );
    expect(queried("2026-12-14T10:15:00+09:00", "Asia/Seoul", "네이버 증권")).toBe(
      "네이버 증권 · 2026-12-14 10:15 KST 조회 기준 장중 (지연)",
    );
    expect(queried("2026-12-11T16:02:00-05:00", "America/New_York", "Yahoo Finance")).toBe(
      "Yahoo Finance · 2026-12-11 16:02 ET 조회 기준 장중 (지연)",
    );
  });

  it("everything else reads as before", () => {
    const meta = (asOf: string, timeZone: string, kind: FinanceMeta["kind"], delayed = false) =>
      financeAsOfLabel({ source: "x", asOf, timeZone, delayed, kind });
    expect(meta("2026-11-13T16:00:00-05:00", "America/New_York", "close")).toBe("2026-11-13 16:00 ET 종가");
    expect(meta("2026-11-13T15:30:00+09:00", "Asia/Seoul", "close")).toBe("2026-11-13 15:30 KST 종가");
    expect(meta("2026-11-12T10:12:00+09:00", "Asia/Seoul", "intraday", true)).toBe(
      "2026-11-12 10:12 KST 장중 (지연)",
    );
    expect(meta("2026-09-30T00:00:00-04:00", "America/New_York", "reported")).toBe("2026-09-30 보고치");
    // An exchange-rate stamp from before #324 (no `market`) keeps its New York label.
    expect(meta("2026-11-13T16:59:00-05:00", "America/New_York", "close")).toBe("2026-11-13 16:59 ET 종가");
  });

  it("a build from before #324 reads a new stamp: the optional fields are dropped, the stored label stays", () => {
    const Before = FinanceMeta.pick({ source: true, asOf: true, timeZone: true, delayed: true, kind: true });
    const stamp = { ...fx("2026-11-13T16:59:00-05:00", "close"), queried: true };
    expect(Before.parse(stamp)).toEqual({
      source: "Yahoo Finance",
      asOf: "2026-11-13T16:59:00-05:00",
      timeZone: "America/New_York",
      delayed: false,
      kind: "close",
    });
  });
});
