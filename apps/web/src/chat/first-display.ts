import { useEffect, useState } from "react";
import { publicParts, type Message } from "@agentlee/shared";
import { loadRenderer, rendererLoaded } from "./RichText.js";

/**
 * The first display of a conversation's messages (#358). Opened on a page whose Markdown renderer (a chunk of its own,
 * `RichText`) has not come yet, its answers would show as plain text and be redrawn by the renderer a moment later —
 * moving what the user had scrolled to, or the message a result link brought into view. So the list waits for the
 * renderer — at most FIRST_DISPLAY_MS from the moment it was read (then as plain text, as before) — unless nothing in
 * it needs the renderer, or this conversation's own message is on its way: a send, a retry, a queued or held one
 * going out, the new chat's, an edit or 🔬 started here shows the list at once (whatever is shown then is redrawn at
 * the bottom the thread follows). Once open, it stays open.
 */
export const FIRST_DISPLAY_MS = 2000;

export type FirstDisplayState = {
  /** The list has been read. */
  listed: boolean;
  /** An answer in it is text the renderer draws. */
  needs: boolean;
  /** The renderer is here, or could not come. */
  settled: boolean;
  /** This conversation's own message or action on its way (see above). */
  own: boolean;
  /** FIRST_DISPLAY_MS have passed since the list was read, the renderer still not here. */
  late: boolean;
};

/** Whether the list shows (see above). */
export const firstDisplayOpen = (s: FirstDisplayState) =>
  s.own || (s.listed && (!s.needs || s.settled || s.late));

/** Whether the list waits for the renderer with the time running (FIRST_DISPLAY_MS from when this became true). */
export const firstDisplayWaits = (s: FirstDisplayState) => !firstDisplayOpen(s) && s.listed;

/**
 * An answer whose text the renderer draws (a card, a tool call, a user's message — and a text part marked plain, #242's
 * 깊이 조사 요약 미리보기, drawn as written by `PlainText`: not).
 */
export const needsRenderer = (list: readonly Message[]) =>
  list.some(
    (m) =>
      m.role === "assistant" && publicParts(m.parts).some((p) => p.type === "text" && !p.plain && !!p.text),
  );

/**
 * Whether the conversation's list shows (see above): `list` as read (undefined until it is), `own` this conversation's
 * own message or action on its way. Decided while rendering — the same render that would take a sent message's bubble
 * away (the list has it) shows the list — and kept once true.
 */
export function useFirstDisplay(list: readonly Message[] | undefined, own: boolean): boolean {
  const [open, setOpen] = useState(false);
  const [settled, setSettled] = useState(rendererLoaded);
  const [late, setLate] = useState(false);
  // The renderer is asked for as the conversation is entered, in parallel with its reads.
  useEffect(() => {
    if (settled) return;
    let alive = true;
    void loadRenderer().then(() => {
      if (alive) setSettled(true);
    });
    return () => {
      alive = false;
    };
  }, [settled]);
  const s: FirstDisplayState = { listed: !!list, needs: !!list && needsRenderer(list), settled, own, late };
  const shows = open || firstDisplayOpen(s);
  if (shows && !open) setOpen(true);
  // The cap, counted from the commit that first had the list (it changes from false only to open, so never restarts).
  const waits = !shows && firstDisplayWaits(s);
  useEffect(() => {
    if (!waits) return;
    const t = setTimeout(() => setLate(true), FIRST_DISPLAY_MS);
    return () => clearTimeout(t);
  }, [waits]);
  return shows;
}
