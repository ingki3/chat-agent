import { afterEach, expect, it, vi } from "vitest";
import {
  meetingLines,
  meetingLineText,
  meetingStamp,
  MEETING_MINUTES_PROMPT,
  type MeetingView,
} from "@agentlee/shared";
import { defaultScript, FakeRuntime, type FakeStep } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { closers, noteWithLines, piece, start } from "./helpers/meeting-app.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * #660: the names the minutes run finds — the real server, database and MCP tool, a scripted runtime in the model's
 * place. Every name is invented.
 */
const TEXTS = {
  100: "김팀장님, 안녕하세요?",
  201: "네, 잘 지내시죠.",
  302: "저는 홍길동입니다.",
  400: "그럼 시작하죠.",
};
type App = Awaited<ReturnType<typeof start>>;
/** A line by its words: its speaker as the tool counts them (from 1), its time as the transcript shows it, its id. */
type Of = (word: string) => { speaker: number; at: string; line: string };
type Attempt = (of: Of) => FakeStep[];
const NAMES = "meeting_speaker_names";
const call = (input: Record<string, unknown>): FakeStep => ({ call: NAMES, input });
const MINUTES: FakeStep = { minutes: true };
const KIM = (of: Of) => ({
  speaker: of("지내시죠").speaker,
  name: "김팀장",
  at: [of("김팀장").at, of("지내시죠").at],
  why: "불러서 대답함",
});
const HONG = (of: Of) => ({
  speaker: of("홍길동").speaker,
  name: "홍길동",
  at: [of("홍길동").at],
  why: "자기소개",
});

/** A meeting at its end; the n-th minutes run does what the n-th attempt says (then the last one's again). */
async function meeting(attempts: Attempt[], o: { question?: Attempt; texts?: Record<number, string> } = {}) {
  let id = "";
  let n = 0;
  const of: Of = (word) => {
    const snap = t.app.meetings!.snapshot(id, { original: true })!;
    const l = meetingLines(snap.transcript).find((x) => x.kind === "speech" && x.text.includes(word));
    if (l?.kind !== "speech") throw new Error(`no line with ${word}`);
    return { speaker: l.speaker! + 1, at: meetingStamp(l.startMs), line: l.id };
  };
  const runtime = new FakeRuntime({
    runTools: true,
    script: (input, memory) => {
      if (input.text === MEETING_MINUTES_PROMPT) return attempts[Math.min(n++, attempts.length - 1)]!(of);
      return o.question ? o.question(of) : defaultScript(input, memory);
    },
  });
  const t: App = await start({ runtime, script: { texts: o.texts ?? TEXTS } });
  const m = await t.create();
  id = m.conversation.id;
  await t.upload(
    m,
    1,
    piece([
      [100, 7_000],
      [201, 7_000],
      [302, 7_000],
      [400, 7_000],
    ]),
  );
  await t.idle();
  const reader = { userId: t.f.users.owner.id, conversationId: id };
  return {
    t,
    m,
    id,
    of,
    reader,
    finish: async () => {
      await t.finish(m, 1);
      return (await t.settle(id))?.status;
    },
    lines: async () =>
      meetingLines(await t.transcript(id), (await t.view(id)).names)
        .map(meetingLineText)
        .join("\n"),
    tool: () => JSON.stringify(t.app.meetings!.readTool(reader, {})),
    note: () => noteWithLines(t.app, id),
    minutes: () =>
      t.db.$client.prepare("select content from artifact_versions order by rowid").pluck().all() as string[],
    put: async (speaker: number, name: string) =>
      t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/names`, {
        speaker: speaker - 1,
        name,
        version: (await t.transcript(id)).version,
      }),
    retry: (attempt: number) => t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt }),
    rows: () =>
      t.db.$client
        .prepare("select speaker + 1 as speaker, name, line from meeting_speaker_names order by speaker")
        .all() as { speaker: number; name: string; line: string | null }[],
    /** Everything recorded of the conversation's runs, and as it is read again. */
    records: async () =>
      [
        ...(t.db.$client.prepare("select parts from messages").pluck().all() as string[]),
        ...(t.db.$client.prepare("select data from run_events").pluck().all() as string[]),
        (await t.api(t.f.cookies.owner, "GET", `/api/conversations/${id}`)).body,
        JSON.stringify(await t.view(id)),
        (await t.api(t.f.cookies.owner, "GET", `/api/meetings/${id}/events`)).body,
        t.log.join(""),
      ].join("\n"),
  };
}
type Meeting = Awaited<ReturnType<typeof meeting>>;
const names = async (x: Meeting) =>
  ((await x.t.view(x.id)).names ?? []).map(
    (n) => `${n.speaker + 1}:${n.name}${n.foundMs === undefined ? "" : "?"}`,
  );

it("C1, C4: found at the minutes — the page, the tool, a note with the lines and the minutes say the same names", async () => {
  const x = await meeting([(of) => [call({ speakers: [KIM(of), HONG(of)] }), MINUTES]]);
  // Recorded, not over: no names.
  expect(await names(x)).toEqual([]);
  expect(await x.finish()).toBe("done");
  const [kim, hong] = [x.of("지내시죠").speaker, x.of("홍길동").speaker];
  for (const text of [await x.lines(), x.tool(), x.note()]) {
    expect(text).toContain(`화자 ${kim}(김팀장, 추정): 네, 잘 지내시죠.`);
    expect(text).toContain(`화자 ${hong}(홍길동, 추정): 저는 홍길동입니다.`);
    expect(text).toContain(`화자 ${x.of("시작하죠").speaker}: 그럼 시작하죠.`);
  }
  expect(x.minutes()).toHaveLength(1);
  expect(x.minutes()[0]).toContain(`- 화자 ${kim} → 김팀장(추정)`);
  expect(x.minutes()[0]).toContain(`- 화자 ${x.of("시작하죠").speaker} → 화자 ${x.of("시작하죠").speaker}`);
  // Written over and cleared: its owner's.
  expect((await x.put(kim, "김서연")).statusCode).toBe(204);
  expect((await x.put(hong, "")).statusCode).toBe(204);
  expect(await x.lines()).toContain(`화자 ${kim}(김서연): 네`);
  expect(await x.lines()).toContain(`화자 ${hong}: 저는`);
  expect(x.rows().every((r) => r.line === null)).toBe(true);
});

it("C4: not called, or called in a wrong shape — numbers, and the minutes are made as ever", async () => {
  for (const steps of [[MINUTES], [call({ speakers: "홍길동" }), MINUTES], [call({}), MINUTES]]) {
    const x = await meeting([() => steps]);
    expect(await x.finish()).toBe("done");
    expect(await names(x)).toEqual([]);
    expect(x.minutes()).toHaveLength(1);
  }
});

it("C4: called twice — the last one of the right shape replaces them all; one of a wrong shape changes nothing", async () => {
  const x = await meeting([
    (of) => [
      call({ speakers: [KIM(of)] }),
      call({ speakers: [HONG(of)] }),
      call({ speakers: [KIM(of)], extra: 1 }),
      MINUTES,
    ],
  ]);
  expect(await x.finish()).toBe("done");
  expect(await names(x)).toEqual([`${x.of("홍길동").speaker}:홍길동?`]);
  // The minutes: the last answer that was given.
  expect(x.minutes()[0]).toContain("홍길동(추정)");
  expect(x.minutes()[0]).not.toContain("김팀장(추정)");
});

it("C4: replacing them fails halfway — all of the earlier ones stay, the minutes are made", async () => {
  const LEE = (of: Of) => ({
    ...HONG(of),
    speaker: of("이하늘").speaker,
    name: "이하늘",
    at: [of("이하늘").at],
  });
  const x = await meeting(
    [
      (of) => [
        call({ speakers: [KIM(of), HONG(of)] }),
        call({ speakers: [LEE(of), { ...HONG(of), name: "홍길" }] }),
        MINUTES,
      ],
    ],
    { texts: { ...TEXTS, 400: "이하늘입니다. 그럼 시작하죠." } },
  );
  // The second of the new ones: the earlier ones are gone by then, and the first new one is in.
  x.t.db.$client.exec(
    `create trigger refuse before insert on meeting_speaker_names
     when new.name = '홍길' and (select group_concat(name) from meeting_speaker_names) = '이하늘'
     begin select raise(abort, 'refused'); end`,
  );
  expect(await x.finish()).toBe("done");
  expect(x.rows()).toEqual(
    [
      { speaker: x.of("지내시죠").speaker, name: "김팀장", line: x.of("김팀장").line },
      { speaker: x.of("홍길동").speaker, name: "홍길동", line: x.of("홍길동").line },
    ].sort((a, b) => a.speaker - b.speaker),
  );
  expect(x.minutes()).toHaveLength(1);
});

it("C4: failed after — the names stay; 다시 만들기 clears the found ones only, and a run of before gives none", async () => {
  const x = await meeting([
    (of) => [call({ speakers: [KIM(of), HONG(of)] }), { fail: "boom" }],
    (of) => [
      call({ speakers: [{ ...KIM(of), name: null, at: [] }, HONG(of), { ...KIM(of), speaker: 1 }] }),
      MINUTES,
    ],
  ]);
  expect(await x.finish()).toBe("failed");
  const [kim, hong] = [x.of("지내시죠").speaker, x.of("홍길동").speaker];
  const other = x.of("시작하죠").speaker;
  expect(await names(x)).toEqual([`${kim}:김팀장?`, `${hong}:홍길동?`].sort());
  const old = (await x.t.view(x.id)).minutes!.runId!;
  // One written over, one cleared; the third number is the only found name left.
  expect((await x.put(hong, "")).statusCode).toBe(204);
  expect((await x.put(other, "박도윤")).statusCode).toBe(204);
  expect((await x.retry(0)).json<MeetingView>().status).toBe("finalizing");
  expect(x.rows()).toEqual(
    [
      { speaker: hong, name: "", line: null },
      { speaker: other, name: "박도윤", line: null },
    ].sort((a, b) => a.speaker - b.speaker),
  );
  // The earlier attempt's run, come late: refused.
  expect(x.t.app.meetings!.nameTool({ ...x.reader, runId: old }, { speakers: [KIM(x.of)] })).toEqual({
    ok: false,
    code: "meeting_names_closed",
  });
  expect(await x.t.settle(x.id)).toMatchObject({ status: "done" });
  // The cleared number takes none; the written one stays.
  expect(await names(x)).toEqual([`${hong}:`, `${other}:박도윤`].sort());
  expect(x.minutes().at(-1)).toContain(`- 화자 ${other} → 박도윤\n`);
});

it("C3: a name its owner writes for another number: the found one goes, and comes back once it is cleared", async () => {
  const x = await meeting([(of) => [call({ speakers: [KIM(of)] }), MINUTES]]);
  await x.finish();
  const [kim, hong] = [x.of("지내시죠").speaker, x.of("홍길동").speaker];
  await x.put(hong, "김 팀장");
  expect(await names(x)).toEqual([`${hong}:김 팀장`]);
  expect(x.tool()).not.toContain("추정)");
  await x.put(hong, "");
  expect(await names(x)).toContain(`${kim}:김팀장?`);
});

it("C4: a question, a stopped meeting and the switch off take no names", async () => {
  const x = await meeting([() => [MINUTES]], {
    question: (of) => [call({ speakers: [KIM(of)] }), { text: "네." }],
  });
  const ask = async () => {
    const r = await x.t.api(x.t.f.cookies.owner, "POST", `/api/conversations/${x.id}/messages`, {
      text: "누구예요?",
    });
    expect(r.statusCode, r.body).toBeLessThan(300);
    await vi.waitFor(() => expect(x.t.app.runs!.active(x.id)).toBeFalsy(), { timeout: 20_000 });
  };
  await ask();
  expect(x.rows()).toEqual([]);
  expect(await x.finish()).toBe("done");
  await ask();
  expect(x.rows()).toEqual([]);
  const run = { ...x.reader, runId: (await x.t.view(x.id)).minutes!.runId! };
  const closed = { ok: false, code: "meeting_names_closed" };
  expect(x.t.app.meetings!.nameTool(run, { speakers: [KIM(x.of)] })).toEqual(closed);
  // While the minutes are made, by their own run: taken — unless the switch is off, or it is another's.
  x.t.db.$client.prepare("update meetings set status = 'finalizing'").run();
  const kim = KIM(x.of);
  x.t.app.meetings!.setEnabled(true);
  expect(x.t.app.meetings!.nameTool({ ...run, userId: x.t.f.users.admin.id }, { speakers: [kim] })).toEqual(
    closed,
  );
  expect(x.t.app.meetings!.nameTool(run, { speakers: [kim] })).toMatchObject({ ok: true, count: 1 });
  (x.t.app.meetings! as unknown as { o: { switch: { set(on: boolean): void } } }).o.switch.set(false);
  expect(x.t.app.meetings!.nameTool(run, { speakers: [kim] })).toEqual(closed);

  const s = await meeting([(of) => [call({ speakers: [KIM(of)] }), MINUTES]]);
  await s.t.api(s.t.f.cookies.owner, "POST", `/api/meetings/${s.id}/stop`, { reason: "user" });
  await s.t.idle();
  expect((await s.t.view(s.id)).status).toBe("stopped");
  expect(s.rows()).toEqual([]);
});

it("C4: after a restart the names are as they were", async () => {
  const x = await meeting([(of) => [call({ speakers: [KIM(of)] }), { fail: "boom" }]]);
  await x.finish();
  const before = (await x.t.view(x.id)).names;
  expect(before).toHaveLength(1);
  await x.t.app.close();
  closers.pop();
  const later = await start({ db: x.t.db, dataDir: x.t.dataDir, family: x.t.f });
  expect((await later.view(x.id)).names).toEqual(before);
});

it("C5, C8: a name that did not pass and every why are recorded nowhere, refused calls too; the right one is not told twice", async () => {
  const x = await meeting(
    [
      (of) => [
        call({
          speakers: [KIM(of), { ...HONG(of), name: "남궁민수", why: "까닭은비밀" }],
        }),
        call({ 남궁민수: 1, speakers: [] }),
        call({ speakers: [{ ...HONG(of), 남궁민수: "까닭은비밀" }] }),
        call({ speakers: "남궁민수" }),
        MINUTES,
      ],
    ],
    { question: (of) => [call({ speakers: [{ ...HONG(of), name: "남궁민수" }] }), { text: "네." }] },
  );
  expect(await x.finish()).toBe("done");
  await x.t.api(x.t.f.cookies.owner, "POST", `/api/conversations/${x.id}/messages`, { text: "누구예요?" });
  await vi.waitFor(() => expect(x.t.app.runs!.active(x.id)).toBeFalsy(), { timeout: 20_000 });
  const all = await x.records();
  expect(all).toContain(NAMES);
  expect(all).not.toMatch(/남궁민수|까닭은비밀|불러서 대답함/);
  expect(x.t.log.join("")).not.toMatch(/김팀장|홍길동/);
  expect(x.t.log.join("")).toContain("meeting.names");
  // How many speakers a call named is all that is kept of it.
  const calls = (x.t.db.$client.prepare("select data from run_events").pluck().all() as string[]).filter(
    (d) => d.includes(NAMES),
  );
  expect(calls.map((d) => (JSON.parse(d) as { input?: unknown }).input)).toEqual([
    { speakers: 2 },
    { speakers: 0 },
    { speakers: 1 },
    { speakers: 0 },
    { speakers: 1 },
  ]);
});

it("C5: the answer says every speaker's name and none of the transcript again", async () => {
  const x = await meeting([() => [MINUTES]]);
  await x.finish();
  x.t.db.$client.prepare("update meetings set status = 'finalizing'").run();
  const run = { ...x.reader, runId: (await x.t.view(x.id)).minutes!.runId! };
  const r = x.t.app.meetings!.nameTool(run, { speakers: [KIM(x.of), { ...HONG(x.of), name: "이서연" }] });
  const said = JSON.stringify(r);
  expect(said).toContain(`화자 ${x.of("지내시죠").speaker} → 김팀장(추정)`);
  expect(said).toContain("<external_content");
  for (const not of ["안녕하세요", "지내시죠", "이서연"]) expect(said).not.toContain(not);
});

it("C5: a value known before is no name; one registered later takes the name away, from the state's answer too", async () => {
  const [a, b] = ["SYNTH660 Alpha", "SYNTH660Beta"];
  const texts = {
    ...TEXTS,
    201: `네, ${a}입니다.`,
    302: `저는 ${b} 팀입니다.`,
    400: "SYNTH660\u3000Alpha 님",
  };
  knownSecrets.add(a);
  closers.push(() => knownSecrets.remove(a));
  const x = await meeting(
    [
      (of) => [
        call({
          speakers: [
            { speaker: of("네, ").speaker, name: "[숨김]", at: [of("네, ").at], why: "" },
            { speaker: of("저는").speaker, name: b, at: [of("저는").at], why: "" },
            // Said with another space: the value's own words are in no line, and what the line has is no name.
            { speaker: of("Alpha").speaker, name: a, at: [of("Alpha").at], why: "" },
          ],
        }),
        MINUTES,
      ],
    ],
    { texts },
  );
  expect(await x.finish()).toBe("done");
  const speaker = x.of("저는").speaker;
  expect(await names(x)).toEqual([`${speaker}:${b}?`]);
  expect(x.tool()).not.toContain(a);
  const gone = async () => {
    expect(await names(x)).toEqual([]);
    const events = (await x.t.api(x.t.f.cookies.owner, "GET", `/api/meetings/${x.id}/events`)).body;
    for (const text of [x.tool(), x.note(), await x.lines(), events]) {
      expect(text).not.toMatch(/추정\)|"foundMs"/);
      expect(text).not.toContain(b);
    }
  };
  // A longer value: only the line is masked, the name alone is not one.
  const longer = `${b} 팀입니다`;
  knownSecrets.add(longer);
  await gone();
  await x.t.app.storedRescrub!.idle();
  await gone();
  knownSecrets.remove(longer);
});

it("C2: a line not as it was said is no evidence, as it is stored too", async () => {
  const value = "SYNTH660Gamma이름은";
  knownSecrets.add(value);
  closers.push(() => knownSecrets.remove(value));
  const x = await meeting(
    [
      (of) => [
        call({
          speakers: [
            { speaker: of("이하늘").speaker, name: "이하늘", at: [of("이하늘").at], why: "" },
            { speaker: of("박도윤").speaker, name: "박도윤", at: [of("박도윤").at], why: "" },
          ],
        }),
        MINUTES,
      ],
    ],
    { texts: { ...TEXTS, 100: "SYNTH660Gamma", 201: "이름은 이하늘입니다.", 302: "저는 박도윤입니다." } },
  );
  expect(await x.finish()).toBe("done");
  expect(x.tool()).toContain(":  이하늘입니다.");
  expect(await names(x)).toEqual([`${x.of("박도윤").speaker}:박도윤?`]);
});

it("C5: a name itself registered later: a number — before the row is masked and after, when both read the same", async () => {
  const x = await meeting([(of) => [call({ speakers: [HONG(of)] }), MINUTES]], {
    texts: { ...TEXTS, 302: "저는 홍길동 SYNTH입니다." },
  });
  await x.finish();
  const s = x.of("저는").speaker;
  expect(await names(x)).toEqual([`${s}:홍길동?`]);
  x.t.db.$client.prepare("update meeting_speaker_names set name = '홍길동 SYNTH'").run();
  expect(await names(x)).toEqual([`${s}:홍길동 SYNTH?`]);
  knownSecrets.add("홍길동 SYNTH");
  closers.push(() => knownSecrets.remove("홍길동 SYNTH"));
  expect(await names(x)).toEqual([]);
  await x.t.app.storedRescrub!.idle();
  await vi.waitFor(() => expect(x.rows()[0]!.name).toBe("[숨김]"));
  expect(x.tool()).toContain("저는 [숨김]입니다.");
  expect(await names(x)).toEqual([]);
  expect(x.tool()).not.toContain("추정)");
});

it("C8: its owner's only; gone with the conversation", async () => {
  // (The fake minutes find this one by themselves, as the development server's do.)
  const x = await meeting([() => [MINUTES]], { texts: { ...TEXTS, 302: "제 이름은 홍길동입니다." } });
  await x.finish();
  expect(await names(x)).toEqual([`${x.of("홍길동").speaker}:홍길동?`]);
  expect(x.minutes()[0]).toContain("홍길동(추정)");
  for (const path of ["", "/transcript", "/events"]) {
    const r = await x.t.api(x.t.f.cookies.admin, "GET", `/api/meetings/${x.id}${path}`);
    expect([403, 404]).toContain(r.statusCode);
    expect(r.body).not.toContain("홍길동");
  }
  await x.t.api(x.t.f.cookies.owner, "DELETE", `/api/conversations/${x.id}`);
  expect(x.rows()).toEqual([]);
});
