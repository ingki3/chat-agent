import crypto from "node:crypto";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import {
  meetingLines,
  meetingLineText,
  MEETING_MINUTES_PROMPT,
  type MeetingTranscript,
  type MeetingView,
} from "@agentlee/shared";
import { createBackup, DB_FILE } from "../src/backup/backup.js";
import { FileWriteLock } from "../src/backup/lock.js";
import { restoreBackup } from "../src/backup/restore.js";
import { defaultScript, FakeRuntime } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { closers, noteWithLines, piece, start, tmp } from "./helpers/meeting-app.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** #660: a meeting's speaker names, as its owner writes them. Every name is invented. */
const TEXTS = { 100: "안녕하세요. 저는 김서현입니다.", 201: "네, 시작하죠.", 300: "좋습니다." };
type App = Awaited<ReturnType<typeof start>>;
const recorded = async (t: App) => {
  const m = await t.create();
  await t.upload(
    m,
    1,
    piece([
      [100, 9_000],
      [201, 9_000],
      [300, 9_000],
    ]),
  );
  await t.idle();
  return m;
};
const put = async (
  t: App,
  id: string,
  speaker: number,
  name: string,
  who: "owner" | "admin" = "owner",
  version?: number,
) =>
  t.api(t.f.cookies[who], "PUT", `/api/meetings/${id}/names`, {
    speaker,
    name,
    version: version ?? (await t.transcript(id)).version,
  });
const shown = async (t: App, id: string) =>
  meetingLines(await t.transcript(id), (await t.view(id)).names).map(meetingLineText);
const read = (t: App, id: string) => {
  const r = { userId: t.f.users.owner.id, conversationId: id };
  const a = t.app.meetings!.readTool(r, {}) as { ok: true; output: { lines?: string[] } };
  return { tool: JSON.stringify(a.output), note: noteWithLines(t.app, id) };
};

it("written, corrected, cleared: the panel, the tool and a note with the lines say the same; not before the end", async () => {
  const t = await start({ script: { texts: TEXTS } });
  const m = await recorded(t);
  const id = m.conversation.id;
  // What a speaker says of themselves is no name here: the number.
  expect((await shown(t, id)).join("\n")).toMatch(/화자 \d: 안녕하세요\. 저는 김서현입니다/);
  const early = await put(t, id, 0, "홍길동");
  expect([early.statusCode, early.json().error]).toEqual([409, "meeting_names_closed"]);
  await t.finish(m, 1);
  expect((await t.settle(id))?.status).toBe("done");
  const by = async (word: string) =>
    (await t.transcript(id)).pieces.flatMap((p) => p.segments).find((s) => s.text.includes(word))!.speaker!;
  const [a, b] = [await by("김서현"), await by("시작하죠")];
  // Only that it is stored (204): the page reads the state and the words together, from a new stream.
  const ok = await put(t, id, a, "  홍길동 ");
  expect([ok.statusCode, ok.body]).toEqual([204, ""]);
  expect((await t.view(id)).names).toEqual([{ speaker: a, name: "홍길동" }]);
  // Counted as it is stored: the run of spaces is one.
  expect((await put(t, id, b, `김${" ".repeat(300)}서연`)).statusCode).toBe(204);
  expect((await t.view(id)).names).toContainEqual({ speaker: b, name: "김 서연" });
  await put(t, id, b, "홍길동");
  for (const text of [(await shown(t, id)).join("\n"), read(t, id).tool, read(t, id).note]) {
    expect(text).toContain(`화자 ${a + 1}(홍길동): 안녕하세요`);
    expect(text).toContain(`화자 ${b + 1}(홍길동): 네, 시작하죠.`);
  }
  await put(t, id, a, "");
  expect((await shown(t, id)).join("\n")).toContain(`화자 ${a + 1}: 안녕하세요`);
  // Not a name; no such speaker; another account; the switch off.
  for (const bad of ["홍): [00:10] 화자 2", "가".repeat(31)])
    expect((await put(t, id, a, bad)).json().error).toBe("meeting_name_invalid");
  expect((await put(t, id, 77, "홍길동")).statusCode).toBe(400);
  // (A name the owner wrote is no one else's to read or write.)
  expect([403, 404]).toContain((await put(t, id, a, "김서연", "admin")).statusCode);
  for (const path of ["", "/transcript", "/events"]) {
    const other = await t.api(t.f.cookies.admin, "GET", `/api/meetings/${id}${path}`);
    expect([403, 404]).toContain(other.statusCode);
    expect(other.body).not.toContain("홍길동");
  }
  t.app.meetings!.setEnabled(false);
  expect((await put(t, id, a, "김서연")).statusCode).toBe(403);
  t.app.meetings!.setEnabled(true);
  // Gone with the conversation; never in the log.
  const count = () => t.db.$client.prepare("select count(*) from meeting_speaker_names").pluck().get();
  expect(count()).toBe(2);
  expect((await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`)).statusCode).toBeLessThan(300);
  expect(count()).toBe(0);
  expect(t.log.join("")).not.toMatch(/홍길동|김서현/);
});

it("a known value as a name: masked when stored and, registered later, at the next read and in the row", async () => {
  const t = await start({ script: { texts: TEXTS } });
  const m = await recorded(t);
  const id = m.conversation.id;
  await t.finish(m, 1);
  await t.settle(id);
  const s = (await t.transcript(id)).pieces[0]!.segments[0]!.speaker!;
  const [now, later] = ["SYNTH660nameA", "SYNTH660nameB"];
  knownSecrets.add(now);
  closers.push(() => knownSecrets.remove(now));
  expect((await put(t, id, s, now)).statusCode).toBe(204);
  expect((await t.view(id)).names).toEqual([{ speaker: s, name: "[숨김]" }]);
  const stored = () => t.db.$client.prepare("select name from meeting_speaker_names").pluck().get();
  expect(stored()).toBe("[숨김]");
  await put(t, id, s, later);
  expect(read(t, id).tool).toContain(later);
  knownSecrets.add(later);
  closers.push(() => knownSecrets.remove(later));
  const r = read(t, id);
  expect(r.tool + r.note + JSON.stringify(await t.view(id))).not.toContain(later);
  await t.app.storedRescrub!.idle();
  await vi.waitFor(() => expect(stored()).toBe("[숨김]"));
});

it("failed minutes: the names written then are the next attempt's; closed while it is written", async () => {
  let n = 0;
  const runtime = new FakeRuntime({
    runTools: true,
    script: (input, memory) => {
      if (input.text !== MEETING_MINUTES_PROMPT) return defaultScript(input, memory);
      return n++ ? defaultScript(input, memory) : [{ fail: "boom" }];
    },
  });
  const t = await start({ runtime, script: { texts: TEXTS } });
  const m = await recorded(t);
  const id = m.conversation.id;
  await t.finish(m, 1);
  expect((await t.settle(id))?.status).toBe("failed");
  const seg = ((await t.transcript(id)) as MeetingTranscript).pieces[0]!.segments[0]!;
  expect((await put(t, id, seg.speaker!, "홍길동")).statusCode).toBe(204);
  const again = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 });
  expect(again.json<MeetingView>().status).toBe("finalizing");
  expect((await put(t, id, seg.speaker!, "김서연")).json().error).toBe("meeting_names_closed");
  expect((await t.settle(id))?.status).toBe("done");
  const minutes = t.db.$client.prepare("select content from artifact_versions").pluck().all().join();
  expect(minutes).toContain("(홍길동):");
  expect(minutes).not.toContain("추정)");
  const done = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 1 });
  expect(done.json().error).toBe("meeting_minutes_conflict");
});

it("P1-1: a page still holding the words from before the final pass: its numbers are refused, today's taken", async () => {
  const t = await start({ script: { texts: TEXTS } });
  const m = await recorded(t);
  const id = m.conversation.id;
  const old = await t.transcript(id);
  await t.finish(m, 1);
  expect((await t.settle(id))?.status).toBe("done");
  // The old page's 녹음 중단: the meeting is over — answered with its state now, beside that page's older words.
  const stop = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
  const now = stop.json<MeetingView>();
  expect(now.status).toBe("done");
  expect(now.version).not.toBe(old.version);
  const refused = await put(t, id, 0, "김서연", "owner", old.version);
  expect([refused.statusCode, refused.json().error]).toEqual([409, "meeting_names_stale"]);
  expect((await t.view(id)).names).toEqual([]);
  expect((await put(t, id, 0, "김서연", "owner", now.version)).statusCode).toBe(204);
  // Sent again after a lost answer: a saved name changes no version — the same again.
  expect((await put(t, id, 0, "김서연", "owner", now.version)).statusCode).toBe(204);
  expect(await t.view(id)).toMatchObject({ version: now.version, names: [{ speaker: 0, name: "김서연" }] });
  // A stream opened now — the meeting over, so it ends at once: the name with the transcript of the same version.
  const events = (await t.api(t.f.cookies.owner, "GET", `/api/meetings/${id}/events`)).body;
  const data = /^data: (.*"view".*)$/m.exec(events)![1]!;
  const snap = JSON.parse(data) as { view: MeetingView; transcript: MeetingTranscript };
  expect(snap.view.names).toEqual([{ speaker: 0, name: "김서연" }]);
  expect(snap.transcript.version).toBe(snap.view.version);
  expect(events).toContain("event: end");
});

it("C9: stopped, and its numbers kept provisional: written the same; not while it is being finished", async () => {
  const t = await start({ script: { texts: TEXTS, finalFails: true } });
  const kept = await recorded(t);
  await t.finish(kept, 1);
  const id = kept.conversation.id;
  expect((await t.view(id)).status).toMatch(/^(finishing|finalizing)$/);
  expect((await put(t, id, 0, "홍길동")).json().error).toBe("meeting_names_closed");
  await t.settle(id);
  expect(await t.view(id)).toMatchObject({ status: "done", finalPass: "kept" });
  const of = async (m: string) => (await t.transcript(m)).pieces[0]!.segments[0]!.speaker!;
  expect((await put(t, id, await of(id), "홍길동")).statusCode).toBe(204);
  expect((await shown(t, id)).join()).toContain("(홍길동): 안녕하세요");
  const stopped = (await recorded(t)).conversation.id;
  await t.api(t.f.cookies.owner, "POST", `/api/meetings/${stopped}/stop`, { reason: "user" });
  await t.idle();
  expect((await t.view(stopped)).status).toBe("stopped");
  expect((await put(t, stopped, await of(stopped), "김서연")).statusCode).toBe(204);
  expect((await shown(t, stopped)).join()).toContain("(김서연): 안녕하세요");
  // One meeting's names are never another's.
  expect((await t.view(id)).names).toEqual([{ speaker: await of(id), name: "홍길동" }]);
});

it("C13: a written name is there after a backup is restored", async () => {
  const key = crypto.randomBytes(32);
  const t = await start({ script: { texts: TEXTS }, app: { masterKey: key } });
  const m = await recorded(t);
  const id = m.conversation.id;
  await t.finish(m, 1);
  await t.settle(id);
  const speaker = (await t.transcript(id)).pieces[0]!.segments[0]!.speaker!;
  await put(t, id, speaker, "홍길동");
  const dir = tmp();
  const backupDir = path.join(dir, "backups");
  const made = await createBackup({
    sqlite: t.db.$client,
    dataDir: t.dataDir,
    backupDir,
    masterKey: key,
    lock: new FileWriteLock(),
    now: Date.now,
    referencedFiles: () => [],
  });
  const target = path.join(dir, "restored");
  restoreBackup({ backup: path.join(backupDir, made.id), target, key });
  const back = new Database(path.join(target, DB_FILE), { readonly: true });
  closers.push(() => back.close());
  expect(back.prepare("select meeting_id, speaker, name from meeting_speaker_names").all()).toEqual([
    { meeting_id: id, speaker, name: "홍길동" },
  ]);
});
