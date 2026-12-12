import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MEETING_LIVE_AT_HEADER,
  MEETING_LIVE_SAMPLE_HEADER,
  MEETING_LIVE_SEQ_HEADER,
  MEETING_SESSION_HEADER,
  MEETING_TRANSLATION_MODEL,
  meetingLines,
  type CreateMeetingResponse,
  type MeetingStreamEvent,
} from "@agentlee/shared";
import type { LiveAnswer, LiveWorkerFactory } from "../src/meetings/live-worker.js";
import { defaultScript, FakeRuntime, typedText } from "../src/runtime/fake.js";
import type { ModelCapability } from "../src/runtime/adapter.js";
import { knownSecrets } from "../src/secrets/known.js";
import { closers, piece, SPEECH, start, WRITE, type Script } from "./helpers/meeting-app.js";
import { cutShown, type MeetingLimits } from "../src/meetings/service.js";
// The page's own transcript list, rendered (PR #293 r10): what a reader sees of an event.
import { panelText, shownText } from "../../web/test/helpers/transcript-text.js";

vi.mock("../../web/src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));

vi.setConfig({ testTimeout: 60_000 });

/**
 * The live stream's writes made to look refused (Q7) when a test says so: `openSse` as it is, its `blocked` also true
 * while `sseCtl.block`, and its `onDrain` kept for the test to call (the socket's drain). Untouched otherwise.
 */
const sseCtl = vi.hoisted(() => ({ block: false, drains: [] as (() => void)[] }));
vi.mock("../src/sse.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/sse.js")>();
  return {
    ...real,
    openSse: (...args: Parameters<typeof real.openSse>) => {
      const s = real.openSse(...args);
      const onDrain = args[1]?.onDrain;
      if (onDrain) sseCtl.drains.push(onDrain);
      return {
        send: s.send,
        close: s.close,
        onClose: s.onClose,
        get closed() {
          return s.closed;
        },
        get blocked() {
          return sseCtl.block || s.blocked;
        },
      };
    },
  };
});
afterEach(() => {
  sseCtl.block = false;
  sseCtl.drains = [];
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * #286 stage 2 — the provisional lines on screen: the live stream's own top-level `provisional` (never in `GET`,
 * `?since=`, the turn's note, the `meeting_transcript` tool or the translation's input), sent again under the same id
 * when only they change, masked with the held words as one text (Q6), a registration reading a meeting showing only
 * provisional lines again at once; and the whole flow with translation on — provisional, replaced by the confirmed
 * line, that line translated — without a word of the provisional lines reaching the model. The worker is a fake (no
 * process, no model), the runner scripted, the runtime the FakeRuntime; synthetic values only.
 */

type App = Awaited<ReturnType<typeof start>>;
type Ev = { event: string; id?: number; data: unknown };
const RATE = 16_000;

/** Speech-like PCM: 200 ms bursts of a 300 Hz tone, 100 ms of silence. */
function speech(ms: number, amp = 3000): Buffer {
  const n = Math.round((ms * RATE) / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const k = i % 4800;
    b.writeInt16LE(k < 3200 ? Math.round(amp * Math.sin((2 * Math.PI * 300 * i) / RATE)) : 0, i * 2);
  }
  return b;
}

/** The provisional worker, scripted: every call answers `next()`'s lines (one segment each) — never a process. */
function fakeLive() {
  const st = {
    next: (): string[] => ["잠정"],
    calls: 0,
    langs: [] as (string | null)[],
    /** Every call fails (its budget passed) while set. */
    fail: false,
  };
  const factory: LiveWorkerFactory = ({ gen }) => {
    let up = false;
    return {
      gen,
      async start() {
        up = true;
        return true;
      },
      async request(_wav: string, language: string | null): Promise<LiveAnswer> {
        st.calls++;
        st.langs.push(language);
        if (st.fail) {
          up = false;
          return { ok: false, code: "timeout" };
        }
        const lines = st.next();
        return {
          ok: true,
          secs: 0.1,
          segments: lines.map((text, i) => ({ start: i * 0.5, end: i * 0.5 + 0.4, text })),
        };
      },
      async stop() {
        up = false;
        return "exited" as const;
      },
      exited: async () => undefined,
      alive: () => up,
    };
  };
  return { st, factory };
}

function register(value: string) {
  knownSecrets.add(value);
  closers.push(() => knownSecrets.remove(value));
}

/** A page following the meeting: the events as they come (a real HTTP connection). */
async function follow(t: App, id: string, o: { wait?: boolean } = {}) {
  if (!t.app.server.listening) await t.app.listen({ host: "127.0.0.1", port: 0 });
  const port = (t.app.server.address() as AddressInfo).port;
  const events: Ev[] = [];
  let raw = "";
  const req = http.get({
    host: "127.0.0.1",
    port,
    path: `/api/meetings/${id}/events`,
    headers: { host: `localhost:${port}`, cookie: t.f.cookies.owner },
  });
  let status = 0;
  let closed = false;
  req.on("error", () => (closed = true));
  req.on("response", (res) => {
    status = res.statusCode!;
    res.on("close", () => (closed = true));
    res.setEncoding("utf8");
    let buf = "";
    res.on("data", (chunk: string) => {
      raw += chunk;
      buf += chunk;
      for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev: Partial<Ev> = {};
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) ev.event = line.slice(7);
          else if (line.startsWith("id: ")) ev.id = Number(line.slice(4));
          else if (line.startsWith("data: ")) ev.data = JSON.parse(line.slice(6));
        }
        if (ev.event) events.push(ev as Ev);
      }
    });
  });
  closers.push(() => req.destroy());
  await vi.waitFor(() => expect(status).toBe(200));
  const meetings = () => events.filter((e) => e.event === "meeting");
  if (o.wait !== false) await vi.waitFor(() => expect(meetings().length).toBeGreaterThan(0));
  return {
    meetings,
    last: () => meetings().at(-1)!,
    /** Everything this page received, as it came. */
    raw: () => raw,
    closed: () => closed,
  };
}

async function setup(
  o: {
    script?: Script;
    runtime?: FakeRuntime;
    translation?: boolean;
    recheckMs?: number;
    limits?: Partial<MeetingLimits>;
  } = {},
) {
  const live = fakeLive();
  const t = await start({
    liveWorker: live.factory,
    ...(o.limits ? { limits: o.limits } : {}),
    ...(o.script ? { script: o.script } : {}),
    ...(o.runtime ? { runtime: o.runtime } : {}),
    ...(o.translation ? { translation: { backoffMs: 0 } } : {}),
    ...(o.recheckMs ? { recheckMs: o.recheckMs } : {}),
  });
  const svc = t.app.meetings!;
  /** `secs` seconds of speech of piece `seq` from second `from`, one-second frames, the clock a second on each. */
  const speak = async (m: CreateMeetingResponse, seq: number, from: number, secs: number) => {
    for (let k = 0; k < secs; k++) {
      t.clock.t += 1000;
      const sample = (from + k) * RATE;
      const r = await t.app.inject({
        method: "PUT",
        url: `/api/meetings/${m.conversation.id}/live`,
        headers: {
          ...WRITE,
          cookie: t.f.cookies.owner,
          "content-type": "application/octet-stream",
          [MEETING_SESSION_HEADER]: m.recorderSession,
          [MEETING_LIVE_SEQ_HEADER]: String(seq),
          [MEETING_LIVE_SAMPLE_HEADER]: String(sample),
          [MEETING_LIVE_AT_HEADER]: String((seq - 1) * 30 * RATE + sample),
        },
        payload: speech(1000),
      });
      expect(r.statusCode, r.body).toBe(200);
    }
  };
  /** One provisional tick, and its step to its end. */
  const tick = async () => {
    svc.liveTick();
    await svc.idle();
  };
  return { ...t, svc, live, speak, tick };
}

const provisionalOf = (e: Ev) => (e.data as MeetingStreamEvent).provisional;

describe("#286 stage 2: the provisional lines in the live stream", () => {
  it("the stream's own field: sent again under the same id when only it changes; never in GET, `?since=` or the view; replaced by the confirmed commit", async () => {
    const t = await setup();
    const m = await t.create();
    const id = m.conversation.id;
    const s = await follow(t, id);
    expect(provisionalOf(s.last())).toBeNull();
    const firstId = s.last().id;
    await t.speak(m, 1, 0, 4);
    t.live.st.next = () => ["잠정고유문구A"];
    await t.tick(); // the worker's start
    await t.tick(); // a call
    await vi.waitFor(() => expect(provisionalOf(s.last())).toEqual({ text: "잠정고유문구A" }));
    // Only the provisional lines changed: the same id (the transcript's version did not move).
    expect(s.last().id).toBe(firstId);
    const before = s.meetings().length;
    await t.speak(m, 1, 4, 1);
    t.live.st.next = () => ["잠정고유문구B"];
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())).toEqual({ text: "잠정고유문구B" }));
    expect(s.meetings().length).toBe(before + 1);
    expect(s.last().id).toBe(firstId);
    // The plain reads never carry them (nor does anything but this stream).
    for (const url of [
      `/api/meetings/${id}`,
      `/api/meetings/${id}/transcript`,
      `/api/meetings/${id}/transcript?since=0`,
    ]) {
      const r = await t.api(t.f.cookies.owner, "GET", url);
      expect(r.statusCode).toBe(200);
      expect(r.body).not.toContain("잠정고유문구");
      expect(r.json()).not.toHaveProperty("provisional");
    }
    // The confirmed piece 1 comes: its provisional lines go (RT1); the confirmed words are shown.
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    await vi.waitFor(() => expect(provisionalOf(s.last())).toBeNull());
    expect(JSON.stringify(s.last().data)).toContain("말5");
    expect(JSON.stringify(s.last().data)).not.toContain("잠정고유문구");
  });

  it("Q6: masked with the held words as one text — a value across the held words and a line, inside a line, across two lines", async () => {
    const VALUE = "QX7SECRETVALUE286";
    register(VALUE);
    register("LILAC ORCHID286");
    // Piece 1's words end with the value's first part (all of them still held — fewer than 128 characters).
    const t = await setup({ script: { texts: { 5: "앞 문장 끝말 QX7SECRET" } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    const s = await follow(t, id);
    await t.speak(m, 2, 0, 4);
    t.live.st.next = () => ["VALUE286 이어서"];
    await t.tick();
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())?.text).toBeTruthy());
    // Found whole across the held words and the text: one placeholder where it begins, nothing of it after.
    const shown = s.last().data as MeetingStreamEvent;
    expect(shown.provisional!.text).toBe(" 이어서");
    expect(JSON.stringify(shown.transcript.liveTail)).toContain("[숨김]");
    // Inside one line, and across two.
    await t.speak(m, 2, 4, 1);
    t.live.st.next = () => ["다시 QX7SECRETVALUE286 끝"];
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())?.text).toBe("다시 [숨김] 끝"));
    // Across two lines, as the page shows them (joined by `MEETING_PROVISIONAL_JOIN` — replan 3, RT8).
    await t.speak(m, 2, 5, 1);
    t.live.st.next = () => ["둘로 LILAC", "ORCHID286 나뉨"];
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())?.text).toBe("둘로 [숨김] 나뉨"));
    // Nothing of the values ever reached the page — not their parts either.
    for (const part of [VALUE, "QX7SECRET", "VALUE286", "LILAC", "ORCHID286"])
      expect(s.raw()).not.toContain(part);
  });

  it("a value registered while a meeting shows only provisional lines (no held words): its stream reads again at once", async () => {
    // The stream's own re-read far away: only the registration's notice can bring the masked line.
    const t = await setup({ recheckMs: 600_000 });
    const m = await t.create();
    const s = await follow(t, m.conversation.id);
    await t.speak(m, 1, 0, 4);
    t.live.st.next = () => ["잠정 NEWSECRET286XQ 말"];
    await t.tick();
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())?.text).toBe("잠정 NEWSECRET286XQ 말"));
    register("NEWSECRET286XQ");
    await vi.waitFor(() => expect(provisionalOf(s.last())?.text).toMatch(/^잠정 \[숨김\] 말$/), {
      timeout: 2000,
    });
  });

  it("what the model reads never holds them: the turn's note, the `meeting_transcript` tool, the original snapshot", async () => {
    const t = await setup();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    await t.speak(m, 2, 0, 4);
    t.live.st.next = () => ["모델금지잠정문구"];
    await t.tick();
    await t.tick();
    expect(t.svc.snapshot(id, { provisional: true })?.provisional).toEqual({ text: "모델금지잠정문구" });
    const reader = { userId: t.f.users.owner.id, conversationId: id };
    const note = t.svc.turnNote(reader);
    expect(note).toContain("말5");
    expect(note).not.toContain("모델금지잠정문구");
    const tool = t.svc.readTool(reader, {});
    expect(JSON.stringify(tool)).toContain("말5");
    expect(JSON.stringify(tool)).not.toContain("모델금지잠정문구");
    // `original` (the model's reads) never carries them, even asked for.
    const original = t.svc.snapshot(id, { original: true, provisional: true })!;
    expect(original).not.toHaveProperty("provisional");
    expect(JSON.stringify(original)).not.toContain("모델금지잠정문구");
    expect(t.log.join("")).not.toContain("모델금지잠정문구");
  });
});

describe("#286 with #287's source language", () => {
  it("the provisional calls use the meeting's source language (auto: detected — null); an English line is shown in an English meeting", async () => {
    for (const [sourceLang, language] of [
      ["ko", "ko"],
      ["en", "en"],
      ["auto", null],
    ] as const) {
      const t = await setup();
      const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", { sourceLang });
      expect(r.statusCode, r.body).toBe(201);
      const m = r.json<CreateMeetingResponse>();
      await t.speak(m, 1, 0, 4);
      t.live.st.next = () => ["Let us begin the review"];
      await t.tick();
      await t.tick();
      expect(t.live.st.langs).toEqual([language]);
      expect(t.svc.snapshot(m.conversation.id, { provisional: true })?.provisional).toEqual({
        text: "Let us begin the review",
      });
      while (closers.length) await closers.pop()!();
    }
  });
});

const MODELS: ModelCapability[] = [
  { id: "fake-large", label: "Fake Large", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  {
    id: MEETING_TRANSLATION_MODEL,
    label: "Haiku 5.5",
    efforts: ["low", "medium", "high"],
    defaultEffort: "low",
  },
];
const isTranslation = (text: string) => typedText(text).trim().startsWith("<meeting_translation>");

describe("#286 stage 2 with translation (#287)", () => {
  it("one stream: provisional changed under the same id → replaced by the confirmed line → that line translated; the provisional words never reach a translation, the note or the tool", async () => {
    const rt = new FakeRuntime({
      runTools: true,
      models: MODELS,
      script: (input, memory) => defaultScript(input, memory),
    });
    // Two long lines (past the 128 held characters): the first is stored, so it is translated.
    const first = `첫째확정 ${"가".repeat(140)}`;
    const second = `둘째확정 ${"나".repeat(140)}`;
    const t = await setup({ runtime: rt, translation: true, script: { texts: { 100: first, 101: second } } });
    const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", { targetLang: "en" });
    expect(r.statusCode, r.body).toBe(201);
    const m = r.json<CreateMeetingResponse>();
    const id = m.conversation.id;
    const s = await follow(t, id);
    const firstId = s.last().id;
    // Provisional, then changed — the same id.
    await t.speak(m, 1, 0, 4);
    t.live.st.next = () => ["번역금지잠정1"];
    await t.tick();
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())).toEqual({ text: "번역금지잠정1" }));
    await t.speak(m, 1, 4, 1);
    t.live.st.next = () => ["번역금지잠정2"];
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())).toEqual({ text: "번역금지잠정2" }));
    expect(s.last().id).toBe(firstId);
    // The confirmed piece: the provisional lines go, the confirmed ones come, and the first is translated.
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    // Piece 2 brings piece 1's tail (its second line): the first line's words are all stored, so it is translated.
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    await t.svc.translationIdle();
    await vi.waitFor(() => {
      const ev = s.last().data as MeetingStreamEvent;
      expect(ev.provisional).toBeNull();
      const line = meetingLines(ev.transcript).find(
        (l) => l.kind === "speech" && l.text.startsWith("첫째확정"),
      );
      expect(line && line.kind === "speech" && line.translation).toMatchObject({
        text: expect.stringContaining("[en] 첫째확정"),
      });
    });
    const turns = rt.turnLog.filter((x) => isTranslation(x.input));
    expect(turns.length).toBeGreaterThan(0);
    expect(turns.some((x) => x.input.includes("첫째확정"))).toBe(true);
    for (const x of rt.turnLog) expect(x.input).not.toContain("번역금지잠정");
    const reader = { userId: t.f.users.owner.id, conversationId: id };
    expect(t.svc.turnNote(reader)).not.toContain("번역금지잠정");
    expect(JSON.stringify(t.svc.readTool(reader, {}))).not.toContain("번역금지잠정");
    expect(JSON.stringify(await t.transcript(id))).not.toContain("번역금지잠정");
    // The translations stored are the confirmed lines' only.
    const stored = t.db.$client
      .prepare("select text from meeting_translations where meeting_id = ?")
      .all(id) as {
      text: string | null;
    }[];
    expect(stored.length).toBeGreaterThan(0);
    expect(JSON.stringify(stored)).not.toContain("번역금지잠정");
  });
});

describe("#286 stage 2 (Q7): a stream whose writes are refused", () => {
  it('only "read again" is kept — nothing read or queued meanwhile; its drain sends the state of that moment once', async () => {
    const t = await setup();
    const m = await t.create();
    const s = await follow(t, m.conversation.id);
    await t.speak(m, 1, 0, 4);
    t.live.st.next = () => ["막힘전"];
    await t.tick();
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())).toEqual({ text: "막힘전" }));
    expect(sseCtl.drains).toHaveLength(1);
    const reads = vi.spyOn(t.svc, "snapshot");
    const sent = s.meetings().length;
    sseCtl.block = true;
    // Two changes while it is blocked: neither read nor sent.
    for (const line of ["막힘중1", "막힘중2"]) {
      await t.speak(m, 1, 3 + Number(line.at(-1)), 1);
      t.live.st.next = () => [line];
      await t.tick();
      await new Promise((r) => setTimeout(r, 120));
    }
    expect(reads).not.toHaveBeenCalled();
    expect(s.meetings().length).toBe(sent);
    // The drain: the reader checked again, the state then read once — the latest lines only.
    sseCtl.block = false;
    sseCtl.drains[0]!();
    await vi.waitFor(() => expect(s.meetings().length).toBe(sent + 1));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(provisionalOf(s.last())).toEqual({ text: "막힘중2" });
    expect(s.raw()).not.toContain("막힘중1");
  });

  it("a reader refused by the time of the drain: closed, nothing more sent", async () => {
    const t = await setup();
    const m = await t.create();
    const s = await follow(t, m.conversation.id);
    const sent = s.meetings().length;
    sseCtl.block = true;
    await t.speak(m, 1, 0, 4);
    t.live.st.next = () => ["거절뒤"];
    await t.tick();
    await t.tick();
    await new Promise((r) => setTimeout(r, 120));
    vi.spyOn(t.svc, "readableBy").mockReturnValue(false);
    sseCtl.block = false;
    sseCtl.drains[0]!();
    await vi.waitFor(() => expect(s.closed()).toBe(true));
    expect(s.meetings().length).toBe(sent);
    expect(s.raw()).not.toContain("거절뒤");
  });
});

describe("PR #293 r10", () => {
  it("P1: a value split between two lines is masked as they are shown (joined by a space) — the rendered list never holds it", async () => {
    register("violet tulip");
    register("amber-fox 77");
    const t = await setup();
    const m = await t.create();
    const s = await follow(t, m.conversation.id);
    await t.speak(m, 1, 0, 4);
    t.live.st.next = () => ["violet", "tulip"];
    await t.tick();
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())?.text).toBe("[숨김]"));
    let text = shownText(s.last().data as MeetingStreamEvent);
    expect(text).toContain("받아쓰는 중…");
    expect(text).toContain("[숨김]");
    for (const part of ["violet", "tulip"]) expect(text).not.toContain(part);
    // Words around it stay; a value with its own space split at it, in three lines.
    await t.speak(m, 1, 4, 1);
    t.live.st.next = () => ["회의 시작 amber-fox", "77", "다음 안건"];
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())?.text).toBe("회의 시작 [숨김] 다음 안건"));
    text = shownText(s.last().data as MeetingStreamEvent);
    expect(text).toContain("회의 시작 [숨김]");
    expect(text).toContain("다음 안건");
    expect(text).not.toContain("amber-fox");
    expect(text).not.toMatch(/\b77\b/);
    expect(s.raw()).not.toContain("amber-fox");
    expect(s.raw()).not.toContain("violet");
  });

  it("P2: the voice permission taken back — the next snapshot has no provisional line (before any tick); the confirmed words stay", async () => {
    const t = await setup();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    await t.speak(m, 2, 0, 4);
    t.live.st.next = () => ["회수전잠정"];
    await t.tick();
    await t.tick();
    expect(t.svc.snapshot(id, { provisional: true })?.provisional).toEqual({ text: "회수전잠정" });
    const r = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/skills`, {
      skills: ["python-scratchpad"],
    });
    expect(r.statusCode, r.body).toBe(200);
    // No tick yet: the lines are still in memory, but never in what is read now.
    const snap = t.svc.snapshot(id, { provisional: true })!;
    expect(snap.provisional).toBeNull();
    expect(JSON.stringify(snap)).not.toContain("회수전잠정");
    expect(JSON.stringify(snap.transcript)).toContain("말5");
  });

  it("P3: lines off after failures in a row — the stream says so (`off`), with no line; the recording goes on", async () => {
    const t = await setup({ limits: { pieceSeconds: 600 } });
    const m = await t.create();
    const s = await follow(t, m.conversation.id);
    t.live.st.fail = true;
    let from = 0;
    // Each try after its backoff (2 → 4 → 8 → 16 s).
    for (const wait of [0, 2001, 4001, 8001, 16_001]) {
      t.clock.t += wait;
      await t.speak(m, 1, from, 2);
      from += 2;
      await t.tick();
      await t.tick();
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(t.log.join("")).toContain("meeting.live_off");
    await vi.waitFor(() => expect(provisionalOf(s.last())).toEqual({ text: "", off: true }));
    expect(shownText(s.last().data as MeetingStreamEvent)).toContain(
      "실시간 표시가 멈췄어요. 녹음과 받아쓰기는 계속돼요.",
    );
    expect((s.last().data as MeetingStreamEvent).view.status).toBe("recording");
    // Over: nothing of it.
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${m.conversation.id}/stop`, { reason: "user" });
    expect(t.svc.snapshot(m.conversation.id, { provisional: true })?.provisional).toBeNull();
  });

  it("P3: a stream whose very first write is refused reads nothing until its drain — then the reader is checked and the first state sent", async () => {
    const t = await setup();
    const m = await t.create();
    const reads = vi.spyOn(t.svc, "snapshot");
    const checks = vi.spyOn(t.svc, "readableBy");
    sseCtl.block = true;
    const s = await follow(t, m.conversation.id, { wait: false });
    await new Promise((r) => setTimeout(r, 150));
    expect(s.meetings()).toHaveLength(0);
    expect(reads).not.toHaveBeenCalled();
    sseCtl.block = false;
    const before = checks.mock.calls.length;
    sseCtl.drains.at(-1)!();
    await vi.waitFor(() => expect(s.meetings()).toHaveLength(1));
    expect(checks.mock.calls.length).toBeGreaterThan(before);
    expect(reads).toHaveBeenCalledTimes(1);
  });
});

describe("replan 3 (RT8): the shown text is the masked text — every case of the 10th–13th reviews", () => {
  /** One answer's lines; the snapshot and the page's text (the provisional text `pre-wrap`, as a browser shows it). */
  async function shown(lines: string[], o: { values: string[]; held?: string }) {
    for (const v of o.values) register(v);
    const t = await setup(o.held ? { script: { texts: { 5: o.held } } } : {});
    const m = await t.create();
    if (o.held) {
      await t.upload(m, 1, piece(SPEECH(5)));
      await t.idle();
    }
    const s = await follow(t, m.conversation.id);
    await t.speak(m, o.held ? 2 : 1, 0, 4);
    t.live.st.next = () => lines;
    await t.tick();
    await t.tick();
    await vi.waitFor(() => expect(provisionalOf(s.last())?.text).toBeTruthy());
    const ev = t.svc.snapshot(m.conversation.id, { provisional: true })!;
    const result = { ev, text: shownText(ev), raw: () => s.raw() };
    while (closers.length) await closers.pop()!();
    return result;
  }
  /**
   * No part of a masked value in what is shown: the event's words — its transcript and provisional lines, where a
   * value said can be — and the page's text. Not the whole event (#312): its `view` holds the conversation's random
   * id, which can hold "233" by chance, and only ids, the clock's numbers and codes besides.
   */
  const none = (r: { ev: MeetingStreamEvent; text: string }, parts: string[]) => {
    const json = JSON.stringify({ transcript: r.ev.transcript, provisional: r.ev.provisional });
    for (const part of parts) {
      expect(json, part).not.toContain(part);
      expect(r.text, part).not.toContain(part);
    }
  };

  it("a space between two lines (10th): the value as it is seen", async () => {
    const r = await shown(["violet", "tulip"], { values: ["violet tulip"] });
    expect(r.ev.provisional).toEqual({ text: "[숨김]" });
    none(r, ["violet", "tulip"]);
  });

  it("runs of spaces inside a line (11th): the page shows them as they are (`pre-wrap`) — the value as said is masked, the rest kept", async () => {
    const said = "앞말  violet tulip  garden\t끝";
    const r = await shown([said, "다음\u3000\u3000줄"], { values: ["violet tulip  garden"] });
    expect(r.ev.provisional).toEqual({ text: "앞말  [숨김]\t끝 다음\u3000\u3000줄" });
    expect(r.text).toContain("받아쓰는 중… 앞말  [숨김]\t끝 다음\u3000\u3000줄");
    none(r, ["violet", "tulip", "garden"]);
    // A run the value does not have: not that value — shown as it was said, a browser folding none of it.
    const other = await shown(["violet  tulip garden"], { values: ["violet tulip garden"] });
    expect(other.ev.provisional).toEqual({ text: "violet  tulip garden" });
    expect(other.text).toContain("violet  tulip garden");
    expect(other.text).not.toContain("violet tulip garden");
  });

  it("runs of spaces inside the value (12th: a JSON credential), in one line", async () => {
    const VALUE = '{"user": "ana",  "key": "s3cr3tVAL9"}';
    const r = await shown([`설정은 ${VALUE} 입니다`], { values: [VALUE] });
    expect(r.ev.provisional).toEqual({ text: "설정은 [숨김] 입니다" });
    none(r, ["s3cr3tVAL9", '"ana"']);
  });

  it("the value across two lines, its runs of spaces kept (13th): `[21,  34,` / `55, 89, 144, 233]`", async () => {
    const VALUE = "[21,  34, 55, 89, 144, 233]";
    const r = await shown(["[21,  34,", "55, 89, 144, 233]"], { values: [VALUE] });
    expect(r.ev.provisional).toEqual({ text: "[숨김]" });
    none(r, ["21,", "34,", "55, 89", "233"]);
  });

  it("#312: the value's digits in the conversation's id are no leak — the value in the words still is", async () => {
    const VALUE = "[21,  34, 55, 89, 144, 233]";
    const r = await shown(["[21,  34,", "55, 89, 144, 233]"], { values: [VALUE] });
    const ev = { ...r.ev, view: { ...r.ev.view, conversationId: "00000000-0000-4000-8000-000000000233" } };
    none({ ev, text: r.text }, ["21,", "34,", "55, 89", "233"]);
    // The same value's end in a line shown, or in the held words: found.
    const provisional = { ...ev, provisional: { text: "55, 89, 144, 233]" } };
    expect(() => none({ ev: provisional, text: r.text }, ["233"])).toThrow();
    const tail = {
      ...ev,
      transcript: { ...ev.transcript, liveTail: [{ seq: 1, index: 0, text: "144, 233]" }] },
    };
    expect(() => none({ ev: tail, text: r.text }, ["233"])).toThrow();
  });

  it("the held words and the text (13th): the value's start held, the rest provisional with its runs of spaces", async () => {
    const VALUE = '{"key":[21,  34, 55, 89, 144, 233]}';
    const r = await shown(["[21,  34, 55, 89, 144, 233]} 다음"], { values: [VALUE], held: '앞말 {"key":' });
    expect(r.ev.provisional).toEqual({ text: " 다음" });
    expect(JSON.stringify(r.ev.transcript.liveTail)).toContain("[숨김]");
    none(r, ['"key"', "21,", "55, 89", "233"]);
  });

  it("13th P3: nothing is cut before masking — a long line keeps its last words (its limit is the shown text's)", async () => {
    const long = `${"문장  ".repeat(500)}마지막`;
    const r = await shown([long], { values: [] });
    // 3,003 characters as said: cut to the limit from its start — its last words, "마지막", stay.
    expect(r.ev.provisional!.text).toBe(long.slice(-2000));
    expect(r.ev.provisional!.text.endsWith("마지막")).toBe(true);
    // Past the limit (2,000): its newest words kept.
    const longer = `${"가".repeat(2500)}끝말`;
    const cut = await shown([longer], { values: [] });
    expect(cut.ev.provisional!.text).toHaveLength(2000);
    expect(cut.ev.provisional!.text.endsWith("끝말")).toBe(true);
  });
});

describe("PR #293 r14", () => {
  it("P1: the panel never mixes a read of its own with an earlier snapshot's provisional text — '받아쓰기 펼치기' then the read (translated or not)", async () => {
    for (const translated of [true, false]) {
      register("[743629]");
      const rt = new FakeRuntime({
        runTools: true,
        models: MODELS,
        script: (i, mem) => defaultScript(i, mem),
      });
      const t = await setup({ runtime: rt, translation: true, script: { texts: { 5: "앞말 [743629" } } });
      const r = await t.api(
        t.f.cookies.owner,
        "POST",
        "/api/meetings",
        translated ? { targetLang: "en" } : {},
      );
      expect(r.statusCode, r.body).toBe(201);
      const m = r.json<CreateMeetingResponse>();
      const id = m.conversation.id;
      await t.upload(m, 1, piece(SPEECH(5)));
      await t.idle();
      const s = await follow(t, id);
      await t.speak(m, 2, 0, 4);
      t.live.st.next = () => ["] 다음"];
      await t.tick();
      await t.tick();
      await vi.waitFor(() => expect(provisionalOf(s.last())).toEqual({ text: " 다음" }));
      const ev = s.last().data as MeetingStreamEvent;
      const stream = { p: ev.provisional!, transcript: ev.transcript };
      // The stream's own snapshot: the held words and the text masked together.
      const live = panelText(ev.view, ev.transcript, stream);
      expect(live).toContain("앞말 [숨김]");
      expect(live).toContain("받아쓰는 중…  다음");
      expect(live).not.toContain("743629");
      // 받아쓰기 펼치기 (a translated meeting reads the transcript itself), the read adopted: never the earlier
      // snapshot's text beside it — and the read itself masks the held words as the stream does.
      const read = await t.transcript(id);
      expect(JSON.stringify(read)).not.toContain("743629");
      const after = panelText(ev.view, read, stream);
      expect(after, String(translated)).not.toContain("743629");
      // A read that differs from the snapshot (a newer state): its provisional text is not shown with it.
      const changed = { ...read, liveTail: (read.liveTail ?? []).map((l) => ({ ...l, text: `${l.text}!` })) };
      const mixed = panelText(ev.view, changed, stream);
      expect(mixed).not.toContain("받아쓰는 중…");
      expect(mixed).not.toContain("743629");
      while (closers.length) await closers.pop()!();
    }
  });

  it("P3: the 2,000-character cut never falls inside a placeholder — the whole placeholder goes", () => {
    const P = "[숨김]";
    const tail = "a".repeat(1997);
    for (const lead of ["", "x", "xy"]) {
      const text = `${lead}${P} ${tail}`;
      const cut = cutShown(text);
      expect(cut.length).toBeLessThanOrEqual(2000);
      expect(cut.startsWith(" ") || cut.startsWith(P)).toBe(true);
      expect(cut).not.toMatch(/^[숨김\]]/);
      expect(cut.endsWith(tail)).toBe(true);
    }
    // Exactly at a placeholder's start: kept whole.
    const whole = `${"b".repeat(5)}${P}${"c".repeat(2000 - P.length)}`;
    expect(cutShown(whole)).toBe(`${P}${"c".repeat(2000 - P.length)}`);
    expect(cutShown("짧은 글")).toBe("짧은 글");
  });
});
