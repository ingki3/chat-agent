import crypto from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_LIMITS,
  CSRF_HEADER,
  ResearchJob,
  type ArtifactDetail,
  type MessagePart,
} from "@agentlee/shared";
import { findBrowser, sandboxedLauncher, unsandboxedLauncher } from "../src/artifacts/browser.js";
import { RENDER_LIMITS, Renderer, type RenderJob } from "../src/artifacts/export.js";
import { serveVersion } from "../src/artifacts/serve.js";
import { createTestDb } from "../src/db/client.js";
import { compose } from "../src/notifications/compose.js";
import { ManualClock } from "../src/research/clock.js";
import { RETRY_MARK, TURN_MARK } from "../src/research/prompts.js";
import { FIXTURE_PAGES, type FixturePage } from "../src/runtime/fake-citations.js";
import { RESEARCH_FIXTURE, researchSteps } from "../src/runtime/fake-research.js";
import { defaultScript, releaseGate, type FakeStep } from "../src/runtime/fake.js";
import { shareWithShared } from "./helpers/permission-matrix.js";
import { expectInert, HOSTILE, shownOf } from "./helpers/report-page.js";
import { xlsxOf } from "./helpers/xlsx.js";
import { knownSecrets } from "../src/secrets/known.js";
import {
  closers,
  tmp,
  MIN,
  A,
  scripted,
  start,
  until,
  statusIs,
  begin,
  sourcesOf,
  expectNoReport,
  slowNotes,
  noPlanWait,
} from "./helpers/research.js";

/**
 * 깊이 조사 (#211) end to end on the FakeRuntime (`fake-research.ts`): the plan card before any search, approval
 * (with edits), sub-researchers in parallel (bounded), the server's note check, the writer's citations and the removal
 * of what does not verify, the markdown report and the card's message, the notifications (quiet hours, per-kind
 * switches), the 30-minute cap on a manual clock (the forced wrap-up), stop, the restart, attachments, Codex
 * conversations and who may do what. No network: the fixture pages are answered in-process.
 */

describe("깊이 조사: plan → approve → research → verified report", () => {
  it("shows the plan first, searches only after approval, and removes what does not verify", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t);
    expect(job.status).toBe("planning");
    expect(job.owned).toBe(true);
    const planned = await statusIs(t.app, job.id, "awaiting_approval");
    const view = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(view.plan!.subQuestions.map((q) => q.question)).toEqual([
      "10월 반도체 수출 증가율은 얼마인가",
      "수출 증가의 배경은 무엇인가",
    ]);
    // Decision 2: nothing searched or fetched before approval, and no tool offered to the lead.
    expect(sourcesOf(t.db, conversationId)).toBe(0);
    expect(t.fake.contexts.at(-1)!.tools).toEqual([]);
    expect(planned.deadlineAt).toBeNull();

    // The card holds the question as a user message and the card as the assistant's.
    const msgs = t.app.conversations!.messages(conversationId, { limit: 10 });
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[1]!.parts).toEqual([{ type: "research", jobId: job.id }]);

    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ResearchJob.parse(ok.json()).status).toBe("researching");
    const done = await statusIs(t.app, job.id, "done");
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    // One note quoted words the page does not have: dropped by the server's check.
    expect(end.questions.map((q) => [q.status, q.notes, q.dropped])).toEqual([
      ["done", 2, 1],
      ["done", 1, 0],
    ]);
    expect(end.sources).toBe(2);
    // The sub-researchers got the web tools only; the writer `cite` only (no attachments).
    const tools = t.fake.contexts.map((c) => c.tools);
    expect(tools).toContainEqual(["web_search", "web_fetch", "web_find"]);
    expect(tools.at(-1)).toEqual(["cite"]);
    // The writer's sentence on the failed citation and its uncited one are gone (decision 4), counted in 한계. Its
    // three passages are of two pages: two sources (#233).
    expect(end.result).toMatchObject({ removed: 2, citations: 2, timedOut: false, fallback: false });
    // #233: the lead outlined the report first (no tools), and the writer got that outline.
    const outlineAt = t.counting.turns.findIndex((x) => x.startsWith(TURN_MARK.outline));
    const writerAt = t.counting.turns.findIndex((x) => x.startsWith(TURN_MARK.writer));
    expect(outlineAt).toBeGreaterThan(-1);
    expect(writerAt).toBeGreaterThan(outlineAt);
    expect(t.counting.turns[writerAt]).toContain('source="research-outline"');
    expect(t.counting.turns[writerAt]).toContain('{"heading":"요약"');
    expect(t.counting.turns[writerAt]).toContain('{"heading":"시사점"');
    expect(tools.at(-2)).toEqual([]);
    const a = t.app.artifacts!.get(end.result!.artifactId)!;
    expect(a.kind).toBe("markdown");
    // One artifact, stored as markdown, shown as a report (#386): its version says so, its page has the frame.
    expect(t.app.artifacts!.list(conversationId).map((x) => x.runId)).toEqual([`research:${job.id}`]);
    const detail = (await t.api(t.f.cookies.owner, "GET", `/api/artifacts/${a.id}`)).json() as ArtifactDetail;
    expect(detail.versions).toEqual([expect.objectContaining({ version: 1, report: true })]);
    expect((await t.api(t.f.cookies.owner, "GET", `/a/${a.id}/v/1/raw`)).body).toContain(
      '<article class="md report">',
    );
    const content = t.app.artifacts!.version(a.id, 1)!.content;
    expect(content).toMatch(/^# `10월 반도체 수출 조사`\n/);
    expect(content).not.toContain("50%");
    expect(content).not.toContain("미국 수출 비중");
    expect(content).toContain("가나다 신문은 32% 증가로 보도했어요[");
    expect(content).toContain("## 출처");
    expect(content).toContain("서버가 원문과 대조해 확인하지 못한 문장 2개를 보고서에서 뺐어요.");
    // Markers numbered 1… by source in order of appearance, every source listed with its passages under it.
    const marks = [...new Set([...content.matchAll(/\[(\d)\]/g)].map((m) => Number(m[1])))];
    expect(marks).toEqual([1, 2]);
    expect(content).toContain(`(<${A.url}>)`);
    expect(content).toMatch(/\n1\. \[[^\n]+\n {3}- `[^\n]+\n {3}- `[^\n]+\n2\. /);
    // An interpretive sentence citing the facts it builds on stays, as does the 시사점 section (#233).
    expect(content).toContain("어느 자료인지 밝혀 인용하는 편이 안전해요[1][2].");
    expect(content).toContain("## 시사점\n\n- 수치를 쓸 때: 보도와 통계 중 어느 쪽인지 함께 밝혀요[1][2].");
    // The card's message: its lines, the summary as a plain part of its own (#242), and the report's card.
    const card = t.app.conversations!.messageById(done.messageId)!.parts as MessagePart[];
    expect(card.map((p) => p.type)).toEqual(["research", "text", "text", "artifact_ref"]);
    expect(card[3]).toMatchObject({ artifactId: a.id, version: 1 });
    expect((card[1] as { text: string }).text).toContain("확인하지 못해 뺀 문장 2개");
    expect(card[2]).toMatchObject({ type: "text", plain: true });
    for (const p of card.slice(1, 3)) expect((p as { text: string }).text).not.toMatch(/\[\d\]/);
    // Usage is recorded per step as 깊이 조사.
    const usage = t.db.$client
      .prepare("select count(*) as n from usage_records where purpose = 'research'")
      .get() as { n: number };
    expect(usage.n).toBeGreaterThanOrEqual(1);
    // Every session opened was closed.
    expect(t.fake.closed).toBe(t.fake.opened);
    // research_done: the title line only, a deep link to the card.
    const inbox = t.app.notifications!.list(t.f.users.owner.id).items;
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      kind: "research_done",
      title: "깊이 조사",
      body: "깊이 조사가 끝났어요: 10월 반도체 수출 조사",
      url: `/c/${conversationId}#m-${done.messageId}`,
    });
  });

  it("every step's one-off session is ephemeral: no record kept (#290)", async () => {
    const t = await start({ script: noPlanWait(defaultScript) });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    // The plan, the two sub-researchers, the outline and the writer at least.
    expect(t.fake.contexts.length).toBeGreaterThanOrEqual(5);
    expect(new Set(t.fake.contexts.map((c) => c.ephemeral))).toEqual(new Set([true]));
  });

  it("streams the job live while it runs (server-sent events), ending with the end", async () => {
    const t = await start();
    const { job } = await begin(t, "느린 조사: 10월 반도체 수출");
    await statusIs(t.app, job.id, "awaiting_approval");
    const address = await t.app.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch(`${address}/api/research/${job.id}/events`, {
      headers: { cookie: t.f.cookies.owner, host: "localhost:3000" },
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const seen: { status: string; running: number; at: number }[] = [];
    const reader = (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        for (let i = buf.indexOf("\n\n"); i !== -1; i = buf.indexOf("\n\n")) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (!data) continue;
          const j = ResearchJob.parse(JSON.parse(data));
          seen.push({
            status: j.status,
            running: j.questions.filter((q) => q.status === "running").length,
            at: Date.now(),
          });
        }
      }
    })();
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await reader;
    expect(seen[0]!.status).toBe("awaiting_approval");
    expect(seen.at(-1)!.status).toBe("done");
    // Each change came as it happened: the sub-researchers running, well before the end.
    const running = seen.find((e) => e.running > 0)!;
    expect(running).toBeDefined();
    expect(seen.at(-1)!.at - running.at).toBeGreaterThan(1500);
  });

  it("runs the sub-researchers in parallel, never more than the bound, and takes the owner's edits", async () => {
    const t = await start({
      script: scripted((x) => (x.startsWith(TURN_MARK.subagent) ? slowNotes() : undefined)),
    });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const subQuestions = Array.from({ length: 6 }, (_, i) => ({
      question: `증가율 측면 ${i + 1}`,
      scope: "files",
    }));
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, { subQuestions });
    expect(ok.statusCode, ok.body).toBe(200);
    const plan = ResearchJob.parse(ok.json()).plan!;
    // Edits replace the plan; no attachment → the web only, whatever the card said.
    expect(plan.subQuestions.map((q) => [q.id, q.scope])).toEqual(
      subQuestions.map((_, i) => [`q${i + 1}`, "web"]),
    );
    await statusIs(t.app, job.id, "done");
    const subs = t.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent));
    // Each rests on one page only: each is researched once more (#234), within the same bound.
    expect(subs.filter((x) => !x.includes(RETRY_MARK))).toHaveLength(6);
    expect(subs.filter((x) => x.includes(RETRY_MARK))).toHaveLength(6);
    expect(t.counting.max).toBe(3);
  });

  it("stops a sub-researcher at its tool-call limit and keeps the notes it wrote", async () => {
    const [, B] = FIXTURE_PAGES as [{ url: string }, { url: string }];
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? [
            { call: "web_fetch", input: { url: A.url } },
            {
              textRefs: `NOTE ${JSON.stringify({ claim: "메모리", sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\n`,
            },
            { call: "web_fetch", input: { url: B.url } },
            { call: "web_fetch", input: { url: A.url } },
            { call: "web_fetch", input: { url: B.url } },
            { text: "DONE" },
          ]
        : undefined,
    );
    // Two calls each: the third one stops the sub-researcher (its token revoked at once, #173's rule).
    const t = await start({ script, limits: { subagentToolCalls: 2 } });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const view = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(view.questions.map((q) => [q.status, q.notes])).toEqual([
      ["capped", 1],
      ["capped", 1],
    ]);
  });

  it("asks one clarifying question at most, and cancels at the card", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t, "모호한 질문이에요");
    const c = await statusIs(t.app, job.id, "clarifying");
    expect(c.clarifyQuestion).toContain("기간");
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/clarify`, {
      answer: "2026년 10월",
    });
    expect(r.statusCode, r.body).toBe(200);
    await statusIs(t.app, job.id, "awaiting_approval");
    expect(t.fake.turnLog.at(-1)!.input).toContain("사용자의 답: 2026년 10월");
    const x = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/cancel`);
    expect(ResearchJob.parse(x.json()).status).toBe("cancelled");
    // Too late now.
    const again = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: "research_state" });
    expect(t.app.notifications!.list(t.f.users.owner.id).items).toHaveLength(0);
    expectNoReport(t, conversationId, job.messageId);
  });

  it("researches attached files with file_cite (decision 5)", async () => {
    const dataDir = path.join(tmp(), "data");
    const LINE = "2026년 3분기 매출은 1,234억 원으로 전년보다 12% 늘었다.";
    const script = scripted((x) => {
      if (x.startsWith(TURN_MARK.plan))
        return [
          {
            text: JSON.stringify({
              title: "첨부 자료 조사",
              estimateMinutes: 3,
              subQuestions: [
                { question: "첨부 자료의 매출", scope: "files" },
                { question: "첨부 자료의 증가율", scope: "files" },
              ],
            }),
          },
        ];
      // The lead asks for a web gap: the server keeps it within the approved sources (files only).
      if (x.startsWith(TURN_MARK.reflect))
        return [{ text: '{"gaps":[{"question":"웹에서 업계 매출 전망","scope":"web"}]}' }];
      if (x.startsWith(TURN_MARK.subagent)) {
        const fileId = /\(fileId: ([^)]+)\)/.exec(x)![1]!;
        return [
          { call: "file_read", input: { fileId } },
          { text: `NOTE ${JSON.stringify({ claim: "매출이 늘었다", fileId, quote: LINE })}\nDONE` },
        ];
      }
      return undefined;
    });
    const t = await start({ script, dataDir });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const up = await t.app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/files`,
      headers: {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        cookie: t.f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent("실적.txt"),
        "x-upload-id": crypto.randomUUID(),
      },
      payload: Buffer.from(`실적 메모\n${LINE}\n`),
    });
    expect(up.statusCode, up.body).toBe(201);
    const fileId = (up.json() as { id: string }).id;
    await t.app.fileExtracts!.idle();
    const { job } = await begin(t, "첨부한 실적 메모를 조사해 줘", { fileIds: [fileId] }, c.id);
    expect(job.files).toBe(1);
    await statusIs(t.app, job.id, "awaiting_approval");
    expect(t.fake.turnLog.at(-1)!.input).toContain(`(fileId: ${fileId})`);
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done", "failed");
    expect(done.status).toBe("done");
    expect(t.fake.contexts.at(-1)!.tools).toEqual(["cite", "file_cite"]);
    // A files-only plan never searches the web — the gap question too was kept to the files.
    expect(t.fake.contexts.flatMap((c) => c.tools).filter((x) => x.startsWith("web_"))).toEqual([]);
    expect(sourcesOf(t.db, c.id)).toBe(0);
    const v = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${done.id}`)).json());
    expect(v.questions.map((q) => [q.round, q.scope])).toEqual([
      [0, "files"],
      [0, "files"],
      [1, "files"],
    ]);
    const content = t.app.artifacts!.version(JSON.parse(done.result!).artifactId, 1)!.content;
    // The fake writer cites file notes with file_cite: the report lists the file with its passage.
    // The verified place of the passage (the check's own locator, not a page the model named).
    expect(content).toMatch(/📎 `실적\.txt`\n {3}- `[^`\n]+` — `/);
    expect(content).toContain("1,234억");
  });
});

/** The report of a job approved and left to its end, and its public link's address (#386). */
async function reportOf(t: Awaited<ReturnType<typeof start>>, job: { id: string }) {
  await statusIs(t.app, job.id, "awaiting_approval");
  await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
  const done = await statusIs(t.app, job.id, "done", "failed");
  expect([done.status, done.errorCode]).toEqual(["done", null]);
  const { artifactId: id } = JSON.parse(done.result!) as { artifactId: string };
  const made = await t.api(t.f.cookies.owner, "POST", `/api/artifacts/${id}/public-links`, {
    version: 1,
    expiresInDays: 7,
  });
  expect(made.statusCode, made.body).toBe(201);
  const { title, content } = t.app.artifacts!.version(id, 1)!;
  return { id, open: (made.json() as { path: string }).path, title, content };
}
/** The notes as the writer got them, and a `cite` or `file_cite` of each. */
const notesOf = (turn: string) =>
  [...turn.matchAll(/^\{"note"[^\n]*\}$/gm)].map(
    (m) => JSON.parse(m[0]) as { sourceId?: string; fileId?: string; page?: number; quote: string },
  );
const citeOf = ({ sourceId, fileId, page, quote: snippet }: ReturnType<typeof notesOf>[number]): FakeStep =>
  sourceId
    ? { call: "cite", input: { sourceId, snippet } }
    : { call: "file_cite", input: { fileId, snippet, ...(page === undefined ? {} : { page }) } };
const planOf = (title: string, questions: [question: string, scope: string][]): FakeStep[] => [
  {
    text: JSON.stringify({
      title,
      estimateMinutes: 3,
      subQuestions: questions.map(([question, scope]) => ({ question, scope })),
    }),
  },
];

/**
 * Text from outside through a whole job (#386 C6): each of the 8 kinds in each place a job takes it from, one job a
 * case and everything else in it plain, so a failure names its place. What the page shows is compared as it is, place
 * by place (`shownOf`) — the text as it was written, but for what the job's stores change in it (`stored`).
 * `report-frame.test.ts` has the same kinds and places on `renderReport`, unchanged by any store — and there only: a
 * report's title with a line break (no artifact is stored under one).
 */
describe("깊이 조사: outside text in a job's report stays text (#386 C6)", () => {
  const ADDRESS = "https://fixture.agentlee.test/c6?q=";
  /** `HOSTILE` in an address, in its order, as the URL parser writes it: what is stored. */
  const ENCODED = [
    "%3Cscript%3Ewindow.pwned=1%3C/script%3E",
    "%22%3E%3Cimg%20src=x%20onerror=window.pwned=1%3E",
    "%3C/a%3E%3Ca%20href=%22javascript:window.pwned=1%22%3Ex",
    "%3Cstyle%3Ebody{display:none}%3C/style%3E",
    "%3C!--%20%EC%A3%BC%EC%84%9D",
    "&lt;b&gt;%20&amp;%20&#x41;",
    "a%20``%20b%20```%20c%20`",
    "%EC%A4%84%EB%B0%94%EA%BF%88%E2%80%A8%EB%81%9D",
  ];
  /** The stored addresses Markdown would read differently: shown as code, not linked. */
  const UNLINKED = [3, 5, 6];
  const quoteOf = (x: string) => `앞 문장이에요 ${x} 뒤 문장이에요`;
  const PLAIN = {
    title: "보고서 제목",
    name: "페이지 제목",
    site: "사이트",
    address: `${ADDRESS}1`,
    quote: quoteOf("구절"),
    /** A file's name without its extension: the source is that file then, not the page. */
    file: "",
    sheet: "시트",
    question: "답 없는 질문",
    words: "작성자의",
  };
  type Case = typeof PLAIN;
  /** `x`, or `line` for the kind with a line break and U+2028 (the last). */
  const lined = (x: string, line: string) => (x === HOSTILE.at(-1) ? line : x);
  /** A place, `x` put there, and what the job's stores make of it where they change it. */
  const PLACES: [
    string,
    (x: string) => Partial<Case>,
    stored?: (x: string, kind: number) => Partial<Case>,
  ][] = [
    ["the report's title", (x) => ({ title: lined(x, "줄 바꿈\u2028끝") })],
    // A source's title and site, and a passage as cited: white space as one space, U+2028 too.
    ["a page's title", (x) => ({ name: x }), (x) => ({ name: lined(x, "줄 바꿈 끝") })],
    ["a page's site", (x) => ({ site: x }), (x) => ({ site: lined(x, "줄 바꿈 끝") })],
    ["a page's address", (x) => ({ address: ADDRESS + x }), (_, k) => ({ address: ADDRESS + ENCODED[k]! })],
    ["a page's passage", (x) => ({ quote: quoteOf(x) }), (x) => ({ quote: quoteOf(lined(x, "줄 바꿈 끝")) })],
    // A file's name: what is after its last slash, without control characters.
    ["a file's name", (x) => ({ file: x }), (x) => ({ file: lined(x, "줄바꿈\u2028끝").split("/").at(-1)! })],
    // A line break is one space on the page (`oneLine`), U+2028 stays.
    [
      "a file's sheet",
      (x) => ({ file: "자료", sheet: x }),
      (x) => ({ file: "자료", sheet: lined(x, "줄 바꿈\u2028끝") }),
    ],
    [
      "a file's passage",
      (x) => ({ file: "자료", quote: quoteOf(x) }),
      (x) => ({ file: "자료", quote: quoteOf(lined(x, "줄 바꿈 끝")) }),
    ],
    [
      "a question without an answer",
      (x) => ({ question: x }),
      (x) => ({ question: lined(x, "줄 바꿈\u2028끝") }),
    ],
  ];
  /** The page of a report with one source, everything in its place. */
  const pageOf = (c: Case, linked = true): ReturnType<typeof shownOf> => ({
    title: [c.title],
    body: ["요약", `${c.words} 글이에요[1].`],
    sources: [
      c.file
        ? { link: undefined, head: [`${c.file}.xlsx`], passages: [[`${c.sheet} · A1`, c.quote]] }
        : {
            link: linked ? c.address : undefined,
            head: [c.name, c.site, ...(linked ? [] : [c.address])],
            passages: [[c.quote]],
          },
    ],
    unanswered: [c.question],
  });

  /** An app whose jobs each take their outside text from the case given: the report's page, inert wherever it is sent. */
  async function jobs() {
    let now = PLAIN;
    const pages: FixturePage[] = [];
    const script = scripted((turn) => {
      if (turn.startsWith(TURN_MARK.plan))
        return planOf(now.title, [
          ["근거의 자리", now.file ? "files" : "web"],
          [now.question, "web"],
        ]);
      if (turn.startsWith(TURN_MARK.subagent)) {
        if (turn.includes(RETRY_MARK) || !turn.includes("근거의 자리")) return [{ text: "DONE" }];
        // A NOTE is one line: U+2028 as JSON's escape of it.
        const json = (v: object) => JSON.stringify(v).replaceAll("\u2028", "\\u2028");
        const note = (from: object) => `NOTE ${json({ claim: "근거", quote: now.quote, ...from })}\nDONE`;
        const fileId = /\(fileId: ([^)]+)\)/.exec(turn)?.[1];
        return fileId
          ? [{ call: "file_read", input: { fileId } }, { text: note({ fileId }) }]
          : [
              // The address as it was written: the tool's own input.
              { call: "web_fetch", input: { url: now.address } },
              { textRefs: note({ sourceId: "{{$0.sourceId}}" }) },
            ];
      }
      if (turn.startsWith(TURN_MARK.writer))
        return [...notesOf(turn).map(citeOf), { text: `## 요약\n\n${now.words} 글이에요[1].` }];
      return undefined;
    });
    const t = await start({ script, pages, dataDir: path.join(tmp(), "data"), publicLinks: true });
    const get = async (url: string) => {
      const r = await t.api(t.f.cookies.owner, "GET", url);
      expect(r.statusCode, url).toBe(200);
      return r.body;
    };
    const upload = async (conversationId: string) => {
      const up = await t.app.inject({
        method: "POST",
        url: `/api/conversations/${conversationId}/files`,
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          [CSRF_HEADER]: "1",
          cookie: t.f.cookies.owner,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(`${now.file}.xlsx`),
          "x-upload-id": crypto.randomUUID(),
        },
        payload: xlsxOf([[now.sheet, [[now.quote]]]]),
      });
      expect(up.statusCode, up.body).toBe(201);
      await t.app.fileExtracts!.idle();
      return (up.json() as { id: string }).id;
    };
    /** `put` through a job whose page is fetched at `stored.address`: what is stored of it, and what its page shows. */
    return async (put: Case, stored: Case, at: string) => {
      now = put;
      pages.splice(0, 1, { url: stored.address, title: put.name, site: put.site, text: put.quote });
      const c = t.app.conversations!.create(t.f.users.owner.id).id;
      const fileIds = put.file ? [await upload(c)] : [];
      const { job } = await begin(t, "사례를 조사해 줘", { fileIds }, c);
      const { id, open, title, content } = await reportOf(t, job);
      const page = await get(`/a/${id}/v/1/download?format=html`);
      expect(page, at).toBe(serveVersion("markdown", title, content, { report: true })!.body);
      expectInert(page, { title, content, escapeBridge: false, at: `${at}, the HTML file` });
      const visitor = await get(`${open}/raw`);
      expectInert(visitor, { title, content, escapeBridge: false, at: `${at}, the public page` });
      const app = await get(`/a/${id}/v/1/raw`);
      expectInert(app, { title, content, escapeBridge: true, at: `${at}, the app's` });
      const shown = shownOf(page);
      expect([shownOf(visitor), shownOf(app)], at).toEqual([shown, shown]);
      const source = t.db.$client
        .prepare("select title, site, url, final_url from sources where conversation_id = ?")
        .get(c);
      return { shown, source };
    };
  }

  it.each(PLACES)("%s", { timeout: 20_000 }, async (place, make, change = make) => {
    const run = await jobs();
    for (const [kind, x] of HOSTILE.entries()) {
      const at = `${place}: ${x}`;
      const stored = { ...PLAIN, ...change(x, kind) };
      const { shown, source } = await run({ ...PLAIN, ...make(x) }, stored, at);
      expect(shown, at).toEqual(pageOf(stored, place !== "a page's address" || !UNLINKED.includes(kind)));
      const { name: title, site, address: url } = stored;
      expect(source, at).toEqual(stored.file ? undefined : { title, site, url, final_url: url });
    }
  });

  it("the writer's words", { timeout: 20_000 }, async () => {
    // As the report's own rules leave them: a character reference is what it stands for, and a line or a sentence
    // without a citation goes (`!` ends one).
    const changed: Record<number, string> = { 4: "-- 주석", 5: "안의 <b> & A", 7: "바꿈\u2028끝" };
    const run = await jobs();
    for (const [kind, x] of HOSTILE.entries()) {
      const put = { ...PLAIN, words: `안의 ${x}` };
      const stored = { ...PLAIN, words: changed[kind] ?? put.words };
      const { shown } = await run(put, stored, `the writer's words: ${x}`);
      expect(shown, x).toEqual(pageOf(stored));
    }
  });
});

describe("깊이 조사: a job's report as a real PDF (#386 C10 · C17)", () => {
  const browser = findBrowser();
  /** The product's renderer and limits (20 s a document), what it was given, and no way out to the network. */
  const realRenderer = () => {
    const given: RenderJob[] = [];
    const failed: string[] = [];
    const r = new Renderer({
      browser,
      launcher: process.platform === "darwin" ? sandboxedLauncher : unsandboxedLauncher,
      egress: { lookup: async () => [] },
      limits: { timeoutMs: RENDER_LIMITS.timeoutMs, sampleTimeoutMs: 15_000 },
    });
    closers.push(() => r.close());
    const render = async (job: RenderJob) => {
      given.push(job);
      const out = await r.render(job);
      if (!out.ok) failed.push(out.code);
      return out;
    };
    return { renderer: { render }, given, failed };
  };
  /** The report's PDF, the owner's and the public link's: both real, both of the page its HTML file is. */
  const expectPdfs = async (
    t: Awaited<ReturnType<typeof start>>,
    { id, open }: { id: string; open: string },
    { given, failed }: ReturnType<typeof realRenderer>,
  ) => {
    const { cookies } = t.f;
    const page = (await t.api(cookies.owner, "GET", `/a/${id}/v/1/download?format=html`)).body;
    expect(page).toContain('<article class="md report">');
    for (const url of [`/a/${id}/v/1/pdf`, `${open}/download?format=pdf`]) {
      const pdf = await t.api(cookies.owner, "GET", url);
      expect([pdf.statusCode, failed], url).toEqual([200, []]);
      expect(pdf.rawPayload.subarray(0, 5).toString("latin1"), url).toBe("%PDF-");
    }
    expect(given.map((j) => j.doc.body)).toEqual([page, page]);
  };

  it.skipIf(!browser)(
    "the usual report: the owner's and the public link's",
    { tags: ["browser"], timeout: 120_000 },
    async () => {
      const real = realRenderer();
      const t = await start({ renderer: real.renderer, publicLinks: true });
      const { job } = await begin(t);
      await expectPdfs(t, await reportOf(t, job), real);
    },
  );

  it.skipIf(!browser)(
    "the largest: six questions, 45 notes and sources at their bounds, 30,000 characters by the writer",
    { tags: ["browser"], timeout: 180_000 },
    async () => {
      const hangul = (word: string, n: number, k: number) =>
        `${word}${String(k).padStart(2, "0")}`.padEnd(n, "가");
      const pages = Array.from({ length: 45 }, (_, k) => ({
        url: `https://example.org/${k}-${"abcdefghijklmn/&".repeat(140)}`.slice(0, 2048),
        title: hangul("제목", 300, k),
        site: "a".repeat(120),
        text: hangul("구절", 500, k),
      }));
      const questions = Array.from({ length: 6 }, (_, k) => hangul("질문", 300, k));
      const sentences = Array.from(
        { length: 100 },
        (_, k) => `${"글".repeat(295)} 문장이에요[${(k % 45) + 1}].`,
      );
      const script = scripted((turn) => {
        if (turn.startsWith(TURN_MARK.plan))
          return planOf(
            "보".repeat(120),
            questions.map((q) => [q, "web"]),
          );
        if (turn.startsWith(TURN_MARK.subagent)) {
          const q = questions.findIndex((x) => turn.includes(x));
          const mine = pages.filter((_, k) => k % 6 === q);
          const notes = mine.map(
            (p, k) =>
              `NOTE ${JSON.stringify({ claim: `${q}-${k}`, sourceId: `{{$${k}.sourceId}}`, quote: p.text })}\n`,
          );
          return [
            ...mine.map((p) => ({ call: "web_fetch", input: { url: p.url } })),
            { textRefs: `${notes.join("")}DONE` },
          ];
        }
        if (turn.startsWith(TURN_MARK.writer))
          return [...notesOf(turn).map(citeOf), { text: `## 요약\n\n${sentences.join("\n\n")}` }];
        return undefined;
      });
      const real = realRenderer();
      const t = await start({ script, pages, renderer: real.renderer, publicLinks: true });
      const { job } = await begin(t);
      const report = await reportOf(t, job);
      expect(JSON.parse(t.app.research!.get(job.id)!.result!)).toMatchObject({
        citations: 45,
        removed: 0,
        timedOut: false,
        fallback: false,
      });
      expect(Buffer.byteLength(report.content)).toBeLessThanOrEqual(ARTIFACT_LIMITS.contentBytes);
      const body = report.content.slice(0, report.content.lastIndexOf("## 출처"));
      expect(body.match(/[글문장이에요]/g)!.length).toBeGreaterThanOrEqual(30_000);
      for (const p of pages) expect(report.content).toContain(p.url);
      await expectPdfs(t, report, real);
    },
  );
});

describe("깊이 조사: the 30-minute cap, stop and restart", () => {
  it("stops research at its budget and writes up what was verified (forced wrap-up, fake clock)", async () => {
    const clock = new ManualClock();
    // Sub-researchers write their note, then keep going until they are stopped.
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) ? [...slowNotes().slice(1), { gate: "never" }] : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "two running sub-researchers");
    // Their notes are written (the fake's steps before the gate take a moment).
    await new Promise((r) => setTimeout(r, 300));
    expect(t.app.research!.get(job.id)!.deadlineAt).toBe(clock.now() + 30 * MIN);
    // Twenty minutes on: the research budget is over — the sub-researchers are stopped, the writer starts.
    clock.advance(20 * MIN);
    const done = await statusIs(t.app, job.id, "done");
    const result = JSON.parse(done.result!) as { timedOut: boolean; fallback: boolean };
    expect(result).toMatchObject({ timedOut: true, fallback: false });
    const view = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(view.questions.map((q) => q.status)).toEqual(["capped", "capped"]);
    const content = t.app.artifacts!.version(view.result!.artifactId, 1)!.content;
    expect(content).toContain("30분 시간 상한에 걸려 일부만 조사했어요");
    expect(t.fake.closed).toBe(t.fake.opened);
  });

  it("never passes the cap: a writer that does not finish is cut, the verified passages are the report", async () => {
    const clock = new ManualClock();
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.writer)
        ? [{ text: "## 요약\n\n쓰는 중" }, { gate: "never" }]
        : x.startsWith(TURN_MARK.subagent)
          ? slowNotes()
          : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const approvedAt = clock.now();
    await statusIs(t.app, job.id, "writing");
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    // The writer's own limit (8 minutes) ends it before the cap; the job is done within 30 minutes of approval.
    clock.advance(8 * MIN);
    const done = await statusIs(t.app, job.id, "done");
    expect(done.endedAt! - approvedAt).toBeLessThanOrEqual(30 * MIN);
    const result = JSON.parse(done.result!) as { timedOut: boolean; fallback: boolean; removed: number };
    expect(result).toMatchObject({ timedOut: true, fallback: true });
    const content = t.app.artifacts!.version(JSON.parse(done.result!).artifactId, 1)!.content;
    // The fallback lists the verified passages as written (as code: nothing in them read as Markdown).
    expect(content).toContain(`\`${RESEARCH_FIXTURE.memory}\``);
    expect(content).not.toMatch(/[\u2060\u200B-\u200D\uFEFF]/);
    expect(content).toContain("확인된 원문 구절을 하위 질문별로 그대로 정리했어요");
    expect(content).not.toContain("쓰는 중");
    // C4 (#242): no 요약 section in the fallback — the card's message is its first line alone: one text part (no
    // preview, no notice) between the card and the report.
    const card = t.app.conversations!.messageById(done.messageId)!.parts as MessagePart[];
    expect(card.map((p) => p.type)).toEqual(["research", "text", "artifact_ref"]);
    expect(card[1]).not.toHaveProperty("plain");
    expect((card[1] as { text: string }).text).toMatch(/^\*\*깊이 조사 보고서\*\*를 만들었어요 — [^\n]+$/);
  });

  it("stopped while the report is written: no report, no card of one (#386 C16)", async () => {
    const script = scripted((x) => (x.startsWith(TURN_MARK.writer) ? [{ gate: "never" }] : undefined));
    const t = await start({ script });
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer's step");
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`);
    expect(ResearchJob.parse(r.json()).status).toBe("stopped");
    await t.app.research!.idle();
    expect(t.app.research!.get(job.id)!.status).toBe("stopped");
    expectNoReport(t, conversationId, job.messageId);
  });

  it("stops at the owner's 중지: every step ends, research_failed says so", async () => {
    const script = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ gate: "never" }] : undefined));
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "two running sub-researchers");
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`);
    expect(ResearchJob.parse(r.json()).status).toBe("stopped");
    await until(() => t.counting.active === 0, "the sub-researchers to stop");
    await t.app.research!.idle();
    expect(t.app.research!.get(job.id)!.status).toBe("stopped");
    expect(t.fake.closed).toBe(t.fake.opened);
    const inbox = t.app.notifications!.list(t.f.users.owner.id).items;
    expect(inbox.map((n) => [n.kind, n.body])).toEqual([
      ["research_failed", "깊이 조사를 마치지 못했어요: 10월 반도체 수출 조사 — 중지했어요"],
    ]);
  });

  it("resumes after a restart from its checkpoint: a finished sub-question is not asked again", async () => {
    const db = createTestDb();
    const holdSecond = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes("배경") ? [{ gate: "restart-hold" }] : undefined,
    );
    const t1 = await start({ db, script: holdSecond });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t1.app.research!.get(job.id)!.state.includes('"status":"done"'),
      "the first sub-question",
    );
    await t1.app.close();
    expect(t1.app.research!.get(job.id)!.status).toBe("researching");

    const t2 = await start({ db, family: false });
    const done = await statusIs(t2.app, job.id, "done");
    const asked = t2.counting.turns.filter(
      (x) => x.startsWith(TURN_MARK.subagent) && !x.includes(RETRY_MARK),
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("수출 증가의 배경");
    expect(JSON.parse(done.result!)).toMatchObject({ timedOut: false });
  });

  it("asks for the outline once per job: a restart while writing uses the checkpoint's (#233)", async () => {
    const db = createTestDb();
    const holdWriter = scripted((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "outline-restart-hold" }] : undefined,
    );
    const t1 = await start({ db, script: holdWriter });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    // Kept keyless (review 17): the stored rows' masking never meets an object key.
    expect(t1.app.research!.get(job.id)!.state).toContain('"outline":[["요약"');
    await t1.app.close();
    expect(t1.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(1);

    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(0);
    const writer = t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).toContain('{"heading":"요약"');
  });

  it("masks a checkpoint's outline with the secrets known now when it resumes (#233 review 16)", async () => {
    const db = createTestDb();
    const token = `resume-${crypto.randomBytes(12).toString("base64url")}`;
    const ids = (x: string) => [...x.matchAll(/^\{"note":"([^"]+)"/gm)].map((m) => m[1]);
    const first = scripted((x) =>
      x.startsWith(TURN_MARK.writer)
        ? [{ gate: "outline-mask-hold" }]
        : x.startsWith(TURN_MARK.outline)
          ? [
              {
                text: JSON.stringify({
                  sections: [
                    { heading: `요약 ${token}`, notes: ids(x) },
                    { heading: "시사점", notes: ids(x) },
                  ],
                }),
              },
            ]
          : undefined,
    );
    const t1 = await start({ db, script: first });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    await t1.app.close();
    // Registered while the server was down: the checkpoint still holds it, the resumed writer never sees it.
    expect(t1.app.research!.get(job.id)!.state).toContain(token);
    knownSecrets.add(token);
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    const writer = t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).toContain('{"heading":"요약 [숨김]"');
    expect(writer).not.toContain(token);
  });

  it("masks outline fields one by one: a secret like `sections…` never breaks the outline (#233 review 16)", async () => {
    knownSecrets.add("sections-testfixture");
    const t = await start();
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done", "failed");
    expect(done.status).toBe("done");
    expect(t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))).toContain('{"heading":"요약"');
  });

  it("keeps the outline across a restart with a `sections…` secret registered (#233 review 17)", async () => {
    knownSecrets.add("sections-testfixture");
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "outline-keys-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    await t1.app.close();
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(0);
    const writer = t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).toContain('{"heading":"요약"');
    expect(writer).toContain('{"heading":"시사점"');
  });

  it("asks again when the stored outline cannot be read (#233 review 17)", async () => {
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "outline-shape-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    await t1.app.close();
    // A masked key (as an older checkpoint's shape would be): not readable.
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const st = JSON.parse(row.state) as Record<string, unknown>;
    st.outline = { "[숨김]": [] };
    db.$client.prepare("update research_jobs set state = ? where id = ?").run(JSON.stringify(st), job.id);
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(1);
    expect(t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))).toContain('{"heading":"요약"');
  });

  it("masks the question and the notes with the secrets known now in both turns after a restart (#233 review 17)", async () => {
    const db = createTestDb();
    const token = `note-${crypto.randomBytes(12).toString("base64url")}`;
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.outline)
        ? [{ gate: "mask-turns-hold" }]
        : x.startsWith(TURN_MARK.subagent)
          ? [
              { call: "web_fetch", input: { url: A.url } },
              {
                textRefs: `NOTE ${JSON.stringify({ claim: `메모리 ${token}`, sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\nDONE`,
              },
            ]
          : undefined,
    );
    const t1 = await start({ db, script });
    const { job } = await begin(t1, `10월 반도체 수출을 깊이 조사해 줘 ${token}`);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.outline)), "the outline");
    await t1.app.close();
    expect(t1.app.research!.get(job.id)!.state).toContain(token);
    knownSecrets.add(token);
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    const turns = t2.counting.turns.filter(
      (x) => x.startsWith(TURN_MARK.outline) || x.startsWith(TURN_MARK.writer),
    );
    expect(turns).toHaveLength(2);
    for (const x of turns) expect(x).not.toContain(token);
    expect(turns[1]).toContain("메모리 [숨김]");
  });

  it("masks the writer's turn with a secret registered while the outline step runs (#233 review 18)", async () => {
    const token = `during-${crypto.randomBytes(12).toString("base64url")}`;
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.outline)
        ? [{ gate: "outline-during-hold" }, ...(researchSteps(x) ?? [])]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t, `10월 반도체 수출을 깊이 조사해 줘 ${token}`);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.outline)), "the outline");
    knownSecrets.add(token);
    releaseGate("outline-during-hold");
    await statusIs(t.app, job.id, "done");
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).not.toContain(token);
    expect(writer).toContain("[숨김]");
  });

  for (const [what, value] of [
    ["an empty outline", []],
    [
      "an outline whose notes are not this job's",
      [
        ["요약", "", "", ["zz-1"]],
        ["시사점", "", "", ["zz-2"]],
      ],
    ],
  ] as const)
    it(`asks again when the stored outline no longer fits: ${what} (#233 review 18)`, async () => {
      const db = createTestDb();
      const hold = scripted((x) =>
        x.startsWith(TURN_MARK.writer) ? [{ gate: `outline-fit-hold-${what}` }] : undefined,
      );
      const t1 = await start({ db, script: hold });
      const { job } = await begin(t1);
      await statusIs(t1.app, job.id, "awaiting_approval");
      await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
      await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
      await t1.app.close();
      const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
        state: string;
      };
      const st = JSON.parse(row.state) as Record<string, unknown>;
      st.outline = value;
      db.$client.prepare("update research_jobs set state = ? where id = ?").run(JSON.stringify(st), job.id);
      const t2 = await start({ db, family: false });
      await statusIs(t2.app, job.id, "done");
      expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(1);
      expect(t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))).toContain('{"heading":"요약"');
    });

  it("asks no outline again when the checkpoint says it gave none (#233 review 18)", async () => {
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "outline-null-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    await t1.app.close();
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const st = JSON.parse(row.state) as Record<string, unknown>;
    st.outline = null;
    db.$client.prepare("update research_jobs set state = ? where id = ?").run(JSON.stringify(st), job.id);
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(0);
    expect(t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))).not.toContain("개요 (");
  });

  it("builds each turn when it is sent: a secret registered while the session starts never reaches it (#233 review 19)", async () => {
    const token = `starting-${crypto.randomBytes(12).toString("base64url")}`;
    const t = await start();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let waiting = 0;
    // The writer's and the outline's sessions are slow to start.
    t.counting.beforeStart = async (ctx) => {
      if (/보고서 작성자|보고서의 \*\*개요\*\*|개요\*\*만/.test(ctx.systemPrompt)) {
        waiting++;
        await held;
      }
    };
    const { job } = await begin(t, `10월 반도체 수출을 깊이 조사해 줘 ${token}`);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => waiting > 0, "a session starting");
    knownSecrets.add(token);
    release();
    await statusIs(t.app, job.id, "done");
    const turns = t.counting.turns.filter(
      (x) => x.startsWith(TURN_MARK.outline) || x.startsWith(TURN_MARK.writer),
    );
    expect(turns).toHaveLength(2);
    for (const x of turns) expect(x).not.toContain(token);
  });

  it("builds the writer's turn when it is sent: a secret registered while only its session starts is masked (#233 review 20)", async () => {
    const token = `writer-start-${crypto.randomBytes(12).toString("base64url")}`;
    const t = await start();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let waiting = false;
    // Only the writer's session is slow to start — the outline's turn has been sent already.
    t.counting.beforeStart = async (ctx) => {
      if (/보고서 작성자/.test(ctx.systemPrompt)) {
        waiting = true;
        await held;
      }
    };
    const { job } = await begin(t, `10월 반도체 수출을 깊이 조사해 줘 ${token}`);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => waiting, "the writer's session starting");
    // The outline was asked before the secret was known: its turn has the token (so this is the writer's own case).
    expect(t.counting.turns.find((x) => x.startsWith(TURN_MARK.outline))).toContain(token);
    knownSecrets.add(token);
    release();
    await statusIs(t.app, job.id, "done");
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).not.toContain(token);
    expect(writer).toContain("[숨김]");
  });

  it("gives the writer the outline through the known secrets, as the checkpoint stores it (#233 review 15)", async () => {
    const secret = `outline-${crypto.randomBytes(12).toString("base64url")}`;
    knownSecrets.add(secret);
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.outline)
        ? [
            {
              textRefs: JSON.stringify({
                sections: [
                  {
                    heading: `요약 ${secret}`,
                    notes: [...x.matchAll(/^\{"note":"([^"]+)"/gm)].map((m) => m[1]),
                  },
                  { heading: "시사점", notes: [...x.matchAll(/^\{"note":"([^"]+)"/gm)].map((m) => m[1]) },
                ],
              }),
            },
          ]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).toContain('{"heading":"요약 [숨김]"');
    expect(writer).not.toContain(secret);
    expect(t.app.research!.get(job.id)!.state).not.toContain(secret);
  });

  it("goes on to the writer when the outline's checkpoint is not saved, and finishes (#233 review 15)", async () => {
    const t = await start();
    const store = (t.app.research as unknown as { deps: { store: { update: (...a: unknown[]) => boolean } } })
      .deps.store;
    // One write fails: the outline's checkpoint (the database busy for a moment).
    const update = store.update.bind(store);
    let failed = 0;
    store.update = (...a: unknown[]) => {
      const patch = a[1] as { state?: { outline?: unknown } };
      if (!failed && patch.state?.outline !== undefined) {
        failed++;
        throw new Error("database busy");
      }
      return update(...a);
    };
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done");
    expect(failed).toBe(1);
    expect(t.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(1);
    const writer = t.counting.turns.filter((x) => x.startsWith(TURN_MARK.writer));
    expect(writer).toHaveLength(1);
    expect(writer[0]).toContain('{"heading":"요약"');
    expect(JSON.parse(done.result!)).toMatchObject({ fallback: false, citations: 2 });
  });

  it("past its deadline after a restart, the job is written up from what was verified", async () => {
    const db = createTestDb();
    const clock = new ManualClock();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes("배경") ? [{ gate: "late-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold, clock });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t1.app.research!.get(job.id)!.state.includes('"status":"done"'),
      "the first sub-question",
    );
    await t1.app.close();
    // The server was down for 40 minutes.
    clock.advance(40 * MIN);
    const t2 = await start({ db, family: false, clock });
    const done = await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns).toHaveLength(0);
    expect(JSON.parse(done.result!)).toMatchObject({ timedOut: true, fallback: true });
  });
});

describe("깊이 조사: notifications, Codex conversations and permissions", () => {
  it("keeps the push for after quiet hours, and honours the per-kind switches", async () => {
    const noon = Date.UTC(2026, 10, 19, 3, 0, 0); // 12:00 in Seoul
    const t = await start({ notificationsNow: () => noon });
    const quiet = await t.api(t.f.cookies.owner, "PUT", "/api/notifications/prefs", {
      quietStart: "11:00",
      quietEnd: "13:00",
      timeZone: "Asia/Seoul",
    });
    expect(quiet.statusCode, quiet.body).toBe(200);
    const one = await begin(t);
    await statusIs(t.app, one.job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${one.job.id}/approve`, {});
    await statusIs(t.app, one.job.id, "done");
    const held = t.db.$client
      .prepare("select kind, push_state as s from notifications where user_id = ?")
      .all(t.f.users.owner.id);
    expect(held).toEqual([{ kind: "research_done", s: "held" }]);
    // 완료 off: nothing for the next job (실패 still on).
    const off = await t.api(t.f.cookies.owner, "PUT", "/api/notifications/prefs", { researchDone: false });
    expect(off.json()).toMatchObject({ researchDone: false, researchFailed: true });
    const two = await begin(t);
    await statusIs(t.app, two.job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${two.job.id}/approve`, {});
    await statusIs(t.app, two.job.id, "done");
    expect(t.app.notifications!.list(t.f.users.owner.id).items).toHaveLength(1);
  });

  it("composes the notifications from a title line only", () => {
    const done = compose({ kind: "research_done", topic: "x".repeat(200), url: "/c/1#m-2" });
    expect(done.body).toBe(`깊이 조사가 끝났어요: ${"x".repeat(29)}…`);
    const failed = compose({
      kind: "research_failed",
      topic: "주제\n둘째 줄",
      reason: "중지했어요",
      url: "//evil",
    });
    expect(failed).toMatchObject({
      body: "깊이 조사를 마치지 못했어요: 주제 둘째 줄 — 중지했어요",
      url: "/",
    });
  });

  it("is for Claude conversations only (a Codex conversation is refused)", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    t.app.conversations!.setSettings(c.id, {
      runtime: "codex",
      model: "fake-large",
      effort: null,
      useShared: false,
    });
    const r = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c.id}/research`, {
      text: "조사해 줘",
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "research_claude_only" });
    expect(t.app.conversations!.messages(c.id, { limit: 10 })).toHaveLength(0);
  });

  it("is for youth accounts too (the Claude backend), one job at a time per user, no quota", async () => {
    const t = await start({
      script: scripted((x) => (x.startsWith(TURN_MARK.plan) ? [{ gate: "plan-hold" }] : undefined)),
    });
    t.app.users!.setYouth(t.f.users.owner.id, true);
    const { job } = await begin(t);
    const second = t.app.conversations!.create(t.f.users.owner.id);
    const busy = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${second.id}/research`, {
      text: "또",
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: "research_busy" });
    // The youth guideline goes to every step.
    await until(() => t.fake.systemPrompts.length > 0, "the plan step");
    expect(t.fake.systemPrompts[0]).toContain("청소년");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/cancel`);
    await t.app.research!.idle();
    const next = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${second.id}/research`, {
      text: "또",
    });
    expect(next.statusCode, next.body).toBe(201);
  });

  it("lets a shared viewer read the card but not start, approve or stop", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t);
    shareWithShared(t.f, conversationId);
    await statusIs(t.app, job.id, "awaiting_approval");
    const seen = await t.api(t.f.cookies.shared, "GET", `/api/research/${job.id}`);
    expect(seen.statusCode).toBe(200);
    expect(ResearchJob.parse(seen.json()).owned).toBe(false);
    for (const a of ["approve", "cancel", "stop"]) {
      const r = await t.api(t.f.cookies.shared, "POST", `/api/research/${job.id}/${a}`, {});
      expect(r.statusCode, a).toBe(403);
    }
    const s = await t.api(t.f.cookies.shared, "POST", `/api/conversations/${conversationId}/research`, {
      text: "x",
    });
    expect(s.statusCode).toBe(403);
    expect((await t.api(t.f.cookies.stranger, "GET", `/api/research/${job.id}`)).statusCode).toBe(403);
    expect(t.app.research!.get(job.id)!.status).toBe("awaiting_approval");
  });

  it("stops when its conversation is deleted", async () => {
    const script = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ gate: "never" }] : undefined));
    const t = await start({ script });
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "two running sub-researchers");
    t.app.conversations!.delete(conversationId);
    await until(() => t.counting.active === 0, "the sub-researchers to stop");
    await t.app.research!.idle();
    expect(t.app.research!.get(job.id)).toBeUndefined();
  });
});
