import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  artifactPath,
  CSRF_HEADER,
  CitationNotePart,
  type CitationStatus,
  type MessagePart,
  type Run,
  type StreamEvent,
  type UploadedFile,
} from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp } from "../src/app.js";
import { ArtifactStore } from "../src/artifacts/store.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { inProcessExtractor, ocrCapability } from "../src/files/extract.js";
import { RuntimeRegistry, type RuntimeAdapter } from "../src/runtime/adapter.js";
import { ClaudeAdapter } from "../src/runtime/claude.js";
import { CODEX_MODELS, CodexAdapter } from "../src/runtime/codex.js";
import { FakeRuntime, type FakeScript, type FakeStep, defaultScript } from "../src/runtime/fake.js";
import {
  CITATION_SCENARIOS,
  FIXTURE_PAGES,
  fillRefs,
  fixtureWebWorker,
  MANY_BAD,
  MANY_PAGES,
  type CitationScenarioName,
} from "../src/runtime/fake-citations.js";
import { GUIDE_UNITS, guideAnswer, guideCalls, guideCommand } from "../src/runtime/fake-guides.js";
import { FETCH_CITE_HINT } from "../src/mcp/service.js";
import { OUR_TOOL_PREFIX } from "../src/runtime/lockdown.js";
import { RunManager } from "../src/runtime/runs.js";
import { SourceStore } from "../src/web/sources.js";
import { knownSecrets } from "../src/secrets/known.js";
import { projectPart } from "../src/shares/projection.js";
import { replayQuery, sdk, type ReplayLog } from "./helpers/claude-replay.js";
import { cx, newLog, replaySpawn } from "./helpers/codex-replay.js";
import { liveCall } from "./helpers/live-mcp.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * The citation check under the run manager (#25): every answer that used web tools or cited sources ends with
 * the server's citation note — each `[n]` with the status the server gave it, and the paragraphs without one —
 * however the run ended (also after a restart), in every runtime. The scenarios (fake-citations.ts) are the same
 * for the FakeRuntime, the e2e run and the Claude / Codex replays: conflict, insufficient sources, partial
 * missing, existing-source reuse.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "citation-runs-"));
  closers.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

const stubProxy = {
  endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
  close: async () => {},
};

/** Uploads extracted in this process (#391: file citations on every machine, as `file-tools.test.ts` does). */
const IN_PROCESS = inProcessExtractor(() => ocrCapability(path.join(os.tmpdir(), "agentlee-test-ocr-lang")));
const FIX = path.resolve(import.meta.dirname, "../../../fixtures/extract");

async function start(runtimes: RuntimeRegistry, o: { files?: boolean } = {}) {
  const db = createTestDb();
  const app = await buildApp(
    loadConfig({ NODE_ENV: "test", ...(o.files ? { DATA_DIR: path.join(tmp(), "data") } : {}) }),
    {
      db,
      logger: false,
      runtimes,
      runs: { flushMs: 0 },
      // No network: the fixture pages and searches are answered in-process; the providers' proxies are stubs.
      web: { worker: fixtureWebWorker(), fetchProxy: stubProxy as never, providers: ["duckduckgo"] },
      mcp: { skills: [SELFTEST_SKILL], egress: () => stubProxy },
      ...(o.files ? { extract: { runner: IN_PROCESS } } : {}),
    },
  );
  closers.push(() => app.close());
  const f = await createFamily(app);
  const api = (cookie: string, method: "POST" | "PATCH" | "GET", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: {
        host: "localhost:3000",
        cookie,
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  /** Sends a message (with `fileIds` attached: a run reads the files of active messages only). */
  const send = async (
    cookie: string,
    conversationId: string,
    text: string,
    runtime?: string,
    fileIds?: string[],
  ) => {
    const res = await api(cookie, "POST", `/api/conversations/${conversationId}/messages`, {
      text,
      ...(runtime ? { runtime } : {}),
      ...(fileIds ? { fileIds } : {}),
    });
    expect(res.statusCode, res.body).toBe(201);
    return waitRun(app, (res.json() as { run: Run }).run.id);
  };
  /** A fixture of `fixtures/extract` uploaded to the conversation (`start(…, { files: true })`). */
  const upload = async (cookie: string, conversationId: string, name: string) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/files`,
      headers: {
        host: "localhost:3000",
        cookie,
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(name),
        "x-upload-id": crypto.randomUUID(),
      },
      payload: fs.readFileSync(path.join(FIX, name)),
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as UploadedFile;
  };
  return { app, db, f, send, api, upload };
}

async function waitRun(app: App, id: string) {
  for (let i = 0; i < 500; i++) {
    const r = app.runs!.get(id)!;
    if (r.endedAt !== null) {
      const parts = app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[];
      const events = app.runs!.eventsAfter(id, -1).map((e) => e.data);
      const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
      return {
        run: r,
        parts,
        events,
        text,
        note: parts.find((p): p is CitationNotePart => p.type === "citation_note"),
      };
    }
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("run did not end");
}

const fake = (script: FakeScript = defaultScript) => {
  const r = new RuntimeRegistry();
  r.register(new FakeRuntime({ script, runTools: true }));
  return r;
};

type Result = Awaited<ReturnType<typeof waitRun>>;
const statuses = (r: Result) => r.note?.citations.map((c) => [c.n, c.status] as [number, CitationStatus]);
const missingText = (r: Result) => r.note?.missing.map((m) => r.text.slice(m.start, m.end));

/** What each scenario must come to, whichever runtime wrote it. */
function expectScenario(name: CitationScenarioName | "reuse-fresh", r: Result, label: string = name) {
  expect(r.run.status, label).toBe("done");
  expect(r.note, label).toBeDefined();
  // What the browser parses (Message schema): a note that does not fit would break the whole message list.
  expect(CitationNotePart.parse(r.note), label).toEqual(r.note);
  // The note is the last part and went out on the stream before `done`.
  expect(r.parts.at(-1), label).toEqual(r.note);
  expect(r.events.map((e: StreamEvent) => e.type).slice(-2), label).toEqual(["part_update", "done"]);
  switch (name) {
    case "conflict":
      expect(statuses(r), label).toEqual([
        [1, "verified"],
        [2, "verified"],
        [3, "verified"],
      ]);
      expect(
        r.note!.citations.map((c) => c.site),
        label,
      ).toEqual(["가나다 신문", "라마바 통계", "라마바 통계"]);
      expect(r.note!.citations[0]!.quote, label).toBe(
        "산업통상자원부는 10일 10월 반도체 수출이 전년 같은 달보다 32% 늘어난 142억 달러로 집계됐다고 밝혔다.",
      );
      // The heading is not checked; every paragraph has its marker.
      expect(r.note!.missing, label).toEqual([]);
      break;
    case "insufficient":
      expect(statuses(r), label).toEqual([
        [1, "verified"],
        [2, "snippet_not_found"],
        [3, "fetch_failed"],
      ]);
      expect(r.note!.citations[1]!.quote, label).toBe("전고체 배터리는 2026년 양산이 확정됐다");
      // "출처가 충분하지 않아요." is the research-mode statement, not a claim.
      expect(r.note!.missing, label).toEqual([]);
      break;
    case "partial":
      expect(statuses(r), label).toEqual([[1, "verified"]]);
      expect(missingText(r), label).toEqual([
        "업계는 내년에도 두 자릿수 증가를 예상해요.",
        "- 미국 수출 비중이 가장 컸어요",
      ]);
      break;
    case "advice":
      // #202: progress notes, the cited table, the opinion said so and the closing offer are not flagged.
      expect(statuses(r), label).toEqual([
        [1, "verified"],
        [2, "verified"],
        [3, "verified"],
      ]);
      expect(missingText(r), label).toEqual([
        "- **전망:** 업계는 내년에도 두 자릿수 증가를 예상해요",
        "미국 수출 비중이 가장 컸어요.",
      ]);
      break;
    case "lists":
      // #261: the uncited items of a list continuing at 100 and of a list of years, an uncited nested item.
      expect(statuses(r), label).toEqual([[1, "verified"]]);
      expect(missingText(r), label).toEqual([
        "101. 업계는 내년에도 두 자릿수 증가를 예상해요",
        "- 미국 수출 비중이 가장 컸어요",
        "2026. 올해도 증가가 이어질 것으로 예상돼요",
      ]);
      break;
    case "visual": {
      // #265: the cited chart and card are not flagged; the uncited sentence and the chart after it are — the chart
      // as one unit, its JSON's `[1]` no marker. Notes say how their ranges were cut (`units: 3`).
      expect(statuses(r), label).toEqual([
        [1, "verified"],
        [2, "verified"],
      ]);
      const missing = missingText(r)!;
      expect(missing[0], label).toBe("월별로 보면 이래요.");
      expect(missing[1], label).toMatch(/^```chart\n\{"type":"line"[\s\S]*\n```$/);
      expect(missing, label).toHaveLength(2);
      expect(
        r.note!.markers.map((m) => m.n),
        label,
      ).toEqual([1, 2, 2, 1]);
      expect(r.note!.units, label).toBe(3);
      break;
    }
    case "reuse":
      // Pages of the earlier answer, checked again; [3] was never cited in this answer.
      expect(statuses(r), label).toEqual([
        [1, "verified"],
        [2, "verified"],
        [3, "unknown_source"],
      ]);
      expect(
        r.note!.citations.map((c) => c.url),
        label,
      ).toEqual([FIXTURE_PAGES[0]!.url, FIXTURE_PAGES[1]!.url, null]);
      break;
    case "many":
      // Thirty sources, [7] quoting a figure its page does not have.
      expect(statuses(r), label).toEqual(
        MANY_PAGES.map((_, i) => [i + 1, i + 1 === MANY_BAD ? "snippet_not_found" : "verified"]),
      );
      expect(r.note!.markers, label).toHaveLength(30);
      expect(r.note!.missing, label).toEqual([]);
      break;
    case "recap":
      // After `conflict`: its numbers carried over and checked again; [9] was never one of them (#150).
      expect(statuses(r), label).toEqual([
        [1, "verified"],
        [2, "verified"],
        [3, "verified"],
        [9, "unknown_source"],
      ]);
      expect(
        r.note!.citations.map((c) => c.url),
        label,
      ).toEqual([FIXTURE_PAGES[0]!.url, FIXTURE_PAGES[1]!.url, FIXTURE_PAGES[1]!.url, null]);
      expect(r.note!.citations[0]!.quote, label).toBe(
        "산업통상자원부는 10일 10월 반도체 수출이 전년 같은 달보다 32% 늘어난 142억 달러로 집계됐다고 밝혔다.",
      );
      expect(r.note!.missing, label).toEqual([]);
      break;
    case "reuse-fresh":
      // No earlier sources in this conversation: nothing to reuse, nothing passes as normal.
      expect(statuses(r), label).toEqual([
        [1, "unknown_source"],
        [2, "unknown_source"],
        [3, "unknown_source"],
      ]);
      break;
    case "uncited":
      // #383: pages fetched, nothing cited — eleven numbers (one entry each, `[1]` written twice), none standing for a
      // citation of this run; a source note (the run used web tools), never `unbacked`.
      expect(statuses(r), label).toEqual(ELEVEN_UNKNOWN);
      expect(
        r.note!.citations.every((c) => c.citationId === undefined && c.sourceId === null),
        label,
      ).toBe(true);
      expect(r.note!.unbacked, label).toBeUndefined();
      expect(r.note!.markers, label).toHaveLength(12);
      expect(r.note!.missing, label).toEqual([]);
      break;
  }
}

/**
 * The `hint` of each `web_fetch` result of a run, in order (#383: `undefined` where there is none). A call's name may
 * carry our MCP server's prefix (the fake runtime's does).
 */
const fetchHints = (r: Result) => {
  const fetches = new Set(
    r.parts.flatMap((p) =>
      p.type === "tool_call" && p.name.replace(OUR_TOOL_PREFIX, "") === "web_fetch" ? [p.id] : [],
    ),
  );
  return r.parts.flatMap((p) =>
    p.type === "tool_result" && fetches.has(p.callId) ? [(p.output as { hint?: unknown } | null)?.hint] : [],
  );
};

/** The note of `uncited` (#383): numbers 1…11, each `unknown_source`. */
const ELEVEN_UNKNOWN = Array.from(
  { length: 11 },
  (_, i) => [i + 1, "unknown_source"] as [number, CitationStatus],
);

/**
 * #391 C1: an answer of `fake-guides.ts` — its four citations verified, the report it made linked by its real address
 * (`artifactPath` of the card's artifact) — and the units flagged, `{{url}}` standing for that address.
 */
function expectGuide(r: Result, flagged: readonly string[], label: string) {
  expect(r.run.status, label).toBe("done");
  expect(CitationNotePart.parse(r.note), label).toEqual(r.note);
  expect(statuses(r), label).toEqual([1, 2, 3, 4].map((n) => [n, "verified"]));
  const card = r.parts.find((p) => p.type === "artifact_ref");
  expect(card, label).toBeDefined();
  const url = artifactPath((card as { artifactId: string }).artifactId);
  expect(r.text, label).toContain(`[보고서 열기](${url})`);
  expect(missingText(r), label).toEqual(flagged.map((t) => t.replace("{{url}}", url)));
  expect(r.note!.units, label).toBe(3);
}
const G = GUIDE_UNITS;
const FEATURES = G.features.map((t) => `- ${t}`);
/**
 * The case as it was written: what the run did and its features (① — outside a box, flagged as ever). Its link line
 * (②), its note box (③) and its closing offer (④) are not: five, where it was eight.
 */
const CASE_FLAGGED = [G.report, ...FEATURES];
/** As the instructions ask (`common@16`): what the run did and the features in a note box — nothing flagged. */
const BOXED_FLAGGED: string[] = [];

describe("citation check under the run manager (#25, FakeRuntime)", () => {
  it("the four fixture scenarios: conflict, insufficient sources, partial missing, existing-source reuse", async () => {
    const { app, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    expectScenario("conflict", await send(f.cookies.owner, c.id, "/cite conflict"));
    expectScenario("reuse", await send(f.cookies.owner, c.id, "/cite reuse"));
    for (const name of ["insufficient", "partial", "advice", "lists"] as const) {
      const conv = app.conversations!.create(f.users.owner.id);
      expectScenario(name, await send(f.cookies.owner, conv.id, `/cite ${name}`));
    }
    const fresh = app.conversations!.create(f.users.owner.id);
    expectScenario("reuse-fresh", await send(f.cookies.owner, fresh.id, "/cite reuse"));
  });

  it("#383: pages fetched, numbers written, no citation registered — unknown_source each, and a refused cite is the same", async () => {
    const uncitedCalls = CITATION_SCENARIOS.uncited.calls.map((c) => ({ call: c.tool, input: c.input }));
    const script: FakeScript = (input, memory) =>
      input.text === "/uncited-refused"
        ? [
            ...uncitedCalls,
            // Refused before anything is registered (`cite_snippet_too_short`: seven characters once normalised).
            { call: "cite", input: { sourceId: "x", snippet: "일곱글자구절다" } },
            { text: CITATION_SCENARIOS.uncited.answer },
          ]
        : input.text === "/uncited-again"
          ? [{ text: CITATION_SCENARIOS.uncited.answer }]
          : defaultScript(input, memory);
    const { app, db, f, send } = await start(fake(script));
    const rowsOf = (runId: string) =>
      (db.$client.prepare("select count(*) as c from citations where run_id = ?").get(runId) as { c: number })
        .c;
    const results = (r: Result) => r.parts.flatMap((p) => (p.type === "tool_result" ? [p] : []));

    // C2 (a): three fetches that worked, no cite call, twelve markers — eleven numbers, each unknown_source.
    const c = app.conversations!.create(f.users.owner.id);
    const plain = await send(f.cookies.owner, c.id, "/cite uncited");
    expectScenario("uncited", plain);
    expect(results(plain).map((p) => p.isError ?? false)).toEqual([false, false, false]);
    expect(fetchHints(plain)).toEqual([FETCH_CITE_HINT, FETCH_CITE_HINT, FETCH_CITE_HINT]);
    expect(rowsOf(plain.run.id)).toBe(0);

    // C6 (b): a follow-up with no tool writes the same numbers again — nothing to carry (every earlier entry is
    // unknown_source), so the markers cite nothing: an `unbacked` note.
    const again = await send(f.cookies.owner, c.id, "/uncited-again");
    expect(again.note?.unbacked).toBe(true);
    expect(statuses(again)).toEqual(ELEVEN_UNKNOWN);

    // C2 (b): a refused cite registers no row — the same note as no call at all.
    const c2 = app.conversations!.create(f.users.owner.id);
    const refused = await send(f.cookies.owner, c2.id, "/uncited-refused");
    expect(results(refused).map((p) => p.isError ?? false)).toEqual([false, false, false, true]);
    expect(JSON.stringify(results(refused)[3]!.output)).toContain("cite_snippet_too_short");
    expect(rowsOf(refused.run.id)).toBe(0);
    expectScenario("uncited", refused, "uncited (refused cite)");
  });

  it("thirty sources in one answer: every number checked, the failing one kept apart (#150)", async () => {
    const { app, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, c.id, "/cite fetchmany");
    expectScenario("many", await send(f.cookies.owner, c.id, "/cite many"));
  }, 30_000); // 60 real tool calls: allow for a loaded machine

  it("a follow-up that writes the previous answer's numbers again: carried over and checked again (#150)", async () => {
    const { app, db, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    expectScenario("conflict", await send(f.cookies.owner, c.id, "/cite conflict"));
    expectScenario("recap", await send(f.cookies.owner, c.id, "/cite recap"));
    // From a carried note too: the newest earlier answer with a note is the recap itself.
    expectScenario("recap", await send(f.cookies.owner, c.id, "/cite recap"), "recap of a recap");
    // An answer without markers in between does not hide the earlier note.
    await send(f.cookies.owner, c.id, "고마워요");
    expectScenario("recap", await send(f.cookies.owner, c.id, "/cite recap"), "after a plain answer");
    // Checked again, not copied: a page whose stored text no longer has the passage is a warning now.
    db.$client
      .prepare("update sources set body = ? where conversation_id = ? and url = ?")
      .run("바뀐 본문만 남았다.", c.id, FIXTURE_PAGES[1]!.url);
    const changed = await send(f.cookies.owner, c.id, "/cite recap");
    expect(statuses(changed)).toEqual([
      [1, "verified"],
      [2, "snippet_not_found"],
      [3, "snippet_not_found"],
      [9, "unknown_source"],
    ]);
    // What it meant to quote, never a passage the page does not have.
    expect(changed.note!.citations[1]!.quote).toBe("10월 반도체 수출 증가율은 28%로");
    // A conversation without an earlier note: nothing to carry — no source, so no source note; the markers are
    // flagged unverified (`unbacked`, #185, review #190 1차).
    const fresh = app.conversations!.create(f.users.owner.id);
    const lone = await send(f.cookies.owner, fresh.id, "/cite recap");
    expect(lone.run.status).toBe("done");
    expect(lone.text).toContain("[9]");
    expect(lone.note?.unbacked).toBe(true);
    expect(statuses(lone)).toEqual([1, 2, 3, 9].map((n) => [n, "unknown_source"]));
    // A carried-over note is still found past an `unbacked` one: the newest note *with sources* is carried. The
    // middle answer's only marker, [9], was never a real citation — nothing carries, so its note is `unbacked`.
    const middle = await send(f.cookies.owner, c.id, "최신 수출은 32% 증가했다[9].");
    expect(middle.run.status).toBe("done");
    expect(middle.text).toContain("최신 수출은 32% 증가했다[9].");
    expect(middle.note?.unbacked).toBe(true);
    expect(statuses(middle)).toEqual([[9, "unknown_source"]]);
    // Without the skip, [1] would look in the middle note (no [1] there) and stay unknown.
    const past = await send(f.cookies.owner, c.id, "/cite recap");
    expect(past.run.status).toBe("done");
    expect(past.note?.unbacked).toBeUndefined();
    expect(statuses(past)?.[0]).toEqual([1, "verified"]);
  });

  it("review #186 3차: a cite input's passage is masked as it is stored, streamed and shown to a shared viewer", async () => {
    const secret = `sk-ant-citein${crypto.randomUUID().replaceAll("-", "")}`;
    knownSecrets.add(secret);
    try {
      const script: FakeScript = (input, memory) =>
        input.text === "/cite-secret"
          ? [
              {
                call: "cite",
                input: { sourceId: "made-up", snippet: `인용한 구절에 ${secret} 이 들어 있다.` },
              },
              { text: "그렇다고 해요[1]." },
            ]
          : defaultScript(input, memory);
      const { app, f, send } = await start(fake(script));
      const c = app.conversations!.create(f.users.owner.id);
      const r = await send(f.cookies.owner, c.id, "/cite-secret");
      const call = r.parts.find((p) => p.type === "tool_call" && p.name.endsWith("cite"));
      expect(JSON.stringify(call)).toContain("인용한 구절에");
      // Stored, streamed (tool_start), and as a shared viewer gets it (the same stored part, projected).
      expect(JSON.stringify(r.parts)).not.toContain(secret);
      expect(JSON.stringify(r.events)).not.toContain(secret);
      expect(JSON.stringify(projectPart(call!))).not.toContain(secret);
    } finally {
      knownSecrets.remove(secret);
    }
  });

  it("review #186 2차: an answer that numbered a list of its own ends the search — a later [1] never brings back an older source", async () => {
    const script: FakeScript = (input, memory) => {
      if (input.text === "/list")
        return [{ call: "file_list", input: {} }, { text: "목록의 첫 번째 파일이에요[1]." }];
      if (input.text === "/that-first") return [{ text: "그 첫 번째 파일은 회의록이에요[1]." }];
      if (input.text === "/list-quiet")
        return [{ call: "sources_list", input: {} }, { text: "목록을 봤어요." }];
      return defaultScript(input, memory);
    };
    const { app, f, send } = await start(fake(script));
    const c = app.conversations!.create(f.users.owner.id);
    expectScenario("conflict", await send(f.cookies.owner, c.id, "/cite conflict"));
    // Turn 2: the list's item 1 — flagged, not the web source.
    const listed = await send(f.cookies.owner, c.id, "/list");
    expect(statuses(listed)).toEqual([[1, "unknown_source"]]);
    // Turn 3, no tool: "그 첫 번째 파일" [1] — the search stops at turn 2; the web source of turn 1 is not brought back.
    const after = await send(f.cookies.owner, c.id, "/that-first");
    expect(after.note?.unbacked).toBe(true);
    expect(statuses(after)).toEqual([[1, "unknown_source"]]);
    // A list answer without any marker ends the search too.
    const c2 = app.conversations!.create(f.users.owner.id);
    expectScenario("conflict", await send(f.cookies.owner, c2.id, "/cite conflict"));
    await send(f.cookies.owner, c2.id, "/list-quiet");
    expect(statuses(await send(f.cookies.owner, c2.id, "/that-first"))).toEqual([[1, "unknown_source"]]);
    // A plain answer in between (no tool) is still looked past (normal chat: #150 behaviour unchanged).
    const c3 = app.conversations!.create(f.users.owner.id);
    expectScenario("conflict", await send(f.cookies.owner, c3.id, "/cite conflict"));
    await send(f.cookies.owner, c3.id, "고마워요");
    expect(statuses(await send(f.cookies.owner, c3.id, "/that-first"))).toEqual([[1, "verified"]]);
  });

  it("precedence (#150): once a run cites or fetches anything, every number is its own — nothing is carried", async () => {
    const recapAfterFetch: FakeScript = (input, memory) =>
      input.text === "/fetch-recap"
        ? [
            { call: "web_fetch", input: { url: FIXTURE_PAGES[2]!.url } },
            { text: CITATION_SCENARIOS.recap.answer },
          ]
        : input.text === "/refused-recap"
          ? [
              { call: "cite", input: { sourceId: "x", snippet: "짧다" } },
              { text: CITATION_SCENARIOS.recap.answer },
            ]
          : input.text === "/recap-two"
            ? [{ text: "요약하면 수출이 늘었어요[1].\n\n반도체 가격도 두 배가 됐어요." }]
            : defaultScript(input, memory);
    const { app, f, send } = await start(fake(recapAfterFetch));
    const c = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, c.id, "/cite conflict");
    // It cited two passages itself: its [3] is not the earlier answer's [3].
    expectScenario("reuse", await send(f.cookies.owner, c.id, "/cite reuse"));
    const c2 = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, c2.id, "/cite conflict");
    // It fetched a page of its own (and cited nothing): its numbers may mean that page — never shown as verified.
    const fetched = await send(f.cookies.owner, c2.id, "/fetch-recap");
    expect(statuses(fetched)).toEqual([1, 2, 3, 9].map((n) => [n, "unknown_source"]));
    // Review #153 1: a cite the server refused (too short — no row) still makes the numbers this run's.
    const c3 = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, c3.id, "/cite conflict");
    const refused = await send(f.cookies.owner, c3.id, "/refused-recap");
    expect(refused.parts.some((p) => p.type === "tool_result" && p.isError)).toBe(true);
    expect(statuses(refused)).toEqual([1, 2, 3, 9].map((n) => [n, "unknown_source"]));
    // Review #153 2: carried numbers make it an answer using sources — an uncited paragraph is flagged.
    // (Right after a note with [1] verified: after the refused run, the newest note has nothing to carry.)
    const c4 = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, c4.id, "/cite conflict");
    const twoParagraphs = await send(f.cookies.owner, c4.id, "/recap-two");
    expect(statuses(twoParagraphs)).toEqual([[1, "verified"]]);
    expect(missingText(twoParagraphs)).toEqual(["반도체 가격도 두 배가 됐어요."]);
  });

  it("#234: a run's references look up only the sources its history cites", async () => {
    const { app, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, c.id, "/cite conflict");
    const cited = new Set(
      (
        app.conversations!.messages(c.id, { limit: 50 }).flatMap((m) => m.parts) as {
          type: string;
          citations?: { sourceId: string | null }[];
        }[]
      )
        .filter((p) => p.type === "citation_note")
        .flatMap((p) => p.citations!.flatMap((x) => (x.sourceId ? [x.sourceId] : []))),
    );
    expect(cited.size).toBeGreaterThan(0);
    const spy = vi.spyOn(SourceStore.prototype, "citable");
    await send(f.cookies.owner, c.id, "고마워요");
    expect(spy).toHaveBeenCalled();
    for (const call of spy.mock.calls) {
      expect(call[1]).toBeDefined();
      for (const id of call[1]!) expect(cited.has(id)).toBe(true);
    }
    spy.mockRestore();
  });

  it("#234: web_find makes the numbers this run's and its answer one that uses web sources", async () => {
    const script: FakeScript = (input, memory) => {
      const m = /^\/find(-plain)? (\S+)$/.exec(input.text);
      if (m)
        return [
          { call: "web_find", input: { sourceId: m[2]!, query: "반도체 수출" } },
          {
            text: m[1] ? "반도체 수출이 늘었어요[1].\n\n가격도 올랐어요." : CITATION_SCENARIOS.recap.answer,
          },
        ];
      if (input.text === "/fetch-plain")
        return [{ call: "web_fetch", input: { url: FIXTURE_PAGES[0]!.url } }, { text: "페이지를 읽었어요." }];
      return defaultScript(input, memory);
    };
    const { app, f, send, api } = await start(fake(script));
    const idOf = async (conversationId: string) =>
      (
        (await api(f.cookies.owner, "GET", `/api/conversations/${conversationId}/sources`)).json() as {
          items: { id: string; kind: string }[];
        }
      ).items.find((x) => x.kind === "page")!.id;
    // After an answer with verified [1]–[3]: the passages web_find numbered are this run's — nothing carried.
    const c = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, c.id, "/cite conflict");
    const found = await send(f.cookies.owner, c.id, `/find ${await idOf(c.id)}`);
    expect(found.run.status).toBe("done");
    expect(statuses(found)).toEqual([1, 2, 3, 9].map((n) => [n, "unknown_source"]));
    // No earlier citations: still an answer using web sources — the note flags the marker and the uncited paragraph.
    const c2 = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, c2.id, "/fetch-plain");
    const plain = await send(f.cookies.owner, c2.id, `/find-plain ${await idOf(c2.id)}`);
    expect(plain.note).toBeDefined();
    expect(statuses(plain)).toEqual([[1, "unknown_source"]]);
    expect(missingText(plain)).toEqual(["가격도 올랐어요."]);
  });

  it("a source id of another conversation or another user cited through the run's token: unknown_source", async () => {
    const { app, f, send, api } = await start(fake());
    const a = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, a.id, "/cite conflict");
    const list = await api(f.cookies.owner, "GET", `/api/conversations/${a.id}/sources`);
    const id = (list.json() as { items: { id: string }[] }).items[0]!.id;
    const snippet = CITATION_SCENARIOS.conflict.calls[2]!.input.snippet as string;
    // Same user, other conversation.
    const b = app.conversations!.create(f.users.owner.id);
    const other = await send(f.cookies.owner, b.id, `/cite-id ${id} ${snippet}`);
    expect(statuses(other)).toEqual([[1, "unknown_source"]]);
    expect(other.note!.citations[0]).toMatchObject({ sourceId: null, title: null, url: null, quote: null });
    // Another user.
    const theirs = app.conversations!.create(f.users.stranger.id);
    const stranger = await send(f.cookies.stranger, theirs.id, `/cite-id ${id} ${snippet}`);
    expect(statuses(stranger)).toEqual([[1, "unknown_source"]]);
    // In its own conversation the same call is verified.
    const own = await send(f.cookies.owner, a.id, `/cite-id ${id} ${snippet}`);
    expect(statuses(own)).toEqual([[1, "verified"]]);
  });

  it("no source tool and nothing carried over: no source note; a made-up marker is flagged (#185, review #190)", async () => {
    const { app, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    // The fake echoes the message: array indexing is text — no note at all.
    const array = await send(f.cookies.owner, c.id, "배열 a[1] 은 두 번째 값");
    expect(array.run.status).toBe("done");
    expect(array.text).toContain("배열 a[1] 은 두 번째 값");
    expect(array.note).toBeUndefined();
    // A sentence-end [n] with nothing earlier under it: no sources, the marker unverified.
    const made = await send(f.cookies.owner, c.id, "최신 수출은 32% 증가했다[1].");
    expect(made.run.status).toBe("done");
    expect(made.text).toContain("최신 수출은 32% 증가했다[1].");
    expect(made.note).toMatchObject({ unbacked: true, missing: [] });
    expect(statuses(made)).toEqual([[1, "unknown_source"]]);
  });

  it("research mode feeds the instructions of the next run (and cite's rules are in them)", async () => {
    const runtimes = new RuntimeRegistry();
    const rt = new FakeRuntime({ runTools: true });
    runtimes.register(rt);
    const { app, f, send, api } = await start(runtimes);
    const c = app.conversations!.create(f.users.owner.id);
    // The owner has the finance tools too (finance@7): the research section is what is looked at.
    const sections = (r: Result) => r.run.instructions!.split(",").filter((s) => !s.startsWith("finance@"));
    expect(sections(await send(f.cookies.owner, c.id, "/cite insufficient"))).toEqual(["common@17"]);
    const on = await api(f.cookies.owner, "PATCH", `/api/conversations/${c.id}`, { researchMode: true });
    expect(on.statusCode).toBe(200);
    expect(sections(await send(f.cookies.owner, c.id, "/cite insufficient"))).toEqual([
      "common@17",
      "research@4",
    ]);
    const prompt = rt.systemPrompts.at(-1)!;
    expect(prompt).toContain("# 자료 조사 모드");
    expect(prompt).toContain("`cite`(첨부 파일은 `file_cite`)로 검증한 표시");
    expect(prompt).toContain("`sources_list`");
    await api(f.cookies.owner, "PATCH", `/api/conversations/${c.id}`, { researchMode: false });
    expect(sections(await send(f.cookies.owner, c.id, "/cite insufficient"))).toEqual(["common@17"]);
    expect(rt.systemPrompts.at(-1)).not.toContain("# 자료 조사 모드");
  });

  it("a partial answer recovered after a restart gets the citation note", async () => {
    const hang: FakeScript = (input, memory) => [
      ...defaultScript({ ...input, text: "/cite insufficient" }, memory),
      { delayMs: 60_000 },
    ];
    const { app, db, f } = await start(fake(hang));
    const c = app.conversations!.create(f.users.owner.id);
    const r = app.runs!.begin({
      conversationId: c.id,
      userId: f.users.owner.id,
      prepare: () => ({
        user: app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] }),
        assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
      }),
    });
    for (let i = 0; i < 300; i++) {
      const parts = app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[];
      if (parts.some((p) => p.type === "text" && p.text.includes("공식 발표"))) break;
      await new Promise((res) => setTimeout(res, 10));
    }
    const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
    expect(manager.recover()).toBe(1);
    expect(manager.get(r.run.id)).toMatchObject({ status: "failed", errorCode: "server_restart" });
    const parts = app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[];
    const note = parts.find((p): p is CitationNotePart => p.type === "citation_note");
    expect(note?.citations.map((x) => x.status)).toEqual(["verified", "snippet_not_found", "fetch_failed"]);
    expect(manager.eventsAfter(r.run.id, -1).map((e) => e.data.type)).toContain("part_update");
    // Recovering again (another restart) does not add a second note.
    expect(parts.filter((p) => p.type === "citation_note")).toHaveLength(1);
  });

  it("a stopped answer keeps its note too", async () => {
    const slow: FakeScript = (input, memory) => [
      ...defaultScript({ ...input, text: "/cite partial" }, memory),
      { delayMs: 5000 },
      { text: "끝" },
    ];
    const { app, f } = await start(fake(slow));
    const c = app.conversations!.create(f.users.owner.id);
    const r = app.runs!.begin({
      conversationId: c.id,
      userId: f.users.owner.id,
      prepare: () => ({
        user: app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] }),
        assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
      }),
    });
    for (let i = 0; i < 300; i++) {
      const parts = app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[];
      if (parts.some((p) => p.type === "text")) break;
      await new Promise((res) => setTimeout(res, 10));
    }
    await app.runs!.interrupt(r.run.id);
    const done = await waitRun(app, r.run.id);
    expect(done.run.status).toBe("interrupted");
    expect(missingText(done)).toEqual([
      "업계는 내년에도 두 자릿수 증가를 예상해요.",
      "- 미국 수출 비중이 가장 컸어요",
    ]);
  });

  describe("#383 C7: two numbers written after the fetches, no citation — the answer cut short", () => {
    const PARTIAL = "반도체 수출이 늘었다고 해요[1]. 증가율은 기관마다 달라요[2].";
    // The fetches of `uncited`, then only the first paragraph, then a wait the test cuts short.
    const cut =
      (rest: FakeStep[]): FakeScript =>
      () => [
        ...CITATION_SCENARIOS.uncited.calls.map((c) => ({ call: c.tool, input: c.input })),
        { text: PARTIAL },
        ...rest,
      ];
    const begin = (app: App, f: Awaited<ReturnType<typeof start>>["f"]) => {
      const c = app.conversations!.create(f.users.owner.id);
      return app.runs!.begin({
        conversationId: c.id,
        userId: f.users.owner.id,
        prepare: () => ({
          user: app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] }),
          assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
        }),
      });
    };
    const written = async (app: App, messageId: string) => {
      for (let i = 0; i < 500; i++) {
        const parts = app.conversations!.messageById(messageId)!.parts as MessagePart[];
        if (parts.some((p) => p.type === "text" && p.text.includes("[2]."))) return;
        await new Promise((res) => setTimeout(res, 10));
      }
      throw new Error("the first paragraph was never stored");
    };
    const expectTwo = (parts: MessagePart[]) => {
      const notes = parts.filter((p): p is CitationNotePart => p.type === "citation_note");
      expect(notes).toHaveLength(1);
      expect(notes[0]!.citations.map((x) => [x.n, x.status])).toEqual([
        [1, "unknown_source"],
        [2, "unknown_source"],
      ]);
      expect(notes[0]!.unbacked).toBeUndefined();
    };

    it("(a) stopped by the user", async () => {
      const { app, f } = await start(fake(cut([{ delayMs: 5000 }, { text: "끝" }])));
      const r = begin(app, f);
      await written(app, r.assistant.id);
      await app.runs!.interrupt(r.run.id);
      const done = await waitRun(app, r.run.id);
      expect(done.run.status).toBe("interrupted");
      expectTwo(done.parts);
    });

    it("(b) recovered after a restart", async () => {
      const { app, db, f } = await start(fake(cut([{ delayMs: 60_000 }])));
      const r = begin(app, f);
      await written(app, r.assistant.id);
      const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
      expect(manager.recover()).toBe(1);
      expectTwo(app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[]);
    });
  });
});

describe("#391 C1: the case — a report made from four cited passages, then its guide units (FakeRuntime)", () => {
  it("file form: an upload read, four of its passages cited, the report made — as written and as instructed", async () => {
    const { app, f, send, upload } = await start(fake(), { files: true });
    const c = app.conversations!.create(f.users.owner.id);
    const file = await upload(f.cookies.owner, c.id, "report.pdf");
    expectGuide(await send(f.cookies.owner, c.id, "/guide-file", undefined, [file.id]), CASE_FLAGGED, "file");
    const boxed = app.conversations!.create(f.users.owner.id);
    const again = await upload(f.cookies.owner, boxed.id, "report.pdf");
    expectGuide(
      await send(f.cookies.owner, boxed.id, "/guide-file boxed", undefined, [again.id]),
      BOXED_FLAGGED,
      "file boxed",
    );
  });

  it("web form (the e2e's on Linux): two pages read, four passages cited, the report made", async () => {
    const { app, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    expectGuide(await send(f.cookies.owner, c.id, "/guide-web"), CASE_FLAGGED, "web");
    const boxed = app.conversations!.create(f.users.owner.id);
    expectGuide(await send(f.cookies.owner, boxed.id, "/guide-web boxed"), BOXED_FLAGGED, "web boxed");
  });

  it("C2 through the run manager: an earlier report of this conversation, another conversation's, the store failing (e)", async () => {
    // A web page read, then a line with only the link the test gives.
    let link = "";
    const script: FakeScript = (input, memory) =>
      input.text === "/link"
        ? [
            { call: "web_fetch", input: { url: FIXTURE_PAGES[0]!.url } },
            { text: `수출이 늘었어요[1].\n\n[보고서 열기](${link})` },
          ]
        : defaultScript(input, memory);
    const { app, f, send } = await start(fake(script));
    const c = app.conversations!.create(f.users.owner.id);
    const first = await send(f.cookies.owner, c.id, "/guide-web");
    const made = (first.parts.find((p) => p.type === "artifact_ref") as { artifactId: string }).artifactId;
    link = artifactPath(made);
    // (a) An earlier answer's report, of this conversation: not only this answer's own (spec 기본값 5).
    expect(missingText(await send(f.cookies.owner, c.id, "/link"))).toEqual([]);
    // (b) Another conversation's report: flagged.
    const other = app.conversations!.create(f.users.owner.id);
    expect(missingText(await send(f.cookies.owner, other.id, "/link"))).toEqual([`[보고서 열기](${link})`]);
    // (e) The artifact store failing for it: that line flagged, the answer's one note still there (`runs.ts` never
    // reaches its catch).
    const real = ArtifactStore.prototype.get;
    const spy = vi.spyOn(ArtifactStore.prototype, "get").mockImplementation(function (
      this: ArtifactStore,
      id,
    ) {
      if (id === made) throw new Error("artifact store unavailable");
      return real.call(this, id);
    });
    try {
      const r = await send(f.cookies.owner, c.id, "/link");
      expect(r.parts.filter((p) => p.type === "citation_note")).toHaveLength(1);
      expect(missingText(r)).toEqual([`[보고서 열기](${link})`]);
      expect(spy).toHaveBeenCalledWith(made);
    } finally {
      spy.mockRestore();
    }
  });

  describe("C7: the case regenerated, stopped before its offer, recovered after a restart", () => {
    it("(a) regenerated through the real route: a new run, the same five, one note — read back as stored", async () => {
      const { app, f, send, api } = await start(fake());
      const c = app.conversations!.create(f.users.owner.id);
      const first = await send(f.cookies.owner, c.id, "/guide-web");
      expectGuide(first, CASE_FLAGGED, "first");
      const res = await api(
        f.cookies.owner,
        "POST",
        `/api/conversations/${c.id}/messages/${first.run.assistantMessageId}/regenerate`,
      );
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as { run: Run; assistant: { id: string; replaces?: string } };
      expect(body.assistant.replaces).toBe(first.run.assistantMessageId);
      const again = await waitRun(app, body.run.id);
      expectGuide(again, CASE_FLAGGED, "regenerated");
      const stored = app.conversations!.messageById(body.assistant.id)!.parts as MessagePart[];
      expect(stored.filter((p) => p.type === "citation_note")).toEqual([again.note]);
    });

    // The case's calls and its answer up to the offer, then `rest` (a wait the test cuts short).
    const cut =
      (rest: FakeStep[]): FakeScript =>
      () => {
        const g = guideCommand("/guide-web")!;
        return [
          ...g.calls.map((c) => ({ call: c.tool, input: c.input })),
          { textRefs: g.answer.slice(0, g.answer.lastIndexOf(G.offer)) },
          ...rest,
        ];
      };
    const begin = (app: App, f: Awaited<ReturnType<typeof start>>["f"]) => {
      const c = app.conversations!.create(f.users.owner.id);
      return app.runs!.begin({
        conversationId: c.id,
        userId: f.users.owner.id,
        prepare: () => ({
          user: app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] }),
          assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
        }),
      });
    };
    const written = async (app: App, messageId: string) => {
      for (let i = 0; i < 1000; i++) {
        const parts = app.conversations!.messageById(messageId)!.parts as MessagePart[];
        if (parts.some((p) => p.type === "text" && p.text.includes(G.note))) return;
        await new Promise((res) => setTimeout(res, 10));
      }
      throw new Error("the answer up to its offer was never stored");
    };
    /** The stored answer: one note, and what it flags — the same rules on the text written so far. */
    const flaggedOf = (parts: MessagePart[]) => {
      const notes = parts.filter((p): p is CitationNotePart => p.type === "citation_note");
      expect(notes).toHaveLength(1);
      const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
      expect(text).not.toContain(G.offer);
      return notes[0]!.missing.map((m) => text.slice(m.start, m.end));
    };

    it("(b) stopped before the offer", async () => {
      const { app, f } = await start(fake(cut([{ delayMs: 5000 }, { text: G.offer }])));
      const r = begin(app, f);
      await written(app, r.assistant.id);
      await app.runs!.interrupt(r.run.id);
      const done = await waitRun(app, r.run.id);
      expect(done.run.status).toBe("interrupted");
      expect(flaggedOf(done.parts)).toEqual(CASE_FLAGGED);
    });

    it("(c) recovered after a restart", async () => {
      const { app, db, f } = await start(fake(cut([{ delayMs: 60_000 }])));
      const r = begin(app, f);
      await written(app, r.assistant.id);
      const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
      expect(manager.recover()).toBe(1);
      const parts = app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[];
      expect(flaggedOf(parts)).toEqual(CASE_FLAGGED);
      // Recovering again (another restart) adds no second note.
      expect(new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents).recover()).toBe(0);
      expect(flaggedOf(app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[])).toEqual(
        CASE_FLAGGED,
      );
    });
  });
});

// ---- both runtimes ------------------------------------------------------------------------------------------

/** One scenario as the runtime's recorded protocol: real calls of our tools, then the answer. */
const claudeTurn = (name: CitationScenarioName): SDKMessage[] => [
  sdk.init({ session: crypto.randomUUID() }),
  ...CITATION_SCENARIOS[name].calls.map(
    (c, i) => liveCall(String(i), c.tool, c.input) as unknown as SDKMessage,
  ),
  sdk.delta(CITATION_SCENARIOS[name].answer),
  sdk.result(),
];
const codexTurn = (name: CitationScenarioName) => ({
  threadId: cx.threadId,
  turnId: cx.turnId,
  messages: [
    ...CITATION_SCENARIOS[name].calls.map(
      (c, i) => liveCall(String(i), c.tool, c.input) as unknown as Record<string, unknown>,
    ),
    cx.delta(CITATION_SCENARIOS[name].answer),
    cx.usage(cx.tokens(10, 0, 2), cx.tokens(10, 0, 2)),
    cx.completed("completed"),
  ],
});
const NAMES = Object.keys(CITATION_SCENARIOS) as CitationScenarioName[];

/**
 * #391 C1: the case's turn in each runtime — the upload read and four of its passages cited live, the report made
 * live, and the answer with the address that `artifact_create` gave (`{{$6.url}}`, filled in as the replay plays it).
 */
const GUIDE = "/guide-file";
const guideClaudeTurn = (): SDKMessage[] => [
  sdk.init({ session: crypto.randomUUID() }),
  ...guideCalls("file").map((c, i) => liveCall(String(i), c.tool, c.input) as unknown as SDKMessage),
  sdk.delta(guideAnswer("file")),
  sdk.result(),
];
const guideCodexTurn = () => ({
  threadId: cx.threadId,
  turnId: cx.turnId,
  messages: [
    ...guideCalls("file").map(
      (c, i) => liveCall(String(i), c.tool, c.input) as unknown as Record<string, unknown>,
    ),
    cx.delta(guideAnswer("file")),
    cx.usage(cx.tokens(10, 0, 2), cx.tokens(10, 0, 2)),
    cx.completed("completed"),
  ],
});

/**
 * #391 D1 (review 1): an answer with what `artifact_create` answered — its address (a string), its version (a count)
 * and a path that leads nowhere — filled in by the one rule of the FakeRuntime and the replays (`fillRefs`).
 */
const REFS = "/guide-refs";
const REFS_CALL = {
  tool: "artifact_create",
  input: { kind: "markdown", title: "참조 확인", content: "# 참조 확인" },
} as const;
const REFS_TEXT = "[열기]({{$0.url}}) · {{$0.version}}판 · {{$0.nowhere}}";
const refsClaudeTurn = (): SDKMessage[] => [
  sdk.init({ session: crypto.randomUUID() }),
  liveCall("0", REFS_CALL.tool, REFS_CALL.input) as unknown as SDKMessage,
  sdk.delta(REFS_TEXT),
  sdk.result(),
];
const refsCodexTurn = () => ({
  threadId: cx.threadId,
  turnId: cx.turnId,
  messages: [
    liveCall("0", REFS_CALL.tool, REFS_CALL.input) as unknown as Record<string, unknown>,
    cx.delta(REFS_TEXT),
    cx.usage(cx.tokens(10, 0, 2), cx.tokens(10, 0, 2)),
    cx.completed("completed"),
  ],
});

const unwired = (a: RuntimeAdapter): RuntimeAdapter => ({
  id: a.id,
  capabilities: () => ({ ...a.capabilities(), needsConnection: false }),
  start: (c) => a.start(c),
  resume: (id, c) => a.resume(id, c),
});

function claude(): RuntimeAdapter {
  const root = tmp();
  const log: ReplayLog = { options: [], prompts: [], interrupts: 0, closes: 0 };
  return new ClaudeAdapter({
    connection: () => ({
      id: "c1",
      dir: path.join(root, "conn"),
      auth: { kind: "api_key", apiKey: "sk-ant-api03-TESTKEY-" + "x".repeat(20) },
    }),
    query: replayQuery(
      {
        ...Object.fromEntries(NAMES.map((n) => [`/cite ${n}`, claudeTurn(n)])),
        [GUIDE]: guideClaudeTurn(),
        [REFS]: refsClaudeTurn(),
      },
      log,
      1,
    ),
    spawn: () => {
      throw new Error("not spawned in replay");
    },
  });
}

function codex(): RuntimeAdapter {
  const root = tmp();
  return new CodexAdapter({
    connection: () => ({
      id: "c1",
      dir: path.join(root, "conn"),
      auth: { kind: "api_key", apiKey: "sk-proj-TESTKEY" + "x".repeat(30) },
    }),
    spawn: replaySpawn(
      {
        ...Object.fromEntries(NAMES.map((n) => [`/cite ${n}`, codexTurn(n)])),
        [GUIDE]: guideCodexTurn(),
        [REFS]: refsCodexTurn(),
      },
      newLog(),
      { delayMs: 1 },
    ),
    bundledCatalog: async () => ({
      models: CODEX_MODELS.map((m) => ({ slug: m.id, tool_mode: "code_mode_only", base_instructions: "x" })),
    }),
    executable: "/nonexistent/codex",
  });
}

describe("the same citation scenarios in both runtimes (#25 completion criterion, 수용 기준 11)", () => {
  it(
    "Claude Code and Codex: real cite calls through our MCP server, the same note for each scenario",
    { tags: ["slow"], timeout: 60_000 },
    async () => {
      const runtimes = new RuntimeRegistry();
      runtimes.register(unwired(claude()));
      runtimes.register(unwired(codex()));
      const { app, f, send } = await start(runtimes);
      const notes: Record<string, unknown[]> = {};
      for (const rt of ["claude-code", "codex"]) {
        const c = app.conversations!.create(f.users.owner.id);
        const conflict = await send(f.cookies.owner, c.id, "/cite conflict", rt);
        expect(conflict.run.runtime).toBe(rt);
        // The tools really answered through our MCP server.
        const results = conflict.parts.flatMap((p) => (p.type === "tool_result" ? [p] : []));
        expect(
          results.map((o) => o.isError ?? false),
          rt,
        ).toEqual([false, false, false, false, false]);
        expectScenario("conflict", conflict, `${rt} conflict`);
        const reuse = await send(f.cookies.owner, c.id, "/cite reuse", rt);
        expectScenario("reuse", reuse, `${rt} reuse`);
        // A follow-up that cites nothing (#150): the conflict answer's numbers carried over.
        const recapConv = app.conversations!.create(f.users.owner.id);
        await send(f.cookies.owner, recapConv.id, "/cite conflict", rt);
        const recap = await send(f.cookies.owner, recapConv.id, "/cite recap", rt);
        expectScenario("recap", recap, `${rt} recap`);
        const rest = [recap];
        for (const name of ["insufficient", "partial", "advice", "many", "visual", "uncited"] as const) {
          const conv = app.conversations!.create(f.users.owner.id);
          if (name === "many") await send(f.cookies.owner, conv.id, "/cite fetchmany", rt);
          const r = await send(f.cookies.owner, conv.id, `/cite ${name}`, rt);
          expectScenario(name, r, `${rt} ${name}`);
          if (name === "uncited")
            // C8 (#383): each page the run read says how to cite it — the same fixed words in both runtimes.
            expect(fetchHints(r), `${rt} uncited hints`).toEqual([
              FETCH_CITE_HINT,
              FETCH_CITE_HINT,
              FETCH_CITE_HINT,
            ]);
          rest.push(r);
        }
        // Source ids differ per conversation; everything else is the same in both runtimes.
        notes[rt] = [conflict, reuse, ...rest].map((r) =>
          JSON.parse(
            JSON.stringify(r.note, (k, v: unknown) =>
              (k === "sourceId" || k === "citationId") && v ? "<id>" : v,
            ),
          ),
        );
      }
      expect(notes.codex).toEqual(notes["claude-code"]);
    },
  );
});

describe("#391 C1: the case in both runtimes (수용 기준 11)", () => {
  it(
    "Claude Code and Codex: the upload read and cited live, the report's real address in the answer — the same note",
    { timeout: 30_000 },
    async () => {
      const runtimes = new RuntimeRegistry();
      runtimes.register(unwired(claude()));
      runtimes.register(unwired(codex()));
      const { app, f, send, upload } = await start(runtimes, { files: true });
      const notes: Record<string, unknown> = {};
      for (const rt of ["claude-code", "codex"]) {
        const c = app.conversations!.create(f.users.owner.id);
        const file = await upload(f.cookies.owner, c.id, "report.pdf");
        const r = await send(f.cookies.owner, c.id, GUIDE, rt, [file.id]);
        expect(r.run.runtime).toBe(rt);
        // Every call answered through our MCP server: the list, the read, four citations and the report.
        expect(
          r.parts.flatMap((p) => (p.type === "tool_result" ? [p.isError ?? false] : [])),
          rt,
        ).toEqual(Array.from({ length: 7 }, () => false));
        expectGuide(r, CASE_FLAGGED, rt);
        // The upload's and the rows' ids differ per run; everything else is the same in both runtimes.
        notes[rt] = JSON.parse(
          JSON.stringify(r.note, (k, v: unknown) =>
            (k === "fileId" || k === "fileRevision" || k === "citationId") && v ? "<id>" : v,
          ),
        );
      }
      expect(notes.codex).toEqual(notes["claude-code"]);
    },
  );

  it("D1 (review 1): `fillRefs` — a string as it is, a finite count as its digits, anything else as written", () => {
    const outputs: Record<string, unknown> = {
      "0": { url: "/a/x", n: 3, empty: "", nan: Number.NaN, inf: Infinity, o: { k: 1 }, yes: true },
    };
    const refs =
      "{{$0.url}}|{{$0.n}}|{{$0.empty}}|{{$0.nan}}|{{$0.inf}}|{{$0.o}}|{{$0.yes}}|{{$0.none}}|{{$1.url}}";
    expect(fillRefs(refs, (id) => outputs[id])).toBe(
      "/a/x|3||{{$0.nan}}|{{$0.inf}}|{{$0.o}}|{{$0.yes}}|{{$0.none}}|{{$1.url}}",
    );
    // A value is written as it is — no replacement patterns in it.
    expect(fillRefs("{{$0.s}}", () => ({ s: "$& $1" }))).toBe("$& $1");
  });

  it(
    "D1 (review 1): the FakeRuntime and both replays fill an answer's references alike — an address, a count",
    { timeout: 30_000 },
    async () => {
      // The answer with the address the call made standing as `<url>` (it differs per run).
      const written = (r: Result) => {
        const card = r.parts.find((p) => p.type === "artifact_ref") as { artifactId: string } | undefined;
        expect(card).toBeDefined();
        return r.text.replace(artifactPath(card!.artifactId), "<url>");
      };
      const expected = "[열기](<url>) · 1판 · {{$0.nowhere}}";
      const runtimes = new RuntimeRegistry();
      runtimes.register(unwired(claude()));
      runtimes.register(unwired(codex()));
      const replays = await start(runtimes);
      for (const rt of ["claude-code", "codex"]) {
        const c = replays.app.conversations!.create(replays.f.users.owner.id);
        const r = await replays.send(replays.f.cookies.owner, c.id, REFS, rt);
        expect(r.run.runtime).toBe(rt);
        expect(written(r), rt).toBe(expected);
      }
      const script: FakeScript = (input, memory) =>
        input.text === REFS
          ? [{ call: REFS_CALL.tool, input: { ...REFS_CALL.input } }, { textRefs: REFS_TEXT }]
          : defaultScript(input, memory);
      const faked = await start(fake(script));
      const c = faked.app.conversations!.create(faked.f.users.owner.id);
      expect(written(await faked.send(faked.f.cookies.owner, c.id, REFS)), "fake").toBe(expected);
    },
  );
});
