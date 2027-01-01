import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  RESEARCH_ENDED,
  RESEARCH_LIMITS,
  ResearchJob,
  safeParseResearchJob,
  type ResearchPhase,
  type ResearchQuestionState,
  type ResearchScope,
  type ResearchStatus,
} from "@agentlee/shared";
import { errorText, research, type JobApi } from "../api.js";
import "./research.css";
import { onStreamOpen } from "../build-version.js";
import { usePart } from "../closed.js";

/**
 * The 깊이 조사 card (#211) in its conversation: the plan to approve, edit or cancel (nothing is searched before 승인),
 * the clarifying question, the live progress — stage, each sub-question, sources found, time used against the 30-minute
 * cap — with 중지, and the end. Its report is the artifact card the server adds to the same message. The job runs on
 * the server: closing the page changes nothing; the card follows it again when shown. Only the owner gets buttons.
 */

const key = (id: string) => ["research", id] as const;
/**
 * The job's newer state of the two (its `version` counts every saved change on the server). Live activity (#232) is
 * not saved; of two of the same version:
 * - from two server processes (`boot`): the one arriving now — a new process exists only once the old one has gone
 *   (left over: an answer of the old one still on its way after the new one's first event, until the next change);
 * - from one process: the higher `seq`;
 * - only one of them with a `boot`: the later `lastActivityAt` (a tie: the one arriving now);
 * - else (no live progress then, or a server without them): the later `lastActivityAt`.
 */
export const newest = (old: ResearchJob | undefined, next: ResearchJob) => {
  if (!old) return next;
  if (old.version !== next.version) return old.version > next.version ? old : next;
  if (old.boot && next.boot && old.boot !== next.boot) return next;
  // Only one says which process it is from: their seqs are not comparable — the later activity (a tie: the new one).
  if (!old.boot !== !next.boot) return (old.lastActivityAt ?? 0) > (next.lastActivityAt ?? 0) ? old : next;
  const a = old.seq ?? 0;
  const b = next.seq ?? 0;
  if (a > 0 || b > 0) return a > b ? old : next;
  return (old.lastActivityAt ?? 0) > (next.lastActivityAt ?? 0) ? old : next;
};

/** What the two kinds of job — 깊이 조사 and 토론 (#665) — share on their cards: how one is read, followed and acted on. */
type AnyJob = {
  id: string;
  conversationId: string;
  status: ResearchStatus;
  clarify: { question: string } | null;
};
export type JobKind<J extends AnyJob> = {
  /** In the parts' test ids. */
  name: "research" | "discussion";
  /**
   * Reads the server again each time the app comes back to its card — and every 3 s while it goes on, where the page
   * has no live stream at all. What a press answers is written only while the card holds something (#665).
   */
  always?: true;
  api: JobApi<J>;
  /** The live stream's job; one it cannot read is dropped. */
  parse: (raw: unknown) => { success: true; data: J } | { success: false };
  newest: (old: J | undefined, next: J) => J;
  said: (e: unknown) => string;
};
const RESEARCH: JobKind<ResearchJob> = {
  name: "research",
  api: research,
  parse: safeParseResearchJob,
  newest,
  said: errorText,
};

const STATUS_TEXT: Record<ResearchJob["status"], string> = {
  planning: "계획을 세우는 중이에요…",
  clarifying: "질문을 조금 더 알려 주세요",
  awaiting_approval: "계획을 확인해 주세요",
  researching: "조사하는 중이에요",
  writing: "보고서를 쓰고 검증하는 중이에요",
  done: "보고서를 만들었어요",
  failed: "깊이 조사를 마치지 못했어요",
  stopped: "중지했어요",
  cancelled: "취소했어요",
};

const ERROR_TEXT: Record<string, string> = {
  no_connection: "Claude 연결이 없어요 — 설정 → 내 런타임 연결을 확인해 주세요.",
  runtime_auth: "런타임 로그인이 만료됐거나 키가 맞지 않아요.",
  usage_limit: "사용 한도에 도달했어요.",
  runtime_error: "조사 중 오류가 났어요.",
  plan_failed: "계획을 세우지 못했어요. 질문을 바꿔 다시 시도해 보세요.",
  no_findings: "확인된 근거를 하나도 찾지 못했어요.",
  server_restart: "서버 재시작으로 중단됐어요.",
  conversation_gone: "대화가 삭제됐어요.",
  not_allowed: "이 계정은 지금 Claude를 쓸 수 없어요.",
  runtime_changed: "대화가 Codex로 바뀌어 멈췄어요. 깊이 조사는 Claude 대화에서만 돼요.",
  runtime_policy: "런타임이 허용된 범위를 벗어나 실행을 멈췄어요.",
};

/** What the job is doing now, within its status (#232). */
const PHASE_TEXT: Record<ResearchPhase, string> = {
  planning: "계획 세우는 중",
  researching: "조사",
  reflecting: "보강할 곳 찾는 중",
  outlining: "보고서 개요 잡는 중",
  writing: "보고서 쓰는 중",
  verifying: "출처 확인하는 중",
};

/** "마지막 활동 5초 전" — from the server's time of the job's last activity, ticking on screen. */
export function sinceText(at: number, now: number): string {
  // A time ahead of this screen's clock (clocks apart, a clock set back) is just now.
  const s = Math.floor((now - at) / 1000);
  if (s < 1) return "방금";
  if (s < 60) return `${s}초 전`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}분 전` : `${Math.floor(m / 60)}시간 전`;
}

/** The progress line's stage: the phase, the gap-filling round, the writer's k of n. */
export function stageText(job: ResearchJob): string {
  const phase = job.phase ?? (job.status === "writing" ? "writing" : "researching");
  if (phase === "researching") return job.round > 0 ? `보강 조사 ${job.round}단계` : PHASE_TEXT.researching;
  const k = job.phaseProgress;
  return k ? `${PHASE_TEXT[phase]} — 섹션 ${Math.min(k.done + 1, k.total)}/${k.total}` : PHASE_TEXT[phase];
}

const SCOPE_TEXT: Record<ResearchScope, string> = { web: "웹", files: "첨부 파일", both: "웹 + 첨부" };
const Q_ICON: Record<ResearchQuestionState["status"], string> = {
  waiting: "⏳",
  running: "🔎",
  done: "✅",
  capped: "⏱",
  failed: "⚠️",
};

/** Each sub-question's state in words, for a screen reader (the icon is not read). */
const Q_STATUS_TEXT: Record<ResearchQuestionState["status"], string> = {
  waiting: "대기",
  running: "진행 중",
  done: "완료",
  capped: "한도 도달",
  failed: "실패",
};

export const minutes = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}분 ${String(s % 60).padStart(2, "0")}초`;
};

/**
 * Follows the job live (server-sent events) while it can still change; a page that cannot falls back to polling.
 * `fresh`: what is shown was read while this card was there, not kept from before.
 */
export function useJob<J extends AnyJob>(kind: JobKind<J>, id: string) {
  const qc = useQueryClient();
  const [since] = useState(() => Date.now());
  const [polling, setPolling] = useState(false);
  const q = usePart({
    queryKey: key(id),
    queryFn: (c) => kind.api.get(id, kind.always && c.signal),
    // A read that comes back older than what the stream already showed does not replace it.
    structuralSharing: (old: unknown, next: unknown) => kind.newest(old as J | undefined, next as J),
    ...(kind.always ? { staleTime: 0 } : {}),
    refetchInterval: (query) =>
      (polling || (kind.always && typeof EventSource === "undefined")) &&
      query.state.data &&
      !RESEARCH_ENDED.has(query.state.data.status)
        ? 3000
        : false,
  });
  const status = q.data?.status;
  const live = !!status && !RESEARCH_ENDED.has(status);
  useEffect(() => {
    if (!live || typeof EventSource === "undefined") return;
    const es = new EventSource(research.eventsUrl(id));
    // The stream's own headers cannot be read: its server's build is asked for when it (re)connects (#262).
    es.addEventListener("open", onStreamOpen);
    es.addEventListener("job", (e) => {
      // A bad activity line is dropped, never the whole update (#232).
      const parsed = kind.parse(JSON.parse((e as MessageEvent<string>).data));
      if (parsed.success) qc.setQueryData<J>(key(id), (old) => kind.newest(old, parsed.data));
    });
    es.onerror = () => {
      es.close();
      setPolling(true);
    };
    return () => es.close();
  }, [kind, id, live, qc]);
  // Ended: the card's message has its summary and report card now.
  const ended = !!status && RESEARCH_ENDED.has(status);
  const conversationId = q.data?.conversationId;
  useEffect(() => {
    if (ended && conversationId) void qc.invalidateQueries({ queryKey: ["messages", conversationId] });
  }, [ended, conversationId, qc]);
  return { ...q, fresh: q.at >= since };
}

export function ResearchCard({ jobId }: { jobId: string }) {
  const q = useJob(RESEARCH, jobId);
  const job = q.data;
  if (q.isError)
    return (
      <div className="research-card" data-testid="research-card">
        <p className="error small">깊이 조사를 불러오지 못했어요. {errorText(q.error)}</p>
      </div>
    );
  if (!job)
    return (
      <div className="research-card" data-testid="research-card">
        <p className="muted small">깊이 조사를 불러오는 중…</p>
      </div>
    );
  return (
    <div className="research-card" data-testid="research-card" data-status={job.status}>
      <div className="research-head">
        <strong>🔬 깊이 조사</strong>
        <span className="muted small" data-testid="research-status">
          {STATUS_TEXT[job.status]}
        </span>
      </div>
      {q.note}
      <Body job={job} />
    </div>
  );
}

function Body({ job }: { job: ResearchJob }) {
  switch (job.status) {
    case "planning":
      return (
        <>
          <p className="small">
            「{job.question}」 — 하위 질문과 조사 범위를 정하고 있어요. 아직 아무것도 검색하지 않아요.
          </p>
          {job.owned && <Actions kind={RESEARCH} job={job} cancel />}
        </>
      );
    case "clarifying":
      return <Clarify kind={RESEARCH} job={job} owned={job.owned} />;
    case "awaiting_approval":
      return <PlanReview job={job} />;
    case "researching":
    case "writing":
      return <Progress job={job} />;
    case "done":
      return (
        <>
          <Questions job={job} />
          <p className="small" data-testid="research-result">
            보고서에 인용한 출처 {job.result?.citations ?? 0}개 · 확인하지 못해 뺀 문장{" "}
            {job.result?.removed ?? 0}개{job.result?.timedOut ? " · 시간 상한(30분)으로 일부만 조사" : ""}
          </p>
        </>
      );
    default:
      return (
        <p className="small" data-testid="research-ended">
          {job.status === "failed"
            ? (ERROR_TEXT[job.errorCode ?? ""] ?? STATUS_TEXT.failed)
            : STATUS_TEXT[job.status]}
        </p>
      );
  }
}

export function useAction<J extends AnyJob, A>(kind: JobKind<J>, job: J, fn: (a: A) => Promise<J>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    // The live stream may have brought newer states before this answer arrived (an approval's first progress comes
    // at once): the newest version wins. A 토론's is written only to a card already read (#665).
    onSuccess: (next) =>
      qc.setQueryData<J>(key(job.id), (old) => (kind.always && !old ? undefined : kind.newest(old, next))),
    onError: () => void qc.invalidateQueries({ queryKey: key(job.id) }),
  });
}

export function Actions<J extends AnyJob>({
  kind,
  job,
  cancel,
  stop,
}: {
  kind: JobKind<J>;
  job: J;
  cancel?: boolean;
  stop?: boolean;
}) {
  const c = useAction(kind, job, () => kind.api.cancel(job.id));
  const s = useAction(kind, job, () => kind.api.stop(job.id));
  return (
    <div className="research-actions">
      {cancel && (
        <button
          type="button"
          className="ghost small"
          disabled={c.isPending}
          onClick={() => c.mutate(undefined)}
          data-testid={`${kind.name}-cancel`}
        >
          취소
        </button>
      )}
      {stop && (
        <button
          type="button"
          className="small"
          disabled={s.isPending}
          onClick={() => s.mutate(undefined)}
          data-testid={`${kind.name}-stop`}
        >
          ■ 중지
        </button>
      )}
      {(c.isError || s.isError) && (
        <span className="error small" role="alert">
          {kind.said(c.error ?? s.error)}
        </span>
      )}
    </div>
  );
}

/** `off`: why it cannot be answered now — said in the button's place; what was typed is shown, to go on with once it can. */
export function Clarify<J extends AnyJob>({
  kind,
  job,
  owned,
  off,
}: {
  kind: JobKind<J>;
  job: J;
  owned: boolean;
  off?: string | undefined;
}) {
  const [answer, setAnswer] = useState("");
  const send = useAction(kind, job, (a: string) => kind.api.clarify(job.id, a));
  const { reset } = send;
  useEffect(() => {
    if (off) reset();
  }, [off, reset]);
  return (
    <>
      <p className="small">{job.clarify?.question}</p>
      {owned && (
        <form
          className="research-clarify"
          onSubmit={(e) => {
            e.preventDefault();
            if (answer.trim() && !off) send.mutate(answer.trim());
          }}
        >
          {off ? (
            answer && <span className="small">적던 답: {answer}</span>
          ) : (
            <input
              aria-label="확인 질문에 답하기"
              value={answer}
              maxLength={RESEARCH_LIMITS.clarifyChars}
              onChange={(e) => setAnswer(e.target.value)}
            />
          )}
          {off ? (
            <span className="small">{off}</span>
          ) : (
            <button type="submit" className="primary small" disabled={!answer.trim() || send.isPending}>
              답하기
            </button>
          )}
          <Actions kind={kind} job={job} cancel />
          {send.isError && !off && (
            <span className="error small" role="alert">
              {kind.said(send.error)}
            </span>
          )}
        </form>
      )}
    </>
  );
}

type Draft = { question: string; scope: ResearchScope }[];

function PlanReview({ job }: { job: ResearchJob }) {
  const plan = job.plan!;
  const [draft, setDraft] = useState<Draft | null>(null);
  const approve = useAction(RESEARCH, job, (d: Draft | undefined) => research.approve(job.id, d));
  const scopes: ResearchScope[] = job.files ? ["web", "files", "both"] : ["web"];
  const valid =
    !draft || (draft.length >= RESEARCH_LIMITS.minSubQuestions && draft.every((q) => q.question.trim()));
  return (
    <>
      <p className="small">
        <strong data-testid="research-plan-title">{plan.title}</strong> · 예상 {plan.estimateMinutes}분 · 최대
        30분
        {job.files ? ` · 첨부 파일 ${job.files}개` : ""}
      </p>
      {draft ? (
        <ol className="research-plan edit" data-testid="research-plan">
          {draft.map((q, i) => (
            <li key={i}>
              <input
                aria-label={`하위 질문 ${i + 1}`}
                value={q.question}
                maxLength={RESEARCH_LIMITS.subQuestionChars}
                onChange={(e) =>
                  setDraft(draft.map((x, j) => (j === i ? { ...x, question: e.target.value } : x)))
                }
              />
              {scopes.length > 1 && (
                <select
                  aria-label={`하위 질문 ${i + 1} 범위`}
                  value={q.scope}
                  onChange={(e) =>
                    setDraft(
                      draft.map((x, j) => (j === i ? { ...x, scope: e.target.value as ResearchScope } : x)),
                    )
                  }
                >
                  {scopes.map((s) => (
                    <option key={s} value={s}>
                      {SCOPE_TEXT[s]}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="ghost small"
                aria-label={`하위 질문 ${i + 1} 빼기`}
                disabled={draft.length <= RESEARCH_LIMITS.minSubQuestions}
                onClick={() => setDraft(draft.filter((_, j) => j !== i))}
              >
                ✕
              </button>
            </li>
          ))}
        </ol>
      ) : (
        <ol className="research-plan" data-testid="research-plan">
          {plan.subQuestions.map((q) => (
            <li key={q.id} data-testid="research-plan-item">
              {q.question} <span className="chip small">{SCOPE_TEXT[q.scope]}</span>
            </li>
          ))}
        </ol>
      )}
      <p className="muted small">
        승인하면 {job.files ? "웹 검색과 첨부 파일 읽기를" : "웹 검색을"} 시작해요. 화면을 닫아도 계속하고,
        끝나면 알려 드려요.
      </p>
      {job.owned && (
        <div className="research-actions">
          {draft && draft.length < RESEARCH_LIMITS.maxSubQuestions && (
            <button
              type="button"
              className="ghost small"
              onClick={() => setDraft([...draft, { question: "", scope: "web" }])}
            >
              + 질문 추가
            </button>
          )}
          <button
            type="button"
            className="primary small"
            disabled={approve.isPending || !valid}
            onClick={() => approve.mutate(draft ?? undefined)}
            data-testid="research-approve"
          >
            {draft ? "고친 계획으로 승인" : "승인"}
          </button>
          {draft ? (
            <button type="button" className="ghost small" onClick={() => setDraft(null)}>
              되돌리기
            </button>
          ) : (
            <button
              type="button"
              className="small"
              onClick={() =>
                setDraft(plan.subQuestions.map((q) => ({ question: q.question, scope: q.scope })))
              }
              data-testid="research-edit"
            >
              고치기
            </button>
          )}
          <Actions kind={RESEARCH} job={job} cancel />
          {approve.isError && (
            <span className="error small" role="alert">
              {errorText(approve.error)}
            </span>
          )}
        </div>
      )}
    </>
  );
}

export function Questions({ job }: { job: ResearchJob }) {
  return (
    <ul className="research-questions" data-testid="research-progress">
      {job.questions.map((q) => (
        <li key={q.id} data-testid="research-question" data-status={q.status}>
          <span aria-hidden className="research-icon">
            {Q_ICON[q.status]}
          </span>
          <span className="sr-only">{Q_STATUS_TEXT[q.status]}: </span>{" "}
          {q.round > 0 ? <span className="chip small">보강</span> : null} {q.question}{" "}
          <span className="muted small" data-testid="research-counts">
            · 검증한 자료 {q.sources}개
            {/* Shown once there is something (a retry queued keeps its first run's); `dropped` counts every note
                left out — unverified, a duplicate, over the cap — so it says 제외, not 확인 못 함. */}
            {(q.status !== "waiting" || q.notes > 0 || q.dropped > 0) &&
              ` · 노트 ${q.notes}개${q.dropped ? ` · 제외 ${q.dropped}개` : ""}`}
          </span>
          {q.status === "running" && q.activity && (
            <span className="research-activity muted small" data-testid="research-activity">
              {q.activity.label}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function Progress({ job }: { job: ResearchJob }) {
  // The time used ticks on screen between the server's updates.
  const [now, setNow] = useState(() => Date.now());
  const [base] = useState(() => ({ at: Date.now(), elapsed: job.elapsedMs }));
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const elapsed = Math.max(job.elapsedMs, base.elapsed + (now - base.at));
  return (
    <>
      <p className="small research-stage" data-testid="research-stage" data-phase={job.phase ?? undefined}>
        <span className="research-pulse" aria-hidden />
        <span data-testid="research-phase">{stageText(job)}</span> · 검증한 자료 {job.sources}개 ·{" "}
        {minutes(Math.min(elapsed, RESEARCH_LIMITS.totalMs))} / 30분
        {job.lastActivityAt ? (
          <span className="muted" data-testid="research-last-activity">
            {" "}
            · 마지막 활동 {sinceText(job.lastActivityAt, now)}
          </span>
        ) : null}
      </p>
      <Questions job={job} />
      {job.owned && <Actions kind={RESEARCH} job={job} stop />}
    </>
  );
}
