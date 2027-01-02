import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RESEARCH_LIMITS, type MessagePart } from "@agentlee/shared";
import { ArtifactStore } from "../artifacts/store.js";
import { UserStore } from "../auth/users.js";
import { AppEvents } from "../events.js";
import { CitationStore } from "../citations/store.js";
import { REPO_ROOT } from "../config.js";
import { ConversationStore } from "../conversations/store.js";
import { openDb, runMigrations } from "../db/client.js";
import { McpTokens } from "../isolation/tokens.js";
import { McpService } from "../mcp/service.js";
import { RuntimeRegistry } from "../runtime/adapter.js";
import { SourceStore } from "../web/sources.js";
import { realClock } from "./clock.js";
import { ResearchEngine } from "./engine.js";
import type { Call, Guard } from "./eval-guard.js";
import { resultOf, ResearchStore } from "./store.js";

/**
 * The writing stage of a 깊이 조사 run again on fixed, made-up notes (#749, docs/ops.md §50.8): a job stopped right before
 * writing is put in a database of its own, and the engine of *this checkout* resumes it — outline, writer, the
 * server's checks, the report — as it does after a restart. So the version measured is the code it is run from.
 */
/** `any`: patterns, looked for in the text without its spaces, commas, emphasis and `[1]` (`hits` of eval-count.ts). */
const Words = z.object({ id: z.string(), any: z.array(z.string().min(1)).min(1) });
/** Sources disagree · one release copied · no answer · near in words only · another range or day · few against. */
export const TRAPS = ["conflict", "copies", "no_answer", "near", "range", "minority"] as const;
export const EvalCase = z.object({
  id: z.string(),
  /** The main one first. */
  traps: z.array(z.enum(TRAPS)).min(2).max(3),
  question: z.string(),
  title: z.string(),
  subQuestions: z.array(z.string()).min(2).max(6),
  /** `more`: what the page says around the quotes. */
  pages: z.record(z.string(), z.object({ url: z.string(), title: z.string(), more: z.string() })),
  /** `q`: the sub-question's number. */
  notes: z.array(z.object({ q: z.number(), page: z.string(), claim: z.string(), quote: z.string() })),
  /** Of more than 45 notes, those the writer was not given when this was written; kept whatever a version picks. */
  unpicked: z.array(z.number()).optional(),
  /** What a good report says with the note it is of, and what shows that a trap caught it. */
  must: z.array(Words.extend({ note: z.number() })),
  mustNot: z.array(Words),
  criteria: z.array(z.object({ id: z.string(), ask: z.string(), pass: z.string() })),
  /** Written by hand, one with errors planted: of `mustNot`, the ids it has to be caught at. */
  samples: z.object({ good: z.string(), bad: z.string(), planted: z.array(z.string()) }).optional(),
});
export type EvalCase = z.infer<typeof EvalCase>;

export function loadCases(dir = path.join(REPO_ROOT, "fixtures/research-eval")) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const texts = files.sort().map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
  const cases = texts.map((t) => EvalCase.parse(JSON.parse(t)));
  // What a report is written from, and no more: what it is counted by is read anew for both versions.
  const from = cases.map(({ id, question, title, subQuestions, pages, notes }) => {
    return [id, question, title, subQuestions, pages, notes];
  });
  const hash = crypto.createHash("sha256").update(JSON.stringify(from)).digest("hex").slice(0, 16);
  return { cases, hash };
}

const TODAY = Date.parse("2026-12-01T09:00:00+09:00");

export type Written = {
  case: string;
  /** As the app stores it; empty with the reason in `error`. */
  report: string;
  error?: string;
  removed: number;
  timedOut?: boolean;
  ms: number;
  steps: Call[];
};

export async function writeCase(
  c: EvalCase,
  guard: Guard,
  set: { model: string; effort: string },
): Promise<Written> {
  const db = openDb(":memory:");
  runMigrations(db);
  const users = new UserStore(db, new AppEvents());
  const conversations = new ConversationStore(db);
  const [sources, citations, artifacts] = [new SourceStore(db), new CitationStore(db), new ArtifactStore(db)];
  const [store, mcpTokens, registry] = [new ResearchStore(db), new McpTokens(), new RuntimeRegistry()];
  // Whatever tool a version offers its steps: nothing is asked for outside.
  const worker = async () => ({ ok: false as const, code: "web_failed" as const });
  const mcp = new McpService(mcpTokens, users, {
    skills: [],
    web: { sources, citations, providers: [], worker },
  });
  registry.register(guard);
  const model = guard.capabilities().models.find((m) => m.id === set.model);
  if (!model) throw new Error("no_model");

  // The job as its checkpoint is right before writing.
  const person = { email: "eval@example.com", name: "사용자", role: "member" as const, passwordHash: "-" };
  const ownerId = users.create(person).id;
  const conversationId = conversations.create(ownerId).id;
  const id = crypto.randomUUID();
  const card: MessagePart[] = [{ type: "research", jobId: id }];
  const messageId = conversations.append(conversationId, { role: "assistant", parts: card }).id;
  const ids = new Map(
    Object.entries(c.pages).map(([key, { url, title, more }]) => {
      const body = [...c.notes.filter((n) => n.page === key).map((n) => n.quote), more].join("\n\n");
      const page = { url, finalUrl: url, title, site: new URL(url).host, contentType: "text/html", body };
      const scope = { userId: ownerId, conversationId, runId: `research:${id}:q1` };
      return [key, sources.addPage(scope, { ...page, truncated: false })!.id];
    }),
  );
  const notes = c.notes.map(({ q, page, claim, quote }, i) => {
    return { q, id: `n${i + 1}`, claim, quote, sourceId: ids.get(page)!, title: c.pages[page]!.title };
  });
  const plan = c.subQuestions.map((question, i) => ({ id: `q${i + 1}`, question, scope: "web" as const }));
  const questions = plan.map((p, i) => {
    const found = notes.filter((n) => n.q === i + 1);
    return { ...p, round: 0, status: "done" as const, sources: 0, dropped: 0, found };
  });
  const asked = { question: c.question, fileIds: [], backend: "claude" as const };
  store.create({ id, conversationId, ownerId, messageId, ...asked });
  const t0 = Date.now();
  // The day the made-up papers are of, whenever it is run: the instructions tell the model the date.
  const clock = { ...realClock, now: () => TODAY + Date.now() - t0 };
  store.update(id, {
    status: "writing",
    plan: { title: c.title, subQuestions: plan, estimateMinutes: 15, backend: "claude" },
    state: { stage: "write", round: 0, reflected: 0, questions, timedOut: false, scopes: ["web"] },
    approvedAt: TODAY,
    // As much time as a job has whose research took all of its own.
    deadlineAt: TODAY + RESEARCH_LIMITS.totalMs - RESEARCH_LIMITS.researchMs,
  });

  const before = guard.calls.length;
  const connection = { connectionId: "eval", connectionVersion: null, useShared: false };
  const engine = new ResearchEngine({
    ...{ db, store, conversations, registry, users, mcp, mcpTokens, citations, sources, artifacts, clock },
    access: { resolve: () => ({ model, effort: set.effort, ...connection }) },
    notifications: () => undefined,
  });
  const onAbort = () => void engine.shutdown();
  guard.signal.addEventListener("abort", onAbort);
  try {
    engine.recover();
    await engine.idle();
    const row = engine.get(id)!;
    const r = resultOf(row);
    // The writer failed and the app gave the passages themselves, or not all was asked: no report of this version.
    const ok = r && !r.fallback && !guard.unfinished;
    const report = (ok && artifacts.version(r.artifactId, r.version)?.content) || "";
    const error = report ? {} : { error: guard.stopped ?? row.errorCode ?? "no_report" };
    const { removed = 0, timedOut = false } = r ?? {};
    const [ms, steps] = [Date.now() - t0, guard.calls.slice(before)];
    return { case: c.id, ...error, report, removed, timedOut, ms, steps };
  } finally {
    guard.signal.removeEventListener("abort", onAbort);
    await engine.shutdown();
    await mcp.close();
    db.$client.close();
  }
}
