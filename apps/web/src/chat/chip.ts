import {
  limitApplies,
  type ChangeSettingsRequest,
  type ChatSettings,
  type RuntimeOption,
} from "@agentlee/shared";

/**
 * The chip's pure parts (#19): its label, what "공용으로 쓰기" needs, usage limits and the fallback notice. What a
 * change makes of the settings is never computed here — the server does it (`PUT …/settings`, and
 * `POST /api/settings/preview` on the new-conversation screen), so the screen cannot drift from its rules.
 */

export const RUNTIME_NAME: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

export const modelLabel = (options: RuntimeOption[] | undefined, runtime: string, model: string) =>
  options?.find((o) => o.runtime === runtime)?.models.find((m) => m.id === model)?.label ?? model;

/**
 * Where a read stands (#515): on its way — also when it is made again, whatever was read before —, failed, or read.
 * One that waits for the connection keeps what came of it last.
 */
export type ChipRead = "reading" | "failed" | "read";
type Asked = { isPending: boolean; isError: boolean; isFetching: boolean };
export const chipRead = (q: Asked): ChipRead =>
  q.isPending || q.isFetching ? "reading" : q.isError ? "failed" : "read";

/** "다시 시도" (#515): asks again for each of `reads` that failed — none that is there or on its way. */
export const readAgain = (...reads: (Asked & { refetch: () => unknown })[]) => {
  for (const q of reads) if (chipRead(q) === "failed") void q.refetch();
};

/** No runtime can be picked: there is none, or each is at its usage limit. Not known without a list. */
export const nothingToPick = (options: RuntimeOption[] | undefined, now: number) =>
  options?.every((o) => runtimeLimit(o, now).blocked) ?? false;

export type Reads = {
  /** A runtime is shown: where the defaults stand does not count then. */
  shown: boolean;
  options: RuntimeOption[] | undefined;
  /** The read of `options` (once it failed, the ones read before may still be there), and that of the defaults. */
  list: ChipRead;
  from: ChipRead;
  now: number;
};

/** What the chip's popover and the schedule form say of the two reads (#515), decided in this one place. */
export function readsSay(q: Reads): "reading" | "nothing to pick" | "no list" | "no defaults" | null {
  const from = q.shown ? "read" : q.from;
  if (q.list === "reading" || from === "reading") return "reading";
  if (q.list === "failed") return "no list";
  if (nothingToPick(q.options, q.now)) return "nothing to pick";
  return from === "failed" ? "no defaults" : null;
}

/** `Claude Code · Opus 5.5`; with none to show, `from`: where the read it comes from stands (#326, #515). */
export function chipLabel(
  s: { runtime: string; model: string } | null,
  options?: RuntimeOption[],
  from: ChipRead = "read",
): string {
  if (!s) return { reading: "불러오는 중…", failed: "불러오지 못함", read: "쓸 수 있는 런타임 없음" }[from];
  const name = RUNTIME_NAME[s.runtime] ?? s.runtime;
  return s.model ? `${name} · ${modelLabel(options, s.runtime, s.model)}` : name;
}

/** "공용으로 쓰기" is a choice only when the user has both their own and a shared connection for the runtime. */
export function canChooseShared(option: RuntimeOption | undefined): boolean {
  if (!option?.needsConnection) return false;
  const scopes = new Set(option.connections.map((c) => c.scope));
  return scopes.has("personal") && scopes.has("shared");
}

type Limit = { blocked: boolean; viaShared: boolean; until: number | null };

/** Until when `model` is limited on connection `c` (its latest applicable limit in force), or null. */
const connUntil = (c: RuntimeOption["connections"][number], model: string, now: number) => {
  const ends = c.limits.filter((l) => l.until > now && limitApplies(l.scope, model)).map((l) => l.until);
  return ends.length ? Math.max(...ends) : null;
};

/**
 * Usage limits for one model of a runtime (#19): `blocked` when the connection a run would take (personal first,
 * FR-11.3) is limited for it and there is no way around it (the server refuses, 403 `connection_limited`);
 * `viaShared` when only the personal ones are and a shared one is free — the chip switches with "공용으로 쓰기";
 * `until` = when the earliest of those limits ends.
 */
export function modelLimit(option: RuntimeOption | undefined, model: string, now: number): Limit {
  const conns = option?.needsConnection ? option.connections : [];
  const personal = conns.filter((c) => c.scope === "personal");
  const shared = conns.filter((c) => c.scope === "shared");
  const ends = conns.map((c) => connUntil(c, model, now)).filter((u): u is number => u !== null);
  const until = ends.length ? Math.min(...ends) : null;
  const first = personal.length ? personal : shared;
  const firstBlocked = first.length > 0 && first.every((c) => connUntil(c, model, now) !== null);
  const sharedFree = shared.some((c) => connUntil(c, model, now) === null);
  const viaShared = firstBlocked && personal.length > 0 && sharedFree;
  return { blocked: firstBlocked && !viaShared, viaShared, until };
}

/**
 * The same for a whole runtime: switching to it takes its default model, or its first model that is not limited
 * (the server's rule) — so it is `blocked` only when every model is, `viaShared` when none is free on the personal
 * connection but one is on the shared one.
 */
export function runtimeLimit(option: RuntimeOption | undefined, now: number): Limit {
  const per = (option?.models ?? []).map((m) => modelLimit(option, m.id, now));
  if (!per.length) return { blocked: false, viaShared: false, until: null };
  const free = per.some((l) => !l.blocked && !l.viaShared);
  const ends = per.map((l) => l.until).filter((u): u is number => u !== null);
  return {
    blocked: per.every((l) => l.blocked),
    viaShared: !free && per.some((l) => l.viaShared),
    until: ends.length ? Math.min(...ends) : null,
  };
}

const when = new Intl.DateTimeFormat("ko-KR", {
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
/** `11. 12. 오후 3:05` — when a usage limit ends. */
export const untilText = (ms: number) => when.format(ms);

/**
 * "기본값을 쓸 수 없어 ○○로 시작했어요" (FR-12.6), with the cause when it was a usage limit: "(사용 한도 · ○○ 이후
 * 다시 쓸 수 있어요)".
 */
export const noticeText = (
  n: { runtime: string; model: string; limitedUntil?: number | undefined },
  options?: RuntimeOption[],
) =>
  `기본값을 쓸 수 없어 ${chipLabel(n, options)}로 시작했어요` +
  (n.limitedUntil !== undefined ? ` (사용 한도 · ${untilText(n.limitedUntil)} 이후 다시 쓸 수 있어요)` : "");

/**
 * Asks the server for the fallback notice: what it hands over, or null — also when the request fails, so a notice is
 * never shown without the server having given it out (it stays there for the next page instead).
 */
export async function takeFallbackNotice<N>(consume: () => Promise<N | null>): Promise<N | null> {
  try {
    return await consume();
  } catch {
    return null;
  }
}

/** The conversation with only its notice cleared (nothing else of a possibly older response is applied). */
export const withoutNotice = <C extends { fallbackNotice: unknown }>(c: C): C => ({
  ...c,
  fallbackNotice: null,
});

/** Whether the next reply is answered differently from the last one (the chip says "다음 메시지부터"). */
export const differs = (
  s: Pick<ChatSettings, "runtime" | "model" | "effort"> | null,
  last: { runtime: string | null; model: string | null; effort: string | null } | undefined,
) =>
  !!s &&
  !!last?.runtime &&
  !!last.model &&
  (s.runtime !== last.runtime || s.model !== last.model || s.effort !== last.effort);

/**
 * The new-conversation chip's choice (#19, review #101 4차): each change is previewed by the server, in order, on
 * top of the previous result; `settled` is what the first message must be sent with — it waits for every pending
 * preview, so a message typed while one is still on its way never goes out with the old settings. When the latest
 * preview failed, `settled` rejects once with its error (the message is not sent) and then falls back to the last
 * good choice — what the chip still shows.
 */
export class ChipChoice<S> {
  private good: S | null = null;
  private pending: Promise<S | null> = Promise.resolve(null);
  constructor(private readonly preview: (base: S | null, change: ChangeSettingsRequest) => Promise<S>) {}

  /**
   * Previews `change` on the latest choice (or `start`); resolves with the new choice. `start` null — nothing known
   * yet, e.g. a change made before the defaults came (#312): the server computes it on the user's own start settings.
   */
  change(start: S | null, change: ChangeSettingsRequest): Promise<S> {
    const next = this.pending
      .catch(() => this.good)
      .then((prev) => this.preview(prev ?? start, change))
      .then((s) => {
        this.good = s;
        return s;
      });
    this.pending = next;
    return next;
  }

  /** The last good choice, once every preview is in: a refused one stays for `settled` to tell (#480). */
  last(): Promise<S | null> {
    return this.pending.catch(() => this.good);
  }

  /** The choice as it is now, for one send to settle later: changes made meanwhile are not its own (#480). */
  now(): Promise<S | null> {
    return this.pending;
  }

  /** The choice to create the conversation with (null: the server's start). `told`: the one refused is the latest. */
  async settled(p = this.pending, told?: () => void): Promise<S | null> {
    try {
      return await p;
    } catch (e) {
      // Reported once; the next send goes with the last good choice, unless another change came meanwhile.
      if (this.pending === p) {
        this.pending = Promise.resolve(this.good);
        told?.();
      }
      throw e;
    }
  }
}
