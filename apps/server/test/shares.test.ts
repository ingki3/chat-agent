import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_HEADER,
  type ArtifactDetail,
  CitationNotePart,
  type MessagePart,
  CreateConversationShareRequest,
  CSRF_HEADER,
  SharedByMeResponse,
  SharedView,
  UpdateShareRequest,
  type Message,
  type Run,
  type Share,
} from "@agentlee/shared";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { inProcessDocRunner, type DocRunner } from "../src/docgen/runner.js";
import { readDocx } from "./helpers/doc-parse.js";
import { artifactVersions, messages } from "../src/db/schema.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, type FakeScript } from "../src/runtime/fake.js";
import { NotConversationOwnerError } from "../src/runtime/runs.js";
import { McpTokens } from "../src/isolation/tokens.js";
import { SourceStore } from "../src/web/sources.js";
import { CitationStore } from "../src/citations/store.js";
import { projectEvent, projectPart } from "../src/shares/projection.js";
import { notifyResultSubscribers } from "../src/shares/notify.js";
import { remapParts } from "../src/shares/fork.js";
import { ShareStore } from "../src/shares/store.js";
import { snippetKey } from "../src/citations/store.js";
import { citationNote } from "../src/citations/checker.js";
import { knownSecrets } from "../src/secrets/known.js";
import { replacementOf } from "../src/secrets/serialized.js";
import { createFamily } from "./helpers/permission-matrix.js";

type App = Awaited<ReturnType<typeof buildApp>>;
const apps: App[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

const REASONING = "비밀스러운 추론 과정";
const RAW = "도구 원본 결과 9f3a";
/** Every reply thinks, calls a tool whose raw output must never reach a viewer, then answers with the input. */
const script: FakeScript = (input) => [
  { reasoning: REASONING },
  { tool: "web_fetch", ms: 1, input: { url: "https://example.com" }, output: { raw: RAW } },
  ...(input.text.includes("천천히") ? [{ delayMs: 400 }] : []),
  { text: `답: ${input.text}` },
];

async function start(o: { runner?: DocRunner; rescrub?: { delayMs: number } } = {}) {
  const db = createTestDb();
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ script }));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-share-"));
  const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
    db,
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
    sse: { heartbeatMs: 1000 },
    renderer: { render: async () => ({ ok: true, body: Buffer.from("png"), type: "image/png" }) },
    ...(o.runner ? { docs: { runner: o.runner } } : {}),
    ...(o.rescrub ? { rescrub: o.rescrub } : {}),
  });
  apps.push(app);
  app.addHook("onClose", async () => fs.rmSync(dataDir, { recursive: true, force: true }));
  const f = await createFamily(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const as = (cookie: string) => {
    const h = { host: "localhost:3000", cookie, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
    return {
      get: (url: string) => app.inject({ url, headers: { host: "localhost:3000", cookie } }),
      send: (method: "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload: object = {}) =>
        app.inject({ method, url, headers: h, payload }),
    };
  };
  const owner = as(f.cookies.owner);
  const viewer = as(f.cookies.shared);
  const stranger = as(f.cookies.stranger);
  const waitRun = async (id: string, who = owner) => {
    for (let i = 0; i < 500; i++) {
      const r = (await who.get(`/api/runs/${id}`)).json<Run>();
      if (r.endedAt !== null) return r;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("run did not finish");
  };
  /** Sends a message as the owner (or `who`, in a conversation of theirs) and waits for the reply: the user message, the reply and the run. */
  const say = async (conversationId: string, text: string, fileIds?: string[], who = owner) => {
    const r = await who.send("POST", `/api/conversations/${conversationId}/messages`, {
      text,
      ...(fileIds ? { fileIds } : {}),
    });
    expect(r.statusCode).toBe(201);
    const body = r.json<{ message: Message; assistant: Message; run: Run }>();
    await waitRun(body.run.id, who);
    return { user: body.message, assistant: body.assistant, run: body.run };
  };
  const upload = async (conversationId: string, name: string, text: string) => {
    const tmp = app.files!.tempFile();
    fs.writeFileSync(tmp, text);
    return (
      await app.files!.add({
        userId: f.users.owner.id,
        conversationId,
        uploadId: crypto.randomUUID(),
        name,
        kind: "txt",
        bytes: Buffer.byteLength(text),
        sha256: crypto.createHash("sha256").update(text).digest("hex"),
        tmp,
      })
    ).id;
  };
  const sources = new SourceStore(db);
  const citations = new CitationStore(db);
  /** A page fetched and cited by the run (as its MCP tools would store them). */
  const cite = (conversationId: string, runId: string, url: string, body: string) => {
    const scope = { userId: f.users.owner.id, conversationId, runId };
    const src = sources.addPage(scope, {
      url,
      finalUrl: url,
      title: url,
      site: "example.com",
      contentType: "text/html",
      body,
      truncated: false,
    })!;
    citations.cite(scope, { sourceId: src.id, snippet: body.slice(0, 40) });
    return src.id;
  };
  const artifactScope = (conversationId: string, runId: string) => ({
    userId: f.users.owner.id,
    conversationId,
    runId,
  });
  const share = async (conversationId: string, body: unknown) => {
    const r = await owner.send("POST", `/api/conversations/${conversationId}/shares`, body as object);
    expect(r.statusCode).toBe(201);
    return r.json<Share>();
  };
  /** Opens an SSE stream (real HTTP) and reads it. */
  const stream = async (url: string, cookie: string) => {
    const res = await fetch(`${base}${url}`, { headers: { host: "localhost:3000", cookie } });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const until = async (re: RegExp) => {
      while (!re.test(text)) {
        const { value, done } = await reader.read();
        if (done) return { text, ended: true };
        text += decoder.decode(value);
      }
      return { text, ended: false };
    };
    const rest = async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return { text, ended: true };
        text += decoder.decode(value);
      }
    };
    return { status: res.status, until, rest };
  };
  return { app, db, f, owner, viewer, stranger, say, upload, cite, artifactScope, share, stream, waitRun };
}

/**
 * The #3 world: two turns before the share. Turn 1 (the boundary) sends file F1, makes artifact A v1 and cites S1;
 * turn 2 — after the boundary, but before the share — sends F2, makes A v2 and cites S2; the owner then reverts A to
 * v1 (v3, a copy no message made).
 */
async function snapshotWorld(o: { runner?: DocRunner; rescrub?: { delayMs: number } } = {}) {
  const w = await start(o);
  const c = w.app.conversations!.create(w.f.users.owner.id, { title: "과학 보고서" });
  const f1 = await w.upload(c.id, "첫째.txt", "첫째 파일");
  const t1 = await w.say(c.id, "첫 질문 사과", [f1]);
  const { artifact } = w.app.artifacts!.create(w.artifactScope(c.id, t1.run.id), {
    kind: "html",
    title: "표 v1",
    content: "<p>v1</p>",
  });
  const s1 = w.cite(
    c.id,
    t1.run.id,
    "https://a.example/1",
    "사과는 빨갛고 둥근 과일이며 여름에 많이 난다고 한다.",
  );
  const f2 = await w.upload(c.id, "둘째.txt", "둘째 파일");
  const t2 = await w.say(c.id, "둘째 질문 바나나", [f2]);
  w.app.artifacts!.update(w.artifactScope(c.id, t2.run.id), artifact.id, { content: "<p>v2</p>" });
  const s2 = w.cite(
    c.id,
    t2.run.id,
    "https://b.example/2",
    "바나나는 노랗고 길쭉한 과일이며 열대에서 자란다고 한다.",
  );
  // The owner restores v1 as v3 before sharing: made by no message, so not in a snapshot either.
  w.app.artifacts!.revert(artifact.id, 1);
  const share = await w.share(c.id, {
    target: { audience: "users", userIds: [w.f.users.shared.id] },
    mode: "snapshot",
    boundaryMessageId: t1.assistant.id,
  });
  return { ...w, c, f1, f2, t1, t2, a: artifact.id, s1, s2, share };
}

/** Each turn's answer cites its page (the note the run's end would write): S1 in turn 1, S2 in turn 2. */
function citeInNotes(w: Awaited<ReturnType<typeof snapshotWorld>>) {
  // Each note entry stands for the citation row its run registered (#186 review 2차: the whole passage is there).
  const row = (sourceId: string) =>
    (w.db.$client.prepare("select id from citations where source_id = ?").get(sourceId) as { id: string }).id;
  const note = (n: number, sourceId: string, url: string) => ({
    type: "citation_note",
    missing: [],
    markers: [],
    citations: [
      {
        n,
        status: "verified",
        sourceId,
        title: url,
        site: "example.com",
        url,
        publishedAt: null,
        quote: "인용",
        citationId: row(sourceId),
      },
    ],
  });
  for (const [m, src, url] of [
    [w.t1.assistant, w.s1, "https://a.example/1"],
    [w.t2.assistant, w.s2, "https://b.example/2"],
  ] as const)
    w.db
      .update(messages)
      .set({ parts: [...(m.parts as object[]), note(1, src, url)] as Message["parts"] })
      .where(eq(messages.id, m.id))
      .run();
}

/** A doc runner held until `release()`; `started()` once a run is waiting. */
function heldRunner() {
  let release: () => void = () => {};
  const gate = new Promise<void>((res) => (release = res));
  let begun: () => void = () => {};
  const started = new Promise<void>((res) => (begun = res));
  const runner: DocRunner = async (job) => {
    begun();
    await gate;
    return inProcessDocRunner()(job);
  };
  return { runner, started, release: () => release() };
}

const ids = (xs: { id: string }[]) => xs.map((x) => x.id).sort();

describe("family sharing — snapshot scope (#29, decision #3)", () => {
  it("shows the boundary's messages and only what they brought; everything else is 403", async () => {
    const w = await snapshotWorld();
    const { viewer, c } = w;
    const msgs = (await viewer.get(`/api/conversations/${c.id}/messages`)).json<{ items: Message[] }>().items;
    expect(msgs.map((m) => m.id)).toEqual([w.t1.user.id, w.t1.assistant.id]);
    const raw = JSON.stringify(msgs);
    expect(raw).not.toContain(REASONING);
    expect(raw).not.toContain(RAW);
    expect(raw).toContain("tool_call"); // what was called stays visible (FR-3.4)

    // Messages after the boundary.
    for (const m of [w.t2.user, w.t2.assistant])
      expect((await viewer.get(`/api/conversations/${c.id}/messages/${m.id}/versions`)).statusCode).toBe(403);
    // Files: F1 (sent with the boundary's turn) only; F2 existed before the share but came after the boundary.
    expect(ids((await viewer.get(`/api/conversations/${c.id}/files`)).json().items)).toEqual([w.f1]);
    expect((await viewer.get(`/api/files/${w.f1}/content`)).statusCode).toBe(200);
    for (const url of [`/api/files/${w.f2}`, `/api/files/${w.f2}/content`])
      expect((await viewer.get(url)).statusCode).toBe(403);
    // Artifact: v1 only — v2 was made by turn 2 before the share.
    const detail = (await viewer.get(`/api/artifacts/${w.a}`)).json<{
      latestVersion: number;
      versions: { version: number }[];
    }>();
    expect(detail.latestVersion).toBe(1);
    expect(detail.versions.map((v) => v.version)).toEqual([1]);
    for (const tail of ["raw", "download", "png", "pdf"]) {
      expect((await viewer.get(`/a/${w.a}/v/1/${tail}`)).statusCode).toBe(200);
      expect((await viewer.get(`/a/${w.a}/v/2/${tail}`)).statusCode).toBe(403);
      expect((await viewer.get(`/a/${w.a}/v/3/${tail}`)).statusCode).toBe(403);
    }
    expect((await viewer.get(`/api/artifacts/${w.a}/versions/2`)).statusCode).toBe(403);
    // Sources: the ones the boundary's turn cited; S2 (turn 2) is not there.
    expect(ids((await viewer.get(`/api/conversations/${c.id}/sources`)).json().items)).toEqual([w.s1]);
    // The run of turn 2 is not followed either.
    expect((await viewer.get(`/api/runs/${w.t2.run.id}`)).statusCode).toBe(403);
    expect((await viewer.get(`/api/runs/${w.t1.run.id}`)).statusCode).toBe(200);
  });

  it("stays frozen: later uploads, versions and edits are 403, and the edited message keeps its shared text", async () => {
    const w = await snapshotWorld();
    const { viewer, owner, c } = w;
    const f3 = await w.upload(c.id, "셋째.txt", "셋째 파일");
    const t3 = await w.say(c.id, "셋째 질문", [f3]);
    w.app.artifacts!.update(w.artifactScope(c.id, t3.run.id), w.a, { content: "<p>v3</p>" });
    for (const url of [`/api/files/${f3}`, `/api/files/${f3}/content`, `/a/${w.a}/v/4/raw`])
      expect((await viewer.get(url)).statusCode).toBe(403);
    // An edit of a message inside the boundary: a new revision, not in the snapshot.
    const edited = await owner.send("POST", `/api/conversations/${c.id}/messages/${w.t1.user.id}/edit`, {
      lastSeq: 9999,
      text: "고친 질문",
    });
    expect(edited.statusCode).toBe(200);
    const newId = edited.json<{ message: Message; run: Run }>().message.id;
    await w.waitRun(edited.json<{ run: Run }>().run.id);
    expect((await viewer.get(`/api/conversations/${c.id}/messages/${newId}/versions`)).statusCode).toBe(403);
    const msgs = (await viewer.get(`/api/conversations/${c.id}/messages`)).json<{ items: Message[] }>().items;
    expect(msgs.map((m) => m.id)).toEqual([w.t1.user.id, w.t1.assistant.id]);
    expect(JSON.stringify(msgs)).toContain("첫 질문 사과");
    expect(JSON.stringify(msgs)).not.toContain("고친 질문");
    // The file sent with the edited message moved to the new revision; the snapshot still holds it.
    expect((await viewer.get(`/api/files/${w.f1}/content`)).statusCode).toBe(200);
    // The frozen list cannot be changed, even by SQL.
    expect(() => w.db.$client.prepare("update share_snapshots set revision = 99").run()).toThrow(/immutable/);
  });

  it("every read path matches the projection list (view, raw, download, search, fork/export bundle)", async () => {
    const w = await snapshotWorld();
    const { viewer, app, c } = w;
    const s = app.sharing!.store.get(w.share.id)!;
    const p = app.sharing!.project(s, w.f.users.shared.id)!;
    expect(p).not.toBeNull();
    const msgs = (await viewer.get(`/api/conversations/${c.id}/messages`)).json<{ items: Message[] }>().items;
    expect(msgs.map((m) => m.id).sort()).toEqual([...p.messages].sort());
    const files = (await viewer.get(`/api/conversations/${c.id}/files`)).json<{ items: { id: string }[] }>()
      .items;
    expect(ids(files)).toEqual([...p.files].sort());
    const arts = (await viewer.get(`/api/conversations/${c.id}/artifacts`)).json<{
      items: { id: string }[];
    }>().items;
    expect(ids(arts)).toEqual([...p.versions.keys()].sort());
    const srcs = (await viewer.get(`/api/conversations/${c.id}/sources`)).json<{ items: { id: string }[] }>()
      .items;
    expect(ids(srcs)).toEqual([...p.sources].sort());
    // Every file / version of the conversation: 200 exactly when it is in the projection.
    for (const fileId of [w.f1, w.f2])
      for (const url of [`/api/files/${fileId}`, `/api/files/${fileId}/content`])
        expect((await viewer.get(url)).statusCode).toBe(p.files.has(fileId) ? 200 : 403);
    for (const v of [1, 2, 3])
      for (const tail of ["raw", "download", "png"])
        expect((await viewer.get(`/a/${w.a}/v/${v}/${tail}`)).statusCode).toBe(
          p.versions.get(w.a)?.has(v) ? 200 : 403,
        );
    // The shared view, and the bundle that forks (#52), exports and references (#26) must use: the same list.
    const view = SharedView.parse((await viewer.get(`/api/shares/${w.share.id}/view`)).json());
    const bundle = app.sharing!.bundle(s, p);
    expect(view.messages).toEqual(bundle.messages);
    expect(ids(view.messages)).toEqual([...p.messages].sort());
    expect(ids(view.files)).toEqual([...p.files].sort());
    expect(view.artifacts.map((a) => [a.id, a.versions])).toEqual([[w.a, [1]]]);
    expect(ids(view.sources)).toEqual([...p.sources].sort());
    expect(JSON.stringify(view)).not.toContain(REASONING);
    expect(JSON.stringify(view)).not.toContain(RAW);
    // Search: what the shared messages say finds it; what only later messages say does not.
    const search = async (q: string) =>
      (await viewer.get(`/api/shared-with-me?q=${encodeURIComponent(q)}`)).json<{ items: { id: string }[] }>()
        .items;
    expect(ids(await search("사과"))).toEqual([w.share.id]);
    expect(await search("바나나")).toEqual([]);
    expect(await search(REASONING)).toEqual([]);
    // The stranger (not a target) sees none of it.
    expect((await w.stranger.get(`/api/conversations/${c.id}/messages`)).statusCode).toBe(403);
    expect((await w.stranger.get(`/api/shared-with-me`)).json().items).toEqual([]);
  });

  it("#234: a later fetch of a cited page never changes what a snapshot or the references show", async () => {
    const w = await snapshotWorld();
    const { viewer, c } = w;
    citeInNotes(w);
    const before = await viewer.get(`/api/conversations/${c.id}/references?style=apa`);
    const beforeTxt = await viewer.get(`/api/conversations/${c.id}/references/download?style=apa&format=txt`);
    // The owner's next turn fetches the same address again: it now ends elsewhere and has another title.
    const again = new SourceStore(w.db).addPage(
      { userId: w.f.users.owner.id, conversationId: c.id, runId: "later" },
      {
        url: "https://a.example/1",
        finalUrl: "https://a.example/moved",
        title: "바뀐 제목",
        site: "moved.example",
        contentType: "text/html",
        body: "사과는 빨갛고 둥근 과일이며 여름에 많이 난다고 한다.",
        truncated: false,
      },
    )!;
    expect(again.id).not.toBe(w.s1);
    const row = new SourceStore(w.db).get(c.id, w.s1)!;
    expect([row.finalUrl, row.title]).toEqual(["https://a.example/1", "https://a.example/1"]);
    const after = await viewer.get(`/api/conversations/${c.id}/references?style=apa`);
    expect(after.json()).toEqual(before.json());
    const afterTxt = await viewer.get(`/api/conversations/${c.id}/references/download?style=apa&format=txt`);
    expect(afterTxt.body).toBe(beforeTxt.body);
    expect(afterTxt.body).not.toContain("moved");
    // The snapshot's messages still name the original page.
    const res = await viewer.get(`/api/conversations/${c.id}/messages`);
    expect(res.statusCode).toBe(200);
    const msgs = JSON.stringify(res.json());
    expect(msgs).toContain("https://a.example/1");
    expect(msgs).not.toContain("바뀐 제목");
    // A viewer's source list and view read only their visible rows — never every stored version's text (#234 19차).
    const list = vi.spyOn(SourceStore.prototype, "list");
    const byIds = vi.spyOn(SourceStore.prototype, "listByIds");
    const shown = await viewer.get(`/api/conversations/${c.id}/sources`);
    expect(shown.statusCode).toBe(200);
    expect(shown.json<{ items: { id: string }[] }>().items.map((x) => x.id)).toEqual([w.s1]);
    expect(list).not.toHaveBeenCalled();
    expect(byIds).toHaveBeenCalled();
    list.mockRestore();
    byIds.mockRestore();
    expect(msgs).not.toContain("a.example/moved");
  });

  it("the reference export (#26) of a shared viewer lists what their projection cites only", async () => {
    const w = await snapshotWorld();
    const { viewer, owner, c } = w;
    citeInNotes(w);
    const list = async (who: typeof viewer) => {
      const r = await who.get(`/api/conversations/${c.id}/references?style=apa`);
      return { status: r.statusCode, text: r.statusCode === 200 ? r.json<{ text: string }>().text : "" };
    };
    const mine = await list(owner);
    expect(mine.text).toContain("https://a.example/1");
    expect(mine.text).toContain("https://b.example/2");
    // The snapshot ends at turn 1: turn 2's source is not the viewer's, in the list or the file.
    const theirs = await list(viewer);
    expect(theirs.status).toBe(200);
    expect(theirs.text).toContain("https://a.example/1");
    expect(theirs.text).not.toContain("b.example");
    const txt = await viewer.get(`/api/conversations/${c.id}/references/download?style=apa&format=txt`);
    expect(txt.statusCode).toBe(200);
    expect(txt.body).toContain("https://a.example/1");
    expect(txt.body).not.toContain("b.example");
    expect((await list(w.stranger)).status).toBe(403);
    // Revoked: nothing at once.
    expect((await owner.send("DELETE", `/api/shares/${w.share.id}`)).statusCode).toBe(200);
    expect((await list(viewer)).status).toBe(403);
  });

  it("a .docx export follows the projection as it is when the file is done (review #117 round 4)", async () => {
    // Narrowed while the worker ran: snapshot (turn 1) + live (everything); the live one is revoked mid-way.
    const held = heldRunner();
    const w = await snapshotWorld({ runner: held.runner });
    citeInNotes(w);
    const live = (
      await w.owner.send("POST", `/api/conversations/${w.c.id}/shares`, {
        target: { audience: "users", userIds: [w.f.users.shared.id] },
        mode: "live",
      })
    ).json<Share>();
    const url = `/api/conversations/${w.c.id}/references/download?style=apa&format=docx`;
    const pending = w.viewer.get(url);
    await held.started;
    expect((await w.owner.send("DELETE", `/api/shares/${live.id}`)).statusCode).toBe(200);
    held.release();
    const r = await pending;
    expect(r.statusCode, r.body).toBe(200);
    const text = (await readDocx(r.rawPayload)).paragraphs.join("\n");
    expect(text).toContain("https://a.example/1");
    expect(text).not.toContain("b.example");
  });

  it("a .docx export of a share revoked while the worker ran is refused", async () => {
    const held = heldRunner();
    const w = await snapshotWorld({ runner: held.runner });
    citeInNotes(w);
    const pending = w.viewer.get(`/api/conversations/${w.c.id}/references/download?style=apa&format=docx`);
    await held.started;
    expect((await w.owner.send("DELETE", `/api/shares/${w.share.id}`)).statusCode).toBe(200);
    held.release();
    expect((await pending).statusCode).toBe(403);
  });

  it("a schedule's result marker is the owner's: a viewer never sees it (review #117 round 4)", async () => {
    const w = await snapshotWorld();
    // A new result after the boundary (the schedule handler's mark).
    w.app.conversations!.markNewResult(w.c.id, w.t2.assistant.id);
    expect((await w.owner.get(`/api/conversations/${w.c.id}`)).json()).toMatchObject({
      newResult: true,
      newResultMessageId: w.t2.assistant.id,
    });
    expect((await w.viewer.get(`/api/conversations/${w.c.id}`)).json()).toMatchObject({
      newResult: false,
      newResultMessageId: null,
    });
  });

  it("says who owns it: the owner's screens manage it, a shared reader's do not (review #119)", async () => {
    const w = await snapshotWorld();
    expect((await w.owner.get(`/api/conversations/${w.c.id}`)).json()).toMatchObject({ owned: true });
    expect((await w.viewer.get(`/api/conversations/${w.c.id}`)).json()).toMatchObject({ owned: false });
    const mine = (await w.owner.get("/api/conversations")).json<{ items: { owned?: boolean }[] }>().items;
    expect(mine.every((c) => c.owned === true)).toBe(true);
  });

  it("a snapshot needs a finished boundary message of the conversation", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const other = w.app.conversations!.create(w.f.users.owner.id);
    const t = await w.say(other.id, "다른 대화");
    const target = { audience: "family" };
    const r = await w.owner.send("POST", `/api/conversations/${c.id}/shares`, {
      target,
      mode: "snapshot",
      boundaryMessageId: t.assistant.id,
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("share_boundary_not_found");
    for (const body of [
      { target, mode: "snapshot" },
      { target, mode: "live", boundaryMessageId: t.assistant.id },
    ])
      expect((await w.owner.send("POST", `/api/conversations/${c.id}/shares`, body)).statusCode).toBe(400);
  });
});

describe("family sharing — live share, projection of parts and events (#29)", () => {
  it("includes new messages but never reasoning or raw tool results, in the API and the stream", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    await w.say(c.id, "첫 질문");
    await w.share(c.id, { target: { audience: "family" }, mode: "live" });
    const r = await w.owner.send("POST", `/api/conversations/${c.id}/messages`, { text: "천천히 둘째" });
    const run = r.json<{ run: Run; assistant: Message }>();
    const s = await w.stream(`/api/runs/${run.run.id}/events`, w.f.cookies.shared);
    expect(s.status).toBe(200);
    const end = await s.rest();
    expect(end.text).toContain("event: done");
    expect(end.text).toContain("tool_end");
    expect(end.text).not.toContain(RAW);
    expect(end.text).not.toContain(REASONING);
    const msgs = (await w.viewer.get(`/api/conversations/${c.id}/messages`)).json<{ items: Message[] }>()
      .items;
    expect(msgs).toHaveLength(4);
    expect(JSON.stringify(msgs)).toContain("답: 천천히 둘째");
    expect(JSON.stringify(msgs)).not.toContain(RAW);
    // The owner still gets the tool output (only viewers are cut).
    const own = (await w.owner.get(`/api/conversations/${c.id}/messages`)).json<{ items: Message[] }>().items;
    expect(JSON.stringify(own)).toContain(RAW);
  });

  it("projectPart / projectEvent drop reasoning and raw tool output", () => {
    expect(projectPart({ type: "reasoning", text: "x" })).toBeNull();
    expect(projectPart({ type: "tool_result", callId: "c", output: { raw: 1 }, isError: true })).toEqual({
      type: "tool_result",
      callId: "c",
      output: null,
    });
    expect(projectEvent({ type: "tool_end", messageId: "m", callId: "c", output: "raw" })).toEqual({
      type: "tool_end",
      messageId: "m",
      callId: "c",
    });
    expect(
      projectEvent({
        type: "part_update",
        messageId: "m",
        partIndex: 1,
        part: { type: "tool_result", callId: "c", output: "raw" },
      }),
    ).toMatchObject({ part: { output: null } });
  });
});

describe("family sharing — revoke and change of target take effect at once (#29)", () => {
  async function liveWorld() {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const f1 = await w.upload(c.id, "자료.txt", "자료");
    const t1 = await w.say(c.id, "질문", [f1]);
    const { artifact } = w.app.artifacts!.create(w.artifactScope(c.id, t1.run.id), {
      kind: "html",
      title: "결과",
      content: "<p>x</p>",
    });
    const share = await w.share(c.id, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "live",
    });
    const urls = [
      `/api/conversations/${c.id}`,
      `/api/conversations/${c.id}/messages`,
      `/api/conversations/${c.id}/files`,
      `/api/conversations/${c.id}/artifacts`,
      `/api/conversations/${c.id}/sources`,
      `/api/conversations/${c.id}/active-run`,
      `/api/files/${f1}`,
      `/api/files/${f1}/content`,
      `/api/artifacts/${artifact.id}`,
      `/api/artifacts/${artifact.id}/versions/1`,
      `/a/${artifact.id}`,
      `/a/${artifact.id}/v/1/raw`,
      `/a/${artifact.id}/v/1/download`,
      `/a/${artifact.id}/v/1/png`,
      `/api/runs/${t1.run.id}`,
      `/api/shares/${share.id}/view`,
    ];
    return { ...w, c, share, urls };
  }

  it("revoke: every URL is 403 right after, and open streams close", async () => {
    const w = await liveWorld();
    for (const u of w.urls) expect([u, (await w.viewer.get(u)).statusCode]).toEqual([u, 200]);
    const shareStream = await w.stream(`/api/shares/${w.share.id}/events`, w.f.cookies.shared);
    await shareStream.until(/event: ready/);
    // A run being written while the share is revoked: its stream to the viewer closes too.
    const r = await w.owner.send("POST", `/api/conversations/${w.c.id}/messages`, { text: "천천히 길게" });
    const runStream = await w.stream(`/api/runs/${r.json<{ run: Run }>().run.id}/events`, w.f.cookies.shared);
    await runStream.until(/event: (delta|tool_start)/);
    const del = await w.owner.send("DELETE", `/api/shares/${w.share.id}`);
    expect(del.statusCode).toBe(200);
    expect(del.json<Share>().revokedAt).not.toBeNull();
    const ended = await shareStream.rest();
    expect(ended.text).toMatch(/event: revoked/);
    expect(ended.ended).toBe(true);
    const runEnded = await runStream.rest();
    expect(runEnded.ended).toBe(true);
    expect(runEnded.text).not.toContain("event: done");
    for (const u of w.urls) expect([u, (await w.viewer.get(u)).statusCode]).toEqual([u, 403]);
    expect((await w.viewer.get(`/api/shared-with-me`)).json().items).toEqual([]);
    // The owner keeps everything.
    for (const u of w.urls.filter((x) => !x.includes("/shares/")))
      expect((await w.owner.get(u)).statusCode).toBe(200);
  });

  it("a share stream whose own read fails closes only itself; later listeners of the change still run (#273 r2)", async () => {
    const w = await liveWorld();
    const s = await w.stream(`/api/shares/${w.share.id}/events`, w.f.cookies.shared);
    await s.until(/event: ready/);
    const heard: string[] = [];
    const later = (e: { id: string }) => heard.push(e.id);
    w.app.appEvents.on("resource-access-changed", later);
    const store = w.app.sharing!.store;
    const real = store.get.bind(store);
    const spy = vi.spyOn(store, "get").mockImplementation((id: string) => {
      if (id === w.share.id) throw new Error("injected share read failure");
      return real(id);
    });
    try {
      w.app.appEvents.emit("resource-access-changed", { kind: "share", id: w.share.id, scope: w.c.id });
    } finally {
      spy.mockRestore();
      w.app.appEvents.off("resource-access-changed", later);
    }
    expect(heard).toEqual([w.share.id]);
    expect((await s.rest()).text).toMatch(/event: revoked/);
    // Nothing changed: the viewer still reads it.
    expect((await w.viewer.get(`/api/shares/${w.share.id}/view`)).statusCode).toBe(200);
  });

  it("changing who it is for closes the old viewer's stream and opens it for the new one", async () => {
    const w = await liveWorld();
    const s = await w.stream(`/api/shares/${w.share.id}/events`, w.f.cookies.shared);
    await s.until(/event: ready/);
    expect((await w.stranger.get(`/api/conversations/${w.c.id}`)).statusCode).toBe(403);
    const r = await w.owner.send("PATCH", `/api/shares/${w.share.id}`, {
      target: { audience: "users", userIds: [w.f.users.stranger.id] },
    });
    expect(r.statusCode).toBe(200);
    expect((await s.rest()).text).toMatch(/event: revoked/);
    // Each account is told once, when the share first reaches it (FR-14.5): who and what, no content.
    const inbox = (id: string) =>
      w.db.$client.prepare("select kind, url, body from notifications where user_id = ?").all(id) as {
        kind: string;
        url: string;
        body: string;
      }[];
    expect(inbox(w.f.users.shared.id)).toEqual([
      expect.objectContaining({ kind: "share_received", url: `/shared/${w.share.id}` }),
    ]);
    expect(inbox(w.f.users.stranger.id)).toEqual([expect.objectContaining({ kind: "share_received" })]);
    expect(inbox(w.f.users.owner.id)).toEqual([]);
    for (const u of w.urls) {
      expect([u, (await w.viewer.get(u)).statusCode]).toEqual([u, 403]);
      expect([u, (await w.stranger.get(u)).statusCode]).toEqual([u, 200]);
    }
  });

  it("the owner's notice says downloads and forks are not taken back", async () => {
    const { SHARE_REVOKE_NOTICE } = await import("@agentlee/shared");
    expect(SHARE_REVOKE_NOTICE).toMatch(/내려받은 파일/);
    expect(SHARE_REVOKE_NOTICE).toMatch(/사본/);
  });
});

describe("family sharing — the owner must be active (#29)", () => {
  it("a deactivated owner's shares reach no one (streams close); reactivating restores them", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const t1 = await w.say(c.id, "질문");
    const share = await w.share(c.id, { target: { audience: "family" }, mode: "live" });
    const { artifact } = w.app.artifacts!.create(w.artifactScope(c.id, t1.run.id), {
      kind: "html",
      title: "결과",
      content: "<p>x</p>",
    });
    const shareStream = await w.stream(`/api/shares/${share.id}/events`, w.f.cookies.shared);
    await shareStream.until(/event: ready/);
    const artStream = await w.stream(`/api/artifacts/${artifact.id}/access`, w.f.cookies.shared);
    await artStream.until(/event: ready/);
    w.app.users!.deactivate(w.f.users.owner.id);
    expect((await shareStream.rest()).text).toMatch(/event: revoked/);
    expect((await artStream.rest()).text).toMatch(/event: revoked/);
    for (const u of [
      `/api/conversations/${c.id}`,
      `/api/conversations/${c.id}/messages`,
      `/a/${artifact.id}/v/1/raw`,
    ])
      expect([u, (await w.viewer.get(u)).statusCode]).toEqual([u, 403]);
    expect((await w.viewer.get("/api/shared-with-me")).json().items).toEqual([]);
    // Inactive, not revoked: reactivating the account (by the admin, directly in the database for now) restores it.
    w.db.$client.prepare("update users set active = 1 where id = ?").run(w.f.users.owner.id);
    expect((await w.viewer.get(`/api/conversations/${c.id}`)).statusCode).toBe(200);
    expect((await w.viewer.get(`/a/${artifact.id}/v/1/raw`)).statusCode).toBe(200);
  });
});

describe("family sharing — artifact access stream (#29)", () => {
  it("ends at once for the owner and closes for a viewer the moment the share goes", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const t1 = await w.say(c.id, "질문");
    const { artifact } = w.app.artifacts!.create(w.artifactScope(c.id, t1.run.id), {
      kind: "html",
      title: "결과",
      content: "<p>x</p>",
    });
    const own = await w.stream(`/api/artifacts/${artifact.id}/access`, w.f.cookies.owner);
    const ownEnd = await own.rest();
    expect(ownEnd.text).toMatch(/event: owner/);
    expect(ownEnd.ended).toBe(true);
    const r = await w.owner.send("POST", `/api/artifacts/${artifact.id}/shares`, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "live",
    });
    const s = await w.stream(`/api/artifacts/${artifact.id}/access`, w.f.cookies.shared);
    await s.until(/event: ready/);
    await w.owner.send("DELETE", `/api/shares/${r.json<Share>().id}`);
    const end = await s.rest();
    expect(end.text).toMatch(/event: revoked/);
    expect(end.ended).toBe(true);
  });
});

describe("family sharing — targets are family accounts only (#29, FR-14.7)", () => {
  it("refuses an email address anywhere, and unknown, inactive or own accounts", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const post = (body: object) => w.owner.send("POST", `/api/conversations/${c.id}/shares`, body);
    const emails = [
      { target: { audience: "users", userIds: ["mom@example.com"] }, mode: "live" },
      { target: { audience: "users", userIds: [w.f.users.shared.id], email: "x@example.com" }, mode: "live" },
      { target: { audience: "users", emails: ["x@example.com"] }, mode: "live" },
      { target: { audience: "family" }, mode: "live", email: "x@example.com" },
      { target: { audience: "email", email: "x@example.com" }, mode: "live" },
      { target: "x@example.com", mode: "live" },
    ];
    for (const body of emails) {
      const r = await post(body);
      expect([JSON.stringify(body), r.statusCode]).toEqual([JSON.stringify(body), 400]);
    }
    // The request schemas themselves take no email at all.
    expect(CreateConversationShareRequest.safeParse(emails[0]).success).toBe(false);
    expect(UpdateShareRequest.safeParse({ target: { audience: "users", userIds: ["a@b.c"] } }).success).toBe(
      false,
    );
    const deactivated = w.app.users!.create({
      email: "gone@matrix.test",
      name: "gone",
      role: "member",
      passwordHash: "x",
    });
    w.app.users!.deactivate(deactivated.id);
    for (const id of [crypto.randomUUID(), deactivated.id, w.f.users.owner.id]) {
      const r = await post({ target: { audience: "users", userIds: [id] }, mode: "live" });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe("invalid_share_target");
    }
    const ok = await post({ target: { audience: "users", userIds: [w.f.users.shared.id] }, mode: "live" });
    expect(ok.statusCode).toBe(201);
    const patched = await w.owner.send("PATCH", `/api/shares/${ok.json<Share>().id}`, {
      target: { audience: "users", userIds: ["mom@example.com"] },
    });
    expect(patched.statusCode).toBe(400);
    // No one chosen is never "the whole family": an empty list is refused, on create and on change.
    expect((await post({ target: { audience: "users", userIds: [] }, mode: "live" })).statusCode).toBe(400);
    const emptied = await w.owner.send("PATCH", `/api/shares/${ok.json<Share>().id}`, {
      target: { audience: "users", userIds: [] },
    });
    expect(emptied.statusCode).toBe(400);
    const still = (await w.owner.get(`/api/shares/${ok.json<Share>().id}`)).json<Share>();
    expect(still.audience).toBe("users");
    expect(still.targets.map((t) => t.id)).toEqual([w.f.users.shared.id]);
    // The picker lists names, never emails.
    const targets = await w.owner.get("/api/share-targets");
    expect(targets.body).not.toContain("@");
    expect(targets.json().items.map((t: { id: string }) => t.id)).not.toContain(w.f.users.owner.id);
  });

  it("a family share reaches every active account but the owner — the admin too, never a deactivated one", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    await w.say(c.id, "가족 모두에게");
    await w.share(c.id, { target: { audience: "family" }, mode: "live" });
    for (const cookie of [w.f.cookies.shared, w.f.cookies.stranger, w.f.cookies.admin])
      expect(
        (
          await w.app.inject({
            url: `/api/conversations/${c.id}`,
            headers: { host: "localhost:3000", cookie },
          })
        ).statusCode,
      ).toBe(200);
    w.app.users!.deactivate(w.f.users.stranger.id);
    const s = w.app.sharing!.store.ofItem("conversation", c.id)[0]!;
    expect(w.app.sharing!.targets(s).sort()).toEqual([w.f.users.shared.id, w.f.users.admin.id].sort());
  });
});

describe("family sharing — a viewer is read-only (#29)", () => {
  it("refuses every write API, a run and the MCP scope to the viewer", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const f1 = await w.upload(c.id, "자료.txt", "자료");
    const t1 = await w.say(c.id, "질문", [f1]);
    const { artifact } = w.app.artifacts!.create(w.artifactScope(c.id, t1.run.id), {
      kind: "html",
      title: "결과",
      content: "<p>x</p>",
    });
    const share = await w.share(c.id, { target: { audience: "family" }, mode: "live" });
    const runsBefore = w.db.$client.prepare("select count(*) as n from runs").get() as { n: number };
    const writes: [Parameters<typeof w.viewer.send>[0], string, object][] = [
      ["POST", `/api/conversations/${c.id}/messages`, { text: "끼어들기" }],
      ["POST", `/api/conversations/${c.id}/messages/${t1.user.id}/edit`, { lastSeq: 9999, text: "바꾸기" }],
      ["POST", `/api/conversations/${c.id}/messages/${t1.assistant.id}/regenerate`, {}],
      ["PATCH", `/api/conversations/${c.id}`, { title: "내 것" }],
      ["PUT", `/api/conversations/${c.id}/settings`, { runtime: "codex" }],
      ["POST", `/api/conversations/${c.id}/fallback-notice/consume`, {}],
      ["DELETE", `/api/conversations/${c.id}`, {}],
      ["POST", `/api/runs/${t1.run.id}/interrupt`, {}],
      ["DELETE", `/api/files/${f1}`, {}],
      ["POST", `/api/artifacts/${artifact.id}/revert`, { version: 1 }],
      ["POST", `/api/conversations/${c.id}/shares`, { target: { audience: "family" }, mode: "live" }],
      ["POST", `/api/artifacts/${artifact.id}/shares`, { target: { audience: "family" }, mode: "live" }],
      ["PATCH", `/api/shares/${share.id}`, { target: { audience: "family" } }],
      ["DELETE", `/api/shares/${share.id}`, {}],
    ];
    for (const [method, url, body] of writes) {
      const r = await w.viewer.send(method, url, body);
      expect([method, url, r.statusCode]).toEqual([method, url, 403]);
    }
    const upload = await w.app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/files`,
      headers: {
        host: "localhost:3000",
        cookie: w.f.cookies.shared,
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        "content-type": "application/octet-stream",
        "x-file-name": "a.txt",
      },
      payload: Buffer.from("x"),
    });
    expect(upload.statusCode).toBe(403);
    expect((w.db.$client.prepare("select count(*) as n from runs").get() as { n: number }).n).toBe(
      runsBefore.n,
    );
    // Past every route: the run manager itself refuses a run by someone who does not own the conversation, so no
    // run — and no MCP token, which only runs get — ever exists for the viewer.
    expect(() =>
      w.app.runs!.begin({
        conversationId: c.id,
        userId: w.f.users.shared.id,
        prepare: () => ({
          user: null,
          assistant: w.app.conversations!.append(c.id, { role: "assistant", parts: [] }),
        }),
      }),
    ).toThrow(NotConversationOwnerError);
    const tokens = new McpTokens();
    const scope = {
      userId: w.f.users.owner.id,
      conversationId: c.id,
      runId: t1.run.id,
      expiresAt: Date.now() + 1000,
    };
    expect(tokens.allows(scope, { userId: w.f.users.shared.id, conversationId: c.id })).toBe(false);
    // Still shared and readable after all those refusals.
    expect((await w.viewer.get(`/api/conversations/${c.id}`)).statusCode).toBe(200);
    const conv = (await w.viewer.get(`/api/conversations/${c.id}`)).json();
    expect(conv.settings).toBeNull();
  });
});

describe("family sharing — artifact shares (#29, FR-14.4)", () => {
  it("opens the artifact only, never its conversation; a snapshot freezes its versions", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const t1 = await w.say(c.id, "차트");
    const scope = w.artifactScope(c.id, t1.run.id);
    const { artifact } = w.app.artifacts!.create(scope, { kind: "html", title: "차트", content: "<p>1</p>" });
    const r = await w.owner.send("POST", `/api/artifacts/${artifact.id}/shares`, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "snapshot",
    });
    expect(r.statusCode).toBe(201);
    w.app.artifacts!.update(scope, artifact.id, { content: "<p>2</p>" });
    expect((await w.viewer.get(`/a/${artifact.id}/v/1/raw`)).statusCode).toBe(200);
    expect((await w.viewer.get(`/a/${artifact.id}/v/2/raw`)).statusCode).toBe(403);
    expect((await w.viewer.get(`/api/artifacts/${artifact.id}`)).json().latestVersion).toBe(1);
    for (const u of [
      `/api/conversations/${c.id}`,
      `/api/conversations/${c.id}/messages`,
      `/api/runs/${t1.run.id}`,
    ])
      expect((await w.viewer.get(u)).statusCode).toBe(403);
    const view = SharedView.parse((await w.viewer.get(`/api/shares/${r.json<Share>().id}/view`)).json());
    expect(view.conversation).toBeNull();
    expect(view.artifacts.map((a) => a.versions)).toEqual([[1]]);
  });

  it("a shared document artifact downloads its own file only — live and snapshot alike", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const other = await w.upload(c.id, "다른.txt", "다른 파일");
    const t1 = await w.say(c.id, "보고서 만들어 줘", [other]);
    const doc1 = await w.upload(c.id, "보고서.pdf", "%PDF v1");
    const doc2 = await w.upload(c.id, "보고서2.pdf", "%PDF v2");
    const scope = w.artifactScope(c.id, t1.run.id);
    const ref = (fileId: string) => ({ fileId, name: "보고서.pdf", mimeType: "application/pdf" });
    const { artifact } = w.app.artifacts!.create(scope, {
      kind: "document",
      title: "보고서",
      document: ref(doc1),
    });
    // `shared` gets a snapshot (v1 only), `stranger` a live share (every version).
    const post = (userId: string, mode: string) =>
      w.owner.send("POST", `/api/artifacts/${artifact.id}/shares`, {
        target: { audience: "users", userIds: [userId] },
        mode,
      });
    expect((await post(w.f.users.shared.id, "snapshot")).statusCode).toBe(201);
    expect((await post(w.f.users.stranger.id, "live")).statusCode).toBe(201);
    w.app.artifacts!.update(scope, artifact.id, { document: ref(doc2) });
    const content = async (who: typeof w.viewer, id: string) =>
      (await who.get(`/api/files/${id}/content`)).statusCode;
    expect(await content(w.viewer, doc1)).toBe(200);
    expect(await content(w.viewer, doc2)).toBe(403); // the version after the snapshot
    expect(await content(w.viewer, other)).toBe(403); // another file of the conversation
    expect(await content(w.stranger, doc1)).toBe(200);
    expect(await content(w.stranger, doc2)).toBe(200);
    expect(await content(w.stranger, other)).toBe(403);
    // Neither opens the conversation's file list.
    expect((await w.viewer.get(`/api/conversations/${c.id}/files`)).statusCode).toBe(403);
  });

  it("a conversation share opens the file of the document versions it shows — a restored one too", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    /** A PDF the reply `messageId` generated (#49), stored as file generation stores it. */
    const generated = async (messageId: string, text: string) => {
      const tmp = w.app.files!.tempFile();
      fs.writeFileSync(tmp, text);
      return (
        await w.app.files!.addGenerated({
          userId: w.f.users.owner.id,
          conversationId: c.id,
          messageId,
          name: "보고서.pdf",
          kind: "pdf",
          bytes: Buffer.byteLength(text),
          sha256: crypto.createHash("sha256").update(text).digest("hex"),
          tmp,
        })
      ).id;
    };
    const ref = (fileId: string) => ({ fileId, name: "보고서.pdf", mimeType: "application/pdf" });
    const t1 = await w.say(c.id, "보고서 v1");
    const d1 = await generated(t1.assistant.id, "%PDF 1");
    const { artifact } = w.app.artifacts!.create(w.artifactScope(c.id, t1.run.id), {
      kind: "document",
      title: "보고서",
      document: ref(d1),
    });
    // Snapshot to `shared` at turn 1; a later turn makes v2 with its own PDF.
    await w.share(c.id, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "snapshot",
      boundaryMessageId: t1.assistant.id,
    });
    const t2 = await w.say(c.id, "보고서 v2");
    const d2 = await generated(t2.assistant.id, "%PDF 2");
    w.app.artifacts!.update(w.artifactScope(c.id, t2.run.id), artifact.id, { document: ref(d2) });
    const get = async (who: typeof w.viewer, id: string) =>
      (await who.get(`/api/files/${id}/content`)).statusCode;
    expect(await get(w.viewer, d1)).toBe(200);
    expect(await get(w.viewer, d2)).toBe(403); // a version after the boundary: its file stays out
    // Live to `stranger`, after turn 1's question is changed (so the answer that made v1 and its PDF is cut) and
    // the owner restores v1 as v4: v4 is shown, and so is the PDF it names.
    const edited = await w.owner.send("POST", `/api/conversations/${c.id}/messages/${t1.user.id}/edit`, {
      lastSeq: 9999,
      text: "보고서 다시",
    });
    expect(edited.statusCode).toBe(200);
    const r1 = edited.json<{ run: Run }>().run;
    await w.waitRun(r1.id);
    const d3 = await generated(edited.json<{ assistant: Message }>().assistant.id, "%PDF 3");
    w.app.artifacts!.update(w.artifactScope(c.id, r1.id), artifact.id, { document: ref(d3) });
    w.app.artifacts!.revert(artifact.id, 1);
    await w.share(c.id, { target: { audience: "users", userIds: [w.f.users.stranger.id] }, mode: "live" });
    const detail = (await w.stranger.get(`/api/artifacts/${artifact.id}`)).json<{
      versions: { version: number }[];
    }>();
    expect(detail.versions.map((v) => v.version)).toEqual([3, 4]);
    expect(await get(w.stranger, d1)).toBe(200); // v4 = restored v1
    expect(await get(w.stranger, d3)).toBe(200); // v3, made by the active answer
    expect(await get(w.stranger, d2)).toBe(403); // v2 is not shown (its answer was cut), nor is its file
  });

  it("the access stream follows the version on screen: one of several shares going narrows it", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const t1 = await w.say(c.id, "차트");
    const scope = w.artifactScope(c.id, t1.run.id);
    const { artifact } = w.app.artifacts!.create(scope, { kind: "html", title: "차트", content: "<p>1</p>" });
    const to = (userIds: string[], mode: string) =>
      w.owner.send("POST", `/api/artifacts/${artifact.id}/shares`, {
        target: { audience: "users", userIds },
        mode,
      });
    expect((await to([w.f.users.shared.id], "snapshot")).statusCode).toBe(201); // v1 only
    w.app.artifacts!.update(scope, artifact.id, { content: "<p>2</p>" });
    for (const change of ["revoke", "retarget"] as const) {
      const live = (await to([w.f.users.shared.id], "live")).json<Share>(); // v1 and v2
      const on2 = await w.stream(`/api/artifacts/${artifact.id}/access?version=2`, w.f.cookies.shared);
      await on2.until(/event: ready/);
      if (change === "revoke") await w.owner.send("DELETE", `/api/shares/${live.id}`);
      else
        await w.owner.send("PATCH", `/api/shares/${live.id}`, {
          target: { audience: "users", userIds: [w.f.users.stranger.id] },
        });
      const end = await on2.rest();
      expect([change, end.ended]).toEqual([change, true]);
      expect(end.text).toMatch(/event: scope\ndata: \{"versions":\[1\]\}/);
      expect(end.text).not.toMatch(/event: revoked/);
      expect((await w.viewer.get(`/a/${artifact.id}/v/2/raw`)).statusCode).toBe(403);
      expect((await w.viewer.get(`/a/${artifact.id}/v/1/raw`)).statusCode).toBe(200);
    }
    // A version that is no longer allowed when the stream opens: told at once.
    const late = await w.stream(`/api/artifacts/${artifact.id}/access?version=2`, w.f.cookies.shared);
    expect((await late.rest()).text).toMatch(/event: scope/);
  });

  it("goes with its conversation", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const share = await w.share(c.id, { target: { audience: "family" }, mode: "live" });
    const s = await w.stream(`/api/shares/${share.id}/events`, w.f.cookies.shared);
    await s.until(/event: ready/);
    expect((await w.owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    expect((await s.rest()).ended).toBe(true);
    expect(w.app.sharing!.store.get(share.id)).toBeUndefined();
  });
});

// ---- #52: fork ("이어서 대화하기"), read receipts, result notifications --------------------------------------

type Fork = { conversation: { id: string; kind: string; forkedFrom: string | null; settings: unknown } };

describe("fork — 이어서 대화하기 (#52, FR-14.3)", () => {
  it("copies exactly the projection into new rows of the forker, and the copy outlives the original", async () => {
    const w = await snapshotWorld();
    citeInNotes(w);
    const { app, viewer, owner, c, db } = w;
    const s = app.sharing!.store.get(w.share.id)!;
    const p = app.sharing!.project(s, w.f.users.shared.id)!;
    const r = await viewer.send("POST", `/api/shares/${w.share.id}/fork`);
    expect(r.statusCode).toBe(201);
    const fork = r.json<Fork>().conversation;
    expect(fork.kind).toBe("fork");
    expect(fork.forkedFrom).toBe(w.share.id);
    // On the forker's own start settings — the same a new conversation of theirs gets.
    const fresh = (await viewer.send("POST", "/api/conversations", {})).json<{ settings: unknown }>();
    expect(fork.settings).toEqual(fresh.settings);
    const row = app.conversations!.get(fork.id)!;
    expect(row.ownerId).toBe(w.f.users.shared.id);

    // Messages: the boundary's turn only, projected (no reasoning, no raw tool output), no connection.
    const msgs = (await viewer.get(`/api/conversations/${fork.id}/messages`)).json<{ items: Message[] }>()
      .items;
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs.length).toBe(p.messages.size);
    const dump = JSON.stringify(
      db.$client.prepare("select * from messages where conversation_id = ?").all(fork.id),
    );
    expect(dump).not.toContain(REASONING);
    expect(dump).not.toContain(RAW);
    expect(dump).not.toContain("바나나");
    expect(dump).toContain("첫 질문 사과");
    expect(
      db.$client
        .prepare("select count(*) as n from messages where conversation_id = ? and connection_id is not null")
        .get(fork.id),
    ).toEqual({ n: 0 });
    // No runtime session, run or summary of the original comes along.
    for (const t of ["runtime_sessions", "runs", "conversation_summaries"])
      expect(
        db.$client.prepare(`select count(*) as n from ${t} where conversation_id = ?`).get(fork.id),
      ).toEqual({ n: 0 });

    // Files: F1 only, a new row of the forker with its own bytes; the message's chip names the copy.
    const files = (await viewer.get(`/api/conversations/${fork.id}/files`)).json<{
      items: { id: string; name: string; messageId: string | null }[];
    }>().items;
    expect(files.map((f) => f.name)).toEqual(["첫째.txt"]);
    const copy = app.files!.get(files[0]!.id)!;
    expect(copy.id).not.toBe(w.f1);
    expect(copy.userId).toBe(w.f.users.shared.id);
    expect(copy.messageId).toBe(msgs[0]!.id);
    expect(JSON.stringify(msgs[0]!.parts)).toContain(copy.id);
    expect(JSON.stringify(msgs)).not.toContain(w.f1);
    expect(fs.realpathSync(app.files!.pathOf(copy))).not.toBe(
      fs.realpathSync(app.files!.pathOf(app.files!.get(w.f1)!)),
    );
    expect((await viewer.get(`/api/files/${copy.id}/content`)).body).toBe("첫째 파일");

    // Artifact: the visible version (v1) only, numbered 1, linked to the copied reply.
    const arts = (await viewer.get(`/api/conversations/${fork.id}/artifacts`)).json<{
      items: { id: string; latestVersion: number; messageId: string | null }[];
    }>().items;
    expect(arts).toHaveLength(1);
    expect(arts[0]!.latestVersion).toBe(1);
    expect(arts[0]!.messageId).toBe(msgs[1]!.id);
    expect((await viewer.get(`/a/${arts[0]!.id}/v/1/raw`)).body).toContain("v1");
    // Sources: S1 only, without its page text (a viewer never got that); the note points at the copy.
    const srcs = (await viewer.get(`/api/conversations/${fork.id}/sources`)).json<{
      items: { id: string; url: string; characters: number }[];
    }>().items;
    expect(srcs.map((x) => x.url)).toEqual(["https://a.example/1"]);
    expect(srcs[0]!.characters).toBe(0);
    expect(JSON.stringify(msgs[1]!.parts)).toContain(srcs[0]!.id);
    expect(JSON.stringify(msgs)).not.toContain(w.s1);
    // The citation row the copied note stands for is copied too (#186 review 2차): the forker's, the copy's source,
    // the whole passage kept server-side; the note names the copy. The row of the turn past the boundary is not.
    const cited = msgs[1]!.parts.find((x) => x.type === "citation_note");
    const rowId = cited?.type === "citation_note" ? cited.citations[0]!.citationId : undefined;
    expect(rowId).toBeDefined();
    expect(db.$client.prepare("select * from citations where conversation_id = ?").all(fork.id)).toEqual([
      expect.objectContaining({
        id: rowId,
        user_id: w.f.users.shared.id,
        source_id: srcs[0]!.id,
        snippet: "사과는 빨갛고 둥근 과일이며 여름에 많이 난다고 한다.",
        n: 1,
      }),
    ]);

    // Provenance (#54): every copied item names its original.
    const items = db.$client
      .prepare(
        "select i.item_type as t, i.source_id as s, i.copy_id as c from fork_items i join forks f on f.id = i.fork_id where f.conversation_id = ?",
      )
      .all(fork.id) as { t: string; s: string; c: string }[];
    expect(items.filter((i) => i.t === "file")).toEqual([{ t: "file", s: w.f1, c: copy.id }]);
    expect(items.filter((i) => i.t === "artifact")).toEqual([{ t: "artifact", s: w.a, c: arts[0]!.id }]);
    expect(
      items
        .filter((i) => i.t === "message")
        .map((i) => i.s)
        .sort(),
    ).toEqual([...p.messages].sort());
    expect(items.filter((i) => i.t === "source").map((i) => i.s)).toEqual([w.s1]);

    // The original goes: the copy stays, bytes and all; the original's owner never sees the copy.
    expect((await owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    expect((await viewer.get(`/api/conversations/${fork.id}/messages`)).statusCode).toBe(200);
    expect((await viewer.get(`/api/files/${copy.id}/content`)).body).toBe("첫째 파일");
    expect((await viewer.get(`/a/${arts[0]!.id}/v/1/raw`)).statusCode).toBe(200);
    expect((await owner.get(`/api/conversations/${fork.id}`)).statusCode).toBe(403);
    // And the forker may continue it: it is theirs.
    expect(
      (await viewer.send("PATCH", `/api/conversations/${fork.id}`, { title: "내 사본" })).statusCode,
    ).toBe(200);
  });

  it("is refused to the owner, to anyone it does not reach, and once the share is off", async () => {
    const w = await snapshotWorld();
    expect((await w.owner.send("POST", `/api/shares/${w.share.id}/fork`)).json()).toEqual({
      error: "share_own_item",
    });
    expect((await w.stranger.send("POST", `/api/shares/${w.share.id}/fork`)).statusCode).toBe(403);
    expect((await w.owner.send("DELETE", `/api/shares/${w.share.id}`)).statusCode).toBe(200);
    const before = w.db.$client.prepare("select count(*) as n from conversations").get();
    expect((await w.viewer.send("POST", `/api/shares/${w.share.id}/fork`)).statusCode).toBe(403);
    expect(w.db.$client.prepare("select count(*) as n from conversations").get()).toEqual(before);
  });

  it("a fork already made is not taken back by a revoke (SHARE_REVOKE_NOTICE)", async () => {
    const w = await snapshotWorld();
    const fork = (await w.viewer.send("POST", `/api/shares/${w.share.id}/fork`)).json<Fork>().conversation;
    expect((await w.owner.send("DELETE", `/api/shares/${w.share.id}`)).statusCode).toBe(200);
    expect((await w.viewer.get(`/api/conversations/${fork.id}/messages`)).statusCode).toBe(200);
  });

  it("#186 review 3차: fork → share → fork keeps the citation row (and its source); a follow-up [1] there is checked against it", async () => {
    const w = await snapshotWorld();
    citeInNotes(w);
    const first = (await w.viewer.send("POST", `/api/shares/${w.share.id}/fork`)).json<Fork>().conversation;
    // The forker shares the copy on; the owner forks that.
    const again = await w.viewer.send("POST", `/api/conversations/${first.id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect(again.statusCode, again.body).toBe(201);
    const second = (await w.owner.send("POST", `/api/shares/${again.json<Share>().id}/fork`)).json<Fork>()
      .conversation;
    const rows = (id: string) =>
      w.db.$client
        .prepare(
          "select id, run_id as r, source_id as s, snippet, complete from citations where conversation_id = ?",
        )
        .all(id) as { id: string; r: string; s: string; snippet: string; complete: number }[];
    const [r1] = rows(first.id);
    const [r2] = rows(second.id);
    expect(r1?.r.startsWith("fork:")).toBe(true);
    // The first copy's row (a run of no `runs` row) went into the re-share and on into the second copy.
    expect(r2).toMatchObject({
      snippet: "사과는 빨갛고 둥근 과일이며 여름에 많이 난다고 한다.",
      complete: 1,
    });
    expect(r2!.id).not.toBe(r1!.id);
    const srcs = w.db.$client.prepare("select id from sources where conversation_id = ?").all(second.id) as {
      id: string;
    }[];
    expect(srcs.map((x) => x.id)).toEqual([r2!.s]);
    const msgs = w.app.conversations!.messages(second.id, { limit: 100 });
    const note = msgs.flatMap((m) => m.parts as MessagePart[]).find((p) => p.type === "citation_note");
    expect(note?.type === "citation_note" && note.citations[0]!.citationId).toBe(r2!.id);
    // A follow-up in the second copy writing [1] again: carried by that row, checked against the copy's source.
    // (A fork copies no page text — fetch_failed; with the text there, the whole passage verifies.)
    const store = new CitationStore(w.db);
    const carry = {
      conversationId: second.id,
      userId: w.f.users.owner.id,
      previous: () => (note?.type === "citation_note" ? note.citations : []),
    };
    const follow = (runId: string) =>
      citationNote(runId, [{ type: "text", text: "앞서 말했듯이 그래요[1]." }], store, carry)!.citations[0]!;
    expect([follow(crypto.randomUUID()).status, follow(crypto.randomUUID()).sourceId]).toEqual([
      "fetch_failed",
      r2!.s,
    ]);
    w.db.$client
      .prepare("update sources set kind = 'page', body = ?, body_hash = null where id = ?")
      .run("본문 앞. 사과는 빨갛고 둥근 과일이며 여름에 많이 난다고 한다. 그리고 끝.", r2!.s);
    expect(follow(crypto.randomUUID()).status).toBe("verified");
  });

  it("#186 review 4차: a row that is not complete (stored before) is not copied into a fork", async () => {
    const w = await snapshotWorld();
    citeInNotes(w);
    w.db.$client.prepare("update citations set complete = 0 where source_id = ?").run(w.s1);
    const fork = (await w.viewer.send("POST", `/api/shares/${w.share.id}/fork`)).json<Fork>().conversation;
    expect(
      w.db.$client.prepare("select count(*) as n from citations where conversation_id = ?").get(fork.id),
    ).toEqual({
      n: 0,
    });
    const msgs = w.app.conversations!.messages(fork.id, { limit: 100 });
    const note = msgs.flatMap((m) => m.parts as MessagePart[]).find((p) => p.type === "citation_note");
    expect(note?.type === "citation_note" && note.citations[0]!.citationId).toBeUndefined();
  });

  it("keeps a secret registered after the original was stored out of the copy (#78)", async () => {
    const w = await start();
    const late = `sk-ant-forklate${crypto.randomUUID().replaceAll("-", "")}`;
    const c = w.app.conversations!.create(w.f.users.owner.id, { title: `보고서 ${late}` });
    const t = await w.say(c.id, `질문 ${late}`);
    const { artifact } = w.app.artifacts!.create(w.artifactScope(c.id, t.run.id), {
      kind: "markdown",
      title: `문서 ${late}`,
      content: `# 본문 ${late}`,
    });
    const lateSrc = w.cite(
      c.id,
      t.run.id,
      `https://late.example/${late}`,
      `사과는 빨갛고 둥근 과일이다 ${late} 정말로.`,
    );
    // A citation row holding the value in full (#186 review 3차), named by the answer's note: copied, masked now.
    const rowId = crypto.randomUUID();
    const lateSnippet = `사과는 빨갛고 둥근 과일이다 ${late} 정말로.`;
    w.db.$client
      .prepare(
        `insert into citations (id, run_id, conversation_id, user_id, n, source_id, status, snippet, snippet_key, quote,
           complete) values (?, ?, ?, ?, 2, ?, 'verified', ?, ?, ?, 1)`,
      )
      .run(
        rowId,
        t.run.id,
        c.id,
        w.f.users.owner.id,
        lateSrc,
        lateSnippet,
        snippetKey(lateSnippet),
        lateSnippet,
      );
    const reply = w.app.conversations!.messageById(t.run.assistantMessageId)!;
    w.db
      .update(messages)
      .set({
        parts: [
          ...(reply.parts as object[]),
          {
            type: "citation_note",
            missing: [],
            markers: [],
            citations: [
              {
                n: 2,
                status: "verified",
                sourceId: lateSrc,
                title: "t",
                site: "example.com",
                url: "https://late.example/x",
                publishedAt: null,
                quote: "인용",
                citationId: rowId,
              },
            ],
          },
        ] as Message["parts"],
      })
      .where(eq(messages.id, reply.id))
      .run();
    const share = await w.share(c.id, { target: { audience: "family" }, mode: "live" });
    knownSecrets.add(late);
    try {
      const r = await w.viewer.send("POST", `/api/shares/${share.id}/fork`);
      expect(r.statusCode).toBe(201);
      const id = r.json<Fork>().conversation.id;
      const copied = w.db.$client
        .prepare("select snippet, snippet_key as k, quote from citations where conversation_id = ?")
        .all(id) as { snippet: string; k: string; quote: string }[];
      expect(copied).toHaveLength(1);
      expect(copied[0]!.snippet).toContain("[숨김]");
      // The key is the masked snippet's (never the value's).
      expect(copied[0]!.k).toBe(snippetKey(copied[0]!.snippet));
      for (const table of [
        "conversations",
        "messages",
        "artifacts",
        "artifact_versions",
        "sources",
        "citations",
      ]) {
        const col =
          table === "artifact_versions"
            ? "artifact_id"
            : table === "conversations"
              ? "id"
              : "conversation_id";
        const where =
          table === "artifact_versions"
            ? "artifact_id in (select id from artifacts where conversation_id = ?)"
            : `${col} = ?`;
        expect(
          JSON.stringify(w.db.$client.prepare(`select * from ${table} where ${where}`).all(id)),
        ).not.toContain(late);
      }
      expect(artifact.id).toBeTruthy();
    } finally {
      knownSecrets.remove(late);
    }
  });

  it("an artifact share forks into a conversation holding the artifact (its document file copied)", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const t1 = await w.say(c.id, "보고서 만들어 줘");
    const other = await w.upload(c.id, "다른.txt", "다른 파일");
    const doc = await w.upload(c.id, "보고서.pdf", "%PDF v1");
    const scope = w.artifactScope(c.id, t1.run.id);
    const { artifact } = w.app.artifacts!.create(scope, {
      kind: "document",
      title: "보고서",
      document: { fileId: doc, name: "보고서.pdf", mimeType: "application/pdf" },
    });
    const s = await w.owner.send("POST", `/api/artifacts/${artifact.id}/shares`, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "live",
    });
    const r = await w.viewer.send("POST", `/api/shares/${s.json<Share>().id}/fork`);
    expect(r.statusCode).toBe(201);
    const fork = r.json<Fork>().conversation;
    // Never the conversation's messages: one note with the copied card.
    const msgs = (await w.viewer.get(`/api/conversations/${fork.id}/messages`)).json<{ items: Message[] }>()
      .items;
    expect(msgs).toHaveLength(1);
    expect(JSON.stringify(msgs)).not.toContain("보고서 만들어 줘");
    const arts = (await w.viewer.get(`/api/conversations/${fork.id}/artifacts`)).json<{
      items: { id: string; kind: string }[];
    }>().items;
    expect(arts.map((a) => a.kind)).toEqual(["document"]);
    expect(JSON.stringify(msgs[0]!.parts)).toContain(arts[0]!.id);
    // The document's own file only, re-pointed at the copy; not the conversation's other file.
    const files = (await w.viewer.get(`/api/conversations/${fork.id}/files`)).json<{
      items: { id: string; name: string; messageId: string | null }[];
    }>().items;
    expect(files.map((f) => f.name)).toEqual(["보고서.pdf"]);
    expect(files[0]!.messageId).toBe(msgs[0]!.id); // never an unsent composer file
    expect(files[0]!.id).not.toBe(doc);
    const v = w.app.artifacts!.version(arts[0]!.id, 1)!;
    expect(JSON.parse(v.content)).toMatchObject({ fileId: files[0]!.id });
    expect(JSON.stringify(files)).not.toContain(other);
  });
});

/**
 * The list of a shared artifact (#533): it says which versions a viewer may read. A live share makes it at every read
 * of theirs, a snapshot keeps the one made when it was shared. Only the versions' numbers are read for it (a
 * `document`'s texts too: they name its files), and it stays the list their texts gave — a version nobody can read is
 * in it (409, not 403).
 */
describe("the versions an artifact share lists (#533)", () => {
  afterEach(() => knownSecrets.clear());
  type World = Awaited<ReturnType<typeof start>>;
  type Body = Parameters<NonNullable<World["app"]["artifacts"]>["create"]>[1];

  /** The list as it was made before #533, from the texts of every version. */
  const listBefore = (w: World, artifactId: string, conversationId: string) => {
    const versions = w.app.artifacts!.versions(artifactId);
    const named = versions.flatMap((v) => {
      if (w.app.artifacts!.get(artifactId)!.kind !== "document") return [];
      try {
        const id = (JSON.parse(v.content) as { fileId?: unknown } | null)?.fileId;
        return typeof id === "string" ? id : [];
      } catch {
        return [];
      }
    });
    const files = w.db.$client
      .prepare(
        "select id, sha256 from files where conversation_id = ? and id in (select value from json_each(?))",
      )
      .all(conversationId, JSON.stringify([...new Set(named)])) as { id: string; sha256: string }[];
    return [
      ...versions.map((v) => ({
        itemType: "artifact_version",
        itemId: artifactId,
        revision: v.version,
        digest: null,
      })),
      ...files.map((f) => ({ itemType: "file", itemId: f.id, revision: 0, digest: f.sha256 })),
    ];
  };

  /** Four versions of each kind; the second holds the value registered later, so that nobody can read it (code: masked). */
  const secret = "7301846,5920173";
  const typeSecret = "x-7301846.5920173"; // as a document's media type can hold it
  const refs = [...secret].map((c) => `&#${c.charCodeAt(0)};`).join("");
  const text = (n: number) => (n === 2 ? refs : `글 ${n}`);
  const values = (n: number) => (n === 2 ? [7301846, 5920173] : [n, n]);
  const KINDS: Record<string, (n: number, fileId: string) => Omit<Body, "kind" | "title">> = {
    html: (n) => ({ content: `<p>${text(n)}</p>` }),
    svg: (n) => ({ content: `<svg xmlns="http://www.w3.org/2000/svg"><text>${text(n)}</text></svg>` }),
    markdown: (n) => ({ content: text(n) }),
    code: (n) => ({ content: n === 2 ? `f(${secret})` : `f(${n})` }),
    chart: (n) => ({
      chart: { type: "bar", labels: ["가", "나"], series: [{ name: "값", values: values(n) }] },
    }),
    table: (n) => ({ table: { columns: ["가", "나"], rows: [values(n)] } }),
    document: (n, fileId) => ({
      document: {
        fileId,
        name: "보고서.pdf",
        mimeType: n === 2 ? `application/${typeSecret}` : "application/pdf",
      },
    }),
  };

  it.each(Object.keys(KINDS))(
    "are those its texts gave, with the same answers for each: %s",
    async (kind) => {
      const w = await start();
      const c = w.app.conversations!.create(w.f.users.owner.id);
      const scope = w.artifactScope(c.id, "made");
      const files: string[] = [];
      for (const n of [1, 2, 3, 4]) files.push(await w.upload(c.id, `보고서${n}.pdf`, `%PDF ${n}`));
      const other = await w.upload(c.id, "다른.txt", "다른 파일");
      const given = (n: number) => KINDS[kind]!(n, files[n - 1]!);
      const store = w.app.artifacts!;
      const id = store.create(scope, { kind, title: "문서", ...given(1) } as Body).artifact.id;
      for (const n of [2, 3]) store.update(scope, id, given(n));
      // Another one of the conversation, with more versions: none of them is this one's.
      const next = store.create(scope, { kind: "html", title: "다른 문서", content: "<p>1</p>" }).artifact.id;
      for (const n of [2, 3, 4, 5, 6]) store.update(scope, next, { content: `<p>${n}</p>` });
      // Registered while the rows still hold it (`fresh`: no rescrub).
      knownSecrets.add(kind === "document" ? typeSecret : secret, { fresh: true });

      const list = () => w.app.sharing!.artifactSnapshot(id, c.id);
      const listed = (numbers: number[]) => {
        expect(list()).toEqual(listBefore(w, id, c.id));
        expect(list().flatMap((x) => (x.itemType === "artifact_version" ? [x.revision] : []))).toEqual(
          numbers,
        );
        return list();
      };
      const now = listed([1, 2, 3]);
      const share = async (userId: string, mode: string) => {
        const target = { audience: "users", userIds: [userId] };
        const r = await w.owner.send("POST", `/api/artifacts/${id}/shares`, { target, mode });
        expect(r.statusCode, r.body).toBe(201);
        return r.json<Share>().id;
      };
      const frozen = await share(w.f.users.shared.id, "snapshot");
      await share(w.f.users.stranger.id, "live");
      store.update(scope, id, given(4));
      listed([1, 2, 3, 4]);
      // The rows a snapshot stored, as they were put in.
      const rows = w.db.$client
        .prepare(
          "select item_type as itemType, item_id as itemId, revision, digest from share_snapshots where share_id = ? order by rowid",
        )
        .all(frozen);
      expect(rows).toEqual(now);

      const hidden = kind === "code" ? 200 : 409;
      const answers = (who: World["viewer"]) =>
        Promise.all(
          [1, 2, 3, 4, 5].map(async (n) => (await who.get(`/api/artifacts/${id}/versions/${n}`)).statusCode),
        );
      expect(await answers(w.viewer)).toEqual([200, hidden, 200, 403, 403]);
      expect(await answers(w.stranger)).toEqual([200, hidden, 200, 200, 403]);
      expect(await answers(w.owner)).toEqual([200, hidden, 200, 200, 404]);
      for (const x of ["raw", "download"])
        for (const [n, status] of [...(hidden === 409 ? [[2, 409]] : []), [4, 403], [5, 403]])
          expect((await w.viewer.get(`/a/${id}/v/${n}/${x}`)).statusCode, `${x} ${n}`).toBe(status);
      const marks = async (who: World["viewer"]) =>
        (await who.get(`/api/artifacts/${id}`))
          .json<ArtifactDetail>()
          .versions.map((v) => [v.version, v.redacted ?? false]);
      const all = [1, 2, 3, 4].map((n) => [n, n === 2 && hidden === 409]);
      expect(await marks(w.viewer)).toEqual(all.slice(0, 3));
      expect(await marks(w.stranger)).toEqual(all);

      // The files: a document's own only, of the versions that can be read; none of any other kind.
      const opened = async (who: World["viewer"]) =>
        Promise.all(
          [...files, other].map(async (f) => (await who.get(`/api/files/${f}/content`)).statusCode),
        );
      const doc = kind === "document" ? 200 : 403;
      expect(await opened(w.viewer)).toEqual([doc, 403, doc, 403, 403]);
      expect(await opened(w.stranger)).toEqual([doc, 403, doc, doc, 403]);
    },
  );

  it("are read without their texts: a viewer's read takes the one version it gives", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const scope = w.artifactScope(c.id, "made");
    const { id } = w.app.artifacts!.create(scope, {
      kind: "html",
      title: "문서",
      content: "<p>1</p>",
    }).artifact;
    for (const n of [2, 3, 4]) w.app.artifacts!.update(scope, id, { content: `<p>${n}</p>` });
    /** The reads of stored texts while `run` runs: "one" version's, or "every" one's. */
    const texts = async (run: () => Promise<{ statusCode: number }>, status: number) => {
      const prepare = vi.spyOn(w.db.$client, "prepare");
      try {
        expect((await run()).statusCode).toBe(status);
        return prepare.mock.calls
          .map(([sql]) => sql)
          .filter((sql) => /^\s*select\b.*(\bcontent\b|\*).*\bartifact_versions\b/is.test(sql))
          .map((sql) => (/\bwhere\b.*\bversion"? = \?/is.test(sql) ? "one" : "every"));
      } finally {
        prepare.mockRestore();
      }
    };
    const share = (mode: string) =>
      w.owner.send("POST", `/api/artifacts/${id}/shares`, {
        target: { audience: "users", userIds: [w.f.users.shared.id] },
        mode,
      });
    // Its notice takes the title of the newest one.
    expect(await texts(() => share("snapshot"), 201)).toEqual(["one"]);
    expect(await texts(() => share("live"), 201)).toEqual(["one"]);
    expect(await texts(() => w.viewer.get(`/api/artifacts/${id}/versions/2`), 200)).toEqual(["one"]);
    expect(await texts(() => w.viewer.get(`/a/${id}/v/2/raw`), 200)).toEqual(["one"]);
    expect(await texts(() => w.viewer.get(`/api/artifacts/${id}/versions/5`), 403)).toEqual([]);
    // The counting itself: a detail lists what each version holds, so it reads them all.
    expect(await texts(() => w.owner.get(`/api/artifacts/${id}`), 200)).toContain("every");
  });
});

/**
 * A fork's copied versions in a share of it (#439, #360). The copies are made as a fork makes them (`copyInto`), so no
 * run wrote them: a copy is shown only when a message of the list names its number.
 */
describe("share of a conversation with copied artifact versions (#439, #360)", () => {
  type World = Awaited<ReturnType<typeof start>>;
  const live = (w: World) => ({
    target: { audience: "users", userIds: [w.f.users.shared.id] },
    mode: "live",
  });
  const addPart = (w: World, messageId: string, part: MessagePart) => {
    const row = w.db.select().from(messages).where(eq(messages.id, messageId)).get()!;
    w.db
      .update(messages)
      .set({ parts: [...(row.parts as MessagePart[]), part] as Message["parts"] })
      .where(eq(messages.id, messageId))
      .run();
  };
  const card = (w: World, messageId: string, artifactId: string, version?: number) =>
    addPart(w, messageId, { type: "artifact_ref", artifactId, ...(version ? { version } : {}) });
  const leaveList = (w: World, messageId: string) =>
    w.db.update(messages).set({ active: false }).where(eq(messages.id, messageId)).run();
  /** The version numbers `who` is listed, or the refusal. */
  const versionsOf = async (who: World["viewer"], artifactId: string) => {
    const r = await who.get(`/api/artifacts/${artifactId}`);
    return r.statusCode === 200
      ? r.json<{ versions: { version: number }[] }>().versions.map((v) => v.version)
      : r.statusCode;
  };
  const listed = async (who: World["viewer"], conversationId: string) =>
    (await who.get(`/api/conversations/${conversationId}/artifacts`))
      .json<{ items: { id: string; versions?: number[] }[] }>()
      .items.map((a) => [a.id, a.versions]);
  const copies = (w: World, conversationId: string, kind: "html" | "document", contents: string[]) =>
    w.app.artifacts!.copyInto(
      { userId: w.f.users.owner.id, conversationId },
      { kind },
      contents.map((content) => ({ title: "사본", language: null, content })),
    ).id;

  /** A file the reply `messageId` made (#49), stored as the tools store it — its chip is not added (`text`: its bytes). */
  const makeFile = async (
    w: World,
    conversationId: string,
    messageId: string,
    text: string,
    kind: "txt" | "png" | "mp4" = "txt",
  ) => {
    const tmp = w.app.files!.tempFile();
    fs.writeFileSync(tmp, text);
    return w.app.files!.addGenerated({
      userId: w.f.users.owner.id,
      conversationId,
      messageId,
      name: `보고서.${kind}`,
      kind,
      bytes: Buffer.byteLength(text),
      sha256: crypto.createHash("sha256").update(text).digest("hex"),
      tmp,
    });
  };

  /** Copies v1 and v2, named by the cards of answers 1 and 2, and v3 written by answer 3 (with its card). */
  const world = async (kind: "html" | "document") => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const turns = [await w.say(c.id, "하나"), await w.say(c.id, "둘"), await w.say(c.id, "셋")];
    const files: string[] = [];
    if (kind === "document")
      for (const [i, t] of turns.entries())
        files.push((await makeFile(w, c.id, t.assistant.id, `보고서 ${i + 1}`)).id);
    const document = (i: number) => ({ fileId: files[i]!, name: "보고서.txt", mimeType: "text/plain" });
    const a = copies(
      w,
      c.id,
      kind,
      [0, 1].map((i) => (kind === "html" ? `<p>v${i + 1}</p>` : JSON.stringify(document(i)))),
    );
    w.app.artifacts!.update(
      w.artifactScope(c.id, turns[2]!.run.id),
      a,
      kind === "html" ? { content: "<p>v3</p>" } : { document: document(2) },
    );
    turns.forEach((t, i) => card(w, t.assistant.id, a, i + 1));
    return { ...w, c, a, files, answers: turns.map((t) => t.assistant.id) };
  };
  /** Every read path of a version (and of a document version's file) → its status. */
  const paths = async (w: Awaited<ReturnType<typeof world>>, who: World["viewer"], v: number) => {
    const at = [`/api/artifacts/${w.a}/versions/${v}`];
    for (const x of ["raw", "download", "png", "pdf"]) at.push(`/a/${w.a}/v/${v}/${x}`);
    const file = w.files[v - 1];
    if (file) for (const x of ["", "/content", "/extract", "/view"]) at.push(`/api/files/${file}${x}`);
    return Promise.all(at.map(async (url) => (await who.get(url)).statusCode));
  };

  it.each(["html", "document"] as const)(
    "%s: a copy is shown while a message of the list names it, and refused on every path otherwise",
    async (kind) => {
      const w = await world(kind);
      // A document's own page, picture and PDF do not exist (404); its file has four paths instead.
      const open =
        kind === "html" ? [200, 200, 200, 200, 200] : [200, 404, 404, 404, 404, 200, 200, 200, 200];
      leaveList(w, w.answers[1]!);
      const s = await w.share(w.c.id, live(w));
      expect(await paths(w, w.viewer, 1)).toEqual(open);
      expect(await paths(w, w.viewer, 2)).toEqual(open.map(() => 403));
      expect(await paths(w, w.viewer, 3)).toEqual(open);
      expect(await versionsOf(w.viewer, w.a)).toEqual([1, 3]);
      expect(await listed(w.viewer, w.c.id)).toEqual([[w.a, [1, 3]]]);
      const files = (await w.viewer.get(`/api/conversations/${w.c.id}/files`)).json<{
        items: { id: string }[];
      }>().items;
      expect(ids(files)).toEqual([w.files[0], w.files[2]].filter((x) => x !== undefined).sort());
      // The owner's own reads are whole; the preview of the share shows what its viewer sees.
      for (const v of [1, 2, 3]) expect(await paths(w, w.owner, v)).toEqual(open);
      expect(await versionsOf(w.owner, w.a)).toEqual([1, 2, 3]);
      for (const who of [w.owner, w.viewer]) {
        const view = SharedView.parse((await who.get(`/api/shares/${s.id}/view`)).json());
        expect(view.artifacts.map((a) => a.versions)).toEqual([[1, 3]]);
      }
      // A fork of it copies the shown versions only — and its cards name them by their new numbers, so they are shown
      // in a live share of that fork too.
      const fork = (await w.viewer.send("POST", `/api/shares/${s.id}/fork`)).json<Fork>().conversation.id;
      const copy = w.app.artifacts!.list(fork)[0]!.id;
      const kept = w.app.artifacts!.versions(copy);
      expect(kept.map((v) => v.version)).toEqual([1, 2]);
      if (kind === "html") expect(kept.map((v) => v.content)).toEqual(["<p>v1</p>", "<p>v3</p>"]);
      else {
        // The two files those versions point at, and no other.
        const sums = new Map(w.app.files!.list(fork).map((f) => [f.id, f.sha256]));
        const sum = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
        const at = kept.map((v) => sums.get((JSON.parse(v.content) as { fileId: string }).fileId));
        expect(at).toEqual([sum("보고서 1"), sum("보고서 3")]);
        expect(sums.size).toBe(2);
      }
      const t = await w.say(fork, "넷", undefined, w.viewer);
      const scope = { userId: w.f.users.shared.id, conversationId: fork, runId: t.run.id };
      const own = w.app.files!.list(fork)[0];
      const next = own
        ? { document: { fileId: own.id, name: "새.txt", mimeType: "text/plain" } }
        : { content: "<p>v4</p>" };
      w.app.artifacts!.update(scope, copy, next);
      const again = await w.viewer.send("POST", `/api/conversations/${fork}/shares`, {
        target: { audience: "users", userIds: [w.f.users.stranger.id] },
        mode: "live",
      });
      expect(again.statusCode).toBe(201);
      expect(await versionsOf(w.stranger, copy)).toEqual([1, 2, 3]);
    },
  );

  it("a share already on follows the list at the next read", async () => {
    const w = await world("html");
    await w.share(w.c.id, live(w));
    expect(await versionsOf(w.viewer, w.a)).toEqual([1, 2, 3]);
    leaveList(w, w.answers[1]!);
    expect(await versionsOf(w.viewer, w.a)).toEqual([1, 3]);
    expect(await paths(w, w.viewer, 2)).toEqual([403, 403, 403, 403, 403]);
  });

  it("a table and its chart name their versions; a card without a number names none", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const t = await w.say(c.id, "표");
    const [table, chart, plain] = [1, 2, 3].map(() =>
      copies(w, c.id, "html", ["<p>1</p>", "<p>2</p>", "<p>3</p>"]),
    ) as [string, string, string];
    addPart(w, t.assistant.id, {
      type: "table",
      columns: [{ key: "a", label: "a" }],
      rows: [{ a: 1 }],
      artifactId: table,
      artifactVersion: 1,
      chart: { artifactId: chart, version: 2 },
    });
    card(w, t.assistant.id, plain);
    for (const a of [table, chart, plain])
      w.app.artifacts!.update(w.artifactScope(c.id, t.run.id), a, { content: "<p>4</p>" });
    await w.share(c.id, live(w));
    expect(await versionsOf(w.viewer, table)).toEqual([1, 4]);
    expect(await versionsOf(w.viewer, chart)).toEqual([2, 4]);
    expect(await versionsOf(w.viewer, plain)).toEqual([4]);
  });

  it("a version the owner restored needs no message, only a visible artifact — copies or not", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const t1 = await w.say(c.id, "하나");
    const written = w.app.artifacts!.create(w.artifactScope(c.id, t1.run.id), {
      kind: "html",
      title: "글",
      content: "<p>1</p>",
    }).artifact.id;
    const copied = copies(w, c.id, "html", ["<p>1</p>", "<p>2</p>"]);
    w.app.artifacts!.revert(written, 1); // v2
    w.app.artifacts!.revert(copied, 1); // v3
    await w.share(c.id, live(w));
    expect(await versionsOf(w.viewer, written)).toEqual([1, 2]);
    expect(await versionsOf(w.viewer, copied)).toBe(403); // no answer of the list wrote a version of it
    const t2 = await w.say(c.id, "둘");
    w.app.artifacts!.update(w.artifactScope(c.id, t2.run.id), copied, { content: "<p>4</p>" });
    expect(await versionsOf(w.viewer, copied)).toEqual([3, 4]);
    leaveList(w, t1.assistant.id);
    expect(await versionsOf(w.viewer, written)).toBe(403);
  });

  it("a named copy is enough to show its artifact, with that version only", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const t = await w.say(c.id, "하나");
    const a = copies(w, c.id, "html", ["<p>1</p>", "<p>2</p>"]);
    card(w, t.assistant.id, a, 1);
    await w.share(c.id, live(w));
    expect(await versionsOf(w.viewer, a)).toEqual([1]);
    expect(await listed(w.viewer, c.id)).toEqual([[a, [1]]]);
  });

  it("a snapshot holds the versions its answers wrote or name; an artifact share holds every version", async () => {
    const w = await world("html");
    leaveList(w, w.answers[1]!);
    w.app.artifacts!.revert(w.a, 1); // v4
    const { target } = live(w);
    const snapshot = await w.share(w.c.id, { target, mode: "snapshot", boundaryMessageId: w.answers[2]! });
    expect(await versionsOf(w.viewer, w.a)).toEqual([1, 3]);
    expect((await w.owner.send("DELETE", `/api/shares/${snapshot.id}`)).statusCode).toBe(200);
    for (const mode of ["live", "snapshot"]) {
      const r = await w.owner.send("POST", `/api/artifacts/${w.a}/shares`, { target, mode });
      expect(r.statusCode).toBe(201);
      expect(await versionsOf(w.viewer, w.a)).toEqual([1, 2, 3, 4]);
      expect((await w.owner.send("DELETE", `/api/shares/${r.json<Share>().id}`)).statusCode).toBe(200);
      expect(await versionsOf(w.viewer, w.a)).toBe(403);
    }
  });

  /**
   * A fork shared again (#360), made the way a person makes one: `shared` forks what `owner` shared and shares the fork
   * with `stranger` (and, frozen earlier, with `admin`).
   */
  describe("a fork shared again (#360)", () => {
    type Who = "owner" | "shared" | "stranger" | "admin";
    type FileMade = Awaited<ReturnType<typeof makeFile>>;
    const as = (w: World, who: Who) => {
      if (who !== "admin") return { owner: w.owner, shared: w.viewer, stranger: w.stranger }[who];
      const headers = { host: "localhost:3000", cookie: w.f.cookies.admin };
      return { ...w.owner, get: (url: string) => w.app.inject({ url, headers }) };
    };
    const shareTo = async (w: World, from: Who, url: string, to: Who, boundaryMessageId?: string) => {
      const r = await as(w, from).send("POST", `/api/${url}/shares`, {
        target: { audience: "users", userIds: [w.f.users[to].id] },
        ...(boundaryMessageId ? { mode: "snapshot", boundaryMessageId } : { mode: "live" }),
      });
      expect(r.statusCode).toBe(201);
      return r.json<Share>().id;
    };
    const unshare = async (w: World, from: Who, id: string) =>
      expect((await as(w, from).send("DELETE", `/api/shares/${id}`)).statusCode).toBe(200);
    const fork = async (w: World, who: Who, shareId: string) => {
      const r = await as(w, who).send("POST", `/api/shares/${shareId}/fork`);
      expect(r.statusCode).toBe(201);
      const id = r.json<Fork>().conversation.id;
      const messages = w.app.conversations!.messages(id, { limit: 100 });
      return { id, last: messages.at(-1)!.id, messages };
    };
    /** Both kinds of share of a fork, one after the other: each gives the same answers. */
    const bothWays = async (
      w: World,
      from: Who,
      f: { id: string; last: string },
      to: Who,
      check: () => Promise<void>,
    ) => {
      for (const boundary of [undefined, f.last]) {
        const s = await shareTo(w, from, `conversations/${f.id}`, to, boundary);
        await check();
        await unshare(w, from, s);
      }
    };
    const made = (w: World, conversationId: string, title: string) =>
      w.app.artifacts!.list(conversationId).find((a) => a.title === title)!.id;
    const html = (w: World, conversationId: string, runId: string, title: string) =>
      w.app.artifacts!.create(w.artifactScope(conversationId, runId), {
        kind: "html",
        title,
        content: `<p>${title} 1</p>`,
      }).artifact.id;
    const fileStatuses = async (who: World["viewer"], id: string) =>
      Promise.all(
        ["", "/content", "/extract", "/view"].map(
          async (x) => (await who.get(`/api/files/${id}${x}`)).statusCode,
        ),
      );
    /** One path for each file, where many files are read many times (all four: `fileStatuses`). */
    const contentStatuses = async (who: World["viewer"], fileIds: string[]) =>
      Promise.all(fileIds.map(async (id) => (await who.get(`/api/files/${id}/content`)).statusCode));
    const versionStatuses = async (who: World["viewer"], a: string, v: number) =>
      Promise.all(
        [
          `/api/artifacts/${a}/versions/${v}`,
          ...["raw", "download", "png", "pdf"].map((x) => `/a/${a}/v/${v}/${x}`),
        ].map(async (url) => (await who.get(url)).statusCode),
      );
    const all = (n: number, status: number) => Array.from({ length: n }, () => status);
    const fileList = async (who: World["viewer"], conversationId: string) =>
      ids(
        (await who.get(`/api/conversations/${conversationId}/files`)).json<{ items: { id: string }[] }>()
          .items,
      );
    const ref = (f: FileMade, mimeType: string = f.mediaType) => ({ fileId: f.id, name: f.name, mimeType });
    /** The fork's copy of a file, by its bytes. */
    const copyOf = (w: World, conversationId: string, f: FileMade) =>
      w.app.files!.list(conversationId).find((x) => x.sha256 === f.sha256)!.id;
    const chip = (w: World, messageId: string, f: FileMade) =>
      addPart(w, messageId, { type: "file_ref", fileId: f.id, name: f.name });
    /**
     * Runs `check` with `value` registered, twice: while the stored rows still hold it (a `fresh` value starts no
     * rescrub) and once they are masked. Then the value is taken out again.
     */
    const masked = async (w: World, value: string, check: () => Promise<void>) => {
      const stored = () =>
        w.db
          .select()
          .from(artifactVersions)
          .all()
          .filter((v) => v.content.includes(value)).length;
      try {
        knownSecrets.add(value, { fresh: true });
        expect(stored()).toBeGreaterThan(0);
        await check();
        expect(stored()).toBeGreaterThan(0);
        knownSecrets.remove(value);
        knownSecrets.add(value);
        await w.app.storedRescrub!.idle();
        expect(stored()).toBe(0);
        await check();
      } finally {
        knownSecrets.remove(value);
      }
    };

    it("opens the copies its cards, tables and charts name by number, a document's file with them", async () => {
      const w = await start();
      const c = w.app.conversations!.create(w.f.users.owner.id);
      const t = await w.say(c.id, "하나");
      const [card1, table, chart] = ["글", "표", "차트"].map((x) => html(w, c.id, t.run.id, x)) as [
        string,
        string,
        string,
      ];
      card(w, t.assistant.id, card1, 1);
      addPart(w, t.assistant.id, {
        type: "table",
        columns: [{ key: "a", label: "a" }],
        rows: [{ a: 1 }],
        artifactId: table,
        artifactVersion: 1,
        chart: { artifactId: chart, version: 1 },
      });
      // No chip: the version its card names is what opens the file.
      const file = await makeFile(w, c.id, t.assistant.id, "보고서");
      const doc = w.app.artifacts!.create(w.artifactScope(c.id, t.run.id), {
        kind: "document",
        title: "보고서",
        document: ref(file),
      }).artifact.id;
      card(w, t.assistant.id, doc, 1);
      const f = await fork(w, "shared", await shareTo(w, "owner", `conversations/${c.id}`, "shared"));
      await bothWays(w, "shared", f, "stranger", async () => {
        for (const title of ["글", "표", "차트"]) {
          expect(await versionsOf(w.stranger, made(w, f.id, title))).toEqual([1]);
          expect(await versionStatuses(w.stranger, made(w, f.id, title), 1)).toEqual(all(5, 200));
        }
        expect(await versionsOf(w.stranger, made(w, f.id, "보고서"))).toEqual([1]);
        expect(await fileStatuses(w.stranger, copyOf(w, f.id, file))).toEqual(all(4, 200));
        expect(await fileList(w.stranger, f.id)).toEqual([copyOf(w, f.id, file)]);
      });
      expect(await versionsOf(w.stranger, made(w, f.id, "글"))).toBe(403);
    });

    it("forked twice, a card still names its own version; a copy no card in the list names stays out", async () => {
      const w = await start();
      const c = w.app.conversations!.create(w.f.users.owner.id);
      const turns = [await w.say(c.id, "하나"), await w.say(c.id, "둘"), await w.say(c.id, "셋")] as const;
      const a = html(w, c.id, turns[0].run.id, "글");
      const plain = html(w, c.id, turns[0].run.id, "번호 없음");
      // v2 and v3 in one answer, whose card names v3 only.
      for (const n of [2, 3])
        w.app.artifacts!.update(w.artifactScope(c.id, turns[1].run.id), a, { content: `<p>글 ${n}</p>` });
      w.app.artifacts!.update(w.artifactScope(c.id, turns[2].run.id), a, { content: "<p>글 4</p>" });
      card(w, turns[0].assistant.id, a, 1);
      card(w, turns[0].assistant.id, plain);
      card(w, turns[1].assistant.id, a, 3);
      card(w, turns[2].assistant.id, a, 4);
      const f = await fork(w, "shared", await shareTo(w, "owner", `conversations/${c.id}`, "shared"));
      const copy = made(w, f.id, "글");
      const shut = async (versions: number[]) => {
        for (const v of versions) expect(await versionStatuses(w.stranger, copy, v)).toEqual(all(5, 403));
        expect(await versionsOf(w.stranger, made(w, f.id, "번호 없음"))).toBe(403);
      };
      await bothWays(w, "shared", f, "stranger", async () => {
        expect(await listed(w.stranger, f.id)).toEqual([[copy, [1, 3, 4]]]);
        await shut([2]);
      });
      // Up to the second answer: the version the third one's card names is not in it.
      const partly = await shareTo(w, "shared", `conversations/${f.id}`, "stranger", f.messages[3]!.id);
      expect(await listed(w.stranger, f.id)).toEqual([[copy, [1, 3]]]);
      await shut([2, 4]);
      await unshare(w, "shared", partly);
      const again = await fork(
        w,
        "stranger",
        await shareTo(w, "shared", `conversations/${f.id}`, "stranger"),
      );
      const second = made(w, again.id, "글");
      await bothWays(w, "stranger", again, "owner", async () => {
        expect(await listed(w.owner, again.id)).toEqual([[second, [1, 2, 3]]]);
        const contents = await Promise.all(
          [1, 2, 3].map(async (v) => (await w.owner.get(`/a/${second}/v/${v}/download`)).body),
        );
        for (const [i, n] of [1, 3, 4].entries()) expect(contents[i]).toContain(`<p>글 ${n}</p>`);
      });
      // The answer with v4's card is made again: a live share follows at the next read.
      const regen = await w.viewer.send(
        "POST",
        `/api/conversations/${f.id}/messages/${f.last}/regenerate`,
        {},
      );
      expect(regen.statusCode).toBe(200);
      await w.waitRun(regen.json<{ run: Run }>().run.id, w.viewer);
      expect(await listed(w.stranger, f.id)).toEqual([[copy, [1, 3]]]);
      await shut([2, 4]);
    });

    it("a version the forker restored waits for an answer that writes one — a named copy does not open it", async () => {
      const w = await start();
      const c = w.app.conversations!.create(w.f.users.owner.id);
      const t = await w.say(c.id, "하나");
      card(w, t.assistant.id, html(w, c.id, t.run.id, "글"), 1);
      const f = await fork(w, "shared", await shareTo(w, "owner", `conversations/${c.id}`, "shared"));
      const copy = made(w, f.id, "글");
      w.app.artifacts!.revert(copy, 1); // v2
      await bothWays(w, "shared", f, "stranger", async () =>
        expect(await versionsOf(w.stranger, copy)).toEqual([1]),
      );
      const next = await w.say(f.id, "둘", undefined, w.viewer);
      const scope = { userId: w.f.users.shared.id, conversationId: f.id, runId: next.run.id };
      w.app.artifacts!.update(scope, copy, { content: "<p>3</p>" });
      const url = `conversations/${f.id}`;
      const live = await shareTo(w, "shared", url, "stranger");
      expect(await versionsOf(w.stranger, copy)).toEqual([1, 2, 3]);
      await unshare(w, "shared", live);
      await shareTo(w, "shared", url, "stranger", next.assistant.id);
      expect(await versionsOf(w.stranger, copy)).toEqual([1, 3]);
    });

    it("a held-back document's file is out, whatever its type — also once the document cannot be read", async () => {
      const w = await start();
      const secret = `syn360${crypto.randomUUID().slice(0, 13)}`;
      const c = w.app.conversations!.create(w.f.users.owner.id);
      const t1 = await w.say(c.id, "보고서");
      const old = await makeFile(w, c.id, t1.assistant.id, "잘린 답의 보고서");
      const oldPicture = await makeFile(w, c.id, t1.assistant.id, "잘린 답의 그림", "png");
      const document = (title: string, runId: string, f: FileMade) =>
        w.app.artifacts!.create(w.artifactScope(c.id, runId), {
          kind: "document",
          title,
          // The type is where the value registered later stands: masked, the reference is no reference any more.
          document: ref(f, `application/x-${secret}`),
        }).artifact.id;
      const report = document("보고서", t1.run.id, old);
      const pictures = document("그림 문서", t1.run.id, oldPicture);
      const regen = await w.owner.send(
        "POST",
        `/api/conversations/${c.id}/messages/${t1.assistant.id}/regenerate`,
        {},
      );
      const { run, assistant } = regen.json<{ run: Run; assistant: Message }>();
      await w.waitRun(run.id);
      const now = await makeFile(w, c.id, assistant.id, "새 보고서");
      const chipped = await makeFile(w, c.id, assistant.id, "칩이 있는 문서");
      const video = await makeFile(w, c.id, assistant.id, "칩이 없는 영상", "mp4");
      const chippedVideo = await makeFile(w, c.id, assistant.id, "칩이 있는 영상", "mp4");
      for (const x of [chipped, chippedVideo]) chip(w, assistant.id, x);
      for (const a of [report, pictures]) {
        w.app.artifacts!.update(w.artifactScope(c.id, run.id), a, {
          document: ref(now, `application/x-${secret}`),
        });
        w.app.artifacts!.revert(a, 1);
        card(w, assistant.id, a, 2);
      }
      const f = await fork(w, "shared", await shareTo(w, "owner", `conversations/${c.id}`, "shared"));
      const at = (x: FileMade) => copyOf(w, f.id, x);
      const url = `conversations/${f.id}`;
      const every = [old, oldPicture, now, chipped, video, chippedVideo];
      const opens = async (shown: FileMade[]) => {
        expect(await fileList(w.stranger, f.id)).toEqual(shown.map(at).sort());
        expect(await contentStatuses(w.stranger, every.map(at))).toEqual(
          every.map((x) => (shown.includes(x) ? 200 : 403)),
        );
        expect(await fileStatuses(w.stranger, at(old))).toEqual(all(4, 403));
      };
      const before = [now, chipped, video, chippedVideo];
      await bothWays(w, "shared", f, "stranger", () => opens(before));
      const frozen = await shareTo(w, "shared", url, "admin", f.last);
      const readable = (title: string) =>
        w.app.artifacts!.versions(made(w, f.id, title)).map((v) => v.content.includes("fileId"));
      expect(readable("보고서")).toEqual([true, true]);
      await masked(w, secret, async () => {
        for (const title of ["보고서", "그림 문서"]) expect(readable(title)).toEqual([false, false]);
        // Which picture or video the document named is not known any more: one without a chip is out too.
        await bothWays(w, "shared", f, "stranger", () => opens([chipped, chippedVideo]));
        // The list frozen before is as it was, and the forker's own reads are whole.
        expect(await fileList(as(w, "admin"), f.id)).toEqual(before.map(at).sort());
        expect(await contentStatuses(w.viewer, every.map(at))).toEqual(all(6, 200));
        const preview = async (id: string) =>
          ids(SharedView.parse((await w.viewer.get(`/api/shares/${id}/view`)).json()).files);
        expect(await preview(frozen)).toEqual(before.map(at).sort());
        const live = await shareTo(w, "shared", url, "stranger");
        expect(await preview(live)).toEqual([chipped, chippedVideo].map(at).sort());
        // Not left for the next check: a viewer sees every live share of the conversation together.
        await unshare(w, "shared", live);
      });
    });

    it("a named copy that cannot be read is enough: its file and a picture or video without a chip are out", async () => {
      const w = await start();
      const secret = `syn360${crypto.randomUUID().slice(0, 13)}`;
      const c = w.app.conversations!.create(w.f.users.owner.id);
      const t = await w.say(c.id, "보고서");
      const file = await makeFile(w, c.id, t.assistant.id, "보고서");
      const video = await makeFile(w, c.id, t.assistant.id, "칩이 없는 영상", "mp4");
      const chipped = await makeFile(w, c.id, t.assistant.id, "칩이 있는 영상", "mp4");
      chip(w, t.assistant.id, chipped);
      const a = w.app.artifacts!.create(w.artifactScope(c.id, t.run.id), {
        kind: "document",
        title: "보고서",
        document: ref(file, `application/x-${secret}`),
      }).artifact.id;
      card(w, t.assistant.id, a, 1);
      const f = await fork(w, "shared", await shareTo(w, "owner", `conversations/${c.id}`, "shared"));
      // The one copy is the one the card names: nothing is held back.
      const copy = made(w, f.id, "보고서");
      const opens = async (shown: FileMade[], status: number) => {
        expect(await versionsOf(w.stranger, copy)).toEqual([1]);
        expect((await w.stranger.get(`/api/artifacts/${copy}/versions/1`)).statusCode).toBe(status);
        expect(await fileList(w.stranger, f.id)).toEqual(shown.map((x) => copyOf(w, f.id, x)).sort());
        const every = [file, video, chipped];
        expect(
          await contentStatuses(
            w.stranger,
            every.map((x) => copyOf(w, f.id, x)),
          ),
        ).toEqual(every.map((x) => (shown.includes(x) ? 200 : 403)));
      };
      await bothWays(w, "shared", f, "stranger", () => opens([file, video, chipped], 200));
      await masked(w, secret, () => bothWays(w, "shared", f, "stranger", () => opens([chipped], 409)));
    });

    it("a document's file goes with the version that can be read — an artifact share, a restored version", async () => {
      const w = await start();
      const secret = `syn360${crypto.randomUUID().slice(0, 13)}`;
      const c = w.app.conversations!.create(w.f.users.owner.id);
      const [t1, t2] = [await w.say(c.id, "하나"), await w.say(c.id, "둘")];
      const [old, now] = [
        await makeFile(w, c.id, t1.assistant.id, "하나"),
        await makeFile(w, c.id, t2.assistant.id, "둘"),
      ];
      const a = w.app.artifacts!.create(w.artifactScope(c.id, t1.run.id), {
        kind: "document",
        title: "보고서",
        document: ref(old, `application/x-${secret}`),
      }).artifact.id;
      w.app.artifacts!.update(w.artifactScope(c.id, t2.run.id), a, { document: ref(now) });
      w.app.artifacts!.revert(a, 1); // v3, of the answer cut next
      leaveList(w, t1.assistant.id);
      const opens = async (shown: FileMade[]) => {
        const target = { audience: "users", userIds: [w.f.users.stranger.id] };
        for (const mode of ["live", "snapshot"]) {
          const r = await w.owner.send("POST", `/api/artifacts/${a}/shares`, { target, mode });
          expect(r.statusCode).toBe(201);
          expect(await versionsOf(w.stranger, a)).toEqual([1, 2, 3]);
          expect(await contentStatuses(w.stranger, [old.id, now.id])).toEqual(
            [old, now].map((x) => (shown.includes(x) ? 200 : 403)),
          );
          await unshare(w, "owner", r.json<Share>().id);
        }
        const s = await shareTo(w, "owner", `conversations/${c.id}`, "stranger");
        expect(await versionsOf(w.stranger, a)).toEqual([2, 3]);
        expect(await fileList(w.stranger, c.id)).toEqual(ids(shown));
        await unshare(w, "owner", s);
      };
      await opens([old, now]);
      await masked(w, secret, () => opens([now]));
    });

    it.each(["txt", "mp4"] as const)(
      "one document forked (%s): neither it nor its files are shown until an answer or a chip names them",
      async (kind) => {
        const w = await start();
        const secret = `syn360${crypto.randomUUID().slice(0, 13)}`;
        const c = w.app.conversations!.create(w.f.users.owner.id);
        const t = await w.say(c.id, "보고서");
        const [one, two] = [
          await makeFile(w, c.id, t.assistant.id, "하나", kind),
          await makeFile(w, c.id, t.assistant.id, "둘", kind),
        ];
        const scope = w.artifactScope(c.id, t.run.id);
        const document = (f: FileMade) => ({ document: ref(f, `application/x-${secret}`) });
        const a = w.app.artifacts!.create(scope, { kind: "document", title: "보고서", ...document(one) })
          .artifact.id;
        w.app.artifacts!.update(scope, a, document(two));
        const f = await fork(w, "shared", await shareTo(w, "owner", `artifacts/${a}`, "shared"));
        const copies = [one, two].map((x) => copyOf(w, f.id, x));
        const nothing = async () => {
          expect(await listed(w.stranger, f.id)).toEqual([]);
          expect(await fileList(w.stranger, f.id)).toEqual([]);
          for (const id of copies) expect(await fileStatuses(w.stranger, id)).toEqual(all(4, 403));
        };
        await bothWays(w, "shared", f, "stranger", nothing);
        await masked(w, secret, () => bothWays(w, "shared", f, "stranger", nothing));
        // An answer of the fork writes a version that names one; its chip names the other.
        const next = await w.say(f.id, "이어서", undefined, w.viewer);
        const own = w.app.files!.get(copies[0]!)!;
        w.app.artifacts!.update(
          { userId: w.f.users.shared.id, conversationId: f.id, runId: next.run.id },
          made(w, f.id, "보고서"),
          { document: { fileId: own.id, name: own.name, mimeType: own.mediaType } },
        );
        const live = await shareTo(w, "shared", `conversations/${f.id}`, "stranger");
        expect(await versionsOf(w.stranger, made(w, f.id, "보고서"))).toEqual([3]);
        expect(await fileList(w.stranger, f.id)).toEqual([copies[0]]);
        const other = w.app.files!.get(copies[1]!)!;
        chip(w, next.assistant.id, other);
        expect(await fileList(w.stranger, f.id)).toEqual([...copies].sort());
        await unshare(w, "shared", live);
      },
    );

    it("a document file of an answer still being written, moved to the fork's last message, is out", async () => {
      const w = await start();
      const c = w.app.conversations!.create(w.f.users.owner.id);
      await w.say(c.id, "하나");
      const writing = (await w.say(c.id, "둘")).assistant.id;
      // Its chips come when it ends. A picture is no document (docs/decisions/sharing.md).
      const [doc, picture] = [
        await makeFile(w, c.id, writing, "쓰는 중인 문서"),
        await makeFile(w, c.id, writing, "쓰는 중인 그림", "png"),
      ];
      w.db.update(messages).set({ status: "streaming" }).where(eq(messages.id, writing)).run();
      const f = await fork(w, "shared", await shareTo(w, "owner", `conversations/${c.id}`, "shared"));
      const at = (x: FileMade) => copyOf(w, f.id, x);
      expect(w.app.files!.list(f.id).map((x) => x.messageId)).toEqual([f.last, f.last]);
      await bothWays(w, "shared", f, "stranger", async () => {
        expect(await fileList(w.stranger, f.id)).toEqual([at(picture)]);
        expect(await fileStatuses(w.stranger, at(doc))).toEqual(all(4, 403));
      });
    });

    it("a list stored before stays as it is; a live share stores none and follows the rule at its next read", async () => {
      const w = await start();
      const c = w.app.conversations!.create(w.f.users.owner.id);
      const t = await w.say(c.id, "보고서");
      const file = await makeFile(w, c.id, t.assistant.id, "보고서");
      const a = w.app.artifacts!.create(w.artifactScope(c.id, t.run.id), {
        kind: "document",
        title: "보고서",
        document: ref(file),
      }).artifact.id;
      const page = html(w, c.id, t.run.id, "글");
      for (const x of [a, page]) card(w, t.assistant.id, x, 1);
      const f = await fork(w, "shared", await shareTo(w, "owner", `conversations/${c.id}`, "shared"));
      const url = `conversations/${f.id}`;
      const snapshot = await shareTo(w, "shared", url, "stranger", f.last);
      // As an earlier build stored it: every attached file, no copied version.
      const sql = w.db.$client;
      sql
        .prepare("delete from share_snapshots where share_id = ? and item_type = 'artifact_version'")
        .run(snapshot);
      const open = async () => [
        await fileList(w.stranger, f.id),
        await versionsOf(w.stranger, made(w, f.id, "보고서")),
        await versionsOf(w.stranger, made(w, f.id, "글")),
      ];
      const copy = copyOf(w, f.id, file);
      expect(await open()).toEqual([[copy], 403, 403]);
      expect(await fileStatuses(w.stranger, copy)).toEqual(all(4, 200));
      await unshare(w, "shared", snapshot);
      const live = await shareTo(w, "shared", url, "stranger");
      expect(sql.prepare("select count(*) as n from share_snapshots where share_id = ?").get(live)).toEqual({
        n: 0,
      });
      expect(await open()).toEqual([[copy], [1], [1]]);
      // The answer that names them is made again: neither the versions nor the file is in the list any more.
      const regen = await w.viewer.send("POST", `/api/${url}/messages/${f.last}/regenerate`, {});
      expect(regen.statusCode).toBe(200);
      await w.waitRun(regen.json<{ run: Run }>().run.id, w.viewer);
      expect(await open()).toEqual([[], 403, 403]);
      expect(await fileStatuses(w.stranger, copy)).toEqual(all(4, 403));
    });

    it("a conversation that is no fork keeps every attached file, chip or none, readable documents or not", async () => {
      const w = await start();
      const secret = `syn360${crypto.randomUUID().slice(0, 13)}`;
      const c = w.app.conversations!.create(w.f.users.owner.id);
      const t = await w.say(c.id, "보고서");
      const files = [
        await makeFile(w, c.id, t.assistant.id, "문서"),
        await makeFile(w, c.id, t.assistant.id, "영상", "mp4"),
      ];
      const a = w.app.artifacts!.create(w.artifactScope(c.id, t.run.id), {
        kind: "document",
        title: "보고서",
        document: ref(files[0]!, `application/x-${secret}`),
      }).artifact.id;
      const opens = async () => {
        expect(await versionsOf(w.viewer, a)).toEqual([1]);
        expect(await fileList(w.viewer, c.id)).toEqual(ids(files));
        for (const x of files) expect((await fileStatuses(w.viewer, x.id)).slice(0, 2)).toEqual([200, 200]);
      };
      const f = { id: c.id, last: t.assistant.id };
      await bothWays(w, "owner", f, "shared", opens);
      const own = await shareTo(w, "owner", `artifacts/${a}`, "shared");
      expect(await versionsOf(w.viewer, a)).toEqual([1]);
      expect(await Promise.all(files.map(async (x) => (await fileStatuses(w.viewer, x.id))[1]))).toEqual([
        200, 403,
      ]);
      await unshare(w, "owner", own);
      await masked(w, secret, () => bothWays(w, "owner", f, "shared", opens));
    });
  });
});

describe("read receipts — 열람 확인 (#52, FR-14.6)", () => {
  it("the owner sees who opened it and when; the owner's own preview does not count", async () => {
    const w = await snapshotWorld();
    const mine = async () => (await w.owner.get(`/api/shares/${w.share.id}`)).json<Share>();
    expect((await mine()).views).toEqual([]);
    expect((await w.owner.get(`/api/shares/${w.share.id}/view`)).statusCode).toBe(200);
    expect((await mine()).views).toEqual([]);
    const incoming = async () =>
      (await w.viewer.get("/api/shared-with-me")).json<{ items: { id: string; viewedAt: number | null }[] }>()
        .items;
    expect((await incoming())[0]!.viewedAt).toBeNull();
    const view = SharedView.parse((await w.viewer.get(`/api/shares/${w.share.id}/view`)).json());
    expect(view.viewer).toBeNull(); // not a schedule result: nothing to choose
    const seen = (await mine()).views;
    expect(seen.map((v) => [v.id, v.name])).toEqual([[w.f.users.shared.id, "shared"]]);
    expect(seen[0]!.firstViewedAt).toBeGreaterThan(0);
    expect((await incoming())[0]!.viewedAt).toBe(seen[0]!.firstViewedAt);
    // A stranger's refused look leaves no receipt.
    expect((await w.stranger.get(`/api/shares/${w.share.id}/view`)).statusCode).toBe(403);
    expect((await mine()).views).toHaveLength(1);
    // The viewer never sees receipts (the share itself is the owner's).
    expect((await w.viewer.get(`/api/shares/${w.share.id}`)).statusCode).toBe(403);
  });
});

describe("내가 공유한 것 — every share I made, in pages (#738)", () => {
  type W = Awaited<ReturnType<typeof start>>;
  const page = async (who: W["owner"], cursor?: string | null) => {
    const r = await who.get(`/api/shared-by-me${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    expect(r.statusCode).toBe(200);
    return SharedByMeResponse.parse(r.json());
  };
  const family = { target: { audience: "family" }, mode: "live" };

  it("gives them newest first, 50 at a time, none missed or twice — ones made at once, turned off and of artifacts too", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id, { title: "대화" });
    const t = await w.say(c.id, "질문");
    const { artifact } = w.app.artifacts!.create(w.artifactScope(c.id, t.run.id), {
      kind: "html",
      title: "표",
      content: "<p>1</p>",
    });
    // Eight by eight in the same millisecond: the ends of both pages are among them. Written at once, not by requests.
    let now = 0;
    const store = new ShareStore(w.db, () => now);
    const made = store.atomically(() =>
      Array.from({ length: 120 }, (_, i) => {
        now = 1_000 + Math.floor(i / 8);
        return store.create({
          ownerId: w.f.users.owner.id,
          itemKind: i % 10 ? "conversation" : "artifact",
          itemId: i % 10 ? c.id : artifact.id,
          conversationId: c.id,
          target: { audience: "family" },
          mode: "live",
          boundaryMessageId: null,
          snapshot: [],
        }).id;
      }),
    );
    expect((await w.owner.send("DELETE", `/api/shares/${made[119]}`)).statusCode).toBe(200);

    const one = await page(w.owner);
    const two = await page(w.owner, one.nextCursor);
    const three = await page(w.owner, two.nextCursor);
    expect([one, two, three].map((p) => p.items.length)).toEqual([50, 50, 20]);
    expect(three.nextCursor).toBeNull();
    const all = [one, two, three].flatMap((p) => p.items);
    expect(new Set(all.map((s) => s.id))).toEqual(new Set(made));
    expect(all.map((s) => s.createdAt)).toEqual(all.map((s) => s.createdAt).sort((a, b) => b - a));
    expect(all.filter((s) => s.revokedAt !== null).map((s) => s.id)).toEqual([made[119]]);
    expect(all.filter((s) => s.itemKind === "artifact")).toHaveLength(12);
    for (const s of all) expect(s.title).toBe(s.itemKind === "artifact" ? "표" : "대화");
  });

  it("is the signed-in account's own: no one else's, none without a sign-in, never stored", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id, { title: "대화" });
    await w.share(c.id, { target: { audience: "users", userIds: [w.f.users.shared.id] }, mode: "live" });
    const r = await w.owner.get("/api/shared-by-me");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.json().items).toHaveLength(1);
    // The one it reaches, and one it does not.
    const reached = async (who: W["owner"]) => (await who.get("/api/shared-with-me")).json().items.length;
    expect([await reached(w.viewer), await reached(w.stranger)]).toEqual([1, 0]);
    for (const who of [w.viewer, w.stranger])
      expect(await page(who)).toEqual({ items: [], nextCursor: null });
    const bare = await w.app.inject({ url: "/api/shared-by-me", headers: { host: "localhost:3000" } });
    expect(bare.statusCode).toBe(401);
    // A page opened as another account (this browser's sign-in changed meanwhile).
    const stale = await w.app.inject({
      url: "/api/shared-by-me",
      headers: {
        host: "localhost:3000",
        cookie: w.f.cookies.owner,
        [ACCOUNT_HEADER]: w.f.users.stranger.id,
      },
    });
    expect([stale.statusCode, stale.json().error]).toEqual([409, "account_mismatch"]);
    for (const bad of ["x", "1", "1:", ":a", "1:a b", "1:a:b"])
      expect((await w.owner.get(`/api/shared-by-me?cursor=${encodeURIComponent(bad)}`)).statusCode).toBe(400);
  });

  it("gives each share the title of what it shows: an artifact renamed since a snapshot of it has both", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id, { title: "대화" });
    const t = await w.say(c.id, "질문");
    const at = w.artifactScope(c.id, t.run.id);
    const { artifact } = w.app.artifacts!.create(at, { kind: "html", title: "옛 표", content: "<p>1</p>" });
    const share = async (mode: string) =>
      (await w.owner.send("POST", `/api/artifacts/${artifact.id}/shares`, { ...family, mode })).json<Share>();
    const old = await share("snapshot");
    w.app.artifacts!.update(at, artifact.id, { title: "새 표", content: "<p>2</p>" });
    const now = await share("live");
    const { items } = await page(w.owner);
    expect(new Map(items.map((s) => [s.id, s.title]))).toEqual(
      new Map([
        [old.id, "옛 표"],
        [now.id, "새 표"],
      ]),
    );
  });

  it("masks a secret registered after the share in the titles of conversations and artifacts", async () => {
    const w = await start();
    const late = `sk-ant-mine${crypto.randomUUID().replaceAll("-", "")}`;
    const c = w.app.conversations!.create(w.f.users.owner.id, { title: `보고서 ${late}` });
    const t = await w.say(c.id, "질문");
    const { artifact } = w.app.artifacts!.create(w.artifactScope(c.id, t.run.id), {
      kind: "html",
      title: `문서 ${late}`,
      content: "<p>1</p>",
    });
    await w.share(c.id, family);
    expect((await w.owner.send("POST", `/api/artifacts/${artifact.id}/shares`, family)).statusCode).toBe(201);
    try {
      knownSecrets.add(late);
      const { items } = await page(w.owner);
      expect(items.map((s) => s.itemKind).sort()).toEqual(["artifact", "conversation"]);
      expect(JSON.stringify(items)).not.toContain(late);
      for (const s of items) expect(s.title).toMatch(s.itemKind === "artifact" ? /^문서 \S/ : /^보고서 \S/);
    } finally {
      knownSecrets.remove(late);
    }
  });
});

describe("shared schedule results — 알림 받기 선택 (#52, FR-8.8)", () => {
  it("a viewer who chose it is told of a new result in their projection, with the shared body", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id, { title: "아침 브리핑", kind: "schedule" });
    w.app.conversations!.append(c.id, { role: "assistant", parts: [{ type: "text", text: "어제 결과" }] });
    const live = await w.share(c.id, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "live",
    });
    const normal = w.app.conversations!.create(w.f.users.owner.id);
    const other = await w.share(normal.id, { target: { audience: "family" }, mode: "live" });
    const put = (who: typeof w.viewer, id: string, notifyResults: unknown) =>
      who.send("PUT", `/api/shares/${id}/subscription`, { notifyResults });
    expect(SharedView.parse((await w.viewer.get(`/api/shares/${live.id}/view`)).json()).viewer).toEqual({
      notifyResults: false,
    });
    expect((await put(w.viewer, other.id, true)).json()).toEqual({ error: "share_not_schedule_result" });
    expect((await put(w.viewer, live.id, "yes")).statusCode).toBe(400);
    expect((await put(w.owner, live.id, true)).json()).toEqual({ error: "share_own_item" });
    expect((await put(w.viewer, live.id, true)).statusCode).toBe(200);
    expect(SharedView.parse((await w.viewer.get(`/api/shares/${live.id}/view`)).json()).viewer).toEqual({
      notifyResults: true,
    });

    const result = w.app.conversations!.append(c.id, {
      role: "assistant",
      parts: [{ type: "text", text: "삼성전자 3% 상승 — 비밀 요약" }],
    });
    const input = {
      kind: "schedule_succeeded" as const,
      scheduleName: "아침 브리핑",
      summary: "삼성전자 3% 상승 — 비밀 요약",
      url: `/c/${c.id}`,
      ref: { kind: "conversation", id: c.id },
    };
    notifyResultSubscribers(w.app.sharing!, w.app.notifications, {
      conversationId: c.id,
      messageId: result.id,
      input,
      dedupeKey: "schedule-run:test-1",
    });
    const inbox = async (who: typeof w.viewer) =>
      (await who.get("/api/notifications"))
        .json<{ items: { kind: string; body: string; url: string }[] }>()
        .items.filter((n) => n.kind !== "share_received");
    const got = await inbox(w.viewer);
    expect(got).toHaveLength(1);
    expect(got[0]!.url).toBe(`/shared/${live.id}`);
    expect(got[0]!.body).not.toContain("삼성전자"); // the result stays off a lock screen that is not the owner's
    // Not chosen: nothing. Once only per run.
    expect(await inbox(w.stranger)).toEqual([]);
    notifyResultSubscribers(w.app.sharing!, w.app.notifications, {
      conversationId: c.id,
      messageId: result.id,
      input,
      dedupeKey: "schedule-run:test-1",
    });
    expect(await inbox(w.viewer)).toHaveLength(1);
    // The share revoked: no more.
    expect((await w.owner.send("DELETE", `/api/shares/${live.id}`)).statusCode).toBe(200);
    notifyResultSubscribers(w.app.sharing!, w.app.notifications, {
      conversationId: c.id,
      messageId: result.id,
      input,
      dedupeKey: "schedule-run:test-2",
    });
    // Nothing new — and the inbox re-checks the share on every read, so the earlier one is gone from it too.
    expect(await inbox(w.viewer)).toEqual([]);
  });

  it("a snapshot never tells of a result after its boundary", async () => {
    const w = await start();
    const c = w.app.conversations!.create(w.f.users.owner.id, { title: "아침 브리핑", kind: "schedule" });
    const first = w.app.conversations!.append(c.id, {
      role: "assistant",
      parts: [{ type: "text", text: "1" }],
    });
    const snap = await w.share(c.id, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "snapshot",
      boundaryMessageId: first.id,
    });
    expect(
      (await w.viewer.send("PUT", `/api/shares/${snap.id}/subscription`, { notifyResults: true })).statusCode,
    ).toBe(200);
    const next = w.app.conversations!.append(c.id, {
      role: "assistant",
      parts: [{ type: "text", text: "2" }],
    });
    notifyResultSubscribers(w.app.sharing!, w.app.notifications, {
      conversationId: c.id,
      messageId: next.id,
      input: { kind: "schedule_failed", scheduleName: "아침 브리핑", reason: "x", url: `/c/${c.id}` },
      dedupeKey: "schedule-run:snap",
    });
    const items = (await w.viewer.get("/api/notifications")).json<{ items: { kind: string }[] }>().items;
    expect(items.filter((n) => n.kind !== "share_received")).toEqual([]);
  });
});

describe("fork — remapParts (#52)", () => {
  it("moves every id to the copy's and drops what the copy does not have", () => {
    const ids = {
      message: new Map<string, string>(),
      file: new Map([["f1", "F1"]]),
      artifact: new Map([["a1", { id: "A1", versions: new Map([[3, 1]]) }]]),
      source: new Map([["s1", "S1"]]),
    };
    const out = remapParts(
      [
        { type: "text", text: "본문" },
        { type: "reasoning", text: REASONING },
        { type: "tool_result", callId: "t", output: { raw: RAW } },
        { type: "file_ref", fileId: "f1", name: "a.txt" },
        { type: "file_ref", fileId: "f2" },
        { type: "artifact_ref", artifactId: "a1", version: 3 },
        { type: "artifact_ref", artifactId: "a1", version: 2 },
        { type: "artifact_ref", artifactId: "a9" },
        { type: "citation_ref", citationId: "c1" },
        { type: "table", columns: [], rows: [], artifactId: "a9", artifactVersion: 1 },
        {
          type: "citation_note",
          missing: [],
          markers: [],
          citations: [
            {
              n: 1,
              status: "verified",
              sourceId: "s1",
              title: "t",
              site: "s",
              url: "u",
              publishedAt: null,
              quote: "q",
            },
            {
              n: 2,
              status: "verified",
              sourceId: "s2",
              title: "t",
              site: "s",
              url: "u",
              publishedAt: null,
              quote: "q",
            },
          ],
        },
      ],
      ids,
    );
    const raw = JSON.stringify(out);
    expect(raw).not.toContain(REASONING);
    expect(raw).not.toContain(RAW);
    for (const old of ['"f1"', '"f2"', '"a1"', '"a9"', '"s1"', '"s2"', '"c1"'])
      expect(raw).not.toContain(old);
    expect(out).toContainEqual({ type: "file_ref", fileId: "F1", name: "a.txt" });
    expect(out).toContainEqual({ type: "artifact_ref", artifactId: "A1", version: 1 });
    expect(out.filter((p) => p.type === "artifact_ref")).toHaveLength(1);
    expect(out).toContainEqual({ type: "table", columns: [], rows: [] });
    const note = out.find((p) => p.type === "citation_note")!;
    expect(note.type === "citation_note" && note.citations.map((c) => c.sourceId)).toEqual(["S1", null]);
  });

  it("#383 C4 (b): numbers that stand for no citation (unknown_source) come to the copy as they are", () => {
    const ids = {
      message: new Map<string, string>(),
      file: new Map<string, string>(),
      artifact: new Map<string, { id: string; versions: Map<number, number> }>(),
      source: new Map<string, string>(),
    };
    const unknown = (n: number) => ({
      n,
      status: "unknown_source" as const,
      sourceId: null,
      title: null,
      site: null,
      url: null,
      publishedAt: null,
      quote: null,
    });
    const note = {
      type: "citation_note" as const,
      missing: [],
      markers: [
        { n: 1, start: 0, end: 3 },
        { n: 2, start: 5, end: 8 },
      ],
      citations: [unknown(1), unknown(2)],
    };
    // Nothing of another conversation to move (no source, file, place or row): the screen draws the same bundle line.
    expect(remapParts([note], ids)).toEqual([note]);
  });

  it("#306: a finance table's chart moves to the copy's chart version; without the copy's table or chart it is cut", () => {
    const ids = {
      message: new Map<string, string>(),
      file: new Map<string, string>(),
      artifact: new Map([
        ["t1", { id: "T1", versions: new Map([[1, 1]]) }],
        ["c1", { id: "C1", versions: new Map([[1, 1]]) }],
        ["t2", { id: "T2", versions: new Map([[1, 1]]) }],
      ]),
      source: new Map<string, string>(),
    };
    const table = (artifactId: string, chart: string): Extract<MessagePart, { type: "table" }> => ({
      type: "table",
      columns: [],
      rows: [],
      artifactId,
      artifactVersion: 1,
      chart: { artifactId: chart, version: 1 },
    });
    const out = remapParts([table("t1", "c1"), table("t2", "c9"), table("t9", "c1")], ids);
    expect(out).toEqual([
      { ...table("T1", "C1") },
      { type: "table", columns: [], rows: [], artifactId: "T2", artifactVersion: 1 },
      { type: "table", columns: [], rows: [] },
    ]);
  });

  it("#186: a file citation's fileId moves to the copy's file (also inside the locator); a file not copied is cut", () => {
    const ids = {
      message: new Map<string, string>(),
      file: new Map([["f1", "F1"]]),
      artifact: new Map<string, { id: string; versions: Map<number, number> }>(),
      source: new Map<string, string>(),
      citation: new Map([
        ["c1", "C1"],
        ["c2", "C2"],
      ]),
    };
    const rev = "a".repeat(64);
    const entry = (n: number, fileId: string | undefined, locator?: boolean) => ({
      n,
      status: (locator ? "verified" : "snippet_not_found") as "verified" | "snippet_not_found",
      sourceId: null,
      title: "보고서.pdf",
      site: locator ? "12쪽" : null,
      url: null,
      publishedAt: null,
      quote: "파일의 구절이에요 열두 쪽",
      ...(locator && fileId
        ? {
            locator: {
              fileId,
              fileRevision: rev,
              kind: "page" as const,
              page: 12,
              charRange: [3, 9] as [number, number],
              bbox: [0.1, 0.1, 0.2, 0.05] as [number, number, number, number],
            },
          }
        : {}),
      ...(fileId ? { fileId } : {}),
      citationId: `c${n}`,
    });
    const out = remapParts(
      [
        {
          type: "citation_note",
          missing: [],
          markers: [],
          // Verified (id in the locator too), not verified (id only), a file the copy lacks, an entry from before #186.
          citations: [entry(1, "f1", true), entry(2, "f1"), entry(3, "f2", true), entry(4, undefined)],
        },
      ],
      ids,
    );
    const note = out[0]!;
    expect(note.type).toBe("citation_note");
    const cites = note.type === "citation_note" ? note.citations : [];
    expect(cites.map((c) => [c.n, c.fileId, c.locator?.fileId])).toEqual([
      [1, "F1", "F1"],
      [2, "F1", undefined],
      [3, undefined, undefined],
      [4, undefined, undefined],
    ]);
    expect(JSON.stringify(out)).not.toMatch(/"f[12]"/);
    // The citation rows copied into the fork (review 2차); one not copied is cut.
    expect(cites.map((c) => c.citationId)).toEqual(["C1", "C2", undefined, undefined]);
    // A note whose row was not copied keeps its place as a unit only (review #186 6차): no range, no box.
    const legacyNote = remapParts(
      [
        {
          type: "citation_note",
          missing: [],
          markers: [],
          citations: [{ ...entry(5, "f1", true), citationId: "c-not-copied" }],
        },
      ],
      ids,
    )[0]!;
    const legacy = legacyNote.type === "citation_note" ? legacyNote.citations[0]! : undefined;
    expect([legacy?.citationId, legacy?.locator?.fileId, legacy?.locator?.page]).toEqual([
      undefined,
      "F1",
      12,
    ]);
    expect([legacy?.locator?.charRange, legacy?.locator?.bbox]).toEqual([undefined, undefined]);
    expect(cites[0]!.locator?.charRange).toEqual([3, 9]);
    expect(JSON.stringify(out)).not.toMatch(/"c[1-4]"/);
    expect(CitationNotePart.parse(note)).toEqual(note);
  });
});

describe("#297: a forked file citation's locator goes through its column's final check (P1-8)", () => {
  it("the copy's locator holds none of the five forms — each masked in its JSON form, still a locator of the copy's file; one only its structure holds: the column's replacement, as the re-mask stores it (PR #346 r5)", async () => {
    // The background rescrub waits: the original row still holds it when the fork copies it.
    const w = await start({ rescrub: { delayMs: 600_000 } });
    const c = w.app.conversations!.create(w.f.users.owner.id, { title: "보고서" });
    const f1 = await w.upload(c.id, "첫째.txt", "첫째 파일");
    const t1 = await w.say(c.id, "첫 질문", [f1]);
    // [registered value (what the JSON text holds), raw text]: a backslash, a quote, a control escape, a \u escape, a
    // lone surrogate.
    const forms: [string, string][] = [
      ["SYN297aa\\\\", "SYN297aa\\"],
      ['SYN297bb\\"', 'SYN297bb"'],
      ["SYN297cc\\n", "SYN297cc\n"],
      ["SYN297dd\\u0001", "SYN297dd\u0001"],
      ["SYN297ee\\ud800", "SYN297ee\ud800"],
    ];
    const raw = forms.map(([, r]) => `앞 ${r} 뒤`).join(" / ");
    const rev = "a".repeat(64);
    const snippet = "첫째 파일의 구절이에요 그대로 인용";
    const rowId = crypto.randomUUID();
    const pageId = crypto.randomUUID();
    const pageSnippet = "첫째 파일의 다른 구절이에요";
    const sql = w.db.$client;
    const insert = sql.prepare(
      `insert into citations (id, run_id, conversation_id, user_id, n, source_id, status, snippet, snippet_key, quote,
         file_id, locator, unit_hash, complete) values (?, ?, ?, ?, ?, null, 'verified', ?, ?, ?, ?, ?, null, 1)`,
    );
    // A second one whose place only the locator's structure holds once registered (`"page":297}`).
    insert.run(
      pageId,
      t1.run.id,
      c.id,
      w.f.users.owner.id,
      3,
      pageSnippet,
      snippetKey(pageSnippet),
      pageSnippet,
      f1,
      JSON.stringify({ fileId: f1, fileRevision: rev, kind: "page", page: 297 }),
    );
    insert.run(
      rowId,
      t1.run.id,
      c.id,
      w.f.users.owner.id,
      2,
      snippet,
      snippetKey(snippet),
      snippet,
      f1,
      JSON.stringify({
        fileId: f1,
        fileRevision: rev,
        kind: "cell_range",
        sheet: `표 ${raw} 끝`,
        range: "B2",
        sheetNo: 2,
      }),
    );
    const note = {
      type: "citation_note",
      missing: [],
      markers: [],
      citations: [
        {
          n: 2,
          status: "verified",
          sourceId: null,
          title: "첫째.txt",
          site: "B2",
          url: null,
          publishedAt: null,
          quote: snippet,
          fileId: f1,
          locator: { fileId: f1, fileRevision: rev, kind: "cell_range", range: "B2" },
          citationId: rowId,
        },
        {
          n: 3,
          status: "verified",
          sourceId: null,
          title: "첫째.txt",
          site: "297쪽",
          url: null,
          publishedAt: null,
          quote: pageSnippet,
          fileId: f1,
          locator: { fileId: f1, fileRevision: rev, kind: "page", page: 297 },
          citationId: pageId,
        },
      ],
    };
    const parts = w.app.conversations!.messageById(t1.assistant.id)!.parts as object[];
    w.db
      .update(messages)
      .set({ parts: [...parts, note] as Message["parts"] })
      .where(eq(messages.id, t1.assistant.id))
      .run();
    // Shared after: the row is the snapshot's (a note of the boundary's answer names it).
    const share = await w.share(c.id, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "snapshot",
      boundaryMessageId: t1.assistant.id,
    });
    for (const [v] of forms) knownSecrets.add(v);
    knownSecrets.add('"page":297}');
    try {
      expect(
        JSON.stringify(
          (sql.prepare("select locator from citations where id = ?").get(rowId) as { locator: string })
            .locator,
        ),
      ).toContain("SYN297bb");
      const r = await w.viewer.send("POST", `/api/shares/${share.id}/fork`);
      expect(r.statusCode, r.body).toBe(201);
      const fork = r.json<Fork>().conversation;
      const rows = sql
        .prepare("select locator from citations where conversation_id = ? and file_id is not null order by n")
        .all(fork.id) as { locator: string | null }[];
      expect(rows.length).toBe(2);
      // The place only its structure holds: the column's approved replacement (no place), as the re-mask stores it.
      expect(rows[1]!.locator).toBe(replacementOf("citations.locator"));
      const stored = rows[0]!.locator!;
      for (const [v] of forms) expect(stored).not.toContain(v);
      expect(stored).not.toContain("SYN297");
      const loc = JSON.parse(stored) as { fileId: string; sheet: string; range: string };
      expect(loc.sheet).toBe(`표 ${forms.map(() => "앞 [숨김] 뒤").join(" / ")} 끝`);
      expect(loc.range).toBe("B2");
      expect(loc.fileId).not.toBe(f1);
    } finally {
      for (const [v] of forms) knownSecrets.remove(v);
      knownSecrets.remove('"page":297}');
    }
  });
});
