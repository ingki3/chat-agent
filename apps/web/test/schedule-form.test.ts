import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatSettings, RuntimeOption, Schedule } from "@agentlee/shared";
import { ApiError, ResponseReadError, schedules } from "../src/api.js";
import { ChipChoice } from "../src/chat/chip.js";
import { formNotes, nextLimitEnd, saveSchedule, skillRows, type FormValues } from "../src/schedules/form.js";
import { cardNotice, changedProposal, type CardEvent, type CardNotice } from "../src/schedules/format.js";

/** Review #108: a save waits for the chip's choice; the skill rows keep a revoked skill visible to remove it. */

const LARGE: ChatSettings = {
  runtime: "claude-code",
  model: "fake-large",
  effort: "medium",
  useShared: false,
};
const SMALL: ChatSettings = { runtime: "claude-code", model: "fake-small", effort: null, useShared: false };
const values: FormValues = {
  name: "아침 브리핑",
  prompt: "관심 종목",
  timing: { type: "daily", time: "08:00" },
  timeZone: "Asia/Seoul",
  skills: [],
  notify: true,
};
const schedule: Schedule = {
  id: "s1",
  ...values,
  settings: LARGE,
  paused: false,
  nextRunAt: 1,
  conversationId: null,
  createdAt: 1,
  updatedAt: 1,
};

/** A preview the test answers by hand, and an API that records what was sent. */
function setup() {
  const previews: { resolve: (s: ChatSettings) => void; reject: (e: Error) => void }[] = [];
  const choice = new ChipChoice<ChatSettings>(
    () => new Promise<ChatSettings>((resolve, reject) => previews.push({ resolve, reject })),
  );
  const sent: { kind: "create" | "update"; body: object }[] = [];
  const api = {
    create: async (body: object) => (sent.push({ kind: "create", body }), schedule),
    update: async (_id: string, body: object) => (sent.push({ kind: "update", body }), schedule),
  };
  return { previews, choice, sent, api };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("saveSchedule waits for the chip's choice (review #108)", () => {
  it("create: the first change's preview is still on its way → nothing is sent until it arrives, then with it", async () => {
    const t = setup();
    void t.choice.change(LARGE, { model: "fake-small" }).catch(() => {});
    const saving = saveSchedule(values, undefined, t.choice, t.api);
    await tick();
    await tick();
    expect(t.sent).toEqual([]);
    t.previews[0]!.resolve(SMALL);
    await saving;
    expect(t.sent).toEqual([
      {
        kind: "create",
        body: { ...values, runtime: "claude-code", model: "fake-small", useShared: false },
      },
    ]);
  });

  it("create and edit: the first preview fails → the save fails and no request is sent", async () => {
    for (const editing of [undefined, schedule]) {
      const t = setup();
      void t.choice.change(LARGE, { model: "fake-small" }).catch(() => {});
      const saving = saveSchedule({ ...values, name: "바뀐 이름" }, editing, t.choice, t.api);
      await tick();
      expect(t.sent).toEqual([]);
      t.previews[0]!.reject(new Error("model_not_allowed"));
      await expect(saving).rejects.toThrow("model_not_allowed");
      expect(t.sent).toEqual([]);
    }
  });

  it("edit: a delayed preview is waited for; only changed fields go out", async () => {
    const t = setup();
    void t.choice.change(LARGE, { model: "fake-small" }).catch(() => {});
    const saving = saveSchedule({ ...values, name: "새 이름" }, schedule, t.choice, t.api);
    await tick();
    expect(t.sent).toEqual([]);
    t.previews[0]!.resolve(SMALL);
    await saving;
    expect(t.sent).toEqual([
      {
        kind: "update",
        body: { runtime: "claude-code", model: "fake-small", useShared: false, name: "새 이름" },
      },
    ]);
  });

  it("the chip not touched: no runtime·model is sent (the server's defaults)", async () => {
    const t = setup();
    await saveSchedule(values, undefined, t.choice, t.api);
    expect(t.sent).toEqual([{ kind: "create", body: values }]);
  });
});

const CODEX: ChatSettings = { runtime: "codex", model: "fake-codex", effort: "high", useShared: true };

describe("a runtime picked before anything was known (#326)", () => {
  it("asked with no base; the save carries the four values the server confirmed", async () => {
    const asked: unknown[] = [];
    const choice = new ChipChoice<ChatSettings>(
      async (base, change) => (asked.push({ base, change }), CODEX),
    );
    const t = setup();
    await choice.change(null, { runtime: "codex" });
    await saveSchedule(values, undefined, choice, t.api);
    expect(asked).toEqual([{ base: null, change: { runtime: "codex" } }]);
    expect(t.sent).toEqual([
      {
        kind: "create",
        body: { ...values, runtime: "codex", model: "fake-codex", effort: "high", useShared: true },
      },
    ]);
  });
});

const NOW = 1_000;
const option = (...until: number[]): RuntimeOption => ({
  runtime: "codex",
  needsConnection: true,
  models: [{ id: "m", label: "M", efforts: [] }] as unknown as RuntimeOption["models"],
  connections: [
    { scope: "personal", limits: until.map((u) => ({ scope: "all", until: u })) },
  ] as unknown as RuntimeOption["connections"],
});
const FREE = option();
const LIMITED = option(NOW + 1);
type Notes = Parameters<typeof formNotes>[0];
const q: Notes = {
  shown: false,
  options: [FREE],
  list: "read",
  from: "read",
  failure: null,
  now: NOW,
};
const PICK = "기본값을 지금 쓸 수 없어요 — 런타임을 골라 주세요.";
const ADMIN = "쓸 수 있는 런타임이 없어요 — 관리자에게 문의하세요.";
const LIST = "런타임 목록을 불러오지 못했어요 — 위의 런타임·모델을 눌러 다시 시도해 주세요.";
const failedText = (error: unknown) => formNotes({ ...q, failure: { error, at: NOW } }).failed;

describe("the line next to the chip (#326 C2)", () => {
  const line = (over: Partial<Notes>) => {
    const n = formNotes({ ...q, ...over });
    expect(n.failed).toBeNull();
    return n.chip;
  };

  it("nothing to start on, but something to pick", () => {
    expect(line({})).toBe(PICK);
  });
  it("the defaults could not be read", () => {
    expect(line({ from: "failed" })).toBe("기본값을 불러오지 못했어요 — 런타임을 골라 주세요.");
  });
  it("nothing to pick: an empty list, or every runtime at its limit — until the limit ends", () => {
    for (const from of ["read", "failed"] as const) {
      expect(line({ from, options: [] })).toBe(ADMIN);
      expect(line({ from, options: [LIMITED] })).toBe(ADMIN);
      expect(line({ from, options: [LIMITED, FREE] })).not.toBe(ADMIN);
      expect(line({ from, options: [LIMITED], now: NOW + 1 })).not.toBe(ADMIN);
    }
  });
  it("the list could not be read: said with or without a choice, and with a list read before", () => {
    for (const shown of [true, false])
      for (const options of [undefined, [FREE], [LIMITED]])
        expect(line({ shown, options, list: "failed" })).toBe(LIST);
  });
  it("a choice shown, or one of the two being read — again too (#515): nothing", () => {
    for (const from of ["read", "failed", "reading"] as const) expect(line({ from, shown: true })).toBeNull();
    for (const options of [undefined, [FREE], [LIMITED], []])
      for (const other of ["read", "failed", "reading"] as const) {
        expect(line({ options, from: "reading", list: other })).toBeNull();
        expect(line({ options, from: other, list: "reading" })).toBeNull();
      }
  });
});

describe("a save refused with nothing to start on (409, #326 C2)", () => {
  const failure = { error: new ApiError(409, "no_usable_runtime"), at: NOW };
  const both = (over: Partial<Notes>) => {
    const n = formNotes({ ...q, failure, ...over });
    expect(n.failed).toBe(n.chip);
    return n.chip;
  };

  it("says the chip's line, as the list, the limits and the defaults stand now", () => {
    // The list still on its way, whatever the defaults do: not the administrator's line.
    for (const from of ["read", "failed", "reading"] as const)
      expect(both({ from, list: "reading", options: undefined })).toBe(PICK);
    expect(both({})).toBe(PICK);
    expect(both({ options: [] })).toBe(ADMIN);
    expect(both({ options: [LIMITED] })).toBe(ADMIN);
    expect(both({ options: [LIMITED], now: NOW + 1 })).toBe(PICK);
    expect(both({ list: "failed" })).toBe(LIST);
  });
  it("is not over by itself: defaults to start on, whenever they were asked for, change nothing", () => {
    for (const shown of [true, false]) {
      expect(both({ shown })).toBe(PICK);
      expect(both({ shown, options: [LIMITED] })).toBe(ADMIN);
      expect(both({ shown, list: "failed" })).toBe(LIST);
      // Nor does a read under way (#515).
      expect(both({ shown, list: "reading", from: "reading" })).toBe(PICK);
      expect(both({ shown, list: "reading", from: "reading", options: [LIMITED] })).toBe(ADMIN);
    }
    // Before the defaults that could not be read, too.
    expect(both({ from: "failed" })).toBe(PICK);
  });
});

describe("when the next usage limit ends (#326)", () => {
  it("the earliest one still in force, or null", () => {
    expect(nextLimitEnd([option(NOW + 9), option(NOW + 5), FREE], NOW)).toBe(NOW + 5);
    expect(nextLimitEnd([option(NOW + 9), option(NOW + 5)], NOW + 5)).toBe(NOW + 9);
    expect(nextLimitEnd([option(NOW + 9)], NOW + 9)).toBeNull();
    expect(nextLimitEnd([FREE], NOW)).toBeNull();
    expect(nextLimitEnd(undefined, NOW)).toBeNull();
  });
});

describe("what a save that failed says (#326 C6)", () => {
  const UNSURE =
    "예약이 만들어졌는지 확인하지 못했어요. 연결이 돌아오면 화면을 새로 고쳐 예약 목록을 확인해 주세요.";
  const untouched = { settled: async () => null };
  const failing = (e: unknown) => {
    let calls = 0;
    const send = async (): Promise<Schedule> => {
      calls++;
      throw e;
    };
    return { create: send, update: send, calls: () => calls };
  };
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("saved");
      },
      (e: unknown) => e,
    );

  it("no answer to a create: not known whether it was made; asked once", async () => {
    const api = failing(new TypeError("Failed to fetch"));
    const e = await failure(saveSchedule(values, undefined, untouched, api));
    expect(failedText(e)).toBe(UNSURE);
    expect(api.calls()).toBe(1);
  });
  it("no answer before the create (the chip's preview): an ordinary connection failure, nothing sent", async () => {
    const api = failing(new Error("not reached"));
    const choice = { settled: () => Promise.reject(new TypeError("Failed to fetch")) };
    const e = await failure(saveSchedule(values, undefined, choice, api));
    expect(failedText(e)).toBe("서버에 연결하지 못했어요.");
    expect(api.calls()).toBe(0);
  });
  it("no answer to an edit, a refusal, an answer that cannot be read: as before", async () => {
    const lost = failing(new TypeError("Failed to fetch"));
    const edit = await failure(saveSchedule({ ...values, name: "새 이름" }, schedule, untouched, lost));
    expect(failedText(edit)).toBe("서버에 연결하지 못했어요.");
    for (const [e, text] of [
      [new ApiError(400, "invalid_date"), "없는 날짜예요."],
      [new ResponseReadError("schema", "match"), "서버 응답의 형식이 예상과 달라요."],
    ] as const)
      expect(failedText(await failure(saveSchedule(values, undefined, untouched, failing(e))))).toBe(text);
  });
});

describe("the account a new schedule is made for (#326 C4)", () => {
  afterEach(() => void vi.unstubAllGlobals());
  it("goes with the create request", async () => {
    const fetched = vi.fn<typeof fetch>(async () => Response.json(schedule, { status: 201 }));
    vi.stubGlobal("fetch", fetched);
    await schedules.create(values, "user-a");
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fetched.mock.calls[0]![0]).toBe("/api/schedules");
    expect(new Headers(fetched.mock.calls[0]![1]?.headers).get("x-agentlee-account")).toBe("user-a");
  });
});

describe("skill rows (review #108)", () => {
  it("lists a revoked skill of the schedule as unavailable: checked to remove, not selectable once removed", () => {
    const allowed = ["kr-stock-skill", "us-stock-skill"];
    const own = ["old-skill", "kr-stock-skill"];
    expect(skillRows(allowed, own, own)).toEqual([
      { name: "kr-stock-skill", available: true, checked: true, disabled: false },
      { name: "us-stock-skill", available: true, checked: false, disabled: false },
      { name: "old-skill", available: false, checked: true, disabled: false },
    ]);
    // Removed, another allowed one picked: the revoked one stays visible but cannot be picked again.
    expect(skillRows(allowed, ["kr-stock-skill", "us-stock-skill"], own)).toEqual([
      { name: "kr-stock-skill", available: true, checked: true, disabled: false },
      { name: "us-stock-skill", available: true, checked: true, disabled: false },
      { name: "old-skill", available: false, checked: false, disabled: true },
    ]);
    expect(skillRows(allowed, [], [])).toHaveLength(2);
  });
});

describe("a confirm refused because the card changed (review #108)", () => {
  it("gives the card as it is now, only for proposal_changed", () => {
    const proposal = {
      id: "p",
      status: "proposed",
      name: "n",
      prompt: "p",
      timing: { type: "daily", time: "08:00" },
      timeZone: "Asia/Seoul",
      skills: [],
      notify: true,
      settings: SMALL,
      next: [1],
      scheduleId: null,
      createdAt: 1,
      version: "v2",
    };
    expect(changedProposal({ error: "proposal_changed", proposal })).toEqual(proposal);
    expect(changedProposal({ error: "no_usable_runtime" })).toBeUndefined();
    expect(changedProposal(undefined)).toBeUndefined();
  });
});

describe("the card's message (review #108 2차)", () => {
  const run = (events: CardEvent[]) => events.reduce<CardNotice>(cardNotice, null);
  it("a dismiss after a 409 clears “다시 눌러 주세요”; a failed dismiss shows its own error", () => {
    expect(run([{ type: "start" }, { type: "changed" }])).toEqual({ kind: "changed" });
    // 409, then 취소 succeeds: no stale "press again".
    expect(run([{ type: "start" }, { type: "changed" }, { type: "start" }, { type: "ok" }])).toBeNull();
    // 409, then 취소 fails: its error is shown (not hidden behind the old notice).
    const err = new Error("dismiss failed");
    expect(
      run([{ type: "start" }, { type: "changed" }, { type: "start" }, { type: "error", error: err }]),
    ).toEqual({
      kind: "error",
      error: err,
    });
    // A confirm error, then a new press: cleared while it is on its way.
    expect(run([{ type: "error", error: err }, { type: "start" }])).toBeNull();
  });
});
