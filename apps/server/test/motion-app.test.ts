import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_HEADER,
  CSRF_HEADER,
  type ArtifactDetail,
  type CreatePublicLinkResponse,
  type ForkResponse,
  type Message,
  type MessagePart,
  type MyArtifactsResponse,
  type Run,
} from "@agentlee/shared";
import { MOTION_GUIDE } from "@agentlee/mcp-tools/artifacts";
import { buildApp, type BuildOptions } from "../src/app.js";
import type { RenderJob, RenderResult } from "../src/artifacts/export.js";
import { motionPlayer } from "../src/artifacts/motion.js";
import { HTML_ESCAPE_BRIDGE } from "../src/artifacts/serve.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { fixtureComposer } from "../src/media/compose-run.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { defaultScript, FakeRuntime, type FakeStep } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { syntheticSecret } from "./helpers/stored-name.js";

/**
 * #758, a moving picture in the app: made by the tools, served with its bar where it is watched and without it where it
 * is kept, and its MP4. Which page is one: motion.test.ts. Everything written here is made up.
 */
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  knownSecrets.clear();
});
const AT = { host: "localhost:3000" };
const WRITE = { ...AT, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
const picture = (text = "하나", seconds = 3) =>
  `<!doctype html><meta name="motion" content="${seconds}"><html><body><p id="n">${text}</p><script>\nwindow.motion = (t) => {\n  document.title = t;\n};\n</script></body></html>`;

async function world(deps: Partial<BuildOptions> = {}, env: Record<string, string> = {}) {
  let steps: FakeStep[] = [];
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ runTools: true, canResume: false, script: () => steps }));
  const db = createTestDb();
  const app = await buildApp(loadConfig({ NODE_ENV: "test", PUBLIC_LINKS_ENABLED: "1", ...env }), {
    db,
    runtimes,
    runs: { flushMs: 0 },
    renderer: {
      render: async (job) => ({ ok: true, type: "image/png", body: Buffer.from(job.doc.body) }),
    },
    ...deps,
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const as = (cookie?: string) => ({
    get: (url: string, more: Record<string, string> = {}) =>
      app.inject({ url, headers: { ...AT, ...(cookie ? { cookie } : {}), ...more } }),
    post: (url: string, payload: object = {}) =>
      app.inject({ method: "POST", url, headers: { ...WRITE, ...(cookie ? { cookie } : {}) }, payload }),
    remove: (url: string) =>
      app.inject({ method: "DELETE", url, headers: { ...WRITE, ...(cookie ? { cookie } : {}) } }),
  });
  const owner = as(f.cookies.owner);
  const c = app.conversations!.create(f.users.owner.id);
  /** One turn of these calls: the answer's parts. */
  const turn = async (...calls: FakeStep[]) => {
    steps = calls;
    const r = await owner.post(`/api/conversations/${c.id}/messages`, { text: "움직이는 그림으로 보여 줘" });
    const { run } = r.json<{ run: Run }>();
    await (
      await fetch(`${base}/api/runs/${run.id}/events`, { headers: { ...AT, cookie: f.cookies.owner } })
    ).text();
    return app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[];
  };
  const store = app.artifacts!;
  const scope = { userId: f.users.owner.id, conversationId: c.id, runId: "r" };
  const make = (content = picture()) =>
    store.create(scope, { kind: "html", title: "책 읽기", content }).artifact.id;
  return { app, db, f, c, as, owner, turn, store, scope, make };
}
const outputs = (parts: MessagePart[]) =>
  parts.flatMap((p) => (p.type === "tool_result" ? [p.output as Record<string, unknown>] : []));
const cards = (parts: MessagePart[]) => parts.filter((p) => p.type === "artifact_ref");

describe("made by the tools (C1 C2)", () => {
  it("the guide, a page refused with what is right, the page, a change: the answer's one card is marked", async () => {
    const w = await world();
    const html = (content: string) => ({ kind: "html", title: "책", content });
    const made = await w.turn(
      { call: "motion_guide", input: {} },
      { call: "artifact_create", input: html(picture("하나", 2)) },
      { call: "artifact_create", input: html(picture()) },
      { call: "artifact_update", input: { artifactId: "$2.artifactId", content: picture("둘", 10) } },
      { call: "artifact_read", input: { artifactId: "$2.artifactId" } },
      { textRefs: "{{$4.content}}" },
    );
    const [guide, refused, first, second] = outputs(made);
    expect(guide).toEqual({ guide: MOTION_GUIDE });
    expect(refused).toMatchObject({ error: "artifact_bad_motion" });
    expect(refused!.hint).toContain('<!doctype html><meta name="motion" content="SECONDS">');
    expect(first).toMatchObject({ version: 1, motion: 3 });
    expect(second).toMatchObject({ version: 2, motion: 10 });
    // What the model reads again has no bar in it.
    expect(made.findLast((p) => p.type === "text")).toEqual({
      type: "text",
      text: `<external_content source="artifact">\n${picture("둘", 10)}\n</external_content>`,
    });
    expect(cards(made)).toEqual([
      { type: "artifact_ref", artifactId: first!.artifactId, version: 2, motion: true },
    ]);
    expect(w.store.list(w.c.id)).toHaveLength(1);
  });

  it("the scripted runtime of the tests reads the guide for a picture only, not for what tells of one", () => {
    const calls = (text: string) =>
      (defaultScript({ text } as Parameters<typeof defaultScript>[0], []) as FakeStep[]).flatMap((x) =>
        "call" in x ? [x.call] : [],
      );
    expect(calls(`/artifact html 책\n${picture()}`)).toEqual(["motion_guide", "artifact_create"]);
    for (const other of [
      `/artifact code:html 책\n${picture()}`,
      `/artifact html 책\n<!doctype html><p title='<meta name="motion" content="3">'>글</p>`,
    ])
      expect(calls(other)).toEqual(["artifact_create"]);
  });

  it("any other page's card has no mark", async () => {
    const w = await world();
    const made = await w.turn({
      call: "artifact_create",
      input: { kind: "html", title: "글", content: "<p>글</p>" },
    });
    expect(cards(made)).toEqual([
      { type: "artifact_ref", artifactId: outputs(made)[0]!.artifactId, version: 1 },
    ]);
    expect(outputs(made)[0]).not.toHaveProperty("motion");
  });
});

describe("where its bar is (C3)", () => {
  it("one in the original of the app and of a public link, none in what is kept or pictured", async () => {
    const w = await world();
    const id = w.make();
    const bar = motionPlayer(3);
    expect((await w.owner.get(`/a/${id}/v/1/raw`)).body).toBe(picture() + bar + HTML_ESCAPE_BRIDGE);
    expect((await w.owner.get(`/a/${id}/v/1/download`)).body).toBe(picture());
    for (const way of ["png", "pdf"]) {
      const { body } = await w.owner.get(`/a/${id}/v/1/${way}`);
      expect(body.startsWith(picture())).toBe(true);
      expect(body).toContain("window.motion(3)");
      expect(body).not.toContain("motion-bar");
    }
    const link = await w.owner.post(`/api/artifacts/${id}/public-links`, { version: 1, expiresInDays: 7 });
    const { path } = link.json<CreatePublicLinkResponse>();
    const raw = await w.as().get(`${path}/raw`);
    expect(raw.body).toBe(picture() + bar);
    const own = await w.owner.get(`/a/${id}/v/1/raw`);
    for (const r of [raw, own]) {
      const csp = String(r.headers["content-security-policy"]);
      expect(csp).toContain("sandbox allow-scripts;");
      expect(csp).toContain("connect-src 'none'");
      expect(/script-src ([^;]*)/.exec(csp)![1]).not.toContain("unsafe-inline");
    }
    expect((await w.as().get(`${path}/download`)).body).toBe(picture());
  });

  it("any other page is served to the byte as before", async () => {
    const w = await world();
    const html = '<!doctype html><meta name="description" content="예제 name=motion 설명">\r\n<p>글</p>\n';
    const id = w.make(html);
    expect((await w.owner.get(`/a/${id}/v/1/raw`)).body).toBe(html + HTML_ESCAPE_BRIDGE);
    for (const way of ["download", "png"]) expect((await w.owner.get(`/a/${id}/v/1/${way}`)).body).toBe(html);
  });
});

it("its length in the detail and the list; a restored version and a fork's copy are ones too", async () => {
  const w = await world();
  const id = w.make(picture("하나", 10));
  w.store.update(w.scope, id, { content: "<p>글</p>" });
  const detail = async (who = w.owner, a = id) =>
    (await who.get(`/api/artifacts/${a}`)).json<ArtifactDetail>().versions.map((v) => v.motion);
  const listed = async (who = w.owner) =>
    (await who.get("/api/artifacts")).json<MyArtifactsResponse>().items.map((a) => a.motion);
  expect([await detail(), await listed()]).toEqual([[10, undefined], [undefined]]);
  await w.owner.post(`/api/artifacts/${id}/revert`, { version: 1 });
  expect([await detail(), await listed()]).toEqual([[10, undefined, 10], [10]]);
  const s = await w.owner.post(`/api/artifacts/${id}/shares`, {
    target: { audience: "users", userIds: [w.f.users.shared.id] },
    mode: "live",
  });
  const viewer = w.as(w.f.cookies.shared);
  const fork = await viewer.post(`/api/shares/${s.json<{ id: string }>().id}/fork`);
  expect(fork.statusCode, fork.body).toBe(201);
  expect(await listed(viewer)).toEqual([10]);
  // Its card names the version copied (#774): once it is changed, the card of the answer that did is the one to play.
  const copied = async (r: typeof fork) => {
    const c = r.json<ForkResponse>().conversation.id;
    const { items } = (await viewer.get(`/api/conversations/${c}/messages`)).json<{ items: Message[] }>();
    return cards(items.at(-1)!.parts as MessagePart[]);
  };
  expect(await copied(fork)).toMatchObject([{ version: 3 }]);
  // Any other document's card goes on naming none.
  const page = w.make("<p>글</p>");
  const other = await w.owner.post(`/api/artifacts/${page}/shares`, {
    target: { audience: "users", userIds: [w.f.users.shared.id] },
    mode: "live",
  });
  const plain = await copied(await viewer.post(`/api/shares/${other.json<{ id: string }>().id}/fork`));
  expect(plain).toHaveLength(1);
  expect(plain[0]).not.toHaveProperty("version");
});

it("the conversation read again has no page of a picture in it, other documents' as before (C6)", async () => {
  const w = await world();
  const create = (kind: string, content: string) => ({
    call: "artifact_create",
    input: { kind, title: "책", content },
  });
  const made = await w.turn(
    create("html", picture("지어낸 글 하나")),
    { call: "artifact_update", input: { artifactId: "$0.artifactId", content: picture("지어낸 글 둘") } },
    create("html", "<p>다른 글</p>"),
    create("code", picture("코드의 글")),
    { call: "artifact_update", input: { artifactId: "$3.artifactId", content: picture("코드의 글") } },
  );
  const inputs = (parts: readonly { type: string }[]) =>
    parts.flatMap((p) =>
      p.type === "tool_call" ? [(p as unknown as { input: { content: string } }).input.content] : [],
    );
  const code = picture("코드의 글");
  const others = ["<p>다른 글</p>", code, code];
  // As it is stored, nothing is left out.
  expect(inputs(made)).toEqual([picture("지어낸 글 하나"), picture("지어낸 글 둘"), ...others]);
  const again = await w.owner.get(`/api/conversations/${w.c.id}/messages`);
  expect(again.body).not.toContain("지어낸 글");
  const answer = again.json<{ items: Message[] }>().items.at(-1)!;
  expect(inputs(answer.parts)).toEqual(["[숨김]", "[숨김]", ...others]);
  // With no value registered at all, the same (the app registers its sessions').
  knownSecrets.clear();
  const alone = w.app.conversations!.read(w.app.conversations!.messageById(answer.id)!);
  expect(inputs(alone.parts)).toEqual(["[숨김]", "[숨김]", ...others]);
  // Nor has an answer under way, as a screen that comes back to it reads it.
  const run = w.db.$client.prepare("select id from runs").get() as { id: string };
  const replay = w.app.runs!.eventsAfter(run.id, 0);
  expect(JSON.stringify(replay)).not.toContain("지어낸 글");
  expect(JSON.stringify(replay)).toContain("다른 글");
});

describe("its MP4", () => {
  const drawn = (job: RenderJob): RenderResult => {
    const { from, to, onFrame } = job.frames!;
    for (let n = from; n < to; n++) onFrame(n, Buffer.from("png"));
    return { ok: true, body: Buffer.from(""), type: "image/png", cut: false, next: to } as RenderResult;
  };
  /** An app that can make one (ffmpeg is a stand-in), once it was checked; `render`: what the browser does. */
  async function films(
    render: (job: RenderJob) => Promise<RenderResult> | RenderResult = drawn,
    o: { ready?: boolean; motionLimits?: BuildOptions["motionLimits"] } = {},
  ) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "motion-app-"));
    closers.push(async () => fs.rmSync(dataDir, { recursive: true, force: true }));
    const composer = { ...fixtureComposer(dataDir), ready: async () => o.ready ?? true };
    const calls = vi.fn(async (job: RenderJob) => render(job));
    const w = await world(
      {
        renderer: { render: calls },
        media: { compose: { composer: () => composer } },
        motionLimits: { retryMs: 1, ...o.motionLimits },
      },
      { DATA_DIR: dataDir },
    );
    const id = w.make();
    const offered = async (who = w.owner) =>
      (await who.get(`/api/artifacts/${id}`)).json<ArtifactDetail>().mp4;
    expect(await offered()).toBeUndefined();
    if (o.ready !== false) await vi.waitFor(async () => expect(await offered()).toBe(true));
    const mp4 = (who = w.owner, v = 1, more?: Record<string, string>) => who.get(`/a/${id}/v/${v}/mp4`, more);
    const share = async (mode: "live" | "snapshot" = "live") => {
      const s = await w.owner.post(`/api/artifacts/${id}/shares`, {
        target: { audience: "users", userIds: [w.f.users.shared.id] },
        mode,
      });
      expect(s.statusCode, s.body).toBe(201);
      return s.json<{ id: string }>().id;
    };
    const publish = async () => {
      const r = await w.owner.post(`/api/artifacts/${id}/public-links`, { version: 1, expiresInDays: 7 });
      return r.json<CreatePublicLinkResponse>();
    };
    const left = () => fs.readdirSync(path.join(dataDir, "motion-scratch"));
    return { ...w, id, calls, offered, mp4, share, publish, left, viewer: w.as(w.f.cookies.shared) };
  }
  /** A render that waits; `begun`: it has started. */
  function gate() {
    let go = () => {};
    const opened = new Promise<void>((r) => (go = r));
    const render = vi.fn(async (job: RenderJob) => (await opened, drawn(job)));
    return { render, go: () => go(), begun: () => vi.waitFor(() => expect(render).toHaveBeenCalled()) };
  }

  it("for its owner and who it is shared with, of a version they may see; named by its title", async () => {
    const w = await films();
    await w.share("snapshot");
    w.store.update(w.scope, w.id, { content: picture("둘") });
    for (const who of [w.owner, w.viewer]) {
      const r = await w.mp4(who);
      expect([r.statusCode, r.headers["content-type"]]).toEqual([200, "video/mp4"]);
      expect(r.rawPayload.subarray(4, 8).toString()).toBe("ftyp");
      expect(r.headers["content-disposition"]).toContain(encodeURIComponent("책 읽기.mp4"));
      expect(r.headers["cache-control"]).toBe("no-store");
    }
    expect((await w.mp4(w.owner, 2)).statusCode).toBe(200);
    expect(await w.offered(w.viewer)).toBe(true);
    for (const [r, status] of [
      [w.mp4(w.viewer, 2), 403],
      [w.mp4(w.as(w.f.cookies.stranger)), 403],
      [w.mp4(w.as()), 401],
      [w.mp4(w.owner, 3), 404],
      [w.mp4(w.owner, 1, { [ACCOUNT_HEADER]: w.f.users.shared.id }), 409],
      [w.owner.get(`/a/${w.make("<p>글</p>")}/v/1/mp4`), 404],
    ] as const)
      expect((await r).statusCode).toBe(status);
    expect(w.calls).toHaveBeenCalledTimes(3);
    expect(w.left()).toEqual([]);
  });

  it("this server cannot make one: not offered, and refused", async () => {
    const w = await films(drawn, { ready: false });
    await vi.waitFor(async () => expect((await w.mp4()).json()).toEqual({ error: "export_unavailable" }));
    expect((await w.mp4()).statusCode).toBe(503);
    expect(await w.offered()).toBeUndefined();
    const { path: at } = await w.publish();
    expect((await w.as().get(at)).body).not.toContain("MP4");
    expect((await w.as().get(`${at}/download?format=mp4`)).statusCode).toBe(503);
  });

  /** As its owner asks, and as whoever has the public link does. */
  const both = async (w: Awaited<ReturnType<typeof films>>) => {
    const { path: at } = await w.publish();
    return Promise.all([w.mp4(), w.as().get(`${at}/download?format=mp4`)]);
  };

  it("another is being made: the answer says so, of a public link too", async () => {
    const g = gate();
    const w = await films(g.render);
    const making = w.owner.get(`/a/${w.make(picture("다른 것"))}/v/1/mp4`);
    await g.begun();
    for (const r of await both(w)) {
      expect([r.statusCode, r.json()]).toEqual([503, { error: "export_busy" }]);
      expect(r.headers["retry-after"]).toBe("5");
    }
    g.go();
    expect((await making).statusCode).toBe(200);
  });

  it("it took too long, it is too large: the answer says which, of a public link too", async () => {
    let code: "export_busy" | "export_limit" = "export_busy";
    const w = await films(() => ({ ok: false, code }), { motionLimits: { timeoutMs: 50 } });
    for (const r of await both(w))
      expect([r.statusCode, r.json()]).toEqual([504, { error: "export_timeout" }]);
    code = "export_limit";
    for (const r of await both(w)) expect([r.statusCode, r.json()]).toEqual([413, { error: "export_limit" }]);
  });

  describe("asked again right before it is sent (C11)", () => {
    it.each([
      ["the share is turned off", 403],
      ["signed out", 401],
      ["the conversation is deleted", 404],
      ["a value in its text is masked", 502],
    ] as const)("%s", async (what, status) => {
      const g = gate();
      const w = await films(g.render);
      const secret = syntheticSecret();
      const share = await w.share();
      const content = picture(secret);
      w.store.update(w.scope, w.id, { content });
      const r = w.mp4(w.viewer, 2);
      await g.begun();
      if (status === 403) await w.owner.remove(`/api/shares/${share}`);
      else if (status === 401) await w.viewer.post("/api/auth/logout");
      else if (status === 404) w.app.conversations!.delete(w.c.id);
      else knownSecrets.add(secret);
      g.go();
      expect((await r).statusCode).toBe(status);
      expect(w.left()).toEqual([]);
    });

    it("two wait for the same one, and one of them may not have it any more: the other's only", async () => {
      const g = gate();
      const w = await films(g.render);
      await w.share();
      const [mine, theirs] = [w.mp4(), w.mp4(w.viewer)];
      await g.begun();
      await w.viewer.post("/api/auth/logout");
      g.go();
      expect([(await mine).statusCode, (await theirs).statusCode]).toEqual([200, 401]);
      expect(g.render).toHaveBeenCalledTimes(1);
    });
  });

  it("a public link: what its page says, its file, its ten in ten minutes; turned off meanwhile, nothing", async () => {
    const held = gate();
    let holds = false;
    const w = await films((job) => (holds ? held.render(job) : drawn(job)));
    const { path: at, link } = await w.publish();
    const page = (await w.as().get(at)).body;
    expect(page).toContain('<span class="kind">움직이는 그림</span>');
    expect(page).toContain(`<a href="${at}/download?format=mp4" download`);
    expect(page).toContain("MP4 내려받기(1분쯤 걸려요)");
    expect(page).toContain("앱 밖에서는 MP4로 보세요");
    expect(page).not.toContain("<script");
    const ask = () => w.as().get(`${at}/download?format=mp4`);
    const r = await ask();
    expect([r.statusCode, r.headers["content-type"]]).toEqual([200, "video/mp4"]);
    for (let n = 2; n < 10; n++) expect((await ask()).statusCode).toBe(200);
    holds = true;
    const last = ask();
    await held.begun();
    expect((await ask()).statusCode).toBe(429);
    await w.owner.remove(`/api/public-links/${link.id}`);
    held.go();
    expect((await last).statusCode).toBe(404);
  });

  it("a public link of any other page has none", async () => {
    const w = await films();
    const id = w.make("<p>글</p>");
    const r = await w.owner.post(`/api/artifacts/${id}/public-links`, { version: 1, expiresInDays: 7 });
    const { path: at } = r.json<CreatePublicLinkResponse>();
    expect((await w.as().get(at)).body).not.toContain("MP4");
    expect((await w.as().get(`${at}/download?format=mp4`)).statusCode).toBe(404);
  });
});
