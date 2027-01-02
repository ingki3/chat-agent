import {
  DISCUSSION_LIMITS,
  DiscussionAnswer,
  DiscussionAsk,
  DiscussionMaterial,
  DiscussionPlan,
  DiscussionTurn,
  foundAs,
  gatheredAt,
  gatherLines,
  knownRefs,
  nameKey,
  personName,
  received,
  RESEARCH_ENDED,
  type DiscussionJob,
  type MessagePart,
  type ResearchErrorCode,
  type ResearchStatus,
} from "@agentlee/shared";
import { ArtifactError, type ArtifactStore } from "../artifacts/store.js";
import type { ConversationStore } from "../conversations/store.js";
import type { Db } from "../db/client.js";
import { seoulDate } from "../instructions/assemble.js";
import { KNOWN_PLACEHOLDER, scrubKnown } from "../secrets/known.js";
import { SecretBlocked, storedJson } from "../secrets/serialized.js";
import type { Clock } from "./clock.js";
import { anySignal, pool } from "./concurrency.js";
import {
  CLOSING_MISSING,
  closingTurn,
  discussionPlanTurn,
  gatherTurn,
  parseDiscussionPlan,
  personTurn,
  readAnswer,
  readAsk,
  readClosing,
  readTurn,
  renderDiscussion,
  type DiscussionPromptId,
} from "./discussion-text.js";
import { filesAs, filesOf, type FilesGiven } from "./discussion-files.js";
import type { Live, RunCtx } from "./engine.js";
import type { StepResult } from "./step.js";
import {
  fileIdsOf,
  shown as activityShown,
  type DiscussionState,
  type JobPatch,
  type LiveProgress,
  type ResearchJobRow,
  type ResearchStore,
} from "./store.js";

/**
 * 토론 (#665, docs/decisions/discussion.md): the stages of a job of `kind: "discussion"`, run by the 깊이 조사 engine (its
 * deadline, its stop, its restart, its saves). `planning`: the plan, or one question back. `researching`: what is
 * gathered on the web, if it was approved so (#721 C14), then the first opinions, asking, answering and revising, each
 * person once per stage, a stage only once the one before it is over. `writing`: the closing, then the record document,
 * the card's message and `done` in one transaction. No step but the gathering has a tool. Only a text whose step ended by itself
 * is one: what a limit, an error or a stop cut off is not written (`missing`). A page is told of nothing that is not
 * saved. The files sent with the topic are given to who plans and who talks, never to who gathers or closes (C19, C20).
 */
export type DiscussionHost = {
  db: Db;
  clock: Clock;
  store: ResearchStore;
  conversations: ConversationStore;
  artifacts: ArtifactStore;
  /** The planning stage's time, all of it. */
  planMs: number;
  stepCtx(row: ResearchJobRow): RunCtx | ResearchErrorCode;
  step(
    row: ResearchJobRow,
    ctx: RunCtx,
    s: {
      name: string;
      prompt: Exclude<DiscussionPromptId, "gather">;
      text: () => string;
      ms: number;
      signal: AbortSignal;
    },
  ): Promise<StepResult>;
  /** The one step with tools (#721 C15): the web's that the owner has. None of them: it is not asked. */
  gather(
    row: ResearchJobRow,
    ctx: RunCtx,
    s: { text: () => string; ms: number; signal: AbortSignal; live: Live },
  ): Promise<
    (Pick<DiscussionMaterial, "items"> & { lines: ReadonlySet<unknown>; step: StepResult }) | undefined
  >;
  /** The files sent with the topic (#721 C19), for one step: `readFiles`; undefined: there are none. */
  files(row: ResearchJobRow, ms: number, signal: AbortSignal): Promise<(() => FilesGiven) | undefined>;
  save(id: string, patch: JobPatch, from: readonly ResearchStatus[], live: Live): boolean;
  fail(id: string, code: ResearchErrorCode, live: Live): void;
  /** Whether `live` is still the job's own execution, not stopped. */
  current(id: string, live: Live): boolean;
  cardHolds(messageId: string, jobId: string): boolean;
  /** Saved as done: the card, the log and the owner's notice. */
  finished(row: ResearchJobRow, title: string): void;
};

/** The plan and checkpoint of a 토론's row; anything that cannot be read is no plan, and no texts. */
export function discussionPlanOf(row: Pick<ResearchJobRow, "plan">): DiscussionPlan | null {
  const p = DiscussionPlan.safeParse(json(row.plan));
  return p.success ? p.data : null;
}
type People = DiscussionPlan["people"];
/**
 * The people as they are shown, everywhere: their names masked — and one of several whose name, or that with its number,
 * cannot stand as it is (or was masked as stored) is `참여자 N` by the place, a whole name: nothing is put after it.
 */
export function maskedPeople(people: People, opts?: { tail: boolean }): People {
  const taken = new Set(people.map((p) => nameKey(personName(p))));
  const stays = (s: string) => !s.includes(KNOWN_PLACEHOLDER) && scrubKnown(s, opts) === s;
  return people.map(({ no, ...p }, i) => {
    if (!no) return { ...p, name: scrubKnown(p.name, opts) };
    if (stays(p.name) && stays(personName({ ...p, no }))) return { ...p, no };
    let n = i + 1;
    // Somebody's name: the next that is nobody's, nor can be another place's.
    while (taken.has(`참여자 ${n}`)) n += people.length;
    return { ...p, name: `참여자 ${n}` };
  });
}
export function discussionStateOf(row: Pick<ResearchJobRow, "state">): DiscussionState {
  const s = json(row.state) as Partial<DiscussionState> | null;
  const turns = DiscussionTurn.array().safeParse(s?.turns);
  const asks = DiscussionAsk.array().safeParse(s?.asks);
  const answers = DiscussionAnswer.array().safeParse(s?.answers);
  const talked = asks.success && answers.success;
  const found = DiscussionMaterial.safeParse(s?.material);
  return {
    turns: turns.success ? turns.data : [],
    asks: talked ? asks.data : null,
    answers: talked ? answers.data : null,
    ...(found.success && { material: found.data }),
    ...(typeof s?.files === "number" && { files: s.files }),
    closing: s?.closing === true,
    document: s?.document === true,
  };
}
/** All that a question's names are read by: who is called what, in this order. */
const calledBy = (people: People) => JSON.stringify(people.map((p) => [p.id, p.name, p.no]));
const json = (text: string | null): unknown => {
  try {
    return JSON.parse(text ?? "null");
  } catch {
    return null;
  }
};

const nothing = { after: null, items: [], found: 0, cut: false };
/** Everyone's texts, in the order they are read, none written yet; and what is to be gathered before them. */
export const firstState = (plan: DiscussionPlan, files?: number): DiscussionState => ({
  turns: ([1, 3] as const).flatMap((round) =>
    plan.people.map((p): DiscussionTurn => ({
      person: p.id,
      round,
      status: "waiting",
      line: "",
      body: "",
      changed: "",
      objection: "",
    })),
  ),
  asks: plan.people.map((p) => ({ person: p.id, status: "waiting", parts: [] })),
  answers: plan.people.map((p) => ({ person: p.id, status: "waiting", parts: [] })),
  ...(plan.gather !== undefined && { material: { status: "waiting", ...nothing } }),
  ...(files !== undefined && { files }),
  closing: false,
  document: false,
});

/**
 * Everything a step's turn and the document are made of: the job as it is saved, never as it is held here, and masked
 * as it is saved (`storedJson`) — so a step is given the same before a restart and after it.
 */
function material(row: ResearchJobRow | undefined) {
  const plan = row && discussionPlanOf(row);
  if (!plan) throw new Error("the discussion is gone");
  const { turns, asks, answers, material: found } = discussionStateOf(row);
  const masked = storedJson({
    question: row.question,
    clarify:
      row.clarifyQuestion && row.clarifyAnswer
        ? { question: row.clarifyQuestion, answer: row.clarifyAnswer }
        : null,
    plan: { ...plan, people: maskedPeople(plan.people) },
    turns,
    asks: asks ?? [],
    answers: answers ?? [],
    ...(found && { material: found }),
  });
  if (!masked.ok) throw new SecretBlocked();
  return masked.value;
}

export class Discussion {
  constructor(private readonly h: DiscussionHost) {}

  /**
   * The plan, or one question back — which only the first answer may be. A finished answer that is neither is asked for
   * once more, in what is left of the same time: that one is a plan, or the job fails (C3).
   */
  async plan(row: ResearchJobRow, live: Live): Promise<void> {
    const { clock } = this.h;
    const t0 = clock.now();
    const end = clock.monotonic() + this.h.planMs;
    const clarify =
      row.clarifyQuestion && row.clarifyAnswer
        ? { question: row.clarifyQuestion, answer: row.clarifyAnswer }
        : null;
    const state = discussionStateOf(row);
    for (const again of [false, true]) {
      const files = await this.h.files(row, end - clock.monotonic(), live.abort.signal);
      if (live.abort.signal.aborted) return;
      const ctx = this.h.stepCtx(row);
      if (typeof ctx === "string") return this.h.fail(row.id, ctx, live);
      const ms = end - clock.monotonic();
      if (ms <= 0) break;
      let late = false;
      const r = await this.h.step(row, ctx, {
        name: `${again ? "replan" : "plan"}:${t0}`,
        prompt: "plan",
        // Called when all is ready, right before the model is asked: not once the time is gone.
        text: () => {
          late = clock.monotonic() >= end;
          if (late) throw new Error("no time left for the plan");
          const given = files?.();
          if (given) state.files = filesAs(given.files);
          return discussionPlanTurn({ question: row.question, clarify }, again, given);
        },
        ms,
        signal: live.abort.signal,
      });
      if (live.abort.signal.aborted) return;
      if (late) break;
      if (r.ended === "failed") return this.h.fail(row.id, r.error ?? "runtime_error", live);
      // Only an answer its model finished is read (C15), as of its texts.
      if (r.ended !== "done") break;
      const made = parseDiscussionPlan(r.text, { mayClarify: !again && !row.clarifyQuestion });
      if (!made) continue;
      const activeMs = row.activeMs + (clock.now() - t0);
      const patch: JobPatch =
        made.kind === "clarify"
          ? { status: "clarifying", clarifyQuestion: made.question, activeMs }
          : { status: "awaiting_approval", plan: made.plan, activeMs };
      if (state.files !== undefined) patch.state = state;
      return void this.h.save(row.id, patch, ["planning"], live);
    }
    this.h.fail(row.id, "plan_failed", live);
  }

  /** The gathering, once (#721 C15–C17); whether the discussion goes on after it. */
  private async gather(
    row: ResearchJobRow,
    live: Live,
    state: DiscussionState,
    left: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const fail = (code: ResearchErrorCode) => {
      this.h.fail(row.id, code, live);
      return false;
    };
    const save = () => this.h.save(row.id, { state }, ["researching"], live);
    let error: ResearchErrorCode | undefined;
    // Gathered before a restart: as it was.
    if (state.material?.status !== "done") {
      const ctx = this.h.stepCtx(row);
      if (typeof ctx === "string") return fail(ctx);
      state.material = { status: "running", ...nothing };
      if (!save()) return fail("runtime_error");
      let sought: string[] = [];
      const made = await this.h.gather(row, ctx, {
        text: () => {
          const given = material(this.h.store.get(row.id));
          sought = gatherLines(given.plan.gather ?? "");
          // Who asked back may have read the files: only what the user wrote goes where there are tools (C20).
          return gatherTurn(given, !fileIdsOf(row).length);
        },
        ms: Math.min(DISCUSSION_LIMITS.gatherMs, left),
        signal,
        live,
      });
      if (live.abort.signal.aborted) return false;
      error = made?.step.error;
      state.material = {
        status: "done",
        after: Math.min(
          DISCUSSION_LIMITS.totalMs / 1000,
          Math.max(0, Math.floor(this.h.clock.now() / 1000) - Math.floor(row.approvedAt! / 1000)),
        ),
        items: made?.items ?? [],
        found: foundAs(sought.map((_, i) => !!made?.lines.has(i + 1))),
        cut: !!made && made.step.ended !== "done",
      };
      if (!save()) return fail("runtime_error");
    }
    return state.material.items.length > 0 || fail(error ?? "no_findings");
  }

  /** The gathering and the four stages before the closing. */
  async talk(row: ResearchJobRow, live: Live): Promise<void> {
    const { clock } = this.h;
    const plan = discussionPlanOf(row);
    if (!plan || row.deadlineAt === null) return this.h.fail(row.id, "runtime_error", live);
    const state = discussionStateOf(row);
    const { turns, asks, answers } = state;
    // Approved before people asked each other (#721): it cannot go on as it was begun. What was written stays.
    if (!asks || !answers) return this.h.fail(row.id, "server_restart", live);
    // A restart: what was being written is written again from its start; what is saved stays as it is.
    for (const t of [...turns, ...asks, ...answers]) if (t.status === "running") t.status = "waiting";
    const end = row.deadlineAt - DISCUSSION_LIMITS.closingMs;
    const halt = new AbortController();
    const signal = anySignal(live.abort.signal, halt.signal, live.cap!.signal);
    if (state.material && !(await this.gather(row, live, state, end - clock.now(), signal))) return;
    /** What one wrote, its numbers of nothing that was gathered told as that (#721 C16). */
    const refs = (text: string) => (state.material ? knownRefs(text, state.material.items.length) : text);
    const inParts = <P extends { text: string }>(parts: P[]) =>
      parts.map((p) => ({ ...p, text: refs(p.text) }));
    const opinion = (n: 1 | 3) => (text: string) => {
      const t = readTurn(text, n);
      return (
        t && {
          line: refs(t.line),
          body: refs(t.body),
          changed: refs(t.changed),
          objection: refs(t.objection),
        }
      );
    };
    const save = () => this.h.save(row.id, { state }, ["researching"], live);
    /** Why the job cannot go on (its connection gone, the conversation switched, a text that could not be saved). */
    let broken: ResearchErrorCode | undefined;
    const stop = (code: ResearchErrorCode) => {
      broken ??= code;
      halt.abort();
    };
    let firstError: ResearchErrorCode | undefined;
    type Text = { person: string; status: DiscussionTurn["status"] };
    type Stage = "first" | "ask" | "answer" | "revise";
    /** `read`: what is kept of a finished answer, all of it at once; undefined: nothing was written. `given`: the people its turn told of. */
    const write = async <T extends Text>(
      stage: Stage,
      t: T,
      read: (text: string, given: People) => Partial<T> | undefined,
    ): Promise<void> => {
      const files = await this.h.files(row, end - clock.now(), signal);
      if (live.abort.signal.aborted || broken) return;
      let r: StepResult | undefined;
      let given: ReturnType<typeof material> | undefined;
      const left = end - clock.now();
      if (left > 0) {
        // Every new step looks again (as a 깊이 조사's): still Claude, the connection still there.
        const ctx = this.h.stepCtx(row);
        if (typeof ctx === "string") return stop(ctx);
        t.status = "running";
        // Not saved as begun, it is not begun.
        if (!save()) return stop("runtime_error");
        r = await this.h.step(row, ctx, {
          // Its start in the name: written again after a restart, it is another run — its usage is added, not replaced.
          name: `${stage}:${t.person}:${clock.now()}`,
          prompt: stage,
          text: () => {
            const read = files?.();
            if (read) state.files = filesAs(read.files);
            return personTurn((given = material(this.h.store.get(row.id))), t.person, stage, read);
          },
          ms: Math.min(DISCUSSION_LIMITS.turnMs, left),
          signal,
        });
        // Stopped, or the server is going: nothing is kept of it.
        if (live.abort.signal.aborted || (broken && r.ended !== "done")) return;
      }
      const kept = r?.ended === "done" && given ? read(r.text, given.plan.people) : undefined;
      Object.assign(t, kept ?? {}, { status: kept ? "done" : "missing" });
      if (stage === "first") firstError ??= r?.error;
      if (!save()) stop("runtime_error");
    };
    /** Everyone's text of a stage; whether the job goes on after it. */
    const run = async <T extends Text>(
      stage: Stage,
      list: T[],
      read: (text: string, t: T, given: People) => Partial<T> | undefined,
    ): Promise<boolean> => {
      const waiting = list.filter((t) => t.status === "waiting");
      await pool(waiting, DISCUSSION_LIMITS.concurrency, (t) =>
        write(stage, t, (text, given) => read(text, t, given)),
      );
      if (!live.abort.signal.aborted && broken) this.h.fail(row.id, broken, live);
      return !live.abort.signal.aborted && !broken;
    };
    const round = (n: 1 | 3) => turns.filter((t) => t.round === n);
    if (!(await run("first", round(1), opinion(1)))) return;
    const has = new Set(
      round(1)
        .filter((t) => t.status === "done")
        .map((t) => t.person),
    );
    if (has.size < DISCUSSION_LIMITS.minFirst) return this.h.fail(row.id, firstError ?? "no_findings", live);
    // Who has no first opinion writes nothing later either, and is asked nothing.
    for (const t of [...asks, ...answers, ...round(3)]) if (!has.has(t.person)) t.status = "missing";
    const out = new Set(plan.people.map((p) => p.id).filter((id) => !has.has(id)));

    // What is asked and answered is told apart here, once, and saved so: what is stored is never read for it again.
    const asked = await run("ask", asks, (text, t, given) => {
      let now: People = [];
      try {
        // Made as `given` was: the same names are the same here.
        now = material(this.h.store.get(row.id)).plan.people;
      } catch {
        // Nobody can be told of by now: nobody is asked.
      }
      const parts = readAsk(text, t.person, now, out);
      // Anyone's name is not by now as the writer was given it: sent to nobody, all of it the writer's own word.
      if (parts && calledBy(now) !== calledBy(given))
        return { parts: inParts([{ to: [], text: parts.map((p) => p.text).join("\n") }]) };
      return parts && { parts: inParts(parts) };
    });
    if (!asked) return;
    // Nobody asked them anything: nothing to write.
    for (const t of answers)
      if (t.status === "waiting" && !received(asks, t.person).mine.length) t.status = "done";
    const answered = await run("answer", answers, (text, t) => {
      const parts = readAnswer(
        text,
        received(asks, t.person).mine.map((q) => q.id),
      );
      return parts && { parts: inParts(parts) };
    });
    if (!answered) return;
    if (!(await run("revise", round(3), opinion(3)))) return;
    this.h.save(row.id, { status: "writing", state }, ["researching"], live);
  }

  /**
   * The closing, and the end. Without a closing (no time, the model's error) the discussion ends as it was talked; one
   * that may not be run any more (the conversation switched, the connection gone) fails the job, as a 깊이 조사's report.
   */
  async close(row: ResearchJobRow, live: Live): Promise<void> {
    const plan = discussionPlanOf(row);
    if (!plan || row.deadlineAt === null) return this.h.fail(row.id, "runtime_error", live);
    const state = discussionStateOf(row);
    // As `talk`: approved before #721.
    if (!state.asks) return this.h.fail(row.id, "server_restart", live);
    const now = this.h.clock.now();
    const left = row.deadlineAt - DISCUSSION_LIMITS.wrapUpMs - now;
    let closing: string | undefined;
    if (left > 0) {
      const ctx = this.h.stepCtx(row);
      if (typeof ctx === "string") return this.h.fail(row.id, ctx, live);
      const r = await this.h.step(row, ctx, {
        name: `close:${now}`,
        prompt: "close",
        text: () => closingTurn(material(this.h.store.get(row.id))),
        ms: Math.min(DISCUSSION_LIMITS.closingMs, left),
        signal: anySignal(live.abort.signal, live.cap!.signal),
      });
      if (live.abort.signal.aborted) return;
      const wrote = r.ended === "done" ? readClosing(r.text) : undefined;
      closing = wrote && state.material ? knownRefs(wrote, state.material.items.length) : wrote;
    }
    let ok: boolean;
    try {
      ok = this.finish(row, plan, state, closing, live, true);
    } catch (e) {
      // Only the document cannot be made (the conversation's 200, a text that cannot be stored): done without it. Any
      // other failure has rolled all of it back, and the job fails (the engine).
      if (!(e instanceof ArtifactError)) throw e;
      ok = this.finish(row, plan, state, closing, live, false);
    }
    if (ok) this.h.finished(row, plan.title);
  }

  /** The document, the card's message and `done`: all of it, or none. False: the job was ended meanwhile. */
  private finish(
    row: ResearchJobRow,
    plan: DiscussionPlan,
    state: DiscussionState,
    closing: string | undefined,
    live: Live,
    withDocument: boolean,
  ): boolean {
    const { artifacts, conversations, store, clock } = this.h;
    return this.h.db.$client
      .transaction(() => {
        const saved = store.get(row.id);
        if (saved?.status !== "writing" || !this.h.current(row.id, live)) return false;
        const parts: MessagePart[] = [
          { type: "research", jobId: row.id, kind: "discussion" },
          {
            type: "text",
            text:
              closing ??
              `${CLOSING_MISSING} 오간 글은 ${withDocument ? "카드와 토론 기록" : "카드"}에서 읽을 수 있어요.`,
          },
        ];
        if (withDocument) {
          const made = artifacts.create(
            { userId: row.ownerId, conversationId: row.conversationId, runId: `discussion:${row.id}` },
            {
              kind: "markdown",
              title: `토론 기록 — ${plan.title}`,
              content: renderDiscussion({
                ...material(saved),
                gatheredAt: gatheredAt(saved.approvedAt, state.material),
                files: filesShown(row, state),
                date: seoulDate(new Date(clock.now())),
                closing,
              }),
            },
          );
          artifacts.linkMessage(made.artifact.id, row.messageId);
          parts.push({ type: "artifact_ref", artifactId: made.artifact.id, version: made.version.version });
        }
        // As a 깊이 조사's end: a message that is refused, or stored without its card, is no end.
        if (
          conversations.messageById(row.messageId) &&
          (!conversations.updateMessage(row.messageId, { parts }) || !this.h.cardHolds(row.messageId, row.id))
        )
          throw new SecretBlocked();
        const done: DiscussionState = { ...state, closing: closing !== undefined, document: withDocument };
        if (!store.update(row.id, { status: "done", state: done, endedAt: clock.now() }, ["writing"]))
          throw new Error("the discussion changed while it was being finished");
        return true;
      })
      .immediate();
  }
}

/** The files it was started with, as they are told of; none: undefined. */
function filesShown(row: ResearchJobRow, state: DiscussionState) {
  const { length } = fileIdsOf(row);
  return length ? filesOf(length, state.files) : undefined;
}

/**
 * A 토론 as the API shows it — reading it, its live stream and every action's answer alike. Only what is named here
 * goes out; a text still being written when the job ended is one that was not written, and one that was not begun is
 * told as that: how far it came is seen in it.
 */
export function toDiscussionJob(
  row: ResearchJobRow,
  opts: { owned: boolean; open: boolean; live?: LiveProgress | undefined },
): DiscussionJob {
  const plan = discussionPlanOf(row);
  const state = discussionStateOf(row);
  const ended = RESEARCH_ENDED.has(row.status);
  const files = filesShown(row, state);
  const shown = <T extends { status: DiscussionTurn["status"] }>(list: T[]) =>
    list.map((t) => ({ ...t, status: ended && t.status === "running" ? ("missing" as const) : t.status }));
  return {
    kind: "discussion",
    id: row.id,
    conversationId: row.conversationId,
    messageId: row.messageId,
    status: row.status,
    question: row.question,
    clarify: row.clarifyQuestion ? { question: row.clarifyQuestion, answer: row.clarifyAnswer } : null,
    // Masked as what is stored is.
    plan: plan && { ...plan, people: maskedPeople(plan.people, { tail: false }) },
    turns: shown(state.turns),
    asks: state.asks && shown(state.asks),
    answers: state.answers && shown(state.answers),
    ...(state.material && { material: state.material }),
    ...(files && { files }),
    // What is being read is the owner's to see (as a 깊이 조사's).
    ...(opts.owned &&
      !ended &&
      state.material?.status === "running" && { activity: activityShown(opts.live?.activity.get("gather")) }),
    closing: state.closing,
    document: state.document,
    errorCode: (row.errorCode as ResearchErrorCode | null) ?? null,
    createdAt: row.createdAt,
    approvedAt: row.approvedAt,
    deadlineAt: row.deadlineAt,
    endedAt: row.endedAt,
    version: row.version,
    owned: opts.owned,
    ...(opts.owned ? { open: opts.open } : {}),
  };
}
