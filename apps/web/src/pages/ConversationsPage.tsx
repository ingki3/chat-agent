import { useDeferredValue, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { Conversation } from "@agentlee/shared";
import { conversations } from "../api.js";
import { notRead, onceEach } from "../conversation-list.js";
import { ItemList, MoreButton, useListView, type ListItem } from "../ItemList.js";
import { useShareWindow, type OpenShare } from "../shares/share-window.js";
import { TopBar } from "../Shell.js";
import { CONVERSATIONS_KEY, ConvMenu, RUNTIME_LABEL } from "../Sidebar.js";

const KIND = {
  normal: ["💬", "대화"],
  meeting: ["🎙️", "회의"],
  schedule: ["⏰", "예약 결과"],
  fork: ["↪️", "이어받은 대화"],
} as const;

const item = (c: Conversation, onShare: OpenShare): ListItem => ({
  id: c.id,
  to: `/c/${c.id}`,
  icon: KIND[c.kind][0],
  title: c.title,
  updatedAt: c.updatedAt,
  pinned: c.pinned,
  meta: [KIND[c.kind][1], c.lastRuntime && RUNTIME_LABEL[c.lastRuntime]].filter(Boolean).join(" · "),
  badge: c.newResult ? "새 결과" : undefined,
  menu: <ConvMenu c={c} onShare={onShare} />,
});

/**
 * Every conversation of mine that `query` finds, in pages: here, and where one is `picking` what to share (#738) — pages
 * of its own, read at each visit: a read still on its way is given up with the screen, or the next visit would join it.
 */
export const useAllConversations = (query: string, picking = false) =>
  useInfiniteQuery({
    // A key of its own: the pages unfolded here are not read again every minute with the sidebar's list.
    queryKey: [...CONVERSATIONS_KEY, picking ? "pick" : "all", query],
    queryFn: (read) => conversations.list(query, read.pageParam, picking ? read.signal : undefined),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    ...(picking && { refetchOnMount: "always" as const }),
  });

/** `/conversations` (#712): every conversation of mine, by date, with its own search and the sidebar's ⋯ menu. */
export function ConversationsPage() {
  const [view, viewPick] = useListView("conversations", "list");
  const [q, setQ] = useState("");
  const query = useDeferredValue(q.trim());
  const list = useAllConversations(query);
  const [openShare, shareWindow] = useShareWindow();
  const items = list.data && onceEach(list.data.pages.flatMap((p) => p.items)).map((c) => item(c, openShare));
  const why = notRead(list);
  return (
    <>
      <TopBar title="💬 모든 대화">{viewPick}</TopBar>
      <div className="page wide">
        <input
          type="search"
          placeholder="🔍 제목과 내용으로 찾기"
          aria-label="모든 대화에서 찾기"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {/* What was read before stays under it. */}
        {why && (
          <div className="notice err" role="alert">
            {list.isPaused ? "" : "목록을 불러오지 못했어요. "}
            {why}
          </div>
        )}
        {!items && !why && <div className="empty muted">불러오는 중…</div>}
        {items?.length === 0 && (
          <div className="empty muted">{query ? "찾는 대화가 없어요." : "아직 대화가 없어요."}</div>
        )}
        {shareWindow}
        {items && <ItemList items={items} view={view} testid="all-conv" />}
        <MoreButton {...list} />
      </div>
    </>
  );
}
