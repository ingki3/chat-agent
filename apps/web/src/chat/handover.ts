import type { Attachment } from "./Attachments.js";

/**
 * What a conversation's composer starts with, handed over in the history entry that opens it and taken once: what the
 * new chat's composer held when it moved to its conversation (#308), or the request an artifact's page filled in
 * (#478, `ask`: what it is to be made into; nothing is sent — the user writes on and sends it).
 */
export type Handover = {
  text: string;
  chips: readonly Attachment[];
  restored?: readonly string[];
  ask?: "speech" | "slides";
  /** Its talking panel was open (#655), and when its question went. */
  talk?: { sentAt: number | null };
};
export type HandoverState = { handover: Handover };
export const handoverOf = (state: unknown): Handover | undefined => {
  const h = (state as Partial<HandoverState> | null)?.handover;
  return h && typeof h.text === "string" && Array.isArray(h.chips) ? h : undefined;
};

/** Said right above the composer while it holds a request for speech (#478 C7). */
export const SPEECH_NOTE =
  "읽을 대본이 외부 음성 서비스로 보내지고 비용이 들어요. 글을 그대로 읽어 달라고 하면 원문이 모두 보내질 수 있어요.";
