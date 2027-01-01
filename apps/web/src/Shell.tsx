import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Outlet } from "react-router";
import type { AuthState, AuthUser } from "@agentlee/shared";
import { NOTIFICATIONS_KEY } from "./api.js";
import { PUSH_DEVICES_KEY, syncPush } from "./push.js";
import { CONVERSATIONS_KEY, Sidebar } from "./Sidebar.js";
import { RecordingBar } from "./meeting/RecordingBar.js";
import { FileDropContext, FileDropLayer } from "./chat/FileDrop.js";
import type { DropRegistry } from "./chat/file-drop.js";

type ShellCtx = { openDrawer: (trigger: HTMLElement) => void };
const Ctx = createContext<ShellCtx>({ openDrawer: () => {} });
export const useShell = () => useContext(Ctx);

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * App frame (claude.ai-like, mockup v2): sidebar · main. Artifacts open on their own page (#172), never in a column
 * beside the chat. At 900px and below the sidebar becomes a modal drawer opened with ☰ from every screen: focus
 * moves into it and stays there, the rest of the page is inert, and closing returns focus to ☰. Any navigation
 * closes it.
 */
export function Shell({ user, onSignedOut }: { user: AuthUser; onSignedOut: (s: AuthState) => void }) {
  const [drawer, setDrawer] = useState(false);
  usePushMessages();
  useFixedDocument();
  // The drawer exists only at 900px and below: widening the window closes it (and with it the modal state).
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 900px)");
    const onChange = () => {
      if (!mq.matches) setDrawer(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const trigger = useRef<HTMLElement | null>(null);
  const aside = useRef<HTMLElement | null>(null);
  // The composer on view claims it: a file dropped anywhere on the screen goes there (#361).
  const [drops] = useState<DropRegistry>(() => ({ current: null }));

  // Focus goes back to ☰ once the drawer is closed (while it is open, the rest of the page is inert).
  const restoreFocus = useRef(false);
  const close = () => {
    restoreFocus.current = true;
    setDrawer(false);
  };
  useEffect(() => {
    if (drawer || !restoreFocus.current) return;
    restoreFocus.current = false;
    trigger.current?.focus();
  }, [drawer]);

  useEffect(() => {
    if (!drawer) return;
    aside.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        restoreFocus.current = true;
        setDrawer(false);
      }
      if (e.key !== "Tab" || !aside.current) return;
      const items = [...aside.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (!items.length) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    // Back/forward also closes it (it must never reopen on a page it was left open on).
    const onPop = () => setDrawer(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("popstate", onPop);
    };
  }, [drawer]);

  return (
    <Ctx.Provider
      value={{
        openDrawer: (el) => {
          trigger.current = el;
          setDrawer(true);
        },
      }}
    >
      <FileDropContext.Provider value={drops}>
        <div className={`app${drawer ? " drawer-on" : ""}`}>
          <Sidebar
            ref={aside}
            user={user}
            open={drawer}
            onSignedOut={onSignedOut}
            onClose={close}
            // Picking anything in the drawer (a conversation, a shortcut) closes it.
            onNavigate={() => setDrawer(false)}
          />
          {drawer && <div className="scrim" data-testid="scrim" onClick={close} />}
          {/* The bar above `main`, not in it: a screen longer than a low window scrolls there (#724). */}
          <div className="main-frame" inert={drawer || undefined}>
            <RecordingBar />
            <main className="main" inert={drawer || undefined}>
              <Outlet />
            </main>
          </div>
          {/* Outside `main`: the open drawer makes `main` inert, and a drop on the drawer still attaches (#361). */}
          <FileDropLayer registry={drops} />
        </div>
      </FileDropContext.Provider>
    </Ctx.Provider>
  );
}

/**
 * While the app shell is up, the document itself never scrolls (#247, `html.app-shell` in styles.css): only the
 * sidebar, the main column and their own scrollers do. Before the first paint, so no frame of the shell is ever a
 * scrollable page; taken off again when the shell goes (the sign-in screens scroll as ordinary pages).
 */
function useFixedDocument() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.classList.add("app-shell");
    return () => root.classList.remove("app-shell");
  }, []);
}

/** Top bar of a screen: ☰ (narrow screens), title, actions. */
export function TopBar({ title, children }: { title: ReactNode; children?: ReactNode }) {
  const { openDrawer } = useShell();
  return (
    <div className="topbar">
      <button
        type="button"
        className="ghost hamb"
        aria-label="메뉴 열기"
        aria-haspopup="dialog"
        onClick={(e) => openDrawer(e.currentTarget)}
      >
        ☰
      </button>
      <div className="title">{title}</div>
      {children}
    </div>
  );
}

/**
 * Push on this account (#34): a push arrived → refresh the 🔔 badge at once; and on every app start, make the
 * server's registration match this browser's real subscription (a renewal the service worker could not
 * register — e.g. 403 after Access expired — is registered now). Tapped notifications are handled before login
 * too, in App (`useNotificationOpen`).
 */
function usePushMessages() {
  const qc = useQueryClient();
  useQuery({ queryKey: PUSH_DEVICES_KEY, queryFn: syncPush, staleTime: 60_000, retry: false });
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (e: MessageEvent) => {
      if ((e.data as { type?: unknown } | null)?.type === "agentlee:notification") {
        void qc.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });
        // A schedule's result (#56): its conversation's "새 결과" in the sidebar.
        void qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [qc]);
}
