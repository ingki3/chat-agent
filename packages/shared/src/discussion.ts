import { z } from "zod";
import { ResearchErrorCode, ResearchStatus } from "./research.js";

/**
 * 토론 (#665, docs/decisions/discussion.md): three to five people, each caring about something else, write a first
 * thought on their own (1), argue with each other's (2) and revise (3); a moderator then sums up where they met and
 * parted (4). The result is that course itself — not a better answer, and nothing in it is fact-checked. It is a job of
 * the 깊이 조사 engine (`research_jobs.kind`): the same routes, statuses, limits of one job at a time and restarts.
 */
export const DISCUSSION_LIMITS = {
  /** From the approval (planning is not counted); time the server was down counts. */
  totalMs: 15 * 60_000,
  /** One text at most; and at this much before the deadline what is still being written is left for the closing. */
  turnMs: 3 * 60_000,
  closingMs: 3 * 60_000,
  /** Kept back for the server's own end (the document, the message). */
  wrapUpMs: 10_000,
  concurrency: 3,
  minPeople: 3,
  maxPeople: 5,
  /** Fewer finished first thoughts than this, and there is no discussion. */
  minFirst: 2,
  nameChars: 20,
  careChars: 200,
  bodyChars: 1500,
  /** What changed, and the objection that stays. */
  noteChars: 500,
  lineChars: 120,
  closingChars: 4000,
} as const;

/** What it is for: making something, or weighing something. */
export const DiscussionMode = z.enum(["create", "analyze"]);
export type DiscussionMode = z.infer<typeof DiscussionMode>;

/**
 * What a name is told apart by: without the characters nobody sees, its letters put together (NFC) — in this order: one
 * between two parts of a letter keeps them apart — and its spaces as one. Only compared, never kept.
 */
const nameKey = (s: string) =>
  s
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();

/**
 * One line of 1–`n` characters (code points) with something to see on it, kept as written but for the spaces at its
 * ends. A line break or a control character is refused, not turned into a space: what is checked is what is kept.
 */
const line = (n: number) =>
  z
    .string()
    .refine((s) => !/[\p{Cc}\u2028\u2029]/u.test(s), "one line")
    .trim()
    .refine((s) => nameKey(s) !== "" && Array.from(s).length <= n);

/** The people of a discussion as written — the one rule of the card's edits, the approval and the model's plan (C3). */
export const DiscussionPeople = z
  .array(
    z
      .object({
        name: line(DISCUSSION_LIMITS.nameChars),
        /** What this person cares about. */
        care: line(DISCUSSION_LIMITS.careChars),
        /** The one who is asked to object. */
        against: z.boolean(),
      })
      .strict(),
  )
  .min(DISCUSSION_LIMITS.minPeople)
  .max(DISCUSSION_LIMITS.maxPeople)
  .refine((ps) => new Set(ps.map((p) => nameKey(p.name))).size === ps.length, "names must differ")
  .refine((ps) => ps.filter((p) => p.against).length === 1, "exactly one objects");
export type DiscussionPeople = z.infer<typeof DiscussionPeople>;

/** Minutes a discussion of this many people takes (a guess, shown before the approval). */
export const discussionMinutes = (people: number) => people + 1;

/** The plan as stored and shown. Its texts are not measured again: a masked one may be longer than what was written. */
export const DiscussionPlan = z.object({
  title: z.string().min(1),
  mode: DiscussionMode,
  people: z.array(
    z.object({ id: z.string().min(1).max(16), name: z.string(), care: z.string(), against: z.boolean() }),
  ),
  estimateMinutes: z.number().int().min(1),
});
export type DiscussionPlan = z.infer<typeof DiscussionPlan>;
export type DiscussionPerson = DiscussionPlan["people"][number];

/** One person's text of one round (1 the first thought, 2 arguing, 3 revised). */
export const DiscussionTurn = z.object({
  person: z.string(),
  round: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  /** `missing`: not written — cut off, failed, empty, or its writer had no first thought. */
  status: z.enum(["waiting", "running", "done", "missing"]),
  /** The rest is empty until `done`. */
  line: z.string(),
  body: z.string(),
  /** Round 3 only; empty: the writer wrote none ("적지 않았어요"). */
  changed: z.string(),
  objection: z.string(),
});
export type DiscussionTurn = z.infer<typeof DiscussionTurn>;

/** A discussion as the API returns it, to its owner and to who its conversation is shared with. */
export const DiscussionJob = z.object({
  kind: z.literal("discussion"),
  id: z.string(),
  conversationId: z.string(),
  messageId: z.string(),
  status: ResearchStatus,
  question: z.string(),
  clarify: z.object({ question: z.string(), answer: z.string().nullable() }).nullable(),
  plan: DiscussionPlan.nullable(),
  turns: z.array(DiscussionTurn),
  /** Once done: whether the closing was written (it is the message's text), and the record document made. */
  closing: z.boolean(),
  document: z.boolean(),
  errorCode: ResearchErrorCode.nullable(),
  createdAt: z.number().int(),
  approvedAt: z.number().int().nullable(),
  deadlineAt: z.number().int().nullable(),
  endedAt: z.number().int().nullable(),
  /** +1 on every saved change. */
  version: z.number().int().min(0),
  owned: z.boolean(),
  /** The owner only: new discussions may be started now — a waiting one answered and approved (C21). */
  open: z.boolean().optional(),
});
export type DiscussionJob = z.infer<typeof DiscussionJob>;

/** `POST /api/research/:id/approve` of a discussion: the plan as it is, or the kind and the people as edited. */
export const ApproveDiscussionRequest = z.union([
  z.object({ mode: DiscussionMode, people: DiscussionPeople }).strict(),
  z.object({}).strict(),
]);
export type ApproveDiscussionRequest = z.infer<typeof ApproveDiscussionRequest>;

/** What a failure code says of a discussion (the codes are 깊이 조사's; its own words stay as they are). */
export const DISCUSSION_FAILURE_TEXT: Record<ResearchErrorCode | "stopped", string> = {
  no_connection: "Claude 연결이 없어요 — 설정 → 내 런타임 연결을 확인해 주세요",
  runtime_auth: "런타임 로그인이 만료됐거나 키가 맞지 않아요",
  usage_limit: "사용 한도에 도달했어요",
  runtime_error: "토론 중 오류가 났어요",
  plan_failed: "계획을 세우지 못했어요",
  no_findings: "첫 생각을 두 편 이상 쓰지 못했어요",
  server_restart: "서버 재시작으로 중단됐어요",
  conversation_gone: "대화가 삭제됐어요",
  not_allowed: "이 계정은 지금 Claude를 쓸 수 없어요",
  runtime_changed: "대화가 Codex로 바뀌어 멈췄어요",
  runtime_policy: "런타임이 허용된 범위를 벗어나 실행을 멈췄어요",
  stopped: "중지했어요",
};
