import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router";
import { SERVICE_NAME, type AuthState } from "@agentlee/shared";
import {
  access,
  auth,
  errorText,
  setAccountMismatchHandler,
  setPageAccount,
  setUnauthenticatedHandler,
} from "./api.js";
import { AccessLogin, AdminEmailConfirm, Card, ChangePassword, Login, Setup } from "./auth-screens.js";
import { AdminPage } from "./pages/AdminPage.js";
import { ArtifactPage } from "./pages/ArtifactPage.js";
import { ArtifactsPage } from "./pages/ArtifactsPage.js";
import { ChatPage, NewChatPage } from "./pages/ChatPage.js";
import { ConversationsPage } from "./pages/ConversationsPage.js";
import { NotificationsPage } from "./pages/NotificationsPage.js";
import { PlaceholderPage } from "./pages/PlaceholderPage.js";
import { SharedViewPage, SharesPage } from "./pages/SharesPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { InstructionsPage } from "./pages/InstructionsPage.js";
import { ScheduleDetailPage, SchedulesPage } from "./pages/SchedulesPage.js";
import { recorder } from "./meeting/recorder.js";
import { Shell } from "./Shell.js";
import { FileViewerPage } from "./files/FileViewer.js";
import { legacyPanelTarget, type ArtifactFrom } from "./artifacts/ArtifactCard.js";
import { clearAfter } from "./chat/after-run.js";
import { BigUploads, BigUploadsContext } from "./chat/big-upload.js";
import { Outbox, OutboxContext } from "./chat/outbox.js";
import { SendTray } from "./chat/SendTray.js";
import { watchVisibleBuild } from "./build-version.js";
import { StaleBuildBanner } from "./StaleBuildBanner.js";
import { holdReload, outerConfirmed, outerEra } from "./outer-login.js";
import {
  OUTER_EXPIRED_TEXT,
  OuterLoginActions,
  OuterLoginNotice,
  useOuterExpired,
} from "./OuterLoginNotice.js";

/** Only the login state lives here. Everything an account sees lives in a per-account client (AccountData). */
const authClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } },
});

/**
 * #308: whether the signed-in account's screens are locked (its sign-in being checked again) — the banner above them
 * is locked with them (nothing outside the lock screen takes the focus).
 */
let accountLocked = false;
const lockListeners = new Set<() => void>();
const setAccountLocked = (locked: boolean) => {
  if (accountLocked === locked) return;
  accountLocked = locked;
  for (const fn of [...lockListeners]) fn();
};
const subscribeLock = (fn: () => void) => {
  lockListeners.add(fn);
  return () => void lockListeners.delete(fn);
};

export function App() {
  const locked = useSyncExternalStore(subscribeLock, () => accountLocked);
  // The tab shown again: is the server still on this page's build (#262)?
  useEffect(() => watchVisibleBuild(), []);
  return (
    <QueryClientProvider client={authClient}>
      {/* The banner above every screen, signed in or not; what is below it takes the rest of the height. */}
      <div className="app-frame">
        <div className="account-frame" inert={locked} aria-hidden={locked || undefined}>
          <StaleBuildBanner />
          <OuterLoginNotice onCheck={() => void authClient.invalidateQueries({ queryKey: AUTH_KEY })} />
        </div>
        <BrowserRouter>
          <AuthGate />
        </BrowserRouter>
      </div>
    </QueryClientProvider>
  );
}

export const AUTH_KEY = ["auth"] as const;

/** Whether the sign-in as last read is `account`'s and not marked to be read again (another tab's change, a failure). */
export function signedInAs(client: QueryClient, account: string): boolean {
  const s = client.getQueryState<AuthState>(AUTH_KEY);
  return !!s && !s.isInvalidated && s.data?.user?.id === account;
}

/**
 * The answer of a sign-in or settings request (a changed password): shown at once. While the sign-in was marked to be
 * read again it may be an older account's, late — it does not confirm anything: the sign-in is read again after it.
 */
export function applyAuth(client: QueryClient, s: AuthState): void {
  const unsure = client.getQueryState(AUTH_KEY)?.isInvalidated;
  client.setQueryData(AUTH_KEY, s);
  if (unsure) void client.invalidateQueries({ queryKey: AUTH_KEY });
}

/** Other tabs of this browser learn about logins and logouts at once (no stale account on screen). */
const authChannel =
  typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel("agentlee-auth");

/**
 * Login comes first. The URL is never changed for it: after login (or after an expired session is renewed)
 * the same address renders, so the user lands back where they were (#13).
 */
/** Keyed by id: another artifact starts from its own latest version. */
function SharedViewRoute() {
  const { id } = useParams();
  return <SharedViewPage key={id} id={id ?? ""} />;
}

function ArtifactRoute() {
  const { id = "" } = useParams();
  return <ArtifactPage key={id} id={id} />;
}

const subscribeFocus = (fn: () => void) => focusManager.subscribe(fn);
const isAway = () => !focusManager.isFocused();

function AuthGate() {
  const qc = useQueryClient();
  const outerOver = useOuterExpired();
  // #499: what the sign-in answer on the screen was asked in (`outerEra`): it ends that expiry only.
  const askedIn = useRef(0);
  const { data, isError, error, dataUpdatedAt, fetchStatus } = useQuery({
    queryKey: AUTH_KEY,
    queryFn: async ({ signal }) => {
      const since = outerEra();
      const s = await auth.state();
      // (Given up for a newer read: it says nothing, however late it answers.)
      if (!signal.aborted) askedIn.current = since;
      return s;
    },
  });
  // (Answered with the window left: whoever comes back is asked for anew.)
  useEffect(() => {
    if (!isAway()) outerConfirmed(askedIn.current);
  }, [dataUpdatedAt]);
  // The window left while it is over: covered from then on — whoever comes back sees nothing before it is known who —
  // and asked anew on coming back: a read already on its way may be from before the new sign-in.
  // (The look at a window by itself would wait for that one.)
  const away = useSyncExternalStore(subscribeFocus, isAway, () => false);
  useEffect(() => {
    if (!outerOver) return;
    return focusManager.subscribe((focused) => {
      if (focused) void qc.invalidateQueries({ queryKey: AUTH_KEY });
    });
  }, [outerOver, qc]);
  const checking = outerOver && fetchStatus !== "idle";
  const again = (
    <button type="button" autoFocus onClick={() => void qc.invalidateQueries({ queryKey: AUTH_KEY })}>
      다시 확인
    </button>
  );
  useNotificationOpen();
  const set = (s: AuthState) => {
    applyAuth(qc, s);
    authChannel?.postMessage("changed");
  };
  useEffect(() => {
    const recheck = () => void qc.invalidateQueries({ queryKey: AUTH_KEY });
    setUnauthenticatedHandler(recheck);
    authChannel?.addEventListener("message", recheck);
    return () => authChannel?.removeEventListener("message", recheck);
  }, [qc]);

  // What failed, as everywhere else: no answer, or one this page cannot read (another build: reload, #262). Never
  // signed in yet: just that.
  if (isError && !data?.user) return <Card title={SERVICE_NAME}>{errorText(error)}</Card>;
  if (!data) return <Card title={SERVICE_NAME}>불러오는 중…</Card>;
  if (data.setupRequired) return <Setup state={data} onDone={set} />;
  if (!data.user)
    return data.accessEmail ? <OuterLogin state={data} onDone={set} /> : <Login state={data} onDone={set} />;
  // Keyed by account (#510): what one person typed there is never left for the next.
  if (data.user.mustChangePassword) return <ChangePassword key={data.user.id} onDone={set} temporary />;
  const isAdmin = data.user.role === "admin";
  return (
    // Keyed by account: switching accounts throws away every cached list, message and open stream. A failed re-check
    // of the same account (#308) never does: its screens are covered and locked — nothing on them can be used or
    // read, nothing is sent — but its messages on their way are kept until the account is known again.
    <AccountData
      key={data.user.id}
      account={data.user.id}
      // The login in front over (#499): the window left, or being asked who it is, covers them too.
      locked={isError || checking || (outerOver && away)}
      authAt={dataUpdatedAt}
      lockScreen={
        <div
          className="auth-lock"
          role="alertdialog"
          aria-modal="true"
          aria-label="로그인 확인"
          data-testid="auth-lock"
        >
          <Card title={SERVICE_NAME}>
            <p>
              {outerOver
                ? OUTER_EXPIRED_TEXT
                : isError
                  ? errorText(error)
                  : "이 브라우저의 로그인 계정이 바뀌었어요. 누구인지 확인하는 중이에요…"}
            </p>
            {checking && <p role="status">확인하는 중이에요…</p>}
            <div className="row wrap">{outerOver ? <OuterLoginActions check={again} /> : again}</div>
          </Card>
        </div>
      }
    >
      <Routes>
        <Route element={<Shell user={data.user} onSignedOut={set} />}>
          <Route index element={<NewChatPage />} />
          <Route path="c/:id" element={<ChatRoute />} />
          <Route path="c/:id/files/:fileId" element={<FileViewRoute />} />
          <Route path="shared" element={<SharesPage />} />
          <Route path="shared/:id" element={<SharedViewRoute />} />
          <Route path="schedules" element={<SchedulesPage />} />
          <Route path="schedules/new" element={<SchedulesPage creating />} />
          <Route path="schedules/:id" element={<ScheduleRoute />} />
          <Route path="conversations" element={<ConversationsPage />} />
          <Route path="artifacts" element={<ArtifactsPage />} />
          {/* 관심 종목 was removed (#187): its old address goes home. */}
          <Route path="watchlist" element={<Navigate to="/" replace />} />
          <Route path="a/:id" element={<ArtifactRoute />} />
          <Route path="notifications" element={<NotificationsPage />} />
          <Route
            path="settings"
            element={<SettingsPage onChanged={set} isAdmin={isAdmin} viaAccess={!!data.accessEmail} />}
          />
          <Route path="settings/instructions" element={<InstructionsPage />} />
          <Route
            path="admin"
            element={isAdmin ? <AdminPage selfId={data.user.id} /> : <Navigate to="/" replace />}
          />
          <Route path="*" element={<PlaceholderPage title="찾을 수 없는 페이지" />} />
        </Route>
      </Routes>
    </AccountData>
  );
}

/**
 * Signed out through Access: single sign-on with the Access email (#178) — unless this browser is the admin's
 * confirming a pending email change (FR-15.7, #36): the old session with an Access login of the new email.
 */
function OuterLogin({ state, onDone }: { state: AuthState; onDone: (s: AuthState) => void }) {
  const q = useQuery({
    queryKey: ["admin-email-confirm", state.accessEmail],
    queryFn: access.confirmState,
    retry: 0,
  });
  if (q.isPending) return <Card title={SERVICE_NAME}>불러오는 중…</Card>;
  if (q.data?.ready && q.data.oldEmail && q.data.newEmail)
    return <AdminEmailConfirm oldEmail={q.data.oldEmail} newEmail={q.data.newEmail} onDone={onDone} />;
  return <AccessLogin state={state} onDone={onDone} />;
}

function AccountData({
  account,
  authAt,
  children,
  locked,
  lockScreen,
}: {
  /** The signed-in user's id (#308: the writes of its sends carry it). */
  account: string;
  children: ReactNode;
  locked: boolean;
  /** When the sign-in was last read (a fresh read of this same account ends a write's `account_mismatch` lock). */
  authAt: number;
  /** Shown over the account's screens while its sign-in is being checked again (#308). */
  lockScreen: ReactNode;
}) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true, staleTime: 5_000 } },
      }),
  );
  // Messages on their way (#308): this account's only — the text typed is dropped with it, and a late answer of one of
  // its sends starts nothing more.
  const [outbox] = useState(() => new Outbox(account, Date.now, () => signedInAs(authClient, account)));
  // Big audio and video uploads (#376): this account's only — a sign-out or another account stops them.
  // Its lists of conversations' files are written to this account's cache — one writer (#376 U3).
  const [bigUploads] = useState(() => new BigUploads(account, { cache: client }));
  // Before any effect of the screens inside (#510): their first write says whose it is too.
  useLayoutEffect(() => setPageAccount(account), [account]);
  useEffect(() => {
    bigUploads.open();
    return () => bigUploads.close();
  }, [bigUploads]);
  useEffect(() => {
    outbox.open();
    return () => {
      // Its microphone first (#724): a meeting recorded here, or about to be, is this account's alone.
      recorder.leave(account);
      client.clear();
      // Notices kept for the chat screens of this account (#172 review) go with it too.
      clearAfter();
      outbox.close();
      setAccountLocked(false);
    };
  }, [account, client, outbox]);
  // A message not known to be stored would go with the page (#499).
  useEffect(() => holdReload(() => outbox.snapshot().some((e) => !e.confirmed)), [outbox]);
  useEffect(() => {
    outbox.setLocked(locked);
  }, [outbox, locked]);
  // A write of this account refused for another session's (#308 RY7): its screens lock at once — before the sign-in
  // read says who it is now — and nothing of it comes back meanwhile. Only a sign-in read *started after* the latest
  // such 409 that finds this same account unlocks (an earlier answer, arriving late, never does).
  const confirmSame = useEffectEvent(() => {
    const gen = outbox.mismatchGen;
    // The sign-in answer the page went by when this read started: a newer one applied since wins over this one.
    const since = authClient.getQueryState(AUTH_KEY)?.dataUpdatedAt;
    void auth.state().then(
      (st) => {
        if (gen !== outbox.mismatchGen) return; // a newer 409 starts its own read
        // This account's data gone meanwhile (another account's screens now), or a newer sign-in answer applied:
        // this late answer changes nothing — never another account's screens or store.
        if (outbox.closed || authClient.getQueryState(AUTH_KEY)?.dataUpdatedAt !== since) return;
        if (st.user?.id === account) outbox.clearMismatch(gen);
        // Another account, or signed out: this account's store is closed at once, and this read is what the page
        // goes by from here (that account's screens, or the sign-in) — nothing of this one is shown or restored again.
        else {
          outbox.close();
          authClient.setQueryData(AUTH_KEY, st);
        }
      },
      () => undefined,
    );
  });
  useEffect(() => {
    setAccountMismatchHandler((claimed) => {
      if (claimed !== undefined && claimed !== account) return;
      outbox.mismatch();
      confirmSame();
    });
    return () => setAccountMismatchHandler(() => {});
  }, [outbox, account]);
  // The sign-in read again meanwhile (the lock screen's 다시 확인, another tab): a fresh look from now.
  useEffect(() => {
    if (outbox.mismatched) confirmSame();
  }, [outbox, authAt]);
  const shut = useSyncExternalStore(outbox.subscribe, () => outbox.locked);
  useEffect(() => {
    setAccountLocked(shut);
    // Open dialogs (`showModal`, on top of everything — a public link's one-time address among them) close: nothing
    // of the account stays readable or usable while it is not known to be this one.
    if (shut) for (const d of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) d.close();
  }, [shut]);
  return (
    <QueryClientProvider client={client}>
      <OutboxContext.Provider value={outbox}>
        <BigUploadsContext.Provider value={bigUploads}>
          {/* Locked: the screens stay mounted (their messages on their way are kept) but cannot be reached — no focus,
            no clicks, nothing read out; only the lock screen can. */}
          <div className="account-frame" inert={shut} aria-hidden={shut || undefined}>
            {children}
            <SendTray />
          </div>
          {shut && lockScreen}
        </BigUploadsContext.Provider>
      </OutboxContext.Provider>
    </QueryClientProvider>
  );
}

/** One schedule screen per schedule: an edit form never carries over to another one. */
function ScheduleRoute() {
  const { id = "" } = useParams();
  return <ScheduleDetailPage key={id} />;
}

/** The file viewer (#24), one instance per file: a citation's file at its place. */
function FileViewRoute() {
  const { id = "", fileId = "" } = useParams();
  return <FileViewerPage key={`${id}/${fileId}`} conversationId={id} fileId={fileId} />;
}

/**
 * One chat screen instance per conversation: no state (e.g. a half-streamed reply) carries over. An old link to the
 * split artifact panel (`?artifact=`, before #172) goes to the artifact page instead, coming from this conversation.
 */
function ChatRoute() {
  const { id = "" } = useParams();
  const { search } = useLocation();
  const legacy = legacyPanelTarget(search);
  if (legacy)
    return (
      <Navigate to={legacy} replace state={{ from: `/c/${encodeURIComponent(id)}` } satisfies ArtifactFrom} />
    );
  return <ChatPage key={id} />;
}

/** Same-origin single-slash in-app path only (the service worker checks too). */
export function inAppPath(url: unknown): string {
  if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//") || url.includes("\\"))
    return "/";
  try {
    const u = new URL(url, window.location.origin);
    const out = u.pathname + u.search + u.hash;
    return u.origin === window.location.origin && !out.startsWith("//") ? out : "/";
  } catch {
    return "/";
  }
}

/**
 * Fallback for a tapped notification when the service worker could not navigate the open window itself (a window
 * it does not control yet): move there in place. Mounted above the login gate, so it works on the login screen
 * too — the address changes and the page is shown once the user has signed in.
 */
function useNotificationOpen() {
  const navigate = useNavigate();
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { type?: unknown; url?: unknown } | null;
      if (data?.type === "agentlee:open") void navigate(inAppPath(data.url));
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [navigate]);
}
