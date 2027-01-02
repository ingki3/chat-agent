import {
  useCallback,
  useDeferredValue,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
  type ReactNode,
} from "react";
import {
  notifyManager,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, NavLink, useMatch, useNavigate } from "react-router";
import type { AuthState, AuthUser, Conversation, IncomingShare } from "@agentlee/shared";
import {
  auth,
  conversations,
  errorText,
  MY_SHARES_KEY,
  notifications,
  NOTIFICATIONS_KEY,
  shares,
  SHARES_KEY,
  usage,
  USAGE_KEY,
  MEMORY_PROPOSALS_KEY,
  signOutOfAccess,
} from "./api.js";
import { useShareWindow, type OpenShare } from "./shares/share-window.js";
import { when } from "./shares/ShareDialog.js";
import { unsubscribeOnSignOut } from "./push.js";
import { usageLine } from "./usage-format.js";
import { takeAfter } from "./chat/after-run.js";
import { rereadQuery } from "./chat/reread.js";
import { useOutbox } from "./chat/outbox.js";
import { notRead, onceEach, RECENT_SHOWN, sidebarLists } from "./conversation-list.js";
import { MoreButton, readOn } from "./ItemList.js";
import { recorder } from "./meeting/recorder.js";

export const CONVERSATIONS_KEY = ["conversations"] as const;

export const RUNTIME_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

export function Sidebar({
  ref,
  ...props
}: {
  ref?: RefObject<HTMLElement | null>;
  onNavigate?: () => void;
  user: AuthUser;
  open: boolean;
  onClose: () => void;
  onSignedOut: (s: AuthState) => void;
}) {
  const [q, setQ] = useState("");
  const query = useDeferredValue(q.trim());
  // Pages of 50, pinned first then most recent (server order); in a search "더 보기" loads the next page.
  const list = useInfiniteQuery({
    // Named: whatever is searched for, never another screen's list under the same key.
    queryKey: [...CONVERSATIONS_KEY, "sidebar", query],
    queryFn: ({ pageParam }) => conversations.list(query, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // A schedule's "새 결과" (#56) shows without a push (push or the schedule's notification may be off): looked at
    // every minute while the page is visible, and again when it is shown or focused (the client's default).
    refetchInterval: 60_000,
  });
  const items = list.data && onceEach(list.data.pages.flatMap((p) => p.items));
  const onScreen = useOnScreen();
  const found = items?.filter((c) => !c.pinned) ?? [];
  // Only what is shown is cut short (#712): a search finds them all, and /conversations has them all.
  const { pinned, recent } = query
    ? { pinned: items?.filter((c) => c.pinned) ?? [], recent: found }
    : sidebarLists(items ?? [], onScreen);
  // Many pinned ones come first: read on until the recent ones are here too — after a failure, with the next read.
  const { hasNextPage, fetchStatus, isError, fetchNextPage } = list;
  const short = !query && hasNextPage && found.length < RECENT_SHOWN;
  useEffect(() => {
    if (short && !isError) readOn({ fetchStatus, fetchNextPage });
  }, [short, fetchStatus, isError, fetchNextPage]);
  const why = notRead(list);
  const [openShare, shareWindow] = useShareWindow();
  // Unread badge (FR-13.3): refreshed on focus, every minute, and at once when a push arrives (Shell).
  const unread = useQuery({
    queryKey: [...NOTIFICATIONS_KEY, "unread"],
    queryFn: notifications.unread,
    refetchInterval: 60_000,
  });
  const badge = unread.data ?? 0;
  // My usage this month (#32, FR-9.3): shown only — nothing here can stop a run.
  const mine = useQuery({ queryKey: [...USAGE_KEY, "me"], queryFn: usage.mine, refetchInterval: 5 * 60_000 });
  const signOut = async () => {
    // This browser stops getting this account's pushes (the server drops the device with the session too).
    await unsubscribeOnSignOut();
    const signedOut = await auth.logout();
    // Through Cloudflare Access (#178) the app session alone is not enough: Access would sign the user straight
    // back in. End the Access session too (Cloudflare's logout page).
    if (signedOut.accessEmail) return signOutOfAccess();
    props.onSignedOut(signedOut);
  };

  return (
    <aside
      ref={ref}
      className={`side${props.open ? " drawer-open" : ""}`}
      aria-label="사이드바"
      data-testid="sidebar"
      // As an open drawer (narrow screens) it is a modal dialog.
      {...(props.open ? { role: "dialog", "aria-modal": true } : {})}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("a")) props.onNavigate?.();
      }}
    >
      <div className="brand">
        <span className="logo">AL</span>Agent Lee
        <span className="grow" />
        <NavLink
          to="/notifications"
          className="ghost bell"
          aria-label={badge ? `알림함, 안 읽은 알림 ${badge}개` : "알림함"}
          title="알림함"
        >
          🔔
          {badge > 0 && (
            <span className="badge count" data-testid="unread-badge">
              {badge > 99 ? "99+" : badge}
            </span>
          )}
        </NavLink>
        <button type="button" className="ghost close-drawer" aria-label="메뉴 닫기" onClick={props.onClose}>
          ✕
        </button>
      </div>
      <Link className="item" to="/">
        ✏️ 새 대화
      </Link>
      <input
        className="search"
        type="search"
        placeholder="🔍 내 대화 검색"
        aria-label="내 대화 검색"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="side-list">
        {why && <p className="error small">{why}</p>}
        {pinned.length > 0 && <div className="grp">고정</div>}
        {pinned.map((c) => (
          <ConvItem key={c.id} c={c} onShare={openShare} />
        ))}
        <div className="grp row">
          <span className="grow">{query ? "검색 결과" : "최근"}</span>
          {!query && <Link to="/conversations">모든 대화 보기</Link>}
        </div>
        {recent.map((c) => (
          <ConvItem key={c.id} c={c} onShare={openShare} />
        ))}
        {query && <MoreButton {...list} />}
        {items && pinned.length + recent.length === 0 && (
          <p className="muted small pad">{query ? "찾는 대화가 없어요." : "아직 대화가 없어요."}</p>
        )}
        {shareWindow}
        <SharedWithMe />
      </div>
      <div className="grp">바로가기</div>
      <NavLink className="item" to="/schedules">
        ⏰ 예약
      </NavLink>
      <NavLink className="item" to="/artifacts">
        🧩 아티팩트
      </NavLink>
      <NavLink className="item" to="/settings">
        ⚙️ 설정
      </NavLink>
      {props.user.role === "admin" && (
        <NavLink className="item" to="/admin">
          🛠 관리자
        </NavLink>
      )}
      <div className="me row">
        <span className="logo small-logo">{Array.from(props.user.name)[0]}</span>
        <div className="grow small">
          <div data-testid="whoami">{props.user.name}</div>
          <Link to="/settings#usage" className="muted me-usage" data-testid="my-usage">
            이번 달 {mine.data ? usageLine(mine.data.total) : "—"}
          </Link>
        </div>
        <button type="button" className="ghost small" onClick={() => void signOut()}>
          로그아웃
        </button>
      </div>
    </aside>
  );
}

/**
 * The conversation on screen as its page read it: shown though it is not a recent one. Only looked at in the cache — a
 * `useQuery` of its own, which cannot read it, would stand in the way of that page's reads (its options are the query's).
 */
function useOnScreen(): Conversation | undefined {
  const id = useMatch("/c/:id")?.params.id;
  const qc = useQueryClient();
  const subscribe = useCallback(
    (changed: () => void) => qc.getQueryCache().subscribe(notifyManager.batchCalls(changed)),
    [qc],
  );
  return useSyncExternalStore(subscribe, () => qc.getQueryData<Conversation>(["conversation", id]));
}

/**
 * The "가족 공유" bundle (FR-2.4, FR-14.5·14.6): what family members shared with me — who shared it and when, and
 * "새로" until I first open it. Looked at every minute and on focus (a share notification may be off).
 */
function SharedWithMe() {
  const list = useQuery({
    queryKey: [...SHARES_KEY, "incoming", ""],
    queryFn: () => shares.incoming(""),
    refetchInterval: 60_000,
  });
  const items = list.data ?? [];
  return (
    <div className="shared-side" data-testid="sidebar-shared" aria-label="가족 공유">
      <div className="grp">가족 공유</div>
      {items.slice(0, 20).map((s) => (
        <SharedItem key={s.id} s={s} />
      ))}
      <NavLink className="item" to="/shared" end>
        👪 {items.length ? "모두 보기 · 내가 공유한 것" : "공유받은 항목"}
      </NavLink>
    </div>
  );
}

function SharedItem({ s }: { s: IncomingShare }) {
  const active = useMatch(`/shared/${s.id}`);
  return (
    <div className={`conv${active ? " on" : ""}`}>
      <Link to={`/shared/${encodeURIComponent(s.id)}`} className="conv-link" data-testid="shared-item">
        <span className="dot none" aria-hidden="true" />
        <span className="t">
          {s.itemKind === "artifact" ? "🧩 " : ""}
          {s.title || "(제목 없음)"}
          <span className="sub">
            {s.ownerName} · {when(s.createdAt)}
          </span>
        </span>
        {s.viewedAt === null && (
          <span className="badge new-share" data-testid="shared-new" aria-label="새로 공유됨">
            새로
          </span>
        )}
      </Link>
    </div>
  );
}

function ConvItem({ c, onShare }: { c: Conversation; onShare: OpenShare }) {
  const active = useMatch(`/c/${c.id}`);
  const runtime = c.lastRuntime ? RUNTIME_LABEL[c.lastRuntime] : undefined;
  // This page's own recorder (#724 C14): another screen's recording is not marked here.
  const rec = useSyncExternalStore(recorder.subscribe, recorder.snapshot);
  const recording = rec?.phase === "recording" && rec.conversationId === c.id;
  return (
    <div className={`conv${active ? " on" : ""}`}>
      <Link to={`/c/${c.id}`} className="conv-link" data-testid="conv">
        <span
          className={`dot ${c.lastRuntime === "codex" ? "codex" : c.lastRuntime ? "claude" : "none"}`}
          title={runtime ? `마지막 응답: ${runtime}` : "아직 응답 없음"}
          aria-label={runtime ? `마지막 응답 ${runtime}` : undefined}
        />
        <span className="t">{c.title}</span>
        {recording && (
          <span
            className="dot rec"
            role="img"
            aria-label="회의 녹음 중"
            title="회의 녹음 중"
            data-testid="conv-recording"
          />
        )}
        {/* A schedule's result not opened yet (#56, FR-8.3). */}
        {c.newResult && (
          <span className="badge new-result" data-testid="new-result" aria-label="새 결과">
            새 결과
          </span>
        )}
      </Link>
      <ConvMenu c={c} onShare={onShare} />
    </div>
  );
}

/** Inside a list that scrolls, an opened menu is brought wholly into view. */
const showWhole = (menu: HTMLElement | null) => menu?.scrollIntoView({ block: "nearest" });

/** ⋯ menu: rename, pin, share (in the screen's own window), delete (with a confirmation that says what goes). */
export function ConvMenu({
  c,
  onShare,
  children,
}: {
  c: Conversation;
  onShare: OpenShare;
  /** Its screen's own first items, closing the menu by `close`. */
  children?: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const dots = useRef<HTMLButtonElement>(null);
  const qc = useQueryClient();
  const outbox = useOutbox();
  const navigate = useNavigate();
  const act = useMutation({
    mutationFn: async (kind: "rename" | "pin" | "delete") => {
      if (kind === "rename") {
        const title = prompt("새 이름", c.title)?.trim();
        if (title && title !== c.title) await conversations.rename(c.id, title);
      } else if (kind === "pin") {
        await conversations.pin(c.id, !c.pinned);
      } else if (
        confirm(
          `"${c.title}" 대화를 삭제할까요?\n메시지와 실행 기록, 이 대화의 파일·아티팩트·공유가 모두 지워지고 되돌릴 수 없어요. 공유받은 가족이 "이어서 대화하기"로 만든 대화는 그 사람 것으로 남아요. (백업에는 최대 7일 남았다가 지워져요.)`,
        )
      ) {
        await conversations.remove(c.id);
        takeAfter(c.id); // what its runs left for the chat screen goes with it
        // Messages sent to it that are still waiting (refused, unknown): the new chat takes care of them (#308).
        outbox.targetGone(c.id);
        // Leave only if this conversation is still the one on screen (the user may have moved on meanwhile).
        if (window.location.pathname === `/c/${c.id}`) navigate("/", { replace: true });
      }
    },
    onSettled: async (_r, _e, kind) => {
      setOpen(false);
      // Each anew: a first read still on its way has what was there before (#738).
      const held = [CONVERSATIONS_KEY, ["conversation", c.id], ...(kind === "pin" ? [] : [MY_SHARES_KEY])];
      await Promise.all(held.map((key) => rereadQuery(qc, key)));
      // Cards elsewhere may have lost their source (spec §10.3): read again (a gone one says so).
      if (kind === "delete") await qc.invalidateQueries({ queryKey: MEMORY_PROPOSALS_KEY });
    },
    onError: (e) => alert(errorText(e)),
  });
  return (
    <div className="menu-wrap">
      <button
        ref={dots}
        type="button"
        className="ghost dots"
        aria-label={`${c.title} 메뉴`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        ⋯
      </button>
      {open && (
        <div className="menu" role="menu" ref={showWhole}>
          {children?.(() => setOpen(false))}
          <button type="button" role="menuitem" onClick={() => act.mutate("rename")}>
            이름 변경
          </button>
          <button type="button" role="menuitem" onClick={() => act.mutate("pin")}>
            {c.pinned ? "고정 해제" : "고정"}
          </button>
          {/* A meeting is its owner's only (#273, 확정 사항 7): never shared. */}
          {c.owned === true && c.kind !== "meeting" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onShare(c, dots.current);
              }}
            >
              가족에게 공유
            </button>
          )}
          <button type="button" role="menuitem" className="danger" onClick={() => act.mutate("delete")}>
            삭제
          </button>
        </div>
      )}
    </div>
  );
}
