import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import {
  DISCUSSION_LIMITS,
  discussionFailure,
  DiscussionGather,
  DiscussionJob,
  DiscussionPeople,
  estimateMinutes,
  filesText,
  gatheredAt,
  gatherLines,
  groupsOf,
  hasMask,
  headcount,
  MATERIAL_REF,
  materialDay,
  movedText,
  nameKey,
  notFound,
  personName,
  placeAsOf,
  questionsOf,
  received,
  RESEARCH_ENDED,
  shownOf,
  stageOf,
  unanswered,
  unchanged,
  type ApproveDiscussionRequest,
  type DiscussionAnswer,
  type DiscussionMaterial,
  type DiscussionMode,
  type DiscussionStage,
  type DiscussionTurn,
} from "@agentlee/shared";
import { ApiError, discussion, DISCUSSION_OFF_TEXT } from "../api.js";
import { safeHref } from "../citations/segments.js";
import { askErrorText } from "./discussion.js";
import { Actions, Clarify, minutes, useAction, useJob, type JobKind } from "./ResearchCard.js";
import { ThreadFollow } from "./scroll.js";
import "./discussion.css";

/**
 * The 토론 card (#665) in its conversation: the plan to approve, edit or cancel, then everyone's texts as they are
 * written, one under the other as in a chat (#721) — the result is that course itself. The closing and the record document are the same message's next parts,
 * added by the server. A job of the 깊이 조사 engine: read, followed and acted on as that card's (`useJob`).
 */
const DISCUSSION: JobKind<DiscussionJob> = {
  name: "discussion",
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
/** A part of the card: a stage's texts, or what changed (written with the revised ones, shown after them). */
type Section = Exclude<DiscussionStage, "close"> | "changed";
const TITLE: Record<Section | "close", string> = {
  gather: "자료 모으기",
  first: "첫 의견",
  ask: "묻기",
  answer: "답하기",
  argue: "서로 따지기",
  revise: "고쳐 쓰기",
  changed: "달라진 점",
  close: "정리",
};
/** … of what is folded, with how many. */
const FOLDED = {
  ...TITLE,
  gather: "자료",
  ask: "질문",
  answer: "답",
  argue: "서로 따진 것",
  revise: "고쳐 쓴 의견",
};
const STEPS: Section[] = ["first", "ask", "answer", "revise", "changed"];
/** One from before people asked each other. */
const OLD_STEPS: Section[] = ["first", "argue", "revise", "changed"];
const MODE_TEXT: Record<DiscussionMode, string> = { create: "창작", analyze: "분석" };
const COUNT = ["", "한", "두", "세", "네", "다섯", "여섯", "일곱", "여덟", "아홉", "열"];
const REWRITE_TEXT = "이대로는 시작할 수 없어요. 사람들의 이름과 중요하게 보는 것을 다시 적고 승인해 주세요.";

export function DiscussionCard({ jobId }: { jobId: string }) {
  const q = useJob(DISCUSSION, jobId);
  const job = q.data;
  const ended = !!job && RESEARCH_ENDED.has(job.status);
  // Whether its texts are drawn whole, decided once: of a discussion first seen over, what changed alone; of one seen
  // going, all — its end folds nothing that is being read (#721 C9). What is kept from before says only that it was going then.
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
      {job.files && (
        <div className="muted small" data-testid="discussion-files">
          {filesText(job.files, !ended && job.approvedAt === null).map((l) => (
            <p key={l}>{l}</p>
          ))}
        </div>
      )}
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
      people: plan.people.map(({ name, care, against }) => ({ name, care, against, count: 1 })),
      ...cur,
      ...d,
    }));
  /** Whether it is gathered first, and what is looked for, one a line (#721 C14): beside the draft, no edit of it. */
  const [gather, setGather] = useState(true);
  const [sought, setSought] = useState(plan.gather ?? "");
  const lines = gatherLines(sought);
  const unfit = gather ? DiscussionGather.safeParse(sought).error?.issues[0]?.message : undefined;
  const approve = useAction(DISCUSSION, job, (d: ApproveDiscussionRequest) => discussion.approve(job.id, d));
  const refused = approve.error instanceof ApiError && approve.error.status === 400;
  const mode = (draft ?? plan).mode;
  const people: DiscussionPeople = draft?.people ?? plan.people;
  const { minPeople, maxPeople } = DISCUSSION_LIMITS;
  const all = headcount(people);
  const withFiles = !!job.files && job.files.gone < job.files.count;
  /** What is being edited. Turned off, it is shown as it was left and nothing of it changes; on again, it goes on. */
  const editing = off ? null : draft;
  // What was refused before is not said of it once it is on again.
  const { reset } = approve;
  useEffect(() => {
    if (off) reset();
  }, [off, reset]);
  /** What to change of it before it can be approved. */
  const issue = draft ? DiscussionPeople.safeParse(people).error?.issues[0] : undefined;
  const whose = typeof issue?.path[0] === "number" ? `${issue.path[0] + 1}번째 사람: ` : "";
  const change = (i: number, p: Partial<DiscussionPeople[number]>) =>
    editing && edit({ people: editing.people.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  return (
    <>
      <p className="small">
        <strong data-testid="discussion-title">{plan.title}</strong> · 예상{" "}
        {estimateMinutes(all) + (gather ? DISCUSSION_LIMITS.gatherMinutes : 0)}분 · 최대 15분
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
      <p className="small" role="status" data-testid="discussion-headcount">
        <strong>함께 이야기할 사람 · {all}명</strong> <span className="muted">({maxPeople}명까지)</span>
      </p>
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
                <span className="discussion-many">
                  <span className="discussion-count">
                    <button
                      type="button"
                      aria-label={`${i + 1}번째 사람 줄이기`}
                      disabled={(p.count ?? 1) < 2 || all <= minPeople}
                      onClick={() => change(i, { count: (p.count ?? 1) - 1 })}
                    >
                      −
                    </button>
                    <strong className="small">{p.count ?? 1}명</strong>
                    <button
                      type="button"
                      aria-label={`${i + 1}번째 사람 늘리기`}
                      disabled={all >= maxPeople}
                      onClick={() => change(i, { count: (p.count ?? 1) + 1 })}
                    >
                      +
                    </button>
                  </span>
                  <button
                    type="button"
                    className="ghost small"
                    aria-label={`${i + 1}번째 사람 빼기`}
                    title={p.against ? "반대 맡은 사람은 뺄 수 없어요" : undefined}
                    disabled={p.against || all - (p.count ?? 1) < minPeople}
                    onClick={() => edit({ people: editing.people.filter((_, j) => j !== i) })}
                  >
                    ✕
                  </button>
                </span>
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
                <strong>{p.name}</strong> {(p.count ?? 1) > 1 && <span className="small">{p.count}명</span>}{" "}
                {p.against && <Against />}
                <span className="discussion-care muted small">중요하게 보는 것: {p.care}</span>
              </>
            )}
          </li>
        ))}
      </ul>
      {editing && (
        <p className="muted small">한 사람을 여럿으로 늘리면 이름 뒤에 번호가 붙고, 저마다 따로 생각해요.</p>
      )}
      {editing && issue && (
        <p className="small" role="status" data-testid="discussion-rule">
          {whose}
          {issue.message}
        </p>
      )}
      {job.owned && !off ? (
        <div className="discussion-gather">
          <div className="discussion-mode" role="group" aria-label="자료">
            {[true, false].map((on) => (
              <button
                key={String(on)}
                type="button"
                className="small"
                aria-pressed={gather === on}
                onClick={() => setGather(on)}
              >
                {on ? "자료를 먼저 모으기" : "주어진 것만으로"}
              </button>
            ))}
          </div>
          {gather && (
            <>
              <label className="small">
                웹에서 찾을 것{" "}
                <span className="muted">(한 줄에 하나, 다섯 줄까지. 비우면 주제에 맞게 골라요)</span>
                <textarea
                  rows={Math.max(3, lines.length)}
                  value={sought}
                  onChange={(e) => setSought(e.target.value)}
                  data-testid="discussion-sought"
                />
              </label>
              <p className="muted small">
                모델을 한 번 더 부르고, 그 안에서 검색 도구를 최대 {DISCUSSION_LIMITS.gatherCalls}번 써요. 쓸
                만한 자료를 하나도 찾지 못하면 토론을 시작하지 않아요.
              </p>
            </>
          )}
          {unfit && (
            <p className="small" role="status" data-testid="discussion-gather-rule">
              {unfit}
            </p>
          )}
        </div>
      ) : (
        <>
          <p className="small">자료를 먼저 모을지는 승인할 때 정해요.</p>
          {lines.length > 0 && (
            <ul className="small" data-testid="discussion-sought">
              {lines.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          )}
        </>
      )}
      <p className="muted small">
        {[...(gather ? (["gather"] as const) : []), ...STEPS, "close" as const]
          .map((s) => TITLE[s])
          .join(" → ")}
      </p>
      <p className="muted small">
        {COUNT[all]} 사람이 저마다 의견을 쓰고, 서로 묻고 답한 뒤 고쳐 쓰고, 처음과 무엇이 달라졌는지 말해요.
        더 나은 답 하나를 약속하지는 않아요.{" "}
        {gather
          ? `주제에 적은 글과 ${withFiles ? "붙인 파일, " : ""}모은 자료, 모델이 아는 것으로 써요. 모두가 같은 자료를 봐요.`
          : withFiles
            ? "주제에 적은 글과 붙인 파일, 모델이 아는 것만으로 쓰고, 웹은 찾지 않아요."
            : "주제에 적은 글과 모델이 아는 것만으로 쓰고, 웹이나 파일은 찾지 않아요."}{" "}
        승인하면 모델을 많아야 {all * 4 + 1 + Number(gather)}번 불러요. 화면을 닫아도 계속하고, 끝나면 알려
        드려요.
      </p>
      {job.owned && (
        <div className="research-actions">
          {editing && all < maxPeople && (
            <button
              type="button"
              className="ghost small"
              onClick={() =>
                edit({ people: [...editing.people, { name: "", care: "", against: false, count: 1 }] })
              }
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
              disabled={approve.isPending || !!issue || !!unfit}
              // Refused as written — edited or not (the plan's own people too): they are to be written again.
              onClick={() =>
                approve.mutate(
                  { ...draft, ...(gather && { gather: sought }) },
                  { onError: (e) => void (e instanceof ApiError && e.status === 400 && edit()) },
                )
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

type Text = { person: string; status: DiscussionTurn["status"] };
/** A section's texts, one for each person in the people's order, and how each is drawn. */
type Part = {
  id: Section;
  texts: readonly Text[];
  /** How many of something (opinions, questions, answers) the `i`th holds. */
  count: (i: number) => number;
  draw: (i: number) => ReactNode;
};
const NOT_WRITTEN = "적지 않았어요";
const Muted = ({ children }: { children: ReactNode }) => <p className="muted small">{children}</p>;

/** From the approval on: each stage's texts in the order of the people, whatever it ended as. */
function Talk({ job, whole }: { job: DiscussionJob; whole: boolean }) {
  const card = useRef<HTMLDivElement>(null);
  const release = useContext(ThreadFollow);
  /** How many of a section's texts, from its first, the reader has folded (0: opened). What comes later is open. */
  const [chosen, setChosen] = useState<ReadonlyMap<Section, number>>(new Map());
  const people = job.plan?.people ?? [];
  const nameOf = (id: string) => personName(people.find((p) => p.id === id) ?? { name: "사람" });
  const groups = groupsOf(people);
  const { material } = job;
  const items = material?.items ?? [];
  const says = mentions([...people, ...groups].map(personName), items.length, (n, from) => {
    release?.();
    // Folded, it is not there to go to until this is drawn.
    flushSync(() => setChosen((cur) => new Map([...cur, ["gather", 0]])));
    jump(from.closest(".research-card")?.querySelector(`[data-material="${n}"]`), "center");
  });
  /** One letter of the name, and for one of several the place among them. */
  const faceOf = (id: string) => {
    const turn = groups.map((g) => g.of.findIndex((p) => p.id === id) + 1).find((n) => n > 0);
    return `${Array.from(nameOf(id))[0]}${turn ?? ""}`;
  };
  const ended = RESEARCH_ENDED.has(job.status);
  const done = job.status === "done";
  const now = ended ? null : stageOf(job);

  const round = (n: number) => job.turns.filter((t) => t.round === n);
  const noFirst = new Set(
    round(1)
      .filter((t) => (ended ? t.status !== "done" : t.status === "missing"))
      .map((t) => t.person),
  );
  const opinions = (id: Section, n: number): Part => {
    const texts = round(n);
    return {
      id,
      texts,
      count: (i) => Number(texts[i]!.status === "done"),
      draw: (i) => (
        <Bubble>
          {/* Of an argued one no other place shows its line: the first's and the last's stand under 달라진 점. */}
          {id === "argue" && <div className="muted small">{says(texts[i]!.line)}</div>}
          {says(texts[i]!.body)}
        </Bubble>
      ),
    };
  };
  const asks = job.asks ?? [];
  const answers = job.answers ?? [];
  const parts: Record<Section, () => Part> = {
    gather: () => ({
      id: "gather",
      texts: items.map(() => ({ person: "", status: "done" })),
      count: () => 1,
      draw: (i) => <Material key={i} n={i + 1} m={items[i]!} />,
    }),
    first: () => opinions("first", 1),
    argue: () => opinions("argue", 2),
    revise: () => opinions("revise", 3),
    ask: () => ({
      id: "ask",
      texts: asks,
      count: (i) => questionsOf(asks[i]!, people, noFirst),
      draw: (i) => (
        <>
          {asks[i]!.parts.map((p, k) => (
            <Bubble key={k}>{says(p.text)}</Bubble>
          ))}
          {!asks[i]!.parts.some((p) => p.to.length) && <Muted>아무에게도 묻지 않았어요</Muted>}
        </>
      ),
    }),
    answer: () => ({
      id: "answer",
      texts: answers,
      count: (i) => new Set(answers[i]!.parts.flatMap((p) => p.q ?? [])).size,
      draw: (i) => (
        <Answers a={answers[i]!} got={received(asks, answers[i]!.person)} nameOf={nameOf} says={says} />
      ),
    }),
    changed: () => {
      const texts = round(3);
      return {
        id: "changed",
        texts,
        count: () => 1,
        draw: (i) => (
          <Changed
            first={round(1).find((t) => t.person === texts[i]!.person)?.line ?? ""}
            last={texts[i]!}
            label={job.asks ? "달라진 점" : "바꾼 것"}
            says={says}
          />
        ),
      };
    },
  };
  /** Nobody asked this one anything (said so in a line), or this one is out: not one that is waited for. */
  const idle = (id: Section, t: Text) =>
    noFirst.has(t.person) ? id !== "first" : id === "answer" && !received(asks, t.person).mine.length;

  const talked = job.asks || !round(2).length ? STEPS : OLD_STEPS;
  const steps: Section[] = material ? ["gather", ...talked] : talked;
  const at = now === "close" ? steps.length : now ? steps.indexOf(now) : -1;
  const wrote = (t: Text) => t.status === "done" && (!("parts" in t) || (t.parts as unknown[]).length > 0);
  /**
   * The last stage it came to, going or ended alike: one with a text that was begun, by who is not out (theirs are
   * `missing` from the first stage's end on). The first, once approved, with none too: whose are missing (C15) — but
   * not before there is material to begin with (#721 C17).
   */
  const last = steps.reduce(
    (n, id, i) =>
      id !== "changed" && parts[id]().texts.some((t) => t.status !== "waiting" && !noFirst.has(t.person))
        ? i
        : n,
    material && material.status === "done" && items.length ? 1 : 0,
  );
  /** What changed is there once all have revised — or it ended, with a first line to show (#721 C6). */
  const compared = ended ? round(1).some(wrote) : now === "close";
  const shown = steps
    .filter((id, i) => !!job.approvedAt && (id === "changed" ? compared : i <= last))
    .map((id) => parts[id]())
    .filter((p) => p.texts.length > 0)
    .map((p) => ({ ...p, size: p.id === now ? shownOf(p.texts) : p.texts.length }));
  const total = (p: Part, from: number, to: number) =>
    p.texts.slice(from, to).reduce((n, _, i) => n + p.count(from + i), 0);
  const any = shown.some((p) => p.texts.slice(0, p.size).some(wrote));
  const foldedOf = (p: (typeof shown)[number]) =>
    Math.min(p.size, chosen.get(p.id) ?? (whole || p.id === "changed" || !any ? 0 : p.size));
  const allOpen = shown.every((p) => !foldedOf(p));
  const choose = (of: typeof shown, open: boolean) => {
    // Opened at the thread's end, what is opened stays where it was pressed.
    if (open) release?.();
    setChosen((cur) => new Map([...cur, ...of.map((p) => [p.id, open ? 0 : p.size] as const)]));
  };
  /** To a section's heading; 정리 is the message's text after the card. */
  const go = (step: Section | "close") => {
    const to =
      step === "close"
        ? card.current?.closest(".research-card")?.nextElementSibling
        : card.current?.querySelector(`[data-stage="${step}"]`);
    release?.();
    jump(to, "start");
  };

  const going = now && now !== "close" ? parts[now]() : undefined;
  const waited = going?.texts.filter((t) => !idle(going.id, t)) ?? [];
  const left = going?.texts.slice(shownOf(going.texts)).filter((t) => !idle(going.id, t)) ?? [];
  const count = (p: Section) => total(parts[p](), 0, people.length);
  const moved = movedText(job.turns);
  return (
    <div ref={card}>
      {/* As high while it goes on as once it is over: nothing under it moves as it ends. */}
      <div className="discussion-now small">
        {now ? (
          <Stage
            job={job}
            step={`${TITLE[now]}${waited.length ? ` (${waited.length - left.length}/${waited.length})` : ""}`}
          />
        ) : (
          <p data-testid="discussion-ended">
            {done
              ? `${COUNT[people.length] ?? ""} 사람 · ${items.length ? `자료 ${items.length}개 · ` : ""}${
                  job.asks
                    ? `질문 ${count("ask")}개 · 답 ${count("answer")}개`
                    : `글 ${job.turns.filter(wrote).length}개`
                }`
              : job.status === "cancelled"
                ? "취소했어요."
                : `${discussionFailure(job.status === "stopped" ? "stopped" : (job.errorCode ?? "runtime_error"), material)}.`}
            {done && job.approvedAt && job.endedAt ? ` · ${minutes(job.endedAt - job.approvedAt)}` : ""}
          </p>
        )}
        {any && (
          <button
            type="button"
            className="small"
            onClick={() => choose(shown, !allOpen)}
            data-testid="discussion-all"
          >
            {allOpen ? "모두 접기" : "모두 펼치기"}
          </button>
        )}
      </div>
      {shown.length > 0 && (
        <nav className="discussion-steps" aria-label="차례로 건너뛰기">
          {[...steps, "close" as const].map((step, i) => (
            <button
              key={step}
              type="button"
              className={`ghost small${done || i < at ? " past" : ""}`}
              aria-current={step === now ? "step" : undefined}
              disabled={step === "close" ? !done : !shown.some((p) => p.id === step)}
              onClick={() => go(step)}
            >
              <span aria-hidden>✓ </span>
              {TITLE[step]}
            </button>
          ))}
        </nav>
      )}
      {shown.map((p) => {
        const folded = foldedOf(p);
        const title = TITLE[p.id];
        return (
          <section key={p.id} aria-label={title} data-testid="discussion-stage-texts">
            <h4 data-stage={p.id}>
              <button
                type="button"
                className="discussion-sep"
                aria-expanded={!folded}
                disabled={!p.size}
                onClick={() => choose([p], !!folded)}
              >
                <span>
                  {p.id === "changed"
                    ? [title, moved].filter(Boolean).join(" · ")
                    : folded
                      ? `${FOLDED[p.id]} ${total(p, 0, folded)}개`
                      : title}
                  {p.size > 0 && (
                    <span className="discussion-fold" aria-hidden>
                      {folded ? "펼치기" : "접기"}
                    </span>
                  )}
                </span>
              </button>
            </h4>
            <ul className={p.id === "changed" ? "discussion-changes" : "discussion-turns"}>
              {p.texts.slice(folded, p.size).map((t, k) => {
                if (p.id === "gather") return p.draw(folded + k);
                const i = people.findIndex((x) => x.id === t.person);
                const lost = t.status !== "done" && p.id !== "changed" && p.id !== "answer";
                const alone = p.id === "answer" && !noFirst.has(t.person) && idle(p.id, t);
                return (
                  <li
                    key={t.person}
                    data-testid="discussion-turn"
                    data-stage-of={p.id}
                    data-status={t.status}
                  >
                    {alone ? (
                      <>
                        <strong className="small">{nameOf(t.person)}</strong>
                        <Muted>받은 질문이 없었어요</Muted>
                      </>
                    ) : (
                      <>
                        <span className="discussion-face" data-c={i % 10} aria-hidden>
                          {faceOf(t.person)}
                        </span>
                        <div className="discussion-said">
                          <span className="small">
                            <strong>{nameOf(t.person)}</strong> <span className="sr-only">{title}</span>
                            {people[i]?.against && p.id !== "changed" && <Against />}
                            {p.id === "changed" && <Moved t={t as DiscussionTurn} />}
                          </span>
                          {noFirst.has(t.person) && p.id !== "first" ? (
                            <Muted>첫 의견을 쓰지 못해 빠졌어요</Muted>
                          ) : lost ? (
                            <Muted>쓰지 못했어요</Muted>
                          ) : (
                            p.draw(folded + k)
                          )}
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
            {p.id === "gather" && (
              <Gathered m={material!} at={gatheredAt(job.approvedAt, material)} gather={job.plan?.gather} />
            )}
          </section>
        );
      })}
      {now === "gather" && (
        <p className="muted small" data-testid="discussion-gathering">
          {job.activity?.label ?? "웹에서 자료를 찾고 있어요"}
        </p>
      )}
      {(left.length > 0 || now === "close") && (
        <p className="discussion-beside muted small" data-testid="discussion-writing">
          {left[0] && <strong>{nameOf(left[0].person)}</strong>}
          <span>
            {left[0] ? "" : "정리를 "}쓰고 있어요{left.length > 1 && ` (뒤에 ${left.length - 1}명)`}
          </span>
        </p>
      )}
      {done && !job.document && (
        <p className="small" data-testid="discussion-no-document">
          토론 기록 문서를 만들지 못했어요. 글은 여기서 모두 읽을 수 있어요.
        </p>
      )}
      {now && job.owned && <Actions kind={DISCUSSION} job={job} stop />}
    </div>
  );
}

/** Shown and focused: a part of the card, or what is after it. */
function jump(to: Element | null | undefined, block: "start" | "center") {
  if (!(to instanceof HTMLElement)) return;
  to.tabIndex = -1;
  to.scrollIntoView({ block });
  to.focus({ preventScroll: true });
}

/**
 * One thing that was gathered (#721 C16): what it says in the model's words, the page's own, and where it is from, each
 * by itself.
 */
function Material({ n, m }: { n: number; m: DiscussionMaterial["items"][number] }) {
  const href = hasMask(m.url) ? null : safeHref(m.url);
  const title = m.title || m.site || "웹 페이지";
  return (
    <li className="discussion-material" data-material={n} data-testid="discussion-material">
      <strong className="small">자료 {n}</strong>
      <div className="md plain">{m.claim}</div>
      <div className="discussion-quote small md plain">{m.quote}</div>
      <div className="small">
        {href ? (
          <a href={href} target="_blank" rel="noopener noreferrer">
            {title}
          </a>
        ) : (
          title
        )}
      </div>
      <div className="discussion-beside muted small">
        {m.site && <span>{m.site}</span>}
        <span>{materialDay(m.publishedAt)}</span>
      </div>
      <div className="muted small" data-testid="discussion-address">
        {m.url}
      </div>
    </li>
  );
}
/** Of all of it: when it was gathered, what was not found, and that it was cut short. */
function Gathered({
  m,
  at,
  gather,
}: {
  m: DiscussionMaterial;
  at: number | null;
  gather: string | undefined;
}) {
  const missing = notFound(m, gather);
  return (
    <div className="discussion-gathered" data-testid="discussion-gathered">
      {at !== null && (
        <p className="discussion-beside muted small">
          <span>모은 때</span>
          <time dateTime={new Date(at).toISOString()}>{placeAsOf(at)}</time>
        </p>
      )}
      {missing.count > 0 && (
        <div className="muted small" data-testid="discussion-lacking">
          <p>{missing.lines.length ? "찾지 못한 것" : `${missing.count}가지를 찾지 못했어요.`}</p>
          <ul>
            {missing.lines.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        </div>
      )}
      {m.cut && <Muted>모으다가 끊겨서 그때까지 확인한 것만 썼어요.</Muted>}
    </div>
  );
}

type Says = (text: string) => ReactNode;
/**
 * Someone's words as they were written (no markup of theirs), each `[자료 N]` of what was gathered a button that goes
 * there (`open`), and each `@이름` of these people in them marked: found as names
 * are told apart (`nameKey`), the longest there is on its line, and never a part of a letter.
 * Everything they wrote is drawn by this, wherever it stands in the card.
 */
function mentions(names: string[], count: number, open: (n: number, from: Element) => void): Says {
  const refs = (text: string): ReactNode => {
    const out: ReactNode[] = [];
    let at = 0;
    for (const m of text.matchAll(MATERIAL_REF)) {
      const n = Number(m[1]);
      if (n < 1 || n > count) continue;
      out.push(
        text.slice(at, m.index),
        <button
          key={m.index}
          type="button"
          className="discussion-ref"
          onClick={(e) => open(n, e.currentTarget)}
        >
          {m[0]}
        </button>,
      );
      at = m.index + m[0].length;
    }
    return out.length ? [...out, text.slice(at)] : text;
  };
  const keys = new Set(names.map(nameKey));
  const most = Math.max(0, ...[...keys].map((k) => k.length));
  /** Where the name that begins at `from` ends; `from` when none does. */
  const endOf = (text: string, from: number) => {
    let end = from;
    for (let i = from + 1; i <= text.length && text[i - 1] !== "\n"; i++) {
      const key = nameKey(text.slice(from, i));
      if (key.length > most) break;
      if (keys.has(key) && /\S/.test(text[i - 1]!) && nameKey(text.slice(from, i + 1)).startsWith(key))
        end = i;
    }
    return end;
  };
  return (text) => {
    const out: ReactNode[] = [];
    let at = 0;
    for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", Math.max(i + 1, at))) {
      const end = endOf(text, i + 1);
      if (end === i + 1) continue;
      out.push(
        refs(text.slice(at, i)),
        <span key={i} className="discussion-at">
          {text.slice(i, end)}
        </span>,
      );
      at = end;
    }
    return (
      <div className="md plain">
        {out}
        {refs(text.slice(at))}
      </div>
    );
  };
}
const Bubble = ({ children }: { children: ReactNode }) => <div className="discussion-bubble">{children}</div>;

/** One person's answers in the order written, each under its question; then what has none, and why. */
function Answers({
  a,
  got,
  nameOf,
  says,
}: {
  a: DiscussionAnswer;
  got: ReturnType<typeof received>;
  nameOf: (id: string) => string;
  says: Says;
}) {
  const all = [...got.mine, ...got.over];
  const question = (id: string | null) => {
    const i = all.findIndex((q) => q.id === id);
    return (
      i >= 0 && (
        <div className="discussion-quote small">
          <strong className="discussion-beside">
            <span>질문 {i + 1}</span>
            <span>{nameOf(all[i]!.from)}</span>
          </strong>
          {says(all[i]!.text)}
        </div>
      )
    );
  };
  return (
    <>
      {a.parts.map((p, i) => (
        <Bubble key={i}>
          {question(p.q)}
          {says(p.text)}
        </Bubble>
      ))}
      {unanswered(a, got).map(({ q, why }) => (
        <Bubble key={q.id}>
          {question(q.id)}
          <Muted>{why}</Muted>
        </Bubble>
      ))}
    </>
  );
}

/** Whether one's opinion moved — as the one who wrote it says; nothing of who wrote no word of it. */
const Moved = ({ t }: { t: DiscussionTurn }) =>
  t.status === "done" &&
  t.changed !== "" && (
    <span
      className={`chip small${unchanged(t.changed) ? "" : " discussion-moved"}`}
      data-testid="discussion-moved"
    >
      {unchanged(t.changed) ? "그대로예요" : "달라졌어요"}
    </span>
  );

/** The line saved with the first opinion beside the one now, then what changed and what stays, as written (#721 C6). */
function Changed({
  first,
  last,
  label,
  says,
}: {
  first: string;
  last: DiscussionTurn;
  label: string;
  says: Says;
}) {
  const written = last.status === "done";
  return (
    <>
      <dl className="discussion-two small">
        <div>
          <dt>처음</dt>
          <dd data-testid="discussion-then">{says(first)}</dd>
        </div>
        <div className="now">
          <dt>지금</dt>
          <dd data-testid="discussion-since">
            {written ? says(last.line) : <Muted>고쳐 쓰지 못했어요</Muted>}
          </dd>
        </div>
      </dl>
      {written && (
        <dl className="discussion-why small">
          <dt>{label}</dt>
          <dd data-testid="discussion-changed">{says(last.changed || NOT_WRITTEN)}</dd>
          <dt className="stays">끝까지 남는 반대</dt>
          <dd data-testid="discussion-objection">{says(last.objection || NOT_WRITTEN)}</dd>
        </dl>
      )}
    </>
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
    <p data-testid="discussion-stage">
      <span className="research-pulse" aria-hidden />
      {step} · {minutes(used)} / 15분
    </p>
  );
}
