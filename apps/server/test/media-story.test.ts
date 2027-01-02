import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPOSE_LIMITS,
  ComposeTimeline,
  CSRF_HEADER,
  DEFAULT_MEDIA_SETTINGS,
  FILE_LIMITS,
  MEDIA_LIMITS,
  MEDIA_TOOL_CODES,
  MEDIA_TOOL_HINTS,
  type Run,
} from "@agentlee/shared";
import { FILE_LIST_TOOL } from "@agentlee/mcp-tools/files";
import {
  COMPOSE_VIDEO_TOOL,
  IMAGE_GENERATE_TOOL,
  MEDIA_TOOLS,
  SPEECH_GENERATE_TOOL,
  VIDEO_GENERATE_TOOL,
} from "@agentlee/mcp-tools/media";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { FileTools } from "../src/files/text.js";
import { fixtureComposer } from "../src/media/compose-run.js";
import {
  FIXTURE_OPENROUTER_KEY_PREFIX,
  fixtureOpenRouterFetch,
  fixtureSpeechAudio,
  solidPng,
} from "../src/media/fixture.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { createFamily } from "./helpers/permission-matrix.js";

vi.setConfig({ testTimeout: 60_000 });
const closers: (() => unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-story-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** What these tests read of a tool's answer. */
type Made = { fileId: string; name: string };
type Answer = {
  ok: boolean;
  code?: string;
  output: {
    fileId: string;
    file: Made;
    durationSeconds: number;
    items: { fileId: string }[];
    content: string;
  };
};

async function start() {
  const dataDir = path.join(tmp(), "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const registry = new RuntimeRegistry();
  registry.register(new FakeRuntime({ runTools: true }));
  const db = createTestDb();
  const posts: string[] = [];
  const inner = fixtureOpenRouterFetch();
  const app = await buildApp(
    loadConfig({
      NODE_ENV: "test",
      DATA_DIR: dataDir,
      MASTER_KEY_PATH: path.join(tmp(), "master.key"),
      OPENROUTER_API_KEY: `${FIXTURE_OPENROUTER_KEY_PREFIX}-synthetic-0000000000000000000000story`,
    }),
    {
      db,
      runtimes: registry,
      runs: { flushMs: 0 },
      media: {
        fetchImpl: (async (u: string | URL | Request, i?: RequestInit) => {
          if (i?.method === "POST") posts.push(String(u));
          return inner(u, i);
        }) as typeof fetch,
        sleep: async () => {},
        speechAudio: () => fixtureSpeechAudio(dataDir),
        compose: {
          start: true,
          composer: () => fixtureComposer(dataDir, { stepMs: 5 }),
          limits: { tickMs: 3_600_000 },
        },
      },
    },
  );
  closers.push(() => app.close());
  await app.ready();
  const f = await createFamily(app);
  const s = structuredClone(DEFAULT_MEDIA_SETTINGS);
  s.kinds.image = { enabled: true, model: "fixture/image-one" };
  s.kinds.speech = { enabled: true, model: "fixture/voice-one" };
  app.media!.settings.set({ ...s, composeEnabled: true });
  await app.media!.compose.checkReady();
  const conv = app.conversations!.create(f.users.owner.id).id;
  const upload = async (name: string, body: Buffer) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv}/files`,
      headers: {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        cookie: f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(name),
        "x-upload-id": crypto.randomUUID(),
      },
      payload: body,
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { id: string }).id;
  };
  const scopeOf = async (fileIds: string[] = []) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv}/messages`,
      headers: {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        cookie: f.cookies.owner,
        "content-type": "application/json",
      },
      payload: { text: "안녕", ...(fileIds.length ? { fileIds } : {}) },
    });
    const id = (res.json() as { run: Run }).run.id;
    for (let i = 0; i < 2000 && app.runs!.get(id)!.endedAt === null; i++)
      await new Promise((r) => setTimeout(r, 10));
    db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(id);
    return { userId: f.users.owner.id, conversationId: conv, runId: id };
  };
  const list = (scope: Awaited<ReturnType<typeof scopeOf>>) =>
    new FileTools(app.files!, app.fileExtracts!, app.conversations!).list(scope) as Answer;
  return { app, posts, scopeOf, conv, upload, list };
}

const PNG = solidPng(64, 64, [200, 90, 40]);

/** A narration's length shared out over the sentences as the description says: characters, 4 more at each end. */
function times(sentences: string[], seconds: number): number[] {
  const w = sentences.map((s) => s.length + 4);
  const all = w.reduce((a, b) => a + b, 0);
  let sum = 0;
  return [0, ...w.map((n) => (sum += n) * (seconds / all))].map((n) => Math.floor(n * 100) / 100);
}

describe("a story made into a video (#238 4-2)", () => {
  it("compose_video says how, within Claude's 4,096 characters, with the tools' real names and limits", () => {
    const d = COMPOSE_VIDEO_TOOL.description;
    expect(d.length).toBeLessThanOrEqual(4096 - 20);
    const story = d.slice(d.indexOf("\nA story, script"));
    for (const t of [IMAGE_GENERATE_TOOL, SPEECH_GENERATE_TOOL, VIDEO_GENERATE_TOOL, FILE_LIST_TOOL])
      expect(story).toContain(t.name);
    for (const code of story.match(/\bmedia_[a-z_]+/g)!) expect(MEDIA_TOOL_CODES).toContain(code);
    for (const field of ["aspectRatio", "referenceFileIds"]) {
      expect(Object.keys(IMAGE_GENERATE_TOOL.input)).toContain(field);
      expect(story).toContain(field);
    }
    expect(story).toContain(`a reply makes ${MEDIA_LIMITS.perRunDefaults.image} by default`);
    expect(story).toContain(`${FILE_LIMITS.perConversation} files, the video included: check there is room`);
    expect(story).toContain(`${COMPOSE_LIMITS.minImageSeconds}-30 seconds`);
    expect(story).toContain(`${COMPOSE_LIMITS.subtitleChars} characters`);
    // Drawn into the picture only when they want it; a long sentence then goes in parts.
    expect(story).toContain("one subtitle per sentence (burnSubtitles: in parts if long)");
    expect(ComposeTimeline.shape.burnSubtitles.description).toMatch(/^true only when the user wants /);
    // "else the hint": the budget's own hint says the way on.
    expect(MEDIA_TOOL_HINTS.media_budget).toMatch(/내일.*관리자에게 한도/);
    // The sentences' times are estimated, never transcribed; no music is made; no price is named.
    expect(story).not.toMatch(/transcri|music_|make music|\$/i);
    for (const t of MEDIA_TOOLS)
      if (t !== COMPOSE_VIDEO_TOOL) expect(t.description).not.toContain("A story, script");
  });

  it.each([
    ["C2 the plan first", "Plan first, make nothing yet"],
    [
      "C2 what the plan shows",
      "a table of the scenes (number, picture, words spoken, seconds), the shape, how many",
    ],
    ["C2 the yes", "ask for a yes"],
    ["C2 no price before", "State or guess no price yet"],
    ["C2 what the yes asks for", "Their yes is the explicit request for those pictures, that shape and"],
    ["C2 told not to ask", "Told to make it without asking: that is the yes"],
    ["C2 no shape named", "if they named no shape, leave image_generate's aspectRatio out"],
    [
      "C3 the defaults",
      "Defaults: 1 minute, 16:9, about 380 Korean characters a minute, a picture per 15 seconds, at most 12",
    ],
    [
      "C3 the order",
      "After the yes: the whole script in ONE speech_generate call; the pictures one call at a time",
    ],
    [
      "C3 the times",
      "then compose_video once. Share durationSeconds out over the sentences by characters, plus 4 per sentence",
    ],
    ["C3 the zoom", "kenBurns (pictures only)"],
    ["C5 a failure stops it", "make nothing more in this reply, compose_video included"],
    ["C5 the one exception", "only media_bad_option, refused unpaid: fix it, call once more"],
    ["C5 what is ready", "Say which scenes are ready, with each file's name, which are not, why"],
    ["C5 the calls used up", "media_quota: go on in the next message"],
    [
      "C5 the calls set to 0",
      "if that kind's first call is refused there too, stop: the admin must check its per-run count",
    ],
    ["C5 no room", "media_file_limit: a new conversation, from the start"],
    ["C5 anything else, the budget too", "from the start; else the hint"],
    [
      "C5 a file known",
      "only if this conversation shows its scene and its name matches exactly one in file_list",
    ],
    ["C5 never by order", "never by order"],
    ["C5 a file not known", "if unsure, ask whether to make the scene again"],
    [
      "C6 moving scenes",
      "Moving scenes only when asked: video_generate from the scene's picture, approved on its card; compose in a later message, once they say it is done",
    ],
    ["C6 their files", "The user's own files only where they said so"],
    ["C6 music", "music only a file they gave as background music"],
    ["C8 the sum", "At the end: the sum of the costUsd you got"],
    ["C8 what it leaves out", "what it leaves out (null, a failed call, an approved video card)"],
    ["C8 the estimate", "subtitle times are estimates"],
    ["C8 the pictures", "ask them to check the pictures, which you cannot see"],
  ])("the rule is there — %s", (_, words) => {
    expect(COMPOSE_VIDEO_TOOL.description).toContain(words);
  });

  it("one answer: the narration and four pictures made in it, put together in it with estimated subtitles", async () => {
    const t = await start();
    const scope = await t.scopeOf();
    const tools = t.app.media!.tools;
    const lines = [
      "옛날 어느 숲에 작은 등불이 살았어요.",
      "밤이 왔어요.",
      "새가 길을 잃었어요.",
      "둘은 함께 집에 갔어요.",
    ];
    const voice = (await tools.run("speech", scope, { text: lines.join(" ") })) as Answer;
    expect(voice).toMatchObject({ ok: true });
    expect(voice.output.durationSeconds).toBeGreaterThan(0);
    const pics: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = (await tools.run("image", scope, {
        prompt: `장면 ${i + 1}`,
        aspectRatio: "16:9",
        ...(pics[0] ? { referenceFileIds: [pics[0]] } : {}),
      })) as Answer;
      expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
      pics.push(r.output.fileId);
    }
    const at = times(lines, 60); // as if it were a minute (the fixture's audio is half a second)
    const fade = 0.2;
    const r = (await tools.run("compose", scope, {
      timeline: {
        clips: pics.map((fileId, i) => ({
          fileId,
          durationSec: at[i + 1]! - at[i]! + (i < 3 ? fade : 0),
          kenBurns: i % 2 ? "out" : "in",
          ...(i < 3 ? { transition: { type: "fade", durationSec: fade } } : {}),
        })),
        narration: [{ fileId: voice.output.fileId, startSec: 0 }],
        subtitles: lines.map((text, i) => ({ startSec: at[i], endSec: at[i + 1], text })),
      },
    })) as Answer;
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, output: { clips: 4 } });
  });

  it("a fifth picture is refused unpaid; the next answer makes it and uses the earlier ones, other files in between", async () => {
    const t = await start();
    const tools = t.app.media!.tools;
    const mine = await t.upload("내 사진.png", PNG);
    const scope = await t.scopeOf([mine]);
    const made: Made[] = [];
    for (let i = 0; i < 4; i++) {
      const r = (await tools.run("image", scope, { prompt: `장면 ${i + 1}` })) as Answer;
      expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
      made.push(r.output.file);
    }
    const before = t.posts.length;
    expect(await tools.run("image", scope, { prompt: "장면 5" })).toMatchObject({
      ok: false,
      code: "media_quota",
    });
    expect(t.posts.length).toBe(before); // nothing was paid for (the model's record may still be read)
    const other = await t.upload("다른 그림.png", PNG);
    const next = await t.scopeOf([other]);
    const l = t.list(next);
    // The list says neither the scene nor the story: the user's pictures are in it with the ones made here
    // (in no fixed order — files saved in the same millisecond are sorted by their random ids).
    expect(l.output.items.map((x) => x.fileId).sort()).toEqual(
      [mine, ...made.map((m) => m.fileId), other].sort(),
    );
    // Each made file is listed with its id and name together. A name leads to an id only when one file has it
    // (pictures made in the same second can share a name) — the guidance says so.
    for (const m of made) expect(l.output.content).toContain(`${m.fileId} · ${m.name}`);
    const fifth = (await tools.run("image", next, {
      prompt: "장면 5",
      referenceFileIds: [made[0]!.fileId],
    })) as Answer;
    expect(fifth, JSON.stringify(fifth)).toMatchObject({ ok: true });
    const clips = [...made.map((m) => m.fileId), fifth.output.fileId].map((fileId) => ({
      fileId,
      durationSec: 3,
    }));
    // A refusal while it is prepared has used the answer's one call: the next answer puts it together.
    const long = clips.map((c, i) => (i ? c : { ...c, durationSec: 31 }));
    expect(await tools.run("compose", next, { timeline: { clips: long } })).toMatchObject({
      ok: false,
      code: "compose_invalid_timeline",
    });
    expect(await tools.run("compose", next, { timeline: { clips } })).toMatchObject({
      ok: false,
      code: "media_quota",
    });
    const last = await t.scopeOf();
    expect(await tools.run("compose", last, { timeline: { clips } })).toMatchObject({
      ok: true,
      output: { clips: 5 },
    });
  });

  it("a full conversation: refused unpaid in this answer and in the next", async () => {
    const t = await start();
    const tools = t.app.media!.tools;
    for (let i = 0; i < FILE_LIMITS.perConversation; i += 10)
      await t.scopeOf(await Promise.all(Array.from({ length: 10 }, (_, k) => t.upload(`${i + k}.png`, PNG))));
    for (let i = 0; i < 2; i++) {
      const before = t.posts.length;
      const scope = await t.scopeOf();
      expect(await tools.run("image", scope, { prompt: "장면" })).toMatchObject({
        ok: false,
        code: "media_file_limit",
      });
      expect(t.posts.length).toBe(before);
    }
  });
});
