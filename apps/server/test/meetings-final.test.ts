import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MEETING_MINUTES_PROMPT,
  MEETING_LIMITS,
  type MeetingStreamEvent,
  type MeetingView,
  type Notification,
} from "@agentlee/shared";
import { mergeTranscript } from "../src/audio/merge.js";
import { BACKUP_FILE_ROOTS } from "../src/backup/backup.js";
import { meetingPieces, meetings as meetingsTable } from "../src/db/schema.js";
import { meetingNote, meetingStatus } from "../src/meetings/live.js";
import { bytesMs, msBytes } from "../src/meetings/pcm.js";
import { finalLayout, MeetingService, minutesKey } from "../src/meetings/service.js";
import { defaultScript, FakeRuntime, releaseGate, type FakeStep } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import {
  closers,
  FAKE_ENV,
  pcmOf,
  scripted,
  piece,
  runsOf,
  SPEECH,
  start,
  WRITE,
  type Script,
} from "./helpers/meeting-app.js";
import { refuseEnd } from "./helpers/refuse-end.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * 회의록 모드 stage ④ (#273): the end of a meeting — the final speaker pass over the whole recording (lock L1), the
 * minutes as a standard run (L4–L6), the sound deleted (L8), the notification. The runner is scripted (no ffmpeg, no
 * model — helpers/meeting-app.ts); the runtime is the FakeRuntime with our MCP server, whose answer to the minutes
 * request reads `meeting_transcript` to its last page and makes one markdown artifact (runtime/fake.ts). Synthetic
 * values only.
 */

type App = Awaited<ReturnType<typeof start>>;

const owner = (t: App) => t.f.users.owner.id;
const folder = (t: App, id: string) => path.join(t.dataDir, "meetings", id);
const scratch = (t: App) => {
  const d = path.join(t.dataDir, "meeting-scratch");
  return fs.existsSync(d) ? fs.readdirSync(d) : [];
};
const notes = (t: App, kind?: string): Notification[] =>
  t.app.notifications!.list(owner(t)).items.filter((n) => !kind || n.kind === kind);
const row = (t: App, id: string) => t.app.meetings!.get(id)!;

/** A FakeRuntime whose answer to the minutes request is `minutes` (the default script otherwise). */
function runtimeWith(minutes: (n: number) => FakeStep[]): FakeRuntime {
  let n = 0;
  return new FakeRuntime({
    runTools: true,
    script: (input, memory) =>
      input.text === MEETING_MINUTES_PROMPT ? minutes(++n) : defaultScript(input, memory),
  });
}
const md = (title: string, content = `# ${title}`): FakeStep => ({
  call: "artifact_create",
  input: { kind: "markdown", title, content },
});

/**
 * A meeting of `seqs` pieces (30 s each, `SPEECH(seq*100)`; `short`: 2 s each — never cut, so no tail step after 회의
 * 종료), recorded to its end — not settled. 회의 종료 wakes the worker at once: the recording's end, then the final
 * pass up to Nemotron, run inside that request — `before` (with the meeting's id) sets a test's conditions first.
 */
async function recorded(
  t: App,
  seqs: number[],
  o: { short?: boolean; before?: (id: string) => void | Promise<void> } = {},
) {
  const m = await t.create();
  for (const seq of seqs) {
    await t.upload(m, seq, o.short ? piece([[seq * 100, 2000]]) : piece(SPEECH(seq * 100)));
    await t.idle();
  }
  await o.before?.(m.conversation.id);
  expect((await t.finish(m, seqs.at(-1) ?? 0)).statusCode).toBe(200);
  return m;
}

/** The service's own options (a test changes what it reads at one moment: the audio set, the permission). */
type Opts = { state: () => unknown; allowed: (userId: string) => boolean };
const optsOf = (t: App) => (t.app.meetings! as unknown as { o: Opts }).o;

/** Waits until a run of the conversation has ended (the minutes run between two passes). */
async function runEnded(t: App, runId: string) {
  await vi.waitFor(
    () => expect(["done", "failed", "interrupted"]).toContain(t.app.runs!.get(runId)?.status),
    {
      timeout: 20_000,
    },
  );
}

/** A page following the meeting live (a real HTTP connection): its events as they come. */
async function follow(t: App, id: string) {
  if (!t.app.server.listening) await t.app.listen({ host: "127.0.0.1", port: 0 });
  const port = (t.app.server.address() as AddressInfo).port;
  const events: { event: string; data: unknown }[] = [];
  let ended = false;
  const req = http.get({
    host: "127.0.0.1",
    port,
    path: `/api/meetings/${id}/events`,
    headers: { host: `localhost:${port}`, cookie: t.f.cookies.owner },
  });
  req.on("error", () => (ended = true));
  req.on("response", (res) => {
    res.setEncoding("utf8");
    let buf = "";
    res.on("data", (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = "";
        let data: unknown;
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) data = JSON.parse(line.slice(6));
        }
        if (event) events.push({ event, data });
      }
    });
    res.on("close", () => (ended = true));
  });
  closers.push(() => req.destroy());
  const meetings = () => events.filter((e) => e.event === "meeting").map((e) => e.data as MeetingStreamEvent);
  await vi.waitFor(() => expect(meetings().length).toBeGreaterThan(0));
  return {
    events,
    last: () => meetings().at(-1)!,
    get ended() {
      return ended;
    },
  };
}

/** The transcript's segments in order (seq, index) with their stored times (ms), words and speakers. */
async function segs(t: App, id: string) {
  return (await t.transcript(id)).pieces.flatMap((p) => p.segments.map((s) => ({ seq: p.seq, ...s })));
}

describe("the whole meeting's WAV (review R6)", () => {
  it("each done piece once at its place; failed and missing pieces silent; the end of the last placed piece", () => {
    const at = [0, 29_990, 59_980, 89_970];
    // Non-integer milliseconds of decoded PCM (29.99 s) repeated; the third missing, the fourth done.
    const rows = [
      { seq: 1, status: "done" as const, at: at[0]!, durationMs: 29_990 },
      { seq: 2, status: "done" as const, at: at[1]!, durationMs: 29_990 },
      { seq: 3, status: "missing" as const, at: at[2]!, durationMs: null },
      { seq: 4, status: "failed" as const, at: at[3]!, durationMs: 29_990 },
    ];
    const l = finalLayout(rows, 30_000);
    expect(l.parts).toEqual([
      { seq: 1, start: 0, bytes: msBytes(29_990) },
      { seq: 2, start: msBytes(29_990), bytes: msBytes(29_990) },
    ]);
    expect(l.total).toBe(msBytes(89_970 + 29_990));
    // A missing piece at the end counts at its nominal length.
    expect(
      finalLayout([...rows.slice(0, 2), { seq: 3, status: "missing", at: 59_980, durationMs: null }], 30_000),
    ).toMatchObject({ total: msBytes(59_980 + 30_000) });
    // No piece at all (회의 종료 at 0): nothing.
    expect(finalLayout([], 30_000)).toEqual({ parts: [], total: 0 });
  });

  it("the WAV Nemotron gets: header and bytes of the timeline — the PCM of each done piece once, zeros elsewhere", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    // Piece 1 and 3 arrive; 2 never does (recorded missing at 회의 종료's wait).
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 3, piece(SPEECH(300)));
    await t.idle();
    await t.finish(m, 3);
    t.clock.t += 61_000;
    await t.idle();
    expect(t.calls.full).toHaveLength(1);
    const full = t.calls.full[0]!;
    const rows = t.app.meetings!.pieces(id);
    expect(rows.map((r) => [r.seq, r.status])).toEqual([
      [1, "done"],
      [2, "missing"],
      [3, "done"],
    ]);
    const p3 = rows.find((r) => r.seq === 3)!;
    expect(full.declared).toBe(full.pcm.length);
    expect(full.pcm.length).toBe(msBytes(p3.offsetMs! + p3.durationMs!));
    const one = pcmOf(SPEECH(100));
    const three = pcmOf(SPEECH(300));
    expect(full.pcm.subarray(0, one.length).equals(one)).toBe(true);
    // The missing piece's place (nominal 30 s): zeros.
    const gap = full.pcm.subarray(one.length, msBytes(p3.offsetMs!));
    expect(gap.length).toBe(msBytes(30_000));
    expect(gap.every((b) => b === 0)).toBe(true);
    expect(full.pcm.subarray(msBytes(p3.offsetMs!)).equals(three)).toBe(true);
    // Its step folder went with it.
    expect(fs.existsSync(full.workdir)).toBe(false);
  });
});

describe("the final speaker pass (lock L1, review R4)", () => {
  it("the words stay; the speakers are labelSpeakers' over the whole recording — mergeTranscript's lines", async () => {
    // The live windows number the voices one way; the whole recording another (its own per-value speakers).
    const t = await start({ script: { speakers: { 100: 3, 101: 4, 200: 4, 201: 3, 300: 3, 301: 4 } } });
    const m = await recorded(t, [1, 2, 3]);
    const id = m.conversation.id;
    const before = await segs(t, id);
    await t.idle();
    const after = await segs(t, id);
    expect(row(t, id).finalPass).toBe("final");
    // Only the speakers changed (and the version): every word and time as it was.
    const words = (xs: typeof before) => xs.map((x) => [x.seq, x.startMs, x.endMs, x.text]);
    expect(words(after)).toEqual(words(before));
    // The reference: the stored segments (seconds) and the turns Nemotron gave for the whole WAV.
    const turns = runsOf(t.calls.full[0]!.pcm).map((r) => ({
      speaker:
        ({ 100: 3, 101: 4, 200: 4, 201: 3, 300: 3, 301: 4 } as Record<number, number>)[r.v] ?? r.v % 10,
      start: r.start,
      end: r.end,
    }));
    const stt = after.map((s) => ({ start: s.startMs / 1000, end: s.endMs / 1000, text: s.text }));
    const ref = mergeTranscript(stt, turns, { maxChars: MEETING_LIMITS.segmentChars });
    // The stored final lines, joined by the same rule, are the reference's.
    const joined: { speaker: string | null; text: string }[] = [];
    let lastEnd = -Infinity;
    for (const s of after) {
      const speaker = s.speaker === null ? null : `speaker_${s.speaker + 1}`;
      const prev = joined.at(-1);
      if (prev && prev.speaker === speaker && s.startMs / 1000 - lastEnd < 2) prev.text += ` ${s.text}`;
      else joined.push({ speaker, text: s.text });
      lastEnd = Math.max(prev && prev.speaker === speaker ? lastEnd : -Infinity, s.endMs / 1000);
    }
    expect(joined).toEqual(ref.segments.map((x) => ({ speaker: x.speaker, text: x.text })));
    expect(new Set(after.map((s) => s.speaker))).toEqual(new Set([0, 1]));
    // The view and what the model reads say so.
    const v = await t.view(id);
    expect(v.finalPass).toBe("final");
    const tr = await t.transcript(id);
    expect(meetingStatus(v, []).speakers).toBe("final");
    expect(meetingNote(v, tr)).toContain("화자 번호는 전체 녹음 기준(최종)");
    expect(meetingNote({ ...v, finalPass: null }, tr)).toContain("화자 번호는 임시");
    expect(meetingStatus({ ...v, finalPass: "kept" }, []).speakers).toBe("provisional");
  });

  it("R4: a secret registered while the pass runs (across two pieces) stays masked; the speakers still land", async () => {
    const head = "zzFINALsecret";
    const tail = "PART273r4xyz";
    const value = head + tail;
    let release!: () => void;
    const script: Script = {
      texts: { 101: head, 200: tail },
      finalBlock: new Promise<void>((r) => (release = r)),
    };
    const t = await start({ script });
    const m = await recorded(t, [1, 2]);
    const id = m.conversation.id;
    const run = t.idle();
    await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
    const v0 = row(t, id).transcriptVersion;
    const before = await t.transcript(id);
    knownSecrets.add(value);
    closers.push(() => knownSecrets.remove(value));
    await t.app.storedRescrub!.idle();
    release();
    await run;
    const db = JSON.stringify(t.app.meetings!.pieces(id));
    expect([db.includes(head), db.includes(tail)]).toEqual([false, false]);
    expect(row(t, id).finalPass).toBe("final");
    // Every segment with words has its final speaker (one the masking emptied has none).
    const all = (await segs(t, id)).filter((x) => x.text);
    expect(all.every((x) => x.speaker !== null)).toBe(true);
    // The increment since before the rescrub holds exactly the pieces that changed (words or speakers): applied to
    // what a page had, it is the whole transcript now.
    const inc = await t.transcript(id, v0);
    const now = await t.transcript(id);
    const changed = now.pieces.filter(
      (p) => JSON.stringify(p) !== JSON.stringify(before.pieces.find((b) => b.seq === p.seq)),
    );
    expect(inc.pieces).toEqual(changed);
    expect(changed.length).toBeGreaterThan(0);
    expect(before.pieces.map((p) => inc.pieces.find((x) => x.seq === p.seq) ?? p)).toEqual(now.pieces);
    expect(JSON.stringify(inc)).not.toContain(tail);
    // The stream and the tool: the same masked words with the final speakers.
    const s = await follow(t, id);
    expect(s.last().transcript).toEqual(await t.transcript(id));
    const tool = t.app.meetings!.readTool({ userId: owner(t), conversationId: id }, {});
    expect(tool.ok).toBe(true);
    const out = JSON.stringify((tool as { output: unknown }).output);
    expect([out.includes(head), out.includes(tail), out.includes('"speakers":"final"')]).toEqual([
      false,
      false,
      true,
    ]);
  });
});

describe("the minutes run (locks L4–L6, reviews R1, R2, R9, R13)", () => {
  it("done: one markdown artifact of the server's run; the user bubble is the fixed request; notified once", async () => {
    const t = await start();
    const m = await recorded(t, [1, 2]);
    const id = m.conversation.id;
    const end = await t.settle(id);
    expect(end).toMatchObject({ status: "done", errorCode: null, finalPass: "final", minutesAttempt: 0 });
    const v = await t.view(id);
    expect(v.minutes).toEqual({ runId: end!.minutesRunId, artifactId: end!.minutesArtifactId, attempt: 0 });
    // The run: begun with the server-only key of attempt 0, no skill scope.
    expect(t.app.runs!.byIdempotencyKey(owner(t), minutesKey(id, 0))?.id).toBe(end!.minutesRunId);
    // The artifact: markdown, every section, the last line of the transcript quoted (read to the last page).
    const a = t.app.artifacts!.get(end!.minutesArtifactId!)!;
    const content = t.app.artifacts!.version(a.id, a.latestVersion)!.content;
    expect([a.kind, a.runId]).toEqual(["markdown", end!.minutesRunId]);
    for (const h of [
      "# 회의록",
      "## 한 줄 요약",
      "## 참석자",
      "## 주요 논의",
      "## 결정 사항",
      "## 할 일",
      "## 미결 질문",
    ])
      expect(content).toContain(h);
    const lines = (await segs(t, id)).filter((s) => s.text);
    expect(content).toContain(lines.at(-1)!.text);
    // The stored user message: the fixed request alone (the transcript is read with the tool).
    const msgs = (await t.api(t.f.cookies.owner, "GET", `/api/conversations/${id}/messages`)).json<{
      items: { role: string; parts: { type: string; text?: string }[] }[];
    }>().items;
    const users = msgs.filter((x) => x.role === "user");
    expect(users.at(-1)!.parts).toEqual([{ type: "text", text: MEETING_MINUTES_PROMPT }]);
    // The turn's input: the request and the meeting's note (no question before it).
    const input = t.runtime.turnLog.at(-1)!.input;
    expect(input.startsWith(MEETING_MINUTES_PROMPT)).toBe(true);
    expect(input).toContain("<meeting_status>");
    // One notification, fixed words, the link of the minutes' own reply (#724 C14).
    const reply = t.app.runs!.get(end!.minutesRunId!)!.assistantMessageId;
    expect(notes(t, "meeting_done").map((n) => [n.title, n.body, n.url])).toEqual([
      ["회의록", "회의록이 완성됐어요. 눌러서 대화에서 보세요.", `/c/${id}#m-${reply}`],
    ]);
    await t.idle();
    expect(notes(t)).toHaveLength(1);
    // Nothing of the meeting's sound is left.
    expect([fs.existsSync(folder(t, id)), scratch(t)]).toEqual([false, []]);
    // The logs: the pass and the minutes, never a word of the meeting.
    const log = t.log.join("");
    expect(log).toContain('"msg":"meeting.finalized"');
    expect(log).toContain('"msg":"meeting.minutes"');
    for (const s of lines) expect(log).not.toContain(s.text);
  });

  it("L4: while a question is answered the minutes wait; then their own turn — the request and the note only", async () => {
    const t = await start();
    let question = "";
    const m = await recorded(t, [1], {
      before: async (id) => {
        const ask = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/messages`, {
          text: "/gate minutes-l4",
        });
        expect(ask.statusCode).toBe(201);
        question = ask.json<{ run: { id: string } }>().run.id;
      },
    });
    const id = m.conversation.id;
    await t.idle();
    await t.idle();
    expect(row(t, id)).toMatchObject({ status: "finalizing", finalPass: "final", minutesRunId: null });
    expect((await t.view(id)).minutes?.runId).toBeNull();
    // Released from another conversation: the question ends, then the minutes begin.
    const other = t.app.conversations!.create(owner(t), { title: "release" });
    await t.api(t.f.cookies.owner, "POST", `/api/conversations/${other.id}/messages`, {
      text: "/release minutes-l4",
    });
    await runEnded(t, question);
    const end = await t.settle(id);
    expect(end?.status).toBe("done");
    const turns = t.runtime.turnLog.filter((x) => x.input.includes("<meeting_status>"));
    const last = turns.at(-1)!;
    expect(last.input.startsWith(MEETING_MINUTES_PROMPT)).toBe(true);
    expect(last.input).not.toContain("/gate minutes-l4");
    // The question is history (the standard context), not the input.
    expect(last.before.some((x) => x.text.includes("/gate minutes-l4"))).toBe(true);
    const msgs = (await t.api(t.f.cookies.owner, "GET", `/api/conversations/${id}/messages`)).json<{
      items: { role: string; parts: { type: string; text?: string }[] }[];
    }>().items;
    const texts = msgs.map((x) => `${x.role}:${x.parts.map((p) => p.text ?? "").join("")}`);
    expect(texts.indexOf(`user:${MEETING_MINUTES_PROMPT}`)).toBeGreaterThan(
      texts.findIndex((x) => x.startsWith("assistant:") && x.includes("끝났어요.")),
    );
  });

  it("R13: the minutes first — a question meanwhile is the standard busy answer; after them it is answered", async () => {
    const t = await start({ runtime: runtimeWith(() => [{ gate: "minutes-first" }, md("회의록")]) });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.idle();
    const minutes = row(t, id).minutesRunId!;
    expect(["queued", "running"]).toContain(t.app.runs!.get(minutes)?.status);
    const busy = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/messages`, {
      text: "질문",
    });
    expect([busy.statusCode, busy.json().error]).toEqual([409, "run_in_progress"]);
    const other = t.app.conversations!.create(owner(t), { title: "release" });
    await t.api(t.f.cookies.owner, "POST", `/api/conversations/${other.id}/messages`, {
      text: "/release minutes-first",
    });
    expect((await t.settle(id))?.status).toBe("done");
    const after = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/messages`, {
      text: "질문",
    });
    expect(after.statusCode).toBe(201);
  });

  it("R9: no artifact, two, a markdown and another kind, or only an old one changed → failed (missing); one made then changed → done", async () => {
    const cases: { name: string; steps: (prev: string) => FakeStep[]; status: string }[] = [
      { name: "none", steps: () => [{ text: "못 만들었어요." }], status: "failed" },
      { name: "two", steps: () => [md("하나"), md("둘")], status: "failed" },
      {
        name: "markdown and html",
        steps: () => [
          md("회의록"),
          { call: "artifact_create", input: { kind: "html", title: "x", content: "<p>x</p>" } },
        ],
        status: "failed",
      },
      {
        name: "html only",
        steps: () => [{ call: "artifact_create", input: { kind: "html", title: "x", content: "<p>x</p>" } }],
        status: "failed",
      },
      {
        name: "an old one changed",
        steps: (prev) => [{ call: "artifact_update", input: { artifactId: prev, content: "# 고침" } }],
        status: "failed",
      },
      {
        name: "made, then changed twice",
        steps: () => [
          md("회의록", "# 회의록 v1"),
          { call: "artifact_update", input: { artifactId: "$0.artifactId", content: "# 회의록 v2" } },
          { call: "artifact_update", input: { artifactId: "$0.artifactId", content: "# 회의록 v3" } },
        ],
        status: "done",
      },
    ];
    for (const c of cases) {
      let prev = "";
      const runtime = runtimeWith(() => c.steps(prev));
      const t = await start({ runtime });
      const m = await t.create();
      const id = m.conversation.id;
      // An artifact made by a question before (a run of its own).
      const q = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/messages`, {
        text: "/artifact markdown 메모\n# 메모",
      });
      await runEnded(t, q.json<{ run: { id: string } }>().run.id);
      prev = t.app.artifacts!.list(id)[0]!.id;
      await t.upload(m, 1, piece(SPEECH(100)));
      await t.idle();
      await t.finish(m, 1);
      const end = await t.settle(id);
      expect([c.name, end?.status, end?.errorCode]).toEqual([
        c.name,
        c.status,
        c.status === "done" ? null : "meeting_minutes_missing",
      ]);
      if (c.status === "failed") expect(end?.minutesArtifactId).toBeNull();
      else expect(end?.minutesArtifactId).not.toBe(prev);
      expect(notes(t, c.status === "done" ? "meeting_done" : "meeting_failed")).toHaveLength(1);
      while (closers.length) await closers.pop()!();
    }
  });

  it("#724 C14: the minutes' reply out of the history before the end is written, or none made — the conversation's link", async () => {
    const t = await start();
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.idle();
    const run = t.app.runs!.get(row(t, id).minutesRunId!)!;
    await runEnded(t, run.id);
    expect(row(t, id).status).toBe("finalizing");
    const again = await t.api(
      t.f.cookies.owner,
      "POST",
      `/api/conversations/${id}/messages/${run.assistantMessageId}/regenerate`,
      {},
    );
    expect(again.statusCode, again.body).toBe(200);
    expect((await t.settle(id))?.status).toBe("done");
    expect(notes(t).map((n) => [n.kind, n.url])).toEqual([["meeting_done", `/c/${id}`]]);
    const u = await start({ runtime: runtimeWith(() => [{ fail: "boom" }]) });
    const f = await recorded(u, [1]);
    expect((await u.settle(f.conversation.id))?.status).toBe("failed");
    expect(notes(u).map((n) => [n.kind, n.url])).toEqual([["meeting_failed", `/c/${f.conversation.id}`]]);
  });

  it("the run failing or stopped → failed (meeting_minutes_failed): the transcript kept, notified once, the reason fixed", async () => {
    const t = await start({ runtime: runtimeWith(() => [{ fail: "boom" }]) });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    const before = await segs(t, id);
    const end = await t.settle(id);
    expect([end?.status, end?.errorCode, end?.finalPass]).toEqual([
      "failed",
      "meeting_minutes_failed",
      "final",
    ]);
    expect((await segs(t, id)).map((s) => s.text)).toEqual(before.map((s) => s.text));
    expect(notes(t, "meeting_failed").map((n) => n.body)).toEqual(["회의록을 만들지 못했어요 — 작성 실패"]);
    expect(fs.existsSync(folder(t, id))).toBe(false);
    // The stream of a failed meeting ends.
    const s = await follow(t, id);
    await vi.waitFor(() => expect(s.ended).toBe(true));
    expect(s.events.at(-1)!.event).toBe("end");
  });

  it("R1: no client key reaches the server's space; another run's markdown never becomes the minutes", async () => {
    const t = await start({ runtime: runtimeWith(() => [{ fail: "boom" }]) });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    expect((await t.settle(id))?.status).toBe("failed");
    const forged = await t.app.inject({
      method: "POST",
      url: `/api/conversations/${id}/messages`,
      headers: {
        ...WRITE,
        cookie: t.f.cookies.owner,
        "content-type": "application/json",
        "idempotency-key": minutesKey(id, 1),
      },
      payload: { text: "/artifact markdown 회의록\n# 회의록" },
    });
    expect([forged.statusCode, forged.json().error]).toEqual([400, "invalid_request"]);
    const sent = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/messages`, {
      text: "/artifact markdown 회의록\n# 회의록",
    });
    await runEnded(t, sent.json<{ run: { id: string } }>().run.id);
    await t.idle();
    expect(row(t, id)).toMatchObject({ status: "failed", minutesArtifactId: null });
    // That artifact stays the owner's only.
    const other = t.app.artifacts!.list(id)[0]!.id;
    const share = await t.api(t.f.cookies.owner, "POST", `/api/artifacts/${other}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect([share.statusCode, share.json().error]).toEqual([409, "meeting_private"]);
  });

  it("R2: a link that cannot be written undoes the run and its messages; the next pass begins it", async () => {
    const t = await start();
    const svc = t.app.meetings! as unknown as { linkMinutes: (...a: unknown[]) => void };
    const spy = vi.spyOn(svc, "linkMinutes").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY (test)");
    });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    const end = await t.settle(id);
    expect(end?.status).toBe("done");
    // The first begin left nothing (its run and messages rolled back with the link); the pass after it began one.
    expect(spy).toHaveBeenCalledTimes(2);
    const runs = t.db.$client.prepare("select id from runs where conversation_id = ?").all(id) as {
      id: string;
    }[];
    expect(runs.map((r) => r.id)).toEqual([end!.minutesRunId]);
    const msgs = (await t.api(t.f.cookies.owner, "GET", `/api/conversations/${id}/messages`)).json<{
      items: { role: string; parts: { type: string; text?: string }[] }[];
    }>().items;
    expect(msgs.filter((x) => x.role === "user").map((x) => x.parts[0]?.text)).toEqual([
      MEETING_MINUTES_PROMPT,
    ]);
    // The meeting's card (#724), and the minutes.
    expect(msgs.filter((x) => x.role === "assistant")).toHaveLength(2);
    expect(t.log.join("")).toContain('"msg":"meeting.step_failed"');
  });

  it("#280: the run's end refused once → failed (meeting_minutes_failed), notified once; 다시 만들기 makes them", async () => {
    const t = await start();
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    const end = refuseEnd(t.app, t.db);
    end.left.set("run", 1);
    expect(await t.settle(id)).toMatchObject({ status: "failed", errorCode: "meeting_minutes_failed" });
    expect(end.refused).toEqual(["run"]);
    expect(notes(t, "meeting_failed")).toHaveLength(1);
    const again = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 });
    expect(again.statusCode).toBe(200);
    expect((await t.settle(id))?.status).toBe("done");
  });

  it("#280: minutes with no connection, that end refused once → the run stays linked, failed and notified once", async () => {
    const t = await start({ runtime: new FakeRuntime({ runTools: true, needsConnection: true }) });
    const end = refuseEnd(t.app, t.db);
    end.left.set("run", 1); // before the recording ends: the minutes fail in the same step
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    const ended = await t.settle(id);
    expect(ended).toMatchObject({ status: "failed", errorCode: "meeting_minutes_failed" });
    expect(end.refused).toEqual(["run"]);
    expect(t.app.runs!.get(ended!.minutesRunId!)).toMatchObject({
      status: "failed",
      errorCode: "runtime_error",
    });
    expect(t.db.$client.prepare("select id from runs where conversation_id = ?").all(id)).toHaveLength(1);
    expect(notes(t, "meeting_failed")).toHaveLength(1);
  });

  it("R10: 회의록 다시 만들기 — the failed attempt seen starts the next (its own key); twice is safe; done and stopped refuse", async () => {
    const t = await start({ runtime: runtimeWith((n) => (n === 1 ? [{ fail: "boom" }] : [md("회의록")])) });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    const first = await t.settle(id);
    expect(first?.status).toBe("failed");
    const retry = (attempt: number) =>
      t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt });
    const a = await retry(0);
    expect(a.statusCode).toBe(200);
    // Started again: `finalizing`, the next attempt (its run begun by the pass the request woke).
    expect(a.json<MeetingView>()).toMatchObject({
      status: "finalizing",
      errorCode: null,
      minutes: { artifactId: null, attempt: 1 },
    });
    expect(a.json<MeetingView>().minutes?.runId).not.toBe(first!.minutesRunId);
    // Another tab's (or a resend's) same request: the meeting as it is.
    const b = await retry(0);
    expect([b.statusCode, b.json<MeetingView>().minutes?.attempt]).toEqual([200, 1]);
    const done = await t.settle(id);
    expect(done).toMatchObject({ status: "done", minutesAttempt: 1 });
    expect(done!.minutesRunId).not.toBe(first!.minutesRunId);
    expect(t.app.runs!.byIdempotencyKey(owner(t), minutesKey(id, 1))?.id).toBe(done!.minutesRunId);
    expect(
      notes(t)
        .map((n) => n.kind)
        .sort(),
    ).toEqual(["meeting_done", "meeting_failed"]);
    const no = await retry(1);
    expect([no.statusCode, no.json().error]).toEqual([409, "meeting_minutes_conflict"]);
    const stopped = t.app.meetings!.recordStopped(owner(t));
    const s = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${stopped}/minutes`, { attempt: 0 });
    expect([s.statusCode, s.json().error]).toEqual([409, "meeting_minutes_conflict"]);
    const bad = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: -1 });
    expect(bad.statusCode).toBe(400);
  });

  it("R10: a late resend after the next attempt failed too changes nothing", async () => {
    const t = await start({ runtime: runtimeWith(() => [{ fail: "boom" }]) });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.settle(id);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 });
    expect(await t.settle(id)).toMatchObject({ status: "failed", minutesAttempt: 1 });
    const late = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 });
    expect([
      late.statusCode,
      late.json<MeetingView>().status,
      late.json<MeetingView>().minutes?.attempt,
    ]).toEqual([200, "failed", 1]);
    expect(notes(t, "meeting_failed")).toHaveLength(2);
  });

  it("R11: the owner's switch off — no notification; the share of the minutes alone (확정 사항 7)", async () => {
    const t = await start();
    const off = await t.api(t.f.cookies.owner, "PUT", "/api/notifications/prefs", { meetingDone: false });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ meetingDone: false, meetingFailed: true });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    const end = await t.settle(id);
    expect(end?.status).toBe("done");
    expect(notes(t)).toEqual([]);
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/artifacts/${end!.minutesArtifactId}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect(ok.statusCode).toBe(201);
    const whole = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect([whole.statusCode, whole.json().error]).toEqual([409, "meeting_private"]);
  });
});

describe("what goes wrong (lock L3, reviews R3, R5)", () => {
  it("the pass fails, hangs past its limit, or cannot run: kept (provisional) — the minutes still made, the sound gone", async () => {
    const variants: { name: string; o: Parameters<typeof start>[0]; full: number }[] = [
      { name: "Nemotron failed", o: { script: { finalFails: true } }, full: 1 },
      {
        name: "past the step's limit",
        o: { script: { finalBlock: new Promise<void>(() => {}) }, limits: { stepTimeoutMs: 300 } },
        full: 1,
      },
    ];
    for (const c of variants) {
      const t = await start(c.o);
      const m = await recorded(t, [1, 2]);
      const id = m.conversation.id;
      const live = (await segs(t, id)).map((s) => s.speaker);
      const end = await t.settle(id);
      expect([c.name, end?.status, end?.finalPass, t.calls.full.length]).toEqual([
        c.name,
        "done",
        "kept",
        c.full,
      ]);
      // The provisional speakers stay as the live windows gave them.
      expect((await segs(t, id)).map((s) => s.speaker)).toEqual(live);
      expect((await t.view(id)).finalPass).toBe("kept");
      expect([fs.existsSync(folder(t, id)), scratch(t)]).toEqual([false, []]);
      expect(t.log.join("")).toContain('"meetingCode":"meeting_final_failed"');
      while (closers.length) await closers.pop()!();
    }
  });

  it("no PCM, too little space, the audio set gone, or the owner's permission taken back: kept without Nemotron", async () => {
    // A piece's PCM gone.
    {
      const t = await start();
      const m = await recorded(t, [1], {
        short: true,
        before: (id) => fs.rmSync(path.join(folder(t, id), "pcm-1.raw")),
      });
      expect(await t.settle(m.conversation.id)).toMatchObject({ status: "done", finalPass: "kept" });
      expect(t.calls.full).toHaveLength(0);
      while (closers.length) await closers.pop()!();
    }
    // A PCM shorter than its counted length by more than the rounding (damaged).
    {
      const t = await start();
      const m = await recorded(t, [1], {
        short: true,
        before: (id) => {
          const f = path.join(folder(t, id), "pcm-1.raw");
          fs.truncateSync(f, fs.statSync(f).size - msBytes(50));
        },
      });
      expect(await t.settle(m.conversation.id)).toMatchObject({ status: "done", finalPass: "kept" });
      expect(t.calls.full).toHaveLength(0);
      while (closers.length) await closers.pop()!();
    }
    // Room for the WAV and the reserve not there.
    {
      let free = 100 * 1024 ** 3;
      const t = await start({ free: () => free });
      const m = await recorded(t, [1], { before: () => void (free = 512 * 1024 * 1024) });
      expect(await t.settle(m.conversation.id)).toMatchObject({ status: "done", finalPass: "kept" });
      expect(t.calls.full).toHaveLength(0);
      while (closers.length) await closers.pop()!();
    }
    // The audio set gone once the recording is over; the owner's permission taken back then (review R5: kept, not
    // stopped).
    for (const what of ["state", "allowed"] as const) {
      const t = await start();
      const m = await recorded(t, [1], {
        before: (id) => {
          const o = optsOf(t);
          const ended = () => t.app.meetings!.get(id)?.status === "finalizing";
          if (what === "state") {
            const real = o.state;
            o.state = () => (ended() ? { state: "not_installed", reason: "tests" } : real());
          } else {
            const real = o.allowed;
            o.allowed = (u) => !ended() && real(u);
          }
        },
      });
      expect([what, await t.settle(m.conversation.id)]).toMatchObject([
        what,
        { status: "done", finalPass: "kept" },
      ]);
      expect(t.calls.full).toHaveLength(0);
      expect(fs.existsSync(folder(t, m.conversation.id))).toBe(false);
      while (closers.length) await closers.pop()!();
    }
  });

  it("R5: the pass's result that cannot be written is kept — Nemotron never runs again for it", async () => {
    const t = await start();
    const svc = t.app.meetings! as unknown as { storeFinal: (...a: unknown[]) => boolean };
    const spy = vi.spyOn(svc, "storeFinal").mockImplementation(() => {
      throw new Error("SQLITE_IOERR (test)");
    });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.idle();
    expect(row(t, id).finalPass).toBe("kept");
    spy.mockRestore();
    expect((await t.settle(id))?.status).toBe("done");
    expect(t.calls.full).toHaveLength(1);
  });

  it("the switch off during the pass, and during the minutes: failed (meeting_switched_off), only that run stopped", async () => {
    // During the pass (Nemotron hangs until stopped).
    {
      const t = await start({ script: { finalBlock: new Promise<void>(() => {}) } });
      const m = await recorded(t, [1]);
      const id = m.conversation.id;
      const run = t.idle();
      await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
      t.app.meetings!.setEnabled(false);
      await run;
      expect(row(t, id)).toMatchObject({
        status: "failed",
        errorCode: "meeting_switched_off",
        finalPass: "kept",
      });
      expect(t.calls.aborted).toBe(1);
      expect([fs.existsSync(folder(t, id)), scratch(t)]).toEqual([false, []]);
      expect(notes(t, "meeting_failed").map((n) => n.body)).toEqual([
        "회의록을 만들지 못했어요 — 회의록 모드 꺼짐",
      ]);
      while (closers.length) await closers.pop()!();
    }
    // During the minutes run (held at a gate): that run is stopped; a question elsewhere goes on.
    {
      const t = await start({ runtime: runtimeWith(() => [{ gate: "minutes-off" }, md("회의록")]) });
      const elsewhere = t.app.conversations!.create(t.f.users.owner.id, { title: "다른 대화" });
      const q = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${elsewhere.id}/messages`, {
        text: "/gate other-off",
      });
      const question = q.json<{ run: { id: string } }>().run.id;
      const m = await recorded(t, [1]);
      const id = m.conversation.id;
      await t.idle();
      const minutes = row(t, id).minutesRunId!;
      expect(minutes).toEqual(expect.any(String));
      t.app.meetings!.setEnabled(false);
      expect(row(t, id)).toMatchObject({ status: "failed", errorCode: "meeting_switched_off" });
      await runEnded(t, minutes);
      expect(t.app.runs!.get(minutes)?.status).toBe("interrupted");
      expect(t.app.runs!.get(question)?.status).toBe("running");
      await t.api(t.f.cookies.owner, "POST", `/api/conversations/${elsewhere.id}/messages`, {
        text: "/release other-off",
      });
    }
  });

  it("deleted while it ends: no row, no folder, no notification", async () => {
    const t = await start({ script: { finalBlock: new Promise<void>(() => {}) } });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    const run = t.idle();
    await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
    const del = await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`);
    expect(del.statusCode).toBeLessThan(300);
    await run;
    await t.idle();
    expect(t.app.meetings!.get(id)).toBeUndefined();
    expect([fs.existsSync(folder(t, id)), scratch(t)]).toEqual([false, []]);
    expect(notes(t)).toEqual([]);
  });

  it("stopped: no pass, no minutes, no notification — its folder goes at once (the sweep retries a refusal)", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect(fs.existsSync(folder(t, id))).toBe(true);
    // The first removal refused (a busy file system), the next pass's sweep removes it.
    let refuse = true;
    const real = fs.rmSync;
    const spy = vi.spyOn(fs, "rmSync").mockImplementation((p, o) => {
      if (refuse && String(p).includes(id)) throw Object.assign(new Error("EBUSY (test)"), { code: "EBUSY" });
      return real(p, o);
    });
    closers.push(() => spy.mockRestore());
    const r = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    expect(r.json<MeetingView>().status).toBe("stopped");
    expect(fs.existsSync(folder(t, id))).toBe(true);
    refuse = false;
    await t.idle();
    expect(fs.existsSync(folder(t, id))).toBe(false);
    expect(t.calls.full).toHaveLength(0);
    expect(row(t, id)).toMatchObject({ status: "stopped", finalPass: null, minutesRunId: null });
    expect(notes(t)).toEqual([]);
  });

  it("R3: the first removal refused at every end (final, kept, switch off, deleted) — gone on a later pass", async () => {
    const cases = ["final", "kept", "switched off", "deleted"] as const;
    for (const c of cases) {
      const t = await start({
        script:
          c === "kept"
            ? { finalFails: true }
            : c === "final"
              ? {}
              : { finalBlock: new Promise<void>(() => {}) },
      });
      let id = "";
      let refuse = false;
      const real = fs.rmSync;
      const spy = vi.spyOn(fs, "rmSync").mockImplementation((p, o) => {
        if (refuse && id && String(p).includes(id))
          throw Object.assign(new Error("EBUSY (test)"), { code: "EBUSY" });
        return real(p, o);
      });
      const m = await recorded(t, [1], {
        before: (x) => {
          id = x;
          refuse = true;
        },
      });
      if (c === "final" || c === "kept") expect((await t.settle(id))?.status).toBe("done");
      else {
        const run = t.idle();
        await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
        if (c === "switched off") t.app.meetings!.setEnabled(false);
        else await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${m.conversation.id}`);
        await run;
        await t.idle();
      }
      expect([c, fs.existsSync(folder(t, id))]).toEqual([c, true]);
      refuse = false;
      await t.idle();
      expect([c, fs.existsSync(folder(t, id)), scratch(t)]).toEqual([c, false, []]);
      spy.mockRestore();
      while (closers.length) await closers.pop()!();
    }
  });

  it("R3 (review r1 P1): a runner that never answers — past its limit kept at once, the minutes made, nothing left", async () => {
    // Nemotron's process ignores the stop and is still not back when everything else is over.
    const t = await start({
      script: { finalBlock: new Promise<void>(() => {}), late: true },
    });
    // Short for the final pass only (#664): on a slow machine a recording step would reach it, and 회의 종료 answer 409.
    // (`short`: no tail left to transcribe after the end, so no recording step runs under it either.)
    const { limits } = t.app.meetings! as unknown as { limits: { stepTimeoutMs: number } };
    const m = await recorded(t, [1], {
      short: true,
      before: () => void (limits.stepTimeoutMs = 40),
    });
    const id = m.conversation.id;
    const end = await t.settle(id);
    expect(end).toMatchObject({ status: "done", finalPass: "kept" });
    expect(t.calls.full).toHaveLength(1);
    expect([fs.existsSync(folder(t, id)), scratch(t)]).toEqual([false, []]);
    expect(fs.existsSync(t.calls.full[0]!.workdir)).toBe(false);
  });

  it("R3 (review r1 P1): the switch off under a runner that ends late — its folder and step folder go on the next pass", async () => {
    let release!: () => void;
    const t = await start({ script: { finalBlock: new Promise<void>((r) => (release = r)), late: true } });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
    t.app.meetings!.setEnabled(false);
    // Not waiting for the runner: the passes and the clean-up go on.
    await t.idle();
    expect(row(t, id)).toMatchObject({ status: "failed", errorCode: "meeting_switched_off" });
    expect([fs.existsSync(folder(t, id)), scratch(t)]).toEqual([false, []]);
    expect(notes(t, "meeting_failed")).toHaveLength(1);
    // Its answer, when it finally comes, is dropped.
    release();
    await t.idle();
    expect(row(t, id)).toMatchObject({ status: "failed", finalPass: "kept" });
    expect(scratch(t)).toEqual([]);
  });

  it("review r1 P2: the step folder's own first removal refused — the pass's result stays final; the sweep removes it", async () => {
    const t = await start();
    let refuse = false;
    const real = fs.rmSync;
    const spy = vi.spyOn(fs, "rmSync").mockImplementation((p, o) => {
      if (refuse && String(p).includes("meeting-scratch"))
        throw Object.assign(new Error("EBUSY (test)"), { code: "EBUSY" });
      return real(p, o);
    });
    closers.push(() => spy.mockRestore());
    const m = await recorded(t, [1], { before: () => void (refuse = true) });
    const id = m.conversation.id;
    await t.idle();
    expect(row(t, id).finalPass).toBe("final");
    expect(scratch(t).length).toBeGreaterThan(0);
    refuse = false;
    await t.idle();
    expect(scratch(t)).toEqual([]);
    expect((await t.settle(id))?.status).toBe("done");
  });

  it("a restart during the pass: failed (meeting_interrupted), kept, the sound gone, notified", async () => {
    const t = await start({ script: { finalBlock: new Promise<void>(() => {}) } });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    void t.idle();
    await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
    await t.app.close();
    closers.pop();
    expect(fs.existsSync(folder(t, id))).toBe(true);
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    expect(row(later, id)).toMatchObject({
      status: "failed",
      errorCode: "meeting_interrupted",
      finalPass: "kept",
    });
    expect(fs.existsSync(folder(later, id))).toBe(false);
    expect(notes(later, "meeting_failed").map((n) => n.body)).toEqual([
      "회의록을 만들지 못했어요 — 서버 재시작",
    ]);
  });

  it("a restart after the minutes run ended: judged as on any pass (done)", async () => {
    const t = await start();
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.idle();
    const runId = row(t, id).minutesRunId!;
    await runEnded(t, runId);
    expect(row(t, id).status).toBe("finalizing");
    await t.app.close();
    closers.pop();
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    expect(row(later, id)).toMatchObject({ status: "done", minutesRunId: runId });
    expect(notes(later, "meeting_done")).toHaveLength(1);
  });

  it("L11: a row an earlier build left `ended` is handled as a pass cut short by a restart", async () => {
    const t = await start();
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.app.close();
    closers.pop();
    // As stage ②/③ left it: ended, no pass, no run.
    t.db.update(meetingsTable).set({ status: "ended", finalPass: null, minutesRunId: null }).run();
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    expect(row(later, id)).toMatchObject({
      status: "failed",
      errorCode: "meeting_interrupted",
      finalPass: "kept",
    });
    expect(fs.existsSync(folder(later, id))).toBe(false);
    // 회의록 다시 만들기 works for it.
    const r = await later.api(later.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 });
    expect(r.statusCode).toBe(200);
    expect((await later.settle(id))?.status).toBe("done");
  });
});

describe("the live stream at the end (review R12)", () => {
  it("open while finalizing: the final speakers come as a whole snapshot; done → end; equal to the plain reads", async () => {
    let release!: () => void;
    const t = await start({
      script: {
        speakers: { 100: 7, 101: 8, 200: 8, 201: 7 },
        finalBlock: new Promise<void>((r) => (release = r)),
      },
    });
    const m = await recorded(t, [1, 2]);
    const id = m.conversation.id;
    const run = t.idle();
    await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
    const s = await follow(t, id);
    await vi.waitFor(() => expect(s.last().view).toMatchObject({ status: "finalizing", finalPass: null }));
    release();
    await run;
    await vi.waitFor(() => expect(s.last().view.finalPass).toBe("final"));
    expect(s.ended).toBe(false);
    await t.settle(id);
    await vi.waitFor(() => expect(s.ended).toBe(true));
    expect(s.events.at(-1)!.event).toBe("end");
    expect(s.last()).toEqual({
      view: await t.view(id),
      transcript: await t.transcript(id),
      provisional: null,
    });
    expect(s.last().view.status).toBe("done");
  });
});

describe("review r1 (PR #278)", () => {
  it("P1: at start each unfinished meeting is judged on its own; one whose end cannot be written never gets a pass or minutes", async () => {
    const t = await start();
    const ids = [0, 1, 2, 3].map(() => t.app.meetings!.recordStopped(owner(t)));
    const [a, b, c, d] = ids as [string, string, string, string];
    await t.app.close();
    closers.pop();
    // a: an earlier build's `ended`; b: finalizing, its pass in (minutes would begin); c: finalizing before its pass
    // (Nemotron would run), with its sound; d: an earlier build's `ended`, started last.
    const set = (id: string, v: Partial<typeof meetingsTable.$inferInsert>, startedAt: number) =>
      t.db
        .update(meetingsTable)
        .set({ ...v, startedAt, errorCode: null })
        .where(eq(meetingsTable.conversationId, id))
        .run();
    set(a, { status: "ended", finalPass: null }, 1);
    set(b, { status: "finalizing", finalPass: "final" }, 2);
    set(c, { status: "finalizing", finalPass: null }, 3);
    set(d, { status: "ended", finalPass: null }, 4);
    fs.mkdirSync(path.join(t.dataDir, "meetings", c), { recursive: true });
    fs.writeFileSync(path.join(t.dataDir, "meetings", c, "pcm-1.raw"), Buffer.alloc(32));
    // The database refuses every write of a, b and c for now.
    t.db.$client.exec(
      `CREATE TEMP TRIGGER reject_r1 BEFORE UPDATE ON meetings WHEN old.conversation_id IN ('${a}','${b}','${c}') BEGIN SELECT RAISE(ABORT, 'test: refused'); END;`,
    );
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    await later.idle();
    // d ended although a came first and failed.
    expect(row(later, d)).toMatchObject({
      status: "failed",
      errorCode: "meeting_interrupted",
      finalPass: "kept",
    });
    expect([row(later, a).status, row(later, b).status, row(later, c).status]).toEqual([
      "ended",
      "finalizing",
      "finalizing",
    ]);
    // Nothing of theirs began: no Nemotron, no minutes run; c's sound is gone all the same.
    expect(later.calls.full).toHaveLength(0);
    expect(t.db.$client.prepare("select count(*) as n from runs").get()).toEqual({ n: 0 });
    expect(fs.existsSync(path.join(t.dataDir, "meetings", c))).toBe(false);
    // The database takes writes again: the next pass ends them as the start would have.
    t.db.$client.exec("DROP TRIGGER temp.reject_r1");
    await later.idle();
    for (const id of [a, b, c])
      expect(row(later, id)).toMatchObject({ status: "failed", errorCode: "meeting_interrupted" });
    expect(row(later, c).finalPass).toBe("kept");
    expect(later.calls.full).toHaveLength(0);
    expect(t.db.$client.prepare("select count(*) as n from runs").get()).toEqual({ n: 0 });
    expect(notes(later, "meeting_failed")).toHaveLength(4);
  });

  it("P2: each PCM file at its real size — a last piece's extra sample kept, an overlap cut from the later piece's front", async () => {
    const one = pcmOf([[100, 1000]]);
    const extra = Buffer.concat([pcmOf([[200, 1000]]), pcmOf([[201, 1]]).subarray(0, 2)]);
    expect(extra.length).toBe(32_002);
    // The last piece one sample longer than its counted second: all of it in the WAV.
    {
      const t = await start();
      const m = await t.create();
      await t.upload(m, 1, Buffer.concat([piece([[100, 1000]])]));
      await t.idle();
      await t.upload(m, 2, Buffer.concat([piece([]), extra]));
      await t.idle();
      await t.finish(m, 2);
      await t.idle();
      const full = t.calls.full[0]!;
      expect([full.pcm.length, full.declared]).toEqual([32_000 + 32_002, 32_000 + 32_002]);
      expect(full.pcm.subarray(0, 32_000).equals(one)).toBe(true);
      expect(full.pcm.subarray(32_000).equals(extra)).toBe(true);
      expect(row(t, m.conversation.id).finalPass).toBe("final");
      while (closers.length) await closers.pop()!();
    }
    // The first piece one sample longer: the second starts where its counted time says; the overlap is cut from its
    // front, never from the first.
    {
      const t = await start();
      const m = await t.create();
      await t.upload(m, 1, Buffer.concat([piece([]), extra]));
      await t.idle();
      await t.upload(m, 2, piece([[100, 1000]]));
      await t.idle();
      await t.finish(m, 2);
      await t.idle();
      const full = t.calls.full[0]!;
      expect(full.pcm.length).toBe(64_000);
      expect(full.pcm.subarray(0, 32_002).equals(extra)).toBe(true);
      expect(full.pcm.subarray(32_002).equals(one.subarray(2))).toBe(true);
    }
  });

  it("P2: a PCM file much longer than its counted length (damaged) — kept, never pushing the next piece out", async () => {
    const t = await start();
    const m = await recorded(t, [1, 2], {
      short: true,
      before: (id) => fs.writeFileSync(path.join(folder(t, id), "pcm-1.raw"), Buffer.alloc(msBytes(4000), 1)),
    });
    expect(await t.settle(m.conversation.id)).toMatchObject({ status: "done", finalPass: "kept" });
    expect(t.calls.full).toHaveLength(0);
  });

  it("P2: an earlier attempt resent after the next one is done — the meeting as it is (200); the current one done: 409", async () => {
    const t = await start({ runtime: runtimeWith((n) => (n === 1 ? [{ fail: "boom" }] : [md("회의록")])) });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.settle(id);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 });
    expect(await t.settle(id)).toMatchObject({ status: "done", minutesAttempt: 1 });
    const late = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 });
    expect([
      late.statusCode,
      late.json<MeetingView>().status,
      late.json<MeetingView>().minutes?.attempt,
    ]).toEqual([200, "done", 1]);
    const now = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 1 });
    expect([now.statusCode, now.json().error]).toEqual([409, "meeting_minutes_conflict"]);
  });

  it("P3: the final commit raises the version once even when no speaker changes; unchanged pieces keep theirs", async () => {
    let release!: () => void;
    // One voice everywhere: the live windows and the whole recording agree.
    const t = await start({
      script: { speakers: { 100: 0, 101: 0 }, finalBlock: new Promise<void>((r) => (release = r)) },
    });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    const run = t.idle();
    await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
    const before = row(t, id).transcriptVersion;
    const pieces = t.app.meetings!.pieces(id).map((p) => [p.seq, p.version]);
    release();
    await run;
    expect(row(t, id)).toMatchObject({ finalPass: "final", transcriptVersion: before + 1 });
    expect(t.app.meetings!.pieces(id).map((p) => [p.seq, p.version])).toEqual(pieces);
    expect((await t.view(id)).version).toBe(before + 1);
  });

  it("P3: the FakeRuntime reads every page of a long transcript before it makes the minutes", async () => {
    const long = (mark: string) => `${mark} ${"가".repeat(1800)}`;
    const t = await start({
      script: {
        texts: {
          100: long("첫표식"),
          101: long("둘"),
          200: long("셋"),
          201: long("넷"),
          300: long("다섯"),
          301: long("끝표식"),
        },
      },
    });
    const m = await recorded(t, [1, 2, 3]);
    const id = m.conversation.id;
    const end = await t.settle(id);
    expect(end?.status).toBe("done");
    // The transcript is more than one page for the tool.
    const first = t.app.meetings!.readTool({ userId: owner(t), conversationId: id }, {});
    expect((first as { output: { next?: unknown } }).output.next).toBeDefined();
    const a = t.app.artifacts!.get(end!.minutesArtifactId!)!;
    const content = t.app.artifacts!.version(a.id, a.latestVersion)!.content;
    expect(content).toMatch(/대본 [2-9]쪽/);
    expect(content).toContain("첫표식");
    expect(content).toContain("끝표식");
  });
});

describe("review r2 (PR #278)", () => {
  it("P1: the start's reading fails — nothing of the last process's meetings runs until it is read; then their end only", async () => {
    const t = await start();
    const b = t.app.meetings!.recordStopped(owner(t));
    const e = t.app.meetings!.recordStopped(owner(t));
    await t.app.close();
    closers.pop();
    t.db
      .update(meetingsTable)
      .set({ status: "finalizing", finalPass: "final", minutesRunId: null, errorCode: null })
      .where(eq(meetingsTable.conversationId, b))
      .run();
    t.db
      .update(meetingsTable)
      .set({ status: "ended", finalPass: null, errorCode: null })
      .where(eq(meetingsTable.conversationId, e))
      .run();
    // The start's reading of those meetings fails, and again on the next passes, until the database answers.
    let refuse = true;
    const proto = MeetingService.prototype as unknown as { bootRows: () => unknown };
    const real = proto.bootRows;
    const spy = vi.spyOn(proto, "bootRows").mockImplementation(function (this: unknown) {
      if (refuse) throw new Error("SQLITE_BUSY (test)");
      return real.call(this);
    });
    closers.push(() => spy.mockRestore());
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    await later.idle();
    // Paused: no minutes run for b, e left as it was, no new meeting started meanwhile.
    expect([row(later, b).status, row(later, b).minutesRunId, row(later, e).status]).toEqual([
      "finalizing",
      null,
      "ended",
    ]);
    expect(t.db.$client.prepare("select count(*) as n from runs").get()).toEqual({ n: 0 });
    const made = await later.api(later.f.cookies.owner, "POST", "/api/meetings", {});
    expect([made.statusCode, made.json().error]).toEqual([503, "meeting_unavailable"]);
    // Read at last: both get the start's end — never a new run.
    refuse = false;
    await later.idle();
    for (const id of [b, e])
      expect(row(later, id)).toMatchObject({ status: "failed", errorCode: "meeting_interrupted" });
    expect(t.db.$client.prepare("select count(*) as n from runs").get()).toEqual({ n: 0 });
    expect(later.calls.full).toHaveLength(0);
    expect(notes(later, "meeting_failed")).toHaveLength(2);
  });

  it("P2: the clean-up never waits for another meeting's step — a stopped meeting's sound goes while the slot is busy", async () => {
    const t = await start({ script: { finalBlock: new Promise<void>(() => {}) } });
    const a = await recorded(t, [1]);
    await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
    // B records meanwhile; its piece waits for the slot (A's pass holds it).
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(200)));
    expect(fs.existsSync(path.join(folder(t, id), "piece-1.webm"))).toBe(true);
    let refuse = true;
    const real = fs.rmSync;
    const spy = vi.spyOn(fs, "rmSync").mockImplementation((p, o) => {
      if (refuse && String(p).includes(id)) throw Object.assign(new Error("EBUSY (test)"), { code: "EBUSY" });
      return real(p, o);
    });
    closers.push(() => spy.mockRestore());
    const r = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    expect(r.json<MeetingView>().status).toBe("stopped");
    expect(fs.existsSync(folder(t, id))).toBe(true);
    refuse = false;
    // One tick, A's pass still held.
    t.app.meetings!.wake();
    expect(fs.existsSync(folder(t, id))).toBe(false);
    expect(row(t, a.conversation.id)).toMatchObject({ status: "finalizing", finalPass: null });
  });

  it("P2: one PCM file open at a time — a long meeting's pass never runs out of descriptors", async () => {
    const t = await start();
    const n = 40;
    let open = 0;
    let peak = 0;
    const pcm = new Set<number>();
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    const o = vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const fd = (realOpen as (...a: unknown[]) => number)(p, ...rest);
      if (/pcm-\d+\.raw$/.test(String(p))) {
        pcm.add(fd);
        peak = Math.max(peak, ++open);
      }
      return fd;
    }) as typeof fs.openSync);
    const c = vi.spyOn(fs, "closeSync").mockImplementation((fd: number) => {
      if (pcm.delete(fd)) open--;
      return realClose(fd);
    });
    closers.push(() => {
      o.mockRestore();
      c.mockRestore();
    });
    const m = await recorded(
      t,
      Array.from({ length: n }, (_, i) => i + 1),
      { short: true },
    );
    await t.idle();
    expect(row(t, m.conversation.id).finalPass).toBe("final");
    expect(t.calls.full[0]!.pcm.length).toBe(n * msBytes(2000));
    expect([peak, open]).toEqual([1, 0]);
  });
});

describe("replan (PR #278 r3)", () => {
  it("RP1: until the start's judgement is done every route that changes a meeting is 503 and nothing changes; then as usual", async () => {
    const t = await start();
    const rec = await t.create();
    await t.upload(rec, 1, piece(SPEECH(100)));
    await t.idle();
    const failed = t.app.meetings!.recordStopped(owner(t), "failed");
    await t.app.close();
    closers.pop();
    let refuse = true;
    const proto = MeetingService.prototype as unknown as { bootRows: () => unknown };
    const real = proto.bootRows;
    const spy = vi.spyOn(proto, "bootRows").mockImplementation(function (this: unknown) {
      if (refuse) throw new Error("SQLITE_BUSY (test)");
      return real.call(this);
    });
    closers.push(() => spy.mockRestore());
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    const id = rec.conversation.id;
    const before = JSON.stringify([
      later.app.meetings!.get(id),
      later.app.meetings!.pieces(id),
      later.app.meetings!.get(failed),
    ]);
    const codes = [
      await later.api(later.f.cookies.owner, "POST", "/api/meetings", {}),
      await later.put(id, 2, piece(SPEECH(200)), { session: rec.recorderSession }),
      await later.app.inject({
        method: "POST",
        url: `/api/meetings/${id}/finish`,
        headers: {
          ...WRITE,
          cookie: later.f.cookies.owner,
          "content-type": "application/json",
          "x-meeting-session": rec.recorderSession,
        },
        payload: { lastSeq: 2 },
      }),
      await later.api(later.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" }),
      await later.api(later.f.cookies.owner, "POST", `/api/meetings/${failed}/minutes`, { attempt: 0 }),
    ].map((r) => [r.statusCode, r.json().error]);
    expect(codes).toEqual(Array.from({ length: 5 }, () => [503, "meeting_unavailable"]));
    expect(
      JSON.stringify([
        later.app.meetings!.get(id),
        later.app.meetings!.pieces(id),
        later.app.meetings!.get(failed),
      ]),
    ).toBe(before);
    // Reads stay open.
    expect((await later.api(later.f.cookies.owner, "GET", `/api/meetings/${id}`)).statusCode).toBe(200);
    // Read at last: the recording gets the start's end; 회의록 다시 만들기 then goes as usual.
    refuse = false;
    await later.idle();
    expect(row(later, id)).toMatchObject({ status: "stopped", errorCode: "meeting_interrupted" });
    const again = await later.api(later.f.cookies.owner, "POST", `/api/meetings/${failed}/minutes`, {
      attempt: 0,
    });
    expect([again.statusCode, again.json<MeetingView>().minutes?.attempt]).toEqual([200, 1]);
    expect(await later.settle(failed)).toMatchObject({ status: "done", minutesAttempt: 1 });
  });

  it("RP1: the audio set's reading throws inside a step — that step's failure; one pick per tick, the event loop runs", async () => {
    let throws = false;
    const t = await start({
      state: () => {
        if (throws) throw new Error("audio state unreadable (test)");
        return { state: "available", env: FAKE_ENV };
      },
    });
    const svc = t.app.meetings! as unknown as {
      runJob: (...a: unknown[]) => Promise<void>;
      failPiece: (...a: unknown[]) => void;
    };
    const picks = vi.spyOn(svc, "runJob");
    // Its failure written as usual: the piece failed, the meeting stopped (확정 사항 4).
    const m = await t.create();
    throws = true;
    await t.upload(m, 1, piece(SPEECH(100)));
    await new Promise((r) => setImmediate(r));
    await t.idle();
    expect(picks).toHaveBeenCalledTimes(1);
    expect(row(t, m.conversation.id)).toMatchObject({ status: "stopped", errorCode: "meeting_stt_failed" });
    // A step that changes nothing (its failure cannot be written either): never picked again before the next tick.
    picks.mockClear();
    const other = await start({
      state: () => {
        throw new Error("audio state unreadable (test)");
      },
    });
    const o = other.app.meetings! as unknown as typeof svc;
    const picked = vi.spyOn(o, "runJob");
    vi.spyOn(o, "failPiece").mockImplementation(() => undefined);
    // The audio set unreadable: the step is driven by a recording row made directly.
    const c = other.app.conversations!.create(other.f.users.owner.id, { kind: "meeting" });
    other.db
      .insert(meetingsTable)
      .values({
        conversationId: c.id,
        ownerId: other.f.users.owner.id,
        status: "recording",
        recorderSession: "x",
        startedAt: 1,
        lastPieceAt: other.clock.t,
        boot: "b",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    other.db.$client
      .prepare(
        "insert into meeting_pieces (id, meeting_id, seq, status, sha256, bytes, received_at, version, updated_at) values ('p1', ?, 1, 'received', ?, 10, 1, 0, 1)",
      )
      .run(c.id, "0".repeat(64));
    void other.app.meetings!.tick();
    let ticked = false;
    await new Promise<void>((r) =>
      setImmediate(() => {
        ticked = true;
        r();
      }),
    );
    expect([ticked, picked.mock.calls.length]).toEqual([true, 1]);
    await new Promise((r) => setTimeout(r, 20));
    expect(picked).toHaveBeenCalledTimes(1);
    void other.app.meetings!.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(picked).toHaveBeenCalledTimes(2);
  });

  it("RP4: a PCM file is the counted one only if the same rounding gives its counted length again", async () => {
    // 64,010 bytes: 2,000.3 ms, counted as 2,000 — the very file: final, all of it in the WAV.
    {
      const t = await start();
      const odd = Buffer.concat([pcmOf([[100, 2000]]), Buffer.alloc(10, 1)]);
      const m = await t.create();
      await t.upload(m, 1, Buffer.concat([piece([]), odd]));
      await t.idle();
      await t.finish(m, 1);
      await t.idle();
      expect(row(t, m.conversation.id).finalPass).toBe("final");
      expect(t.calls.full[0]!.pcm.equals(odd)).toBe(true);
      while (closers.length) await closers.pop()!();
    }
    // 63,968 bytes (1,999 ms) for a piece counted as 2,000 ms: damaged — kept, no Nemotron.
    {
      const t = await start();
      const m = await recorded(t, [1], {
        short: true,
        before: (id) => fs.truncateSync(path.join(folder(t, id), "pcm-1.raw"), 63_968),
      });
      expect(await t.settle(m.conversation.id)).toMatchObject({ status: "done", finalPass: "kept" });
      expect(t.calls.full).toHaveLength(0);
    }
  });
});

describe("review r4 (PR #278, after the replan)", () => {
  const reject = (t: App, id: string, what = "") =>
    t.db.$client.exec(
      `CREATE TEMP TRIGGER reject_r4 BEFORE UPDATE ${what} ON meetings WHEN old.conversation_id = '${id}' BEGIN SELECT RAISE(ABORT, 'test: refused'); END;`,
    );
  const allow = (t: App) => t.db.$client.exec("DROP TRIGGER temp.reject_r4");

  it("P1: a done minutes run whose end the start cannot write yet — the routes stay closed, the switch leaves it alone; done", async () => {
    const t = await start();
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.idle();
    const runId = row(t, id).minutesRunId!;
    await runEnded(t, runId);
    await t.app.close();
    closers.pop();
    reject(t, id);
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    expect(row(later, id)).toMatchObject({ status: "finalizing", minutesRunId: runId });
    // The state says so as the routes do.
    expect((await later.api(later.f.cookies.owner, "GET", "/api/meetings")).json()).toMatchObject({
      enabled: false,
      reason: "meeting_unavailable",
    });
    // The switch off before the next tick: the start's meeting is not this path's to end.
    later.app.meetings!.setEnabled(false);
    expect(row(later, id).status).toBe("finalizing");
    // Every route that changes a meeting: 503 first, whatever the switch (one order on all five).
    const codes = [
      await later.api(later.f.cookies.owner, "POST", "/api/meetings", {}),
      await later.put(id, 2, piece(SPEECH(200)), { session: m.recorderSession }),
      await later.finish(m, 1),
      await later.api(later.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" }),
      await later.api(later.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 }),
    ].map((r) => [r.statusCode, r.json().error]);
    expect(codes).toEqual(Array.from({ length: 5 }, () => [503, "meeting_unavailable"]));
    // The database takes the write again: the start's judgement ends it — done, its artifact, one meeting_done.
    allow(t);
    await later.app.meetings!.tick();
    const end = row(later, id);
    expect(end).toMatchObject({ status: "done", minutesRunId: runId });
    expect(end.minutesArtifactId).toEqual(expect.any(String));
    expect(notes(later).map((n) => n.kind)).toEqual(["meeting_done"]);
    expect(later.app.meetings!.bootPending()).toBe(false);
  });

  it("P1: a user stop on an old recording whose stop the start cannot write yet — 503; then the start's code", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.close();
    closers.pop();
    reject(t, id);
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    expect(row(later, id).status).toBe("recording");
    const stop = await later.api(later.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, {
      reason: "user",
    });
    expect([stop.statusCode, stop.json().error]).toEqual([503, "meeting_unavailable"]);
    allow(t);
    await later.app.meetings!.tick();
    expect(row(later, id)).toMatchObject({ status: "stopped", errorCode: "meeting_interrupted" });
    // Open again.
    const again = await later.api(later.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, {
      reason: "user",
    });
    expect(again.statusCode).toBe(200);
    expect(row(later, id).errorCode).toBe("meeting_interrupted");
  });

  it("P2: a step that changes nothing is not run again before the next tick — 회의 종료 resent three times", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    // The speakers' state cannot be written: the speaker step changes nothing.
    reject(t, id, "OF live_speakers");
    closers.push(() => allow(t));
    await t.upload(m, 1, piece([[100, 2000]]));
    await t.idle();
    expect(t.calls.diarize).toHaveLength(1);
    for (let i = 0; i < 3; i++) expect((await t.finish(m, 1)).statusCode).toBe(200);
    await t.idle();
    expect(t.calls.diarize).toHaveLength(1);
    // The next tick: tried once more.
    await t.app.meetings!.tick();
    expect(t.calls.diarize).toHaveLength(2);
  });
});

describe("review r5 (PR #278): invariants", () => {
  const reject = (t: App, id: string, what = "") =>
    t.db.$client.exec(
      `CREATE TEMP TRIGGER reject_r5 BEFORE UPDATE ${what} ON meetings WHEN old.conversation_id = '${id}' BEGIN SELECT RAISE(ABORT, 'test: refused'); END;`,
    );
  const allow = (t: App) => t.db.$client.exec("DROP TRIGGER IF EXISTS temp.reject_r5");

  it("P1: while the start's judgement is pending only it touches a meeting — the switch turned off then changes no end", async () => {
    const t = await start();
    const done = await recorded(t, [1]);
    await t.idle();
    const runId = row(t, done.conversation.id).minutesRunId!;
    await runEnded(t, runId);
    const rec = await t.create();
    await t.upload(rec, 1, piece(SPEECH(300)));
    await t.idle();
    await t.app.close();
    closers.pop();
    // As the last process left it: its minutes run done, its end not written yet.
    t.db
      .update(meetingsTable)
      .set({ status: "finalizing", minutesArtifactId: null, errorCode: null })
      .where(eq(meetingsTable.conversationId, done.conversation.id))
      .run();
    // The start's reading fails at first.
    let refuse = true;
    const proto = MeetingService.prototype as unknown as { bootRows: () => unknown };
    const real = proto.bootRows;
    const spy = vi.spyOn(proto, "bootRows").mockImplementation(function (this: unknown) {
      if (refuse) throw new Error("SQLITE_BUSY (test)");
      return real.call(this);
    });
    closers.push(() => spy.mockRestore());
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    // The database answers again — and the admin turns the switch off before the next tick.
    refuse = false;
    const off = await later.api(later.f.cookies.admin, "PUT", "/api/admin/meetings", { enabled: false });
    expect([off.statusCode, off.json()]).toEqual([200, { enabled: false }]);
    expect([row(later, done.conversation.id).status, row(later, rec.conversation.id).status]).toEqual([
      "finalizing",
      "recording",
    ]);
    // The start's judgement decides both ends.
    await later.app.meetings!.tick();
    const end = row(later, done.conversation.id);
    expect(end).toMatchObject({ status: "done", minutesRunId: runId });
    expect(end.minutesArtifactId).toEqual(expect.any(String));
    expect(row(later, rec.conversation.id)).toMatchObject({
      status: "stopped",
      errorCode: "meeting_interrupted",
    });
    expect(notes(later).map((n) => n.kind)).toEqual(["meeting_done"]);
  });

  it("P1: a step's clean-up always runs — a speaker window past its limit whose result cannot be written leaves no sound", async () => {
    const t = await start({
      script: { windowBlock: new Promise<void>(() => {}) },
      limits: { stepTimeoutMs: 200 },
    });
    const m = await t.create();
    const id = m.conversation.id;
    reject(t, id, "OF live_speakers");
    closers.push(() => allow(t));
    await t.upload(m, 1, piece([[100, 2000]]));
    await t.idle();
    expect(t.calls.aborted).toBe(1);
    // The step's folder (its window.wav) is gone, and nothing is held as in use.
    expect(scratch(t)).toEqual([]);
    allow(t);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    for (let i = 0; i < 3; i++) await t.app.meetings!.tick();
    expect([fs.existsSync(folder(t, id)), scratch(t)]).toEqual([false, []]);
  });

  it("P2: the switch off stops the minutes run even when the meeting's end cannot be written; the end follows", async () => {
    const t = await start({ runtime: runtimeWith(() => [{ gate: "r5-minutes" }, md("회의록")]) });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.idle();
    const runId = row(t, id).minutesRunId!;
    expect(["queued", "running"]).toContain(t.app.runs!.get(runId)?.status);
    reject(t, id);
    closers.push(() => allow(t));
    t.app.meetings!.setEnabled(false);
    await runEnded(t, runId);
    expect(t.app.runs!.get(runId)?.status).toBe("interrupted");
    expect(t.app.artifacts!.list(id)).toEqual([]);
    expect(row(t, id).status).toBe("finalizing");
    expect(notes(t)).toEqual([]);
    // Written once the database takes it: failed, one notification.
    allow(t);
    await t.app.meetings!.tick();
    expect(row(t, id)).toMatchObject({ status: "failed", errorCode: "meeting_switched_off" });
    expect(notes(t).map((n) => n.kind)).toEqual(["meeting_failed"]);
  });
});

describe("replan 2 (PR #278): one ledger of ends", () => {
  const reject = (t: App, id: string, when = "") =>
    t.db.$client.exec(
      `CREATE TEMP TRIGGER reject_re BEFORE UPDATE ON meetings WHEN old.conversation_id = '${id}' ${when} BEGIN SELECT RAISE(ABORT, 'test: refused'); END;`,
    );
  const allow = (t: App) => t.db.$client.exec("DROP TRIGGER IF EXISTS temp.reject_re");
  const runCount = (t: App, id: string) =>
    (
      t.db.$client.prepare("select count(*) as n from runs where conversation_id = ?").get(id) as {
        n: number;
      }
    ).n;

  it("RE1 (r6 P1): a stop (mic_lost) whose write fails while the speakers step is held — stopped(mic_lost), no minutes", async () => {
    const t = await start({ script: { windowBlock: new Promise<void>(() => {}) } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece([[100, 2000]]));
    await vi.waitFor(() => expect(t.calls.diarize).toHaveLength(1));
    expect((await t.finish(m, 1)).statusCode).toBe(200);
    reject(t, id, "AND NEW.status = 'stopped'");
    closers.push(() => allow(t));
    const r = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "mic_lost" });
    expect(r.statusCode).toBe(200);
    await vi.waitFor(() => expect(t.calls.aborted).toBe(1));
    allow(t);
    for (let i = 0; i < 4; i++) await t.app.meetings!.tick();
    expect(row(t, id)).toMatchObject({ status: "stopped", errorCode: "meeting_mic_lost" });
    expect([runCount(t, id), t.app.artifacts!.list(id).length, notes(t).length]).toEqual([0, 0, 0]);
    expect([fs.existsSync(folder(t, id)), scratch(t)]).toEqual([false, []]);
  });

  it("RE1 (r6 P2): switch off during the pass with its write refused, the database back, switched on before the tick — failed(switched_off)", async () => {
    const t = await start({ script: { finalBlock: new Promise<void>(() => {}) } });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
    reject(t, id);
    closers.push(() => allow(t));
    t.app.meetings!.setEnabled(false);
    expect(row(t, id).status).toBe("finalizing");
    allow(t);
    t.app.meetings!.setEnabled(true);
    for (let i = 0; i < 3; i++) await t.app.meetings!.tick();
    expect(row(t, id)).toMatchObject({
      status: "failed",
      errorCode: "meeting_switched_off",
      finalPass: "kept",
    });
    expect([runCount(t, id), t.app.artifacts!.list(id).length]).toEqual([0, 0]);
    expect(notes(t).map((n) => n.kind)).toEqual(["meeting_failed"]);
    expect([fs.existsSync(folder(t, id)), scratch(t)]).toEqual([false, []]);
  });

  it("RE2 (r6 P2): the meetings' listing refused during the switch's PUT — the held minutes run is stopped anyway; failed on the next tick", async () => {
    const t = await start({ runtime: runtimeWith(() => [{ gate: "re2-minutes" }, md("회의록")]) });
    const m = await recorded(t, [1]);
    const id = m.conversation.id;
    await t.idle();
    const runId = row(t, id).minutesRunId!;
    const svc = t.app.meetings! as unknown as { working: () => unknown };
    vi.spyOn(svc, "working").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY (test)");
    });
    const off = await t.api(t.f.cookies.admin, "PUT", "/api/admin/meetings", { enabled: false });
    expect(off.statusCode).toBe(200);
    await runEnded(t, runId);
    expect(t.app.runs!.get(runId)?.status).toBe("interrupted");
    expect(t.app.artifacts!.list(id)).toEqual([]);
    await t.app.meetings!.tick();
    expect(row(t, id)).toMatchObject({ status: "failed", errorCode: "meeting_switched_off" });
    expect(notes(t).map((n) => n.kind)).toEqual(["meeting_failed"]);
  });

  it("RE1: the first intent wins — stop(mic_lost) then the switch off keeps mic_lost; off, on, then a stop keeps switched_off", async () => {
    for (const order of ["stop-then-off", "off-on-stop"] as const) {
      const t = await start();
      const m = await t.create();
      const id = m.conversation.id;
      await t.upload(m, 1, piece(SPEECH(100)));
      await t.idle();
      reject(t, id, "AND NEW.status = 'stopped'");
      const stop = (reason: string) =>
        t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason });
      if (order === "stop-then-off") {
        expect((await stop("mic_lost")).statusCode).toBe(200);
        t.app.meetings!.setEnabled(false);
      } else {
        t.app.meetings!.setEnabled(false);
        t.app.meetings!.setEnabled(true);
        expect((await stop("user")).statusCode).toBe(200);
      }
      expect(row(t, id).status).toBe("recording");
      allow(t);
      await t.app.meetings!.tick();
      expect([order, row(t, id).status, row(t, id).errorCode]).toEqual([
        order,
        "stopped",
        order === "stop-then-off" ? "meeting_mic_lost" : "meeting_switched_off",
      ]);
      while (closers.length) await closers.pop()!();
    }
  });
});

describe("review r7 (replan 2): the ledger's rules", () => {
  type Svc = {
    get: (id: string) => MeetingRowLike | undefined;
    finalizing: () => { conversationId: string }[];
    o: { allowed: (userId: string) => boolean };
  };
  type MeetingRowLike = {
    status: string;
    errorCode: string | null;
    minutesAttempt: number;
    minutesRunId: string | null;
  };
  const svcOf = (t: App) => t.app.meetings! as unknown as Svc;
  const off = (t: App, on = false) => t.api(t.f.cookies.admin, "PUT", "/api/admin/meetings", { enabled: on });
  const held = (gate: string) => new FakeRuntime({ runTools: true, minutesGate: gate });
  async function record(t: App) {
    const m = await t.create();
    await t.upload(m, 1, piece([[120, 2000]]));
    await t.idle();
    return { m, id: m.conversation.id };
  }

  it("rule A: a permission loss housekeep saw is in the ledger even when the next read of the row fails", async () => {
    let open!: () => void;
    const t = await start({ script: { windowBlock: new Promise<void>((r) => (open = r)) } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece([[150, 2000]]));
    await vi.waitFor(() => expect(t.calls.diarize).toHaveLength(1));
    await t.finish(m, 1);
    const svc = svcOf(t);
    let observed = false;
    let threw = false;
    const permitted = vi.spyOn(svc.o, "allowed").mockImplementation(() => {
      observed = true;
      return false;
    });
    const get = svc.get.bind(svc);
    const spy = vi.spyOn(svc, "get").mockImplementation((k) => {
      if (observed && !threw && k === id) {
        threw = true;
        throw new Error("fault: second read during stop");
      }
      return get(k);
    });
    t.app.meetings!.wake();
    spy.mockRestore();
    permitted.mockRestore();
    expect(threw).toBe(true);
    open();
    await t.idle();
    await t.settle(id);
    expect(row(t, id)).toMatchObject({
      status: "stopped",
      errorCode: "meeting_not_allowed",
      minutesRunId: null,
    });
    expect([t.app.artifacts!.list(id).length, notes(t).length]).toEqual([0, 0]);
  });

  it("rule B: minutes refused by the runtime policy with the failure's write refused — the failure is written later, no run", async () => {
    const t = await start();
    const { m, id } = await record(t);
    const policy = async (allowed: boolean) => {
      const r = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${owner(t)}/runtime-policies`, {
        items: [
          {
            runtime: "claude-code",
            allowed,
            models: "all",
            efforts: "all",
            allowPersonal: true,
            allowShared: true,
          },
        ],
      });
      expect(r.statusCode, r.body).toBe(200);
    };
    await policy(false);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r7_reject_before BEFORE UPDATE OF status ON meetings WHEN new.error_code='meeting_minutes_failed' BEGIN SELECT RAISE(ABORT,'refused'); END",
    );
    await t.finish(m, 1);
    await t.idle();
    expect(row(t, id)).toMatchObject({ status: "finalizing", minutesRunId: null });
    t.db.$client.exec("DROP TRIGGER r7_reject_before");
    await policy(true);
    await t.settle(id);
    expect(row(t, id)).toMatchObject({
      status: "failed",
      errorCode: "meeting_minutes_failed",
      minutesAttempt: 0,
      minutesRunId: null,
    });
    expect(t.app.artifacts!.list(id)).toEqual([]);
  });

  it("rule C: the switch-off end written, then its confirming read failing — the user's next attempt is not touched", async () => {
    const t = await start({ runtime: held("hold-r7-stale") });
    const { m, id } = await record(t);
    await t.finish(m, 1);
    await t.idle();
    const svc = svcOf(t);
    expect(svc.get(id)!.minutesRunId).toBeTruthy();
    const real = svc.get.bind(svc);
    let injected = 0;
    const spy = vi.spyOn(svc, "get").mockImplementation((k) => {
      const r = real(k);
      if (r?.status === "failed" && !injected++)
        throw new Error("fault: first read after the failed write committed");
      return r;
    });
    expect((await off(t)).statusCode).toBe(200);
    spy.mockRestore();
    expect(real(id)!.status).toBe("failed");
    expect((await off(t, true)).statusCode).toBe(200);
    const retry = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 });
    expect(retry.statusCode).toBe(200);
    await t.app.meetings!.tick();
    expect(real(id)!.minutesAttempt).toBe(1);
    expect(real(id)!.errorCode).not.toBe("meeting_switched_off");
    expect(notes(t, "meeting_failed")).toHaveLength(1);
  });

  for (const second of ["writing", "waiting for a question"] as const)
    it(`rule D: switch off records every listed meeting even when one row's read fails (the other ${second})`, async () => {
      // Gates of this variant only (review r8 P2b): a gate released with no waiter would let the next one through.
      const tag = second === "writing" ? "w" : "q";
      const t = await start({ runtime: held(`hold-r7-many-${tag}`) });
      const first = await record(t);
      await t.finish(first.m, 1);
      await t.idle();
      t.clock.t++;
      const two = await record(t);
      if (second === "waiting for a question") {
        const q = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${two.id}/messages`, {
          text: `/gate r7-question-${tag}`,
        });
        expect(q.statusCode).toBe(201);
      }
      await t.finish(two.m, 1);
      await t.idle();
      // Both as meant right before the switch goes off: the first's minutes being written; the second's too, or
      // waiting behind the question (no minutes run, the question's run under way).
      expect(["queued", "running"]).toContain(t.app.runs!.get(row(t, first.id).minutesRunId!)?.status);
      if (second === "writing")
        expect(["queued", "running"]).toContain(t.app.runs!.get(row(t, two.id).minutesRunId!)?.status);
      else {
        expect(row(t, two.id).minutesRunId).toBeNull();
        expect(t.app.runs!.active(two.id)).toBeDefined();
      }
      const svc = svcOf(t);
      const listing = svc.finalizing.bind(svc);
      let listed: string[] = [];
      const listSpy = vi.spyOn(svc, "finalizing").mockImplementation(() => {
        const rows = listing();
        listed = rows.map((x) => x.conversationId);
        return rows;
      });
      const get = svc.get.bind(svc);
      let threw = false;
      const spy = vi.spyOn(svc, "get").mockImplementation((k) => {
        if (listed.length === 2 && k === first.id && !threw) {
          threw = true;
          throw new Error("fault: read of the first listed meeting");
        }
        return get(k);
      });
      expect((await off(t)).statusCode).toBe(200);
      spy.mockRestore();
      listSpy.mockRestore();
      expect(listed).toEqual([first.id, two.id]);
      expect(threw).toBe(true);
      expect((await off(t, true)).statusCode).toBe(200);
      await t.settle(first.id);
      if (second === "waiting for a question") releaseGate(`r7-question-${tag}`);
      await t.settle(two.id);
      for (const id of [first.id, two.id])
        expect(row(t, id)).toMatchObject({ status: "failed", errorCode: "meeting_switched_off" });
      expect(t.app.artifacts!.list(two.id)).toEqual([]);
      expect(notes(t, "meeting_done")).toEqual([]);
    });

  it("P3: a deleted meeting's minutes run is no longer one the switch stops", async () => {
    const t = await start({ runtime: held("hold-r7-delete") });
    const { m, id } = await record(t);
    await t.finish(m, 1);
    await t.idle();
    const run = row(t, id).minutesRunId!;
    expect((await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`)).statusCode).toBeLessThan(
      300,
    );
    await t.app.meetings!.tick();
    expect(t.app.meetings!.get(id)).toBeUndefined();
    const spy = vi.spyOn(t.app.runs!, "interrupt");
    await off(t);
    await off(t, true);
    await off(t);
    expect(spy).not.toHaveBeenCalledWith(run);
  });
});

describe("review r8 (replan 2): phases and deciders", () => {
  type Svc = { get: (id: string) => unknown; o: { allowed: (userId: string) => boolean } };
  const svcOf = (t: App) => t.app.meetings! as unknown as Svc;
  const off = (t: App, on = false) => t.api(t.f.cookies.admin, "PUT", "/api/admin/meetings", { enabled: on });
  const runCount = (t: App, id: string) =>
    (
      t.db.$client.prepare("select count(*) as n from runs where conversation_id = ?").get(id) as {
        n: number;
      }
    ).n;
  /**
   * One read of this meeting fails (once armed, after letting `skip` reads through — a route's own access check reads
   * it first).
   */
  function failNextRead(t: App, id: string) {
    const svc = svcOf(t);
    const get = svc.get.bind(svc);
    let armed = false;
    let pass = 0;
    let threw = 0;
    const spy = vi.spyOn(svc, "get").mockImplementation((key: string) => {
      if (armed && key === id) {
        if (pass > 0) pass--;
        else {
          armed = false;
          threw++;
          throw new Error("fault: a read of the meeting");
        }
      }
      return get(key);
    });
    closers.push(() => spy.mockRestore());
    return {
      arm: (skip = 0) => {
        armed = true;
        pass = skip;
      },
      threw: () => threw,
    };
  }

  it("rule E: a late stop on a meeting already finalizing (its apply read failing) never hides the switch off", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece([[130, 2000]]));
    await t.idle();
    const q = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/messages`, {
      text: "/gate r8-late-q",
    });
    const question = q.json<{ run: { id: string } }>().run.id;
    await t.finish(m, 1);
    await t.idle();
    expect(row(t, id)).toMatchObject({ status: "finalizing", finalPass: "final", minutesRunId: null });
    const fault = failNextRead(t, id);
    fault.arm(1);
    expect(
      (await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" })).statusCode,
    ).toBe(200);
    expect(fault.threw()).toBe(1);
    expect((await off(t)).statusCode).toBe(200);
    expect((await off(t, true)).statusCode).toBe(200);
    releaseGate("r8-late-q");
    await runEnded(t, question);
    await t.settle(id);
    expect(row(t, id)).toMatchObject({ status: "failed", errorCode: "meeting_switched_off" });
    expect([runCount(t, id), t.app.artifacts!.list(id).length]).toEqual([1, 0]);
    expect(notes(t, "meeting_done")).toEqual([]);
  });

  it("rule F: the upload's second permission check that finds it taken back stops the meeting", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const svc = svcOf(t);
    // The first check (before the body) passes; the second (with the body in) finds the permission gone.
    const spy = vi
      .spyOn(svc.o, "allowed")
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => false);
    const r = await t.put(id, 2, piece(SPEECH(200)), { session: m.recorderSession });
    spy.mockRestore();
    expect([r.statusCode, r.json().error]).toEqual([403, "meeting_not_allowed"]);
    expect(row(t, id)).toMatchObject({ status: "stopped", errorCode: "meeting_not_allowed" });
    await t.idle();
    expect([runCount(t, id), notes(t).length]).toEqual([0, 0]);
  });

  it("rule F: a decoder past its time limit stops the meeting even when the piece's next read fails", async () => {
    const s = scripted();
    let converts = 0;
    let pieceFault = false;
    let pieceThrew = 0;
    const t = await start({
      runner: {
        ...s.runner,
        async convert(job, signal) {
          // The first decode never answers in time; the moment the limit stops it, the piece's next read fails.
          if (++converts > 1) return s.runner.convert(job, signal);
          await new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true }));
          pieceFault = true;
          return { ok: false, code: "audio_failed" } as const;
        },
      },
      limits: { stepTimeoutMs: 150 },
    });
    const db = (t.app.meetings! as unknown as { o: { db: typeof t.db } }).o.db;
    const select = db.select.bind(db);
    const spy = vi.spyOn(db, "select").mockImplementation(((...a: Parameters<typeof select>) => {
      const b = select(...a);
      const from = b.from.bind(b);
      b.from = ((table: unknown) => {
        if (pieceFault && table === meetingPieces) {
          pieceFault = false;
          pieceThrew++;
          throw new Error("fault: a read of the piece");
        }
        return from(table as typeof meetingPieces);
      }) as typeof b.from;
      return b;
    }) as typeof db.select);
    closers.push(() => spy.mockRestore());
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    for (let i = 0; i < 3; i++) await t.app.meetings!.tick();
    expect([pieceThrew, converts]).toEqual([1, 1]);
    expect(row(t, id)).toMatchObject({ status: "stopped", errorCode: "meeting_stt_failed" });
    expect(t.app.meetings!.pieces(id)[0]).toMatchObject({
      status: "failed",
      errorCode: "meeting_stt_failed",
    });
    expect([runCount(t, id), notes(t).length]).toEqual([0, 0]);
  });

  for (const fault of [false, true])
    it(`rule E: a stop during the final pass (${fault ? "its apply read failing" : "no fault"}) never stops it, never removes its sound`, async () => {
      let release!: () => void;
      const t = await start({ script: { finalBlock: new Promise<void>((r) => (release = r)) } });
      const m = await recorded(t, [1]);
      const id = m.conversation.id;
      const run = t.idle();
      await vi.waitFor(() => expect(t.calls.full).toHaveLength(1));
      const f = failNextRead(t, id);
      if (fault) f.arm(1);
      const r = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
      expect(r.statusCode).toBe(200);
      // The pass goes on, its sound kept — through the sweep's passes too (with a fault: the ledger's retry failing
      // again, the stop still there when the sweep walks).
      expect(t.calls.aborted).toBe(0);
      if (fault) f.arm();
      t.app.meetings!.wake();
      if (fault) expect(f.threw()).toBe(2);
      expect(fs.existsSync(path.join(folder(t, id), "pcm-1.raw"))).toBe(true);
      release();
      await run;
      expect(row(t, id).finalPass).toBe("final");
      expect(await t.settle(id)).toMatchObject({ status: "done" });
      expect(t.calls.full).toHaveLength(1);
    });
  it("rule F: a recording step that finds the permission taken back stops the meeting there", async () => {
    const s = scripted();
    let revoked = false;
    let converts = 0;
    const t = await start({
      runner: {
        ...s.runner,
        async convert(job, signal) {
          converts++;
          // The permission taken back while the piece decodes.
          revoked = true;
          return s.runner.convert(job, signal);
        },
      },
    });
    const svc = t.app.meetings! as unknown as {
      o: { allowed: (u: string) => boolean };
      working: () => unknown[];
    };
    const allowed = svc.o.allowed.bind(svc.o);
    const a = vi.spyOn(svc.o, "allowed").mockImplementation((u) => !revoked && allowed(u));
    closers.push(() => a.mockRestore());
    const m = await t.create();
    const id = m.conversation.id;
    // The next pass's listing fails once — the pass that would otherwise stop it — and the permission is back after.
    const working = svc.working.bind(svc);
    const w = vi.spyOn(svc, "working").mockImplementation(() => {
      if (!revoked) return working();
      revoked = false;
      throw new Error("fault: the recordings' listing");
    });
    closers.push(() => w.mockRestore());
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect(revoked).toBe(false);
    expect(row(t, id)).toMatchObject({ status: "stopped", errorCode: "meeting_not_allowed" });
    await t.finish(m, 1).catch(() => undefined);
    await t.idle();
    expect(row(t, id)).toMatchObject({ status: "stopped", errorCode: "meeting_not_allowed" });
    expect([converts, runCount(t, id), notes(t).length]).toEqual([1, 0, 0]);
  });

  it("rule F: an upload that finds the switch off inside its transaction stops the meeting", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const svc = t.app.meetings! as unknown as {
      accept: (...a: unknown[]) => unknown;
      o: { switch: { enabled: () => boolean } };
    };
    // The switch read as off from inside the upload's own write only.
    let inside = false;
    const accept = svc.accept.bind(svc);
    const sa = vi.spyOn(svc, "accept").mockImplementation((...a: unknown[]) => {
      inside = true;
      try {
        return accept(...a);
      } finally {
        inside = false;
      }
    });
    const enabled = svc.o.switch.enabled.bind(svc.o.switch);
    const se = vi.spyOn(svc.o.switch, "enabled").mockImplementation(() => !inside && enabled());
    const r = await t.put(id, 2, piece(SPEECH(200)), { session: m.recorderSession });
    sa.mockRestore();
    se.mockRestore();
    expect([r.statusCode, r.json().error]).toEqual([403, "meeting_disabled"]);
    expect(row(t, id)).toMatchObject({ status: "stopped", errorCode: "meeting_switched_off" });
    await t.idle();
    expect([runCount(t, id), notes(t).length]).toEqual([0, 0]);
  });

  it("rule F: a decoder's failure keeps its code even when the next read fails", async () => {
    const s = scripted();
    const box: { fault?: ReturnType<typeof failNextRead> } = {};
    const t = await start({
      runner: {
        ...s.runner,
        async convert() {
          box.fault?.arm();
          return { ok: false, code: "audio_decode_failed" } as const;
        },
      },
    });
    const m = await t.create();
    const id = m.conversation.id;
    box.fault = failNextRead(t, id);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    for (let i = 0; i < 2; i++) await t.app.meetings!.tick();
    expect(box.fault.threw()).toBe(1);
    expect(row(t, id)).toMatchObject({ status: "stopped", errorCode: "meeting_decode_failed" });
    expect(t.app.meetings!.pieces(id)[0]).toMatchObject({
      status: "failed",
      errorCode: "meeting_decode_failed",
    });
    expect([runCount(t, id), notes(t).length]).toEqual([0, 0]);
  });
});

describe("contracts around it", () => {
  it("backups never take the meetings' sound or step folders", () => {
    expect(BACKUP_FILE_ROOTS).not.toContain("meetings");
    expect(BACKUP_FILE_ROOTS).not.toContain("meeting-scratch");
  });

  it("the minutes' key is outside every client key (the Idempotency-Key pattern has no '/')", () => {
    expect(/^[A-Za-z0-9_.:-]{8,200}$/.test(minutesKey("c", 0))).toBe(false);
    expect(bytesMs(msBytes(29_990))).toBe(29_990);
  });
});
