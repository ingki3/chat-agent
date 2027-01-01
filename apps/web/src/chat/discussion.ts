import { RESEARCH_LIMITS, type ResearchKind, type RuntimeOption } from "@agentlee/shared";
import { DISCUSSION_OFF_TEXT, errorCode, errorText } from "../api.js";

/** 토론 (#665): why one cannot be started from the composer, and what a refusal says of it. */

export const NOT_CLAUDE_TEXT = "토론은 Claude 대화에서만 쓸 수 있어요.";
export const UNKNOWN_TEXT = "토론을 쓸 수 있는지 확인하지 못했어요. 잠시 뒤 다시 해 주세요.";
export const FILES_TEXT = "토론은 파일 없이 글로만 시작해요. 붙인 파일을 빼 주세요.";
export const LONG_TEXT = `토론 주제는 ${RESEARCH_LIMITS.questionChars.toLocaleString("ko-KR")}자까지 쓸 수 있어요.`;

/** Null only once the server has clearly said that one may be started: no answer, or a failed one, is not that (C21). */
export function discussionOff(
  usable: { data?: readonly RuntimeOption[] | undefined; isError: boolean },
  runtime: string | undefined,
): string | null {
  if ((runtime ?? "claude-code") !== "claude-code") return NOT_CLAUDE_TEXT;
  if (!usable.data || usable.isError) return UNKNOWN_TEXT;
  return usable.data.find((o) => o.runtime === "claude-code")?.discussion === true
    ? null
    : DISCUSSION_OFF_TEXT;
}

/** …what is in the composer cannot be its topic. */
export const topicOff = (text: string, files: boolean): string | null =>
  files ? FILES_TEXT : text.trim().length > RESEARCH_LIMITS.questionChars ? LONG_TEXT : null;

/** What the composer's words were asked as. */
export const ASKED_AS: Record<ResearchKind, string> = {
  research: "깊이 조사 질문으로",
  discussion: "토론 주제로",
};

/** The codes are 깊이 조사's, and so are its words: these are said of a 토론 instead. */
const WORDS = new Map([
  ["research_claude_only", NOT_CLAUDE_TEXT],
  ["research_busy", "진행 중인 토론이나 깊이 조사가 있어요. 끝나거나 멈춘 뒤에 시작하세요."],
  ["research_state", "이 토론은 지금 그렇게 할 수 없어요. 화면을 새로 고쳐 보세요."],
  ["invalid_attachment", FILES_TEXT],
]);
export const askErrorText = (kind: ResearchKind, e: unknown): string =>
  (kind === "discussion" && WORDS.get(errorCode(e))) || errorText(e);
