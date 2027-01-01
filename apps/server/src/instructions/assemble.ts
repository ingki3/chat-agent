import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { skillToolName } from "@agentlee/mcp-tools";
import { FINANCE_TOOL_NAMES, FX_USDKRW_TOOL } from "@agentlee/mcp-tools/finance";
import { WEB_IMAGE_ATTACH_TOOL } from "@agentlee/mcp-tools/web";
import { OUR_TOOL_PREFIX } from "../runtime/lockdown.js";

/**
 * System instructions (#20, PRD NFR 프롬프트 주입·청소년, FR-5.4·5.5, FR-7.6·7.8). One runtime-independent
 * assembly: the run manager builds the text per run and hands it to every adapter as `StartContext.systemPrompt`,
 * so Claude Code and Codex get exactly the same instructions.
 *
 * Templates are versioned Markdown files in `apps/server/instructions/` (docs/ops.md: how to change them).
 */

/** Same path from src/ and dist/ (both one level below apps/server/). */
export const INSTRUCTIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../instructions",
);

export const SECTION_IDS = ["common", "finance", "youth", "research", "meeting", "pictures"] as const;
export type SectionId = (typeof SECTION_IDS)[number];

export type Template = { id: SectionId; version: number; body: string };
export type Templates = Record<SectionId, Template>;

/** Who the run is for — only what the instructions depend on. */
export type InstructionUser = { youth: boolean };
/** "research" = 자료 조사 모드 (FR-5.5), a per-conversation toggle. */
export type InstructionMode = "normal" | "research";

export type AssembledInstructions = {
  text: string;
  /** Template versions used, in order, e.g. `["common@1", "youth@1"]`. */
  versions: string[];
  /** SHA-256 of `text`: a runtime session is resumed only with the instructions it was started with. */
  hash: string;
};

const HEADER = /^---\nid: ([a-z]+)\nversion: ([1-9]\d*)\n---\n/;

/** Parses one template. The header is required: a template without an id and version is a deploy error. */
export function parseTemplate(source: string, file = "template"): Template {
  const src = source.replace(/\r\n/g, "\n");
  const m = HEADER.exec(src);
  if (!m) throw new Error(`instructions: ${file} has no "---\\nid: …\\nversion: …\\n---" header`);
  const id = m[1] as SectionId;
  if (!SECTION_IDS.includes(id)) throw new Error(`instructions: ${file} has an unknown id`);
  const body = src.slice(m[0].length).trim();
  if (!body) throw new Error(`instructions: ${file} is empty`);
  return { id, version: Number(m[2]), body };
}

/** Reads every section from `dir` (`<id>.md`); throws when one is missing or malformed. */
export function loadTemplates(dir = INSTRUCTIONS_DIR): Templates {
  const out: Partial<Templates> = {};
  for (const id of SECTION_IDS) {
    const file = path.join(dir, `${id}.md`);
    const t = parseTemplate(fs.readFileSync(file, "utf8"), `${id}.md`);
    if (t.id !== id) throw new Error(`instructions: ${id}.md declares id "${t.id}"`);
    out[id] = t;
  }
  return out as Templates;
}

let cached: Templates | undefined;
/** The repository templates, read once per process. */
export function defaultTemplates(): Templates {
  return (cached ??= loadTemplates());
}

/**
 * Finance skills (PRD FR-7), the finance tools of our MCP server (#30: kr_quote, us_quote, dart_disclosures, …) and
 * any future tool named `finance_*`. Tool names may carry the runtime prefix (`mcp__agentlee__`).
 */
export const FINANCE_SKILLS = [
  "kr-stock-skill",
  "us-stock-skill",
  "market-disclosure-monitor",
  "dart-investment-monitor",
] as const;
const FINANCE_TOOLS = new Set<string>(FINANCE_SKILLS.map(skillToolName));

/** A tool name without the runtime prefix. */
const bareName = (name: string) =>
  name.startsWith(OUR_TOOL_PREFIX) ? name.slice(OUR_TOOL_PREFIX.length) : name;

export function isFinanceTool(name: string): boolean {
  const bare = bareName(name);
  return FINANCE_TOOLS.has(bare) || FINANCE_TOOL_NAMES.has(bare) || bare.startsWith("finance_");
}

/**
 * An investment finance tool (#256, FR-7.8): every finance tool but the exchange rate (`fx_usdkrw`, FR-7.3 — for
 * comparing and converting only). The one rule for the investment disclaimer, wherever it is decided: the answer's
 * source note (`financeNote` — an answer gets the disclaimer only when it called one of these; a failed call counts)
 * and a tool result's own `disclaimer` field (`finalize`). The finance skills called directly and `finance_*`
 * (`finance_chart`) are investment tools whatever they were asked (conservative: a skill may have looked up the rate
 * only).
 */
export function isInvestmentTool(name: string): boolean {
  return isFinanceTool(name) && bareName(name) !== FX_USDKRW_TOOL;
}

/** Today in Seoul as YYYY-MM-DD — the model needs it to date recent facts (FR-5.4). */
export function seoulDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * The system instructions for one run:
 * - common: always (Korean, external content is data, `cite`, dated facts, conflicting sources)
 * - finance: only when the run's tools include a finance tool
 * - pictures: only when the run has `web_image_attach` (#328: an active adult account, no skill scope, the decoder
 *   ready) — when to add web pictures and what to say when a wanted one could not be added; a run without the tool
 *   keeps its text and hash
 * - youth: only for a youth account
 * - research: only in 자료 조사 모드
 * - meeting: only when the run has `meeting_transcript` (#273 stage ③: its owner's meeting conversation) — fixed
 *   words only; the meeting's state goes in each turn's note, so a session is resumed as the transcript grows
 * followed by today's date. With 내 지침 (#144) the admin's AGENT.md parts go around the youth section and the user's
 * own material box (SOUL, USER, MEMORY) last. Nothing else about the user (name, email) goes in.
 */
/**
 * When the run has no `speech_generate` (#238: the speech kind off, no model or key, or a scheduled run), the model
 * must not make speech some other way — production saw an HTML artifact reading a script aloud with the browser's
 * `speechSynthesis`. A fixed rule (not a template: it follows the tool list), scoped to speech only.
 */
export const SPEECH_OFF_RULE = [
  "## 음성 생성",
  "- 이번 실행에는 음성 생성 도구(speech_generate)가 없다. 사용자가 음성·낭독·TTS를 요청해도 음성을 만들지 않는다. 브라우저 speechSynthesis·Web Speech API(SpeechSynthesisUtterance), OS의 TTS 명령, 이것들을 쓰는 아티팩트(HTML 등)로 대신하지 않는다.",
  "- 대신 음성 생성 기능이 꺼져 있다고 짧게 알린다(관리자가 관리자 → 미디어 생성에서 켤 수 있다). 원하면 읽을 글은 텍스트로 준다. 음성과 관계없는 아티팩트는 그대로 만든다.",
].join("\n");
export const SPEECH_TOOL = "speech_generate";
/** 회의록 모드's tool (#273 stage ③): its section goes in with it. */
export const MEETING_TOOL = "meeting_transcript";
/** 답변 그림's tool (#328): its section goes in with it. */
export const PICTURES_TOOL = WEB_IMAGE_ATTACH_TOOL.name;

/** Whether the run's tools include one of our tools, with or without the runtime prefix. */
const hasTool = (tools: readonly string[], name: string) =>
  tools.some((n) => n === name || n === `${OUR_TOOL_PREFIX}${name}`);

/** The youth guideline, for an account it is for — of every session that writes to it (the suggestions' too, #668). */
export const youthGuideline = (user: InstructionUser, t: Templates): Template[] =>
  user.youth === true ? [t.youth] : [];

export function assembleInstructions(input: {
  user: InstructionUser;
  mode: InstructionMode;
  tools: readonly string[];
  now: Date;
  templates?: Templates;
  /**
   * 내 지침 (#144, docs/memory-spec.md §2): the admin's `AGENT.md` — the family-wide part after the common rules, the
   * per-account part after the youth guideline (가족 공통 → 청소년 지침 → 계정별) — and the user's material box (SOUL,
   * USER, MEMORY, already wrapped — memory/inject.ts) last.
   */
  docs?: { agentCommon?: string | null; agentAccount?: string | null; material?: string | null };
}): AssembledInstructions {
  const t = input.templates ?? defaultTemplates();
  const family: Template[] = [t.common];
  if (input.tools.some(isFinanceTool)) family.push(t.finance);
  // A tool's rules, before the family-wide AGENT.md part (which may add to them).
  if (hasTool(input.tools, PICTURES_TOOL)) family.push(t.pictures);
  const after: Template[] = youthGuideline(input.user, t);
  if (input.mode === "research") after.push(t.research);
  if (hasTool(input.tools, MEETING_TOOL)) after.push(t.meeting);
  const sections = [...family, ...after];
  const admin = (title: string, body: string | null | undefined) =>
    body?.trim() ? [`## ${title}\n${body.trim()}`] : [];
  const text = [
    ...family.map((s) => s.body),
    ...(input.tools.includes(SPEECH_TOOL) ? [] : [SPEECH_OFF_RULE]),
    ...admin("가족 공통 운영 규칙 (AGENT.md, 관리자)", input.docs?.agentCommon),
    ...after.map((s) => s.body),
    ...admin("이 계정의 운영 규칙 (AGENT.md, 관리자)", input.docs?.agentAccount),
    `## 오늘\n- 오늘 날짜는 ${seoulDate(input.now)} (Asia/Seoul)이다.`,
    ...(input.docs?.material ? [input.docs.material] : []),
  ].join("\n\n");
  return {
    text,
    versions: sections.map((s) => `${s.id}@${s.version}`),
    hash: crypto.createHash("sha256").update(text).digest("hex"),
  };
}
