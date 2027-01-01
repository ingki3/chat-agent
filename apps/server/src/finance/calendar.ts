import { localDate, localParts, offsetMinutes } from "@agentlee/shared";

/**
 * Market calendars and local time (#30, PRD FR-7.6): which day is a trading day, when a session opens and
 * closes, and how an instant is written in a market's own time zone with its offset (`isoLocal` and the other
 * wall-clock helpers live in `@agentlee/shared` since #324 — the labels are drawn there — and are re-exported here).
 *
 * The rule the finance tools follow (records.ts, docs/ops.md §19.2): a value is the session's **종가** (close) only
 * when its own time is at or after that session's close — then it is stamped with the close time; otherwise it is a
 * **장중** (intraday) value with its own time, delayed once the session is over. On weekends and holidays the values
 * come from the latest trading day — its close when the source's last trade is at or after that day's own close
 * (16:00 ET, or 13:00 on an early close), and otherwise its last 장중 value (#310). That day is usually Friday for a
 * Saturday request; when Friday is a holiday it is the latest trading day before it — further back over a run of
 * holidays (KRX: Saturday 2026-09-26 → Wednesday 09-23, Saturday 2027-01-02 → Wednesday 2026-12-30).
 *
 * Holidays are a maintained table (docs/ops.md §19.4: each December, add the year after next). A year outside the
 * table falls back to weekends only, and the value's own trading date from the source still decides the label.
 */

export type Market = "KRX" | "US" | "FX";

type Session = { timeZone: string; open: string; close: string };
export const SESSIONS: Record<"KRX" | "US", Session> = {
  KRX: { timeZone: "Asia/Seoul", open: "09:00", close: "15:30" },
  US: { timeZone: "America/New_York", open: "09:30", close: "16:00" },
};
/**
 * FX trades around the clock on weekdays: closed from Friday 17:00 to Sunday 17:00 New York time, and its day ends at
 * 17:00 New York time. Exchange-rate stamps keep New York time; their labels show the same instant in KST (#324).
 */
export const FX_TIME_ZONE = "America/New_York";

/** Years the holiday tables cover. */
export const CALENDAR_YEARS = [2025, 2026, 2027, 2028] as const;

/**
 * KRX closed days on weekdays (KRX 휴장일 — public holidays, substitute holidays, election days, 근로자의 날 and
 * the year-end closing day: 12-31, or the last weekday before it when that is a weekend).
 * 2028 follows the holiday rules as they stand on 2027-01-01; check it against the official calendar once that is
 * out (docs/ops.md §19.2, §19.4).
 */
const KRX_HOLIDAYS = new Set([
  // 2025
  "2025-01-01",
  "2025-01-27",
  "2025-01-28",
  "2025-01-29",
  "2025-01-30",
  "2025-03-03",
  "2025-05-01",
  "2025-05-05",
  "2025-05-06",
  "2025-06-03",
  "2025-06-06",
  "2025-08-15",
  "2025-10-03",
  "2025-10-06",
  "2025-10-07",
  "2025-10-08",
  "2025-10-09",
  "2025-12-25",
  "2025-12-31",
  // 2026
  "2026-01-01",
  "2026-02-16",
  "2026-02-17",
  "2026-02-18",
  "2026-03-02",
  "2026-05-01",
  "2026-05-05",
  "2026-05-25",
  "2026-06-03",
  // 2026-07-17 (제헌절) was closed too. It is past, no source has a bar for it, and the synthetic charts recorded for
  // #402 hold that day: left out.
  "2026-08-17",
  "2026-09-24",
  "2026-09-25",
  "2026-10-05",
  "2026-10-09",
  "2026-12-25",
  "2026-12-31",
  // 2027
  "2027-01-01",
  "2027-02-08",
  "2027-02-09",
  "2027-03-01",
  "2027-05-03",
  "2027-05-05",
  "2027-05-13",
  "2027-07-19",
  "2027-08-16",
  "2027-09-14",
  "2027-09-15",
  "2027-09-16",
  "2027-10-04",
  "2027-10-11",
  "2027-12-27",
  "2027-12-31",
  // 2028
  "2028-01-26",
  "2028-01-27",
  "2028-01-28",
  "2028-03-01",
  "2028-04-12",
  "2028-05-01",
  "2028-05-02",
  "2028-05-05",
  "2028-06-06",
  "2028-07-17",
  "2028-08-15",
  "2028-10-02",
  "2028-10-03",
  "2028-10-04",
  "2028-10-05",
  "2028-10-09",
  "2028-12-25",
  "2028-12-29",
]);

/** NYSE/Nasdaq full closures on weekdays. */
const US_HOLIDAYS = new Set([
  // 2025
  "2025-01-01",
  "2025-01-09",
  "2025-01-20",
  "2025-02-17",
  "2025-04-18",
  "2025-05-26",
  "2025-06-19",
  "2025-07-04",
  "2025-09-01",
  "2025-11-27",
  "2025-12-25",
  // 2026
  "2026-01-01",
  "2026-01-19",
  "2026-02-16",
  "2026-04-03",
  "2026-05-25",
  "2026-06-19",
  "2026-07-03",
  "2026-09-07",
  "2026-11-26",
  "2026-12-25",
  // 2027
  "2027-01-01",
  "2027-01-18",
  "2027-02-15",
  "2027-03-26",
  "2027-05-31",
  "2027-06-18",
  "2027-07-05",
  "2027-09-06",
  "2027-11-25",
  "2027-12-24",
  // 2028 (New Year's Day is a Saturday: not observed)
  "2028-01-17",
  "2028-02-21",
  "2028-04-14",
  "2028-05-29",
  "2028-06-19",
  "2028-07-04",
  "2028-09-04",
  "2028-11-23",
  "2028-12-25",
]);

/** NYSE early closes (13:00 ET). */
const US_EARLY_CLOSE = new Map([
  ["2025-07-03", "13:00"],
  ["2025-11-28", "13:00"],
  ["2025-12-24", "13:00"],
  ["2026-11-27", "13:00"],
  ["2026-12-24", "13:00"],
  ["2027-11-26", "13:00"],
  ["2028-07-03", "13:00"],
  ["2028-11-24", "13:00"],
]);

const HOLIDAYS: Record<"KRX" | "US", ReadonlySet<string>> = { KRX: KRX_HOLIDAYS, US: US_HOLIDAYS };

// ---- local time --------------------------------------------------------------------------------------------

export { isoLocal, localDate, localParts, offsetMinutes } from "@agentlee/shared";

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** The instant of a wall-clock time (`HH:MM`) on a local date in a time zone. */
export function zonedInstant(ymd: string, hhmm: string, timeZone: string): number {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const [hh, mm] = hhmm.split(":").map(Number) as [number, number];
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  // Two passes settle the offset (it may differ between the guess and the answer around a DST change).
  let t = wall - offsetMinutes(wall, timeZone) * 60_000;
  t = wall - offsetMinutes(t, timeZone) * 60_000;
  return t;
}

const addDays = (ymd: string, n: number): string => {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
};
const weekdayOf = (ymd: string): number => {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};

// ---- trading days ------------------------------------------------------------------------------------------

export function isTradingDay(market: "KRX" | "US", ymd: string): boolean {
  const w = weekdayOf(ymd);
  return w !== 0 && w !== 6 && !HOLIDAYS[market].has(ymd);
}

/** The trading day before `ymd` (not `ymd` itself). */
export function previousTradingDay(market: "KRX" | "US", ymd: string): string {
  let d = addDays(ymd, -1);
  for (let i = 0; i < 20 && !isTradingDay(market, d); i++) d = addDays(d, -1);
  return d;
}

export function openInstant(market: "KRX" | "US", ymd: string): number {
  const s = SESSIONS[market];
  return zonedInstant(ymd, s.open, s.timeZone);
}

/** Close of that day's session (early closes included). */
export function closeInstant(market: "KRX" | "US", ymd: string): number {
  const s = SESSIONS[market];
  const early = market === "US" ? US_EARLY_CLOSE.get(ymd) : undefined;
  return zonedInstant(ymd, early ?? s.close, s.timeZone);
}

/** Whether `ymd` is a trading day whose session has closed by `now`: the only days that have a close (#363, #379). */
export function isClosedDay(market: "KRX" | "US", ymd: string, now: number): boolean {
  return isTradingDay(market, ymd) && closeInstant(market, ymd) <= now;
}

/** Whether the market's regular session is running at `now`. */
export function isOpen(market: Market, now: number): boolean {
  if (market === "FX") {
    const p = localParts(now, FX_TIME_ZONE);
    if (p.weekday === 6) return false;
    if (p.weekday === 5 && p.hh >= 17) return false;
    if (p.weekday === 0 && p.hh < 17) return false;
    return true;
  }
  const today = localDate(now, SESSIONS[market].timeZone);
  return (
    isTradingDay(market, today) && now >= openInstant(market, today) && now < closeInstant(market, today)
  );
}

/**
 * The latest trading day at `now`: today once its session has opened, otherwise the latest trading day before
 * today — for a Saturday usually Friday, and when Friday is a holiday the latest trading day before it (over a run of
 * holidays, further back: Saturday 2026-09-26 → Wednesday 09-23 on KRX); the same for a Monday before the open and for
 * a holiday. Its close is that day's own close time (`closeInstant`: 13:00 ET on an early close).
 */
export function latestTradingDay(market: "KRX" | "US", now: number): string {
  const today = localDate(now, SESSIONS[market].timeZone);
  return isTradingDay(market, today) && now >= openInstant(market, today)
    ? today
    : previousTradingDay(market, today);
}

/**
 * The trading day a value observed at `t` belongs to: its own local date when that is a trading day and the
 * session had opened, otherwise the trading day before (a pre-market or weekend timestamp shows the last close).
 */
export function sessionDayOf(market: "KRX" | "US", t: number): string {
  const d = localDate(t, SESSIONS[market].timeZone);
  return isTradingDay(market, d) && t >= openInstant(market, d) ? d : previousTradingDay(market, d);
}
