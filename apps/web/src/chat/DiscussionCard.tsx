import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  DISCUSSION_FAILURE_TEXT,
  DISCUSSION_LIMITS,
  DiscussionJob,
  discussionMinutes,
  DiscussionPeople,
  RESEARCH_ENDED,
  type DiscussionMode,
  type DiscussionTurn,
} from "@agentlee/shared";
import { ApiError, discussion, DISCUSSION_OFF_TEXT } from "../api.js";
import { askErrorText } from "./discussion.js";
import { Actions, Clarify, minutes, useAction, useJob, type JobKind } from "./ResearchCard.js";
import { PlainText } from "./RichText.js";
import { ThreadFollow } from "./scroll.js";
import "./discussion.css";

/**
 * The 토론 card (#665) in its conversation: the plan to approve, edit or cancel, then everyone's texts as they are
 * written — the result is that course itself. The closing and the record document are the same message's next parts,
 * added by the server. A job of the 깊이 조사 engine: read, followed and acted on as that card's (`useJob`).
 */
const DISCUSSION: JobKind<DiscussionJob> = {
  name: "discussion",
  always: true,
  api: discussion,
  parse: (raw) => DiscussionJob.safeParse(raw),
  // Of the same version, the one arriving now: only whether it is open can differ (a restart).
  newest: (old, next) => (old && old.version > next.version ? old : next),
  said: (e) => askErrorText("discussion", e),
};

const STATUS_TEXT: Record<DiscussionJob["status"], string> = {
  planning: "계획을 세우는 중이에요…",
  clarifying: "주제를 조금 더 알려 주세요",
  awaiting_approval: "계획을 확인해 주세요",
  researching: "토론하는 중이에요",
  writing: "정리하는 중이에요",
  done: "토론을 마쳤어요",
  failed: "토론을 마치지 못했어요",
  stopped: "중지했어요",
  cancelled: "취소했어요",
};
const ROUNDS = [1, 2, 3] as const;
const STEPS = ["① 따로 쓰기", "② 서로 따져 보기", "③ 고쳐 쓰기", "④ 정리"] as const;
const MODE_TEXT: Record<DiscussionMode, string> = { create: "창작", analyze: "분석" };
const COUNT = ["", "한", "두", "세", "네", "다섯"];
const REWRITE_TEXT = "이대로는 시작할 수 없어요. 사람들의 이름과 중요하게 보는 것을 다시 적고 승인해 주세요.";

export function DiscussionCard({ jobId }: { jobId: string }) {
  const q = useJob(DISCUSSION, jobId);
  const job = q.data;
  const ended = !!job && RESEARCH_ENDED.has(job.status);
  // Whether its texts are drawn whole, decided once: of a discussion first seen over, folded; of one seen going, whole —
  // its end folds nothing that is being read (C12, C13). What is kept from before says only that it was going then.
  const [whole, setWhole] = useState<boolean | null>(null);
  if (whole === null && job && (ended || q.fresh)) setWhole(!ended);
  if (q.isError || !job)
    return (
      <div className="research-card" data-testid="discussion-card">
        <p className={q.isError ? "error small" : "muted small"}>
          {q.isError ? `토론을 불러오지 못했어요. ${DISCUSSION.said(q.error)}` : "토론을 불러오는 중…"}
        </p>
      </div>
    );
  const off = job.open ? undefined : DISCUSSION_OFF_TEXT;
  return (
    <div className="research-card" data-testid="discussion-card" data-status={job.status}>
      <div className="research-head">
        <strong>🗣️ 토론</strong>
        <span className="muted small" data-testid="discussion-status">
          {STATUS_TEXT[job.status]}
        </span>
      </div>
      {q.note}
      {job.status === "planning" ? (
        <>
          <p className="small">
            「{job.question}」 — 함께 이야기할 사람들을 정하고 있어요. 승인하기 전에는 토론을 시작하지 않아요.
          </p>
          {job.owned && <Actions kind={DISCUSSION} job={job} cancel />}
        </>
      ) : job.status === "clarifying" ? (
        <Clarify kind={DISCUSSION} job={job} owned={job.owned} off={off} />
      ) : job.status === "awaiting_approval" ? (
        <PlanReview job={job} off={off} />
      ) : (
        <Talk job={job} whole={whole ?? true} />
      )}
    </div>
  );
}

type Draft = { mode: DiscussionMode; people: DiscussionPeople };

function PlanReview({ job, off }: { job: DiscussionJob; off: string | undefined }) {
  const plan = job.plan!;
  const [draft, setDraft] = useState<Draft | null>(null);
  const edit = (d: Partial<Draft> = {}) =>
    setDraft((cur) => ({
      mode: plan.mode,
      people: plan.people.map(({ name, care, against }) => ({ name, care, against })),
      ...cur,
      ...d,
    }));
  const approve = useAction(DISCUSSION, job, (d: Draft | null) => discussion.approve(job.id, d ?? {}));
  const refused = approve.error instanceof ApiError && approve.error.status === 400;
  const { mode, people } = draft ?? plan;
  /** What is being edited. Turned off, it is shown as it was left and nothing of it changes; on again, it goes on. */
  const editing = off ? null : draft;
  // What was refused before is not said of it once it is on again.
  const { reset } = approve;
  useEffect(() => {
    if (off) reset();
  }, [off, reset]);
  const valid = !draft || DiscussionPeople.safeParse(people).success;
  const change = (i: number, p: Partial<DiscussionPeople[number]>) =>
    edit({
      people: people.map(({ name, care, against }, j) => ({ name, care, against, ...(j === i ? p : {}) })),
    });
  return (
    <>
      <p className="small">
        <strong data-testid="discussion-title">{plan.title}</strong> · 예상{" "}
        {draft ? discussionMinutes(people.length) : plan.estimateMinutes}분 · 최대 15분
      </p>
      {job.owned && !off ? (
        <div className="discussion-mode" role="group" aria-label="종류">
          {(["create", "analyze"] as const).map((m) => (
            <button
              key={m}
              type="button"
              className="small"
              aria-pressed={mode === m}
              onClick={() => mode !== m && edit({ mode: m })}
            >
              {MODE_TEXT[m]}
            </button>
          ))}
        </div>
      ) : (
        <p className="small">종류: {MODE_TEXT[mode]}</p>
      )}
      <ul className="discussion-people" data-testid="discussion-people">
        {people.map((p, i) => (
          <li key={i} data-testid="discussion-person">
            {editing ? (
              <>
                <input
                  aria-label={`${i + 1}번째 사람의 이름`}
                  placeholder="이름"
                  value={p.name}
                  onChange={(e) => change(i, { name: e.target.value })}
                />
                {p.against && <Against />}
                <button
                  type="button"
                  className="ghost small"
                  aria-label={`${i + 1}번째 사람 빼기`}
                  title={p.against ? "반대 맡은 사람은 뺄 수 없어요" : undefined}
                  disabled={p.against || people.length <= DISCUSSION_LIMITS.minPeople}
                  onClick={() => edit({ people: editing.people.filter((_, j) => j !== i) })}
                >
                  ✕
                </button>
                <input
                  className="discussion-care"
                  aria-label={`${i + 1}번째 사람이 중요하게 보는 것`}
                  placeholder="중요하게 보는 것"
                  value={p.care}
                  onChange={(e) => change(i, { care: e.target.value })}
                />
              </>
            ) : (
              <>
                <strong>{p.name}</strong> {p.against && <Against />}
                <span className="discussion-care muted small">중요하게 보는 것: {p.care}</span>
              </>
            )}
          </li>
        ))}
      </ul>
      {!off && !valid && (
        <p className="small" role="status" data-testid="discussion-rule">
          이름은 {DISCUSSION_LIMITS.nameChars}자, 중요하게 보는 것은 {DISCUSSION_LIMITS.careChars}자까지 적어
          주세요. 이름은 서로 달라야 해요.
        </p>
      )}
      <p className="muted small">{STEPS.join(" → ")}</p>
      <p className="muted small">
        {COUNT[people.length]} 사람이 따로 쓰고, 서로 따지고, 고쳐 쓰는 과정을 보여 드려요. 더 나은 답 하나를
        약속하지는 않아요. 주제에 적은 글과 모델이 아는 것만으로 쓰고, 웹이나 파일은 찾지 않아요. 승인하면
        모델을 {people.length * 3 + 1}번 더 불러요. 화면을 닫아도 계속하고, 끝나면 알려 드려요.
      </p>
      {job.owned && (
        <div className="research-actions">
          {editing && people.length < DISCUSSION_LIMITS.maxPeople && (
            <button
              type="button"
              className="ghost small"
              onClick={() => edit({ people: [...editing.people, { name: "", care: "", against: false }] })}
            >
              + 사람 추가
            </button>
          )}
          {off ? (
            <span className="small">{off}</span>
          ) : (
            <button
              type="button"
              className="primary small"
              disabled={approve.isPending || !valid}
              // Refused as written — edited or not (the plan's own people too): they are to be written again.
              onClick={() =>
                approve.mutate(draft, {
                  onError: (e) => void (e instanceof ApiError && e.status === 400 && edit()),
                })
              }
              data-testid="discussion-approve"
            >
              {draft ? "고친 계획으로 승인" : "승인"}
            </button>
          )}
          {editing ? (
            <button
              type="button"
              className="ghost small"
              onClick={() => {
                setDraft(null);
                approve.reset();
              }}
            >
              되돌리기
            </button>
          ) : (
            !off && (
              <button type="button" className="small" onClick={() => edit()} data-testid="discussion-edit">
                고치기
              </button>
            )
          )}
          <Actions kind={DISCUSSION} job={job} cancel />
          {approve.isError && !off && (
            <span className="error small" role="alert">
              {refused ? REWRITE_TEXT : DISCUSSION.said(approve.error)}
            </span>
          )}
        </div>
      )}
    </>
  );
}

const Against = () => <span className="chip small discussion-against">반대 맡음</span>;

const turnKey = (t: DiscussionTurn) => `${t.round}:${t.person}`;

/** From the approval on: each round's texts in the order they are read, whatever it ended as. */
function Talk({ job, whole }: { job: DiscussionJob; whole: boolean }) {
  const card = useRef<HTMLDivElement>(null);
  const release = useContext(ThreadFollow);
  /** The texts the reader opened (true) or folded. Any other — one that comes later too — is as `whole` says. */
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const ended = RESEARCH_ENDED.has(job.status);
  const done = job.status === "done";
  const written = job.turns.filter((t) => t.status === "done");
  const now = ended
    ? null
    : job.status === "writing"
      ? 4
      : (job.turns.find((t) => t.status === "waiting" || t.status === "running")?.round ?? 3);
  // Once it was approved, the first round is there with no text in it too: whose first thoughts are missing (C15).
  const first = !!job.approvedAt && job.turns.length > 0;
  const shown = ROUNDS.filter(
    (r) => done || (now ? r <= now : (r === 1 && first) || written.some((t) => t.round === r)),
  );
  const isOpen = (t: DiscussionTurn) => chosen.get(turnKey(t)) ?? whole;
  const nameOf = (id: string) => job.plan?.people.find((p) => p.id === id)?.name ?? "사람";
  const noFirst = (t: DiscussionTurn) =>
    t.round > 1 && job.turns.some((f) => f.round === 1 && f.person === t.person && f.status === "missing");
  const choose = (turns: DiscussionTurn[], open: boolean) => {
    // Opened at the thread's end, what is opened stays where it was pressed.
    if (open) release?.();
    setChosen((cur) => new Map([...cur, ...turns.map((t) => [turnKey(t), open] as const)]));
  };
  const allOpen = written.every(isOpen);
  /** To a round's heading; ④ is the message's text after the card. */
  const go = (step: number) => {
    const to =
      step === 4
        ? card.current?.closest(".research-card")?.nextElementSibling
        : card.current?.querySelector(`[data-round="${step}"]`);
    if (!(to instanceof HTMLElement)) return;
    release?.();
    to.tabIndex = -1;
    to.scrollIntoView({ block: "start" });
    to.focus({ preventScroll: true });
  };
  return (
    <div ref={card}>
      {now ? (
        <Stage job={job} step={STEPS[now - 1]!.slice(2)} />
      ) : (
        <p className="small" data-testid="discussion-ended">
          {done
            ? `${COUNT[job.plan?.people.length ?? 0] ?? ""} 사람 · 글 ${written.length}개`
            : job.status === "cancelled"
              ? "취소했어요."
              : `${DISCUSSION_FAILURE_TEXT[job.status === "stopped" ? "stopped" : (job.errorCode ?? "runtime_error")]}.`}
          {done && job.approvedAt && job.endedAt ? ` · ${minutes(job.endedAt - job.approvedAt)}` : ""}
        </p>
      )}
      {done && !job.document && (
        <p className="small" data-testid="discussion-no-document">
          토론 기록 문서를 만들지 못했어요. 글은 여기서 모두 읽을 수 있어요.
        </p>
      )}
      {shown.length > 0 && (
        <nav className="discussion-steps" aria-label="차례로 건너뛰기">
          {STEPS.map((title, i) => {
            const step = i + 1;
            const past = done || (now !== null && step < now);
            return (
              <button
                key={title}
                type="button"
                className={`ghost small${past ? " past" : ""}`}
                aria-current={step === now ? "step" : undefined}
                disabled={step === 4 ? !done : !shown.some((r) => r === step)}
                onClick={() => go(step)}
              >
                {past && <span aria-hidden>✓ </span>}
                {title}
              </button>
            );
          })}
        </nav>
      )}
      {written.length > 0 && (
        <button
          type="button"
          className="small"
          onClick={() => choose(written, !allOpen)}
          data-testid="discussion-all"
        >
          {allOpen ? "모두 접기" : "모두 펼치기"}
        </button>
      )}
      {shown.map((round) => {
        const turns = job.turns.filter((t) => t.round === round);
        const title = STEPS[round - 1]!;
        return (
          <section key={round} aria-label={title} data-testid="discussion-round">
            <h4 className="muted small" data-round={round}>
              {title} ({turns.filter((t) => t.status === "done").length}/{turns.length})
            </h4>
            <ul className="discussion-turns">
              {turns.map((t) => (
                <Turn
                  key={turnKey(t)}
                  t={t}
                  who={
                    <span>
                      <strong>{nameOf(t.person)}</strong> <span className="sr-only">{title}</span>
                    </span>
                  }
                  open={isOpen(t)}
                  onToggle={() => choose([t], !isOpen(t))}
                  missing={noFirst(t) ? "첫 생각을 쓰지 못해 빠졌어요" : "쓰지 못했어요"}
                />
              ))}
            </ul>
          </section>
        );
      })}
      {now && job.owned && <Actions kind={DISCUSSION} job={job} stop />}
    </div>
  );
}

/** One text, as it was written: folded, the first two rounds' in one line, the third's what changed and what stays. */
function Turn({
  t,
  who,
  open,
  onToggle,
  missing,
}: {
  t: DiscussionTurn;
  who: ReactNode;
  open: boolean;
  onToggle: () => void;
  missing: string;
}) {
  return (
    <li
      data-testid="discussion-turn"
      data-status={t.status}
      data-open={t.status === "done" ? open : undefined}
    >
      {t.status === "done" ? (
        <>
          <button type="button" className="ghost small" aria-expanded={open} onClick={onToggle}>
            {who}
            <span className="discussion-fold" aria-hidden>
              {open ? "접기" : "펼치기"}
            </span>
          </button>
          {open ? <PlainText text={t.body} /> : t.round < 3 && <PlainText text={t.line} />}
          {t.round === 3 && (
            <dl className="small">
              <dt>바꾼 것</dt>
              <dd data-testid="discussion-changed">
                <PlainText text={t.changed || "적지 않았어요"} />
              </dd>
              <dt>끝까지 남는 반대</dt>
              <dd data-testid="discussion-objection">
                <PlainText text={t.objection || "적지 않았어요"} />
              </dd>
            </dl>
          )}
        </>
      ) : (
        <>
          <span className="small">{who}</span>
          <p className="muted small">
            {t.status === "running" ? "쓰는 중…" : t.status === "waiting" ? "차례를 기다리는 중" : missing}
          </p>
        </>
      )}
    </li>
  );
}

/** What is going on, and the time used (ticking on screen between the server's updates). */
function Stage({ job, step }: { job: DiscussionJob; step: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const used = Math.min(now - (job.approvedAt ?? now), DISCUSSION_LIMITS.totalMs);
  return (
    <p className="small" data-testid="discussion-stage">
      <span className="research-pulse" aria-hidden />
      {step} · {minutes(used)} / 15분
    </p>
  );
}
