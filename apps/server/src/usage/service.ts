import { and, desc, eq, gte, lt, sum } from "drizzle-orm";
import type {
  AdminUsageReport,
  MyUsage,
  UsageGroup,
  UsagePurpose,
  UsageRecordView,
  UsageSettings,
  UsageTotals,
} from "@agentlee/shared";
import type { Db } from "../db/client.js";
import { connections, usageRecords, users } from "../db/schema.js";
import { logEvent, type EventLogger } from "../logging.js";
import { forecastMonth, monthInfo } from "./calendar.js";
import { toMicros, toUsd } from "./prices.js";
import type { UsageRow } from "./store.js";

/** Settings keys (`settings` table). */
export const THRESHOLD_KEY = "usage.daily_cost_threshold_usd";
/** The service-zone day ("YYYY-MM-DD") the daily cost notification was last sent for. */
export const ALERTED_KEY = "usage.daily_cost_alerted_day";

const RUNTIME_LABEL: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  openrouter: "OpenRouter",
};
export const PURPOSE_LABEL: Record<UsagePurpose, string> = {
  chat: "대화",
  schedule: "예약",
  title: "제목",
  summary: "요약",
  connection_test: "연결 테스트",
  dreaming: "기억 정리",
  research: "깊이 조사",
  discussion: "토론",
  media: "미디어 생성",
  meeting_translation: "회의 번역",
  next: "이어서 할 일",
};
const NO_CONNECTION = "연결 없음";
const GONE_CONNECTION = "삭제된 연결";
const OPENROUTER_KEY = "OpenRouter 키";
const RECENT = 50;

type Row = UsageRow & { userName: string | null; connectionLabel: string | null };

/** A media generation still going, or waiting for its cost (#238): "진행 중" in totals and in the record list alike. */
export const isPending = (r: Pick<UsageRow, "purpose" | "pricedCostMicros" | "mediaSettlement">): boolean =>
  r.purpose === "media" &&
  r.pricedCostMicros === null &&
  (r.mediaSettlement === "pending_send" ||
    r.mediaSettlement === "reserved" ||
    r.mediaSettlement === "awaiting_cost" ||
    // #238 stage 3: an approved video job still running.
    r.mediaSettlement === "video_job");

export function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    tokensMissing: 0,
    costMicroUsd: 0,
    costUsd: 0,
    costMissing: 0,
    costPending: 0,
    apiKeyRequests: 0,
    subscriptionRequests: 0,
    unknownRequests: 0,
  };
}

/**
 * Adds one row. Only API key rows carry a cost (integer micro-USD, summed exactly); an API key row without a price
 * and a row whose connection is unknown count as "미제공" instead. Unreported tokens are counted as missing, not 0.
 */
export function addRow(t: UsageTotals, r: UsageRow): void {
  t.requests += r.requestCount;
  t.inputTokens += r.inputTokens ?? 0;
  t.outputTokens += r.outputTokens ?? 0;
  t.cacheReadTokens += r.cacheReadTokens ?? 0;
  t.cacheWriteTokens += r.cacheWriteTokens ?? 0;
  // A media generation (#238) has no tokens at all: not "미제공", just none.
  if (r.purpose === "media") {
    // nothing to count
  } else if (r.inputTokens === null || r.outputTokens === null) t.tokensMissing += 1;
  else t.totalTokens += r.inputTokens + r.outputTokens;
  if (r.authType === "api_key") {
    t.apiKeyRequests += r.requestCount;
    if (r.pricedCostMicros !== null) t.costMicroUsd += r.pricedCostMicros;
    // A media generation still going, or waiting for its cost (#238): "진행 중", not "미제공".
    else if (isPending(r)) t.costPending += 1;
    else t.costMissing += 1;
  } else if (r.authType === "subscription") t.subscriptionRequests += r.requestCount;
  else if (r.authType === "unknown") {
    t.unknownRequests += r.requestCount;
    t.costMissing += 1;
  }
  t.costUsd = toUsd(t.costMicroUsd);
}

function totalsOf(rows: UsageRow[]): UsageTotals {
  const t = emptyTotals();
  for (const r of rows) addRow(t, r);
  return t;
}

/** Groups rows by `key` (with its label), biggest cost first, then most requests. */
export function groupBy(rows: Row[], key: (r: Row) => [string, string]): UsageGroup[] {
  const groups = new Map<string, UsageGroup>();
  for (const r of rows) {
    const [k, label] = key(r);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { key: k, label, ...emptyTotals() }));
    addRow(g, r);
  }
  return [...groups.values()].sort(
    (a, b) => b.costUsd - a.costUsd || b.requests - a.requests || a.label.localeCompare(b.label),
  );
}

const byUser = (r: Row): [string, string] => [r.userId, r.userName ?? "?"];
const byRuntime = (r: Row): [string, string] => [r.runtime, RUNTIME_LABEL[r.runtime] ?? r.runtime];
const byModel = (r: Row): [string, string] => [`${r.runtime}/${r.model}`, r.model];
/** Media rows (#238) have no runtime connection: they are grouped as the OpenRouter key. */
const byConnection = (r: Row): [string, string] =>
  r.connectionId === null
    ? r.purpose === "media"
      ? ["openrouter", OPENROUTER_KEY]
      : ["none", NO_CONNECTION]
    : [r.connectionId, r.connectionLabel ?? GONE_CONNECTION];
const byPurpose = (r: Row): [string, string] => [r.purpose, PURPOSE_LABEL[r.purpose]];

export type UsageServiceOptions = {
  /** Service time zone for days and months (default Asia/Seoul). */
  timeZone?: string;
  now?: () => number;
};

/** Plain settings storage (the `settings` table). */
export type SettingsLike = { get(key: string): string | undefined; set(key: string, value: string): void };

/**
 * Usage screens and the daily cost check (#32, FR-9.3·9.5). Reads only: nothing here is on the path that starts
 * or continues a run, and there is no budget limit (v1.1) — so nothing here can block a run.
 */
export class UsageService {
  readonly timeZone: string;
  private readonly now: () => number;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsLike,
    /** `pastDay`: the day the cost belongs to when it is not today (a late media settlement, #238). */
    private readonly notifyAdmins: (amountUsd: number, thresholdUsd: number, pastDay?: string) => void,
    private readonly log: EventLogger | undefined,
    opts: UsageServiceOptions = {},
  ) {
    this.timeZone = opts.timeZone ?? "Asia/Seoul";
    this.now = opts.now ?? Date.now;
  }

  getSettings(): UsageSettings {
    const raw = this.settings.get(THRESHOLD_KEY);
    const n = raw === undefined || raw === "" ? NaN : Number(raw);
    return { dailyCostThresholdUsd: Number.isFinite(n) && n > 0 ? n : null };
  }

  setSettings(s: UsageSettings): UsageSettings {
    this.settings.set(THRESHOLD_KEY, s.dailyCostThresholdUsd === null ? "" : String(s.dailyCostThresholdUsd));
    return this.getSettings();
  }

  private rows(from: number, to: number, userId?: string): Row[] {
    return this.db
      .select({ r: usageRecords, userName: users.name, connectionLabel: connections.label })
      .from(usageRecords)
      .leftJoin(users, eq(users.id, usageRecords.userId))
      .leftJoin(connections, eq(connections.id, usageRecords.connectionId))
      .where(
        and(
          gte(usageRecords.createdAt, from),
          lt(usageRecords.createdAt, to),
          userId === undefined ? undefined : eq(usageRecords.userId, userId),
        ),
      )
      .orderBy(desc(usageRecords.createdAt), desc(usageRecords.id))
      .all()
      .map(({ r, userName, connectionLabel }) => ({ ...r, userName, connectionLabel }));
  }

  /** The caller's own usage this month — the only rows it reads are the caller's. */
  mine(userId: string): MyUsage {
    const m = monthInfo(this.now(), this.timeZone);
    const rows = this.rows(m.monthStart, m.monthEnd, userId);
    return {
      month: m.month,
      total: totalsOf(rows),
      byRuntime: groupBy(rows, byRuntime),
      byModel: groupBy(rows, byModel),
    };
  }

  /** Everyone's usage this month, in every breakdown, with today's cost and the month's forecast. */
  admin(priceVersion: number | null): AdminUsageReport {
    const at = this.now();
    const m = monthInfo(at, this.timeZone);
    const rows = this.rows(m.monthStart, m.monthEnd);
    const total = totalsOf(rows);
    const today = totalsOf(rows.filter((r) => r.createdAt >= m.dayStart && r.createdAt < m.dayEnd));
    const recent: UsageRecordView[] = rows.slice(0, RECENT).map((r) => ({
      id: r.id,
      createdAt: r.createdAt,
      userName: r.userName ?? "?",
      runtime: r.runtime,
      model: r.model,
      purpose: r.purpose,
      connectionLabel: byConnection(r)[1],
      authType: r.authType,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      totalTokens: r.inputTokens === null || r.outputTokens === null ? null : r.inputTokens + r.outputTokens,
      costUsd: r.authType === "api_key" && r.pricedCostMicros !== null ? toUsd(r.pricedCostMicros) : null,
      priceVersion: r.priceVersion,
      ...(isPending(r) ? { costPending: true } : {}),
    }));
    return {
      month: m.month,
      timeZone: this.timeZone,
      daysInMonth: m.daysInMonth,
      daysElapsed: m.dayOfMonth,
      daysRemaining: m.daysInMonth - m.dayOfMonth,
      total,
      today,
      forecastCostUsd: toUsd(Math.round(forecastMonth(total.costMicroUsd, m.dayOfMonth, m.daysInMonth))),
      byUser: groupBy(rows, byUser),
      byRuntime: groupBy(rows, byRuntime),
      byModel: groupBy(rows, byModel),
      byConnection: groupBy(rows, byConnection),
      byPurpose: groupBy(rows, byPurpose),
      recent,
      priceVersion,
      settings: this.getSettings(),
    };
  }

  /** Today's cost so far (API key rows with a price) in integer micro-USD, in the service zone. */
  todayCostMicros(at: number): number {
    const m = monthInfo(at, this.timeZone);
    const row = this.db
      .select({ micros: sum(usageRecords.pricedCostMicros) })
      .from(usageRecords)
      .where(
        and(
          eq(usageRecords.authType, "api_key"),
          gte(usageRecords.createdAt, m.dayStart),
          lt(usageRecords.createdAt, m.dayEnd),
        ),
      )
      .get();
    return Number(row?.micros ?? 0);
  }

  /**
   * After a usage write (FR-9.5): if a threshold is set and today's cost is above it, notify the admins — once per
   * day. The day is claimed in a transaction before notifying, so the many writes of a busy day (or two at once)
   * send one notification. Never throws: a failure is logged with a fixed code and the run carries on. Only
   * notifies; never blocks anything.
   */
  /** The days already alerted (the setting is a JSON list; an older single day string is read as one). */
  private alertedDays(): string[] {
    const raw = this.settings.get(ALERTED_KEY);
    if (!raw) return [];
    try {
      const v = JSON.parse(raw) as unknown;
      if (Array.isArray(v)) return v.filter((d): d is string => typeof d === "string");
    } catch {
      // a plain day string (before #238)
    }
    return [raw];
  }

  checkDailyCost(at: number): void {
    try {
      const { dailyCostThresholdUsd: threshold } = this.getSettings();
      if (threshold === null) return;
      const day = monthInfo(at, this.timeZone).today;
      if (this.alertedDays().includes(day)) return;
      // Integers on both sides: a cost of exactly the threshold is not above it.
      const micros = this.todayCostMicros(at);
      if (!(micros > toMicros(threshold))) return;
      const amount = toUsd(micros);
      // Per day (#238 review r2): a cost settled late for an earlier day checks that day — and alerting it must not
      // let today alert again, so the recent alerted days are kept, not only the last one.
      const claimed = this.db.transaction(() => {
        const days = this.alertedDays();
        if (days.includes(day)) return false;
        this.settings.set(ALERTED_KEY, JSON.stringify([...days, day].sort().slice(-14)));
        return true;
      });
      if (!claimed) return;
      logEvent(this.log, "info", "usage.daily_cost_alert", { costUsd: amount });
      const today = monthInfo(this.now(), this.timeZone).today;
      if (day === today) this.notifyAdmins(amount, threshold);
      else this.notifyAdmins(amount, threshold, day);
    } catch (e) {
      logEvent(this.log, "warn", "usage.alert_failed", { err: e });
    }
  }
}
