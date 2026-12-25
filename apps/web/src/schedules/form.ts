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
const NO_RUNTIME = "no_usable_runtime";

/**
 * The line next to the chip (#326): why there is no runtime yet and what to do about it, or null. `start`: how the
 * defaults stand while there is none to show — being read, not readable, or read with nothing to start on now (there
 * may still be something to pick: the shared connection while one's own is at its limit). `at`: when `options` came.
 */
export function runtimeNote(q: {
  /** The chip shows a runtime. */
  shown: boolean;
  options: RuntimeOption[] | undefined;
  optionsFailed: boolean;
  at: number;
  start: "loading" | "failed" | "none";
}): string | null {
  if (!q.options)
    return q.optionsFailed ? "런타임 목록을 불러오지 못했어요 — 화면을 새로 고쳐 주세요." : null;
  if (q.shown) return null;
  if (q.options.every((o) => runtimeLimit(o, q.at).blocked)) return errorText(new ApiError(0, NO_RUNTIME));
  if (q.start === "loading") return null;
  return q.start === "failed"
    ? "기본값을 불러오지 못했어요 — 런타임을 골라 주세요."
    : "기본값을 지금 쓸 수 없어요 — 런타임을 골라 주세요.";
}

/** What a failed save says. `note`: the chip's line for "nothing to start on", when the server refuses for that. */
export function saveErrorText(e: unknown, note: string | null): string {
  if (e instanceof CreateUnanswered)
    return "예약이 만들어졌는지 확인하지 못했어요. 연결이 돌아오면 화면을 새로 고쳐 예약 목록을 확인해 주세요.";
  return (errorCode(e) === NO_RUNTIME && note) || errorText(e);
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
