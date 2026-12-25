import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CSRF_HEADER,
  type ArtifactDetail,
  type MyArtifactsResponse,
  type PublicLinkCheck,
} from "@agentlee/shared";
import { buildApp, type BuildOptions } from "../src/app.js";
import type { RenderJob } from "../src/artifacts/export.js";
import { REPORT_STYLE } from "../src/artifacts/markdown.js";
import { artifactCsp, ESCAPE_BRIDGE, serveVersion } from "../src/artifacts/serve.js";
import { loadConfig, REPO_ROOT } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { codeSpan, oneLine, renderReport, type ReportInput } from "../src/research/report.js";
import { checkVersion } from "../src/public-links/check.js";
import { knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { codesOf, expectInert, HOSTILE, isElement, linksOf, read, text } from "./helpers/report-page.js";

/**
 * A 깊이 조사 report in its frame (#386): stored as markdown like before, shown — the original, the HTML download, the
 * PDF, a public link — with the frame's style and class name and nothing else. Which version is a report is the
 * server's own record (`ArtifactStore.isReport`), never its text.
 */

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const base: ReportInput = {
  title: "10월 반도체 수출 조사",
  date: "2026-12-25",
  body: "## 요약\n\n수출이 크게 늘었어요[1].\n\n## 배경\n\n- 메모리 가격이 올랐어요[2]. <https://example.org/a?b=1&c=2>",
  sources: [
    {
      k: 1,
      kind: "web",
      title: "수출 통계",
      site: "가나다 신문",
      url: "https://example.org/1?a=1&b=2",
      passages: [{ quote: "32% 늘었다" }, { quote: "142억 달러" }],
    },
    { k: 2, kind: "web", title: "메모리", url: "https://example.org/2", passages: [{ quote: "가격 회복" }] },
  ],
  removed: 2,
  timedOut: false,
  fallback: false,
  unanswered: [],
  questions: 2,
};
/** The kinds of report a job ends with, and one without a cited source (no job makes that one). */
const REPORTS: Record<string, ReportInput> = {
  whole: base,
  "the time limit": { ...base, timedOut: true },
  "the passages themselves": {
    ...base,
    fallback: true,
    body: `## ${codeSpan(oneLine("수출은 얼마인가"))}\n\n- ${codeSpan("수출 통계")}: ${codeSpan("32% 늘었다")} [1]`,
  },
  "a question without an answer": { ...base, unanswered: ["미국 비중은 얼마인가"] },
  "a file source": {
    ...base,
    sources: [
      { k: 1, kind: "file", title: "자료.xlsx", passages: [{ quote: "합계", place: "표 2 · B3" }] },
      base.sources[1]!,
    ],
  },
  "no source": { ...base, sources: [], body: "" },
  "the writer's own 출처 and 한계, and a footnote": {
    ...base,
    body: "## 출처\n\n작성자의 글[1].\n\n## 한계\n\n작성자의 한계[2].[^1]\n\n[^1]: 각주",
  },
};
const unframed = (html: string) =>
  html.replace(REPORT_STYLE, "").replace('<article class="md report">', '<article class="md">');

describe("the report's frame is looks only", () => {
  it.each(Object.entries(REPORTS))(
    "%s: without its style and class, byte for byte the plain page",
    (_, r) => {
      const md = renderReport(r);
      for (const escapeBridge of [true, false]) {
        const framed = serveVersion("markdown", r.title, md, { escapeBridge, report: true })!;
        const plain = serveVersion("markdown", r.title, md, { escapeBridge })!;
        expect(framed.body).toContain('<article class="md report">');
        expect(plain.body).not.toContain(REPORT_STYLE);
        expect(unframed(framed.body)).toBe(plain.body);
        expect(framed.csp).toEqual(plain.csp);
        expect(linksOf(framed.body)).toEqual(linksOf(plain.body));
        expect(read(framed.body).filter((e) => e.tagName === "script")).toHaveLength(escapeBridge ? 1 : 0);
      }
      // The four parts, as the frame's selectors take them: the title, the job's line, and 출처 and 한계 last.
      const article = read(serveVersion("markdown", r.title, md, { report: true })!.body).find(
        (e) => e.tagName === "article",
      )!;
      const top = article.childNodes.filter(isElement);
      expect(top.slice(0, 2).map((e) => e.tagName)).toEqual(["h1", "blockquote"]);
      expect(text(top[0]!)).toBe(r.title);
      expect(
        top
          .filter((e) => e.tagName === "h2")
          .slice(-2)
          .map(text),
      ).toEqual(["출처", "한계"]);
    },
  );

  it("neither style adds, hides, moves or joins text: only these properties", () => {
    const allowed =
      /^(font|font-size|line-height|margin|margin-(top|bottom)|padding|padding-(top|left)|border-(top|left|bottom)|background|color|break-(inside|after))$/;
    const css = fs.readFileSync(path.join(REPO_ROOT, "apps/web/src/styles.css"), "utf8");
    const app = [...css.matchAll(/^\.artifact-doc\.report [^{]+\{([^}]*)\}/gm)].map((m) => m[1]!);
    const server = [...REPORT_STYLE.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!);
    expect([app.length, server.length]).toEqual([5, 7]);
    // Every rule of the app's frame is one of those read here.
    expect(css.match(/\.artifact-doc\.report/g)).toHaveLength(app.length);
    for (const block of [...app, ...server])
      for (const d of block.split(";").filter((x) => x.trim()))
        expect(d.split(":")[0]!.trim(), d).toMatch(allowed);
    expect(REPORT_STYLE).not.toMatch(/content|display/);
  });

  it("outside text stays text: 8 kinds in 9 places (72), in each document the server sends", () => {
    const src = base.sources[0]!;
    const PLACES: [string, (x: string) => ReportInput, code: boolean][] = [
      ["source title", (x) => ({ ...base, sources: [{ ...src, title: x }] }), true],
      ["site", (x) => ({ ...base, sources: [{ ...src, site: x }] }), true],
      ["address", (x) => ({ ...base, sources: [{ ...src, url: `https://example.org/${x}` }] }), false],
      ["passage", (x) => ({ ...base, sources: [{ ...src, passages: [{ quote: x }] }] }), true],
      [
        "file name",
        (x) => ({ ...base, sources: [{ k: 1, kind: "file", title: x, passages: [{ quote: "가" }] }] }),
        true,
      ],
      ["place", (x) => ({ ...base, sources: [{ ...src, passages: [{ quote: "가", place: x }] }] }), true],
      ["sub-question", (x) => ({ ...base, unanswered: [x] }), true],
      ["title", (x) => ({ ...base, title: x }), true],
      ["the writer's text", (x) => ({ ...base, body: `## 요약\n\n${x} 글[1].` }), false],
    ];
    let n = 0;
    for (const [place, make, code] of PLACES)
      for (const x of HOSTILE) {
        const input = make(x);
        const content = renderReport(input);
        // The app's frame; and the public original, the HTML file and the renderer's document (one and the same).
        for (const escapeBridge of [true, false]) {
          const at = `${place}: ${x} (${escapeBridge})`;
          const { title } = input;
          const body = serveVersion("markdown", title, content, { escapeBridge, report: true })!.body;
          expectInert(body, { title, content, escapeBridge, at });
          // Text written as code shows as it was written, a line break as one space.
          if (code) expect(codesOf(body), at).toContain(x.replace(/\n/g, " "));
        }
        n++;
      }
    expect(n).toBe(72);
  });
});

const PDF = Buffer.from("%PDF-1.7 test");
async function setup(o: { rescrub?: BuildOptions["rescrub"] } = {}) {
  const db = createTestDb();
  const jobs: RenderJob[] = [];
  const app = await buildApp(loadConfig({ NODE_ENV: "test", PUBLIC_LINKS_ENABLED: "1" }), {
    db,
    logger: false,
    ...(o.rescrub ? { rescrub: o.rescrub } : {}),
    renderer: {
      render: async (j) => {
        jobs.push(j);
        return { ok: true, body: PDF, type: "application/pdf" };
      },
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const conversationId = app.conversations!.create(f.users.owner.id).id;
  const scope = (runId: string) => ({ userId: f.users.owner.id, conversationId, runId });
  const report = (content: string, title = "보고서", runId = `research:${crypto.randomUUID()}`) =>
    app.artifacts!.create(scope(runId), { kind: "markdown", title, content }).artifact.id;
  const get = (url: string, cookie?: string) =>
    app.inject({ url, headers: { host: "localhost:3000", ...(cookie ? { cookie } : {}) } });
  const post = (url: string, payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url,
      headers: {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        cookie: f.cookies.owner,
      },
      payload,
    });
  const mine = (url: string) => get(url, f.cookies.owner);
  const link = async (id: string, version = 1) => {
    const r = await post(`/api/artifacts/${id}/public-links`, { version, expiresInDays: 7 });
    expect(r.statusCode, r.body).toBe(201);
    return (r.json() as { path: string }).path;
  };
  return { app, db, f, jobs, scope, report, get, post, mine, link };
}

describe("which version is a report", () => {
  it("the job's own and its reverts — not a model's edit, a step's, a copy's or a text that looks like one", async () => {
    const { app, db, f, scope, report, mine, post } = await setup();
    const store = app.artifacts!;
    const md = renderReport(base);
    const id = report(md);
    store.update(scope(crypto.randomUUID()), id, { content: `${md}\n고침` }); // v2: a model's edit
    store.revert(id, 1); // v3
    store.revert(id, 3); // v4: a revert of a revert
    store.revert(id, 2); // v5: a revert to the model's edit
    const reports = [1, 2, 3, 4, 5, 6].map((v) => store.isReport(id, v));
    expect(reports).toEqual([true, false, true, true, false, false]);
    const list = async () =>
      ((await mine("/api/artifacts")).json() as MyArtifactsResponse).items.find((a) => a.id === id)!;
    expect(await list()).not.toHaveProperty("report"); // the newest is the model's
    const rows = () => JSON.stringify(db.$client.prepare("select * from artifact_versions").all());
    const before = rows();
    const detail = (await mine(`/api/artifacts/${id}`)).json() as ArtifactDetail;
    expect(detail.versions.map((v) => v.report)).toEqual([true, undefined, true, true, undefined]);
    // Each version's page follows it.
    for (const v of detail.versions) {
      const raw = (await mine(`/a/${id}/v/${v.version}/raw`)).body;
      expect(raw.includes('<article class="md report">'), `v${v.version}`).toBe(v.report === true);
    }
    expect(rows()).toBe(before); // computed, never stored

    // Back to the report: its name is there again.
    const back = await post(`/api/artifacts/${id}/revert`, { version: 1 });
    expect((back.json() as ArtifactDetail).versions.at(-1)).toMatchObject({ version: 6, report: true });
    expect(await list()).toMatchObject({ report: true, latestVersion: 6 });

    const looks = report(md, "흉내", crypto.randomUUID());
    const step = report(md, "단계", "research:job:q1");
    const copy = store.copyInto(
      { userId: f.users.owner.id, conversationId: scope("").conversationId },
      { kind: "markdown" },
      [{ title: "사본", language: null, content: md }],
    ).id;
    for (const other of [looks, step, copy]) {
      const d = (await mine(`/api/artifacts/${other}`)).json() as ArtifactDetail;
      expect(d.versions.map((v) => v.report)).toEqual([undefined]);
      // Not a report: the page exactly as it was, and now also as a file.
      const { body } = serveVersion("markdown", d.title, md)!;
      expect((await mine(`/a/${other}/v/1/raw`)).body).toBe(body + ESCAPE_BRIDGE);
      expect((await mine(`/a/${other}/v/1/download?format=html`)).body).toBe(body);
    }
  });

  it("a value registered later that is also part of a run's id: the same versions are reports before, right after and after the rescrub", async () => {
    // In the text of every version, and what the id of a job's run starts with.
    const secret = "research";
    const { app, db, scope, report, mine, post } = await setup({ rescrub: { delayMs: 2_000 } });
    const md = renderReport({ ...base, body: `## 요약\n\n${secret} 자료를 봤어요[1].` });
    const id = report(md);
    app.artifacts!.update(scope(crypto.randomUUID()), id, { content: `${md}\n고침` }); // v2: a model's edit
    const revert = async () => {
      const r = await post(`/api/artifacts/${id}/revert`, { version: 1 });
      expect(r.statusCode, r.body).toBe(200);
      return r.json() as ArtifactDetail;
    };
    const marks = (d: ArtifactDetail) => d.versions.map((v) => v.report === true);
    /** Each version as the detail, its page and its HTML file have it; the newest as the list does. */
    const expectReports = async (expected: boolean[], at: string) => {
      expect(marks((await mine(`/api/artifacts/${id}`)).json() as ArtifactDetail), `${at}: detail`).toEqual(
        expected,
      );
      for (const url of ["raw", "download?format=html"]) {
        const framed = [];
        for (const v of expected.keys())
          framed.push(
            (await mine(`/a/${id}/v/${v + 1}/${url}`)).body.includes('<article class="md report">'),
          );
        expect(framed, `${at}: ${url}`).toEqual(expected);
      }
      const { items } = (await mine("/api/artifacts")).json() as MyArtifactsResponse;
      expect(items.find((a) => a.id === id)!.report === true, `${at}: list`).toBe(expected.at(-1));
    };
    const stored = () =>
      (
        db.$client.prepare("select content from artifact_versions where artifact_id = ?").all(id) as {
          content: string;
        }[]
      ).map((v) => v.content.includes(secret));

    expect(marks(await revert()), "restored before").toEqual([true, false, true]); // v3
    await expectReports([true, false, true], "before");
    knownSecrets.add(secret);
    closers.push(() => knownSecrets.remove(secret));
    await expectReports([true, false, true], "right after");
    expect(marks(await revert()), "restored right after").toEqual([true, false, true, true]); // v4
    await expectReports([true, false, true, true], "right after, restored");
    expect(stored().slice(0, 3)).toEqual([true, true, true]); // the rescrub has not run
    await app.storedRescrub!.idle();
    expect(stored()).toEqual([false, false, false, false]);
    await expectReports([true, false, true, true], "after the rescrub");
    expect(marks(await revert()), "restored after").toEqual([true, false, true, true, true]); // v5
  });
});

describe("the report's files and its public link", () => {
  it(".md is the stored text; HTML, PDF and the public pages are the original without the app's script", async () => {
    const { f, jobs, report, get, mine, link } = await setup();
    const md = renderReport(base);
    const id = report(md);
    const html = await mine(`/a/${id}/v/1/download?format=html`);
    expect(html.statusCode).toBe(200);
    expect(html.headers["content-disposition"]).toMatch(/^attachment; filename=".*\.html"/);
    expect(html.headers["content-security-policy"]).toBe(artifactCsp([]));
    expect(html.body).toBe(serveVersion("markdown", "보고서", md, { report: true })!.body);
    expect((await mine(`/a/${id}/v/1/raw`)).body).toBe(html.body + ESCAPE_BRIDGE);
    expect((await mine(`/a/${id}/v/1/download`)).body).toBe(md);
    expect((await mine(`/a/${id}/v/1/pdf`)).rawPayload).toEqual(PDF);
    expect((await get(`/a/${id}/v/1/download?format=html`, f.cookies.stranger)).statusCode).toBe(403);
    expect((await get(`/a/${id}/v/1/download?format=html`)).statusCode).toBe(401);

    const at = await link(id);
    const raw = await get(`${at}/raw`);
    expect(raw.body).toBe(html.body);
    expect(raw.headers["content-security-policy"]).toBe(artifactCsp([]));
    expect((await get(`${at}/download?format=html`)).body).toBe(html.body);
    expect((await get(`${at}/download`)).body).toBe(md);
    expect((await get(`${at}/download?format=pdf`)).rawPayload).toEqual(PDF);
    expect(jobs.map((j) => j.doc.body)).toEqual([html.body, html.body]);
    // The page around it is as before: its kind, its frame's sandbox.
    const page = (await get(at)).body;
    expect(page).toContain('<span class="kind">마크다운</span>');
    expect(page).toContain('sandbox="allow-scripts"');
    // A version a model wrote: a public link without the frame.
    const other = report(md, "글", crypto.randomUUID());
    expect((await get(`${await link(other)}/raw`)).body).toBe(serveVersion("markdown", "글", md)!.body);
  });

  it("the check before a public link counts the stored text only: the frame adds nothing", async () => {
    const { report, mine } = await setup();
    const check = async (body: string) => {
      const md = renderReport({ ...base, body: `## 요약\n\n${body}[1].` });
      const r = await mine(`/api/artifacts/${report(md)}/public-links/check?version=1`);
      const found = r.json() as PublicLinkCheck;
      expect(found).toEqual(checkVersion({ version: 1, title: "보고서", content: md, kind: "markdown" }));
      return [found.emails, found.phones];
    };
    expect(await check("문의는 someone@example.com 으로 해요")).toEqual([1, 0]);
    // A character reference is not read by the check (best effort, a warning only).
    expect(await check("전화는 010&#45;1234&#45;5678 이에요")).toEqual([0, 0]);
    expect(await check("전화는 010-1234-5678 이에요")).toEqual([0, 1]);
    expect(await check("수출이 늘었어요")).toEqual([0, 0]);
  });

  it.each([
    ["plain", `Zq9${"x7K".repeat(8)}`],
    ["with & < > \" '", `Zq9&<>"'${"x7K".repeat(8)}`],
  ])("a known secret value (%s) is in no page or file — registered before or after", async (_, secret) => {
    const written = renderReport({
      ...base,
      title: `조사 ${secret}`,
      body: `## 요약\n\n값은 \`${secret}\` 이에요[1].`,
      sources: [
        {
          ...base.sources[0]!,
          title: `제목 ${secret}`,
          url: `https://example.org/${secret}`,
          passages: [{ quote: `구절 ${secret}` }],
        },
      ],
      unanswered: [`질문 ${secret}`],
    });
    expect(written).toContain(secret);
    // Time to read what is still stored with the value in it, on a loaded machine too.
    const { app, db, report, get, post, mine, link, jobs } = await setup({ rescrub: { delayMs: 2_000 } });
    // As a reader sees it too: every text and attribute of the page.
    const holds = (body: string) =>
      body.includes(secret) ||
      body.includes(JSON.stringify(secret).slice(1, -1)) ||
      read(body).some((e) => [text(e), ...e.attrs.map((a) => a.value)].some((t) => t.includes(secret)));
    /** The answers of `urls`, all 200, and what the renderer got for them. */
    const answersOf = async (urls: string[], by: (url: string) => ReturnType<typeof get>) => {
      jobs.length = 0;
      const answers = [];
      for (const url of urls) answers.push(await by(url));
      expect(answers.map((r) => r.statusCode)).toEqual(answers.map(() => 200));
      expect(jobs).toHaveLength(1);
      return [...answers.map((r) => r.body), ...jobs.map((j) => j.doc.body)];
    };
    const files = ["/download", "/download?format=html"];
    const visit = (at: string) =>
      answersOf(
        ["", "/raw", ...files, "/download?format=pdf"].map((x) => at + x),
        (url) => get(url),
      );
    const own = (id: string) =>
      answersOf(
        [
          `/api/artifacts/${id}`,
          `/api/artifacts/${id}/versions/1`,
          ...["/raw", ...files, "/pdf"].map((x) => `/a/${id}/v/1${x}`),
        ],
        mine,
      );
    const storedOf = (id: string) => {
      const row = db.$client
        .prepare("select title, content from artifact_versions where artifact_id = ?")
        .get(id) as { title: string; content: string };
      return row.title + row.content;
    };
    const nowhere = async (id: string, at: string) => {
      expect([...(await own(id)), ...(await visit(at))].filter(holds)).toEqual([]);
      expect(storedOf(id)).not.toContain(secret);
    };
    const later = report(written, `조사 ${secret}`);
    // A link from before the value was one: its page, its files and the renderer's document all have it.
    const open = await link(later);
    const before = await visit(open);
    // (Its PDF is the test's own bytes; the renderer's document stands for it.)
    expect(before.map(holds)).toEqual([true, true, true, true, false, true]);
    // Registered while its stored text still has it (the rescrub has not run): out of the open link at once, and no
    // new link of it.
    knownSecrets.add(secret);
    closers.push(() => knownSecrets.remove(secret));
    const check = await mine(`/api/artifacts/${later}/public-links/check?version=1`);
    expect(check.json()).toMatchObject({ secret: true });
    const refused = await post(`/api/artifacts/${later}/public-links`, { version: 1, expiresInDays: 7 });
    expect([refused.statusCode, refused.json()]).toEqual([422, { error: "public_link_secret" }]);
    expect((await visit(open)).filter(holds)).toEqual([]);
    expect(storedOf(later)).toContain(secret);
    await app.storedRescrub!.idle();
    // The same address after it, and a new link.
    await nowhere(later, open);
    await nowhere(later, await link(later));
    // Registered before the report was written: stored without it.
    const after = report(written, `조사 ${secret}`);
    await nowhere(after, await link(after));
  });
});
