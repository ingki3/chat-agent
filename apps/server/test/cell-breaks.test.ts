import { afterEach, describe, expect, it } from "vitest";
import {
  ARTIFACT_EXPORTS,
  ARTIFACT_HTML_DOWNLOAD,
  CSRF_HEADER,
  type ArtifactKind,
  type CreatePublicLinkResponse,
  type MessagePart,
  type Run,
} from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { deckHtml } from "../src/artifacts/deck.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, type FakeStep } from "../src/runtime/fake.js";
import { KNOWN_PLACEHOLDER, knownSecrets } from "../src/secrets/known.js";
import { inCell } from "./helpers/cell-breaks.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * `<br>` in a table cell is a line break on a stored document's page, its public link and its PDF; a deck and a page
 * downloaded as HTML keep it as text, and what is stored is not changed (#598). A registered value is judged as
 * before. Every value here is made up for the test.
 */
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  knownSecrets.clear();
  while (closers.length) await closers.pop()!();
});
const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };

async function world() {
  let steps: FakeStep[] = [];
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ runTools: true, canResume: false, script: () => steps }));
  const db = createTestDb();
  const app = await buildApp(loadConfig({ NODE_ENV: "test", PUBLIC_LINKS_ENABLED: "1" }), {
    db,
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
    // The document a file would be made of, without a browser.
    renderer: {
      render: async ({ doc }) => ({ ok: true, type: "text/plain", body: Buffer.from(doc.body) }),
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const headers = { ...WRITE, cookie: f.cookies.owner };
  const get = (url: string) => app.inject({ url, headers });
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload });
  const c = app.conversations!.create(f.users.owner.id);
  const scope = { userId: f.users.owner.id, conversationId: c.id, runId: "made" };
  const make = (kind: ArtifactKind, content: string) =>
    app.artifacts!.create(scope, { kind, title: "문서", content }).artifact.id;
  /** One document tool call: what it answered, and the call as it was recorded. */
  const call = async (name: string, input: Record<string, unknown>) => {
    steps = [{ call: name, input }, { text: "네" }];
    const r = await post(`/api/conversations/${c.id}/messages`, { text: "문서" });
    const { run } = r.json<{ run: Run }>();
    await expect.poll(() => app.runs!.get(run.id)!.endedAt, { timeout: 10_000 }).not.toBeNull();
    const parts = app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[];
    const result = parts.find((p) => p.type === "tool_result");
    return {
      output: (result?.output ?? {}) as { artifactId?: string; error?: string },
      recorded: JSON.stringify(parts.find((p) => p.type === "tool_call")),
    };
  };
  const link = async (id: string) => {
    const r = await post(`/api/artifacts/${id}/public-links`, { version: 1, expiresInDays: 7 });
    if (r.statusCode !== 201) return { status: r.statusCode, path: "" };
    return { status: 201, path: new URL(r.json<CreatePublicLinkResponse>().url, WRITE.origin).pathname };
  };
  /** The status of every way a version's text goes out to its owner. */
  const statuses = async (kind: ArtifactKind, id: string) => {
    const at = `/a/${id}/v/1`;
    const urls = [`/api/artifacts/${id}/versions/1`, `${at}/raw`, `${at}/download`];
    if (ARTIFACT_HTML_DOWNLOAD.has(kind)) urls.push(`${at}/download?format=html`);
    urls.push(...ARTIFACT_EXPORTS[kind].map((format) => `${at}/${format}`));
    return [...new Set(await Promise.all(urls.map(async (u) => (await get(u)).statusCode)))];
  };
  /** Every stored version, whole. */
  const rows = () =>
    db.$client.prepare("select title, content, bytes, content_hash from artifact_versions").raw().all();
  /** Whether any column of the database holds `text`. */
  const kept = (text: string) =>
    (
      db.$client.prepare("select name from sqlite_master where type = 'table'").pluck().all() as string[]
    ).filter((t) => JSON.stringify(db.$client.prepare(`select * from "${t}"`).all()).includes(text));
  return { get, make, call, link, statuses, rows, kept };
}

type World = Awaited<ReturnType<typeof world>>;

const MD = inCell("가<br>나 `<br>`");
const BROKEN = "<td>가<br>나 <code>&lt;br&gt;</code></td>";
const TEXT = "<td>가&lt;br&gt;나 <code>&lt;br&gt;</code></td>";

describe("a stored document with <br> in a table (#598)", () => {
  it("C2, C5: a line break on its page, public link and PDFs; text in both HTML downloads; stored as it was", async () => {
    const w = await world();
    const id = w.make("markdown", MD);
    const before = w.rows();
    const link = await w.link(id);
    // A public link's address holds its token: a failure names the way by these fixed names, never by its address.
    const at = `/a/${id}/v/1`;
    const ways: [string, string, string][] = [
      ["own page", `${at}/raw`, BROKEN],
      ["own PDF", `${at}/pdf`, BROKEN],
      ["public page", `${link.path}/raw`, BROKEN],
      ["public PDF", `${link.path}/download?format=pdf`, BROKEN],
      ["own HTML file", `${at}/download?format=html`, TEXT],
      ["public HTML file", `${link.path}/download?format=html`, TEXT],
      ["own original file", `${at}/download`, MD],
      ["public original file", `${link.path}/download`, MD],
    ];
    for (const [name, url, held] of ways) {
      const r = await w.get(url);
      expect(r.statusCode, name).toBe(200);
      if (held === MD) expect(r.body, name).toBe(MD);
      else expect(r.body, name).toContain(held);
    }
    expect(w.rows()).toEqual(before);
    expect(before).toMatchObject([
      ["문서", MD, Buffer.byteLength(MD), expect.stringMatching(/^[0-9a-f]{64}$/)],
    ]);
  });
  it("C2: a deck keeps it as text, as it is made and as it is stored", async () => {
    expect(deckHtml("자료", ["# 표지", MD])).toContain(TEXT);
    const w = await world();
    const { output } = await w.call("artifact_create", { kind: "html", title: "자료", slides: [MD] });
    expect((await w.get(`/a/${output.artifactId}/v/1/raw`)).body).toContain(TEXT);
  });
});

describe.each(["<br>", "<br/>", "<br />", "<BR>"])("C8: a registered value in a cell, %s (#598)", (tag) => {
  const value = `Hn3&tB8${tag}yUc5Qe1sD`;
  const cell = inCell(value.replace("&", "&amp;"));
  const END = "yUc5Qe1sD";
  const refused = async (w: World, name: string, input: Record<string, unknown>) => {
    const r = await w.call(name, input);
    expect(r.output.error).toBe("artifact_redacted");
    expect(r.recorded).toContain(KNOWN_PLACEHOLDER);
    expect(r.recorded).not.toContain(END);
  };
  it("making and changing are refused and recorded without it", async () => {
    const w = await world();
    const md = w.make("markdown", "글");
    const deck = (await w.call("artifact_create", { kind: "html", title: "자료", slides: ["글"] })).output;
    knownSecrets.add(value);
    for (const [name, input] of [
      ["artifact_create", { kind: "markdown", title: "문서", content: cell }],
      ["artifact_create", { kind: "html", title: "자료", slides: ["# 표지", cell] }],
      ["artifact_update", { artifactId: md, content: cell }],
      ["artifact_update", { artifactId: deck.artifactId, slides: [cell] }],
    ] as const)
      await refused(w, name, input);
    expect(w.kept(END)).toEqual([]);
  });
  it("a stored document, deck and downloaded page are given to nobody while it is registered", async () => {
    const w = await world();
    const md = w.make("markdown", cell);
    const file = (await w.get(`/a/${md}/v/1/download?format=html`)).body;
    const docs: [ArtifactKind, string][] = [
      ["markdown", md],
      ["html", w.make("html", deckHtml("자료", ["# 표지", cell]))],
      ["html", w.make("html", file)],
    ];
    const other = w.make("html", "<p>글</p>");
    const open = await w.link(md);
    for (const [kind, id] of docs) expect(await w.statuses(kind, id)).toEqual([200]);
    expect((await w.get(`${open.path}/raw`)).statusCode).toBe(200);
    knownSecrets.add(value);
    for (const [kind, id] of docs) {
      expect(await w.statuses(kind, id)).toEqual([409]);
      expect((await w.link(id)).status).toBe(409);
    }
    expect((await w.get(`${open.path}/raw`)).statusCode).toBe(404);
    // The downloaded page given back to the document tools: neither made nor put into another document.
    const before = w.rows();
    await refused(w, "artifact_create", { kind: "html", title: "문서", content: file });
    await refused(w, "artifact_update", { artifactId: other, content: file });
    expect(w.rows()).toEqual(before);
    knownSecrets.remove(value);
    for (const [kind, id] of docs) expect(await w.statuses(kind, id)).toEqual([200]);
  });
});
