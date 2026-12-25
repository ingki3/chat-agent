import type { MessagePart, StreamEvent } from "@agentlee/shared";

/**
 * The views of a message's parts and stream events that differ by viewer (#29 shares, #307 확정 3 youth accounts) —
 * pure functions of a part or an event. The share policy (projection.ts) and the place-list judgement
 * (conversations/place-lists.ts, #362 round 4: a list is judged in every view it is sent in) both use them.
 */

/**
 * A message part as a shared viewer gets it: reasoning never (as for every API answer, `toMessage`), and a tool's
 * raw result neither — the part stays (so part indexes match the owner's and the live stream's), its output is
 * gone. What tool was called, with what input, stays visible (FR-3.4).
 */
export function projectPart(p: MessagePart, withheld?: (fileId: string) => boolean): MessagePart | null {
  if (p.type === "reasoning") return null;
  if (p.type === "tool_result") return { type: "tool_result", callId: p.callId, output: null };
  // A web picture the viewer may not see (#307 확정 3): its caption and source link stay, the picture does not.
  if (p.type === "file_ref" && p.figure && withheld?.(p.fileId))
    return { ...p, figure: { ...p.figure, withheld: true } };
  return p;
}

/** A part with its web picture withheld (`withholdWebFigures` for one part): its caption and source link kept. */
export function withheldFigure<P extends MessagePart>(p: P): P {
  return p.type === "file_ref" && p.figure
    ? ({ ...p, figure: { ...p.figure, withheld: true as const } } as P)
    : p;
}

/**
 * 답변 안 출처 이미지 (#307 확정 3, replan RZ4): THE figure rule of a response — a message as `viewer` (the account as
 * it is now) gets it: for a youth account every web picture's `file_ref.figure` is `withheld` (caption and source
 * link kept); **nothing else** of the message changes (tool results, other parts stay as they are). Every response
 * that hands out a message's parts applies it (docs/ops.md §17.4 table).
 */
export function withholdWebFigures<M extends { parts: MessagePart[] }>(
  m: M,
  viewer: { youth?: unknown } | undefined,
): M {
  if (viewer?.youth !== true || !m.parts.some((p) => p.type === "file_ref" && p.figure)) return m;
  return { ...m, parts: m.parts.map(withheldFigure) };
}

/** A stream event as a youth account gets it in its own conversation (#307): web pictures withheld. */
export function withholdWebEvent(e: StreamEvent): StreamEvent {
  if (e.type !== "part_update" || e.part.type !== "file_ref" || !e.part.figure) return e;
  return { ...e, part: { ...e.part, figure: { ...e.part.figure, withheld: true } } } as StreamEvent;
}

/**
 * A stream event as a shared viewer gets it: no raw tool output, never a reasoning part. Null: not sent.
 * `withholdWebImages` (#307 확정 3): a youth viewer — every web picture of the stream is withheld.
 */
export function projectEvent(e: StreamEvent, withholdWebImages = false): StreamEvent | null {
  if (e.type === "tool_end") return { type: "tool_end", messageId: e.messageId, callId: e.callId };
  if (e.type === "part_update") {
    const part = projectPart(e.part, () => withholdWebImages);
    return part ? ({ ...e, part } as StreamEvent) : null;
  }
  return e;
}
