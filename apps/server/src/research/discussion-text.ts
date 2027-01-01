import fs from "node:fs";
import path from "node:path";
import {
  DISCUSSION_LIMITS,
  discussionMinutes,
  DiscussionMode,
  DiscussionPeople,
  frameExternal,
  RESEARCH_LIMITS,
  sentenceSpans,
  type DiscussionPlan,
  type DiscussionTurn,
} from "@agentlee/shared";
import { INSTRUCTIONS_DIR } from "../instructions/assemble.js";
import { scrubKnown } from "../secrets/known.js";
import { storedJson } from "../secrets/serialized.js";
import { firstJson, PROMPT_HEADER } from "./prompts.js";
import { codeSpan, previewOf } from "./report.js";

/**
 * 토론 (#665): its texts — the five step prompts (`instructions/discussion/`) and turns, what the server reads of the
 * model's answers, and the record document. Functions of their input only; the job itself is in `discussion.ts`.
 */

export const DISCUSSION_PROMPT_IDS = ["plan", "first", "argue", "revise", "close"] as const;
export type DiscussionPromptId = (typeof DISCUSSION_PROMPT_IDS)[number];
export type DiscussionPrompts = Record<DiscussionPromptId, string>;

/** Reads every prompt; throws when one is missing or malformed — at start-up, not at the first discussion. */
export function loadDiscussionPrompts(dir = path.join(INSTRUCTIONS_DIR, "discussion")): DiscussionPrompts {
  const read = (id: DiscussionPromptId) => {
    const src = fs.readFileSync(path.join(dir, `${id}.md`), "utf8").replace(/\r\n/g, "\n");
    const m = PROMPT_HEADER.exec(src);
    const body = m ? src.slice(m[0].length).trim() : "";
    if (m?.[1] !== id || !body) throw new Error(`discussion: ${id}.md is malformed`);
    return body;
  };
  return Object.fromEntries(DISCUSSION_PROMPT_IDS.map((id) => [id, read(id)])) as DiscussionPrompts;
}

/** The first line of every turn: which step it is (the FakeRuntime's script matches it too). */
export const DISCUSSION_MARK: Record<DiscussionPromptId, string> = {
  plan: "[토론 · 계획]",
  first: "[토론 · 첫 생각]",
  argue: "[토론 · 서로 따지기]",
  revise: "[토론 · 고쳐 쓰기]",
  close: "[토론 · 정리]",
};
export const ROUND_PROMPT = { 1: "first", 2: "argue", 3: "revise" } as const;

// ---- turns ----

export type Topic = { question: string; clarify: { question: string; answer: string } | null };

const topicLines = (t: Topic) => [
  `주제: ${t.question}`,
  ...(t.clarify
    ? [`확인 질문: ${t.clarify.question}`, `사용자의 답: ${t.clarify.answer} (다시 묻지 않는다)`]
    : []),
];

/** What the plan is asked for a second time with: that it is, and nothing of what was in the first or wrong with it. */
const PLAN_AGAIN =
  "앞서 세운 계획은 쓸 수 없었다. 사람의 이름을 다른 말로 다시 지어 계획을 새로 세운다. 이름은 서로 뚜렷이 다르게 하고, 사람과 출력 형식의 규칙을 모두 지킨다. 확인 질문은 하지 않는다.";

export const discussionPlanTurn = (t: Topic, again = false) =>
  [DISCUSSION_MARK.plan, ...topicLines(t), ...(again ? [PLAN_AGAIN] : [])].join("\n\n");

const MODE_LABEL: Record<DiscussionMode, string> = { create: "창작", analyze: "분석" };
const ROUND_LABEL = { 1: "첫 생각", 2: "서로 따진 것", 3: "고쳐 쓴 생각" } as const;
/** What a card and the document say where a writer left no such line. */
const NOT_WRITTEN = "적지 않았어요";

/** The finished texts of these rounds: other people's words, so as external content, each with its writer's name. */
function said(plan: DiscussionPlan, turns: readonly DiscussionTurn[], keep: (t: DiscussionTurn) => boolean) {
  const nameOf = new Map(plan.people.map((p) => [p.id, p.name]));
  return turns
    .filter((t) => t.status === "done" && keep(t))
    .map((t) =>
      frameExternal({
        source: "discussion",
        content: [
          `${nameOf.get(t.person)} — ${ROUND_LABEL[t.round]}`,
          t.body,
          ...(t.round === 3
            ? [`바꾼 것: ${t.changed || NOT_WRITTEN}`, `남는 반대: ${t.objection || NOT_WRITTEN}`]
            : []),
        ].join("\n"),
      }),
    );
}

/**
 * One person's turn: round 1 has nobody else's words (nor that there are others, by name); round 2 every first thought;
 * round 3 the writer's own first thought and every argument (C5).
 */
export function personTurn(
  input: Topic & { plan: DiscussionPlan; turns: readonly DiscussionTurn[] },
  person: string,
  round: DiscussionTurn["round"],
): string {
  const me = input.plan.people.find((p) => p.id === person)!;
  return [
    DISCUSSION_MARK[ROUND_PROMPT[round]],
    ...topicLines(input),
    `종류: ${MODE_LABEL[input.plan.mode]}`,
    `너의 이름: ${me.name}`,
    `네가 중요하게 보는 것: ${me.care}`,
    ...(me.against ? ["너는 반대를 맡았다."] : []),
    ...(round === 1
      ? []
      : said(
          input.plan,
          input.turns,
          (t) => t.round === round - 1 || (round === 3 && t.round === 1 && t.person === me.id),
        )),
  ].join("\n\n");
}

export const closingTurn = (input: Topic & { plan: DiscussionPlan; turns: readonly DiscussionTurn[] }) =>
  [
    DISCUSSION_MARK.close,
    ...topicLines(input),
    `종류: ${MODE_LABEL[input.plan.mode]}`,
    ...said(input.plan, input.turns, () => true),
  ].join("\n\n");

// ---- reading the answers ----

const clip = (s: string, n: number) => Array.from(s.trim()).slice(0, n).join("").trim();
/** The first line with something on it, without control characters (a document's title takes none). */
const firstLine = (s: string) =>
  s
    .trim()
    .split(/[\n\v\f\r\x85\u2028\u2029]/, 1)[0]!
    .replace(/\p{Cc}+/gu, " ");

/**
 * The plan answer: a plan, one clarifying question, or nothing usable. Its people are held to the card's own rule
 * (`DiscussionPeople`) as the model wrote them: nothing cut, filled in or turned into what fits.
 */
export function parseDiscussionPlan(
  text: string,
  opts: { mayClarify: boolean },
): { kind: "plan"; plan: DiscussionPlan } | { kind: "clarify"; question: string } | undefined {
  const v = firstJson(text) as Record<string, unknown> | undefined;
  if (!v || typeof v !== "object") return undefined;
  if (typeof v.clarify === "string" && v.clarify.trim() && opts.mayClarify && !Array.isArray(v.people))
    return { kind: "clarify", question: clip(scrubKnown(v.clarify), RESEARCH_LIMITS.clarifyChars) };
  const mode = DiscussionMode.safeParse(v.mode);
  if (!mode.success) return undefined;
  const title = typeof v.title === "string" ? clip(firstLine(scrubKnown(v.title)), 120) : "";
  const plan = planWith(title || "토론", mode.data, v.people);
  return plan && { kind: "plan", plan };
}

/**
 * A plan of these people, the model's and the approved one alike: their ids and the estimate are the server's. None when
 * they break the rule (`DiscussionPeople`), or when a name, or what someone cares about, would not be stored as it was
 * written — the people that were checked are the ones kept (C3).
 */
export function planWith(title: string, mode: DiscussionMode, written: unknown): DiscussionPlan | undefined {
  const people = DiscussionPeople.safeParse(written);
  if (!people.success) return undefined;
  const plan: DiscussionPlan = {
    title,
    mode,
    people: people.data.map((p, i) => ({ id: `p${i + 1}`, name: p.name, care: p.care, against: p.against })),
    estimateMinutes: discussionMinutes(people.data.length),
  };
  const kept = storedJson(plan, { column: "research_jobs.plan" });
  return kept.ok && JSON.stringify(kept.value.people) === JSON.stringify(plan.people) ? plan : undefined;
}

/**
 * `text` within `limit` characters: its whole sentences (`previewOf`) — or, when not one ends within it, its first
 * `limit` characters. Never empty when `text` is not (C10).
 */
export function cutText(text: string, limit: number): string {
  const t = text.trim();
  const whole = previewOf(t, limit).text.trim();
  return whole || Array.from(t).slice(0, limit).join("");
}

/**
 * A line of the asked form — `label:`, `**label**:` or `**label:**`, a list mark before it or not — and what follows, as
 * written. The bold is closed in one place only: a `**` after that is the writer's. Any other form is no label. The
 * space around its parts is of any kind (`GAP`) but a line's end.
 */
const GAP = "[^\\S\\n\\v\\f\\r\\u2028\\u2029]";
const LABEL = `(한 줄|바꾼 것|(?:끝까지 )?남는 반대)${GAP}*`;
const LABELLED = new RegExp(
  `^${GAP}*(?:[-*]${GAP}+)?(?:${LABEL}[:：]|\\*\\*${LABEL}\\*\\*${GAP}*[:：]|\\*\\*${LABEL}[:：]\\*\\*)${GAP}*(.*)$`,
  "su",
);
/** A line with nothing on it but marks (a rule, a fence). */
const BARE = /^[\s`~*_=#>-]*$/;

/**
 * A finished answer as it is kept: known secrets masked first, then the labelled lines read wherever they stand (also
 * past where the body is cut), then the body — the rest — cut. What it gives is what is saved. An answer of labelled
 * lines only, however often each, is its own body, whole. `바꾼 것` and `남는 반대` are read of round 3 only (before,
 * such a line is the writer's own words). Undefined: nothing was written.
 */
export function readTurn(
  text: string,
  round: DiscussionTurn["round"],
): Pick<DiscussionTurn, "line" | "body" | "changed" | "objection"> | undefined {
  const masked = scrubKnown(text).trim();
  if (!masked) return undefined;
  const lines = masked.split("\n").map((l) => {
    const m = LABELLED.exec(l);
    const label = m && (m[1] ?? m[2] ?? m[3]);
    const key = label === "한 줄" ? "line" : label === "바꾼 것" ? "changed" : "objection";
    return m && (key === "line" || round === 3) ? { l, key, says: m[4]!.trim() } : { l };
  });
  const said = (key: string) => lines.flatMap((x) => (x.key === key && x.says ? [x.says] : []));
  const [line] = said("line");
  // A label with nothing after it, and a second `한 줄`, stay in the body: nothing written goes missing.
  const taken = (x: (typeof lines)[number]) =>
    !!x.says && (x.key !== "line" || x === lines.find((y) => y.key === "line" && y.says));
  const body = lines.every((x) => x.key || BARE.test(x.l))
    ? masked
    : lines
        .filter((x) => !taken(x))
        .map((x) => x.l)
        .join("\n")
        .trim();
  const first = sentenceSpans(body)[0];
  const kept = (t: string, limit: number) => scrubKnown(cutText(t, limit));
  return {
    line: kept(line ?? (first ? body.slice(first.start, first.end) : body), DISCUSSION_LIMITS.lineChars),
    body: kept(body, DISCUSSION_LIMITS.bodyChars),
    changed: kept(said("changed").join("\n"), DISCUSSION_LIMITS.noteChars),
    objection: kept(said("objection").join("\n"), DISCUSSION_LIMITS.noteChars),
  };
}

/** The closing as it is kept: no `[1]` (it cites nothing — the screen would draw one as a source), cut; or none. */
export function readClosing(text: string): string | undefined {
  // Masked again once the numbers are out: taking one out can make a known value whole.
  const t = scrubKnown(scrubKnown(text).replace(/ ?\[\d+\]/g, ""));
  return scrubKnown(cutText(t, DISCUSSION_LIMITS.closingChars)) || undefined;
}

// ---- the record document ----

export const CLOSING_MISSING = "정리를 쓰지 못했어요.";

export type DiscussionRecord = Topic & {
  plan: DiscussionPlan;
  /** "2027-01-01" (Asia/Seoul). */
  date: string;
  turns: readonly DiscussionTurn[];
  closing: string | undefined;
};

/**
 * Someone's words, whole and as they were written — not a character put in, taken out or changed — in a fence longer
 * than any run of backticks in them. Its mark `글` is what the app folds its lines by (`styles.css`).
 */
function boxed(text: string): string {
  const fence = "`".repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((r) => r.length + 1)));
  return `${fence}글\n${text}\n${fence}`;
}

/** The whole discussion, nothing folded: the topic, the people, every finished text, the closing last as written. */
export function renderDiscussion(r: DiscussionRecord): string {
  const name = (id: string) => codeSpan(r.plan.people.find((p) => p.id === id)?.name ?? id);
  const round = (n: DiscussionTurn["round"], status: DiscussionTurn["status"]) =>
    r.turns.filter((t) => t.round === n && t.status === status);
  const noFirst = new Set(round(1, "missing").map((t) => t.person));
  const gone = [
    ...round(1, "missing").map((t) => `- ${name(t.person)}: 첫 생각을 쓰지 못해 뒤에서 빠졌어요.`),
    ...([2, 3] as const).flatMap((n) =>
      round(n, "missing")
        .filter((t) => !noFirst.has(t.person))
        .map((t) => `- ${name(t.person)}: ‘${ROUND_LABEL[n]}’을 쓰지 못했어요.`),
    ),
  ];
  const texts = ([1, 2, 3] as const).flatMap((n) => [
    `## ${ROUND_LABEL[n]}`,
    ...(round(n, "done").length ? [] : ["쓴 글이 없어요."]),
    ...round(n, "done").flatMap((t) => [
      `### ${name(t.person)}`,
      boxed(t.body),
      ...(n === 3
        ? [
            "**바꾼 것**",
            t.changed ? boxed(t.changed) : NOT_WRITTEN,
            "**끝까지 남는 반대**",
            t.objection ? boxed(t.objection) : NOT_WRITTEN,
          ]
        : []),
    ]),
  ]);
  return [
    `# ${codeSpan(r.plan.title)}`,
    `토론 기록 · ${r.date} · ${MODE_LABEL[r.plan.mode]} · ${r.plan.people.length}명`,
    "모델이 사람마다 역할을 맡아 쓴 글이에요. 사실인지 확인하지 않았어요.",
    ...(gone.length ? ["## 빠진 글", gone.join("\n")] : []),
    "## 주제",
    boxed(r.question),
    ...(r.clarify ? ["**되물은 것**", boxed(r.clarify.question), "**답**", boxed(r.clarify.answer)] : []),
    "## 사람들",
    r.plan.people
      .map((p) => `- ${name(p.id)}: ${codeSpan(p.care)}${p.against ? " — 반대를 맡음" : ""}`)
      .join("\n"),
    ...texts,
    "## 정리",
    r.closing ?? CLOSING_MISSING,
  ].join("\n\n");
}
