import { OFFLINE_TEXT } from "./outbox.js";

/**
 * Why a message, or a 깊이 조사 question, does not go from the composer (#688): one rule for what their buttons look
 * like and for the moment either goes. Only what both share — an Enter that waits (`deferred-send.ts`), putting a
 * message back, 🎤 and 말하기 have conditions of their own.
 */
export type SendFacts = {
  /** Something of it is being recorded or written down (🎤). */
  recording: boolean;
  /** These very words and files may have been asked already (a 깊이 조사 whose answer was lost). */
  maybeAsked: boolean;
  /** The sign-in is being checked again. */
  locked: boolean;
  /** Not usable here at all (nothing to start on; 깊이 조사 in a Codex conversation). */
  blocked: boolean;
  empty: boolean;
  /** One of this composer's on its way. */
  sending: boolean;
  /** The new chat's target is being checked for one — never for the one that check let through. */
  checking: boolean;
  /** A reply is being written. */
  busy: boolean;
  uploading: boolean;
  offline: boolean;
};
export type Why = keyof SendFacts;

/** In this order, the first one that holds is why. */
const ORDER: readonly Why[] = [
  "recording",
  "maybeAsked",
  "locked",
  "blocked",
  "empty",
  "sending",
  "checking",
  "busy",
  "uploading",
  "offline",
];
/** These turn the buttons off. Any other leaves them on: pressed, it is said (`SAID`, or beside the composer already). */
const OFF: ReadonlySet<Why> = new Set(["blocked", "empty", "sending", "checking", "busy", "uploading"]);

export const LOCKED_TEXT = "로그인을 확인하는 중이에요. 잠시 뒤에 보내 주세요.";
export const SAID: Partial<Record<Why, string>> = { locked: LOCKED_TEXT, offline: OFFLINE_TEXT };

/** Null: it goes (`button`: its button is on). */
export const whyNot = (s: SendFacts, button = false): Why | null =>
  ORDER.find((w) => s[w] && (!button || OFF.has(w))) ?? null;
