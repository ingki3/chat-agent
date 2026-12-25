import type {
  ChangeSettingsRequest,
  ChatSettings,
  CreateScheduleRequest,
  RuntimeOption,
  Schedule,
  ScheduleTiming,
  UpdateScheduleRequest,
} from "@agentlee/shared";
import { ApiError, errorCode, errorText } from "../api.js";
import { runtimeLimit } from "../chat/chip.js";

/**
 * The schedule form's pure parts (#55): what a save sends, what it says when it fails, the line next to the runtime
 * chip, and which skills the form lists. Kept apart from the component so each is tested on its own.
 */

export type FormValues = {
  name: string;
  prompt: string;
  timing: ScheduleTiming;
  timeZone: string;
  skills: string[];
  notify: boolean;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const asRequest = (c: ChatSettings): ChangeSettingsRequest => ({
  runtime: c.runtime,
  model: c.model,
  ...(c.effort ? { effort: c.effort } : {}),
  useShared: c.useShared,
});

/** A create that was sent and never answered (#326): the server may have made the schedule. */
class CreateUnanswered extends Error {}

/**
 * Saves the form. The chip's choice comes first, always: a preview still on its way is waited for and a failed one
 * throws before any request goes out — so a save never leaves with the defaults (or the old settings) while the
 * chip shows something else (review #108). `settled() === null`: the chip was not touched — no runtime·model is
 * sent and the server applies the creator's defaults (or keeps the schedule's own).
 */
export async function saveSchedule(
  v: FormValues,
  editing: Schedule | undefined,
  choice: { settled(): Promise<ChatSettings | null> },
  api: {
    create: (body: CreateScheduleRequest) => Promise<Schedule>;
    update: (id: string, body: UpdateScheduleRequest) => Promise<Schedule>;
  },
): Promise<Schedule> {
  const settled = await choice.settled();
  const picked = settled ? asRequest(settled) : {};
  if (!editing)
    return api
      .create({
        name: v.name,
        prompt: v.prompt,
        timing: v.timing,
        timeZone: v.timeZone,
        skills: v.skills,
        notify: v.notify,
        ...picked,
      })
      .catch((e: unknown) => {
        throw errorCode(e) === "connection_failed" ? new CreateUnanswered() : e;
      });
  const body: UpdateScheduleRequest = { ...picked };
  if (v.name.trim() !== editing.name) body.name = v.name;
  if (v.prompt.trim() !== editing.prompt) body.prompt = v.prompt;
  if (!same(v.timing, editing.timing)) body.timing = v.timing;
  if (v.timeZone !== editing.timeZone) body.timeZone = v.timeZone;
  if (!same([...v.skills].sort(), [...editing.skills].sort())) body.skills = v.skills;
  if (v.notify !== editing.notify) body.notify = v.notify;
  return Object.keys(body).length ? api.update(editing.id, body) : editing;
}

/** The server's refusal of a create with nothing to start on. */
export const NO_RUNTIME = "no_usable_runtime";

/**
 * A pick or a save that failed, and when (#326): never kept as words — `formNotes` says it as things stand now.
 * `startRead`: the read of the defaults the form had then.
 */
export type Failure = { error: unknown; at: number; startRead: number };

/**
 * What the form says about its runtime (#326), worked out in this one place from what is known now: `chip`, the line
 * next to the chip — why there is no runtime yet and what to do about it — and `failed`, what the last failure says
 * under the form. A create refused with nothing to start on says the chip's line, whatever it becomes.
 */
export function formNotes(q: {
  /** The chip shows a runtime. */
  shown: boolean;
  options: RuntimeOption[] | undefined;
  /** The latest read of `options` failed (the ones read before it may still be there). */
  optionsFailed: boolean;
  /**
   * The defaults: being read, not readable, or read with something to start on now or not — there may still be
   * something to pick then: the shared connection while one's own is at its limit. `startRead`: which read this is,
   * only ever compared for being another one — when an answer came says nothing about when it was worked out.
   */
  start: "loading" | "failed" | "none" | "ready";
  startRead: number;
  failure: Failure | null;
  now: number;
}): { chip: string | null; failed: string | null } {
  const { failure } = q;
  const code = failure && errorCode(failure.error);
  // The server's word on the defaults, until another read of them can be started on: one asked for after it — the
  // form drops the read on its way when it is refused.
  const refused = code === NO_RUNTIME && !(q.start === "ready" && q.startRead !== failure!.startRead);
  const chip = () => {
    if (q.optionsFailed) return "런타임 목록을 불러오지 못했어요 — 화면을 새로 고쳐 주세요.";
    if (q.shown && !refused) return null;
    if (q.options?.every((o) => runtimeLimit(o, q.now).blocked))
      return errorText(new ApiError(0, NO_RUNTIME));
    if (!refused && (!q.options || q.start === "loading")) return null;
    return !refused && q.start === "failed"
      ? "기본값을 불러오지 못했어요 — 런타임을 골라 주세요."
      : "기본값을 지금 쓸 수 없어요 — 런타임을 골라 주세요.";
  };
  const failed = () => {
    if (!failure) return null;
    if (code === NO_RUNTIME) return refused ? chip() : null;
    return failure.error instanceof CreateUnanswered
      ? "예약이 만들어졌는지 확인하지 못했어요. 연결이 돌아오면 화면을 새로 고쳐 예약 목록을 확인해 주세요."
      : errorText(failure.error);
  };
  return { chip: chip(), failed: failed() };
}

/** When the next of the runtimes at their usage limit can be picked again, or null. */
export function nextLimitEnd(options: RuntimeOption[] | undefined, now: number): number | null {
  const ends = (options ?? []).map((o) => runtimeLimit(o, now).until).filter((u) => u !== null);
  return ends.length ? Math.min(...ends) : null;
}

export type SkillRow = { name: string; available: boolean; checked: boolean; disabled: boolean };

/**
 * The skill checkboxes: every skill the caller may use now, and the schedule's own ones that they may not use any
 * more (permission revoked) — shown as "사용할 수 없어요", checked so they can be removed, and not selectable again
 * once removed.
 */
export function skillRows(
  allowed: readonly string[],
  selected: readonly string[],
  own: readonly string[],
): SkillRow[] {
  const ok = new Set(allowed);
  const revoked = [...new Set([...own, ...selected])].filter((s) => !ok.has(s));
  return [
    ...allowed.map((name) => ({ name, available: true, checked: selected.includes(name), disabled: false })),
    ...revoked.map((name) => {
      const checked = selected.includes(name);
      return { name, available: false, checked, disabled: !checked };
    }),
  ];
}
