import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaScreenStore } from "../src/admin/media-cache.js";
import { ApiError, errorCode, errorText, notifications, schedules } from "../src/api.js";
import { formNotes, saveSchedule } from "../src/schedules/form.js";

afterEach(() => vi.unstubAllGlobals());
const html = (status: number) => new Response("<html>", { status, headers: { "content-type": "text/html" } });
const json = (status: number, body: string) =>
  new Response(body, { status, headers: { "content-type": "application/json" } });
const said = async (answer: () => Response) => {
  vi.stubGlobal("window", { location: { reload: () => {} } });
  vi.stubGlobal("fetch", async () => answer());
  return errorText(
    await notifications.list().then(
      () => null,
      (e: unknown) => e,
    ),
  );
};
const LATE = "서버의 답이 늦어 결과를 확인하지 못했어요. 잠시 뒤 다시 확인해 주세요.";
const AWAY = "서버가 잠시 답하지 않아요. 잠시 뒤 다시 확인해 주세요.";
const BROKE = "서버에서 문제가 생겼어요. 잠시 뒤 다시 확인해 주세요.";

describe("what a failure without words of its own says (#570)", () => {
  it.each([
    [401, "로그인을 다시 확인해야 해요."],
    [403, "요청이 막혔어요. 로그인을 다시 확인해 주세요."],
    [408, LATE],
    [502, AWAY],
    [503, AWAY],
    [521, AWAY],
    [504, LATE],
    [524, LATE],
    [500, BROKE],
    [413, "보낸 내용이 너무 커요."],
    [429, "요청이 너무 많아요. 잠시 뒤 다시 해 주세요."],
    [404, "요청을 처리하지 못했어요. 잠시 뒤 다시 확인해 주세요."],
  ])("a page from in front of the server: %i", async (status, words) => {
    expect(await said(() => html(status))).toBe(words);
    expect(await said(() => json(status, ""))).toBe(words);
    expect(await said(() => json(status, "{}"))).toBe(words);
  });
  it("the server's own", async () => {
    expect(await said(() => json(500, '{"error":"internal_error"}'))).toBe(BROKE);
    expect(await said(() => json(503, '{"error":"shutting_down"}'))).toContain("다시 시작하는 중");
    expect(await said(() => json(404, '{"error":"not_found"}'))).toBe("찾을 수 없어요.");
    expect(await said(() => json(400, '{"error":"new_code"}'))).toContain("(new_code)");
    expect(errorText(new ApiError(0, "unknown"))).not.toContain("unknown");
    // Its status says it: the status's words alone. Not one of ours: never shown.
    expect(await said(() => json(500, '{"error":"new_code"}'))).toBe(BROKE);
    expect(await said(() => json(400, '{"error":"Bad <b>thing</b>"}'))).toBe(
      "요청을 처리하지 못했어요. 잠시 뒤 다시 확인해 주세요.",
    );
  });
  it.each([
    ["constructor", " (constructor)"],
    ["__proto__", " (__proto__)"],
    ["toString", ""],
  ])("a code named like what every object has is a new code: %s", async (code, tail) => {
    const body = `{"error":"${code}"}`;
    expect(await said(() => json(500, body))).toBe(BROKE);
    expect(await said(() => json(400, body))).toBe(
      `요청을 처리하지 못했어요. 잠시 뒤 다시 확인해 주세요.${tail}`,
    );
  });
  it("a shared code is never shown, by a status with no words either", async () => {
    for (const code of ["internal_error", "unknown"])
      expect(await said(() => json(400, `{"error":"${code}"}`))).toBe(
        "요청을 처리하지 못했어요. 잠시 뒤 다시 확인해 주세요.",
      );
  });
  it("a save kept by the media screen keeps its status's words", () => {
    const st = new MediaScreenStore();
    const id = st.beginSave({} as never, "r")!;
    const e = new ApiError(502, "unknown");
    st.settleSave(id, { ok: false, code: errorCode(e), text: errorText(e) });
    expect(st.save).toMatchObject({ phase: "failed", text: AWAY });
  });
  it.each([
    ["password_change_required", "임시 비밀번호를 먼저 바꿔야 해요. 화면을 새로 고쳐 주세요."],
    ["idempotency_conflict", "다른 대화에서 이미 보낸 메시지로 확인돼 보내지 않았어요."],
    ["share_own_item", "내가 공유한 것에는 할 수 없어요."],
    ["share_not_schedule_result", "예약 결과를 공유받은 것에서만 켤 수 있어요."],
    ["fork_unavailable", "이 서버에서는 지금 복사할 수 없어요."],
    ["unknown_skill", "목록에 없는 스킬이 들어 있어요. 화면을 새로 고친 뒤 다시 저장해 주세요."],
  ])("%s", (c, words) => {
    // Its own words before its status's.
    expect(errorText(new ApiError(503, c))).toBe(words);
  });
  it("the code itself stays: sending and uploads decide by it (#308)", async () => {
    vi.stubGlobal("fetch", async () => html(502));
    const e = await notifications.list().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe("unknown");
    expect(errorCode(e)).toBe("unknown");
  });
  const v = {
    name: "n",
    prompt: "p",
    timing: { type: "daily", time: "08:00" } as never,
    timeZone: "Asia/Seoul",
    skills: [],
    notify: true,
  };
  it.each([
    [502, null, true],
    [504, null, true],
    [500, null, true],
    [404, null, true],
    [400, "{}", true],
    [500, '{"error":"internal_error"}', true],
    [503, '{"error":"other"}', true],
    [400, '{"error":"invalid_request"}', false],
    [409, '{"error":"account_mismatch"}', false],
    // The server's own refusal, though it is named like the browser's word for no answer.
    [400, '{"error":"connection_failed"}', false],
    [503, '{"error":"shutting_down"}', false],
  ])("a schedule being made, %i %s: not known to be made (%s)", async (status, body, unsure) => {
    vi.stubGlobal("fetch", async () => (body === null ? html(status) : json(status, body)));
    const error = await saveSchedule(v, undefined, { settled: async () => null }, schedules).then(
      () => null,
      (e: unknown) => e,
    );
    const { failed } = formNotes({
      shown: true,
      options: [],
      optionsFailed: false,
      start: "ready",
      failure: { error, at: 0 },
      now: 0,
    });
    expect(failed!.includes("만들어졌는지 확인하지 못했어요")).toBe(unsure);
  });
});
