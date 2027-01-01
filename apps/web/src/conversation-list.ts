import type { Conversation } from "@agentlee/shared";

/** How many recent conversations the sidebar shows (#712); the rest are on `/conversations` and in the search. */
export const RECENT_SHOWN = 10;

/** Pages read one after another, as one list: a conversation that moved meanwhile is there once, as last read. */
export function onceEach(read: readonly Conversation[]): Conversation[] {
  const last = new Map(read.map((c, i) => [c.id, i]));
  return read.filter((c, i) => last.get(c.id) === i);
}

/**
 * The sidebar's lists (#712), most recent first: every pinned conversation, and the ten most recently used ones — with,
 * further down what was `read`, those with a result not opened yet. The one on screen (`open`) is always there: as the
 * list has it, or, not read there, as its page has it.
 */
export function sidebarLists(
  read: readonly Conversation[],
  open: Conversation | undefined,
): { pinned: Conversation[]; recent: Conversation[] } {
  // Owned only: a family member's conversation, read through a share, is never in my list.
  const extra = open?.owned && !read.some((c) => c.id === open.id) ? [open] : [];
  const all = [...read, ...extra].sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    pinned: all.filter((c) => c.pinned),
    recent: all
      .filter((c) => !c.pinned)
      .filter((c, i) => i < RECENT_SHOWN || c.newResult || c.id === open?.id),
  };
}
