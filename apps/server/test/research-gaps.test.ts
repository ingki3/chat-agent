import { describe, expect, it } from "vitest";
import { ResearchJob } from "@agentlee/shared";
import { createTestDb, type Db } from "../src/db/client.js";
import { ManualClock } from "../src/research/clock.js";
import { parseNotesCounted, RETRY_MARK, TURN_MARK } from "../src/research/prompts.js";
import { FIXTURE_PAGES, type FixturePage } from "../src/runtime/fake-citations.js";
import { SourceStore } from "../src/web/sources.js";
import { RESEARCH_FIXTURE, researchSteps } from "../src/runtime/fake-research.js";
import { ACTIVITY_LABEL, activityOf } from "../src/research/activity.js";
import { shown, toResearchJob, type QuestionRecord } from "../src/research/store.js";
import { ACTIVITY_EMIT_MS } from "../src/research/engine.js";
import { releaseGate, type FakeStep } from "../src/runtime/fake.js";
import { shareWithShared } from "./helpers/permission-matrix.js";
import {
  MIN,
  A,
  scripted,
  start,
  until,
  statusIs,
  begin,
  expectNoReport,
  failingWrites,
  slowNotes,
} from "./helpers/research.js";

/**
 * 깊이 조사: its gaps, retries and live progress (#234, #232).
 * A file of its own (#325): each app a file makes leaves values in the process's known-secret registry, and every text a
 * job stores is scanned for all of them — the later a test in its file, the slower.
 */

describe("깊이 조사: fewer gaps — note repair and the automatic retry (#234)", () => {
  const notes = (...n: { claim: string; ref: string; quote: string }[]) =>
    n.map((x) => `NOTE ${JSON.stringify({ claim: x.claim, sourceId: x.ref, quote: x.quote })}`).join("\n") +
    "\nDONE";
  const stateOf = (t: Awaited<ReturnType<typeof start>>, id: string) =>
    JSON.parse(t.app.research!.get(id)!.state) as {
      questions: {
        id: string;
        question: string;
        status: string;
        retried?: boolean;
        unverified?: { key: string; claim: string }[];
        found: { quote: string; sourceId?: string; sourceType?: string }[];
      }[];
    };

  it("a quote that does not match exactly is never rewritten: dropped, its claim only a hint for the retry", async () => {
    const formOnly =
      "“산업통상자원부는 10일 10 월 반도체 수출이 전년 같은 달보다 32% 늘어난 142억 달러로 집계됐다고 밝혔다”";
    const retries: string[] = [];
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && /증가율/.test(x))) return undefined;
      if (x.includes(RETRY_MARK)) {
        retries.push(x);
        return [{ text: "DONE" }];
      }
      return [
        { call: "web_fetch", input: { url: A.url } },
        { call: "web_fetch", input: { url: FIXTURE_PAGES[1]!.url } },
        {
          textRefs: notes(
            // Only a space differs (review #237 4차: still never rewritten — correctness before recall).
            { claim: "산업부는 32% 증가로 발표했다", ref: "{{$0.sourceId}}", quote: formOnly },
            { claim: "통계는 28%다", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.stats },
            { claim: "수출이 50% 늘었다", ref: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.wrong },
          ),
        },
      ];
    });
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const q1 = stateOf(t, job.id).questions[0]!;
    expect(q1.found.map((n) => n.quote)).toEqual([RESEARCH_FIXTURE.stats]);
    expect(q1.unverified?.map((c) => c.claim)).toEqual(["산업부는 32% 증가로 발표했다", "수출이 50% 늘었다"]);
    expect(q1.found[0]!.sourceType).toBe("other");
    // One source left: retried, and told which claims failed.
    expect(retries).toHaveLength(1);
    expect(retries[0]).toContain("산업부는 32% 증가로 발표했다");
    expect(retries[0]).toContain("서버는 구절을 고쳐 주지 않는다");
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).not.toContain("산업부는 32% 증가로 발표했다");
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(end.questions[0]).toEqual(
      expect.objectContaining({ notes: 1, dropped: 2, sources: 1, status: "done" }),
    );
    // The server-only bookkeeping is not part of the API's job — in the raw answer, before any schema parse.
    const raw = (await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json() as {
      questions: Record<string, unknown>[];
    };
    for (const q of raw.questions)
      expect(Object.keys(q).sort()).toEqual(
        // (`activity`: the live line, #232 — null once the question is not running.)
        ["activity", "dropped", "id", "notes", "question", "round", "scope", "sources", "status"].sort(),
      );
  });

  it("a sub-question with one source (or none) is researched once more with rewritten queries; its notes are kept", async () => {
    const [, B] = FIXTURE_PAGES as [unknown, { url: string }];
    const retries: string[] = [];
    const script = scripted((x) => {
      if (!x.startsWith(TURN_MARK.subagent) || !/배경/.test(x)) return undefined;
      if (!x.includes(RETRY_MARK))
        return [
          { call: "web_fetch", input: { url: A.url } },
          {
            textRefs: notes(
              {
                claim: "메모리 가격 회복이 이끌었다",
                ref: "{{$0.sourceId}}",
                quote: RESEARCH_FIXTURE.memory,
              },
              {
                claim: "미국 수출 비중이 가장 컸다",
                ref: "{{$0.sourceId}}",
                quote: "미국 수출 비중이 가장 컸다",
              },
            ),
          },
        ];
      retries.push(x);
      return [
        { call: "web_fetch", input: { url: B.url } },
        { call: "web_fetch", input: { url: A.url } },
        {
          textRefs: notes(
            // Already kept from the first run: not counted twice.
            { claim: "메모리 가격 회복이 이끌었다", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.memory },
            {
              claim: "기준 차이가 있다",
              ref: "{{$0.sourceId}}",
              quote: "이는 선적 기준과 통관 기준의 차이 때문이다.",
            },
          ),
        },
      ];
    });
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    // Once, for the weak one only (the growth question rests on two pages); told what failed and what it has.
    expect(retries).toHaveLength(1);
    expect(retries[0]).toContain("미국 수출 비중이 가장 컸다");
    expect(retries[0]).toContain("다른 검색어");
    expect(retries[0]).toContain(RESEARCH_FIXTURE.memory);
    const subs = t.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent));
    expect(subs.filter((x) => x.includes(RETRY_MARK))).toHaveLength(1);
    const q2 = stateOf(t, job.id).questions[1]!;
    expect(q2.retried).toBe(true);
    expect(q2.found.map((n) => n.quote)).toEqual([
      RESEARCH_FIXTURE.memory,
      "이는 선적 기준과 통관 기준의 차이 때문이다.",
    ]);
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    // The background question: one note dropped by the check, and the retry's repeat of a kept one left out by the
    // merge (#232: both are 제외).
    expect(end.questions.map((q) => [q.status, q.notes, q.sources, q.dropped])).toEqual([
      ["done", 2, 2, 1],
      ["done", 2, 2, 2],
    ]);
    // Raw API answer (no schema parse): the retry's bookkeeping and the notes stay on the server.
    const raw = JSON.stringify((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    for (const k of ["retried", "unverified", "failure", "skipped", "found", "claimKey"])
      expect(raw).not.toContain(`"${k}"`);
    expect(raw).not.toContain("미국 수출 비중이 가장 컸다");
    // The lead's reflection saw the claims that could not be verified.
    const reflect = t.counting.turns.find((x) => x.startsWith(TURN_MARK.reflect))!;
    expect(reflect).toContain("원문에서 확인하지 못해 뺀 주장");
  });

  it("no retry when a round no longer fits in the research time", async () => {
    const t = await start({ limits: { minRoundMs: 21 * MIN } });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const subs = t.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent));
    expect(subs).toHaveLength(2);
    expect(subs.some((x) => x.includes(RETRY_MARK))).toBe(false);
  });
  it("a claim whose quote differs from the page in any way never stands: not in the notes, the writer or the report", async () => {
    const page: FixturePage = {
      url: "https://fixture.agentlee.test/gov/policy.html",
      title: "정책 발표",
      site: "정부 누리집",
      text: [
        "정부는 내년부터 지원금을 지급하지 않는다고 밝혔다.",
        "부산시는 2026년 예산을 늘린다고 밝혔다.",
        "수출은 전년보다 −5% 줄었다.",
        "원고가 피고를 먼저 고소했다.",
        "이 상품의 가격은 $50 이상이다.",
        "올해 지원 기준은 소득 < 500만원이다.",
        "이 기체의 성분은 CO 라고 밝혔다.",
        "We agreed to resign today.",
        "선수들의 출발 순서는 1 2 12 순이다.",
        "허용 길이는 3.5미터이다.",
        "수식의 조건은 x! = y 이다.",
        "The selector is .menu .item in this stylesheet.",
        "표시 가격은 50 이상이다.",
        "측정값은 기준값 50 부근이다.",
      ].join("\n"),
    };
    // Review #237 1–4차: each was once "repaired" to the page's sentence and kept with the model's altered claim; a
    // quote is now never rewritten.
    const inverted = [
      { claim: "정부는 내년부터 지원금을 지급한다", quote: "정부는 내년부터 지원금을 지급한다고 밝혔다" },
      { claim: "서울시는 2026년 예산을 늘린다", quote: "서울시는 2026년 예산을 늘린다고 밝혔다" },
      { claim: "수출은 전년보다 5% 늘었다", quote: "수출은 전년보다 +5% 줄었다" },
      { claim: "피고가 원고를 먼저 고소했다", quote: "원고를 피고가 먼저 고소했다" },
      { claim: "가격은 €50 이상이다", quote: "이 상품의 가격은 €50 이상이다" },
      { claim: "소득 500만원 초과가 지원 대상이다", quote: "올해 지원 기준은 소득 > 500만원이다" },
      { claim: "성분은 코발트(Co)다", quote: "이 기체의 성분은 Co 라고 밝혔다" },
      { claim: "They agreed to sign again today", quote: "We agreed to re-sign today" },
      // Review #237 3차.
      { claim: "12번 선수가 먼저 출발한다", quote: "선수들의 출발 순서는 12 1 2 순이다" },
      { claim: "허용 길이는 3에서 5미터다", quote: "허용 길이는 3…5미터이다" },
      { claim: "x와 y는 달라야 한다", quote: "수식의 조건은 x != y 이다" },
      { claim: "두 클래스가 모두 있어야 적용된다", quote: "The selector is .menu.item in this stylesheet" },
      { claim: "표시 가격은 ₹50 이상이다", quote: "표시 가격은 50이상이다" },
      { claim: "측정값은 ≠ 50 이다", quote: "측정값은 기준값 50부근이다" },
    ];
    // Twelve notes a run at most: the first eight in the first run, the rest in the (one-source) retry.
    const script = scripted((x) => {
      if (!x.startsWith(TURN_MARK.subagent) || !/배경/.test(x)) return undefined;
      const mine = x.includes(RETRY_MARK) ? inverted.slice(8) : inverted.slice(0, 8);
      return [
        { call: "web_fetch", input: { url: page.url } },
        { call: "web_fetch", input: { url: A.url } },
        {
          textRefs: notes(
            { claim: "메모리 가격 회복이 이끌었다", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.memory },
            ...mine.map((n) => ({ ...n, ref: "{{$0.sourceId}}" })),
          ),
        },
      ];
    });
    const t = await start({ script, pages: [page] });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done");
    const q2 = stateOf(t, job.id).questions[1]!;
    expect(q2.found.map((n) => n.quote)).toEqual([RESEARCH_FIXTURE.memory]);
    // The first five (the kept list's cap); none of the eight reached the notes, the writer or the report.
    expect(q2.unverified?.map((c) => c.claim)).toEqual(inverted.slice(0, 5).map((n) => n.claim));
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    const content = t.app.artifacts!.version(JSON.parse(done.result!).artifactId, 1)!.content;
    for (const n of inverted) {
      expect(writer).not.toContain(n.claim);
      expect(content).not.toContain(n.claim);
      expect(content).not.toContain(n.quote);
    }
  });

  it("a retry that finds nothing keeps the claims that failed; the lead sees them", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && /배경/.test(x) && !x.includes(RETRY_MARK)
        ? [
            { call: "web_fetch", input: { url: A.url } },
            {
              textRefs: notes({
                claim: "미국 수출 비중이 가장 컸다",
                ref: "{{$0.sourceId}}",
                quote: "미국 수출 비중이 가장 컸다",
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
    expect(stateOf(t, job.id).questions[1]!.unverified?.map((c) => c.claim)).toEqual([
      "미국 수출 비중이 가장 컸다",
    ]);
    const reflect = t.counting.turns.find((x) => x.startsWith(TURN_MARK.reflect))!;
    expect(reflect).toContain("미국 수출 비중이 가장 컸다");
  });

  it("no verified note but claims that failed: the lead's gap question to check them is added and run", async () => {
    const gapRuns: string[] = [];
    const script = scripted((x) => {
      if (x.startsWith(TURN_MARK.reflect))
        return [
          {
            text: JSON.stringify({
              gaps: [{ question: "확인 못 한 증가율을 1차 자료로 확인", scope: "web" }],
            }),
          },
        ];
      if (!x.startsWith(TURN_MARK.subagent)) return undefined;
      if (x.includes("확인 못 한 증가율") && !x.includes(RETRY_MARK)) {
        gapRuns.push(x);
        return [
          { call: "web_fetch", input: { url: A.url } },
          {
            textRefs: notes({
              claim: "메모리 가격 회복",
              ref: "{{$0.sourceId}}",
              quote: RESEARCH_FIXTURE.memory,
            }),
          },
        ];
      }
      if (x.includes(RETRY_MARK)) return [{ text: "DONE" }];
      return [
        { call: "web_fetch", input: { url: A.url } },
        {
          textRefs: notes({
            claim: "수출이 50% 늘었다",
            ref: "{{$0.sourceId}}",
            quote: RESEARCH_FIXTURE.wrong,
          }),
        },
      ];
    });
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    expect(gapRuns).toHaveLength(1);
    expect(stateOf(t, job.id).questions.some((q) => q.question.includes("확인 못 한 증가율"))).toBe(true);
  });

  it("one page reached by two URLs is one source: the question is still retried (review #237 7차)", async () => {
    const via: FixturePage & { finalUrl: string } = {
      url: "https://fixture.agentlee.test/r/chips-a",
      finalUrl: A.url,
      title: "10월 반도체 수출 32% 증가",
      site: "가나다 신문",
      text: (FIXTURE_PAGES[0] as { text: string }).text,
    };
    const retries: string[] = [];
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && /배경/.test(x))) return undefined;
      if (x.includes(RETRY_MARK)) {
        retries.push(x);
        return [{ text: "DONE" }];
      }
      return [
        { call: "web_fetch", input: { url: A.url } },
        { call: "web_fetch", input: { url: via.url } },
        {
          textRefs: notes(
            { claim: "메모리 가격 회복", ref: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory },
            { claim: "32% 증가", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.growth },
          ),
        },
      ];
    });
    const t = await start({ script, pages: [via] });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const q2 = stateOf(t, job.id).questions[1]!;
    // Two source rows (two URLs), one page.
    expect(new Set(q2.found.map((n) => n.sourceId)).size).toBe(2);
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(end.questions[1]!.sources).toBe(1);
    expect(retries).toHaveLength(1);
  });

  it("rows of one body (a redirect target that changed, a direct fetch) are one source (review #237 16·17차)", async () => {
    const oldUrl = "https://fixture.agentlee.test/docs/old.pdf";
    const newUrl = "https://agency.gov/docs/new.pdf";
    let oldFetches = 0;
    const text = (FIXTURE_PAGES[0] as { text: string }).text;
    const moving = {
      url: oldUrl,
      title: "보고서",
      site: "기관",
      text,
      // The first fetch ends at the old address; later ones redirect to the agency's new one.
      get finalUrl() {
        return oldFetches++ === 0 ? oldUrl : newUrl;
      },
    };
    const direct = { url: newUrl, finalUrl: newUrl, title: "보고서", site: "기관", text };
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && /배경/.test(x))) return undefined;
      if (!x.includes(RETRY_MARK))
        return [
          { call: "web_fetch", input: { url: oldUrl } },
          { textRefs: notes({ claim: "메모리", ref: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory }) },
        ];
      return [
        { call: "web_fetch", input: { url: oldUrl } },
        { call: "web_fetch", input: { url: newUrl } },
        { textRefs: notes({ claim: "32%", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.growth }) },
      ];
    });
    const t = await start({ script, pages: [moving, direct] });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const q2 = stateOf(t, job.id).questions[1]!;
    expect(q2.found).toHaveLength(2);
    expect(new Set(q2.found.map((n) => n.sourceId)).size).toBe(2);
    // Each row's own address (rows never change): the first at the old one, the direct fetch at the agency's.
    expect(q2.found.map((n) => n.sourceType)).toEqual(["other", "government"]);
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(end.questions[1]!.sources).toBe(1);
  });

  it("the runtime's own refusal (runtime_policy) is kept and never retried", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) ? [{ fail: "policy", code: "runtime_policy" as const }] : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const failed = await statusIs(t.app, job.id, "failed");
    expect(t.counting.turns.filter((x) => x.includes(RETRY_MARK))).toHaveLength(0);
    expect(failed.errorCode).toBe("runtime_policy");
  });

  it("a passing runtime error is retried once; an account's state (login) never — even with a note kept", async () => {
    for (const [first, retried, status] of [
      [[{ fail: "boom" }], true, "done"],
      [[{ fail: "login", code: "runtime_auth" as const }], false, "failed"],
      // It kept a note from one page, then the login failed: one source, yet no retry (review #237 2차).
      [
        [
          { call: "web_fetch", input: { url: A.url } },
          {
            textRefs: `NOTE ${JSON.stringify({ claim: "메모리", sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\n`,
          },
          { fail: "login", code: "runtime_auth" as const },
        ],
        false,
        "done",
      ],
    ] as const) {
      const script = scripted((x) =>
        x.startsWith(TURN_MARK.subagent) && /배경/.test(x) && !x.includes(RETRY_MARK)
          ? (first as unknown as FakeStep[])
          : undefined,
      );
      const t = await start({ script });
      const { job } = await begin(t);
      await statusIs(t.app, job.id, "awaiting_approval");
      await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
      await statusIs(t.app, job.id, "done");
      const retries = t.counting.turns.filter(
        (x) => x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK) && /배경/.test(x),
      );
      expect(retries.length, JSON.stringify(first)).toBe(retried ? 1 : 0);
      expect(stateOf(t, job.id).questions[1]!.status as unknown, JSON.stringify(first)).toBe(status);
    }
    // Several whole jobs in a row: more time than the default under a full-suite load.
  }, 30_000);

  it("nothing verified: the job fails with how the last runs ended (a retry's login failure, not the first error)", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? x.includes(RETRY_MARK)
          ? [{ fail: "login", code: "runtime_auth" }]
          : [{ fail: "boom" }]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const failed = await statusIs(t.app, job.id, "failed");
    expect(failed.errorCode).toBe("runtime_auth");
  });

  it("nothing verified and every retry ended cleanly: the job ends as no_findings, not the first runtime error", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? x.includes(RETRY_MARK)
          ? [{ text: "DONE" }]
          : [{ fail: "boom" }]
        : undefined,
    );
    const t = await start({ script });
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const failed = await statusIs(t.app, job.id, "failed");
    expect(failed.errorCode).toBe("no_findings");
    expectNoReport(t, conversationId, job.messageId);
  });

  it("a runtime error whose retry was skipped for time is still the job's error", async () => {
    const clock = new ManualClock();
    let approvedAt = 0;
    const script = scripted((x) => {
      if (!x.startsWith(TURN_MARK.subagent)) return undefined;
      if (!x.includes(RETRY_MARK)) return [{ fail: "boom" }];
      // The first retry ends cleanly and leaves 2.5 minutes: the second is skipped when its slot comes.
      clock.advance(approvedAt + 20 * MIN - 2.5 * MIN - clock.now());
      return [{ text: "DONE" }];
    });
    const t = await start({ script, clock, limits: { concurrency: 1 } });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    approvedAt = t.app.research!.get(job.id)!.approvedAt!;
    const failed = await statusIs(t.app, job.id, "failed");
    expect(t.counting.turns.filter((x) => x.includes(RETRY_MARK))).toHaveLength(1);
    expect(failed.errorCode).toBe("runtime_error");
  });

  it("resumed after a restart, research that then ran and found nothing is no_findings, not server_restart", async () => {
    const db = createTestDb();
    const hold = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ gate: "nothing-hold" }] : undefined));
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.active === 2, "running sub-researchers");
    await t1.app.close();
    const nothing = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ text: "DONE" }] : undefined));
    const t2 = await start({ db, family: false, script: nothing });
    const failed = await statusIs(t2.app, job.id, "failed");
    expect(t2.counting.turns.filter((x) => x.includes(RETRY_MARK))).toHaveLength(2);
    expect(failed.errorCode).toBe("no_findings");
  });

  /** A job held in research, closed, its checkpoint rewritten by `edit` — then resumed. */
  async function resumedWith(
    edit: (
      state: { questions: Record<string, unknown>[] } & Record<string, unknown>,
      ctx: { db: Db; conversationId: string; ownerId: string },
    ) => void,
    approvedAgo?: number,
  ) {
    const db = createTestDb();
    const hold = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ gate: "edit-hold" }] : undefined));
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.active === 2, "running sub-researchers");
    await t1.app.close();
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const state = JSON.parse(row.state) as { questions: Record<string, unknown>[] } & Record<string, unknown>;
    edit(state, { db, conversationId: job.conversationId, ownerId: t1.f.users.owner.id });
    db.$client.prepare("update research_jobs set state = ? where id = ?").run(JSON.stringify(state), job.id);
    if (approvedAgo !== undefined)
      db.$client
        .prepare("update research_jobs set approved_at = ? where id = ?")
        .run(Date.now() - approvedAgo, job.id);
    const t2 = await start({ db, family: false });
    return { t2, job, db };
  }

  it("a checkpoint whose notes have no page key: the page is read from the source rows before the retry decision", async () => {
    const { t2, job } = await resumedWith((state, { db, conversationId, ownerId }) => {
      // One page, two source rows (a redirect's URL and the final URL), as the code before #234 stored them.
      const store = new SourceStore(db);
      const scope = { userId: ownerId, conversationId, runId: "research:old" };
      const page = (url: string) =>
        store.addPage(scope, {
          url,
          finalUrl: A.url,
          title: "10월 반도체 수출",
          site: "가나다 신문",
          contentType: "text/html",
          body: (FIXTURE_PAGES[0] as { text: string }).text,
          truncated: false,
        })!.id;
      const a = page(A.url);
      const b = page("https://fixture.agentlee.test/r/chips-a");
      expect(a).not.toBe(b);
      Object.assign(state.questions[0]!, { status: "done", retried: true });
      Object.assign(state.questions[1]!, {
        status: "done",
        sources: 2,
        found: [
          { id: "n1", claim: "메모리", quote: RESEARCH_FIXTURE.memory, sourceId: a, title: "t" },
          { id: "n2", claim: "32%", quote: RESEARCH_FIXTURE.growth, sourceId: b, title: "t" },
        ],
      });
    });
    await statusIs(t2.app, job.id, "done");
    const retries = t2.counting.turns.filter((x) => x.includes(RETRY_MARK));
    expect(retries).toHaveLength(1);
    expect(retries[0]).toContain("수출 증가의 배경");
    const after = JSON.parse(t2.app.research!.get(job.id)!.state) as { questions: { sources: number }[] };
    expect(after.questions[1]!.sources).toBe(1);
  });

  it("restored notes of one passage of one page reached by two URLs become one note (no retry needed)", async () => {
    const [, B] = FIXTURE_PAGES as [unknown, { url: string; text: string }];
    const { t2, job } = await resumedWith((state, { db, conversationId, ownerId }) => {
      const store = new SourceStore(db);
      const scope = { userId: ownerId, conversationId, runId: "research:old" };
      const page = (url: string, finalUrl: string, body: string) =>
        store.addPage(scope, {
          url,
          finalUrl,
          title: "t",
          site: "s",
          contentType: "text/html",
          body,
          truncated: false,
        })!.id;
      const a = page(A.url, A.url, (FIXTURE_PAGES[0] as { text: string }).text);
      const a2 = page(
        "https://fixture.agentlee.test/r/chips-a",
        A.url,
        (FIXTURE_PAGES[0] as { text: string }).text,
      );
      const b = page(B.url, B.url, B.text);
      Object.assign(state.questions[0]!, { status: "done", retried: true });
      Object.assign(state.questions[1]!, {
        status: "done",
        sources: 3,
        found: [
          { id: "n1", claim: "메모리", quote: RESEARCH_FIXTURE.memory, sourceId: a, title: "t" },
          { id: "n2", claim: "메모리", quote: RESEARCH_FIXTURE.memory, sourceId: a2, title: "t" },
          { id: "n3", claim: "통계", quote: RESEARCH_FIXTURE.stats, sourceId: b, title: "t" },
        ],
      });
    });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.includes(RETRY_MARK))).toHaveLength(0);
    const after = JSON.parse(t2.app.research!.get(job.id)!.state) as {
      questions: { sources: number; found: { id: string }[] }[];
    };
    expect(after.questions[1]!.found.map((n) => n.id)).toEqual(["n1", "n3"]);
    expect(after.questions[1]!.sources).toBe(2);
  });

  it("every restored checkpoint is normalised — notes that already carry their page key, in research or writing", async () => {
    for (const stage of ["research", "write"] as const) {
      const { t2, job } = await resumedWith((state, { db, conversationId, ownerId }) => {
        const store = new SourceStore(db);
        const scope = { userId: ownerId, conversationId, runId: "research:old" };
        const add = (url: string) =>
          store.addPage(scope, {
            url,
            finalUrl: A.url,
            title: "t",
            site: "s",
            contentType: "text/html",
            body: (FIXTURE_PAGES[0] as { text: string }).text,
            truncated: false,
          })!.id;
        const a = add(A.url);
        const a2 = add(`https://fixture.agentlee.test/r/${stage}`);
        const key = `u:${A.url}`;
        for (const q of state.questions) Object.assign(q, { status: "done", retried: true });
        Object.assign(state.questions[1]!, {
          sources: 2,
          found: [
            {
              id: "n1",
              claim: "메모리",
              quote: RESEARCH_FIXTURE.memory,
              sourceId: a,
              sourceKey: key,
              title: "t",
            },
            {
              id: "n2",
              claim: "메모리",
              quote: `${RESEARCH_FIXTURE.memory} `,
              sourceId: a2,
              sourceKey: key,
              title: "t",
            },
          ],
        });
        if (stage === "write") {
          state.stage = "write";
          db.$client
            .prepare("update research_jobs set status = 'writing' where conversation_id = ?")
            .run(conversationId);
        }
      });
      await statusIs(t2.app, job.id, "done");
      const writer = t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
      // The writer got the passage once.
      expect(writer.split(RESEARCH_FIXTURE.memory).length - 1, stage).toBe(1);
      const after = JSON.parse(t2.app.research!.get(job.id)!.state) as {
        questions: { sources: number; found: { id: string }[] }[];
      };
      expect(
        after.questions[1]!.found.map((n) => n.id),
        stage,
      ).toEqual(["n1"]);
      expect(after.questions[1]!.sources, stage).toBe(1);
    }
  }, 30_000);

  it("the API view of a job counts rows of one body once, even for notes stored before body keys (read only)", async () => {
    const t = await start();
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    // As a job finished by older code: two rows of one body under two URL keys, the stored count 2.
    const store = new SourceStore(t.db);
    const scope = { userId: t.f.users.owner.id, conversationId: job.conversationId, runId: "research:old" };
    const body = (FIXTURE_PAGES[0] as { text: string }).text;
    const add = (url: string) =>
      store.addPage(scope, {
        url,
        finalUrl: url,
        title: "t",
        site: "s",
        contentType: "text/html",
        body,
        truncated: false,
      })!.id;
    const a = add("https://fixture.agentlee.test/x/one");
    const b = add("https://fixture.agentlee.test/x/two");
    const row = t.db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const state = JSON.parse(row.state) as { questions: Record<string, unknown>[] };
    Object.assign(state.questions[1]!, {
      sources: 2,
      found: [
        {
          id: "n1",
          claim: "c",
          quote: "q1",
          sourceId: a,
          sourceKey: "u:https://fixture.agentlee.test/x/one",
        },
        { id: "n2", claim: "c", quote: "q2", sourceId: b },
      ],
    });
    const saved = JSON.stringify(state);
    t.db.$client.prepare("update research_jobs set state = ? where id = ?").run(saved, job.id);
    const view = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(view.questions[1]!.sources).toBe(1);
    // Nothing written back.
    expect(
      (t.db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as { state: string })
        .state,
    ).toBe(saved);
  });

  it("resumed where only the reflection then runs (nothing found): no_findings, not server_restart", async () => {
    const { t2, job } = await resumedWith((state) => {
      for (const q of state.questions)
        Object.assign(q, { status: "done", retried: true, found: [], sources: 0 });
    });
    const failed = await statusIs(t2.app, job.id, "failed");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent))).toHaveLength(0);
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.reflect))).toHaveLength(1);
    expect(failed.errorCode).toBe("no_findings");
  });

  it("failing with a question skipped for time keeps its state (skipped, the time limit) with the error", async () => {
    const { t2, job, db } = await resumedWith((state) => {
      Object.assign(state.questions[0]!, { status: "done", retried: true, found: [], sources: 0 });
      Object.assign(state.questions[1]!, {
        status: "waiting",
        retried: true,
        failure: "runtime_error",
        found: [],
        sources: 0,
      });
    }, 21 * MIN);
    const failed = await statusIs(t2.app, job.id, "failed");
    expect(failed.errorCode).toBe("runtime_error");
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const saved = JSON.parse(row.state) as {
      timedOut: boolean;
      questions: { status: string; skipped?: string }[];
    };
    expect(saved.timedOut).toBe(true);
    expect(saved.questions[1]).toMatchObject({ status: "capped", skipped: "time" });
  });

  it('resumed with no research time left: what was waiting is under the time limit, not "no evidence"', async () => {
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes("배경") ? [{ gate: "late-budget-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t1.counting.active === 1 && t1.app.research!.get(job.id)!.state.includes('"status":"done"'),
      "q1 done",
    );
    await t1.app.close();
    // The research budget (20 minutes) already spent; the deadline still ahead for the writer.
    db.$client
      .prepare("update research_jobs set approved_at = ? where id = ?")
      .run(Date.now() - 21 * MIN, job.id);
    const t2 = await start({ db, family: false });
    const end = await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent))).toHaveLength(0);
    const after = JSON.parse(end.state) as { timedOut: boolean; questions: { skipped?: string }[] };
    expect(after.timedOut).toBe(true);
    expect(after.questions[1]!.skipped).toBe("time");
    const report = t2.app.artifacts!.version(JSON.parse(end.result!).artifactId, 1)!.content;
    expect(report).not.toContain("수출 증가의 배경은 무엇인가");
  });

  it("time is checked again after the reflection: no new round, or no extra round, that no longer fits", async () => {
    // The clock is put just above a threshold before the reflection (in the background question's retry, the last
    // step before it); the reflection then takes one minute (inside its 90 s) and names a gap.
    for (const [limits, before, rounds] of [
      // 3.5 minutes left before (a round fits), 2.5 after: no new round — the gap is not even added.
      [{}, 3.5 * MIN, 0],
      [{}, 4.5 * MIN, 1],
      // No regular gap round (maxDepth 0): the extra one needs 8 minutes — 8.5 before, 7.5 after.
      [{ maxDepth: 0 }, 8.5 * MIN, 0],
      [{ maxDepth: 0 }, 9.5 * MIN, 1],
    ] as const) {
      const clock = new ManualClock();
      const t0 = clock.now();
      let approvedAt = 0;
      const script = scripted((x) => {
        if (x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK) && /배경/.test(x)) {
          clock.advance(approvedAt + 20 * MIN - before - clock.now());
          return [{ text: "DONE" }];
        }
        if (!x.startsWith(TURN_MARK.reflect)) return undefined;
        clock.advance(MIN);
        return [{ text: JSON.stringify({ gaps: [{ question: "새 각도의 보강 질문", scope: "web" }] }) }];
      });
      const t = await start({ script, clock, limits });
      const { job } = await begin(t);
      await statusIs(t.app, job.id, "awaiting_approval");
      await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
      approvedAt = t.app.research!.get(job.id)!.approvedAt ?? t0;
      await until(() => {
        const s = t.app.research!.get(job.id)!.status;
        if (s === "writing") clock.advance(MIN);
        return s === "done" || s === "failed";
      }, "the end");
      const label = `${JSON.stringify(limits)} ${before / MIN}`;
      const gap = t.counting.turns.filter(
        (x) => x.startsWith(TURN_MARK.subagent) && x.includes("새 각도") && !x.includes(RETRY_MARK),
      );
      expect(gap, label).toHaveLength(rounds);
      // Not merely left unasked: when it does not fit, the gap question is never added.
      expect(
        stateOf(t, job.id).questions.some((q) => q.question.includes("새 각도")),
        label,
      ).toBe(rounds > 0);
    }
    // Several whole jobs in a row: more time than the default under a full-suite load.
  }, 30_000);

  it("each queued retry checks the time when it gets its slot: a fourth one behind three does not start late", async () => {
    let moved = false;
    let started = 0;
    const clock = new ManualClock();
    let approvedAt = 0;
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK))) return undefined;
      // The third retry to start (the pool is full) moves the clock to 2.5 minutes before the end of research.
      if (++started === 3 && !moved) {
        moved = true;
        clock.advance(approvedAt + 20 * MIN - 2.5 * MIN - clock.now());
      }
      return [{ text: "DONE" }];
    });
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const subQuestions = Array.from({ length: 4 }, (_, i) => ({ question: `측면 ${i + 1}`, scope: "web" }));
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, { subQuestions });
    approvedAt = t.app.research!.get(job.id)!.approvedAt!;
    await until(() => {
      const s = t.app.research!.get(job.id)!.status;
      if (s === "writing") clock.advance(MIN);
      return s === "done" || s === "failed";
    }, "the end");
    const retries = t.counting.turns.filter(
      (x) => x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK),
    );
    expect(retries).toHaveLength(3);
  });

  it("a retry still waiting after a restart starts only with a round's time left", async () => {
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes("배경") ? [{ gate: "retry-restart-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t1.counting.active === 1 && t1.app.research!.get(job.id)!.state.includes('"status":"done"'),
      "q1 done",
    );
    await t1.app.close();
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const state = JSON.parse(row.state) as { questions: Record<string, unknown>[] };
    // As if the server stopped right after it queued the background question's retry.
    Object.assign(state.questions[1]!, { status: "waiting", retried: true, found: [], sources: 0 });
    // …and a third-round gap question queued (review #237 2차).
    state.questions.push({
      id: "r3q1",
      question: "늦은 보강 질문",
      scope: "web",
      round: 3,
      status: "waiting",
      sources: 0,
      found: [],
      dropped: 0,
    });
    // 45 seconds of research left.
    const approvedAt = Date.now() - (20 * MIN - 45_000);
    db.$client
      .prepare("update research_jobs set state = ?, approved_at = ? where id = ?")
      .run(JSON.stringify(state), approvedAt, job.id);
    const t2 = await start({ db, family: false });
    const end = await statusIs(t2.app, job.id, "done", "failed");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent))).toHaveLength(0);
    // Skipped for lack of time (review #237 3차): under the time limit, not "근거를 찾지 못한 하위 질문".
    const after = JSON.parse(end.state) as {
      timedOut: boolean;
      questions: { id: string; skipped?: string }[];
    };
    expect(after.timedOut).toBe(true);
    expect(after.questions.find((q) => q.id === "r3q1")!.skipped).toBe("time");
    expect(end.status).toBe("done");
    const report = t2.app.artifacts!.version(JSON.parse(end.result!).artifactId, 1)!.content;
    expect(report).not.toContain("늦은 보강 질문");
    expect(JSON.parse(end.result!)).toMatchObject({ timedOut: true });
  });
});

describe("깊이 조사: live progress — activity, phase, last activity (#232)", () => {
  const P = "mcp__agentlee__";
  /** The scripts below hold their sub-researchers; #234's automatic retry of a weak one ends at once. */
  const held = (over: (text: string) => FakeStep[] | undefined) =>
    scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK) ? [{ text: "DONE" }] : over(x),
    );
  const view = async (t: Awaited<ReturnType<typeof start>>, id: string) =>
    ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${id}`)).json());
  const untilView = async (
    t: Awaited<ReturnType<typeof start>>,
    id: string,
    ok: (v: ResearchJob) => boolean,
    what: string,
  ) => {
    const end = Date.now() + 4_000;
    for (;;) {
      const v = await view(t, id);
      if (ok(v)) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it("shows each running sub-question's latest call (sanitised), the reflection and writing phases", async () => {
    const script = held((x) => {
      if (x.startsWith(TURN_MARK.subagent) && /증가율/.test(x))
        return [
          {
            tool: `${P}web_search`,
            ms: 0,
            input: {
              query: "10월 반도체 https://user:pw@www.example.com/a?token=abc123 수출 증가율 plainword42x",
            },
          },
          { gate: "progress-search" },
          { call: "web_fetch", input: { url: A.url } },
          { gate: "progress-q1" },
          {
            textRefs: `NOTE ${JSON.stringify({ claim: "메모리", sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\nDONE`,
          },
        ];
      if (x.startsWith(TURN_MARK.subagent)) return [{ gate: "progress-q2" }, { text: "DONE" }];
      if (x.startsWith(TURN_MARK.reflect)) return [{ gate: "progress-reflect" }, { text: '{"gaps": []}' }];
      if (x.startsWith(TURN_MARK.writer)) return [{ gate: "progress-write" }, ...(researchSteps(x) ?? [])];
      return undefined;
    });
    const t = await start({ script });
    const { conversationId, job } = await begin(t);
    shareWithShared(t.f, conversationId);
    await statusIs(t.app, job.id, "awaiting_approval");
    const waiting = await view(t, job.id);
    // Waiting for the owner: no phase, no clock.
    expect(waiting.phase).toBeNull();
    expect(waiting.lastActivityAt).toBeNull();
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    // The search: which search it is — never its words (no free text in a label).
    const searching = await untilView(
      t,
      job.id,
      (v) => v.questions[0]?.activity?.kind === "search",
      "search",
    );
    expect(searching.phase).toBe("researching");
    expect(searching.questions[0]!.activity!.label).toBe("검색 중 · 1번째 검색");
    expect(searching.questions[1]!.status).toBe("running");
    expect(searching.questions[1]!.activity).toBeNull();
    expect(searching.lastActivityAt).toBeGreaterThan(0);
    // A share recipient (#29): the phase, the time and the counts — not what was searched or read.
    const theirs = ResearchJob.parse(
      (await t.api(t.f.cookies.shared, "GET", `/api/research/${job.id}`)).json(),
    );
    expect(theirs.phase).toBe("researching");
    expect(theirs.lastActivityAt).toBeGreaterThan(0);
    expect(theirs.questions.map((q) => q.activity)).toEqual([null, null]);
    releaseGate("progress-search");
    // The fetch: which page of the step it is — never its address.
    const fetched = await untilView(
      t,
      job.id,
      (v) => v.questions[0]?.activity?.kind === "fetch",
      "the fetch",
    );
    expect(fetched.questions[0]!.activity!.label).toBe("페이지 읽는 중 · 1번째 페이지");
    // A line that is somehow not valid (here: put in by hand) is left out — never the job, in GET and the stream.
    const kept = t.app.research!.progressOf(job.id)!.activity as Map<string, unknown>;
    kept.set("q2", { kind: "fetch", label: "x".repeat(300), at: 1 });
    const address = await t.app.listen({ port: 0, host: "127.0.0.1" });
    const first = async (cookie: string) => {
      const res = await fetch(`${address}/api/research/${job.id}/events`, {
        headers: { cookie, host: "localhost:3000" },
      });
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("no event");
        buf += dec.decode(value, { stream: true });
        const data = /^data: (.*)$/m.exec(buf)?.[1];
        if (data && buf.includes("\n\n")) {
          await reader.cancel();
          return ResearchJob.parse(JSON.parse(data));
        }
      }
    };
    const mine = await first(t.f.cookies.owner);
    expect(mine.questions.map((q) => q.activity?.label ?? null)).toEqual([
      "페이지 읽는 중 · 1번째 페이지",
      null,
    ]);
    expect((await view(t, job.id)).questions[1]!.activity).toBeNull();
    // The share recipient's stream: no lines at all.
    expect((await first(t.f.cookies.shared)).questions.map((q) => q.activity)).toEqual([null, null]);
    kept.delete("q2");
    releaseGate("progress-q1");
    releaseGate("progress-q2");
    // The lead's reflection has a phase of its own ("보강할 곳 찾는 중").
    const reflecting = await untilView(t, job.id, (v) => v.phase === "reflecting", "reflecting");
    expect(reflecting.status).toBe("researching");
    expect(reflecting.questions.every((q) => q.activity === null)).toBe(true);
    releaseGate("progress-reflect");
    await untilView(t, job.id, (v) => v.phase === "writing", "writing");
    releaseGate("progress-write");
    await statusIs(t.app, job.id, "done");
    const end = await view(t, job.id);
    expect(end.phase).toBeNull();
    expect(end.lastActivityAt).toBeNull();
    expect(end.questions.every((q) => q.activity === null)).toBe(true);
    // Gone with the execution: nothing of it is kept (a restart begins from the saved status).
    expect(t.app.research!.progressOf(job.id)).toBeUndefined();
  });

  it("coalesces activity broadcasts (≤ 1 per window, no database write) and never holds back a status change", async () => {
    const clock = new ManualClock();
    const searches = Array.from({ length: 6 }, (_, i): FakeStep => ({
      tool: `${P}web_search`,
      ms: 0,
      input: { query: `검색어 ${i + 1}` },
    }));
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [...searches, { gate: "throttle-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "throttle-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const versions: number[] = [];
    const off = t.app.research!.subscribe(job.id, () => versions.push(t.app.research!.get(job.id)!.version));
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t.app.research!.progressOf(job.id)?.activity.get("q1")?.label === "검색 중 · 6번째 검색",
      "six searches",
    );
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    const version = t.app.research!.get(job.id)!.version;
    // Activity is not saved: the row's version counts only its saved steps.
    const activityOnly = (list: number[]) => list.length - new Set(list).size;
    const before = activityOnly(versions);
    // The clock has not moved since the last saved step went out: the six calls (and their ends) wait in one window.
    expect(before).toBe(0);
    clock.advance(1500);
    // The window's end: one broadcast for all of them, with the latest line.
    expect(activityOnly(versions)).toBe(1);
    expect(versions.at(-1)).toBe(version);
    expect(t.app.research!.get(job.id)!.version).toBe(version);
    expect((await view(t, job.id)).questions[0]!.activity).toMatchObject({
      kind: "search",
      label: "검색 중 · 6번째 검색",
    });
    // A status change goes at once, whatever the throttle holds.
    const n = versions.length;
    releaseGate("throttle-q1");
    releaseGate("throttle-q2");
    await until(() => versions.length > n && versions.at(-1)! > version, "the next saved step");
    await statusIs(t.app, job.id, "done");
    expect(versions.at(-1)).toBe(t.app.research!.get(job.id)!.version);
    off();
  });

  it("a retry goes on counting its sub-question's searches, with no line until its first call", async () => {
    const search = (q: string): FakeStep => ({ tool: `${P}web_search`, ms: 0, input: { query: q } });
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && /증가율/.test(x))) return undefined;
      // The retry: held before and after its first search.
      if (x.includes(RETRY_MARK))
        return [{ gate: "retry-before-232" }, search("다시"), { gate: "retry-after-232" }, { text: "DONE" }];
      // The first run: two searches and nothing verified (so it is retried).
      return [search("하나"), search("둘"), { text: "DONE" }];
    });
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const retryRunning = () =>
      t.counting.turns.some(
        (x) => x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK) && /증가율/.test(x),
      );
    await until(retryRunning, "the retry");
    const before = await view(t, job.id);
    expect(before.questions[0]!.status).toBe("running");
    expect(before.questions[0]!.activity).toBeNull();
    releaseGate("retry-before-232");
    const after = await untilView(t, job.id, (v) => !!v.questions[0]?.activity, "the retry's search");
    expect(after.questions[0]!.activity!.label).toBe("검색 중 · 3번째 검색");
    releaseGate("retry-after-232");
    await statusIs(t.app, job.id, "done", "failed");
  });

  it("counts what a retry's merge leaves out as 제외 too: a duplicate of the first run's note, or one over the cap", async () => {
    const note = (claim: string, ref: string, quote: string) =>
      `NOTE ${JSON.stringify({ claim, sourceId: ref, quote })}\n`;
    const run = async (o: {
      limits?: { notesPerQuestion: number };
      first: FakeStep[];
      retry: FakeStep[];
    }) => {
      const script = scripted((x) =>
        x.startsWith(TURN_MARK.subagent) && /증가율/.test(x)
          ? x.includes(RETRY_MARK)
            ? o.retry
            : o.first
          : undefined,
      );
      const t = await start({ script, ...(o.limits ? { limits: o.limits } : {}) });
      const { job } = await begin(t);
      await statusIs(t.app, job.id, "awaiting_approval");
      await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
      await statusIs(t.app, job.id, "done");
      return (await view(t, job.id)).questions[0]!;
    };
    const [Pa, Pb] = FIXTURE_PAGES as [FixturePage, FixturePage];
    // One verified note from one page (so retried); the retry finds the same passage again: kept once, 제외 1.
    const dup = await run({
      first: [
        { call: "web_fetch", input: { url: Pa.url } },
        { textRefs: note("메모리", "{{$0.sourceId}}", RESEARCH_FIXTURE.memory) + "DONE" },
      ],
      retry: [
        { call: "web_fetch", input: { url: Pa.url } },
        { textRefs: note("메모리 다시", "{{$0.sourceId}}", RESEARCH_FIXTURE.memory) + "DONE" },
      ],
    });
    expect(dup).toMatchObject({ notes: 1, dropped: 1 });
    // At the cap (2 here) from one page, the retry adds one from another page: still 2 kept, 제외 1.
    const cap = await run({
      limits: { notesPerQuestion: 2 },
      first: [
        { call: "web_fetch", input: { url: Pa.url } },
        {
          textRefs:
            note("증가", "{{$0.sourceId}}", RESEARCH_FIXTURE.growth) +
            note("메모리", "{{$0.sourceId}}", RESEARCH_FIXTURE.memory) +
            "DONE",
        },
      ],
      retry: [
        { call: "web_fetch", input: { url: Pb.url } },
        { textRefs: note("통계", "{{$0.sourceId}}", RESEARCH_FIXTURE.stats) + "DONE" },
      ],
    });
    expect(cap).toMatchObject({ notes: 2, dropped: 1 });
  }, 15_000); // Two research runs end to end: 5.2 s on a busy CI shard (PR #302) — not a slow path of its own.

  it("제외 is always what was submitted but not kept: past the cap in one run, and a duplicate removed on restore", async () => {
    // One more good note than the cap in one run (the cap is 2 here — 12 in use): the cap kept, one left out.
    const note = (quote: string) =>
      `NOTE ${JSON.stringify({ claim: "증가", sourceId: "{{$0.sourceId}}", quote })}\n`;
    const quotes = [
      RESEARCH_FIXTURE.growth,
      RESEARCH_FIXTURE.memory,
      "업계는 연말까지 증가세가 이어질 것으로 본다.",
    ];
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && /증가율/.test(x) && !x.includes(RETRY_MARK)
        ? [{ call: "web_fetch", input: { url: A.url } }, { textRefs: quotes.map(note).join("") + "DONE" }]
        : undefined,
    );
    const t = await start({ script, limits: { notesPerQuestion: 2 } });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    expect((await view(t, job.id)).questions[0]).toMatchObject({ notes: 2, dropped: 1 });
    // Parsed past the cap, counted all the same.
    expect(
      parseNotesCounted(quotes.map((q) => note(q).replace("{{$0.sourceId}}", "s")).join(""), 2),
    ).toMatchObject({
      submitted: 3,
    });

    // Restoring a checkpoint with the same passage twice (from before #232: no `submitted`): one kept, 제외 1 — and
    // normalising the same state again counts nothing twice.
    const e = t.app.research! as unknown as {
      normalizeNotes(row: unknown, state: { questions: QuestionRecord[] }): void;
    };
    const n = { id: "n1", claim: "c", quote: "같은 구절", sourceId: "s-gone" };
    const q: QuestionRecord = {
      id: "q1",
      question: "질문",
      scope: "web",
      round: 0,
      status: "done",
      sources: 1,
      found: [n, { ...n, id: "n2", quote: "같은  구절" }],
      dropped: 0,
    };
    const state = { questions: [q] };
    const row = t.app.research!.get(job.id)!;
    e.normalizeNotes(row, state);
    expect([q.found.length, q.dropped, q.submitted]).toEqual([1, 1, 2]);
    e.normalizeNotes(row, state);
    expect([q.found.length, q.dropped, q.submitted]).toEqual([1, 1, 2]);
  });

  it("a wall clock set back never holds an activity broadcast back longer than one window", async () => {
    const clock = new ManualClock();
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [{ gate: "clock-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "clock-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    let n = 0;
    const off = t.app.research!.subscribe(job.id, () => n++);
    const e = t.app.research! as unknown as {
      live: Map<string, unknown>;
      hooks(row: unknown, live: unknown, question: string): { onTool(c: { name: string }): void };
    };
    const q1 = e.hooks(t.app.research!.get(job.id)!, e.live.get(job.id), "q1");
    // The clock goes back a minute (an NTP step), then a search.
    clock.shiftWall(-60_000);
    q1.onTool({ name: `${P}web_search` });
    expect(n).toBe(0);
    clock.advance(ACTIVITY_EMIT_MS);
    expect(n).toBe(1);
    off();
    releaseGate("clock-q1");
    releaseGate("clock-q2");
    await statusIs(t.app, job.id, "done");
  });

  it("broadcast timing follows the monotonic clock: wall jumps back or forward change nothing; text never puts a tool update off", async () => {
    const clock = new ManualClock();
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [{ gate: "mono-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "mono-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    type Hooks = { onTool(c: { name: string }): void; onText(): void };
    const e = t.app.research! as unknown as {
      live: Map<string, unknown>;
      hooks(row: unknown, live: unknown, question: string): Hooks;
    };
    const q1 = e.hooks(t.app.research!.get(job.id)!, e.live.get(job.id), "q1");
    const labels: (string | undefined)[] = [];
    const off = t.app.research!.subscribe(job.id, () =>
      labels.push(t.app.research!.progressOf(job.id)?.activity.get("q1")?.label),
    );
    clock.advance(ACTIVITY_EMIT_MS);
    // Codex's sequence: a search goes out at once; a fetch 100 ms later waits for the window; the wall clock goes
    // back a minute at 200 ms; then model text — the fetch still goes out at 1.5 s.
    q1.onTool({ name: `${P}web_search` });
    expect(labels).toEqual(["검색 중 · 1번째 검색"]);
    clock.advance(100);
    q1.onTool({ name: `${P}web_fetch` });
    clock.advance(100);
    clock.shiftWall(-60_000);
    q1.onText();
    expect(labels).toHaveLength(1);
    clock.advance(ACTIVITY_EMIT_MS - 200);
    expect(labels).toEqual(["검색 중 · 1번째 검색", "페이지 읽는 중 · 1번째 페이지"]);
    // A wall clock jump forward: the window still counts from the last broadcast.
    clock.shiftWall(3_600_000);
    q1.onTool({ name: `${P}web_search` });
    expect(labels).toHaveLength(2);
    clock.advance(ACTIVITY_EMIT_MS - 1);
    expect(labels).toHaveLength(2);
    clock.advance(1);
    expect(labels.at(-1)).toBe("검색 중 · 2번째 검색");
    off();
    releaseGate("mono-q1");
    releaseGate("mono-q2");
    await statusIs(t.app, job.id, "done");
  });

  it("last activity is the latest event's time — a wall clock set back never makes it a time ahead", async () => {
    const clock = new ManualClock();
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [{ gate: "last-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "last-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    const e = t.app.research! as unknown as {
      live: Map<string, unknown>;
      hooks(row: unknown, live: unknown, question: string): { onTool(c: { name: string }): void };
    };
    const q1 = e.hooks(t.app.research!.get(job.id)!, e.live.get(job.id), "q1");
    const lastOf = () =>
      toResearchJob(t.app.research!.get(job.id)!, {
        owned: true,
        now: clock.now(),
        live: t.app.research!.progressOf(job.id),
      }).lastActivityAt!;
    // The wall clock goes back an hour; then a search: that is the last activity, at the (new) wall time.
    clock.shiftWall(-3_600_000);
    q1.onTool({ name: `${P}web_search` });
    expect(lastOf()).toBe(clock.now());
    // The row's own time (written by the store's clock) does not win over it.
    expect(lastOf()).toBeLessThan(t.app.research!.get(job.id)!.updatedAt);
    releaseGate("last-q1");
    releaseGate("last-q2");
    await statusIs(t.app, job.id, "done");
  });

  it("model text alone waits longer, but a tool call after it is not held back by that", async () => {
    const clock = new ManualClock();
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [
              { text: "생각하는 중 " },
              { tool: `${P}web_search`, ms: 0, input: { query: "텍스트 다음 검색" } },
              { gate: "text-q1" },
              ...slowNotes().slice(1),
            ]
          : [{ gate: "text-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const versions: number[] = [];
    const off = t.app.research!.subscribe(job.id, () => versions.push(t.app.research!.get(job.id)!.version));
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.app.research!.progressOf(job.id)?.activity.get("q1"), "the search");
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    const n = versions.length;
    clock.advance(1500);
    expect(versions.length).toBe(n + 1);
    releaseGate("text-q1");
    releaseGate("text-q2");
    await statusIs(t.app, job.id, "done");
    off();
  });

  it("counts each sub-question's searches and pages; an earlier call ending keeps the line; phase k/n follows its total", async () => {
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [{ call: "web_fetch", input: { url: A.url } }, { gate: "calls-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "calls-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.app.research!.progressOf(job.id)?.activity.get("q1")?.kind === "fetch", "q1's fetch");
    await until(() => t.counting.active === 2, "both running");
    type Hooks = {
      onTool(c: { callId: string; name: string; input: unknown }): void;
      onToolEnd(c: { callId: string }): void;
    };
    // The engine's own hooks, driven the way overlapping calls of a real runtime would.
    const e = t.app.research! as unknown as {
      live: Map<string, unknown>;
      hooks(row: unknown, live: unknown, question: string): Hooks;
      setPhase(id: string, live: unknown, phase: string, k: { done: number; total: number } | null): void;
    };
    const live = e.live.get(job.id);
    const row = t.app.research!.get(job.id)!;
    const q1 = e.hooks(row, live, "q1");
    const q2 = e.hooks(row, live, "q2");
    const line = (q: string) => t.app.research!.progressOf(job.id)!.activity.get(q);
    // Each sub-question counts its searches and pages over its runs (its real fetch before: page 1); any fetch counts
    // (a blank or broken URL too) and is the line now.
    q1.onTool({ callId: "c1", name: `${P}web_search`, input: { query: "검색 A" } });
    expect(line("q1")).toMatchObject({ kind: "search", label: "검색 중 · 1번째 검색" });
    q1.onTool({ callId: "c2", name: `${P}web_fetch`, input: { url: "" } });
    expect(line("q1")).toMatchObject({ kind: "fetch", label: "페이지 읽는 중 · 2번째 페이지" });
    // The search started before it ends: the line stays the fetch's.
    q1.onToolEnd({ callId: "c1" });
    expect(line("q1")).toMatchObject({ kind: "fetch", label: "페이지 읽는 중 · 2번째 페이지" });
    q1.onTool({ callId: "c3", name: `${P}web_fetch`, input: { url: "not a url" } });
    expect(line("q1")).toMatchObject({ label: "페이지 읽는 중 · 3번째 페이지" });
    q1.onTool({ callId: "c4", name: `${P}web_search`, input: {} });
    expect(line("q1")).toMatchObject({ label: "검색 중 · 2번째 검색" });
    // Another sub-question's step with the same call id (ids are per turn) is its own, with its own counts.
    q2.onTool({ callId: "c2", name: `${P}web_search`, input: { query: "다른 단계" } });
    q2.onToolEnd({ callId: "c2" });
    expect(line("q2")).toMatchObject({ kind: "search", label: "검색 중 · 1번째 검색" });
    expect(line("q1")).toMatchObject({ label: "검색 중 · 2번째 검색" });
    // k of n: a new total counts even when k is the same.
    e.setPhase(job.id, live, "writing", { done: 1, total: 3 });
    e.setPhase(job.id, live, "writing", { done: 1, total: 5 });
    expect(t.app.research!.progressOf(job.id)!.phaseProgress).toEqual({ done: 1, total: 5 });
    releaseGate("calls-q1");
    releaseGate("calls-q2");
    await statusIs(t.app, job.id, "done");
  });

  it("enters writing with its phase in the same broadcast; a resumed job is told apart by its process (boot), with nothing written", async () => {
    const db = createTestDb();
    const holdWriter = held((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "write-hold-232" }] : undefined,
    );
    const t1 = await start({ db, script: holdWriter });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    const seen: [string, string | null | undefined][] = [];
    t1.app.research!.subscribe(job.id, () => {
      const row = t1.app.research!.get(job.id)!;
      const v = toResearchJob(row, {
        owned: true,
        now: Date.now(),
        live: t1.app.research!.progressOf(job.id),
      });
      seen.push([v.status, v.phase]);
    });
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t1.app, job.id, "writing");
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    // Never "writing" with the research phase still on it.
    expect(seen.filter(([status]) => status === "writing").map(([, phase]) => phase)).not.toContain(
      "researching",
    );
    expect(seen.find(([status]) => status === "writing")?.[1]).toBe("writing");
    const before = t1.app.research!.get(job.id)!.version;
    const old = ResearchJob.parse(
      (await t1.api(t1.f.cookies.owner, "GET", `/api/research/${job.id}`)).json(),
    );
    await t1.app.close();
    // Resumed (writing again) without a write of its own: the same version, a new process — a page takes it as newer
    // (newest(): another boot wins), whatever the clocks or counts.
    const t2 = await start({ db, family: false, script: holdWriter });
    await until(() => t2.app.research!.progressOf(job.id), "the resumed job's progress");
    expect(t2.app.research!.get(job.id)!).toMatchObject({ status: "writing", version: before });
    const api2 = (url: string) =>
      t2.app.inject({ method: "GET", url, headers: { host: "localhost:3000", cookie: t1.f.cookies.owner } });
    const now = ResearchJob.parse((await api2(`/api/research/${job.id}`)).json());
    expect(old.boot).toMatch(/^[0-9a-f]{8}$/);
    expect(now.boot).toMatch(/^[0-9a-f]{8}$/);
    expect(now.boot).not.toBe(old.boot);
    expect(now.version).toBe(old.version);
  });

  it("a subscriber that throws never stops the job", async () => {
    const t = await start();
    const { job } = await begin(t);
    let calls = 0;
    t.app.research!.subscribe(job.id, () => {
      calls++;
      throw new Error("a broken subscriber");
    });
    const seen: string[] = [];
    t.app.research!.subscribe(job.id, () => seen.push(t.app.research!.get(job.id)!.status));
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    expect(calls).toBeGreaterThan(2);
    // The others still heard every change.
    expect(seen).toContain("researching");
    expect(seen.at(-1)).toBe("done");
  });

  it("a cancel that cannot be saved is refused and the job goes on (never stopped while still planning)", async () => {
    const script = held((x) =>
      x.startsWith(TURN_MARK.plan) ? [{ gate: "cancel-hold-232" }, ...(researchSteps(x) ?? [])] : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.plan)), "the plan step");
    const f = failingWrites();
    f.on = true;
    const refused = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/cancel`, {});
    f.on = false;
    expect(refused.statusCode).toBe(409);
    expect(t.app.research!.get(job.id)!.status).toBe("planning");
    // Its steps were not stopped: the plan arrives (the default plan after the gate).
    releaseGate("cancel-hold-232");
    await statusIs(t.app, job.id, "awaiting_approval");
    // A cancel that is saved stops it.
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/cancel`, {});
    expect(ok.statusCode).toBe(200);
    expect(t.app.research!.get(job.id)!.status).toBe("cancelled");
  });

  const LABELS =
    /^(검색 중 · \d+번째 검색|페이지 읽는 중 · \d+번째 페이지|페이지에서 찾는 중|파일 검색 중|파일 읽는 중)$/;

  it("labels are fixed phrases and counts only: no words, titles, file names, URLs or hosts", () => {
    const counts = { search: 3, fetch: 2 };
    const at = (name: string) => {
      const a = activityOf(`${P}${name}`, 1, counts);
      return a && shown(a)?.label;
    };
    expect(at("web_search")).toBe("검색 중 · 3번째 검색");
    expect(at("web_fetch")).toBe("페이지 읽는 중 · 2번째 페이지");
    expect(at("web_find")).toBe("페이지에서 찾는 중");
    expect(at("file_search")).toBe("파일 검색 중");
    expect(at("file_read")).toBe("파일 읽는 중");
    expect(at("file_list")).toBe("파일 읽는 중");
    expect(at("cite")).toBeUndefined();
    expect(at("file_cite")).toBeUndefined();
    expect(at("memory_list")).toBeUndefined();
    // Whatever the counts, every label is one of the fixed ones, and short.
    for (const name of ["web_search", "web_fetch", "web_find", "file_search", "file_read"])
      for (const n of [0, 1, 12, 999_999, -5, Number.NaN, 2.7]) {
        const l = shown(activityOf(`${P}${name}`, 1, { search: n, fetch: n }))!.label;
        expect(l).toMatch(LABELS);
        expect(Array.from(l).length).toBeLessThanOrEqual(40);
      }
    // The shared pattern (the schema's, the page's) is the same set, with bounded counts.
    for (const l of [
      "검색 중 · 3번째 검색",
      "페이지 읽는 중 · 2번째 페이지",
      "페이지에서 찾는 중",
      "파일 검색 중",
      "파일 읽는 중",
    ])
      expect(l).toMatch(ACTIVITY_LABEL);
    expect("읽는 중: example.test").not.toMatch(ACTIVITY_LABEL);
  });

  it("a line that is not valid goes out as none (never breaking the job)", () => {
    expect(shown({ kind: "fetch", label: "x".repeat(300), at: 1 })).toBeNull();
    expect(shown({ kind: "fetch", label: "읽는 중: example.org", at: 1 })).toBeNull();
    expect(shown({ kind: "nope", label: "파일 읽는 중", at: 1 } as never)).toBeNull();
    expect(shown({ kind: "file", label: "파일 읽는 중", at: 1 })).toEqual({
      kind: "file",
      label: "파일 읽는 중",
      at: 1,
    });
  });

  it("never shows a marker from any tool input — words, URLs, titles, file ids", () => {
    let seed = 232;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let k = 0; k < 200; k++) {
      const M = `MK${Math.floor(rnd() * 1e9)
        .toString(36)
        .toUpperCase()}`;
      const counts = { search: 0, fetch: 0 };
      const calls: { name: string; input: unknown }[] = [
        { name: `${P}web_search`, input: { query: `앞 ${M} 뒤` } },
        { name: `${P}web_fetch`, input: { url: `https://${M}.example.org/${M}?q=${M}#${M}` } },
        { name: `${P}web_find`, input: { sourceId: M, query: M } },
        { name: `${P}file_search`, input: { fileId: M, query: M } },
        { name: `${P}file_read`, input: { fileId: M } },
      ];
      for (const c of calls) {
        if (c.name.endsWith("web_search")) counts.search++;
        if (c.name.endsWith("web_fetch")) counts.fetch++;
        // The input is never even given to the label (its signature has no place for it).
        const l = shown(activityOf(c.name, 1, counts))!.label;
        expect(l).toMatch(LABELS);
        expect(l.toUpperCase()).not.toContain(M);
        expect(JSON.stringify(c.input)).toContain(M);
      }
    }
  });
});
