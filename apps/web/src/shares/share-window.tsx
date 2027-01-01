import { useState } from "react";
import type { Conversation } from "@agentlee/shared";
import { ShareDialog } from "./ShareDialog.js";

/** Opens the window for `c`; `from` is the button the focus comes back to. */
export type OpenShare = (c: Conversation, from: HTMLElement | null) => void;

/**
 * "가족에게 공유" on a screen with conversations: one window of the screen's, never a row's own — a row may go to
 * another date, or off the list, while a share is being written (#712). Drawn where Tab goes on once that row is gone.
 */
export function useShareWindow() {
  const [shown, setShown] = useState<{ c: Conversation; from: HTMLElement | null }>();
  const open: OpenShare = (c, from) => setShown({ c, from });
  const close = () => {
    setShown(undefined);
    shown?.from?.focus();
  };
  const shareWindow = shown && (
    <ShareDialog item={{ kind: "conversation", id: shown.c.id, title: shown.c.title }} onClose={close} />
  );
  return [open, shareWindow] as const;
}
