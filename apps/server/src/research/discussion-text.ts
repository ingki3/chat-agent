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
  type DiscussionPerson,
  type DiscussionPlan,
  type DiscussionTurn,
} from "@agentlee/shared";
import { INSTRUCTIONS_DIR } from "../instructions/assemble.js";
import { scrubKnown } from "../secrets/known.js";
import { firstJson, PROMPT_HEADER } from "./prompts.js";
import { codeSpan, oneLine, previewOf } from "./report.js";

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

export const discussionPlanTurn = (t: Topic) => [DISCUSSION_MARK.plan, ...topicLines(t)].join("\n\n");

const MODE_LABEL: Record<DiscussionMode, string> = { create: "창작", analyze: "분석" };
const ROUND_LABEL = { 1: "첫 생각", 2: "서로 따진 것", 3: "고쳐 쓴 생각" } as const;
/** What a card and the document say where a writer left no such line. */
const NOT_WRITTEN = "적지 않았어요";

/** The finished texts of these rounds: other people's words, so as external content, each with its writer's name. */
function said(plan: DiscussionPlan, turns: readonly DiscussionTurn[], keep: (t: DiscussionTurn) => boolean) {
  const nameOf = new Map(plan.people.map((p) => [p.id, oneLine(p.name)]));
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
  me: DiscussionPerson,
  round: DiscussionTurn["round"],
): string {
  return [
    DISCUSSION_MARK[ROUND_PROMPT[round]],
    ...topicLines(input),
    `종류: ${MODE_LABEL[input.plan.mode]}`,
    `너의 이름: ${oneLine(me.name)}`,
    `네가 중요하게 보는 것: ${oneLine(me.care)}`,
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
/** One line, without control characters (a document's title takes none). */
// eslint-disable-next-line no-control-regex -- taking control characters out is the point
const plain = (s: string) => scrubKnown(s).replace(/[\0-\x1f\x7f]+/g, " ");

/**
 * The plan answer: a plan (three to five people, other names, one who objects — the rule the card's edits are held to),
 * one clarifying question, or nothing usable.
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
  const people = DiscussionPeople.safeParse(
    (Array.isArray(v.people) ? v.people : []).map((x: unknown) => {
      const p = x && typeof x === "object" ? (x as Record<string, unknown>) : {};
      const field = (k: string, n: number) => (typeof p[k] === "string" ? clip(plain(p[k]), n) : "");
      return {
        name: field("name", DISCUSSION_LIMITS.nameChars),
        care: field("care", DISCUSSION_LIMITS.careChars),
        against: p.against === true,
      };
    }),
  );
  if (!mode.success || !people.success) return undefined;
  const title = typeof v.title === "string" ? clip(plain(v.title), 120) : "";
  return { kind: "plan", plan: planWith(title || "토론", mode.data, people.data) };
}

/** A plan of these people: their ids and the estimate are the server's. */
export const planWith = (title: string, mode: DiscussionMode, people: DiscussionPeople): DiscussionPlan => ({
  title,
  mode,
  people: people.map((p, i) => ({ id: `p${i + 1}`, name: p.name, care: p.care, against: p.against })),
  estimateMinutes: discussionMinutes(people.length),
});

/**
 * `text` within `limit` characters: its whole sentences (`previewOf`) — or, when not one ends within it, its first
 * `limit` characters. Never empty when `text` is not (C10).
 */
export function cutText(text: string, limit: number): string {
  const t = text.trim();
  const whole = previewOf(t, limit).text.trim();
  return whole || Array.from(t).slice(0, limit).join("");
}

/** A line of the asked form: its label (bold or a list mark tolerated) and what follows. */
const LABELLED =
  /^\s*(?:[-*]\s+)?(\*\*|__)?(한 줄|바꾼 것|(?:끝까지 )?남는 반대)\s*(?:\1)?\s*[:：]\s*(?:\1)?\s*(\S.*)$/u;

/**
 * A finished answer as it is kept: known secrets masked first, then the labelled lines read wherever they stand (also
 * past where the body is cut), then the body — the rest — cut. An answer of labelled lines only is its own body, whole.
 * `바꾼 것` and `남는 반대` are read of round 3 only (before, such a line is the writer's own words). Undefined: nothing
 * was written.
 */
export function readTurn(
  text: string,
  round: DiscussionTurn["round"],
): Pick<DiscussionTurn, "line" | "body" | "changed" | "objection"> | undefined {
  const masked = scrubKnown(text).trim();
  if (!masked) return undefined;
  const found = { line: [] as string[], changed: [] as string[], objection: [] as string[] };
  const rest = masked.split(/\r\n?|\n/).filter((l) => {
    const m = LABELLED.exec(l);
    if (!m) return true;
    const key = m[2] === "한 줄" ? "line" : m[2] === "바꾼 것" ? "changed" : "objection";
    // A second `한 줄` stays in the body: nothing written goes missing.
    if (key === "line" ? found.line.length : round !== 3) return true;
    found[key].push(m[3]!.trim());
    return false;
  });
  const all = rest.join("\n").trim() || masked;
  const first = sentenceSpans(all)[0];
  return {
    line: cutText(
      found.line[0] ?? (first ? all.slice(first.start, first.end) : all),
      DISCUSSION_LIMITS.lineChars,
    ),
    body: cutText(all, DISCUSSION_LIMITS.bodyChars),
    changed: cutText(found.changed.join("\n"), DISCUSSION_LIMITS.noteChars),
    objection: cutText(found.objection.join("\n"), DISCUSSION_LIMITS.noteChars),
  };
}

/** The closing as it is kept: no `[1]` (it cites nothing — the screen would draw one as a source), cut; or none. */
export function readClosing(text: string): string | undefined {
  // Masked again once the numbers are out: taking one out can make a known value whole.
  const t = scrubKnown(scrubKnown(text).replace(/ ?\[\d+\]/g, ""));
  return cutText(t, DISCUSSION_LIMITS.closingChars) || undefined;
}

// ---- the record document ----

/** Where a line's own text starts: past spaces, quote marks and list marks. */
const LINE_HEAD = /^((?:[ \t]|>|[-*+][ \t]|\d{1,9}[.)][ \t])*)(\[|`{3,}|~{3,})/;

/**
 * Someone's words as a quote, every line of them shown: what Markdown would take away is escaped — a callout's marker
 * or a link's definition at a line's start, a fence's mark, a link's address, a `$` that would open a formula —
 * and each line stays one (a hard break). Nothing else is changed: a value that turns out to be a secret later is found
 * in it as it was written.
 */
export const quoted = (text: string) =>
  text
    .split(/\r\n?|\n/)
    .map((l) => l.trimEnd())
    .map((l) => l.replace(LINE_HEAD, (_, head: string, mark: string) => head + mark.replace(/./g, "\\$&")))
    .map((l) => (l ? `> ${l.replaceAll("](", "]\\(").replaceAll("$", "\\$")}  ` : ">"))
    .join("\n");

export const CLOSING_MISSING = "정리를 쓰지 못했어요.";

export type DiscussionRecord = Topic & {
  plan: DiscussionPlan;
  /** "2027-01-01" (Asia/Seoul). */
  date: string;
  turns: readonly DiscussionTurn[];
  closing: string | undefined;
};

/** The whole discussion, nothing folded: the topic, the people, every finished text, the closing last as written. */
export function renderDiscussion(r: DiscussionRecord): string {
  const name = (id: string) => codeSpan(oneLine(r.plan.people.find((p) => p.id === id)?.name ?? id));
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
      quoted(t.body),
      ...(n === 3
        ? [
            "**바꾼 것**",
            quoted(t.changed || NOT_WRITTEN),
            "**끝까지 남는 반대**",
            quoted(t.objection || NOT_WRITTEN),
          ]
        : []),
    ]),
  ]);
  return [
    `# ${codeSpan(oneLine(r.plan.title))}`,
    `토론 기록 · ${r.date} · ${MODE_LABEL[r.plan.mode]} · ${r.plan.people.length}명`,
    "모델이 사람마다 역할을 맡아 쓴 글이에요. 사실인지 확인하지 않았어요.",
    ...(gone.length ? ["## 빠진 글", gone.join("\n")] : []),
    "## 주제",
    quoted(r.question),
    ...(r.clarify ? ["**되물은 것**", quoted(r.clarify.question), "**답**", quoted(r.clarify.answer)] : []),
    "## 사람들",
    r.plan.people
      .map((p) => `- ${name(p.id)}: ${codeSpan(oneLine(p.care))}${p.against ? " — 반대를 맡음" : ""}`)
      .join("\n"),
    ...texts,
    "## 정리",
    r.closing ?? CLOSING_MISSING,
  ].join("\n\n");
}
