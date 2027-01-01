import fs from "node:fs";
import path from "node:path";
import {
  CITATION_LIMITS,
  frameExternal,
  RESEARCH_LIMITS,
  ResearchScope,
  type ResearchPlan,
  type ResearchSubQuestion,
} from "@agentlee/shared";
import { INSTRUCTIONS_DIR } from "../instructions/assemble.js";
import { scrubForJson } from "../secrets/serialized.js";
import { claimKeyOf, type ResearchNote } from "./store.js";

/**
 * #297: one JSON line of a turn as the model gets it — a value only its JSON text holds masked field by field (the whole
 * turn is checked again where it is sent, `step.ts`).
 */
const jsonLine = (v: unknown): string => {
  const checked = scrubForJson(v);
  return JSON.stringify(checked.ok ? checked.value : v);
};

/**
 * 깊이 조사's step prompts (#211): versioned Markdown in `apps/server/instructions/deep-research/` with the same header
 * as the system instructions (`---\nid: …\nversion: …\n---`). Each step's system prompt is the run's usual
 * instructions (common, youth, research mode, AGENT.md — `assembleInstructions`) followed by the step's template; the
 * turn text says what to work on. The ideas (lead / sub-researcher split, query types, tool budget, notes, a citation
 * pass) are adapted from Anthropic's published research prompts (anthropics/claude-cookbooks, patterns/agents/prompts,
 * MIT) — the text is our own (docs/decisions/deep-research.md).
 */

export const RESEARCH_PROMPT_IDS = ["plan", "subagent", "reflect", "outline", "writer"] as const;
export type ResearchPromptId = (typeof RESEARCH_PROMPT_IDS)[number];
export type ResearchPrompt = { id: ResearchPromptId; version: number; body: string };
export type ResearchPrompts = Record<ResearchPromptId, ResearchPrompt>;

export const RESEARCH_PROMPTS_DIR = path.join(INSTRUCTIONS_DIR, "deep-research");

export const PROMPT_HEADER = /^---\nid: ([a-z]+)\nversion: ([1-9]\d*)\n---\n/;

export function parseResearchPrompt(source: string, file = "prompt"): ResearchPrompt {
  const src = source.replace(/\r\n/g, "\n");
  const m = PROMPT_HEADER.exec(src);
  if (!m) throw new Error(`deep-research: ${file} has no "---\\nid: …\\nversion: …\\n---" header`);
  const id = m[1] as ResearchPromptId;
  if (!RESEARCH_PROMPT_IDS.includes(id)) throw new Error(`deep-research: ${file} has an unknown id`);
  const body = src.slice(m[0].length).trim();
  if (!body) throw new Error(`deep-research: ${file} is empty`);
  return { id, version: Number(m[2]), body };
}

/** Reads every prompt (`<id>.md`); throws when one is missing or malformed — at start-up, not at the first job. */
export function loadResearchPrompts(dir = RESEARCH_PROMPTS_DIR): ResearchPrompts {
  const out: Partial<ResearchPrompts> = {};
  for (const id of RESEARCH_PROMPT_IDS) {
    const p = parseResearchPrompt(fs.readFileSync(path.join(dir, `${id}.md`), "utf8"), `${id}.md`);
    if (p.id !== id) throw new Error(`deep-research: ${id}.md declares id "${p.id}"`);
    out[id] = p;
  }
  return out as ResearchPrompts;
}

let cached: ResearchPrompts | undefined;
export const defaultResearchPrompts = () => (cached ??= loadResearchPrompts());

/** The step's template with its numbers filled in. */
export function stepPrompt(p: ResearchPrompts, id: ResearchPromptId): string {
  return p[id].body
    .replaceAll("{{toolCalls}}", String(RESEARCH_LIMITS.subagentToolCalls))
    .replaceAll("{{notes}}", String(RESEARCH_LIMITS.notesPerQuestion))
    .replaceAll("{{gaps}}", String(RESEARCH_LIMITS.maxGapQuestions));
}

/** The first line of every turn: what the step is (the FakeRuntime's scripts match it too). */
export const TURN_MARK = {
  plan: "[깊이 조사 · 계획]",
  subagent: "[깊이 조사 · 조사]",
  reflect: "[깊이 조사 · 보강]",
  outline: "[깊이 조사 · 개요]",
  writer: "[깊이 조사 · 작성]",
} as const;

export type AttachedFile = { id: string; name: string };

const fileLines = (files: readonly AttachedFile[]) =>
  files.length
    ? files.map((f) => `- ${f.name.replace(/[\r\n[\]<>]/g, " ").slice(0, 80)} (fileId: ${f.id})`).join("\n")
    : "- (첨부 파일 없음)";

export function planTurn(input: {
  question: string;
  files: readonly AttachedFile[];
  clarify?: { question: string; answer: string } | null;
}): string {
  return [
    TURN_MARK.plan,
    `질문: ${input.question}`,
    ...(input.clarify
      ? [`확인 질문: ${input.clarify.question}`, `사용자의 답: ${input.clarify.answer} (다시 묻지 않는다)`]
      : []),
    `첨부 파일:\n${fileLines(input.files)}`,
  ].join("\n\n");
}

/** The second line of a retry's turn (#234): what marks it (the FakeRuntime's scripts match it too). */
export const RETRY_MARK = "[다시 조사]";

export function subagentTurn(input: {
  question: string;
  plan: ResearchPlan;
  sub: ResearchSubQuestion;
  files: readonly AttachedFile[];
  /**
   * A retry (#234): the first run left no verified note or one source only. What it verified (kept — not to be found
   * again) and the claims whose quote failed.
   */
  retry?: { found: readonly ResearchNote[]; unverified: readonly string[] } | undefined;
}): string {
  const scope =
    input.sub.scope === "web"
      ? "웹만 (web_search · web_fetch · web_find)"
      : input.sub.scope === "files"
        ? "첨부 파일만 (file_search · file_read)"
        : "웹과 첨부 파일 (web_search · web_fetch · web_find · file_search · file_read)";
  // The retry's hints name only the tools its scope has (review #237 5차).
  const web = input.sub.scope !== "files";
  const files = input.sub.scope !== "web";
  const how = [
    ...(web ? ["웹 페이지는 web_find로 저장된 본문에서 찾거나 web_fetch로 다시 읽어"] : []),
    ...(files ? ["첨부 파일은 file_search로 찾아 file_read로 읽어"] : []),
  ].join(", ");
  const retry = input.retry
    ? [
        [
          RETRY_MARK,
          "이 하위 질문은 한 번 조사했지만 확인된 근거가 " +
            (input.retry.found.length ? "출처 하나뿐이다." : "없다.") +
            (web
              ? " 앞과 **다른 검색어**로 다시 찾는다: 공식 기관·문서의 정식 이름, 동의어, 영어 표현, 연도·문서 종류(시행계획, 보도자료, 통계, PDF)를 넣는다. 이미 확인된 출처 말고 **다른 출처**, 특히 1차 자료(정부·공공기관·대학)를 찾는다. 긴 문서는 `web_find`로 본문 전체에서 찾는다."
              : " 첨부 파일에서 앞과 **다른 검색어**(동의어, 정식 이름, 숫자·날짜, 표 제목)로 `file_search`를 다시 하고, 찾은 곳을 `file_read`로 읽는다."),
        ].join("\n"),
        ...(input.retry.found.length
          ? [`이미 확인된 노트 (다시 쓰지 않는다):\n${notesBlock(input.retry.found)}`]
          : []),
        ...(input.retry.unverified.length
          ? [
              `원문에서 확인하지 못한 주장 (서버는 구절을 고쳐 주지 않는다 — 그 주장을 실제로 쓴 원문을 ${how} 글자 그대로 복사해 노트를 쓴다. 못 찾으면 쓰지 않는다):\n${frameExternal({ source: "research-unverified", content: input.retry.unverified.map((c) => `- ${Array.from(c).slice(0, 300).join("")}`).join("\n") })}`,
            ]
          : []),
      ]
    : [];
  return [
    TURN_MARK.subagent,
    ...retry,
    `전체 질문: ${input.question}`,
    `보고서: ${input.plan.title}`,
    `맡은 하위 질문: ${input.sub.question}`,
    `범위: ${scope}`,
    ...(input.sub.scope === "web" ? [] : [`첨부 파일:\n${fileLines(input.files)}`]),
  ].join("\n\n");
}

/** Notes as the lead and the writer see them: page and file text, so inside an external-content block. */
export function notesBlock(notes: readonly ResearchNote[]): string {
  const lines = notes.map((n) =>
    jsonLine({
      note: n.id,
      claim: n.claim,
      quote: n.quote,
      ...(n.sourceId ? { sourceId: n.sourceId } : {}),
      ...(n.fileId ? { fileId: n.fileId } : {}),
      ...(n.page !== undefined ? { page: n.page } : {}),
      // The verified place of a file passage: the writer's `file_cite` looks there first (its `page`).
      ...(n.place ? { place: n.place } : {}),
      ...(n.title ? { title: n.title } : {}),
      ...(n.sourceType ? { sourceType: n.sourceType } : {}),
    }),
  );
  return frameExternal({ source: "research-notes", content: lines.join("\n") || "(노트 없음)" });
}

export function reflectTurn(input: {
  question: string;
  plan: ResearchPlan;
  asked: readonly string[];
  notes: readonly ResearchNote[];
  /** What the owner approved: gap questions may use only these sources. */
  scopes: readonly ("web" | "files")[];
  /** Claims the sub-researchers wrote whose quote the server could not verify (#234): candidates for a gap question. */
  unverified?: readonly string[] | undefined;
}): string {
  const allowed =
    input.scopes.includes("web") && input.scopes.includes("files")
      ? "web, files, both"
      : input.scopes.includes("files")
        ? "files (첨부 파일만 — 웹 검색은 승인되지 않았다)"
        : "web";
  return [
    TURN_MARK.reflect,
    `질문: ${input.question}`,
    `쓸 수 있는 범위(scope): ${allowed}`,
    `이미 조사한 하위 질문:\n${input.asked.map((q) => `- ${q}`).join("\n")}`,
    `확인된 노트:\n${notesBlock(input.notes)}`,
    ...(input.unverified?.length
      ? [
          `원문에서 확인하지 못해 뺀 주장 (중요하면 그 주장을 확인할 보강 질문을 만든다):\n${frameExternal({ source: "research-unverified", content: input.unverified.map((c) => `- ${Array.from(c).slice(0, 300).join("")}`).join("\n") })}`,
        ]
      : []),
  ].join("\n\n");
}

/** The report's outline (#233): the lead's sections, in order — the writer follows it in one pass. */
export type ReportOutline = {
  sections: { heading: string; question: string; notes: string[]; analysis: string }[];
};

export function outlineTurn(input: {
  question: string;
  plan: ResearchPlan;
  notes: readonly ResearchNote[];
}): string {
  return [
    TURN_MARK.outline,
    `질문: ${input.question}`,
    `보고서 제목: ${input.plan.title}`,
    `하위 질문:\n${input.plan.subQuestions.map((q) => `- ${q.question}`).join("\n")}`,
    `확인된 노트:\n${notesBlock(input.notes)}`,
  ].join("\n\n");
}

/** One line of the lead's outline as the writer reads it: no line breaks, no markup that starts a block. */
/**
 * One field of the lead's outline, verbatim (#233 reviews 15–16): nothing changed at all — the writer gets it as data,
 * framed. Longer than `n` as written, with a line break in it, or empty: none — the field, or the section with its
 * heading, is left out (never cut or rewritten: a secret in it must stay whole for the rescan).
 */
const outlineText = (s: string, n: number): string | undefined =>
  s.trim() && !/[\r\n]/.test(s) && Array.from(s).length <= n ? s : undefined;

/** Sections of an outline, at most (a summary, the sub-questions' topics, the 시사점). */
export const OUTLINE_SECTIONS = 8;

/**
 * The outline through the secrets known now (#233 review 16), field by field — heading, question and planned analysis
 * as text (the structure and the note ids stay as they are) — and checked again by the same rules (a masked field may
 * be longer): what the writer gets, the first time and after a restart alike. Unusable then: none.
 */
export function maskOutline(
  o: ReportOutline | undefined,
  noteIds: ReadonlySet<string>,
  scrub: (t: string) => string,
): ReportOutline | undefined {
  if (!o) return undefined;
  return parseOutline(
    JSON.stringify({
      sections: o.sections.map((x) => ({
        heading: scrub(x.heading),
        question: scrub(x.question),
        notes: x.notes,
        analysis: scrub(x.analysis),
      })),
    }),
    noteIds,
  );
}

/**
 * The lead's outline (at most 8 sections, note ids only of the notes given, a section without one left out); fewer
 * than 2 sections is none — the writer then writes without one.
 */
export function parseOutline(text: string, noteIds: ReadonlySet<string>): ReportOutline | undefined {
  const v = firstJson(text) as Record<string, unknown> | undefined;
  const list = v && Array.isArray(v.sections) ? v.sections : [];
  const sections: ReportOutline["sections"] = [];
  for (const x of list) {
    if (sections.length >= OUTLINE_SECTIONS) break;
    const o = x && typeof x === "object" ? (x as Record<string, unknown>) : {};
    const heading = typeof o.heading === "string" ? outlineText(o.heading, 60) : undefined;
    if (!heading) continue;
    const notes = Array.isArray(o.notes)
      ? [...new Set(o.notes.filter((n): n is string => typeof n === "string" && noteIds.has(n)))].slice(0, 20)
      : [];
    // A section with none of the notes given rests on nothing: left out (#233 review).
    if (!notes.length) continue;
    sections.push({
      heading,
      question: typeof o.question === "string" ? (outlineText(o.question, 200) ?? "") : "",
      notes,
      analysis: typeof o.analysis === "string" ? (outlineText(o.analysis, 300) ?? "") : "",
    });
  }
  return sections.length >= 2 ? { sections } : undefined;
}

export function writerTurn(input: {
  question: string;
  plan: ResearchPlan;
  notes: readonly ResearchNote[];
  outline?: ReportOutline | undefined;
}): string {
  // The lead's outline is model text: data for the writer, framed like the notes, one JSON object per section.
  const outline = input.outline?.sections.length
    ? frameExternal({
        source: "research-outline",
        content: input.outline.sections.map((s) => jsonLine(s)).join("\n"),
      })
    : undefined;
  return [
    TURN_MARK.writer,
    `질문: ${input.question}`,
    `보고서 제목: ${input.plan.title}`,
    `하위 질문:\n${input.plan.subQuestions.map((q) => `- ${q.question}`).join("\n")}`,
    ...(outline
      ? [
          `개요 (섹션마다 heading·question·notes·analysis, 이 순서대로 보고서 전체를 한 번에 쓴다):\n${outline}`,
        ]
      : []),
    `확인된 노트 (이것만 근거로 쓴다):\n${notesBlock(input.notes)}`,
  ].join("\n\n");
}

/** The first JSON object of a model's answer (a ```json fence or surrounding words tolerated). */
export function firstJson(text: string): unknown {
  const start = text.indexOf("{");
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const clip = (s: string, n: number) => Array.from(s.trim()).slice(0, n).join("");

/** The lead's plan answer: a plan (sub-questions cut to the limits), a clarifying question, or nothing usable. */
export function parsePlan(
  text: string,
  opts: { hasFiles: boolean; mayClarify: boolean },
): { kind: "plan"; plan: ResearchPlan } | { kind: "clarify"; question: string } | undefined {
  const v = firstJson(text) as Record<string, unknown> | undefined;
  if (!v || typeof v !== "object") return undefined;
  if (typeof v.clarify === "string" && v.clarify.trim() && opts.mayClarify && !Array.isArray(v.subQuestions))
    return { kind: "clarify", question: clip(v.clarify, RESEARCH_LIMITS.clarifyChars) };
  const subs = Array.isArray(v.subQuestions) ? v.subQuestions : [];
  const subQuestions: ResearchSubQuestion[] = [];
  for (const s of subs) {
    if (subQuestions.length >= RESEARCH_LIMITS.maxSubQuestions) break;
    const q = s && typeof s === "object" ? (s as Record<string, unknown>) : {};
    if (typeof q.question !== "string" || !q.question.trim()) continue;
    const scope = ResearchScope.safeParse(q.scope);
    const sc = scope.success ? scope.data : "web";
    subQuestions.push({
      id: `q${subQuestions.length + 1}`,
      question: clip(q.question, RESEARCH_LIMITS.subQuestionChars),
      // No attached files: the web only, whatever the lead wrote.
      scope: opts.hasFiles ? sc : "web",
    });
  }
  // 2–6 (RESEARCH_LIMITS): fewer is no plan — the lead is asked for at least two.
  if (subQuestions.length < RESEARCH_LIMITS.minSubQuestions) return undefined;
  const title = typeof v.title === "string" && v.title.trim() ? clip(v.title, 120) : "깊이 조사 보고서";
  const est = typeof v.estimateMinutes === "number" ? Math.round(v.estimateMinutes) : 15;
  return {
    kind: "plan",
    plan: {
      title,
      subQuestions,
      estimateMinutes: Math.min(30, Math.max(1, est)),
      backend: "claude",
    },
  };
}

/** The lead's gap list (at most `maxGapQuestions`; anything unusable is none). */
export function parseGaps(text: string, hasFiles: boolean): { question: string; scope: ResearchScope }[] {
  const v = firstJson(text) as Record<string, unknown> | undefined;
  const gaps = v && Array.isArray(v.gaps) ? v.gaps : [];
  const out: { question: string; scope: ResearchScope }[] = [];
  for (const g of gaps) {
    if (out.length >= RESEARCH_LIMITS.maxGapQuestions) break;
    const q = g && typeof g === "object" ? (g as Record<string, unknown>) : {};
    if (typeof q.question !== "string" || !q.question.trim()) continue;
    const scope = ResearchScope.safeParse(q.scope);
    out.push({
      question: clip(q.question, RESEARCH_LIMITS.subQuestionChars),
      scope: hasFiles && scope.success ? scope.data : "web",
    });
  }
  return out;
}

/** A sub-researcher's note as written (before the server checks its passage). */
export type RawNote = {
  claim: string;
  /** The identity of the whole claim as written (`claimKeyOf`, before `claim` is cut to 500 characters). */
  claimKey: string;
  quote: string;
  sourceId?: string;
  fileId?: string;
  page?: number;
};

/**
 * The `NOTE {…}` lines of a sub-researcher's text — also of a turn that was stopped half-way (a line cut off is
 * dropped). At most `max` notes.
 */
export function parseNotes(text: string, max: number = RESEARCH_LIMITS.notesPerQuestion): RawNote[] {
  return parseNotesCounted(text, max).notes;
}

/**
 * `parseNotes`, and how many well-formed `NOTE` lines there were in all (`submitted`, #232 — the card's 제외 counts
 * what was submitted but not kept, the ones past `max` too).
 */
export function parseNotesCounted(
  text: string,
  max: number = RESEARCH_LIMITS.notesPerQuestion,
): { notes: RawNote[]; submitted: number } {
  const out: RawNote[] = [];
  let submitted = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:[-*]\s*)?NOTE\s+(\{.*\})\s*$/.exec(line);
    if (!m) continue;
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(m[1]!) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof v.claim !== "string" || typeof v.quote !== "string") continue;
    const claim = clip(v.claim, 500);
    const quote = v.quote.trim();
    // Longer than `cite` takes whole (CITATION_LIMITS.snippet): the writer could not cite it.
    if (!claim || !quote || quote.length > CITATION_LIMITS.snippet) continue;
    const sourceId = typeof v.sourceId === "string" && v.sourceId.trim() ? v.sourceId.trim() : undefined;
    const fileId =
      typeof v.fileId === "string" && v.fileId.trim() ? v.fileId.trim().replace(/^file:/, "") : undefined;
    if (!sourceId && !fileId) continue;
    const page = typeof v.page === "number" && Number.isInteger(v.page) && v.page > 0 ? v.page : undefined;
    submitted++;
    if (out.length >= max) continue;
    out.push({
      claim,
      claimKey: claimKeyOf(v.claim),
      quote,
      ...(sourceId ? { sourceId } : { fileId: fileId! }),
      ...(page !== undefined && !sourceId ? { page } : {}),
    });
  }
  return { notes: out, submitted };
}
