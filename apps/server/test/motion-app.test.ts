import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  CSRF_HEADER,
  type ArtifactDetail,
  type CreatePublicLinkResponse,
  type MessagePart,
  type MyArtifactsResponse,
  type Run,
} from "@agentlee/shared";
import { MOTION_GUIDE } from "@agentlee/mcp-tools/artifacts";
import { buildApp, type BuildAppDeps } from "../src/app.js";
import { motionPlayer } from "../src/artifacts/motion.js";
import { HTML_ESCAPE_BRIDGE } from "../src/artifacts/serve.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, type FakeStep } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";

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

async function world(deps: Partial<BuildAppDeps> = {}) {
  let steps: FakeStep[] = [];
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ runTools: true, canResume: false, script: () => steps }));
  const db = createTestDb();
  const app = await buildApp(loadConfig({ NODE_ENV: "test", PUBLIC_LINKS_ENABLED: "1" }), {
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
    get: (url: string) => app.inject({ url, headers: { ...AT, ...(cookie ? { cookie } : {}) } }),
    post: (url: string, payload: object = {}) =>
      app.inject({ method: "POST", url, headers: { ...WRITE, ...(cookie ? { cookie } : {}) }, payload }),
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
});
