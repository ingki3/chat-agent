import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAP_PLACES_SKILL, SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import {
  ARTIFACT_EXPORTS,
  ARTIFACT_HTML_DOWNLOAD,
  ARTIFACT_LIMITS,
  CSRF_HEADER,
  type ArtifactDetail,
  type ArtifactKind,
  type CreatePublicLinkResponse,
  type MessagePart,
  type Run,
} from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { markdownHtml } from "../src/artifacts/markdown.js";
import { loadConfig } from "../src/config.js";
import { openDb, runMigrations } from "../src/db/client.js";
import { SettingsStore } from "../src/db/settings-store.js";
import { TURN_MARK } from "../src/research/prompts.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { OUR_TOOL_PREFIX } from "../src/runtime/lockdown.js";
import { FakeRuntime, releaseGate, type FakeStep } from "../src/runtime/fake.js";
import { fixturePlacesSkill } from "../src/runtime/fake-places.js";
import { researchSteps } from "../src/runtime/fake-research.js";
import { KNOWN_PLACEHOLDER, knownSecrets, REDACTED_CONTENT } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { begin, closers, scripted, start, statusIs } from "./helpers/research.js";

/**
 * #423, stored documents: a version whose page would show a registered value is given to nobody — by the app, a file, a
 * share or its copy, or a public link — from the next request on, whenever the value was registered; its row stays as
 * it is, and a new version can be written without the value. #533, #543: the stored call that made or changed a
 * document is read by the same judgement. #545: what reading a document answers is recorded and read without its text.
 * Every value here is made up for the test.
 */
afterEach(() => knownSecrets.clear());

const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
const masterKey = crypto.randomBytes(32);
const synthetic = () => `Synth&Kept_9<x>-${crypto.randomUUID().slice(0, 8)}`;
const refs = (s: string) => s.replace(/[^A-Za-z0-9]/g, (c) => `&#${c.charCodeAt(0)};`);
const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg"><text>${body}</text></svg>`;
/** One text of each kind that is judged, showing `v`. */
const KINDS: [ArtifactKind, (v: string) => string][] = [
  ["html", (v) => `<p>${v} 끝</p>`],
  ["svg", (v) => svg(`${v} 끝`)],
  ["markdown", (v) => `글 ${v} 끝`],
];

/** What the test of a stored text takes: its value, how the text has it written, and what of it the page's HTML has. */
type Stored = {
  name: string;
  kind: ArtifactKind;
  text: (v: string) => string;
  value: () => string;
  write: (v: string) => string;
  page: (v: string) => string;
};
const STORED: Stored[] = [
  ...KINDS.map(([kind, text]) => ({
    ...{ name: kind, kind, text, value: synthetic, write: refs },
    page: () => (kind === "markdown" ? "Synth&amp;Kept_9&lt;" : "Synth&#38;Kept&#95;9"),
  })),
  {
    ...{ name: "markdown, 1", kind: "markdown", text: (v) => `| 가 |\n|---|\n| \`${v} 끝\` |` },
    value: () => `Synth|Kept_9|x-${crypto.randomUUID().slice(0, 8)}`,
    write: (v) => v.replaceAll("|", "\\|"),
    page: (v) => v,
  },
  {
    ...{ name: "markdown, 2", kind: "markdown", text: (v) => `글 \`${v} 끝\`` },
    value: () => `Synth Kept 9 x-${crypto.randomUUID().slice(0, 8)}`,
    write: (v) => v.replace(" ", "\n"),
    page: (v) => v,
  },
];

const dbFile = () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "stored-shown-"));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "test.db");
};

async function boot(file = dbFile(), env: Record<string, string> = {}) {
  const db = openDb(file);
  runMigrations(db);
  let steps: FakeStep[] = [];
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ runTools: true, canResume: false, script: () => steps }));
  // The scripted place search (#362): no key, no network.
  const places = fixturePlacesSkill();
  const app = await buildApp(loadConfig({ NODE_ENV: "test", PUBLIC_LINKS_ENABLED: "1", ...env }), {
    db,
    masterKey,
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
    rescrub: { delayMs: 0 },
    mcp: {
      skills: [SELFTEST_SKILL, places.skill],
      fixtureSkills: { names: new Set([places.skill.name]), run: places.run },
    },
    // Files as they would be made, without a browser.
    renderer: {
      render: async (job) => ({ ok: true, type: "image/png", body: Buffer.from(JSON.stringify(job.doc)) }),
    },
  });
  let closed: Promise<unknown> | undefined;
  const close = () => (closed ??= app.close());
  closers.push(close);
  const as = (cookie: string | undefined) => ({
    get: (url: string) => app.inject({ url, headers: { ...LOCAL, ...(cookie ? { cookie } : {}) } }),
    post: (url: string, payload: object = {}) =>
      app.inject({ method: "POST", url, headers: { ...WRITE, ...(cookie ? { cookie } : {}) }, payload }),
  });
  return { app, db, close, as, script: (now: FakeStep[]) => void (steps = now) };
}

async function world() {
  const b = await boot();
  const f = await createFamily(b.app);
  const c = b.app.conversations!.create(f.users.owner.id);
  const scope = { userId: f.users.owner.id, conversationId: c.id, runId: "made" };
  const owner = b.as(f.cookies.owner);
  const store = b.app.artifacts!;
  const make = (kind: ArtifactKind, content: string, title = "문서") =>
    store.create(scope, { kind, title, content }).artifact.id;
  /** One turn of the conversation; the answer's parts. */
  const turn = async (steps: FakeStep[]) => {
    b.script(steps);
    const r = await owner.post(`/api/conversations/${c.id}/messages`, { text: "문서" });
    expect(r.statusCode, r.body).toBe(201);
    const { run } = r.json<{ run: Run }>();
    await expect.poll(() => b.app.runs!.get(run.id)!.endedAt, { timeout: 10_000 }).not.toBeNull();
    const parts = b.app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[];
    const result = parts.find((p): p is Extract<MessagePart, { type: "tool_result" }> => {
      return p.type === "tool_result";
    })!;
    return { result, output: result?.output as Record<string, unknown> };
  };
  const detail = async (id: string, who = owner) =>
    (await who.get(`/api/artifacts/${id}`)).json<ArtifactDetail>();
  /** [version, redacted, rewritable] of every version, as `who` gets them. */
  const marks = async (id: string, who = owner) =>
    (await detail(id, who)).versions.map((v) => [v.version, v.redacted ?? false, v.rewritable ?? false]);
  const link = async (id: string, version = 1) => {
    const r = await owner.post(`/api/artifacts/${id}/public-links`, { version, expiresInDays: 7 });
    return { status: r.statusCode, body: r.json<CreatePublicLinkResponse & { error?: string }>() };
  };
  const rows = () =>
    b.db.$client
      .prepare("select title, content, bytes, content_hash from artifact_versions order by rowid")
      .raw()
      .all() as [string, string, number, string][];
  return {
    ...b,
    f,
    c,
    scope,
    owner,
    store,
    make,
    turn,
    detail,
    marks,
    link,
    rows,
    viewer: b.as(f.cookies.shared),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Every way the text of a version goes out to a signed-in person. */
const ways = (kind: ArtifactKind, id: string, version = 1) => [
  `/api/artifacts/${id}/versions/${version}`,
  `/a/${id}/v/${version}/raw`,
  `/a/${id}/v/${version}/download`,
  ...(ARTIFACT_HTML_DOWNLOAD.has(kind) ? [`/a/${id}/v/${version}/download?format=html`] : []),
  ...ARTIFACT_EXPORTS[kind].map((format) => `/a/${id}/v/${version}/${format}`),
];
const answers = async (who: World["owner"], urls: string[]) =>
  Promise.all(
    urls.map(async (url) => {
      const r = await who.get(url);
      return { url, status: r.statusCode, body: r.body, headers: { ...r.headers, date: undefined } };
    }),
  );
const REFUSED = JSON.stringify({ error: "artifact_redacted" });

describe.each(STORED)("a stored $name that shows a value registered later (#423, #602)", (row) => {
  const { kind, text, value, write, page } = row;
  it("goes out by no way from the next request on, and opens again once the value is forgotten", async () => {
    const w = await world();
    const secret = value();
    const extra = " a@out.example 010-1234-5678 https://out.example/x 37.5665, 126.9780";
    const made = await w.turn([
      { call: "artifact_create", input: { kind, title: "문서", content: text(write(secret) + extra) } },
    ]);
    const id = made.output.artifactId as string;
    await w.turn([{ call: "artifact_update", input: { artifactId: id, content: text("둘째") } }]);
    // Its conversation and the document alone, shared; both copied before the value is known.
    const users = { target: { audience: "users", userIds: [w.f.users.shared.id] }, mode: "live" };
    const shares: string[] = [];
    for (const url of [`/api/conversations/${w.c.id}/shares`, `/api/artifacts/${id}/shares`]) {
      const r = await w.owner.post(url, users);
      expect(r.statusCode, r.body).toBe(201);
      shares.push(r.json<{ id: string }>().id);
    }
    const copy = async (share: string) => {
      const r = await w.viewer.post(`/api/shares/${share}/fork`);
      expect(r.statusCode, r.body).toBe(201);
      return w.store.list(r.json<{ conversation: { id: string } }>().conversation.id)[0]!.id;
    };
    const early = [await copy(shares[0]!), await copy(shares[1]!)];
    const open = await w.link(id);
    expect(open.status).toBe(201);
    const publicly = ["", "/raw", "/download"].map((x) => `${open.body.path}${x}`);
    const anyone = w.as(undefined);

    // Read by everyone first: nothing to hide is known yet, and that is remembered.
    const all = async () => [
      ...(await answers(w.owner, ways(kind, id))),
      ...(await answers(w.viewer, ways(kind, id))),
      ...(await answers(anyone, publicly)),
    ];
    const before = await all();
    for (const r of before) expect(r.status, r.url).toBe(200);
    expect(before[0]!.body).toContain(JSON.stringify(write(secret)).slice(1, -1));
    expect(before[1]!.body).toContain(page(secret));
    expect(await w.marks(id)).toEqual([
      [1, false, false],
      [2, false, false],
    ]);

    knownSecrets.add(secret);
    for (const r of [
      ...(await answers(w.owner, ways(kind, id))),
      ...(await answers(w.viewer, ways(kind, id))),
    ])
      expect([r.status, r.body], r.url).toEqual([409, REFUSED]);
    for (const r of await answers(anyone, publicly)) {
      expect(r.status, r.url).toBe(404);
      expect(r.body.includes("Synth"), r.url).toBe(false);
    }
    expect(await w.marks(id)).toEqual([
      [1, true, true],
      [2, false, false],
    ]);
    // Its size and hash are not the text's.
    const none = Buffer.from(REDACTED_CONTENT);
    expect(w.store.versions(id)[0]!.content).toBe(REDACTED_CONTENT);
    expect((await w.detail(id)).versions[0]).toMatchObject({
      bytes: none.length,
      contentHash: crypto.createHash("sha256").update(none).digest("hex"),
    });
    // `rewritable` is for its owner alone.
    expect(await w.marks(id, w.viewer)).toEqual([
      [1, true, false],
      [2, false, false],
    ]);
    // Before a public link: that alone, nothing counted or listed. No link is made, and nothing is restored.
    const check = await w.owner.get(`/api/artifacts/${id}/public-links/check?version=1`);
    expect(check.json()).toEqual({
      version: 1,
      secret: true,
      emails: 0,
      phones: 0,
      externalHosts: [],
      externalHostsMore: 0,
    });
    expect(await w.link(id)).toEqual({ status: 409, body: { error: "artifact_redacted" } });
    expect((await w.owner.post(`/api/artifacts/${id}/revert`, { version: 1 })).statusCode).toBe(409);
    expect(w.store.get(id)!.latestVersion).toBe(2);
    for (const r of await answers(w.viewer, ways(kind, id, 2))) expect(r.status, r.url).toBe(200);

    // Copies made now hold that version as one nobody can read; copies from before follow the registry.
    const late = [await copy(shares[0]!), await copy(shares[1]!)];
    for (const x of early)
      expect(await w.marks(x, w.viewer)).toEqual([
        [1, true, true],
        [2, false, false],
      ]);
    const hidden = [
      [1, true, false],
      [2, false, false],
    ];
    for (const x of late) expect(await w.marks(x, w.viewer)).toEqual(hidden);

    await w.app.storedRescrub!.idle();
    knownSecrets.remove(secret);
    expect(await all()).toEqual(before);
    for (const x of early) expect((await w.viewer.get(`/a/${x}/v/1/raw`)).statusCode).toBe(200);
    for (const x of late) {
      expect(await w.marks(x, w.viewer)).toEqual(hidden);
      expect((await w.viewer.get(`/a/${x}/v/1/raw`)).statusCode).toBe(409);
    }
  });
});

describe("stored rows (#423)", () => {
  it("are what the rescrub alone leaves, byte for byte: reading them changes nothing", async () => {
    const w = await world();
    const secret = "Synth&Rows_7<z>-41c0de99";
    const quoted = 'Synth"Rows"8241c0de';
    const at = refs(secret);
    const slashes = secret.replace(/[^A-Za-z0-9]/g, "\\$&");
    // As given, and as the rescrub of the version before this check (dev 420e8178) left it.
    const cases: [kind: ArtifactKind, title: string, content: string, after?: string][] = [
      ...KINDS.flatMap(([kind, text]): [ArtifactKind, string, string, string?][] => [
        [kind, "제목", text(at)],
        [kind, "제목", `${text(at)}<!-- ${secret} -->`, `${text(at)}<!-- [숨김] -->`],
        [kind, `제목 ${secret}`, text(at)],
        [kind, "제목", text(refs(quoted))],
      ]),
      ["markdown", "제목", `글 ${slashes}`],
      ["markdown", "제목", `글 ${quoted.replaceAll('"', '\\"')} ${at}`, `글 [숨김] ${at}`],
    ];
    const ids = cases.map(([kind, title, content]) => w.make(kind, content, title));
    const links = await Promise.all(ids.map((id) => w.link(id)));
    const read = async () => {
      const seen: unknown[] = [];
      for (const [i, id] of ids.entries()) {
        seen.push(await answers(w.owner, ways(cases[i]![0], id)), await w.detail(id));
        seen.push(await answers(w.as(undefined), [`${links[i]!.body.path}/raw`]));
        seen.push((await w.owner.get(`/api/artifacts/${id}/public-links/check?version=1`)).body);
        w.store.readFor(w.scope, id);
      }
      return seen;
    };
    await read();
    knownSecrets.add(secret);
    knownSecrets.add(quoted);
    await read();
    await w.app.storedRescrub!.idle();
    for (const [i, id] of ids.entries()) expect(await w.marks(id), cases[i]![2]).toEqual([[1, true, true]]);
    await read();
    const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
    expect(w.rows()).toEqual(
      cases.map(([, title, content, after = content]) => [
        title.replace(secret, KNOWN_PLACEHOLDER),
        after,
        Buffer.byteLength(after),
        sha(after),
      ]),
    );
    // Forgotten, every one opens again, and its public link: what the rescrub masked stays masked.
    knownSecrets.remove(secret);
    knownSecrets.remove(quoted);
    for (const [i, id] of ids.entries()) {
      const [, , content, after = content] = cases[i]!;
      const r = await w.owner.get(`/api/artifacts/${id}/versions/1`);
      expect(r.json()).toMatchObject({ content: after });
      expect((await w.as(undefined).get(`${links[i]!.body.path}/raw`)).statusCode, content).toBe(200);
    }
  });

  it("without a whole value answer exactly as before it was registered", async () => {
    const w = await world();
    const secret = synthetic();
    const at = refs(secret);
    const cut = refs(secret.slice(0, 8));
    const rest = refs(secret.slice(8));
    const data = await w.turn([
      {
        call: "artifact_create",
        input: { kind: "table", title: "표", table: { columns: ["키"], rows: [[at]] } },
      },
    ]);
    const chart = await w.turn([
      {
        call: "artifact_create",
        input: {
          kind: "chart",
          title: "차트",
          chart: { type: "bar", labels: [at], series: [{ name: "값", values: [1] }] },
        },
      },
    ]);
    expect([data.result.isError, chart.result.isError].some(Boolean), JSON.stringify(chart.output)).toBe(
      false,
    );
    const documents: [ArtifactKind, string][] = [
      ["html", `<p>${refs(secret.slice(0, -1))} 끝 &copy; &lt;b&gt;</p>`],
      ["html", `<p>${cut}<b>${rest}</b></p><i a="${cut}" b="${rest}">가</i>`],
      ["html", `<script>const a = "${at}";</script><style>/* ${at} */</style><!-- ${at} --><p>&amp;</p>`],
      ["html", `<p>${at.replaceAll("&", "&amp;")}</p>`],
      ["svg", svg(`<![CDATA[${at}]]>&amp;<!-- ${at} -->`)],
      ["markdown", `\`${at}\` &amp;\n\n\`\`\`\n${at}\n\`\`\`\n\n1 \\* 2`],
      ["markdown", "# 보통 문서\n\n글 &amp; 값, a@out.example https://out.example/x"],
      ["code", `<p>${at}</p>`],
    ];
    const ids: [ArtifactKind, string][] = [
      ["table", data.output.artifactId as string],
      ["chart", chart.output.artifactId as string],
      ...documents.map(([kind, content]): [ArtifactKind, string] => [kind, w.make(kind, content)]),
      [
        "document",
        w.store.create(w.scope, {
          kind: "document",
          title: "글",
          document: { fileId: "f1", name: at, mimeType: "application/pdf" },
        }).artifact.id,
      ],
    ];
    const all = async () => {
      const out: unknown[] = [];
      for (const [kind, id] of ids) {
        out.push(await answers(w.owner, ways(kind, id)));
        out.push(await answers(w.owner, [`/api/artifacts/${id}`]));
        out.push(await answers(w.owner, [`/api/artifacts/${id}/public-links/check?version=1`]));
        const { version, shows } = w.store.readFor(w.scope, id);
        expect(shows).toBe(false);
        out.push(version);
      }
      return out;
    };
    const before = await all();
    knownSecrets.add(secret);
    expect(await all()).toEqual(before);
    await w.app.storedRescrub!.idle();
    expect(await all()).toEqual(before);
  });
});

describe("a document whose page has no whole value (#602)", () => {
  it.each([
    [1, "![`Synth\\|Made_9`&amp;up-77](https://e.example/i.png)", "Synth\\|Made_9&up-77"],
    [2, "![Synth&amp;`Made\\|up-77`](https://e.example/i.png)", "Synth&Made\\|up-77"],
    [3, "![`Synth\\|Made`**up-77**](https://e.example/i.png)", "Synth\\|Madeup-77"],
  ])(
    "is saved and read, its public link from before the value was known too, case %i",
    async (_n, text, v) => {
      const w = await world();
      const content = `| 가 |\n|---|\n| ${text} |`;
      const id = w.make("markdown", content);
      const { status, body } = await w.link(id);
      expect(status).toBe(201);
      const publicly = ["", "/raw", "/download"].map((x) => `${body.path}${x}`);
      const all = async () => [
        ...(await answers(w.owner, ways("markdown", id))),
        ...(await answers(w.as(undefined), publicly)),
      ];
      const before = await all();
      for (const r of before) {
        expect(r.status, r.url).toBe(200);
        expect(r.body.includes(v), r.url).toBe(false);
      }
      knownSecrets.add(v);
      expect(await all()).toEqual(before);
      const made = await w.turn([
        { call: "artifact_create", input: { kind: "markdown", title: "문서", content } },
        { call: "artifact_update", input: { artifactId: "$0.artifactId", content: `${content}\n\n끝` } },
      ]);
      expect(made.output).toMatchObject({ version: 1 });
      const saved = made.output.artifactId as string;
      expect(await w.marks(saved)).toEqual([
        [1, false, false],
        [2, false, false],
      ]);
      expect(w.store.version(saved, 1)!.content).toBe(content);
    },
  );
});

describe("a stored version with a value written as it is (#423)", () => {
  it("is open with that value masked, as before", async () => {
    const w = await world();
    const plain = `Synth_plain-${crypto.randomUUID().slice(0, 8)}`;
    const id = w.make("html", `<p>${plain} &amp; 글</p>`);
    knownSecrets.add(plain);
    const get = async () =>
      (await w.owner.get(`/api/artifacts/${id}/versions/1`)).json<{ content: string }>();
    expect((await get()).content).toBe(`<p>${KNOWN_PLACEHOLDER} &amp; 글</p>`);
    await w.app.storedRescrub!.idle();
    expect((await get()).content).toBe(`<p>${KNOWN_PLACEHOLDER} &amp; 글</p>`);
  });
});

describe("a new version without the value (#423)", () => {
  it("is written from the version named, which stays closed", async () => {
    const w = await world();
    const secret = synthetic();
    const id = w.make("html", `<p>${refs(secret)}</p>`);
    w.store.update(w.scope, id, { content: "<p>둘째</p>" });
    knownSecrets.add(secret);
    const read = await w.turn([{ call: "artifact_read", input: { artifactId: id, version: 1 } }]);
    const chars = `<p>${refs(secret)}</p>`.length;
    expect(read.output).toMatchObject({ version: 1, latestVersion: 2, chars });
    expect(read.output).not.toHaveProperty("content");
    // What it may be used for, and nothing else: `SPEECH_RULES` makes nothing of a redacted version.
    const hint = read.output.hint as string;
    for (const part of [
      "Use this text for one thing only",
      "artifact_update with the whole document",
      KNOWN_PLACEHOLDER,
      "Make no audio, slides, file or other artifact",
      "it counts as redacted",
      "artifact_limit",
      "tell the user why",
    ])
      expect(hint).toContain(part);
    const other = await w.turn([{ call: "artifact_read", input: { artifactId: id } }]);
    expect(other.output).toMatchObject({ version: 2 });
    expect(other.output).not.toHaveProperty("hint");

    const wrote = await w.turn([
      { call: "artifact_update", input: { artifactId: id, content: `<p>${KNOWN_PLACEHOLDER}</p>` } },
    ]);
    expect(wrote.output).toMatchObject({ version: 3 });
    expect(await w.marks(id)).toEqual([
      [1, true, true],
      [2, false, false],
      [3, false, false],
    ]);
    expect((await w.owner.get(`/a/${id}/v/3/raw`)).statusCode).toBe(200);
    expect((await w.link(id, 3)).status).toBe(201);
    // Another version is restored as ever, and the answer is the owner's.
    const restored = await w.owner.post(`/api/artifacts/${id}/revert`, { version: 2 });
    expect(restored.statusCode).toBe(200);
    expect(restored.json<ArtifactDetail>().versions.map((v) => v.rewritable ?? false)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it("is refused with its reason once the artifact has all its versions", async () => {
    const w = await world();
    const secret = synthetic();
    const id = w.make("markdown", `글 ${refs(secret)}`);
    const most = ARTIFACT_LIMITS.versionsPerArtifact;
    for (let i = 2; i <= most; i++) w.store.update(w.scope, id, { content: `${i}번째` });
    knownSecrets.add(secret);
    const full = await w.turn([
      { call: "artifact_update", input: { artifactId: id, content: `글 ${KNOWN_PLACEHOLDER}` } },
    ]);
    expect(full.result).toMatchObject({ isError: true, output: { error: "artifact_limit" } });
    expect(w.rows()).toHaveLength(most);
    // The newest version's own text: that version, as before.
    const same = await w.turn([
      { call: "artifact_update", input: { artifactId: id, content: `${most}번째` } },
    ]);
    expect(same.output).toMatchObject({ version: most });
  });
});

describe("a page the server made of markdown, stored as HTML (#423)", () => {
  it("is judged like any other", async () => {
    const w = await world();
    for (const v of [
      "Synth&cd<ef>gh-1234",
      "https://hook.example/x?a=1&token=Synth9911",
      `Syn<q&r>s"t'u-5678`,
    ]) {
      const page = `<!doctype html><html><body>${markdownHtml(`## 요점\n\n- 값: ${v}\n`)}</body></html>`;
      const id = w.make("html", page);
      const get = async () => (await w.owner.get(`/a/${id}/v/1/raw`)).statusCode;
      expect(await get(), v).toBe(200);
      knownSecrets.add(v);
      expect(await get(), v).toBe(409);
      await w.app.storedRescrub!.idle();
      expect(await get(), v).toBe(409);
      knownSecrets.remove(v);
    }
  });
});

describe("the same database after a restart (#423)", () => {
  it("closes it for the server's own values from the first request, and for a session in use", async () => {
    const file = dbFile();
    const env = { SERPER_API_KEY: `Synth&Env_${crypto.randomUUID()}` };
    const kept = `Synth&Set_<${crypto.randomUUID()}>`;
    const first = await boot(file, env);
    const f = await createFamily(first.app);
    const owner = first.as(f.cookies.owner);
    new SettingsStore(first.db, masterKey).setSecret("probe", kept);
    // A session of the family.
    const session = f.cookies.shared.split("=")[1]!;
    const values = [env.SERPER_API_KEY, kept, session];
    const c = first.app.conversations!.create(f.users.owner.id);
    const scope = { userId: f.users.owner.id, conversationId: c.id, runId: "made" };
    const paths: string[] = [];
    for (const v of values) knownSecrets.remove(v);
    for (const v of values) {
      const content = `<p>&#${v.charCodeAt(0)};${refs(v.slice(1))}</p>`;
      const { id } = first.app.artifacts!.create(scope, { kind: "html", title: "문서", content }).artifact;
      const r = await owner.post(`/api/artifacts/${id}/public-links`, { version: 1, expiresInDays: 7 });
      expect(r.statusCode, r.body).toBe(201);
      paths.push(`${r.json<CreatePublicLinkResponse>().path}/raw`);
    }
    const [own, inUse] = [paths.slice(0, 2), paths.slice(2)];
    const open = async (b: typeof first, urls = paths) =>
      (await answers(b.as(undefined), urls)).map((r) => r.status);
    expect(await open(first)).toEqual([200, 200, 200]);
    await first.close();
    knownSecrets.clear();

    const again = await boot(file, env);
    expect(await open(again, own)).toEqual([404, 404]);
    expect((await again.as(f.cookies.shared).get("/api/artifacts")).statusCode).toBe(200);
    expect(await open(again, inUse)).toEqual([404]);
  });
});

describe("a 깊이 조사 report that shows a registered value (#423)", () => {
  it("ends as ever with its card, is given to nobody, and is written again as plain markdown", async () => {
    const secret = synthetic();
    const script = scripted((x) => {
      const steps = x.startsWith(TURN_MARK.writer) ? researchSteps(x) : undefined;
      return steps?.map((s) =>
        "text" in s && s.text
          ? { ...s, text: s.text.replaceAll("크게 늘었어요", `크게 늘었어요 ${refs(secret)}`) }
          : s,
      );
    });
    const t = await start({ script, publicLinks: true });
    knownSecrets.add(secret);
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done", "failed");
    expect(done.status).toBe("done");
    const message = t.app.conversations!.messageById(done.messageId)!.parts as MessagePart[];
    const card = message.find((p) => p.type === "artifact_ref")! as { artifactId: string; version: number };
    // The card's own text is plain: the value is masked in it.
    expect(JSON.stringify(message)).toContain(KNOWN_PLACEHOLDER);
    for (const v of [secret, refs(secret)]) expect(JSON.stringify(message)).not.toContain(v);
    const get = (url: string) => t.api(t.f.cookies.owner, "GET", url);
    const { artifactId: id } = card;
    for (const url of ways("markdown", id)) expect((await get(url)).statusCode, url).toBe(409);
    const versions = async () => (await get(`/api/artifacts/${id}`)).json<ArtifactDetail>().versions;
    expect(await versions()).toEqual([
      expect.objectContaining({ version: 1, redacted: true, rewritable: true, report: true }),
    ]);

    const scope = { userId: t.f.users.owner.id, conversationId, runId: "again" };
    const { version, shows } = t.app.artifacts!.readFor(scope, id);
    expect(shows).toBe(true);
    const content = version.content.replaceAll(refs(secret), KNOWN_PLACEHOLDER);
    t.app.artifacts!.update(scope, id, { content });
    const [, now] = await versions();
    expect(now).toMatchObject({ version: 2 });
    for (const k of ["redacted", "rewritable", "report"]) expect(now).not.toHaveProperty(k);
    expect((await get(`/a/${id}/v/2/raw`)).body).toContain('<article class="md">');
  });
});

/** The calls that make a document (#533): the texts of each kind that is read, and a deck's slides. */
const slashes = (s: string) => s.replace(/[^A-Za-z0-9]/g, "\\$&");
const MADE = (secret: string): Record<string, unknown>[] => [
  ...KINDS.map(([kind, text]) => ({ kind, title: "문서", content: text(refs(secret)) })),
  { kind: "markdown", title: "문서", content: `| 값 |\n|---|\n| ${slashes(secret)} |` },
  { kind: "html", title: "발표", slides: ["# 하나", `## 둘\n\n${refs(secret)}`] },
  // A slide is read by itself: the one before it leaves its code open.
  { kind: "html", title: "발표", slides: ["```\n글", `값 ${slashes(secret)}`] },
];
/**
 * Which of them a test that reads its calls in every way takes, and which its last answer is made again with: a deck
 * stays in an answer and in one that was replaced, and so does the table.
 */
const MADE_IN_TWO = [
  ["a page and both decks", [0, 4, 5], 0],
  ["a picture and both markdowns", [1, 2, 3], 3],
] as const;
const withheld = (input: object) => ({
  ...input,
  ...("content" in input ? { content: KNOWN_PLACEHOLDER } : {}),
  ...("slides" in input ? { slides: [KNOWN_PLACEHOLDER] } : {}),
});

/** A conversation's answers, shared live with another person, and every way their calls' inputs are read. */
async function calls() {
  const w = await world();
  const answered: { run: string; message: string; replaced?: boolean }[] = [];
  const done = async (r: { statusCode: number; body: string; json: <T>() => T }, code: number) => {
    expect(r.statusCode, r.body).toBe(code);
    const { run } = r.json<{ run: Run }>();
    await expect.poll(() => w.app.runs!.get(run.id)!.endedAt, { timeout: 10_000 }).not.toBeNull();
    answered.push({ run: run.id, message: run.assistantMessageId });
  };
  const messages = `/api/conversations/${w.c.id}/messages`;
  const say = async (steps: FakeStep[]) => {
    w.script(steps);
    await done(await w.owner.post(messages, { text: "문서" }), 201);
  };
  /** The last answer again: what it was is one of its versions from now on. */
  const again = async (steps: FakeStep[]) => {
    w.script(steps);
    const was = answered.at(-1)!;
    await done(await w.owner.post(`${messages}/${was.message}/regenerate`), 200);
    was.replaced = true;
    return was.message;
  };
  const share = async (mode: "live" | "snapshot" = "live") => {
    const r = await w.owner.post(`/api/conversations/${w.c.id}/shares`, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode,
      ...(mode === "snapshot" ? { boundaryMessageId: answered.at(-1)!.message } : {}),
    });
    expect(r.statusCode, r.body).toBe(201);
    return r.json<{ id: string }>().id;
  };
  const copy = async (id: string) => {
    const r = await w.viewer.post(`/api/shares/${id}/fork`);
    expect(r.statusCode, r.body).toBe(201);
    return r.json<{ conversation: { id: string } }>().conversation.id;
  };
  const read = async (who: World["owner"], url: string) => {
    const r = await who.get(url);
    expect(r.statusCode, url).toBe(200);
    return r.body;
  };
  const versions = (message: string) => `${messages}/${message}/versions`;
  /** By who and url, what each of them gets: the conversation, every answer's versions, a replay of every run. */
  const everywhere = async (id: string) => {
    const out: Record<string, string> = {};
    const get = async (name: string, who: World["owner"], urls: string[]) => {
      for (const url of urls) out[`${name} ${url}`] = await read(who, url);
    };
    const of = (list: typeof answered) =>
      list.flatMap((a) => [versions(a.message), `/api/runs/${a.run}/events`]);
    await get("owner", w.owner, [messages, ...of(answered)]);
    // An answer that was replaced is not in the share.
    const shared = answered.filter((a) => !a.replaced);
    await get("other", w.viewer, [`/api/shares/${id}/view`, messages, ...of(shared)]);
    return out;
  };
  /** The document tools' inputs. */
  const inputs = (parts: MessagePart[]) =>
    parts.flatMap((p) => (p.type === "tool_call" && p.name.includes("artifact_") ? [p.input] : []));
  const partsOf = (body: string) => JSON.parse(body) as { items: { parts: MessagePart[] }[] };
  const inputsOf = (body: string) => partsOf(body).items.flatMap((m) => inputs(m.parts));
  const rows = (conversationId = w.c.id) => [
    ...(w.db.$client
      .prepare("select parts from messages where conversation_id = ? order by seq")
      .pluck()
      .all(conversationId) as string[]),
    ...(w.db.$client
      .prepare(
        "select data from run_events e join runs r on r.id = e.run_id where r.conversation_id = ? order by run_id, e.seq",
      )
      .pluck()
      .all(conversationId) as string[]),
  ];
  const own = async () => inputsOf(await read(w.owner, messages));
  return {
    ...w,
    messages,
    versions,
    say,
    again,
    share,
    copy,
    read,
    everywhere,
    inputs,
    inputsOf,
    partsOf,
    own,
    rows,
  };
}
/** Those of `texts` that hold `secret`, in any way it is written here. */
const holding = (texts: string[] | Record<string, string>, secret: string) =>
  Object.values(texts).filter((t) =>
    [secret, refs(secret), slashes(secret)].some(
      (v) => t.includes(v) || t.includes(JSON.stringify(v).slice(1, -1)),
    ),
  );

describe.each<[string, FakeStep[]]>([
  ["an answer", []],
  [
    "an answer with a list of places",
    [{ call: `skill_${MAP_PLACES_SKILL.name}`, input: { query: "서울역 근처 카페" } }, { showPlaces: "all" }],
  ],
])("a stored call that made a document, in %s (#533)", (_what, before) => {
  it.each(MADE_IN_TWO)(
    "is read without the text from the next request on: its owner, a version of the answer, a share, a replay, a copy — %s",
    async (_which, taken, again) => {
      const w = await calls();
      const secret = synthetic();
      const every = MADE(secret);
      expect(every).toHaveLength(MADE_IN_TWO.flatMap(([, x]) => x).length);
      const made = taken.map((i) => every[i]!);
      for (const input of made) await w.say([...before, { call: "artifact_create", input }]);
      // The last one answered again: the answer it was stays readable as its version.
      const last = made.at(-1)!;
      const remade = every[again]!;
      const replaced = await w.again([...before, { call: "artifact_create", input: remade }]);
      const all = [...made.slice(0, -1), remade];
      const id = await w.share();
      const early = await w.copy(id);
      const copied = (c: string) => w.read(w.viewer, `/api/conversations/${c}/messages`);
      const open = await w.everywhere(id);
      const [mine, theirs] = [`owner ${w.messages}`, `other ${w.messages}`];
      expect(holding(open, secret)).toHaveLength(Object.keys(open).length);
      expect(w.inputsOf(open[mine]!)).toEqual(all);
      const lists = w.partsOf(open[mine]!).items.flatMap((m) => m.parts.filter((p) => p.type === "table"));
      expect(lists).toHaveLength(before.length ? all.length : 0);
      const kept = [...w.rows(), ...w.rows(early)];

      knownSecrets.add(secret);
      for (const settled of [false, true]) {
        if (settled) await w.app.storedRescrub!.idle();
        const now = await w.everywhere(id);
        expect(holding(now, secret)).toEqual([]);
        for (const who of [mine, theirs]) expect(w.inputsOf(now[who]!)).toEqual(all.map(withheld));
        expect(w.inputsOf(now[`owner ${w.versions(replaced)}`]!)).toEqual([last, remade].map(withheld));
        const body = await copied(early);
        expect(holding([body], secret)).toEqual([]);
        expect(w.inputsOf(body)).toEqual(all.map(withheld));
      }
      // Reading them, and the rescrub, changed no row.
      expect([...w.rows(), ...w.rows(early)]).toEqual(kept);
      // A copy made now has the text in no row.
      const late = await w.copy(id);
      expect(holding(w.rows(late), secret)).toEqual([]);
      expect(w.inputsOf(await copied(late))).toEqual(all.map(withheld));

      // Forgotten: all is as it was, but in the copy made meanwhile.
      knownSecrets.remove(secret);
      expect(await w.everywhere(id)).toEqual(open);
      expect(w.inputsOf(await copied(early))).toEqual(all);
      expect(w.inputsOf(await copied(late))).toEqual(all.map(withheld));

      // Known again, and the conversation it was copied from gone.
      knownSecrets.add(secret);
      const gone = await w.app.inject({
        method: "DELETE",
        url: `/api/conversations/${w.c.id}`,
        headers: { ...WRITE, cookie: w.f.cookies.owner },
      });
      expect(gone.statusCode).toBeLessThan(300);
      expect((await w.owner.get(w.messages)).statusCode).toBe(404);
      for (const c of [early, late]) {
        const body = await copied(c);
        expect(holding([body], secret)).toEqual([]);
        expect(w.inputsOf(body)).toEqual(all.map(withheld));
      }
    },
  );
});

describe("the stored calls of the document tools (#533)", () => {
  it("are judged under the tool's name with the runtime's prefix and without it", async () => {
    const w = await calls();
    const secret = synthetic();
    const made = MADE(secret);
    const steps = made.flatMap((input): FakeStep[] =>
      ["artifact_create", `${OUR_TOOL_PREFIX}artifact_create`].map((tool) => ({ tool, ms: 0, input })),
    );
    await w.say(steps);
    const twice = made.flatMap((x) => [x, x]);
    expect(await w.own()).toEqual(twice);
    knownSecrets.add(secret);
    expect(await w.own()).toEqual(twice.map(withheld));
    await w.say(steps);
    expect(await w.own()).toEqual([...twice, ...twice].map(withheld));
  });

  it("are judged under those two names only: a name that merely holds them is another tool's", async () => {
    const w = await calls();
    const secret = synthetic();
    const made = MADE(secret);
    const names = [
      `artifact_create${OUR_TOOL_PREFIX}`,
      `artifact_${OUR_TOOL_PREFIX}create`,
      `x${OUR_TOOL_PREFIX}artifact_create`,
      "artifact_create_2",
    ];
    const steps = made.flatMap((input): FakeStep[] => names.map((tool) => ({ tool, ms: 0, input })));
    await w.say(steps);
    knownSecrets.add(secret);
    expect(await w.own()).toEqual(made.flatMap((x) => names.map(() => x)));
  });

  it.each([
    ["one half", 0],
    ["the other half", 1],
  ])("are read and recorded byte for byte where no whole value would show — %s", async (_half, which) => {
    const w = await calls();
    const secret = synthetic();
    const at = refs(secret);
    const cut = refs(secret.slice(0, 8));
    const rest = refs(secret.slice(8));
    const every: Record<string, unknown>[] = [
      { kind: "html", content: `<p>${refs(secret.slice(0, -1))} 끝 &copy; &lt;b&gt;</p>` },
      { kind: "html", content: `<p>${cut}<b>${rest}</b></p><i a="${cut}" b="${rest}">가</i>` },
      {
        kind: "html",
        content: `<script>const a = "${at}";</script><style>/* ${at} */</style><!-- ${at} -->`,
      },
      { kind: "html", content: `<p>${at.replaceAll("&", "&amp;")}</p>` },
      { kind: "svg", content: svg(`<![CDATA[${at}]]>&amp;<!-- ${at} -->`) },
      { kind: "markdown", content: `\`${at}\` &amp;\n\n\`\`\`\n${at}\n\`\`\`\n\n1 \\* 2` },
      { kind: "code", language: "html", content: `<p>${at}</p>` },
      { kind: "table", table: { columns: ["키"], rows: [[at]] } },
      { kind: "html", slides: ["# 표지 &amp; 차례", `## 코드\n\n\`${at}\``, `${cut}`, `${rest} 1 \\* 2`] },
    ].map((x) => ({ title: "문서", ...x }));
    const inputs = every.filter((_, i) => i % 2 === which);
    for (const input of inputs) await w.say([{ call: "artifact_create", input }]);
    const id = await w.share();
    const open = await w.everywhere(id);
    expect(await w.own()).toEqual(inputs);
    knownSecrets.add(secret);
    expect(await w.everywhere(id)).toEqual(open);
    await w.app.storedRescrub!.idle();
    expect(await w.everywhere(id)).toEqual(open);
    for (const input of inputs) await w.say([{ call: "artifact_create", input }]);
    expect(await w.own()).toEqual([...inputs, ...inputs]);
  });

  describe("refused for their length alone", () => {
    const long = "<p>text &amp; more</p>\n".repeat(24_000);
    const stored = { kind: "html", title: "문서", content: long };
    let w: Awaited<ReturnType<typeof calls>>;
    /** The whole texts, without a difference of half a megabyte in the report. */
    const same = async (inputs: object[]) => JSON.stringify(await w.own()) === JSON.stringify(inputs);
    beforeEach(async () => {
      expect(long.length).toBeGreaterThan(ARTIFACT_LIMITS.contentBytes);
      w = await calls();
      await w.say([{ call: "artifact_create", input: stored }]);
    });

    it("are read so as well once a value is registered", async () => {
      knownSecrets.add(synthetic());
      expect(await same([stored])).toBe(true);
    });

    it("are recorded so as well since, after those stored before", async () => {
      const secret = synthetic();
      const now = { kind: "code", title: "문서", content: `${long}<p>${refs(secret)}</p>` };
      knownSecrets.add(secret);
      await w.say([{ call: "artifact_create", input: now }]);
      expect(await same([stored, now])).toBe(true);
    });
  });
});

/** The calls that change a document (#543): the kind it is of, and what the call gives besides its id. */
const CHANGES = (secret: string): [ArtifactKind, Record<string, unknown>][] => [
  ...KINDS.map(([kind, text]): [ArtifactKind, Record<string, unknown>] => [
    kind,
    { content: text(refs(secret)) },
  ]),
  ["markdown", { content: `| 값 |\n|---|\n| ${slashes(secret)} |` }],
  ["html", { slides: ["# 하나", `## 둘\n\n${refs(secret)}`] }],
];
/** Which of them one test takes: every one is in one of the two. */
const CHANGES_IN_TWO = [
  ["a page and a deck", [0, 4]],
  ["a picture and both markdowns", [1, 2, 3]],
] as const;

/** `calls`, with what the tests of a changed document share. */
async function changes() {
  const w = await calls();
  const change = (...inputs: Record<string, unknown>[]) =>
    w.say(inputs.map((input): FakeStep => ({ call: "artifact_update", input })));
  /** The calls of `taken`, each of a document of this conversation. */
  const given = (secret: string, taken: readonly number[]) => {
    const every = CHANGES(secret);
    expect(every).toHaveLength(CHANGES_IN_TWO.flatMap(([, x]) => x).length);
    const plain = (kind: ArtifactKind) => (kind === "svg" ? svg("처음") : "처음");
    return taken.map((i) => ({ artifactId: w.make(every[i]![0], plain(every[i]![0])), ...every[i]![1] }));
  };
  /** What the document tools' calls of a conversation's rows hold. */
  const stored = (conversationId = w.c.id) =>
    (
      w.db.$client
        .prepare("select parts from messages where conversation_id = ? order by seq")
        .pluck()
        .all(conversationId) as string[]
    ).flatMap((parts) => w.inputs(JSON.parse(parts) as MessagePart[]));
  const readBy = async (who: World["owner"], conversationId: string) =>
    w.inputsOf(await w.read(who, `/api/conversations/${conversationId}/messages`));
  /** A conversation given to the other of the two people, who copies it. */
  const passOn = async (from: "owner" | "viewer", conversationId: string) => {
    const { owner, shared } = w.f.users;
    const [giver, taker, to] = from === "owner" ? [w.owner, w.viewer, shared] : [w.viewer, w.owner, owner];
    const r = await giver.post(`/api/conversations/${conversationId}/shares`, {
      target: { audience: "users", userIds: [to.id] },
      mode: "live",
    });
    expect(r.statusCode, r.body).toBe(201);
    const copied = await taker.post(`/api/shares/${r.json<{ id: string }>().id}/fork`);
    expect(copied.statusCode, copied.body).toBe(201);
    return copied.json<{ conversation: { id: string } }>().conversation.id;
  };
  const erase = async () => {
    const r = await w.app.inject({
      method: "DELETE",
      url: `/api/conversations/${w.c.id}`,
      headers: { ...WRITE, cookie: w.f.cookies.owner },
    });
    expect(r.statusCode).toBeLessThan(300);
    expect((await w.owner.get(w.messages)).statusCode).toBe(404);
  };
  return { ...w, change, given, stored, readBy, passOn, erase };
}

describe.each(CHANGES_IN_TWO)("a stored call that changed a document: %s (#543)", (_which, taken) => {
  it.each(["live", "snapshot"] as const)(
    "is read without the text: its owner, a version of the answer, a %s share, a replay",
    async (mode) => {
      const w = await changes();
      const secret = synthetic();
      const all = w.given(secret, taken);
      for (const input of all) await w.change(input);
      const last = all.at(-1)!;
      const replaced = await w.again([{ call: "artifact_update", input: last }]);
      const id = await w.share(mode);
      const open = await w.everywhere(id);
      expect(holding(open, secret)).toHaveLength(Object.keys(open).length);
      const [mine, theirs] = [`owner ${w.messages}`, `other ${w.messages}`];
      expect(w.inputsOf(open[mine]!)).toEqual(all);
      const kept = w.rows();

      knownSecrets.add(secret);
      for (const settled of [false, true]) {
        if (settled) await w.app.storedRescrub!.idle();
        const now = await w.everywhere(id);
        expect(holding(now, secret)).toEqual([]);
        for (const who of [mine, theirs]) expect(w.inputsOf(now[who]!)).toEqual(all.map(withheld));
        expect(w.inputsOf(now[`owner ${w.versions(replaced)}`]!)).toEqual([last, last].map(withheld));
      }
      // Reading them, and the rescrub, changed no row; forgotten, all is as it was.
      expect(w.rows()).toEqual(kept);
      knownSecrets.remove(secret);
      expect(await w.everywhere(id)).toEqual(open);
    },
  );

  it("is read without the text in a copy and in a copy of it, the first conversation gone or not", async () => {
    const w = await changes();
    const secret = synthetic();
    const all = w.given(secret, taken);
    for (const input of all) await w.change(input);
    const early = await w.passOn("owner", w.c.id);
    const kept = w.rows(early);
    expect(w.stored(early)).toEqual(all);

    knownSecrets.add(secret);
    await w.app.storedRescrub!.idle();
    const late = await w.passOn("owner", w.c.id);
    const twice = await w.passOn("viewer", early);
    const copies = [
      [w.viewer, early],
      [w.viewer, late],
      [w.owner, twice],
    ] as const;
    // What is copied meanwhile has the text in no row.
    for (const id of [late, twice]) expect(holding(w.rows(id), secret)).toEqual([]);
    const closed = async () => {
      for (const [who, id] of copies) expect(await w.readBy(who, id)).toEqual(all.map(withheld));
    };
    await closed();
    await w.erase();
    await closed();
    expect(w.rows(early)).toEqual(kept);

    knownSecrets.remove(secret);
    expect(await w.readBy(w.viewer, early)).toEqual(all);
    expect(await w.readBy(w.viewer, late)).toEqual(all.map(withheld));
    expect(await w.readBy(w.owner, twice)).toEqual(all.map(withheld));
  });
});

describe("the kind a change is judged by (#543)", () => {
  it.each<[string, boolean, (w: Awaited<ReturnType<typeof changes>>) => string]>([
    ["its own, where the document is this conversation's", false, (w) => w.make("code", "가")],
    [
      "every one, where it is another conversation's of the same person",
      true,
      (w) => {
        const conversationId = w.app.conversations!.create(w.f.users.owner.id).id;
        return w.store.create({ ...w.scope, conversationId }, { kind: "code", title: "딴", content: "가" })
          .artifact.id;
      },
    ],
    [
      "every one, where it is this conversation's and another person's",
      true,
      (w) => {
        // No request makes such a row.
        const id = w.make("code", "가");
        w.db.$client.prepare("update artifacts set user_id = ? where id = ?").run(w.f.users.stranger.id, id);
        return id;
      },
    ],
  ])("is %s", async (_which, hidden, of) => {
    const w = await changes();
    const secret = synthetic();
    const input = { artifactId: of(w), content: `<p>${refs(secret)}</p>` };
    const as = hidden ? withheld(input) : input;
    await w.change(input);
    knownSecrets.add(secret);
    expect(await w.own()).toEqual([as]);
    await w.change(input);
    expect(w.stored()).toEqual([input, as]);
    expect(await w.own()).toEqual([as, as]);
  });

  it("is a slide's own: each is read by itself", async () => {
    const w = await changes();
    const secret = synthetic();
    const artifactId = w.make("html", "<p>가</p>");
    const inputs = [
      // The slide before leaves its code open.
      { artifactId, slides: ["```\n글", `값 ${slashes(secret)}`] },
      { artifactId, slides: ["# 표지 &amp; 차례", `\`${refs(secret)}\``] },
    ];
    for (const input of inputs) await w.change(input);
    knownSecrets.add(secret);
    for (const input of inputs) await w.change(input);
    const [first, second] = inputs;
    expect(w.stored()).toEqual([first, second, withheld(first!), second]);
    expect(await w.own()).toEqual([withheld(first!), second, withheld(first!), second]);
  });

  it("is asked under the tool's two names only", async () => {
    const w = await changes();
    const secret = synthetic();
    const input = { artifactId: w.make("html", "<p>가</p>"), content: `<p>${refs(secret)}</p>` };
    const ours = ["artifact_update", `${OUR_TOOL_PREFIX}artifact_update`];
    const others = [
      `artifact_update${OUR_TOOL_PREFIX}`,
      `artifact_${OUR_TOOL_PREFIX}update`,
      `x${OUR_TOOL_PREFIX}artifact_update`,
      `${OUR_TOOL_PREFIX}${OUR_TOOL_PREFIX}artifact_update`,
      "artifact_update_2",
    ];
    const steps = [...ours, ...others].map((tool): FakeStep => ({ tool, ms: 0, input }));
    await w.say(steps);
    knownSecrets.add(secret);
    const now = [...ours.map(() => withheld(input)), ...others.map(() => input)];
    expect(await w.own()).toEqual(now);
    await w.say(steps);
    expect(await w.own()).toEqual([...now, ...now]);
  });
});

describe("a change's two fields (#543)", () => {
  it.each([
    ["the text", (at: string) => ({ content: `<p>${at}</p>`, slides: ["보통"] })],
    ["a slide", (at: string) => ({ content: "<p>보통</p>", slides: ["보통", at] })],
  ])("are withheld together, where %s alone would show the value", async (_which, fields) => {
    const w = await changes();
    const secret = synthetic();
    const input = { artifactId: w.make("html", "<p>가</p>"), ...fields(refs(secret)) };
    await w.change(input);
    knownSecrets.add(secret);
    await w.change(input);
    expect(w.stored()).toEqual([input, withheld(input)]);
    expect(await w.own()).toEqual([withheld(input), withheld(input)]);
  });
});

describe("a call that changes a document and shows no whole value (#543)", () => {
  it.each([
    ["one half", 0],
    ["the other half", 1],
  ])("is read and recorded byte for byte — %s", async (_half, which) => {
    const w = await changes();
    const secret = synthetic();
    const at = refs(secret);
    const cut = refs(secret.slice(0, 8));
    const rest = refs(secret.slice(8));
    const [html, picture, markdown, code] = [
      w.make("html", "<p>가</p>"),
      w.make("svg", svg("가")),
      w.make("markdown", "가"),
      w.make("code", "가"),
    ];
    const every = [
      { artifactId: html, content: `<p>${refs(secret.slice(0, -1))} 끝 &copy; &lt;b&gt;</p>` },
      { artifactId: html, content: `<script>const a = "${at}";</script><!-- ${at} -->` },
      { artifactId: html, title: "새 이름", content: `<p>${cut}<b>${rest}</b></p>` },
      { artifactId: picture, content: svg(`<![CDATA[${at}]]>&amp;<!-- ${at} -->`) },
      { artifactId: markdown, content: `\`${at}\` &amp;\n\n\`\`\`\n${at}\n\`\`\`\n\n1 \\* 2` },
      { artifactId: code, content: `<p>${at}</p>` },
      { artifactId: html, slides: ["# 표지 &amp; 차례", `\`${at}\``, cut, `${rest} 1 \\* 2`] },
      // Of no known kind, and nothing of the value in it.
      { artifactId: "none-1", content: "<p>글 &amp; 값</p> 1 \\* 2 a@out.example" },
      { artifactId: code, kind: "html", content: `<p>${cut}</p>` },
      { content: "<p>글 &amp; 값</p>" },
    ];
    const inputs = every.filter((_, i) => i % 2 === which);
    for (const input of inputs) await w.change(input);
    const id = await w.share();
    const open = await w.everywhere(id);
    expect(await w.own()).toEqual(inputs);
    knownSecrets.add(secret);
    expect(await w.everywhere(id)).toEqual(open);
    await w.app.storedRescrub!.idle();
    expect(await w.everywhere(id)).toEqual(open);
    for (const input of inputs) await w.change(input);
    expect(w.stored()).toEqual([...inputs, ...inputs]);
    expect(await w.own()).toEqual([...inputs, ...inputs]);
    // To the letter, the order of the fields too.
    const same = JSON.stringify([...inputs, ...inputs]);
    expect(JSON.stringify(w.stored())).toBe(same);
    expect(JSON.stringify(await w.own())).toBe(same);
  });

  it("is so where only the document's kind tells, in its conversation; a copy of a copy has the versions its cards name", async () => {
    const w = await changes();
    const secret = synthetic();
    const artifactId = w.make("code", "하나");
    const [second, third, fourth] = [`둘 ${refs(secret)}`, "셋", `넷 ${refs(secret)}`];
    const inputs = [second, third, fourth].map((content) => ({ artifactId, content }));
    // One answer writes two versions, its card names the last; another writes one.
    await w.change(inputs[0]!, inputs[1]!);
    await w.change(inputs[2]!);
    knownSecrets.add(secret);
    const once = await w.passOn("owner", w.c.id);
    const twice = await w.passOn("viewer", once);
    const texts = (id: string) => w.store.versions(w.store.list(id)[0]!.id).map((v) => v.content);
    expect(w.stored()).toEqual(inputs);
    expect(w.stored(once)).toEqual(inputs);
    expect(w.stored(twice)).toEqual([withheld(inputs[0]!), inputs[1], withheld(inputs[2]!)]);
    expect(await w.own()).toEqual(inputs);
    expect(texts(w.c.id)).toEqual(["하나", second, third, fourth]);
    expect(texts(once)).toEqual([second, third, fourth]);
    expect(texts(twice)).toEqual([third, fourth]);
  });
});

describe.each<[string, FakeStep[]]>([
  ["an answer", []],
  [
    "an answer with a list of places",
    [{ call: `skill_${MAP_PLACES_SKILL.name}`, input: { query: "서울역 근처 카페" } }, { showPlaces: "all" }],
  ],
])("a document tool's call in %s, the registry changing while it goes on (#543)", (_what, between) => {
  it.each([
    ["artifact_create", "registered"],
    ["artifact_create", "forgotten"],
    ["artifact_update", "registered"],
    ["artifact_update", "forgotten"],
  ])("is judged once as it is recorded, and at every read: %s, a value %s", async (tool, now) => {
    const w = await changes();
    const secret = synthetic();
    const content = `<p>${refs(secret)}</p>`;
    const input =
      tool === "artifact_create"
        ? { kind: "html", title: "글", content }
        : { artifactId: w.make("html", "<p>가</p>"), content };
    if (now === "forgotten") knownSecrets.add(secret);
    const recorded = now === "forgotten" ? withheld(input) : input;
    const gate = `543-${crypto.randomUUID()}`;
    w.script([
      { call: tool, input },
      ...between,
      { tool: "before the gate", ms: 0, input: {} },
      { gate },
      { text: "하나" },
      { tool: "after the gate", ms: 0, input: {} },
      { text: "둘" },
    ]);
    const r = await w.owner.post(w.messages, { text: "문서" });
    expect(r.statusCode, r.body).toBe(201);
    const { run } = r.json<{ run: Run }>();
    const holds = (text: string) => w.rows().some((x) => x.startsWith("[") && x.includes(text));
    await expect.poll(() => holds("before the gate"), { timeout: 4_000 }).toBe(true);
    expect(w.stored()).toEqual([recorded]);
    if (now === "forgotten") knownSecrets.remove(secret);
    else knownSecrets.add(secret);
    expect(await w.own()).toEqual([withheld(input)]);
    releaseGate(gate);
    await expect.poll(() => w.app.runs!.get(run.id)!.endedAt, { timeout: 4_000 }).not.toBeNull();
    // Saved again with what came after, and the same call.
    expect(holds("after the gate")).toBe(true);
    expect(w.stored()).toEqual([recorded]);
    expect(await w.own()).toEqual([withheld(input)]);
    const replay = await w.read(w.owner, `/api/runs/${run.id}/events`);
    expect(replay).toContain(JSON.stringify(KNOWN_PLACEHOLDER));
    expect(holding([replay], secret)).toEqual([]);
  });
});

/** `changes`, with what the tests of a read document share (#545). */
async function reads() {
  const w = await changes();
  const outputs = (body: string) =>
    w
      .partsOf(body)
      .items.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : [])));
  /** One turn of `who`'s conversation, watched from before its first call: what is sent live. */
  const watched = async (steps: FakeStep[], who = w.owner, conversationId = w.c.id) => {
    const gate = `545-${crypto.randomUUID()}`;
    w.script([{ gate }, ...steps]);
    const r = await who.post(`/api/conversations/${conversationId}/messages`, { text: "문서" });
    expect(r.statusCode, r.body).toBe(201);
    const { run } = r.json<{ run: Run }>();
    const live: string[] = [];
    w.app.runs!.subscribe(
      run.id,
      (_seq, e) => void live.push(JSON.stringify(e)),
      () => {},
    );
    releaseGate(gate);
    await expect.poll(() => w.app.runs!.get(run.id)!.endedAt, { timeout: 4_000 }).not.toBeNull();
    expect(live.filter((e) => e.includes('"tool_end"')).length).toBeGreaterThan(0);
    return [...live, await w.read(who, `/api/runs/${run.id}/events`)];
  };
  return { ...w, outputs, watched };
}
const reading = (artifactId: string, more: object = {}): FakeStep => ({
  call: "artifact_read",
  input: { artifactId, ...more },
});

describe("what reading a document answers (#545)", () => {
  it.each<[ArtifactKind, (v: string) => string]>([...KINDS, ["code", (v) => `const a = "${v} 끝";`]])(
    "is recorded, sent and read without its text, whatever it holds: %s",
    async (kind, text) => {
      const w = await reads();
      const secret = synthetic();
      const mark = `글-${crypto.randomUUID()}`;
      const content = text(`${refs(secret)} ${mark}`);
      const id = w.make(kind, content);
      const without = (where: string[] | Record<string, string>) => {
        expect(holding(where, secret)).toEqual([]);
        expect(holding(where, mark)).toEqual([]);
      };
      for (const known of [false, true]) {
        if (known) knownSecrets.add(secret);
        without(await w.watched([reading(id)]));
        await w.say([reading(id)]);
        without(w.rows());
        without(await w.everywhere(await w.share()));
      }
      const all = w.outputs(await w.read(w.owner, w.messages));
      expect(all).toHaveLength(4);
      for (const output of all)
        expect(output).toMatchObject({ artifactId: id, kind, version: 1, chars: content.length, next: null });
    },
  );

  it("is so for the owner of a copy as well", async () => {
    const w = await reads();
    const secret = synthetic();
    const content = `<p>${refs(secret)}</p>`;
    await w.say([{ call: "artifact_create", input: { kind: "html", title: "문서", content } }]);
    const copy = await w.passOn("owner", w.c.id);
    const [mine] = w.store.list(copy);
    const before = w.rows(copy);
    knownSecrets.add(secret);
    expect(await w.marks(mine!.id, w.viewer)).toEqual([[1, true, true]]);
    expect(holding(await w.watched([reading(mine!.id)], w.viewer, copy), secret)).toEqual([]);
    const added = w.rows(copy).filter((row) => !before.includes(row));
    expect(added.join("")).toContain(mine!.id);
    expect(holding(added, secret)).toEqual([]);
    const body = await w.read(w.viewer, `/api/conversations/${copy}/messages`);
    expect(holding([body], secret)).toEqual([]);
    expect(w.outputs(body).slice(-1)).toEqual([
      expect.objectContaining({ artifactId: mine!.id, version: 1, hint: expect.any(String) as string }),
    ]);
  });

  it("is so for each piece of a long one, which keep where they start and go on", async () => {
    const w = await reads();
    const secret = synthetic();
    const at = refs(secret);
    // The value lies across the first piece's end.
    const head = "word ".repeat(6_000).slice(0, 30_000 - at.length / 2);
    const content = `${head}${at} ${"word ".repeat(7_000)}`;
    const id = w.make("markdown", content);
    knownSecrets.add(secret);
    const sent = await w.watched([0, 30_000, 60_000].map((offset) => reading(id, { offset })));
    const pieces = w.outputs(await w.read(w.owner, w.messages)) as Record<string, unknown>[];
    expect(pieces.map((p) => [p.offset, p.next])).toEqual([
      [0, { offset: 30_000 }],
      [30_000, { offset: 60_000 }],
      [60_000, null],
    ]);
    for (const p of pieces) {
      expect(p).toMatchObject({ artifactId: id, chars: content.length });
      expect(p).not.toHaveProperty("content");
    }
    for (const text of [...sent, ...w.rows()])
      for (const x of ["word word", "&#"]) expect(text).not.toContain(x);
  });

  it("is read so from a row that holds the text, which stays as it is", async () => {
    const w = await reads();
    const secret = synthetic();
    const doc = `<p>${refs(secret)}</p>`;
    const id = w.make("html", doc);
    const other = { tool: "doc_read", ms: 0, output: { chars: 1, title: "가" } };
    await w.say([reading(id), other]);
    const now = w.outputs(await w.read(w.owner, w.messages));
    await w.again([reading(id), other]);
    // The rows as they were written before, the two calls under one id.
    const put = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(put)
        : v && typeof v === "object"
          ? "chars" in v
            ? { ...v, content: doc }
            : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, put(x)]))
          : v;
    const sql = w.db.$client;
    for (const [table, column] of [
      ["messages", "parts"],
      ["run_events", "data"],
    ]) {
      const rows = sql.prepare(`select rowid as id, ${column} as v from ${table}`).all() as {
        id: number;
        v: string;
      }[];
      for (const r of rows)
        sql
          .prepare(`update ${table} set ${column} = ? where rowid = ?`)
          .run(JSON.stringify(put(JSON.parse(r.v))).replaceAll('"call-2"', '"call-1"'), r.id);
    }
    const kept = w.rows();
    expect(holding(kept, secret).length).toBeGreaterThan(0);
    const share = await w.share();
    for (const known of [false, true]) {
      if (known) {
        knownSecrets.add(secret);
        await w.app.storedRescrub!.idle();
      }
      const all = await w.everywhere(share);
      const mine = `owner ${w.messages}`;
      expect(w.outputs(all[mine]!)).toEqual([now[0], { ...(now[1] as object), content: doc }]);
      for (const [where, body] of Object.entries(all))
        // Another tool's answer alone holds it; what is shared has no tool's answer.
        expect(body.split(JSON.stringify(doc)).length - 1, where).toBe(
          where.startsWith("other") ? 0 : where.endsWith("/versions") ? 2 : 1,
        );
      expect(w.rows()).toEqual(kept);
    }
  });

  it("is read so by the tool's name as stored, also while a known value is part of that name", async () => {
    const w = await reads();
    const mark = `글-${crypto.randomUUID()}`;
    const steps = ["doc_read", `${OUR_TOOL_PREFIX}artifact_read`].map((tool): FakeStep => ({
      tool,
      ms: 0,
      output: { title: "가", content: mark },
    }));
    await w.say(steps);
    // The second's answer as it was written before.
    const sql = w.db.$client;
    for (const [table, column] of [
      ["messages", "parts"],
      ["run_events", "data"],
    ])
      sql
        .prepare(`update ${table} set ${column} = replace(${column}, '{"title":"가"}', ?)`)
        .run(JSON.stringify({ title: "가", content: mark }));
    const rows = () => w.rows().join("").split(mark).length - 1;
    expect(rows()).toBe(4);
    knownSecrets.add("artifact_read");
    const { id } = sql.prepare("select id from runs where conversation_id = ?").get(w.c.id) as { id: string };
    for (const url of [w.messages, `/api/runs/${id}/events`])
      expect((await w.read(w.owner, url)).split(mark).length - 1, url).toBe(1);
  });

  it("is given back empty where the run's events do not tell its tool, the others as they were", async () => {
    const w = await reads();
    const name = synthetic();
    const answer = { title: "가", content: "나", rows: [1, { a: null }] };
    const step = (tool: string): FakeStep => ({ tool, ms: 0, output: answer });
    await w.say([
      step(`read ${name}`),
      step("doc_read"),
      { ...step(`list ${name}`), isError: true } as FakeStep,
    ]);
    const { id } = w.db.$client.prepare("select id from runs where conversation_id = ?").get(w.c.id) as {
      id: string;
    };
    const replay = () => w.app.runs!.eventsAfter(id, 0).map((e) => e.data);
    const ends = () => replay().filter((e) => e.type === "tool_end");
    const starts = () => replay().flatMap((e) => (e.type === "tool_start" ? [e.name] : []));
    expect(ends().map((e) => JSON.stringify(e.output))).toEqual(Array(3).fill(JSON.stringify(answer)));
    const before = ends();
    knownSecrets.add(name);
    await w.app.storedRescrub!.idle();
    expect(starts()).toEqual(["doc_read"]);
    expect(JSON.stringify(ends())).toBe(
      JSON.stringify([{ ...before[0], output: null }, before[1], { ...before[2], output: null }]),
    );
  });

  it("is given back by its own call alone, also where an ended call had the same id", async () => {
    const w = await reads();
    const name = synthetic();
    const tools = ["doc_read", `read ${name}`, "doc_list"];
    await w.say(tools.map((tool, k): FakeStep => ({ tool, ms: 0, output: { count: k + 1 } })));
    const sql = w.db.$client;
    for (const [table, column] of [
      ["messages", "parts"],
      ["run_events", "data"],
    ])
      sql.prepare(`update ${table} set ${column} = replace(${column}, '"call-2"', '"call-1"')`).run();
    const { id } = sql.prepare("select id from runs where conversation_id = ?").get(w.c.id) as { id: string };
    const replay = () => w.app.runs!.eventsAfter(id, 0).map((e) => e.data);
    const replayed = () => replay().flatMap((e) => (e.type === "tool_end" ? [e.output] : []));
    const own = async () => w.outputs(await w.read(w.owner, w.messages));
    const all = [{ count: 1 }, { count: 2 }, { count: 3 }];
    expect({ own: await own(), replayed: replayed() }).toEqual({ own: all, replayed: all });
    knownSecrets.add(name);
    await w.app.storedRescrub!.idle();
    const starts = replay().flatMap((e) => (e.type === "tool_start" ? [e.name] : []));
    expect(starts).toEqual(["doc_read", "doc_list"]);
    const left = [{ count: 1 }, null, { count: 3 }];
    expect({ own: await own(), replayed: replayed() }).toEqual({ own: left, replayed: left });
  });

  it("is given whole to the model: written back it is refused, and saved without the value", async () => {
    const w = await reads();
    const secret = synthetic();
    const id = w.make("html", `<p>${refs(secret)}</p>`);
    knownSecrets.add(secret);
    await w.say([
      reading(id),
      { call: "artifact_update", input: { artifactId: id, content: "$0.content" } },
      { call: "artifact_update", input: { artifactId: id, content: `<p>${KNOWN_PLACEHOLDER}</p>` } },
    ]);
    expect(w.outputs(await w.read(w.owner, w.messages))).toEqual([
      expect.objectContaining({ version: 1 }),
      expect.objectContaining({ error: "artifact_redacted" }),
      expect.objectContaining({ version: 2 }),
    ]);
    expect(w.store.version(id, 2)!.content).toBe(`<p>${KNOWN_PLACEHOLDER}</p>`);
  });
});
