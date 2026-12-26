import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_HEADER, CSRF_HEADER, DICTATION_CODES, DICTATION_LIMITS } from "@agentlee/shared";
import { dictatedText } from "../src/audio/dictation.js";
import { workFolders, type AudioRunner, type Segment } from "../src/audio/runner.js";
import { openDb, runMigrations } from "../src/db/client.js";
import { RATE, wavOf } from "../src/meetings/pcm.js";
import { isDictationCode } from "../src/observability/policy.js";
import { knownSecrets } from "../src/secrets/known.js";
import { storagePaths } from "../src/storage/paths.js";
import {
  AVAILABLE,
  closers,
  LOCAL,
  piece,
  scripted,
  SPEECH,
  start,
  tmp,
  WEBM_HEAD,
  WRITE,
} from "./helpers/meeting-app.js";
import { cat, mix, noise, s16, silence, syllables } from "./helpers/synthetic-sound.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  vi.unstubAllGlobals();
  while (closers.length) await closers.pop()!();
});

/**
 * Speech into the composer (#477), the server's side: `POST /api/dictation` with a scripted runner — no ffmpeg, no
 * model, no network. A recording is a WebM header and raw PCM, which the scripted "ffmpeg" hands back as the WAV.
 */

const SPOKEN = s16(mix(syllables(2000, -25), noise(2000, -70)));
const webm = (pcm: Buffer = SPOKEN) => Buffer.concat([WEBM_HEAD, pcm]);
const said = (...texts: string[]): Segment[] => texts.map((text, i) => ({ start: i, end: i + 1, text }));

/** A gate: `at` resolves when a step came to it, `open()` lets the step go on. */
function gate() {
  let open!: () => void;
  let came!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const at = new Promise<void>((r) => (came = r));
  return { at, open, wait: () => (came(), opened) };
}

type Step = "convert" | "transcribe";
/**
 * The scripted programs. `hold`: that step waits at a gate — whatever its signal says, as a program that takes its time
 * to die — and then answers as a killed one if it was stopped. `throws`: that step throws.
 */
function programs(
  o: { words?: Segment[] | "fail"; hold?: { step: Step; gate: ReturnType<typeof gate> }; throws?: Step } = {},
) {
  const calls = {
    convert: 0,
    transcribe: 0,
    chunks: 0,
    stopped: 0,
    modes: [] as number[],
    languages: [] as unknown[],
  };
  const step = async (name: Step, signal?: AbortSignal) => {
    if (o.throws === name) throw new Error("비밀스러운 사정");
    if (o.hold?.step === name) await o.hold.gate.wait();
    if (!signal?.aborted) return false;
    calls.stopped++;
    return true;
  };
  const runner: AudioRunner = {
    async convert(job, signal) {
      calls.convert++;
      calls.modes.push(fs.statSync(job.input).mode & 0o777);
      const max = (job.maxSeconds ?? Infinity) * RATE * 2;
      const pcm = fs.readFileSync(job.input).subarray(WEBM_HEAD.length).subarray(0, max);
      if (await step("convert", signal)) return { ok: false, code: "audio_failed" };
      const { out } = workFolders(job.workdir);
      fs.mkdirSync(out, { recursive: true });
      const wav = path.join(out, "audio.wav");
      fs.writeFileSync(wav, wavOf(pcm));
      return { ok: true, wav, seconds: pcm.length / (RATE * 2) };
    },
    async transcribe(job, signal) {
      calls.transcribe++;
      calls.languages.push(job.language);
      if (await step("transcribe", signal)) return { ok: false, code: "audio_failed" };
      if (o.words === "fail") return { ok: false, code: "audio_failed" };
      return { ok: true, segments: o.words ?? said("내일 날씨를", " 알려 줘") };
    },
    async diarize() {
      throw new Error("no speakers here");
    },
    async chunks() {
      calls.chunks++;
      throw new Error("no pieces here");
    },
  };
  return { runner, calls };
}

type StartOpts = NonNullable<Parameters<typeof start>[0]>;
type DictationOpts = NonNullable<NonNullable<StartOpts["app"]>["dictation"]>;

async function app(p: ReturnType<typeof programs>, o: DictationOpts = {}, more: StartOpts = {}) {
  // Asked right before the slot is taken, in the same turn: how many requests have come that far.
  let asked = 0;
  const t = await start({
    ...more,
    app: {
      ...more.app,
      dictation: { runner: p.runner, state: AVAILABLE, freeBytes: () => (asked++, 100 * 1024 ** 3), ...o },
    },
  });
  const scratch = path.join(t.dataDir, "audio-scratch");
  const post = (body: Buffer = webm(), headers: Record<string, string> = {}, cookie = t.f.cookies.owner) =>
    t.app.inject({
      method: "POST",
      url: "/api/dictation",
      headers: { ...WRITE, cookie, "content-type": "audio/webm", ...headers },
      payload: body,
    });
  const access = async (cookie = t.f.cookies.owner) =>
    (await t.app.inject({ url: "/api/dictation", headers: { ...LOCAL, cookie } })).json<unknown>();
  /** A real connection: `length` bytes promised, `part` sent (the rest stays on its way until `rest`). */
  const wire = async (length: number, part?: Buffer) => {
    if (!t.app.server.listening) await t.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = t.app.server.address() as AddressInfo;
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: "/api/dictation",
      headers: {
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
        [CSRF_HEADER]: "1",
        cookie: t.f.cookies.owner,
        "content-type": "audio/webm",
        "content-length": length,
      },
    });
    const answer = new Promise<{ status: number; body: string } | "cut">((resolve) => {
      req.on("error", () => resolve("cut"));
      req.on("response", (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
        res.on("error", () => resolve("cut"));
      });
    });
    closers.push(() => void req.destroy());
    req.flushHeaders();
    if (part) req.write(part);
    return { answer, rest: (b: Buffer) => req.end(b), cut: () => req.destroy() };
  };
  const folders = () => (fs.existsSync(scratch) ? fs.readdirSync(scratch) : []);
  const came = (n: number) => vi.waitFor(() => expect(asked).toBeGreaterThanOrEqual(n));
  const log = () => t.log.join("");
  const codes = () =>
    log()
      .split("\n")
      .filter((l) => l.includes('"dictation.finished"'))
      .map((l) => (JSON.parse(l) as { dictationCode: string }).dictationCode);
  return { ...t, scratch, post, access, wire, folders, came, log, codes, calls: p.calls };
}

const answerOf = (r: { statusCode: number; json: () => unknown }) => [r.statusCode, r.json()];
const refusal = (status: number, error: string) => [status, { error }];
const WORDS = [200, { text: "내일 날씨를 알려 줘" }];
/** The slot is free and nothing is left: the next request is worked on. */
async function usable(t: Awaited<ReturnType<typeof app>>) {
  expect(t.folders()).toEqual([]);
  expect(answerOf(await t.post())).toEqual(WORDS);
  expect(t.folders()).toEqual([]);
}
const takeStrangers = async (t: Awaited<ReturnType<typeof app>>, who: "stranger" | "owner" = "stranger") => {
  const r = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users[who].id}/skills`, {
    skills: ["python-scratchpad"],
  });
  expect(r.statusCode, r.body).toBe(200);
};

describe("a recording into words (#477)", () => {
  it("the words come back in the same answer, in Korean, from a private copy that is gone", async () => {
    const t = await app(programs());
    expect(await t.access()).toEqual({ available: true });
    const r = await t.post();
    expect(answerOf(r)).toEqual(WORDS);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(t.calls).toMatchObject({ convert: 1, transcribe: 1, modes: [0o600], languages: ["ko"] });
    expect(t.folders()).toEqual([]);
  });

  it("not a WebM, too large, not installed, no room: refused, and nothing is left", async () => {
    const t = await app(programs());
    expect(answerOf(await t.post(Buffer.from("RIFF not a recording")))).toEqual(
      refusal(415, "dictation_type"),
    );
    expect(answerOf(await t.post(Buffer.alloc(0)))).toEqual(refusal(415, "dictation_type"));
    const big = Buffer.concat([WEBM_HEAD, Buffer.alloc(DICTATION_LIMITS.bodyBytes)]);
    expect(answerOf(await t.post(big))).toEqual(refusal(413, "dictation_too_large"));
    expect(t.calls.convert).toBe(0);
    await usable(t);
    const none = await app(programs(), { state: () => ({ state: "not_installed", reason: "x" }) });
    expect(await none.access()).toEqual({ available: false });
    expect(answerOf(await none.post())).toEqual(refusal(503, "dictation_unavailable"));
    const full = await app(programs(), { freeBytes: () => 1024 });
    expect(answerOf(await full.post())).toEqual(refusal(503, "dictation_unavailable"));
    expect([none.calls.convert, full.calls.convert]).toEqual([0, 0]);
  });

  it("T11: nothing is stored — the same rows in every table — and neither a word nor the sound is logged", async () => {
    // A recording that can be told by its bytes, in whatever form they would be written out.
    const MARK = "SOUND-MARK-477-heron";
    const marked = Buffer.concat([SPOKEN, Buffer.from(MARK)]);
    const forms = (b: Buffer) => {
      const list = [...b];
      const hex = b.toString("hex");
      const base64 = [0, 1, 2].map((n) => {
        // Behind n other bytes, without the characters it would share with its neighbours.
        const whole = Buffer.concat([Buffer.alloc(n), b])
          .toString("base64")
          .replace(/=+$/, "");
        return whole.slice(n && n + 1, -1);
      });
      return [b.toString(), hex, hex.match(/../g)!.join(" "), list.join(","), list.join(", "), ...base64];
    };
    const found = (log: string) =>
      forms(Buffer.from(MARK)).filter((f) => log.toLowerCase().includes(f.toLowerCase()));
    // The search itself: each form is found in a text that has the recording in that form.
    for (const f of forms(marked)) expect(found(f)).not.toEqual([]);
    const p = programs({ words: said("산호빛 자전거를", "찾아 줘") });
    const { convert } = p.runner;
    let given = Buffer.alloc(0);
    p.runner.convert = (job, signal) => {
      given = fs.readFileSync(job.input);
      return convert(job, signal);
    };
    const t = await app(p);
    const db = t.db.$client;
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
        name: string;
      }[]
    ).map((x) => x.name);
    const rows = () => tables.map((n) => [n, db.prepare(`SELECT count(*) c FROM "${n}"`).get()]);
    const before = rows();
    expect(answerOf(await t.post(webm(marked)))).toEqual([200, { text: "산호빛 자전거를 찾아 줘" }]);
    expect(rows()).toEqual(before);
    expect(t.codes()).toEqual(["dictation_ok"]);
    for (const w of ["산호빛", "자전거", "input.webm", t.scratch]) expect(t.log()).not.toContain(w);
    for (const c of [...DICTATION_CODES, "dictation_ok"]) expect(isDictationCode(c), c).toBe(true);
    // The marked recording did go through, and nothing of it is in the log — nor when a step fails on it.
    expect(given.includes(MARK)).toBe(true);
    expect(found(t.log())).toEqual([]);
    const bad = await app(programs({ throws: "convert" }));
    expect(answerOf(await bad.post(webm(marked)))).toEqual(refusal(500, "dictation_failed"));
    expect(found(bad.log())).toEqual([]);
  });
});

describe("T6: however a request ends, its folder is gone and the slot is free (#477)", () => {
  const stages = ["body", "convert", "transcribe"] as const;

  it.each(stages)(
    "%s: the page goes away — stopped, and the slot is taken until the program returned",
    async (stage) => {
      const g = gate();
      const t = await app(programs(stage === "body" ? {} : { hold: { step: stage, gate: g } }));
      const body = webm();
      const w = await t.wire(body.length, body.subarray(0, 1000));
      if (stage === "body") {
        // It has the slot before a byte more came.
        await t.came(1);
        expect(answerOf(await t.post())).toEqual(refusal(409, "dictation_busy"));
      } else {
        w.rest(body.subarray(1000));
        await g.at;
        expect(t.folders()).toHaveLength(1);
      }
      w.cut();
      expect(await w.answer).toBe("cut");
      if (stage !== "body") {
        // Stopped, but the program is still there: so is its folder, and the slot is not free.
        await new Promise((r) => setTimeout(r, 50));
        expect(t.folders()).toHaveLength(1);
        expect(answerOf(await t.post())).toEqual(refusal(409, "dictation_busy"));
        expect(t.codes().filter((c) => c !== "dictation_busy")).toEqual([]);
        g.open();
      }
      await vi.waitFor(() => expect(t.codes().at(-1)).toBe("dictation_cancelled"));
      expect(t.calls.stopped).toBe(stage === "body" ? 0 : 1);
      if (stage !== "transcribe") expect(t.calls.transcribe).toBe(0);
      await usable(t);
    },
  );

  it.each(stages)("%s: the one deadline — the body's arrival counts too", async (stage) => {
    const g = gate();
    const t = await app(programs(stage === "body" ? {} : { hold: { step: stage, gate: g } }), {
      deadlineMs: 300,
    });
    const body = webm();
    const w = await t.wire(body.length, body.subarray(0, 1000));
    if (stage !== "body") {
      w.rest(body.subarray(1000));
      await g.at;
      await new Promise((r) => setTimeout(r, 350));
      expect(answerOf(await t.post())).toEqual(refusal(409, "dictation_busy"));
      g.open();
    }
    const got = await w.answer;
    expect(got).toEqual({ status: 500, body: '{"error":"dictation_timeout"}' });
    await usable(t);
  });

  it.each(stages)(
    "%s: the server stops — it waits until the folder is gone, and takes nothing new",
    async (stage) => {
      const g = gate();
      const t = await app(programs(stage === "body" ? {} : { hold: { step: stage, gate: g } }));
      const body = webm();
      const w = await t.wire(body.length, body.subarray(0, 1000));
      if (stage === "body") {
        await t.came(1);
        expect(answerOf(await t.post())).toEqual(refusal(409, "dictation_busy"));
      } else {
        w.rest(body.subarray(1000));
        await g.at;
      }
      let closed = false;
      const closing = t.app.close().then(() => (closed = true));
      if (stage !== "body") {
        await new Promise((r) => setTimeout(r, 50));
        expect(closed).toBe(false);
        expect(t.folders()).toHaveLength(1);
        g.open();
      }
      await w.answer;
      await closing;
      expect(t.folders()).toEqual([]);
      expect(t.codes()).toContain("dictation_unavailable");
    },
  );

  it("the server stops after the page went away: still not before the program returned and the folder is gone", async () => {
    const g = gate();
    const t = await app(programs({ hold: { step: "transcribe", gate: g } }));
    const body = webm();
    const w = await t.wire(body.length, body);
    await g.at;
    w.cut();
    expect(await w.answer).toBe("cut");
    let closed = false;
    const closing = t.app.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 200));
    expect(closed).toBe(false);
    expect(t.folders()).toHaveLength(1);
    g.open();
    await closing;
    expect(t.folders()).toEqual([]);
  });

  it.each(["convert", "transcribe"] as const)("%s: a step that throws is a plain failure", async (step) => {
    const p = programs({ throws: step });
    const t = await app(p);
    expect(answerOf(await t.post())).toEqual(refusal(500, "dictation_failed"));
    expect(t.log()).not.toContain("비밀스러운");
    p.runner.convert = programs().runner.convert;
    p.runner.transcribe = programs().runner.transcribe;
    await usable(t);
  });

  it("body: no working folder can be made — a plain failure, the slot free", async () => {
    const t = await app(programs());
    fs.mkdirSync(t.dataDir, { recursive: true });
    fs.symlinkSync(t.dataDir, t.scratch);
    expect(answerOf(await t.post())).toEqual(refusal(500, "dictation_failed"));
    fs.rmSync(t.scratch);
    await usable(t);
  });
});

describe("T7: a folder that cannot be removed (#477)", () => {
  it("is noted by a fixed code, holds up nothing, and the next start removes it", async () => {
    let fails = true;
    const t = await app(programs(), {
      remove: (dir) => {
        if (fails) return false;
        fs.rmSync(dir, { recursive: true });
        return true;
      },
    });
    expect(answerOf(await t.post())).toEqual(WORDS);
    expect(t.log()).toContain('"dictation.cleanup_failed"');
    const left = t.folders();
    expect(left).toHaveLength(1);
    fails = false;
    expect(answerOf(await t.post())).toEqual(WORDS);
    expect(t.folders()).toEqual(left);
    // The start's own sweep, on the same data folder.
    expect(t.app.log).toBeDefined();
    const { AudioTranscriber } = await import("../src/audio/service.js");
    const next = new AudioTranscriber({ dataDir: t.dataDir } as never);
    expect(next.sweep()).toBe(true);
    expect(t.folders()).toEqual([]);
  });

  it("really left behind (the disk refuses): the words still come, and the server's next start removes it", async () => {
    const dataDir = path.join(tmp(), "data");
    fs.mkdirSync(dataDir, { recursive: true });
    // The data folder's own database: only then does a start clear what the last run left.
    const db = openDb(storagePaths(dataDir).db);
    runMigrations(db);
    closers.push(() => void db.$client.close());
    const g = gate();
    const t = await app(programs({ hold: { step: "transcribe", gate: g } }), {}, { dataDir, db });
    const r = t.post();
    await g.at;
    fs.chmodSync(t.scratch, 0o500);
    closers.push(() => fs.chmodSync(t.scratch, 0o700));
    g.open();
    expect(answerOf(await r)).toEqual(WORDS);
    expect(t.log()).toContain('"dictation.cleanup_failed"');
    const left = t.folders();
    expect(left).toHaveLength(1);
    fs.chmodSync(t.scratch, 0o700);
    // Another one meanwhile leaves it alone; the slot is free.
    expect(answerOf(await t.post())).toEqual(WORDS);
    expect(t.folders()).toEqual(left);
    await t.app.close();
    const next = await app(programs(), {}, { dataDir, db, family: t.f });
    expect(next.folders()).toEqual([]);
    expect(answerOf(await next.post())).toEqual(WORDS);
    expect(next.log()).not.toContain("sweep_failed");
  });
});

describe("T8: who may (#477)", () => {
  it("without the skill, signed out, another site, another account: refused before a byte is read", async () => {
    const t = await app(programs());
    await takeStrangers(t);
    expect(await t.access(t.f.cookies.stranger)).toEqual({ available: false });
    expect(answerOf(await t.post(webm(), {}, t.f.cookies.stranger))).toEqual(
      refusal(403, "dictation_not_allowed"),
    );
    expect(answerOf(await t.post(webm(), {}, "al_session=none"))).toEqual(refusal(401, "unauthenticated"));
    expect(answerOf(await t.post(webm(), { [CSRF_HEADER]: "0" }))).toEqual(refusal(403, "csrf"));
    expect(answerOf(await t.post(webm(), { origin: "http://evil.example" }))).toEqual(refusal(403, "csrf"));
    expect(answerOf(await t.post(webm(), { [ACCOUNT_HEADER]: t.f.users.admin.id }))).toEqual(
      refusal(409, "account_mismatch"),
    );
    expect(t.calls.convert).toBe(0);
    expect(answerOf(await t.post(webm(), { [ACCOUNT_HEADER]: t.f.users.owner.id }))).toEqual(WORDS);
  });

  it.each(["convert", "transcribe"] as const)("the skill taken away during %s: no words", async (step) => {
    const g = gate();
    const t = await app(programs({ hold: { step, gate: g } }));
    const r = t.post();
    await g.at;
    await takeStrangers(t, "owner");
    g.open();
    expect(answerOf(await r)).toEqual(refusal(403, "dictation_not_allowed"));
    // Taken away before the model: it is not even started.
    expect(t.calls.transcribe).toBe(step === "convert" ? 0 : 1);
    expect(t.folders()).toEqual([]);
  });

  it.each(["convert", "transcribe"] as const)("signed out during %s: no words", async (step) => {
    const g = gate();
    const t = await app(programs({ hold: { step, gate: g } }));
    const r = t.post();
    await g.at;
    expect((await t.api(t.f.cookies.owner, "POST", "/api/auth/logout")).statusCode).toBeLessThan(300);
    g.open();
    expect(answerOf(await r)).toEqual(refusal(401, "unauthenticated"));
    expect(t.folders()).toEqual([]);
  });

  it("a known secret is masked — also one cut in two by the model's segments", async () => {
    const value = "zzSYNTHdictation477Value";
    knownSecrets.add(value);
    closers.push(() => knownSecrets.remove(value));
    const t = await app(programs({ words: said(`열쇠는 ${value.slice(0, 11)}`, `${value.slice(11)} 이야`) }));
    const r = await t.post();
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain("[숨김]");
    for (const part of [value, value.slice(0, 11), value.slice(11)]) expect(r.body).not.toContain(part);
  });
});

describe("T9: one at a time (#477)", () => {
  it("three at once: one is worked on, two are told so with their bodies unread", async () => {
    const g = gate();
    const t = await app(programs({ hold: { step: "transcribe", gate: g } }));
    const body = webm();
    const first = await t.wire(body.length);
    first.rest(body);
    await g.at;
    // Nothing of their bodies was sent: the answer did not wait for it.
    const others = await Promise.all([t.wire(body.length), t.wire(body.length)]);
    for (const o of others)
      expect(await o.answer).toEqual({ status: 409, body: '{"error":"dictation_busy"}' });
    // A whole recording on its way gets the same answer (its bytes are thrown away as they come).
    const long = await t.wire(6 * 1024 * 1024);
    long.rest(Buffer.alloc(6 * 1024 * 1024));
    expect(await long.answer).toMatchObject({ status: 409 });
    expect(t.calls.convert).toBe(1);
    g.open();
    expect(await first.answer).toEqual({ status: 200, body: JSON.stringify(WORDS[1]) });
  });

  it("beside a meeting and audio_transcribe: neither waits for it nor changes, and it does not wait for them", async () => {
    const g = gate();
    let release!: () => void;
    const script = {
      texts: { 100: "회의 첫 말", 101: "회의 둘째 말" },
      block: new Promise<void>((r) => (release = r)),
    };
    const mine = programs({ hold: { step: "transcribe", gate: g } });
    // The same meeting with nothing else running, to compare with.
    const alone = await start({ script: { texts: script.texts } });
    const m0 = await alone.create();
    await alone.upload(m0, 1, piece(SPEECH(100)));
    await alone.idle();
    const expected = await alone.segments(m0.conversation.id);

    const s = scripted(script);
    const t = await app(mine, {}, { runner: s.runner });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    const meeting = t.idle();
    await vi.waitFor(() => expect(s.calls.transcribe).toHaveLength(1));
    // The meeting's step holds its own slot; a recording is worked on meanwhile, and is itself still going on …
    const r = t.post();
    await g.at;
    // … when the meeting goes on to its end with the very same words.
    release();
    await meeting;
    expect(await t.segments(m.conversation.id)).toEqual(expected);
    expect(answerOf(await t.post())).toEqual(refusal(409, "dictation_busy"));
    g.open();
    expect(answerOf(await r)).toEqual(WORDS);
  });
});

describe("T9: beside audio_transcribe (#477)", () => {
  it("a file transcribed while a recording is worked on: the same transcript, and both slots are their own", async () => {
    const g = gate();
    const slow = gate();
    const words = said("파일의 첫 말", "파일의 둘째 말");
    const file: AudioRunner = {
      ...programs({ words }).runner,
      async convert(job) {
        const { out } = workFolders(job.workdir);
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, "audio.wav"), wavOf(SPOKEN));
        await slow.wait();
        return { ok: true, wav: path.join(out, "audio.wav"), seconds: 2 };
      },
      diarize: async () => ({ ok: true, turns: [{ speaker: 0, start: 0, end: 2 }] }),
    };
    const t = await app(
      programs({ hold: { step: "transcribe", gate: g } }),
      {},
      {
        app: { audio: { runner: file, state: AVAILABLE } },
      },
    );
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const up = await t.app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/files`,
      headers: {
        ...WRITE,
        cookie: t.f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": "a.m4a",
        "x-upload-id": crypto.randomUUID(),
      },
      payload: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypM4A "), Buffer.alloc(64)]),
    });
    expect(up.statusCode, up.body).toBe(201);
    const ask = async (text: string, fileIds: string[] = []) => {
      const r = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c.id}/messages`, {
        text,
        fileIds,
      });
      expect(r.statusCode, r.body).toBe(201);
      const id = r.json<{ run: { id: string } }>().run.id;
      return async () => {
        await vi.waitFor(() => expect(t.app.runs!.get(id)!.endedAt).not.toBeNull(), { timeout: 20_000 });
        return JSON.stringify(
          t.app.conversations!.messageById(t.app.runs!.get(id)!.assistantMessageId)!.parts,
        );
      };
    };
    await (
      await ask("녹음", [up.json<{ id: string }>().id])
    )();
    const done = await ask(`/audio ${up.json<{ id: string }>().id}`);
    await slow.at;
    // The file's transcription holds its own slot: a recording is taken all the same …
    const r = t.post();
    await g.at;
    slow.open();
    // … and the file goes on to its end while that one is still worked on.
    const parts = await done();
    for (const w of ["파일의 첫 말", "파일의 둘째 말", "speaker_1"]) expect(parts).toContain(w);
    expect(parts).not.toContain("audio_busy");
    g.open();
    expect(answerOf(await r)).toEqual(WORDS);
  });
});

describe("T10: never outside this Mac (#477)", () => {
  it("the fallback switched on with a key, and the local model failing: a failure, nothing sent", async () => {
    const outside = vi.fn(async () => ({ ok: true as const, segments: said("밖에서 온 말") }));
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const t = await app(programs({ words: "fail" }), {}, { app: { audio: { fallback: outside as never } } });
    const on = await t.api(t.f.cookies.admin, "PUT", "/api/admin/audio", { fallback: true });
    expect(on.json()).toMatchObject({ fallback: true, keyConfigured: true });
    expect(answerOf(await t.post())).toEqual(refusal(500, "dictation_failed"));
    expect([outside.mock.calls.length, fetched.mock.calls.length, t.calls.chunks]).toEqual([0, 0, 0]);
  });
});

describe("T12: what is sent to the model and what of its answer is kept (#477, C8)", () => {
  const run = async (pcm: Buffer, words: Segment[]) => {
    const t = await app(programs({ words }));
    const r = await t.post(webm(pcm));
    return {
      status: r.statusCode,
      body: r.json<{ text?: string; error?: string }>(),
      asked: t.calls.transcribe,
    };
  };
  /** 0.24 s of a voice at -55 dBFS in a second of a quiet room. */
  const SMALL = s16(mix(cat(silence(400), syllables(240, -55), silence(360)), noise(1000, -75)));

  it("a short and quiet word is asked about and kept", async () => {
    expect(await run(SMALL, said("네."))).toEqual({ status: 200, body: { text: "네." }, asked: 1 });
  });

  it("a short word in a long silence is asked about", async () => {
    const pcm = s16(mix(cat(silence(30_000), syllables(240, -45), silence(30_000)), noise(60_240, -75)));
    expect(await run(pcm, said("멈춰"))).toEqual({ status: 200, body: { text: "멈춰" }, asked: 1 });
  });

  it("only sound under -65 dBFS: the model is not asked, no words", async () => {
    expect(await run(s16(noise(3000, -72)), said("감사합니다."))).toEqual({
      status: 200,
      body: { text: "" },
      asked: 0,
    });
    expect(await run(s16(silence(3000)), said("감사합니다."))).toEqual({
      status: 200,
      body: { text: "" },
      asked: 0,
    });
  });

  it("nothing but '감사합니다.': kept where speech was found, dropped where none was", async () => {
    expect((await run(SPOKEN, said("감사합니다."))).body).toEqual({ text: "감사합니다." });
    expect((await run(SMALL, said("감사합니다."))).body).toEqual({ text: "" });
  });

  it("another script's text, and a quiet '네, 감사합니다.', are never dropped", async () => {
    expect((await run(SMALL, said("こんにちは"))).body).toEqual({ text: "こんにちは" });
    expect((await run(SMALL, said("네, 감사합니다."))).body).toEqual({ text: "네, 감사합니다." });
    expect(dictatedText(SMALL, [])).toBe("");
  });

  it("more than 125 seconds is refused, never cut and answered; 125 is not", async () => {
    const loud = (seconds: number) => {
      const b = Buffer.alloc(seconds * RATE * 2);
      SPOKEN.copy(b);
      return b;
    };
    expect(await run(loud(126), said("앞부분만"))).toEqual({
      status: 413,
      body: { error: "dictation_too_long" },
      asked: 0,
    });
    expect((await run(loud(125), said("전부"))).body).toEqual({ text: "전부" });
  });
});
