import { z } from "zod";
import { ResearchActivity, ResearchErrorCode, ResearchStatus } from "./research.js";

/**
 * 토론 (#665, #721, docs/decisions/discussion.md): three to ten people, each caring about something else, write a first
 * opinion on their own, ask each other (`@이름:`), answer, and revise, saying what changed; a moderator then sums up how
 * the opinions moved. The result is that course itself — not a better answer, and nothing in it is fact-checked. It is a
 * job of the 깊이 조사 engine (`research_jobs.kind`): the same routes, statuses, limits of one job at a time and restarts.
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
  maxPeople: 10,
  /** Fewer finished first opinions than this, and there is no discussion. */
  minFirst: 2,
  /** What one may ask, and what one is given to answer (more, where everyone's first is: `received`). */
  asks: 3,
  answers: 6,
  nameChars: 20,
  careChars: 200,
  bodyChars: 1500,
  /** What changed, and the objection that stays. */
  noteChars: 500,
  lineChars: 120,
  closingChars: 4000,
  /** Gathering (#721 C14, C15): what is looked for, the tools' calls and the time of its one step, and what is kept. */
  gatherLines: 5,
  gatherLineChars: 200,
  gatherCalls: 12,
  gatherMs: 4 * 60_000,
  materials: 12,
  /** Added to the estimate (a guess). */
  gatherMinutes: 3,
  /** Of the files sent with the topic (#721 C19), all together in their order. */
  fileChars: 20_000,
} as const;

/** What it is for: making something, or weighing something. */
export const DiscussionMode = z.enum(["create", "analyze"]);
export type DiscussionMode = z.infer<typeof DiscussionMode>;

/**
 * What a name is told apart by: without the characters nobody sees, its letters put together (NFC) — in this order: one
 * between two parts of a letter keeps them apart — and its spaces as one. Only compared, never kept.
 */
export const nameKey = (s: string) =>
  s
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();

/**
 * One line of 1–`n` characters (code points) with something to see on it, kept as written but for the spaces at its
 * ends. A line break or a control character is refused, not turned into a space: what is checked is what is kept.
 */
const line = (n: number, why: string) =>
  z
    .string()
    .refine((s) => !/[\p{Cc}\u2028\u2029]/u.test(s), why)
    .trim()
    .refine((s) => nameKey(s) !== "" && Array.from(s).length <= n, why);
const NAME_RULE = `이름은 ${DISCUSSION_LIMITS.nameChars}자까지 한 줄로 적어 주세요. @와 콜론(:)은 쓸 수 없어요.`;
const CARE_RULE = `중요하게 보는 것은 ${DISCUSSION_LIMITS.careChars}자까지 한 줄로 적어 주세요.`;

const GATHER_RULE = `찾을 것은 ${DISCUSSION_LIMITS.gatherLines}줄까지, 한 줄에 ${DISCUSSION_LIMITS.gatherLineChars}자까지 적어 주세요.`;
const GatherLine = line(DISCUSSION_LIMITS.gatherLineChars, GATHER_RULE);
/** The lines of what is looked for, as they are shown and counted. What is kept and sent is the text itself, whole. */
export const gatherLines = (text: string) => text.split(/\r?\n/).flatMap((l) => l.trim() || []);
/** What is looked for on the web before anyone writes (#721 C14), one thing a line; none: what the topic asks for. */
export const DiscussionGather = z
  .string()
  .max(4 * DISCUSSION_LIMITS.gatherLines * DISCUSSION_LIMITS.gatherLineChars, GATHER_RULE)
  .refine((text) => {
    const lines = gatherLines(text);
    return (
      lines.length <= DISCUSSION_LIMITS.gatherLines && lines.every((l) => GatherLine.safeParse(l).success)
    );
  }, GATHER_RULE);

/** How many one may be. */
const Count = z.number().int().min(1).max(DISCUSSION_LIMITS.maxPeople);

/**
 * The people of a discussion as written — the one rule of the card's edits, the approval and the model's plan (C3). One
 * may be several (`count`, #721 C11): they are looked at as they will talk (`cast`). What is refused says what to change.
 */
export const DiscussionPeople = z
  .array(
    z
      .object({
        /** Without an `@` or a colon: between those two a question's names are read (#721). */
        name: line(DISCUSSION_LIMITS.nameChars, NAME_RULE).refine((s) => !/[@＠:：]/.test(s), NAME_RULE),
        /** What this person cares about. */
        care: line(DISCUSSION_LIMITS.careChars, CARE_RULE),
        /** The one who is asked to object, however many that one is. */
        against: z.boolean(),
        /** None (a page from before): one. */
        count: Count.optional(),
      })
      .strict(),
  )
  .superRefine((ps, ctx) => {
    const message = refusal(ps);
    if (message) ctx.addIssue({ code: "custom", message });
  });
export type DiscussionPeople = z.infer<typeof DiscussionPeople>;

export const headcount = (ps: DiscussionPeople) => ps.reduce((n, p) => n + (p.count ?? 1), 0);
/** `no`: which one of several this is (#721 C12) — kept beside the name, which stays as it was written. */
type Named = { name: string; no?: number | undefined };
/** The one name shown, compared and told to the model: made of the two (masked) parts here, and never kept. */
export const personName = (p: Named) => (p.no ? `${p.name} ${p.no}` : p.name);
/** Everyone who will talk: of one who is several, each by a number. Never more than may. */
export function cast(ps: DiscussionPeople): (Omit<DiscussionPeople[number], "count"> & Named)[] {
  const all: ReturnType<typeof cast> = [];
  for (const { name, care, against, count = 1 } of ps)
    for (let no = 1; no <= count && all.length < DISCUSSION_LIMITS.maxPeople; no++)
      all.push({ name, care, against, ...(count > 1 ? { no } : {}) });
  return all;
}
/** What one is called by with others, without the number: of one of several the name, of any other what is before one. */
const unnumbered = (p: Named) => (p.no ? nameKey(p.name) : /^(.+) \d+$/.exec(nameKey(p.name))?.[1]);

function refusal(ps: DiscussionPeople): string | undefined {
  const { minPeople, maxPeople, nameChars } = DISCUSSION_LIMITS;
  const n = headcount(ps);
  if (!(n >= minPeople && n <= maxPeople))
    return `사람은 모두 합쳐 ${minPeople}~${maxPeople}명이어야 해요. 지금은 ${n}명이에요.`;
  // Nobody is made of a count that is none, whatever they come to: its own rule has refused it.
  if (!ps.every((p) => Count.optional().safeParse(p.count).success)) return undefined;
  if (ps.filter((p) => p.against).length !== 1) return "반대는 한 사람만 맡을 수 있어요.";
  for (const { name, count = 1 } of ps) {
    const room = nameChars - ` ${count}`.length;
    if (count > 1 && Array.from(name).length > room)
      return `"${name}": 뒤에 번호가 붙으니 이름을 ${room}자까지로 줄여 주세요.`;
  }
  const all = cast(ps);
  const names = all.map(personName);
  const keys = names.map(nameKey);
  for (const [i, name] of names.entries()) {
    const own = unnumbered(all[i]!);
    // `@이름:` is all who have it with a number (C13): nobody else has it without — nor, beside several, by hand.
    const by = all.findIndex((x, j) => keys[j] === own || (x.no && !all[i]!.no && unnumbered(x) === own));
    const both = keys.indexOf(keys[i]!) < i ? [name] : by >= 0 ? [names[by]!, name] : undefined;
    if (both)
      return `이름이 겹쳐요: ${both.map((x) => `"${x}"`).join(", ")}. 한쪽을 다른 이름으로 적어 주세요.`;
  }
  return undefined;
}

/** Who is asked by one name together (#721 C13), of everyone as shown: two or more who differ by a number alone. */
export function groupsOf<P extends Named>(people: readonly P[]): { name: string; of: P[] }[] {
  const keys = people.map((p) => nameKey(personName(p)));
  const by = people.map(unnumbered);
  return [...new Set(by)].flatMap((one) => {
    const of = people.filter((_, i) => by[i] === one);
    // (Names written with a number can become one later, or that of another: then it is nobody's.)
    const apart = new Set(of.map((p) => nameKey(personName(p)))).size === of.length;
    return one !== undefined && of.length > 1 && apart && !keys.includes(one) ? [{ name: one, of }] : [];
  });
}

/** What one of this many takes (a guess, shown before the approval). */
export const estimateMinutes = (people: number) =>
  Math.max(2, Math.ceil(people / DISCUSSION_LIMITS.concurrency));

/** The plan as stored and shown. Its texts are not measured again: a masked one may be longer than what was written. */
export const DiscussionPlan = z.object({
  title: z.string().min(1),
  mode: DiscussionMode,
  people: z.array(
    z.object({
      id: z.string().min(1).max(16),
      name: z.string(),
      care: z.string(),
      against: z.boolean(),
      /** Of one who is several alone (`personName`). */
      no: Count.optional(),
    }),
  ),
  /** Of the people alone. */
  estimateMinutes: z.number().int().min(1),
  /**
   * What is looked for first (#721 C14). Before the approval, what the moderator proposes; after it, what was approved —
   * without it nothing is gathered, an empty one is gathered by the topic. (A plan from before has none.)
   */
  gather: z.string().optional(),
});
export type DiscussionPlan = z.infer<typeof DiscussionPlan>;
export type DiscussionPerson = DiscussionPlan["people"][number];

/** One person's text of one round: 1 the first opinion, 3 the revised one (2, arguing: a discussion from before #721). */
export const DiscussionTurn = z.object({
  person: z.string(),
  round: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  /**
   * `missing`: not written — cut off, failed, empty, or its writer had no first opinion. Of one that has ended,
   * `waiting` is a text that was not begun.
   */
  status: z.enum(["waiting", "running", "done", "missing"]),
  /** The rest is empty until `done`. */
  line: z.string(),
  body: z.string(),
  /** Round 3 only; empty: the writer wrote none ("적지 않았어요"). */
  changed: z.string(),
  objection: z.string(),
});
export type DiscussionTurn = z.infer<typeof DiscussionTurn>;

/**
 * What one person asked, and what one answered (#721): the text as it was written, told apart once, as it is saved, and
 * never read for it again. Put together with line breaks its parts are that text. `to`: who a part is asked of (empty: a
 * word of the writer's own, sent to nobody); `q`: the question it answers (`received`), null: a word of one's own.
 */
export const DiscussionAsk = z.object({
  person: z.string(),
  status: DiscussionTurn.shape.status,
  parts: z.array(z.object({ to: z.array(z.string()), text: z.string() })),
});
export type DiscussionAsk = z.infer<typeof DiscussionAsk>;
export const DiscussionAnswer = z.object({
  person: z.string(),
  /** `done` without a part: nobody asked this one anything. */
  status: DiscussionTurn.shape.status,
  parts: z.array(z.object({ q: z.string().nullable(), text: z.string() })),
});
export type DiscussionAnswer = z.infer<typeof DiscussionAnswer>;

/**
 * What was gathered (#721 C15, C16): each thing with the passage the server found in the page as it was fetched. Its
 * number is its place from 1 — the same for everyone, and never another's later.
 */
export const DiscussionMaterial = z.object({
  status: z.enum(["waiting", "running", "done"]),
  /** When it was gathered, in seconds of the clock from the approval's (`gatheredAt`); the rest is empty until then. */
  after: z.number().int().nullable(),
  items: z.array(
    z.object({
      /** In the model's words: only `quote` was looked for in the page. */
      claim: z.string(),
      quote: z.string(),
      title: z.string(),
      site: z.string(),
      url: z.string(),
      /** The day the page writes, in its own zone; null: it writes none. */
      publishedAt: z.string().nullable(),
    }),
  ),
  /** Which of the lines that were looked for (`gatherLines`) one of `items` is for (`foundAs`); 0 until then. */
  found: z.number().int(),
  /** Ended by the time, the calls or an error: it may not have come to all of it. */
  cut: z.boolean(),
});
export type DiscussionMaterial = z.infer<typeof DiscussionMaterial>;

/** When it was gathered, to the second. */
export const gatheredAt = (approvedAt: number | null, m: DiscussionMaterial | undefined) =>
  approvedAt === null || !m || m.after === null ? null : approvedAt + m.after * 1000;
/** Whether each line was found, as one number: in binary a 1, then a digit a line. */
export const foundAs = (lines: readonly boolean[]) => lines.reduce((n, f) => n * 2 + Number(f), 1);
/**
 * What nothing was found for (#721 C17), of `gather`: how many, and which they are — none of them when it has other
 * lines by now than were looked for: one is never named for another. Nothing of a number `foundAs` does not give.
 */
export function notFound(m: DiscussionMaterial, gather = ""): { count: number; lines: string[] } {
  const known = m.found > 0 && m.found < 2 ** (DISCUSSION_LIMITS.gatherLines + 1);
  const each = known ? m.found.toString(2).slice(1) : "";
  const lines = gatherLines(gather);
  return {
    count: each.replaceAll("1", "").length,
    lines: lines.length === each.length ? lines.filter((_, i) => each[i] === "0") : [],
  };
}

/** How a text points at one (#721 C16): this form alone. */
export const MATERIAL_REF = /\[자료 ?(\d+)\]/g;
/** `text` with each number nothing was gathered under said to be none. */
export const knownRefs = (text: string, count: number) =>
  text.replace(MATERIAL_REF, (ref, n: string) => (+n >= 1 && +n <= count ? ref : "[없는 자료]"));

/** The day a page says it is of, or none (also of one that cannot be read, or was masked). */
export const materialDay = (publishedAt: string | null) =>
  /^\d{4}-\d{2}-\d{2}/.exec(publishedAt ?? "")?.[0] ?? "날짜 없음";

/**
 * The files sent with the topic (#721 C19, C20): how many, never which. `cut`: the first, by its place from 1, that was
 * not read to its end for the limit (0: none); nothing was of any after it. `part`: read as far as its text could be
 * taken out, which was not all of it. `unread`: with no text to read; `gone`: deleted since.
 */
export const DiscussionFiles = z.object({
  count: z.number().int().min(1),
  cut: z.number().int().min(0),
  part: z.number().int().min(0),
  unread: z.number().int().min(0),
  gone: z.number().int().min(0),
});
export type DiscussionFiles = z.infer<typeof DiscussionFiles>;
/** What the card and the record say of them, each a line. `before`: nobody talks yet, and they are read again for it. */
export function filesText({ count, cut, part, unread, gone }: DiscussionFiles, before = false): string[] {
  const later = "지금은 읽지 못했어요. 다음 글을 쓸 때 다시 읽어 봐요.";
  if (unread === count && before) return [`붙인 파일 ${count}개를 ${later}`];
  if (unread === count) return [`붙인 파일 ${count}개를 읽지 못해서 파일 없이 이야기해요.`];
  const most = `${DISCUSSION_LIMITS.fileChars / 10_000}만 자`;
  return [
    `붙인 파일 ${count}개 · 모두가 같은 글을 봐요.`,
    ...(cut
      ? [
          `글이 길어 ${count > 1 ? "앞에서부터 모두 합쳐" : "앞에서부터"} ${most}까지만 봐요. ${
            count > 1
              ? `${cut}번째 파일은 끝까지 보지 못했${cut < count ? "고, 그 뒤의 파일은 보지 못했어요" : "어요"}.`
              : ""
          }`.trim(),
        ]
      : []),
    ...(part ? [`${part}개는 글을 끝까지 꺼내지 못해서 꺼낸 데까지만 봐요.`] : []),
    ...(unread ? [`${unread}개는 ${before ? later : "읽지 못해서 빼고 이야기해요."}`] : []),
    ...(gone ? [`${gone}개는 도중에 지워져서 그다음 글부터 빠졌어요.`] : []),
  ];
}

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
  /** Null: one from before people asked each other (#721), or not approved yet. */
  asks: z.array(DiscussionAsk).nullable(),
  answers: z.array(DiscussionAnswer).nullable(),
  /** None: approved to be written from what was given (or not approved yet). */
  material: DiscussionMaterial.optional(),
  /** None: started without one. */
  files: DiscussionFiles.optional(),
  /** The owner only, while it is gathered: the latest call of a tool. */
  activity: ResearchActivity.nullable().optional(),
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

// ---- read by the server, the card and the record alike (#721). None of them looks into a text for whose it is. ----

/** A question as the one it was asked of has it. `id`: who asked, and which part of what was written. */
export type DiscussionQuestion = { id: string; from: string; text: string };

/**
 * What `from` asks `to` at once, as questions to who wrote them, each by who gets it: one of all of a group (`groupsOf`)
 * who can be asked is one, by their one name or each by their own (C13). The three one may ask (`splitAsk`) and the
 * card's sum are both counted here alone.
 */
export function questionsTo(
  to: readonly string[],
  from: string,
  people: readonly ({ id: string } & Named)[],
  out: ReadonlySet<string>,
): string[][] {
  const whole = groupsOf(people)
    .map((g) => g.of.map((p) => p.id).filter((id) => id !== from && !out.has(id)))
    .filter((ids) => ids.every((id) => to.includes(id)));
  return [...new Set(to.map((id) => whole.find((ids) => ids.includes(id)) ?? id))].map((q) => [q].flat());
}
/** How many questions `a` asks. */
export const questionsOf = (
  a: DiscussionAsk,
  ...by: [people: readonly ({ id: string } & Named)[], out: ReadonlySet<string>]
) => a.parts.reduce((n, p) => n + questionsTo(p.to, a.person, ...by).length, 0);

/**
 * What `person` was asked: `mine` to answer (everyone's first question before anyone's second — all of those, however
 * many talk), `over` too many.
 */
export function received(asks: readonly DiscussionAsk[], person: string) {
  const all = asks.flatMap((a, who) =>
    a.parts
      .map((p, i) => ({ to: p.to, q: { id: `${a.person}-${i + 1}`, from: a.person, text: p.text } }))
      .filter((p) => p.to.includes(person))
      .map(({ q }, nth) => ({ q, nth, who })),
  );
  const qs = all.sort((a, b) => a.nth - b.nth || a.who - b.who).map((x) => x.q);
  const most = Math.max(DISCUSSION_LIMITS.answers, asks.length - 1);
  return { mine: qs.slice(0, most), over: qs.slice(most) };
}

/** The questions `a` has no answer to, and what is said of each. */
export function unanswered(a: DiscussionAnswer, { mine, over }: ReturnType<typeof received>) {
  const why = a.status !== "done" ? "답을 쓰지 못했어요" : "따로 답하지 않았어요";
  return [
    ...mine.filter((q) => !a.parts.some((p) => p.q === q.id)).map((q) => ({ q, why })),
    ...over.map((q) => ({ q, why: "질문이 많아 답하지 못했어요" })),
  ];
}

/** How many of a stage's texts are shown: from the first, as far as they are over — so what is new comes last. */
export function shownOf(list: readonly { status: DiscussionTurn["status"] }[]): number {
  const i = list.findIndex((x) => x.status === "waiting" || x.status === "running");
  return i < 0 ? list.length : i;
}

/** Whether what one wrote of what changed says that nothing did. */
export const unchanged = (changed: string) => /^[\s*"'“‘]*없음/.test(changed);

const COUNT = ["", "하나", "둘", "셋", "넷", "다섯", "여섯", "일곱", "여덟", "아홉", "열"];
/** How many say their opinion moved; nothing when nobody says so and not everyone says it stayed. */
export function movedText(turns: readonly DiscussionTurn[]): string {
  const all = turns.filter((t) => t.round === 3);
  const says = all.filter((t) => t.status === "done" && t.changed);
  const moved = says.filter((t) => !unchanged(t.changed)).length;
  const [n, m] = [COUNT[all.length] ?? all.length, COUNT[moved] ?? moved];
  if (moved === 0) return all.length && says.length === all.length ? `${n} 모두 그대로예요` : "";
  return moved === all.length
    ? `${n} 모두 달라졌어요`
    : `${n} 가운데 ${m}${moved === 1 ? "가" : "이"} 달라졌어요`;
}

export type DiscussionStage = "gather" | "first" | "argue" | "ask" | "answer" | "revise" | "close";
/** What an approved one is at, or was last. */
export function stageOf(
  job: Pick<DiscussionJob, "status" | "turns" | "asks" | "answers" | "material">,
): DiscussionStage {
  if (job.status === "writing" || job.status === "done") return "close";
  if (job.material && job.material.status !== "done") return "gather";
  const at = (list: readonly { status: DiscussionTurn["status"] }[]) => shownOf(list) < list.length;
  const round = (n: number) => job.turns.filter((t) => t.round === n);
  if (at(round(1))) return "first";
  if (at(round(2))) return "argue";
  return at(job.asks ?? []) ? "ask" : at(job.answers ?? []) ? "answer" : "revise";
}

/**
 * `POST /api/research/:id/approve` of a discussion: the plan as it is, or the kind and the people as edited. `gather`:
 * what is looked for first — without it (a page from before #721 C14 too) nothing is.
 */
export const ApproveDiscussionRequest = z.union([
  z.object({ mode: DiscussionMode, people: DiscussionPeople, gather: DiscussionGather.optional() }).strict(),
  z.object({ gather: DiscussionGather.optional() }).strict(),
]);
export type ApproveDiscussionRequest = z.infer<typeof ApproveDiscussionRequest>;

/** What a failure code says of a discussion (the codes are 깊이 조사's; its own words stay as they are). */
export const DISCUSSION_FAILURE_TEXT: Record<ResearchErrorCode | "stopped", string> = {
  no_connection: "Claude 연결이 없어요 — 설정 → 내 런타임 연결을 확인해 주세요",
  runtime_auth: "런타임 로그인이 만료됐거나 키가 맞지 않아요",
  usage_limit: "사용 한도에 도달했어요",
  runtime_error: "토론 중 오류가 났어요",
  plan_failed: "계획을 세우지 못했어요",
  no_findings: "첫 의견을 두 편 이상 쓰지 못했어요",
  server_restart: "서버 재시작으로 중단됐어요",
  conversation_gone: "대화가 삭제됐어요",
  not_allowed: "이 계정은 지금 Claude를 쓸 수 없어요",
  runtime_changed: "대화가 Codex로 바뀌어 멈췄어요",
  runtime_policy: "런타임이 허용된 범위를 벗어나 실행을 멈췄어요",
  stopped: "중지했어요",
};

/** … of this one (`code`: why it failed): with nothing gathered it did not come to the first opinions (#721 C17). */
export const discussionFailure = (
  code: ResearchErrorCode | "stopped",
  material: DiscussionMaterial | undefined,
): string =>
  code === "no_findings" && material && !material.items.length
    ? "쓸 만한 자료를 찾지 못했어요"
    : DISCUSSION_FAILURE_TEXT[code];
