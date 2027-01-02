import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { RecheckTick, useReadStarts } from "../rounds.js";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useParams } from "react-router";
import {
  MEETING_PRIVACY_NOTICE,
  publicParts,
  type ChangeSettingsRequest,
  type ChatSettings,
  type Conversation,
  Message,
  type ResearchKind,
  type Run,
  type StartRunResponse,
  type UploadedFile,
} from "@agentlee/shared";
import {
  ApiError,
  conversations,
  dictationApi,
  discussion,
  errorCode,
  errorText,
  files as filesApi,
  runs,
  settings as settingsApi,
  MEMORY_PROPOSALS_KEY,
  newKey,
  research,
} from "../api.js";
import {
  AttachButton,
  AttachmentChips,
  kindName,
  useAttachments,
  ZipNotes,
  type Attachment,
} from "../chat/Attachments.js";
import { FileLists, useBigUploads, type ChatSlot } from "../chat/big-upload.js";
import { NewChatTarget } from "../chat/new-chat-target.js";
import {
  ChipChoice,
  chipRead,
  differs,
  noticeText,
  readAgain,
  takeFallbackNotice,
  withoutNotice,
} from "../chat/chip.js";
import { CopyButton } from "../chat/CopyButton.js";
import { handoverOf, SPEECH_NOTE, type Handover, type HandoverState } from "../chat/handover.js";
import { useDropTarget } from "../chat/FileDrop.js";
import { conversationChanged, rereadQuery } from "../chat/reread.js";
import { listBusy, olderStep, type OlderAsk } from "../chat/older-pages.js";
import {
  forgetReadsAfterEnd,
  limitedSignal,
  nextEnding,
  pageSignal,
  settleEnd,
  startSettleLoop,
  type Ending,
} from "../chat/settle.js";
import { SAID, whyNot, type SendFacts } from "../chat/can-send.js";
import { ASKED_AS, askErrorText, discussionOff, topicOff } from "../chat/discussion.js";
import { IDLE, enter, free, type Deferred, type Queued } from "../chat/deferred-send.js";
import { DividerView, FileRef, Parts, RUNTIME_LABEL, textOf } from "../chat/Parts.js";
import { RuntimeChip } from "../chat/RuntimeChip.js";
import { appendSaid, Dictation, DICTATION_KEY } from "../chat/dictation.js";
import { GoingButton, VoiceInput, useDictationAccess, useSendPresses } from "../chat/VoiceInput.js";
import { askedHere, hasCard, MotionPlay, playingAfter, type Playing } from "../chat/motion-play.js";
import { NextSteps } from "../chat/NextSteps.js";
import { NextSteps as NextStepsState } from "../chat/next-steps.js";
import { TalkPanel } from "../chat/TalkPanel.js";
import { Talk } from "../chat/talk.js";
import { ThreadFollow, useStickToBottom } from "../chat/scroll.js";
import { useFirstDisplay } from "../chat/first-display.js";
import { useRunStream, type LiveReply } from "../chat/stream.js";
import { takeAfter, type AfterRun } from "../chat/after-run.js";
import { askedAt, markFilesSent, messageIdOf, sendEntry, settleFromList, showChanged } from "../chat/send.js";
import {
  PreSendError,
  failureOf,
  firstOutcome,
  isGone,
  restorable,
  sentChips,
  pendingOf,
  useOutbox,
  type Outgoing,
} from "../chat/outbox.js";
import { TopBar } from "../Shell.js";
import { useShareWindow } from "../shares/share-window.js";
import { CONVERSATIONS_KEY, ConvMenu } from "../Sidebar.js";
import { ResearchToggle } from "../citations/ResearchToggle.js";
import { ReferencesButton } from "../citations/ReferencesExport.js";
import { MY_ARTIFACTS_KEY } from "../artifacts/viewer.js";
import { markStartedHere, useAutoShow } from "../artifacts/ArtifactCard.js";
import { readOpen, retryUnlessClosed, useClosed } from "../closed.js";
import { FileViewContext } from "../files/context.js";
import { DiagramFixContext, type DiagramFix } from "../chat/diagram-fix.js";
import { MeetingPanel, MeetingStart } from "../meeting/Meeting.js";
import {
  meetingCard,
  MeetingMenuItem,
  MeetingOpen,
  StartHere,
  useNoMeeting,
  useStartHere,
} from "../meeting/MeetingCard.js";
import { holdReload, useHoldReload } from "../outer-login.js";
import { recorder } from "../meeting/recorder.js";

/**
 * Chat screen (#14): streamed replies with markdown, code, math and tool status; stop, regenerate the last
 * reply, edit a message and send again; follows the bottom unless the user scrolls up; connection notices.
 */

/** Errors after which the conversation can carry on with another runtime (FR-11.8; the switch itself is #19). */
const SWITCHABLE = new Set([
  "usage_limit",
  "auth_expired",
  "connection_lost",
  "runtime_disconnected",
  "no_runtime",
]);

/** What the composer's words may be asked as: 깊이 조사, or 토론 (#665). */
const ASK = { research, discussion };

const COMPOSER_INPUT = "composer-input";
/** A result link (`#m-<id>`) loads at most this many older pages looking for its message (review #116). */
const SEARCH_PAGES = 20;
const linkKeyOf = (id: string, hash: string) => `${id}${hash}`;
/** What the chip may offer (#19): allowed runtimes with a passed connection. */
const USABLE_KEY = ["runtimes", "usable"] as const;
const useUsableRuntimes = () => useQuery({ queryKey: USABLE_KEY, queryFn: settingsApi.usableRuntimes });
const NO_FILES: readonly UploadedFile[] = [];
/** A new chat's first send stopped (#376 review 3, spec ⑥): what it would go to changed while it was checked. */
export const TARGET_CHANGED_TEXT = "그사이 대화가 바뀌었어요. 확인하고 다시 보내 주세요.";
/** …or what the composer holds changed while it was checked. */
export const TARGET_EDITED_TEXT = "확인하는 동안 입력이 바뀌어 보내지 않았어요. 다시 보내 주세요.";
/** Enter while a new chat's target is read: nothing is sent yet. */
export const TARGET_READING_TEXT = "이어 쓸 대화를 확인하는 중이에요. 확인되면 보낼 수 있어요.";
const time = new Intl.DateTimeFormat("ko-KR", { hour: "numeric", minute: "2-digit" });
const dotClass = (r: string | null) => (r === "codex" ? "codex" : r === "claude-code" ? "claude" : "none");

const TALK_PAUSED = "화면을 떠나서 멈췄어요. 말한 것은 보내지 않았어요.";
const CHECK_FILES_TEXT = "첨부 파일을 확인하지 못했어요. '입력창으로'를 눌러 다시 확인해 주세요.";
const FULL_TEXT = "보내지 못한 메시지가 너무 많아요. 위의 메시지를 먼저 정리해 주세요.";

function useOnline() {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

const onVisibility = (fn: () => void) => {
  document.addEventListener("visibilitychange", fn);
  return () => document.removeEventListener("visibilitychange", fn);
};

export function ChatPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  // Read again every minute while visible (review #116): a schedule result arriving in the open conversation is
  // noticed here, whatever the sidebar shows (a search, another page).
  // Every request of the conversation's and its messages' reads (retries too) starts a check of its finance charts
  // and tables (#306 replan RX1).
  const readStarts = useReadStarts();
  const [openShare, shareWindow] = useShareWindow();
  const conv = useQuery({
    queryKey: ["conversation", id],
    queryFn: () => {
      readStarts.bump();
      const rest = ["messages", "active-run", "files"].map((of) => [of, id]);
      return readOpen(qc, ["conversation", id], id, () => conversations.get(id), rest);
    },
    retry: retryUnlessClosed,
    refetchInterval: 60_000,
  });
  // Newest page first; "이전 메시지 보기" loads older pages (shown above).
  const messages = useInfiniteQuery({
    queryKey: ["messages", id],
    // The signal reaches the request: when the screen goes, a read still on its way is cancelled with it. Pages read by
    // the settle loop also get a time limit each (a hung request fails, the loop tries again); others wait.
    queryFn: async ({ pageParam, signal }) => {
      readStarts.bump();
      const page = pageSignal(qc, id, signal);
      try {
        return await conversations.messages(id, pageParam, page.signal);
      } finally {
        page.done();
      }
    },
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
  const list = messages.data ? [...messages.data.pages].reverse().flatMap((p) => p.items) : undefined;
  // The run this tab just started here (review #116; kept by the account's outbox, #308 — a send goes on without this
  // screen): an answer to an `active-run` request sent before it (a background refetch still in flight, `null`) never
  // replaces it — the stream would close and the reply never come.
  const outbox = useOutbox();
  // A reply whose end is being settled (#103): every sign of an end marks it, one settle loop handles them all (see
  // chat/settle.ts). Keyed by run (`nextEnding`): a sign about a run no longer followed is ignored; one about the
  // run followed now replaces an older attempt; signs of the same end are one.
  const [ending, setEnding] = useState<Ending | null>(null);
  const beginEnding = useCallback(
    (e: Ending) => {
      const followed = qc.getQueryData<Run | null>(["active-run", e.conversationId]) ?? null;
      setEnding((cur) => nextEnding(cur, e, followed?.endedAt === null ? followed.id : null));
    },
    [qc],
  );
  const { state: navState, pathname, search: query, hash: navHash } = useLocation();
  // Opened with an artifact page's request (#478 C3): what was known of a run here may be from before another screen started
  // one — read again now, and until that answer an Enter is taken as while a reply is written.
  const [runUnread, setRunUnread] = useState(() => !!handoverOf(navState)?.ask);
  const active = useQuery({
    queryKey: ["active-run", id],
    refetchOnMount: runUnread ? "always" : true,
    queryFn: async ({ signal }) => {
      const asked = Date.now();
      // That read is given up when it is never answered (the next Enter reads again); any other waits as long as it takes.
      const limited = runUnread ? limitedSignal(signal) : { signal, done: () => {} };
      const r = await conversations.activeRun(id, limited.signal).finally(limited.done);
      const cached = qc.getQueryData<Run | null>(["active-run", id]) ?? null;
      const mine = outbox.startedIn(id);
      if (mine && mine.at >= asked && r?.id !== mine.runId) return cached;
      // The run followed live is over (or another took its place): it is let go only once its end is settled — a
      // messages read after the end shows the reply final — never on this answer alone.
      if (cached && cached.endedAt === null && !(r && r.id === cached.id && r.endedAt === null)) {
        // Runs whose end this tab has seen (#308): a late send answer never follows one again.
        outbox.ended.add(cached.id);
        beginEnding({ conversationId: id, messageId: cached.assistantMessageId, runId: cached.id });
        return cached;
      }
      return r;
    },
  });
  const usable = useUsableRuntimes();
  // Runs that ended while the user was on an artifact page they moved to (#172) left their notices there; taken
  // once (the store forgets them) — this screen keeps them from here on.
  const [after, setAfter] = useState<Record<string, AfterRun>>(() => takeAfter(id));
  const [actionError, setActionError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const online = useOnline();

  /** What a run may have changed besides its messages and its state. */
  const refreshAround = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ["conversation", id] }),
      qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY }),
      // A run may have made a new version of an artifact (#28): the cards and its page show it.
      qc.invalidateQueries({ queryKey: ["artifact"] }),
      qc.invalidateQueries({ queryKey: MY_ARTIFACTS_KEY }),
    ]);
  /** The run whose stream closed (with or without `done`): if it turns out to be still going, it is followed again. */
  const closedRun = useRef<string | null>(null);
  const { live, reconnect } = useRunStream(
    active.data,
    (last) => {
      if (last.notices.length || last.error)
        setAfter((a) => ({
          ...a,
          [last.messageId]: { notices: last.notices, ...(last.error ? { error: last.error } : {}) },
        }));
      closedRun.current = last.runId;
      outbox.ended.add(last.runId);
      beginEnding({ conversationId: id, messageId: last.messageId, runId: last.runId });
    },
    () => void qc.invalidateQueries({ queryKey: ["active-run", id] }),
  );
  // (A run found: known once it is followed — the composer is busy from then on.)
  if (runUnread && active.isFetchedAfterMount && active.isSuccess && (active.data?.endedAt !== null || live))
    setRunUnread(false);
  const readRun = () => {
    if (!active.isFetching) void active.refetch();
  };
  // 이어서 할 일 (#668): after an answer whose run the server said was going while this screen was there (an answer kept
  // from before, older than the cache's 5 s, says nothing).
  const [nextSteps] = useState(
    () => new NextStepsState((m, signal) => conversations.nextSteps(id, m, signal)),
  );
  const next = useSyncExternalStore(nextSteps.subscribe, nextSteps.snapshot);
  useEffect(() => () => nextSteps.close(), [nextSteps]);
  const going = active.data?.endedAt === null && !active.isStale ? active.data.id : null;
  useEffect(() => {
    if (going && !outbox.ended.has(going)) nextSteps.saw(going);
  }, [going, outbox, nextSteps]);
  // Moving pictures (#758): the one whose frame is up, and the answers asked for here, whose last one may play by itself.
  const [playing, setPlaying] = useState<Playing | null>(null);
  const [askedFor] = useState(() => {
    const h = handoverOf(navState);
    return askedHere(outbox, id, !!h && !h.ask);
  });
  // No run in progress, yet the latest reply reads as unfinished: opened as its run ended (the messages read before
  // the end, the run after it), or a reply sent from another tab — settled like any end (#103 review).
  const lastAssistant = list?.findLast((m) => m.role === "assistant");
  // The last question or answer: only an answer to the last question is made again. A changed question stands last until
  // the list is read again (#570) — the server refuses to make the answer before it again (#600).
  const lastSaid = list?.findLast((m) => m.role !== "system");
  const noRun = active.isSuccess && !active.isFetching && (!active.data || active.data.endedAt !== null);
  const unfinished = lastAssistant?.status === "pending" || lastAssistant?.status === "streaming";
  const unfinishedId = noRun && unfinished ? lastAssistant.id : null;
  // Recorded once (while rendering, as derived state): its attempt then runs to its end — a status that changes
  // meanwhile (the read after it) never cancels the attempt that found a run (another tab's) before applying it.
  const [seenUnfinished, setSeenUnfinished] = useState<string | null>(null);
  const unfinishedKey = unfinishedId ? `${id}\n${unfinishedId}` : null;
  // (Only while nothing else settles here: that end, once settled, lets this be seen afresh.)
  if (unfinishedKey && unfinishedKey !== seenUnfinished && ending?.conversationId !== id) {
    setSeenUnfinished(unfinishedKey);
    beginEnding({ conversationId: id, messageId: unfinishedId!, runId: null });
  }

  // The settle loop (`startSettleLoop`): a try now, then again after 2 s, doubling up to 30 s while it stays unsettled (a
  // server that keeps a reply unfinished with no run is not asked every 2 s forever); one at a time; stopped when the
  // conversation is left.
  const around = useEffectEvent(() => refreshAround());
  const followAgain = useEffectEvent(() => reconnect());
  /** Settled: the newest page was read after the end (`settleEnd`), drawn yet or not. */
  const answerEnded = useEffectEvent((e: Ending) => {
    const newest = qc.getQueryData<typeof messages.data>(["messages", id])?.pages[0]?.items;
    setPlaying(
      playingAfter({
        asked: askedFor,
        runId: e.runId,
        message: newest?.find((m) => m.id === e.messageId),
        open: playing,
        still: document.hidden || !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
      }),
    );
    if (e.runId !== null)
      nextSteps.ended(
        e.runId,
        e.messageId,
        newest?.findLast((m) => m.role !== "system"),
      );
  });
  const marked = ending?.conversationId === id ? ending : null;
  // What is being settled, as plain values (the loop restarts only for another reply or run).
  const settleMessage = marked ? marked.messageId : null;
  const settleRun = marked ? marked.runId : null;
  /** The running loop's run and its poke (a stop answered with that run ended: check now, not after the backoff). */
  const pokeSettle = useRef<{ runId: string | null; poke: () => void } | null>(null);
  useEffect(() => {
    if (!settleMessage) return;
    const settling: Ending = { conversationId: id, messageId: settleMessage, runId: settleRun };
    const ac = new AbortController();
    const loop = startSettleLoop(
      () =>
        settleEnd({
          qc,
          ending: settling,
          signal: ac.signal,
          readActiveRun: conversations.activeRun,
          around,
        }),
      (r) => {
        if (r === "running" && settling.runId !== null && closedRun.current === settling.runId) followAgain();
        if (r === "final") answerEnded(settling);
        setEnding((e) =>
          e && e.conversationId === id && e.messageId === settleMessage && e.runId === settleRun ? null : e,
        );
      },
    );
    pokeSettle.current = { runId: settleRun, poke: loop.poke };
    return () => {
      ac.abort();
      loop.stop();
      pokeSettle.current = null;
    };
  }, [id, settleMessage, settleRun, qc]);
  useEffect(() => () => forgetReadsAfterEnd(qc, id), [qc, id]);
  // A new artifact of a run started here is shown on its page by itself (#28, FR-6.1, #172).
  useAutoShow(live, id);
  // A moving picture's frame is up no more: a newer version came and the answer under way is over, or its card went with
  // its answer (changed, made again).
  const underWay = active.data?.endedAt === null || ending !== null;
  const gone = (p: Playing) =>
    !!list && !list.some((m) => hasCard(p, m.parts)) && !(live && hasCard(p, live.parts));
  if (playing && ((playing.over && !underWay) || gone(playing))) setPlaying(null);
  const pictures = useMemo(() => ({ playing, play: setPlaying }), [playing]);
  // Gave up on the stream: keep looking at the run now and then — once it has ended, the saved reply shows.
  const lost = !!live?.lost;
  // #308: the owner's sends show at once, as "보내는 중", until the list has them (chat/outbox.ts). One on its way (not
  // answered, not in the list yet) keeps the conversation busy like a run.
  const outgoing = useSyncExternalStore(outbox.subscribe, outbox.snapshot);
  const sendingHere = outgoing.some((e) => e.target === id && e.state === "sending" && !e.confirmed);
  // A lost stream does not keep the conversation busy: edit, regenerate and send are available again.
  const busy = (!!live && !lost) || starting || sendingHere;
  // Free to be shown what to do next (#668): nothing in the composer, nothing on its way, the window in sight.
  const sayable = useSyncExternalStore(outbox.subscribe, () => !!outbox.composerOf(id)?.say);
  const free = !busy && sayable;
  const inSight = useSyncExternalStore(onVisibility, () => !document.hidden);
  const lastId = lastSaid?.id;
  // (`!!`: React Compiler's lint takes what an array's method answers for something the store may change.)
  const saidNext = !!sendingHere || (!!live && live.messageId !== lastId);
  useEffect(() => {
    nextSteps.look({ last: lastId, said: saidNext, free: free && inSight });
  }, [nextSteps, next, lastId, saidNext, free, inSight]);
  // The list shows an answer being made, its run not followed yet (#655): the talking panel waits for it. One over by
  // then is settled as above (the list read again); neither read failing, nor a stream given up on, keeps it waiting.
  const answering = unfinished && !live && !active.isError && !messages.isError;
  // 🔬 asked here (#344): like a send, it shows the list at once (#358).
  const [researchAsked, setResearchAsked] = useState(false);
  // The list as shown (#358): on a page whose Markdown renderer has not come yet, the first display waits for it (at
  // most 2 s) — unless this conversation's own message is on its way (a bubble now: sending, answered, unconfirmed —
  // the new chat's too), or an edit or 🔬 started here. The reads, the settling and a result link's search use `list`.
  const shown = useFirstDisplay(
    list,
    pendingOf(outgoing, (e) => e.target === id, undefined).length > 0 || starting || researchAsked,
  )
    ? list
    : undefined;
  // The reply has its `done` but the run is not read as ended yet (#141): an Enter now is sent once it is.
  const finishing = !!live && !lost && live.status !== undefined;
  // A lost stream: the run is looked at now and then — an answer that it is over settles it like any end.
  const recheck = useEffectEvent(() => void qc.invalidateQueries({ queryKey: ["active-run", id] }));
  useEffect(() => {
    if (!lost) return;
    const t = setInterval(recheck, 5000);
    return () => clearInterval(t);
  }, [lost]);

  // Following the bottom (#279): a send moves there (`toBottom` — at once for the composer's sends, once the server
  // took it for an edit, a regenerate or a diagram fix); a result link moves away on purpose (`release`).
  const { scroller, content, away, toBottom, release } = useStickToBottom();

  /** send / edit / regenerate: the response names the run that writes the reply. */
  const start = useCallback(
    async (call: () => Promise<StartRunResponse>) => {
      setStarting(true);
      setActionError(null);
      try {
        const r = await call();
        markStartedHere(r.run.id);
        askedFor.started(r.run.id);
        outbox.markStarted(id, r.run.id);
        // An `active-run` read still in flight would answer from before this run: cancelled first.
        await qc.cancelQueries({ queryKey: ["active-run", id] });
        qc.setQueryData(["active-run", id], r.run);
        await rereadQuery(qc, ["messages", id]);
        // An edit or a regenerate may take a card's source out of the history (spec §10.3).
        void qc.invalidateQueries({ queryKey: MEMORY_PROPOSALS_KEY });
        toBottom();
      } finally {
        setStarting(false);
      }
    },
    [id, qc, toBottom, outbox, askedFor],
  );
  // The new chat moved here as soon as this conversation was made (#308): what its composer held comes along, once —
  // taken out of the history entry at once (going back or reloading never brings it again).
  const navigate = useNavigate();
  // Taken once, by the first composer: a composer mounted again later (the conversation read again) starts empty.
  const [handedOver, setHandedOver] = useState(() => handoverOf(navState));
  useEffect(() => {
    if (handoverOf(navState))
      void navigate({ pathname, search: query, hash: navHash }, { replace: true, state: null });
    // Only the first render's state counts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const tookHandover = useCallback(() => setHandedOver(undefined), []);
  // Deleted (its read answers 404): what was sent to it is the new chat's to take care of (#308).
  // Only the server's own answer says so (a proxy's 404 page is not a deleted conversation).
  const closed = useClosed(conv);
  const missing = isGone(closed);
  useEffect(() => {
    if (missing) outbox.targetGone(id);
  }, [missing, id, outbox]);
  // Not readable by this account (403: a share turned off): what it held for it never goes — to the tray (#308).
  useEffect(() => {
    if (closed && !missing) outbox.refuseHeld(id, errorText(closed), "forbidden");
  }, [closed, missing, id, outbox]);
  // Its thread is on screen: its unknown messages show there (not in the tray).
  const showing = !closed;
  useEffect(() => {
    if (!showing) return;
    outbox.view(id, true);
    return () => outbox.view(id, false);
  }, [showing, id, outbox]);
  /** A reader of a shared conversation, or before ownership is known: sent as before (the text stays until it is). */
  const send = (text: string, fileIds: string[]) =>
    start(() => conversations.send(id, text, {}, fileIds, undefined, outbox.account)).then(() =>
      qc.invalidateQueries({ queryKey: ["files", id] }),
    );
  // Bubbles for what the shown list does not have yet (#358: while it waits, every one of this conversation's).
  const pending = pendingOf(outgoing, (e) => e.target === id, shown);
  // One the server took comes after every answer shown (#600). One not known to have arrived does not count: it may
  // stay under later answers, and the server refuses to cut it off.
  const saidSince = pending.some((e) => e.confirmed);
  const listData = messages.data;
  // The list as read: the entries it shows are done (their files count as sent; a run shown first is read again).
  useEffect(() => {
    if (listData)
      settleFromList(
        qc,
        outbox,
        id,
        listData.pages.flatMap((p) => p.items),
      );
  }, [listData, outgoing, id, outbox, qc]);
  // Answered while this screen was not shown: the list read now decides (another tab may have replaced it).
  useEffect(() => {
    const answered = outbox.snapshot().filter((e) => e.target === id && e.confirmed);
    if (!answered.length) return;
    void rereadQuery(qc, ["messages", id]).then(() => {
      if (qc.getQueryState(["messages", id])?.status !== "success") return;
      for (const e of answered) outbox.dropConfirmed(e.key);
    });
  }, [id, qc, outbox]);
  /** Sends an entry of the outbox (the composer's Enter, or "다시 보내기" once it is `unknown`) — chat/send.ts. */
  const go = useCallback(
    (key: string) => {
      toBottom();
      setActionError(null);
      askedFor.sent(key);
      return sendEntry(qc, outbox, key);
    },
    [outbox, qc, toBottom, askedFor],
  );
  // Held before the owner was known (#308, kept in the account's outbox — it outlives a composer the read's failure
  // took away): sent once the owner is known; a reader of a shared conversation cannot send (refused, given back).
  const heldHere = outgoing.flatMap((e) => (e.target === id && e.state === "held" ? [e.key] : [])).join(",");
  const owner = conv.data ? conv.data.owned === true : null;
  // Not this account's to write (a shared reader): its refusals without a reason say why — a held one cancelled
  // before the owner was known too; this page's composer cannot take them, so the tray shows them (r12).
  useEffect(() => {
    if (owner === false) outbox.markForbidden(id, errorText(new ApiError(403, "forbidden")));
  }, [owner, outbox, id, outgoing]);
  useEffect(() => {
    if (owner === null || !heldHere) return;
    const t = setTimeout(() => {
      for (const key of heldHere.split(",")) {
        // Still held right now (taken into a composer meanwhile: that composer sends it, not this).
        if (outbox.get(key)?.state !== "held") continue;
        if (owner) void go(key);
        // A reader of a shared conversation cannot send here: never sent — to the tray, with the reason.
        else outbox.refuseHeld(id, errorText(new ApiError(403, "forbidden")), "forbidden");
      }
    }, 0);
    return () => clearTimeout(t);
  }, [owner, heldHere, go, outbox, id]);
  // "다이어그램 고치기" (#182): the fix request goes as a new message of this conversation, like the composer's
  // send — only while no run is in progress.
  const fixDiagram = useMemo<DiagramFix>(
    () => ({
      send: busy
        ? null
        : (text: string) =>
            void start(() => conversations.send(id, text, {}, [])).catch((e: unknown) =>
              setActionError(errorText(e)),
            ),
    }),
    [busy, id, start],
  );
  // 🔬 깊이 조사 (#211): the question becomes a user message and the plan card; the job runs on the server.
  // #344: the card its answer names moves the thread to the bottom once it is drawn (as a regenerate's answer does) —
  // never a question refused or unanswered (its error shows in the composer, the thread stays where it is).
  const cardDue = useRef<string | null>(null);
  const startResearch = useCallback(
    async (text: string, fileIds: string[], _as?: SendAs, kind?: ResearchKind) => {
      setResearchAsked(true);
      const r = await ASK[kind ?? "research"].start(id, text, fileIds);
      // Its files went with the question (#376 U3): sent in the account's list — an older read never brings them back.
      const asked = messageIdOf(r.message);
      if (asked) markFilesSent(qc, id, fileIds, asked);
      const card = Message.safeParse(r.assistant);
      const due = card.success ? card.data.id : null;
      if (due) cardDue.current = due;
      // Its files are read again on their own: the move waits for the list's read only.
      const files = qc.invalidateQueries({ queryKey: ["files", id] });
      // A read sent from now on (a first read still on its way would not have the card, reread.ts).
      await rereadQuery(qc, ["messages", id]);
      // That read did not bring this card (it failed): no move when some later read does, long after.
      const read = qc.getQueryData<{ pages: { items: { id: string }[] }[] }>(["messages", id]);
      if (due && cardDue.current === due && !read?.pages.some((pg) => pg.items.some((m) => m.id === due)))
        cardDue.current = null;
      await files;
    },
    [id, qc],
  );
  // In the commit that draws the card: the thread goes to its end before the frame is painted, once.
  useLayoutEffect(() => {
    const card = cardDue.current;
    if (!card || !shown?.some((m) => m.id === card)) return;
    cardDue.current = null;
    toBottom();
  });
  // How many files the conversation already has (the 20-per-conversation limit counts sent ones too) — the account's
  // read (#376 U3 I3-4: numbered with every other read and change of it; the newest list is what lands).
  const big = useBigUploads();
  const fileList = useQuery({
    queryKey: ["files", id],
    queryFn: ({ signal }) => (big ? big.lists.read(id, signal, filesApi.list) : filesApi.list(id, signal)),
  });
  const conversationId = useCallback(async () => id, [id]);
  // What this screen shows of the conversation, to its end (#606): of the list as drawn, never one read but not drawn yet
  // (the button pressed is that drawing's).
  const lastSeq = shown?.at(-1)?.seq;
  // Stable callbacks: messages are memoised and must not re-render on every streamed frame.
  /** Done once the server took it; the list is read again on its own. */
  const edit = useCallback(
    (messageId: string, text: string) =>
      new Promise<void>((taken, refused) => {
        const call = async () => {
          if (lastSeq === undefined) throw new ApiError(409, "unseen_message");
          const r = await conversations.edit(id, messageId, text, lastSeq);
          showChanged(qc, id, messageId, r);
          taken();
          return r;
        };
        start(call).catch(refused);
      }),
    [id, qc, start, lastSeq],
  );
  const regenerate = useCallback(
    (messageId: string) =>
      void start(() => conversations.regenerate(id, messageId)).catch((e: unknown) =>
        setActionError(errorText(e)),
      ),
    [id, start],
  );
  const stop = live
    ? () =>
        void runs
          .interrupt(live.runId)
          // Ended already: settled like any end (with the `done` that may be on its way, the same end); still
          // going: its stream's `done` ends it.
          .then((run) => {
            if (run.endedAt === null) return;
            // Its end already applied (the run let go): a late answer starts nothing.
            if (qc.getQueryData<Run | null>(["active-run", id])?.id !== run.id) return;
            outbox.ended.add(run.id);
            beginEnding({ conversationId: id, messageId: run.assistantMessageId, runId: run.id });
            // The same end already settling (its loop waiting out a backoff): checked now.
            if (pokeSettle.current?.runId === run.id) pokeSettle.current.poke();
          })
          .catch((e: unknown) => setActionError(errorText(e)))
    : undefined;

  // The conversation's own re-reads (#306 replan RX1): every start of a read of it or of its messages (every 60 s, on
  // focus, as answers arrive) starts a new check of its finance charts and tables; while such a read is paused
  // (offline) nothing they read before shows.
  const recheckStarts = readStarts.count;
  const recheckHold = conv.fetchStatus === "paused" || messages.fetchStatus === "paused";
  const recheckTick = useMemo(
    () => ({ tick: recheckStarts, hold: recheckHold }),
    [recheckStarts, recheckHold],
  );
  const chatSettings = conv.data?.settings ?? null;
  // "기본값을 쓸 수 없어 ○○로 시작했어요" — once (FR-12.6): the server hands it to exactly one caller (another tab, a
  // reload or a failed request never shows it twice); only that page shows it, while the conversation is open.
  const [notice, setNotice] = useState<{ id: string; text: string } | null>(null);
  const asked = useRef<string | null>(null);
  const pendingNotice = !!conv.data?.fallbackNotice;
  useEffect(() => {
    if (!pendingNotice || asked.current === id || usable.isPending) return;
    asked.current = id;
    void takeFallbackNotice(() => conversations.consumeFallbackNotice(id)).then((n) => {
      // Only the notice field: a full conversation from this response could undo a newer chip change.
      qc.setQueryData<Conversation>(["conversation", id], (c) => (c ? withoutNotice(c) : c));
      if (n) setNotice({ id, text: noticeText(n, usable.data) });
    });
  }, [pendingNotice, id, qc, usable.data, usable.isPending]);
  // A notification's link to the result message (`#m-<id>`, FR-8.4): older pages are loaded until it is there (a
  // result followed by many turns), then it is scrolled to — once per link. The search stops at a failed page (500,
  // 403 after a revoked share…) or after SEARCH_PAGES pages, and offers "다시 시도" (review #116).
  const { hash, key: pressed } = useLocation();
  const target = hash.startsWith("#m-") ? hash.slice(3) : null;
  const found = !!target && !!list?.some((m) => m.id === target);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = messages;
  /** Whether the messages are being read right now — the query's own state (a paused, offline read counts too). */
  const messagesLoading = useCallback(() => listBusy(qc, ["messages", id]), [qc, id]);
  // "이전 메시지 보기" while the list is being read: the click waits and goes once it is idle, and is kept until its page
  // has arrived (chat/older-pages.ts; done by the effect after the schedule-result read below).
  const olderAsked = useRef<OlderAsk | null>(null);
  const pageCount = messages.data?.pages.length ?? 0;
  const loadOlder = () => {
    if (messagesLoading()) olderAsked.current = { conversationId: id, pages: pageCount };
    else void fetchNextPage();
  };
  const scrolledTo = useRef<string | null>(null);
  const search = useRef<{ key: string; pages: number }>({ key: "", pages: 0 });
  const [searchStopped, setSearchStopped] = useState<string | null>(null);
  // The link whose message was found once (review #116) — kept apart from whether it is in the list now (a regenerate,
  // an edit or later pages may take it out): a found link never searches again nor holds back later results.
  const [foundLink, setFoundLink] = useState<string | null>(null);
  // Every link transition — another hash, the hash removed, the same hash again (later, or pressed again: #724's
  // 회의로 가기) — is a new link: its found, scrolled and stopped states start over (they are all keyed on this). Within
  // one stay of a hash they persist across list refreshes (review #116).
  const [linkGen, setLinkGen] = useState({ id, hash, pressed, n: 0 });
  if (linkGen.id !== id || linkGen.hash !== hash || (hash && linkGen.pressed !== pressed))
    setLinkGen({ id, hash, pressed, n: linkGen.n + 1 });
  const linkKey = `${linkKeyOf(id, hash)}@${linkGen.n}`;
  if (found && foundLink !== linkKey) setFoundLink(linkKey);
  const foundOnce = foundLink === linkKey;
  /** "다시 시도" asked for this link: its next page is fetched once the list is not being read (counted then). */
  const searchRetry = useRef<string | null>(null);
  useEffect(() => {
    if (search.current.key !== linkKey) search.current = { key: linkKey, pages: 0 };
    if (!target || !list || scrolledTo.current === linkKey) return;
    if (!found) {
      if (foundOnce) return;
      // Not while the list is being read (a read after a reply's end): an older page would cut it short; resumed after
      // (this effect runs again when the read ends). Checked on the query itself, as it is now.
      if (isFetching || messagesLoading()) return;
      if (searchRetry.current === linkKey) {
        searchRetry.current = null;
        search.current.pages = 1;
        void fetchNextPage();
        return;
      }
      if (searchStopped === linkKey) return;
      // Not there at all (deleted, another version), a failed page, or the cap: stop and say so.
      if (!hasNextPage || isFetchNextPageError || search.current.pages >= SEARCH_PAGES)
        return setSearchStopped(linkKey);
      search.current.pages++;
      void fetchNextPage();
      return;
    }
    const el = document.getElementById(`m-${target}`);
    if (!el) return;
    scrolledTo.current = linkKey;
    // Moved there on purpose: the thread stops following, so new content never pulls it back down — and a thread drawn
    // again (the conversation read again after its read failed) comes back here, until the user moves or sends (#279).
    const goThere = () => {
      const m = document.getElementById(`m-${target}`);
      m?.scrollIntoView({ block: "start" });
      return !!m;
    };
    release(goThere);
    goThere();
  }, [
    target,
    found,
    list,
    hasNextPage,
    isFetching,
    isFetchNextPageError,
    fetchNextPage,
    linkKey,
    searchStopped,
    foundOnce,
    messagesLoading,
    release,
  ]);
  const retrySearch = () => {
    // The page is asked for (and counted) by the search effect, once the list is not being read.
    search.current = { key: linkKey, pages: 0 };
    searchRetry.current = linkKey;
    setSearchStopped(null);
  };
  // A schedule's result (#56, FR-8.3): when the conversation says there is one that is not shown yet, the view is read
  // again; "새 결과" goes only once that very message has loaded without error (and, for a link, was found).
  const newResult = !!conv.data?.newResult;
  const resultId = newResult ? (conv.data?.newResultMessageId ?? null) : null;
  const settled = messages.isSuccess && !messages.isFetching && !!list;
  const resultLoaded = settled && (resultId === null || !!list?.some((m) => m.id === resultId));
  // …and drawn (#358): the thread on screen — not the "can't open" view of a failed read of the conversation — with the
  // result in its shown list. While the first display waits it is not seen: leaving then keeps "새 결과".
  const resultShown =
    resultLoaded && !closed && !!shown && (resultId === null || shown.some((m) => m.id === resultId));
  const linkOk = !target || found || foundOnce;
  // The link's own search (searching / found / stopped; the hash stays after it is found): only while it is
  // searching, or stopped on this very result, does it stand in for the refresh below — a found link, or a newer
  // result, is refreshed like any view (review #116).
  const linkSearching = !!target && !found && !foundOnce && searchStopped !== linkKey;
  const linkHolds = linkSearching || (searchStopped === linkKey && resultId === target);
  const reread = useRef(0);
  useEffect(() => {
    // Not while a result link looks for its message itself (it loads the pages, and stops on a failure), nor while
    // the list is being read (a page on its way would be cancelled).
    if (!newResult || resultLoaded || linkHolds || messages.isFetching || messagesLoading()) return;
    if (reread.current === conv.dataUpdatedAt) return;
    reread.current = conv.dataUpdatedAt;
    void qc.invalidateQueries({ queryKey: ["messages", id] });
    void qc.invalidateQueries({ queryKey: ["active-run", id] });
  }, [newResult, resultLoaded, linkHolds, messages.isFetching, messagesLoading, conv.dataUpdatedAt, id, qc]);
  // The waiting older-page click — after the effect above (a schedule result's read it starts goes first: the list is
  // then busy), after every render (the read's end re-renders, whenever it came); kept until its page arrived.
  useEffect(() => {
    const step = olderStep(olderAsked.current, {
      conversationId: id,
      pages: pageCount,
      hasNextPage: !!hasNextPage,
      errors: qc.getQueryState(["messages", id])?.errorUpdateCount ?? 0,
      nextPageFailed: isFetchNextPageError,
      busy: isFetching || messagesLoading(),
    });
    if (step === "done" || step === "none") olderAsked.current = null;
    else if (step === "fetch") {
      olderAsked.current = {
        ...olderAsked.current!,
        errorsAtStart: qc.getQueryState(["messages", id])?.errorUpdateCount ?? 0,
      };
      void fetchNextPage();
    }
  });
  useEffect(() => {
    if (!newResult || !resultShown || !linkOk) return;
    void conversations
      .resultSeen(id, resultId ?? undefined)
      .then((c) => {
        qc.setQueryData<Conversation>(["conversation", id], (old) =>
          old ? { ...old, newResult: c.newResult, newResultMessageId: c.newResultMessageId ?? null } : old,
        );
        return qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      })
      .catch(() => {});
  }, [newResult, resultShown, linkOk, resultId, id, qc]);
  /** #724: the panel that starts a meeting here, in the composer's place. */
  const [startsMeeting, setStartsMeeting] = useState(false);
  /** …why it cannot be opened now, as the composer says (`useNoMeeting`): for the menu. */
  const [noMeeting, setNoMeeting] = useState<string | null>(null);
  const changeSettings = async (change: ChangeSettingsRequest) => {
    await conversationChanged(qc, await conversations.changeSettings(id, change, outbox.account), [
      "settings",
    ]);
    setNotice(null);
  };

  // Only the app's own "gone" or "not yours" takes the screen away: any other failure, a first read's too, leaves it
  // with what is typed there (#499), and says so.
  if (closed) return <Missing error={closed} />;
  // 회의록 모드 (#273 stage ③): the owner's meeting conversation has the meeting beside it (its bar, level and live
  // transcript) — questions are asked in the composer while it records.
  const meeting = conv.data?.kind === "meeting" && conv.data.owned === true;
  // #724: its card among the messages, in its message's place; one without a card keeps its panel beside.
  const cardId = meeting ? conv.data?.meetingCardId : undefined;
  // (Its place is the conversation's word, not looked for in the list: that may be late, or not reach back to it.)
  // Not known yet, or not read at all: nothing is offered to be changed. Once known, it stays so while read again.
  const cardSeq = conv.data ? (conv.data.meetingCardSeq ?? 0) : Infinity;
  const chat = (
    <>
      <div className="thread" data-testid="thread" ref={scroller}>
        {/* A jump inside an answer (to an uncited paragraph) stops the following there (#279). */}
        <ThreadFollow.Provider value={release}>
          {/* File citations and file chips open this conversation's file viewer (#24). */}
          <FileViewContext.Provider value={id}>
            <DiagramFixContext.Provider value={fixDiagram}>
              <div className="col" ref={content}>
                {conv.data?.kind === "fork" && (
                  <p className="notice info small" data-testid="fork-notice">
                    가족이 공유한 내용을 복사한 내 대화예요. 여기서 이어가도 원래 대화는 바뀌지 않아요.
                  </p>
                )}
                {messages.hasNextPage && shown && (
                  <button
                    type="button"
                    className="ghost small older"
                    disabled={messages.isFetchingNextPage}
                    onClick={loadOlder}
                  >
                    {messages.isFetchingNextPage ? "불러오는 중…" : "이전 메시지 보기"}
                  </button>
                )}
                {messages.isError && (
                  <div className="notice err" role="alert">
                    메시지를 불러오지 못했어요. {errorText(messages.error)}{" "}
                    <button type="button" className="small" onClick={() => void messages.refetch()}>
                      다시 시도
                    </button>
                  </div>
                )}
                {shown?.map((m) =>
                  m.id === cardId ? (
                    meetingCard(m.id, id)
                  ) : m.role === "user" ? (
                    <UserMessage
                      key={m.id}
                      m={m}
                      // What stands before the meeting's card is not changed: the card would go with it.
                      canEdit={!busy && m.seq > cardSeq}
                      onEdit={edit}
                      lastSeq={lastSeq}
                    />
                  ) : m.role === "system" ? (
                    <SystemMessage key={m.id} m={m} />
                  ) : m.role === "assistant" ? (
                    <AssistantMessage
                      key={m.id}
                      m={m}
                      live={live && m.id === live.messageId ? live : null}
                      after={after[m.id]}
                      // A 깊이 조사 card (#211) is not an answer to regenerate.
                      canRegenerate={
                        !busy &&
                        !saidSince &&
                        m.id === lastSaid?.id &&
                        !m.parts.some((p) => p.type === "research")
                      }
                      onRegenerate={regenerate}
                      onReconnect={reconnect}
                      onStop={stop}
                    />
                  ) : null,
                )}
                {pending.map((e) => (
                  <PendingMessage
                    key={e.key}
                    e={e}
                    canRetry={!busy}
                    onRetry={() => {
                      if (!outbox.locked) void go(e.key);
                    }}
                  />
                ))}
              </div>
            </DiagramFixContext.Provider>
          </FileViewContext.Provider>
        </ThreadFollow.Provider>
        {next.phase === "shown" && free && shown && (
          <NextSteps
            key={next.messageId}
            items={next.items}
            // They go once the outbox has it (`look`): kept out, they stay, the composer saying why.
            onPress={(text) => {
              if (outbox.composerOf(id)?.say?.(text))
                conversations.nextUsed(id, next.messageId).catch(() => {});
            }}
          />
        )}
      </div>
      {away && (
        <div className="jump">
          <button type="button" className="small" onClick={toBottom}>
            ↓ 맨 아래로
          </button>
        </div>
      )}
      {!online && (
        <div className="notice warn banner" role="status">
          오프라인이에요 — 다시 연결되면 이어서 받아와요.
        </div>
      )}
      {conv.isError && (
        <div className="notice warn banner" role="status" data-testid="read-failed">
          {conv.data ? "최신 내용을 읽지 못했어요." : `대화를 열 수 없어요. ${errorText(conv.error)}`}
        </div>
      )}
      {searchStopped === linkKey && !found && (
        <div className="notice warn banner" role="alert" data-testid="link-search-stopped">
          결과 메시지를 찾지 못했어요.{" "}
          <button type="button" className="small" onClick={retrySearch}>
            다시 시도
          </button>
        </div>
      )}
      {actionError && (
        <div className="notice err banner" role="alert">
          {actionError}
        </div>
      )}
      {meeting && (
        // 확정 사항 6: where the transcribed words go, said where the questions are asked.
        <p className="meeting-composer-notice muted small" data-testid="meeting-composer-notice">
          {MEETING_PRIVACY_NOTICE}
        </p>
      )}
      <Composer
        key={id}
        busy={busy}
        finishing={finishing}
        readRun={runUnread ? readRun : undefined}
        onSend={send}
        // Before the owner is known too: an Enter then is held in the account's outbox (sent once it is known).
        outgoing={!conv.data || conv.data.owned === true ? { target: id, draft: null, go } : undefined}
        ownerUnknown={!conv.data}
        initial={handedOver}
        onInitialTaken={tookHandover}
        onStop={lost ? undefined : stop}
        answering={answering}
        askedAt={live && list ? askedAt(live.messageId, list) : undefined}
        chip={
          <RuntimeChip
            settings={chatSettings}
            from="read"
            // Not read, it is said beside the composer (#499).
            unread={!conv.data}
            options={usable.data}
            list={chipRead(usable)}
            onReadAgain={() => readAgain(usable)}
            onChange={changeSettings}
            notice={notice?.id === id ? notice.text : null}
            pending={differs(chatSettings, lastAssistant)}
          />
        }
        conversation={conversationId}
        existingFiles={fileList.data}
        bigConversation={id}
        meeting={
          conv.data?.owned === true
            ? {
                c: conv.data,
                opened: startsMeeting,
                open: setStartsMeeting,
                no: setNoMeeting,
                selection: chatSettings,
              }
            : undefined
        }
        research={
          conv.data?.owned === true
            ? {
                start: startResearch,
                // Claude conversations only (#211 decision 3).
                ...((chatSettings?.runtime ?? "claude-code") !== "claude-code"
                  ? { disabled: "깊이 조사는 Claude 대화에서만 쓸 수 있어요" }
                  : {}),
                noDiscussion: discussionOff(usable, chatSettings?.runtime),
              }
            : undefined
        }
      />
    </>
  );
  return (
    <>
      <TopBar title={conv.data?.title ?? "…"}>
        {conv.data?.owned === true && <ResearchToggle c={conv.data} />}
        {conv.data && <ReferencesButton conversationId={conv.data.id} />}
        {/* Only the server-confirmed owner manages it (#52): a shared reader gets no menu, no share dialog. */}
        {conv.data?.owned === true && (
          <ConvMenu c={conv.data} onShare={openShare}>
            {(close) => (
              <MeetingMenuItem
                no={noMeeting}
                onOpen={() => {
                  close();
                  setStartsMeeting(true);
                }}
              />
            )}
          </ConvMenu>
        )}
        {shareWindow}
      </TopBar>
      {/* The conversation column keeps its place in every conversation (review r1 P2): a meeting found out once the
          conversation has loaded only adds its panel beside it — the thread, its scroll watch and the composer's
          draft are never mounted again. */}
      <div className="chat-split" data-testid="chat-split">
        {/* The conversation's own re-read (every 60 s and on focus): its finance charts and tables are checked again
            with it (#306 replan RX1 — the same update contract as the answer's other parts). */}
        <RecheckTick.Provider value={recheckTick}>
          <MotionPlay.Provider value={owner === false ? null : pictures}>
            <div className="chat-main">{chat}</div>
          </MotionPlay.Provider>
        </RecheckTick.Provider>
        {meeting && !cardId && (
          <aside className="meeting-side" aria-label="회의" data-testid="meeting-side">
            <MeetingPanel conversationId={id} />
          </aside>
        )}
      </div>
    </>
  );
}

/** `── 여기부터 Codex · ○○ ──` written by the server where the answering runtime / model changed (#19). */
const SystemMessage = memo(function SystemMessage({ m }: { m: Message }) {
  return (
    <>{publicParts(m.parts).map((p, i) => (p.type === "divider" ? <DividerView key={i} d={p} /> : null))}</>
  );
});

/**
 * "/": nothing to choose first — type and go (PRD FR-3.5). The chip shows what the conversation will start with (the
 * defaults after the FR-12.6 fallback, by the server); changing it here is sent along when the conversation is made.
 * Nothing usable at all: a screen saying so instead of a composer that cannot work.
 */
/**
 * The new chat's slot the account holds (#376 U3 I3-1): its target and the conversation it is making — under way from
 * a file's decision through that conversation's making (one run: a screen back meanwhile joins it, never a second).
 */
type NewChatSlot = ChatSlot & {
  candidate: string | undefined;
  target: NewChatTarget;
  created: Promise<MadeChat> | null;
  creating: boolean;
  /** Files (and sends) between their decision and the conversation they are made in. */
  making: number;
  /** The conversation made, once answered (while it is the one kept): its list is the composer's. */
  made: string | undefined;
  changed: Set<() => void>;
};

/** `settings`: as its making was answered (null: the server had nothing to start it on, #480). */
type MadeChat = { id: string; settings?: ChatSettings | null };

const slotChanged = (s: NewChatSlot) => {
  for (const fn of [...s.changed]) fn();
};

/** The conversation being made is this one from now on. */
function keepCreated(s: NewChatSlot, p: NonNullable<NewChatSlot["created"]>): void {
  s.created = p;
  s.made = undefined;
  slotChanged(s);
  p.then(
    (c) => {
      if (s.created !== p) return;
      s.made = c.id;
      slotChanged(s);
    },
    () => {},
  );
}

/** …no longer (failed, or deleted): the next file or send makes another. `which`: only if it is still that one. */
function dropCreated(s: NewChatSlot, which: NewChatSlot["created"] | string): void {
  if (s.created !== which && s.made !== which) return;
  s.created = null;
  s.made = undefined;
  slotChanged(s);
}

const NOT_CHOSEN = "runtime_not_chosen";
/** What a first send stopped for its runtime says (#480). */
const STOPPED = [NOT_CHOSEN, "runtime_changed"].map((code) => errorText(new ApiError(0, code)));

/** What one first send (or 🔬 question) goes with, fixed at its Enter (#480): the choice made here, and the default. */
type SendAs = { pick: Promise<ChatSettings | null>; start: ChatSettings | null };
/** …computed: the choice made here (`chosen`), and what the chip said (`chip`). */
type Going = { chosen: ChatSettings | null; chip: ChatSettings | null };

export function NewChatPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const defaults = useQuery({ queryKey: ["settings", "defaults"], queryFn: settingsApi.defaults });
  const usable = useUsableRuntimes();
  const [chosen, setChosen] = useState<ChatSettings | null>(null);
  // A change of the chip while the server computes it (#480). `early`: picked before anything was known (#312: nothing
  // chosen, no defaults yet) — the chip shows it (its model not known yet): the defaults arriving meanwhile are not the
  // choice.
  const [picked, setPicked] = useState<{ as: ChatSettings; early: boolean } | null>(null);
  // A pick the server refused (or could not be asked about), not told by a send yet: its failure stays on view — the
  // chip's error, what was typed, the send stopped once — even when the defaults turn out to have nothing to start on
  // (#312).
  const [pickFailed, setPickFailed] = useState(false);
  // Something was put into the composer here, or a runtime picked (#480): this screen keeps it, whatever the defaults
  // say from then on.
  const [used, keepScreen] = useReducer(() => true, false);
  const byDefault = defaults.data?.start ?? null;
  const known = chosen ?? byDefault;
  const standIn = picked && (picked.early || !known) ? picked.as : null;
  const start = standIn ? null : known;
  const shown = standIn ?? start;
  // Nothing the defaults could start with, and no choice made here either: none still being computed, none the server
  // approved (#312: e.g. only on the shared connection while the personal one is at its limit).
  const none = defaults.data?.start === null;
  const nothing = none && !chosen && !picked;
  // Why nothing is started (#480), until a runtime is picked. (A pick refused is told by the send it stops once, #312.)
  const blocked = nothing && !pickFailed ? STOPPED[0] : undefined;
  // Why a send is stopped, as things are now: nothing to go with is known yet, or it is to be sent again.
  const why = blocked || !(start || none) ? NOT_CHOSEN : "runtime_changed";
  const chipNow = useRef({ byDefault, none, why });
  useLayoutEffect(() => {
    chipNow.current = { byDefault, none, why };
  });
  // Every chip change is previewed by the server; a send waits for the latest result (review #101 4차).
  const [choice] = useState(() => new ChipChoice<ChatSettings>(settingsApi.preview));
  const asRequest = (c: ChatSettings | null): ChangeSettingsRequest | undefined =>
    c
      ? {
          runtime: c.runtime,
          model: c.model,
          ...(c.effort ? { effort: c.effort } : {}),
          useShared: c.useShared,
        }
      : undefined;
  const take = (): SendAs => ({ pick: choice.now(), start: chipNow.current.byDefault });
  /** A choice refused is told once (#312), then it is as if it was not made. */
  const settled = async (as: SendAs = take()): Promise<Going> => {
    const chosen = await choice.settled(as.pick, () => setPickFailed(false));
    return { chosen, chip: chosen ?? as.start };
  };
  /** Right before each step that cannot be taken back (#480): nothing chosen for it and no default any more — stopped. */
  const notBlocked = (sent: Going) => {
    if (!sent.chosen && chipNow.current.none) throw new ApiError(0, chipNow.current.why);
  };
  /**
   * Made on the first file (uploads need a conversation) or on send, whichever comes first — once, with the chip's
   * choice at that moment. A failed create is not kept: the next file or send tries again (review #102 4차).
   */
  const outbox = useOutbox();
  /**
   * Every write checks the account right before it starts: the sign-in being checked again — it waits (the text
   * stays stored); signed out or another account — nothing more is written. `sent`: a send's, not blocked either.
   */
  const stillHere = useCallback(
    async (sent?: Going) => {
      if (!(await outbox.ready())) throw new Error("signed out");
      if (sent) notBlocked(sent);
    },
    [outbox],
  );
  const big = useBigUploads();
  // A new chat's big upload whose file is under way or unsent (#376 plan v2 P8 — the account's uploads keep its
  // conversation while one is left): this screen may go on with that conversation. One owner decides the pair — the
  // conversation and what of it this composer shows and sends — from one fresh read (review 3, `NewChatTarget`): its
  // uploads under way are shown at once; nothing is sent while it reads. Where files go is decided once, by a fresh
  // read before the first of them — picked ones wait for it (big ones in the account's uploads), their places counted
  // on it — and goes to this screen's own conversation if it changed. The first send reads again right before it is
  // queued, every time until one is (review 4), and stops (its text kept) if the pair changed, never going elsewhere.
  // The account holds it (#376 U3 I3-1): a screen back while its decision or its conversation's making is under way
  // goes on with the same — once both are over and no screen is open, the next screen starts afresh.
  const [slot] = useState(() => {
    const make = (): NewChatSlot => {
      const id = big?.newChatConversation();
      const candidate = id !== undefined && !outbox.isDeleted(id) ? id : undefined;
      const s: NewChatSlot = {
        screens: 0,
        released: false,
        candidate,
        created: null,
        creating: false,
        making: 0,
        made: undefined,
        changed: new Set(),
        busy: () => s.target.busy || s.creating || s.making > 0,
        target: new NewChatTarget(big ? candidate : undefined, {
          // The account's lists (#376 U3 I3-4): its reads numbered with every other, answering with the newest list —
          // the one written to the cache, the one decided on.
          lists: big?.lists ?? new FileLists({ read: filesApi.list }),
          readHasMessages: async (id, signal) =>
            (await conversations.messages(id, undefined, signal)).items.length > 0,
          uploads: big ?? { newChatUploads: () => new Set(), list: () => [], forgetNewChat: () => {} },
          outgoing: () => outbox.snapshot(),
          held: () => outbox.heldFiles(),
          isDeleted: (id) => outbox.isDeleted(id),
          closed: () => outbox.closed,
          idle: () => big?.settleChat(s),
        }),
      };
      return s;
    };
    return big ? big.chatSlot(make) : make();
  });
  const { candidate, target } = slot;
  const targetState = useSyncExternalStore(target.subscribe, target.snapshot);
  const made = useSyncExternalStore(
    useCallback(
      (fn: () => void) => {
        slot.changed.add(fn);
        return () => slot.changed.delete(fn);
      },
      [slot],
    ),
    () => slot.made,
  );
  useEffect(() => {
    big?.openChat(slot);
    target.open();
    return () => {
      target.close();
      big?.closeChat(slot);
    };
  }, [big, slot, target]);
  // The conversation whose files the composer shows and counts (#376 U3): the one it goes on with, or the one made
  // here once it is — the account's list of it (its reads numbered with every other; the newest one lands).
  const listId =
    targetState.kind === "goesOn"
      ? targetState.conversationId
      : targetState.kind === "own"
        ? made
        : undefined;
  const listed = useQuery({
    queryKey: ["files", listId],
    queryFn: ({ signal }) =>
      big ? big.lists.read(listId!, signal, filesApi.list) : filesApi.list(listId!, signal),
    enabled: listId !== undefined,
  });
  const make = useCallback(
    /** `sent`: a send's; left out by a file. `mine`: made by this very call. */
    async (signal?: AbortSignal, sent?: Going): Promise<MadeChat & { mine?: boolean }> => {
      // From its decision through its conversation's making, one run (#376 U3): the slot is kept meanwhile — a screen
      // back joins it, never a second decision or a second conversation.
      slot.making++;
      try {
        // Going on with a new chat's conversation of a big upload (#376, reviews 3 and 4): where this screen's files
        // and its first send go is its target's — decided by a fresh read before the first file (a file has no id yet:
        // nothing goes astray), the first send checked by its own read right before it was queued. Never kept here:
        // this screen's own conversation is the only one made and kept below.
        if (candidate !== undefined && (await target.forFiles(signal)).goesOn && !outbox.isDeleted(candidate))
          return { id: candidate };
        // The one made here deleted since (its menu here — even with nothing sent to it yet): another one is made,
        // never a move to (or a send into) the deleted one (r14).
        const before = slot.created;
        if (before) {
          const was = await before.catch(() => null);
          // Failed: as before (its error to this caller; the next file or send tries again). Still there: that one.
          if (!was || !outbox.isDeleted(was.id)) return before;
          dropCreated(slot, before);
        }
        // Before its making, not within it: a file put in meanwhile makes its own, never stopped with the send (#480).
        if (sent) await stillHere(sent);
        const mine = !slot.created;
        if (!slot.created) {
          const p = (async () => {
            // (A refused pick is told by a send, not by a file; the server's own start is looked at in `fit`, #480.)
            const settings = sent ? sent.chosen : await choice.last();
            // Signed out (another account) while the chip's choice was on its way: nothing is made for it; the
            // sign-in being checked again: waits for it (#308).
            if (!(await outbox.ready())) throw new Error("signed out");
            const c: Conversation = await conversations.create(asRequest(settings), outbox.account);
            qc.setQueryData(["conversation", c.id], c);
            // Listed at once (#308): a message refused before it moves there is found there (with its files).
            void qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
            return { id: c.id, settings: c.settings };
          })();
          p.catch(() => dropCreated(slot, p));
          // Its making under way keeps the account's slot for a screen back meanwhile (#376 U3).
          slot.creating = true;
          void p
            .catch(() => null)
            .finally(() => {
              slot.creating = false;
              big?.settleChat(slot);
            });
          keepCreated(slot, p);
        }
        return slot.created!.then((c) => ({ ...c, mine }));
      } finally {
        slot.making--;
        big?.settleChat(slot);
      }
    },
    [big, candidate, choice, qc, outbox, slot, stillHere, target],
  );
  const conversation = useCallback(async (signal?: AbortSignal) => (await make(signal)).id, [make]);
  // #308: Enter shows the first message here at once (this screen instance's entries: `draft`) while its
  // conversation is made (and its settings changed). As soon as the conversation exists the message belongs to it
  // (`attach`): it is sent the way every message of a conversation is (chat/send.ts `sendEntry`), and this screen —
  // only the one that sent it, only if it is still on view — moves there, taking what its composer holds now along
  // (navigation state; nothing is stored). Unsent text of a screen that was left is gone, as before #308. A first
  // message refused before its conversation existed, or because it was deleted, comes back on this screen or on
  // the next new-chat screen.
  const outgoing = useSyncExternalStore(outbox.subscribe, outbox.snapshot);
  const [draft] = useState(() => `d-${crypto.randomUUID()}`);
  // This screen's first messages (while their conversation is being made).
  const pending = pendingOf(outgoing, (e) => e.draft === draft, undefined);
  /** `asked`: its text is the 🔬 question on its way — until it is edited, whatever it is edited to (#687). */
  const held = useRef<Handover & { asked?: boolean }>({ text: "", chips: [] });
  const keepDraft = useCallback((d: Handover) => {
    const { text, asked } = held.current;
    held.current = asked && d.text === text ? { ...d, asked } : d;
  }, []);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /**
   * The one rule right before anything is sent (#480): its conversation is really on what the chip said at the Enter
   * (nothing then: the default, once read) — another, or none: it stops. One this very send made is as its making was
   * answered; any other is set to the chip first, every time (nothing on it: only looked at).
   */
  const fit = async (made: MadeChat & { mine?: boolean }, sent: Going) => {
    const { id, mine } = made;
    const chip = asRequest(sent.chip);
    await stillHere(sent);
    if (!mine) {
      const c = await (chip ? conversations.changeSettings(id, chip, outbox.account) : conversations.get(id));
      await conversationChanged(qc, c, ["settings"]);
      made = c;
      await stillHere(sent);
    }
    const said = chip ?? asRequest(chipNow.current.byDefault);
    if (made.settings && (!said || JSON.stringify(asRequest(made.settings)) === JSON.stringify(said))) return;
    void defaults.refetch();
    throw new ApiError(0, chipNow.current.why);
  };
  /**
   * The server said conversation `id` is deleted (#687) — known from now on, as one deleted in its menu here: what is
   * its own goes (its files, its being the one made here), never what another one made since has.
   */
  const foundGone = (id: string) => {
    outbox.targetGone(id);
    dropCreated(slot, id);
  };
  /**
   * All a first message and a first 🔬 question do before their own request (#687): the chip's choice, the
   * conversation, its settings. `its`: its files — one of a conversation deleted since stops it before another is
   * made: it fits nowhere else. `known`: told the conversation as soon as it is known, before its settings.
   */
  const prepare = async (
    as: SendAs | undefined,
    its: Handover["chips"],
    known?: (id: string) => void,
  ): Promise<string> => {
    // Something queued or asked: this new chat is the account's no longer — the next one starts afresh (#376 U3).
    big?.releaseChat(slot);
    let id: string | undefined;
    try {
      // Waits for a preview still on its way; a failed one stops it (its error shows under the composer).
      const sent = await settled(as);
      const lost = its.map((a) => a.file!.conversationId).filter((c) => outbox.isDeleted(c));
      // (Its places no longer count for a file put in next.)
      for (const c of lost) dropCreated(slot, c);
      if (lost.length) throw new ApiError(404, "not_found");
      const made = await make(undefined, sent);
      await stillHere();
      id = made.id;
      known?.(id);
      await fit(made, sent);
      return id;
    } catch (err) {
      if (outbox.closed) throw err;
      // Its conversation was deleted meanwhile: the next one makes a new one.
      if (id && isGone(err)) foundGone(id);
      // Nothing of it reached the server: the next one of a new chat going on is checked again (#376 review 4).
      target.sendRefused();
      throw err;
    }
  };
  /** Moves to its conversation — only the screen that sent it, still on view and where it was (a link clicked wins). */
  const moveThere = (id: string, handover: Handover) => {
    if (alive.current && window.location.pathname === "/")
      navigate(`/c/${id}`, { state: { handover } satisfies HandoverState });
  };
  const go = async (key: string, as?: SendAs) => {
    let id: string;
    try {
      id = await prepare(as, outbox.get(key)?.attachments ?? [], (made) => {
        // Its conversation, as soon as it is known: refused after this (its settings), it comes back with its files
        // there (listed in the sidebar from now on).
        outbox.patch(key, { target: made });
        void qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      });
    } catch (err) {
      if (outbox.closed) return;
      // Nothing was sent: back to the composer — here; with this screen gone, in its conversation (its files are
      // there), or on the next new-chat screen when it has none.
      outbox.fail(key, "refused", errorText(err), errorCode(err), isGone(err));
      return;
    }
    const now = outbox.get(key);
    if (!now) return;
    // Its conversation deleted meanwhile (its menu here, or found by a read): nothing of it was sent — refused, so it
    // comes back (the tray: 입력창으로), never a move to a deleted address; the next send makes a new one (r13).
    // Possibly stored already (uncertain): it keeps its key and stays so (복사·버리기).
    if (now.gone) {
      target.sendRefused();
      outbox.fail(key, "refused", "", null, true);
      return;
    }
    outbox.attach(key, id);
    // Sent to it: the next new chat starts a conversation of its own (#376).
    big?.forgetNewChat(id);
    void qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    moveThere(id, held.current);
    await sendEntry(qc, outbox, key);
  };
  // A conversation made here and found deleted: the next send makes a new one.
  const goneTarget = outgoing.find((e) => e.gone)?.target ?? null;
  useEffect(() => {
    if (!goneTarget || !slot.created) return;
    const p = slot.created;
    void p.then((c) => {
      if (c.id === goneTarget) dropCreated(slot, p);
    });
  }, [goneTarget, slot]);
  /** 🔬 깊이 조사 as the first question (#211): the same conversation creation and chip choice as a send. */
  const startResearch = async (text: string, fileIds: string[], as?: SendAs, kind?: ResearchKind) => {
    held.current = { ...held.current, asked: true };
    const its = held.current.chips.filter((a) => fileIds.includes(a.file!.id));
    let id: string | undefined;
    try {
      // Before its request (the chip choice, the conversation, its settings): nothing was asked — a `PreSendError`, so
      // a message it took is refused as it was, never "maybe asked" (r12).
      id = await prepare(as, its).catch((e: unknown) => {
        throw new PreSendError(e);
      });
      const r = await ASK[kind ?? "research"].start(id, text, fileIds);
      // Its files went with the question (#376 U3): sent in the account's list — an older read never brings them back.
      const asked = messageIdOf(r.message);
      if (asked) markFilesSent(qc, id, fileIds, asked);
    } catch (e) {
      // Refused: nothing of it was written — checked again as well.
      if (firstOutcome(e) === "refused") target.sendRefused();
      // Deleted right before it: as in `prepare` — and, either way, the next press starts a new one at once.
      if (id && isGone(e)) foundGone(id);
      if (isGone(failureOf(e))) target.gone();
      throw e;
    }
    // Something went to it: the next new chat starts a conversation of its own (#376).
    big?.forgetNewChat(id);
    await qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    // What its composer holds since goes along, as a send's (#687) — not the question, its files and what was put back
    // into it: they went with it.
    const { asked: still, ...now } = held.current;
    moveThere(id, {
      ...now,
      text: still ? "" : now.text,
      chips: now.chips.filter((a) => !fileIds.includes(a.file!.id)),
      restored: [],
    });
  };
  // The server computes the choice (the same rules as the conversation is created with, limits included). Made
  // before anything was known (#312): it goes into the queue at once with no base — the server computes it on the
  // user's own start settings, and a send waits for it — the last choice winning over defaults that come late. Its
  // preview failing: as any failed preview (the chip says why, a send stops once).
  const change = async (c: ChangeSettingsRequest) => {
    const early = !start;
    const as: ChatSettings | null = c.runtime
      ? { runtime: c.runtime, model: "", effort: null, useShared: c.useShared ?? false }
      : start;
    setPicked(as && { as, early });
    try {
      setChosen(await choice.change(start, c));
    } catch (e) {
      if (early || chipNow.current.none) keepScreen();
      setPickFailed(true);
      throw e;
    } finally {
      setPicked(null);
    }
  };
  // Nothing to start on, and nothing of the user's here to lose (#480) — nor an early pick refused, whose failure stays
  // on view (#312).
  if (nothing && !used)
    return (
      <>
        <TopBar title={<span className="muted">새 대화</span>} />
        <div className="empty" data-testid="no-runtime">
          <h1>쓸 수 있는 런타임이 없어요</h1>
          <p className="muted">관리자에게 문의하세요. 런타임 연결이나 허용 범위를 확인해야 해요.</p>
        </div>
      </>
    );
  return (
    <>
      <TopBar title={<span className="muted">새 대화</span>} />
      <div className="thread">
        {pending.length ? (
          <div className="col">
            {pending.map((e) => (
              <PendingMessage
                key={e.key}
                e={e}
                canRetry
                onRetry={() => {
                  if (!outbox.locked) void sendEntry(qc, outbox, e.key);
                }}
              />
            ))}
          </div>
        ) : (
          <div className="empty">
            <h1>무엇을 도와드릴까요?</h1>
            <p className="muted">질문을 입력하면 바로 시작해요.</p>
            {/* 회의록 모드 (#273): a meeting conversation of its own — a draft made by a file stays as it is. */}
            <MeetingStart
              settings={async () => {
                const sent = await settled();
                notBlocked(sent);
                return asRequest(sent.chosen);
              }}
              runtime={shown?.runtime}
              selection={start}
              checking={standIn !== null}
              blocked={!!blocked}
            />
          </div>
        )}
      </div>
      {blocked && (
        <p className="notice warn small" role="status" data-testid="no-start-note">
          {blocked}
        </p>
      )}
      <Composer
        busy={false}
        outgoing={{ target: null, draft, go }}
        sendAs={take}
        onDraft={keepDraft}
        onUsed={keepScreen}
        blocked={blocked}
        stopped={blocked ? null : errorText(new ApiError(0, why))}
        autoFocus
        chip={
          <RuntimeChip
            settings={shown}
            from={chipRead(defaults)}
            none={blocked && "런타임 고르기"}
            options={usable.data}
            list={chipRead(usable)}
            onReadAgain={() => readAgain(usable, defaults)}
            onChange={change}
          />
        }
        conversation={conversation}
        existingFiles={
          targetState.kind === "reading"
            ? undefined
            : listId === undefined
              ? NO_FILES
              : (listed.data ??
                big?.lists.latest(listId) ??
                (targetState.kind === "own" ? NO_FILES : undefined))
        }
        bigConversation={targetState.kind === "own" ? made : candidate}
        target={
          targetState.kind === "own"
            ? undefined
            : {
                reading: targetState.kind === "reading",
                check: (fileIds, shown) => target.forSend(fileIds, shown),
                sent: () => target.sent(),
                undecided: () => target.unsettled,
              }
        }
        fromNewChat
        research={{
          start: startResearch,
          // Claude conversations only (#211 decision 3): the chip's choice decides.
          ...(shown && shown.runtime !== "claude-code"
            ? { disabled: "깊이 조사는 Claude 대화에서만 쓸 수 있어요" }
            : { disabled: blocked }),
          noDiscussion: blocked ?? discussionOff(usable, shown?.runtime),
        }}
      />
    </>
  );
}

function Missing({ error }: { error: unknown }) {
  return (
    <>
      <TopBar title="대화" />
      <div className="empty">
        <h1>대화를 열 수 없어요</h1>
        <p className="muted">{errorText(error)}</p>
      </div>
    </>
  );
}

const UserMessage = memo(function UserMessage({
  m,
  canEdit,
  onEdit,
  lastSeq,
  pending,
  sendTag,
}: {
  m: Message;
  canEdit: boolean;
  /** Done once the server took it: the list then shows its answer in this message's place. */
  onEdit: (messageId: string, text: string) => Promise<void>;
  /** The end of the list as drawn, which `onEdit` sends (#606). */
  lastSeq?: number | undefined;
  /** #308: the send's answer, shown until the list has it. */
  pending?: "sent";
  /** …and its send's tag (`sendTagOfKey`): the bubble it replaced is found again by it (#279 `threadBox`). */
  sendTag?: string | null;
}) {
  const text = textOf(publicParts(m.parts));
  // What the thread's follower finds this message by when React replaces its element (#279): its id, and the send's
  // tag — never the send's key itself (a request header's value, never in the page).
  const tag = m.sendTag ?? sendTag;
  const keys = tag ? `${m.id} ${tag}` : m.id;
  const [editing, setEditing] = useState<string | null>(null);
  // Keyboard users keep their place: cancelling returns to "✎ 수정", sending moves on to the composer.
  const editButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || editing !== null) return;
    refocus.current = false;
    editButton.current?.focus();
  }, [editing]);
  const cancel = () => {
    refocus.current = true;
    setEditing(null);
    setError(null);
  };
  const [saving, setSaving] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useHoldReload(editing !== null && editing !== text);
  // `unseenAfter`: refused for a message not shown here (#606), this one the last shown; said until a later one is.
  const [error, setError] = useState<{ text: string; unseenAfter?: number } | null>(null);
  const outdated = error?.unseenAfter !== undefined && (lastSeq ?? 0) > error.unseenAfter;
  const submit = async () => {
    const t = editing?.trim();
    // (Enter too: not while the button is locked.)
    if (!t || saving || !canEdit) return;
    setSaving(true);
    setError(null);
    try {
      await onEdit(m.id, t);
      // This box goes with the message it was of (not closed here: the old text could show until then).
      // The composer is next — unless the user went on to another screen or another box meanwhile.
      const at = document.activeElement;
      if (box.current && (!at || at === document.body || box.current.contains(at)))
        document.getElementById(COMPOSER_INPUT)?.focus();
    } catch (e) {
      const unseen = e instanceof ApiError && e.code === "unseen_message";
      setError({ text: errorText(e), ...(unseen && { unseenAfter: lastSeq ?? 0 }) });
      setSaving(false);
    }
  };
  if (editing !== null)
    return (
      <div className="msg user editing" data-testid="user-message" data-key={keys} ref={box}>
        <div className="editbox">
          <textarea
            aria-label="메시지 수정"
            value={editing}
            rows={3}
            autoFocus
            readOnly={saving}
            aria-busy={saving}
            onChange={(e) => setEditing(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              } else if (e.key === "Escape" && !saving) cancel();
            }}
          />
          <div className="small muted">수정하면 이 메시지 뒤의 대화는 새 답으로 바뀌어요.</div>
          {error && !outdated && (
            <div className="error small" role="alert">
              {error.text}
            </div>
          )}
          <div className="row">
            <span className="grow" />
            <button type="button" className="ghost" disabled={saving} onClick={cancel}>
              취소
            </button>
            <button
              type="button"
              className="primary"
              disabled={!editing.trim() || saving || !canEdit}
              onClick={() => void submit()}
            >
              다시 보내기
            </button>
          </div>
        </div>
      </div>
    );
  const fileRefs = m.parts.flatMap((p) => (p.type === "file_ref" ? [p] : []));
  return (
    <div className="msg user" data-testid="user-message" data-pending={pending} data-key={keys}>
      <div className="bubble">{text}</div>
      {fileRefs.length > 0 && (
        <div className="files row">
          {fileRefs.map((p) => (
            <FileRef key={p.fileId} part={p} />
          ))}
        </div>
      )}
      <div className="meta">
        <span>{time.format(m.createdAt)}</span>
        {canEdit && (
          <button ref={editButton} type="button" className="ghost small" onClick={() => setEditing(text)}>
            ✎ 수정
          </button>
        )}
      </div>
    </div>
  );
});

const noEdit = async () => {};

/** Files of a send said beside the composer (#376 U3 review 3): what they are, and their ids — never their names. */
type FileNote = { what: string; ids: readonly (string | undefined)[] };
const fileNote = (what: string, chips: readonly Attachment[]): FileNote => ({
  what,
  ids: chips.map((a) => a.file?.id),
});

/** No account (a screen alone): nothing to hear of. */
const noLists = () => () => {};
const noVersion = () => 0;

/**
 * #308: a message on its way, after the list — the text as typed (this tab only) and the server's file names, then the
 * server's own message once the send is answered (secrets masked as stored). No answer either way: said so, with
 * "다시 보내기" (the same send: the server writes it once). Each file by its id, as the account names it now — a name
 * masked since (a newer list, the first send's check) is the one shown, never the one it was attached with; not known
 * there, by its kind (#376 U3 review 3).
 */
function PendingMessage({ e, canRetry, onRetry }: { e: Outgoing; canRetry: boolean; onRetry: () => void }) {
  const lists = useBigUploads()?.lists;
  useSyncExternalStore(lists?.subscribe ?? noLists, lists?.version ?? noVersion, lists?.version ?? noVersion);
  if (e.confirmed)
    return <UserMessage m={e.confirmed} canEdit={false} onEdit={noEdit} pending="sent" sendTag={e.tag} />;
  return (
    <div
      className={`msg user pending ${e.state}`}
      data-testid="user-message"
      data-pending={e.state}
      // The send's tag, as its message in the list carries it (#279): never its key.
      data-key={e.tag ?? undefined}
    >
      <div className="bubble">{e.text}</div>
      {e.attachments.length > 0 && (
        <div className="files row">
          {e.attachments.map((a) => (
            <span key={a.key} className="chip small fileref" data-testid="pending-file">
              📎 {(a.file && lists?.nameOf(a.file.id)) ?? kindName(a.file?.kind)}
            </span>
          ))}
        </div>
      )}
      {e.state === "unknown" ? (
        <div className="notice warn fx" role="alert" data-testid="send-unknown">
          <span>
            전송 여부를 확인하지 못했어요.{e.error ? <span className="muted small"> ({e.error})</span> : null}
          </span>
          <button type="button" className="small" disabled={!canRetry} onClick={onRetry}>
            다시 보내기
          </button>
        </div>
      ) : (
        <div className="meta" role="status">
          보내는 중…
        </div>
      )}
    </div>
  );
}

const AssistantMessage = memo(function AssistantMessage({
  m,
  live,
  after,
  canRegenerate,
  onRegenerate,
  onReconnect,
  onStop,
}: {
  m: Message;
  live: LiveReply | null;
  after: AfterRun | undefined;
  canRegenerate: boolean;
  onRegenerate: (messageId: string) => void;
  onReconnect: () => void;
  onStop: (() => void) | undefined;
}) {
  const lost = !!live?.lost;
  const streaming = !!live && !lost;
  const parts = live ? live.parts : publicParts(m.parts);
  const notices = live?.notices ?? after?.notices ?? [];
  const error = live?.error ?? after?.error;
  const status = live ? (live.status ?? "streaming") : m.status;
  const text = textOf(parts);
  return (
    <div
      id={`m-${m.id}`}
      data-key={m.id}
      className={`msg assistant${streaming ? " streaming" : ""}`}
      data-testid="assistant"
      data-status={lost ? "lost" : status}
      aria-busy={streaming || undefined}
    >
      {notices.map((n, i) => (
        <div key={i} className={`notice ${n.level}`} data-testid="notice">
          {n.message}
          {/* A limit or an expired login names the runtimes to go on with (the switch itself is the chip, #19). */}
          {n.switchTo?.length
            ? ` (이어갈 수 있는 런타임: ${n.switchTo.map((r) => RUNTIME_LABEL[r] ?? r).join(", ")})`
            : null}
        </div>
      ))}
      <Parts parts={parts} streaming={streaming} visual />
      {streaming && (
        <div className="row small muted generating" role="status">
          <span className={`dot ${dotClass(m.runtime)}`} />
          {parts.length ? "응답 생성 중…" : "응답을 기다리는 중…"}
          <span className="caret" aria-hidden>
            ▍
          </span>
        </div>
      )}
      {lost && (
        <div className="notice warn fx" role="alert">
          <span>
            연결이 끊겨 응답을 더 받아오지 못했어요. 응답은 서버에서 계속 만들어지고 있을 수 있어요.
          </span>
          <button type="button" className="small" onClick={onReconnect}>
            다시 연결
          </button>
          {onStop && (
            <button type="button" className="small" onClick={onStop}>
              ■ 중지
            </button>
          )}
        </div>
      )}
      {live?.reconnecting && (
        <div className="notice warn" role="status">
          연결이 끊겼어요 — 다시 연결하는 중…
        </div>
      )}
      {(error || status === "error") && (
        <div className="notice err fx" role="alert">
          <span>{error?.message ?? "응답이 끝나지 못했어요."}</span>
          {error && SWITCHABLE.has(error.code) && (
            <button
              type="button"
              className="small"
              onClick={() => document.getElementById("runtime-chip")?.click()}
            >
              다른 런타임으로 이어가기
            </button>
          )}
        </div>
      )}
      <div className="meta">
        {m.runtime && <span className={`dot ${dotClass(m.runtime)}`} />}
        {m.runtime && <span>{RUNTIME_LABEL[m.runtime] ?? m.runtime}</span>}
        {m.model && <span>· {m.model}</span>}
        <span>· {time.format(m.createdAt)}</span>
        {status === "stopped" && <span className="badge warn">중지됨</span>}
        {status === "error" && <span className="badge err">오류</span>}
      </div>
      {!streaming && (
        <div className="actions">
          {text && <CopyButton text={text} label="답변 복사" />}
          {canRegenerate && (
            <button type="button" onClick={() => onRegenerate(m.id)}>
              ↻ 다시 생성
            </button>
          )}
        </div>
      )}
    </div>
  );
});

/**
 * Whether a start to listen is taken: nothing the composer holds on its way out or in. One rule for what 말하기 looks
 * like and for its press (#707): on, and pressed, it listens — or the panel says why not (a meeting recorded, a reply).
 */
const hears = (not: Record<"sending" | "checking" | "puttingBack" | "locked", boolean>) =>
  !Object.values(not).some(Boolean);

function Composer(props: {
  busy: boolean;
  /** Busy only until the ended run is confirmed (#141): an Enter is queued instead of ignored. */
  finishing?: boolean;
  /**
   * Given while it is not known yet whether a reply is being written here (#478): an Enter sends nothing, as while one
   * is, and has it read again (the read may have failed).
   */
  readRun?: (() => void) | undefined;
  /**
   * Without `outgoing` (a reader of a shared conversation, or before ownership is known): sent as before — the text
   * stays in the composer until the server has it.
   */
  onSend?: (text: string, fileIds: string[]) => Promise<unknown>;
  /**
   * #308: Enter empties the composer at once — the message goes into the account's outbox (`target` / `draft`: where
   * it shows) and `go` sends it. A send the server refuses comes back here.
   */
  outgoing?:
    | {
        target: string | null;
        draft: string | null;
        go: (key: string, as?: SendAs) => Promise<unknown>;
      }
    | undefined;
  /** The new chat's: what a send goes with, taken at its Enter — before anything it waits for (#480). */
  sendAs?: () => SendAs;
  /** Told what it holds now, unsent (the new chat hands it over when it moves to its conversation). */
  onDraft?: (d: Handover) => void;
  /** Told once it holds anything: text, a file on its way too, the microphone asked for (#480). */
  onUsed?: () => void;
  /** Why nothing can be sent from here now (#480; said beside it by the page): Enter and 보내기 do nothing. */
  blocked?: string | undefined;
  /** Why a send stopped for its runtime is not sent, as things are now (#480; null: the page says it itself). */
  stopped?: string | null | undefined;
  /**
   * Whose conversation this is is not known yet (its read on its way): Enter keeps the text — it goes only once the
   * owner's send can keep its one key from the first attempt (#308).
   */
  ownerUnknown?: boolean;
  /** What the new chat handed over as it moved here: the composer starts with it, and says so (`onInitialTaken`). */
  initial?: Handover | undefined;
  onInitialTaken?: () => void;
  onStop?: (() => void) | undefined;
  /** The list shows an answer being made, known of no run yet: for the talking panel alone (#655). */
  answering?: boolean;
  /** When the question of the reply being made was written (`askedAt`): the talking panel's time (#655). */
  askedAt?: number | undefined;
  autoFocus?: boolean;
  /** The runtime chip (#19). */
  chip: ReactNode;
  /** The conversation files are uploaded to (#22). */
  conversation: (signal?: AbortSignal) => Promise<string>;
  /**
   * The conversation's files on the server (unsent ones are shown as chips); undefined while they are not read yet —
   * picked files are counted on a read of their own meanwhile (#376 reviews 3 and 4).
   */
  existingFiles: readonly UploadedFile[] | undefined;
  /** Its conversation when known: its big uploads (#376) come back here as chips when it mounts again. */
  bigConversation?: string | undefined;
  /** The new-chat screen's composer: its big uploads are picked up again by the next new-chat screen. */
  fromNewChat?: boolean;
  /**
   * 🔬 깊이 조사 (#211): the composer's text (and files) as a research question. `disabled`: the reason it cannot be
   * used here (a Codex conversation) — shown on the button. Absent: no button (a shared reader).
   */
  research?:
    | {
        start: (text: string, fileIds: string[], as?: SendAs, kind?: ResearchKind) => Promise<unknown>;
        disabled?: string | undefined;
        /** Why no 토론 (#665) — the text alone, the same way — may be started here now; null: it may. */
        noDiscussion: string | null;
      }
    | undefined;
  /** #724: 🎙️ 회의 in the conversation `c`, its owner's. Absent: no button. */
  meeting?:
    | {
        c: Conversation;
        opened: boolean;
        open: (on: boolean) => void;
        /** Told why it cannot be opened now, or null. */
        no: (why: string | null) => void;
        selection: ChatSettings | null | undefined;
      }
    | undefined;
  /**
   * The new chat's target while it may go on with a conversation (#376 reviews 3 and 4, `NewChatTarget`): nothing is
   * sent while it is `reading` (or its chips are not in yet); the first send — or 🔬 question — waits for `check` right
   * before it is queued: "go", or nothing is sent (`drop`: chips whose files are no longer unsent there), its text
   * kept; queued, it says so (`sent` — not before: an edit meanwhile leaves the next one to be checked again).
   * `undecided`: where files go is not decided yet — files picked wait for it (`conversation`, the decision every file
   * of the new chat waits for), their places counted on a fresh read there.
   */
  target?:
    | {
        reading: boolean;
        check: (
          fileIds: readonly string[],
          shown: readonly string[],
        ) => Promise<"go" | { drop: readonly string[] }>;
        sent: () => void;
        undecided: () => boolean;
      }
    | undefined;
}) {
  const outbox = useOutbox();
  const big = useBigUploads();
  const out = props.outgoing;
  // What the new chat's screen held when it moved here (#308): this conversation's composer starts with it.
  const [text, setText] = useState(() => props.initial?.text ?? "");
  const qc = useQueryClient();
  /** 말하기 (#655): this composer's own; open already where the new chat's was. */
  const [talk] = useState(() => new Talk(props.initial?.talk));
  const panel = useSyncExternalStore(talk.subscribe, talk.snapshot);
  /** Presses and keys in the panel's box (`TalkPanel`). */
  const [pressed, setPressed] = useState(0);
  /** The panel was not opened here yet. */
  const [focusFirst, setFocusFirst] = useState(true);
  /** 🎤 (#477): this composer's own. While it is busy nothing is sent, and what is typed stays as it is. */
  const [voice] = useState(
    () =>
      new Dictation({
        send: (...recording) =>
          dictationApi.write(...recording).catch((e: unknown) => {
            // The permission is gone: 🎤 goes now, in every composer, and whether it may be used is asked again.
            if (errorCode(e) === "dictation_not_allowed") {
              qc.setQueryData(DICTATION_KEY, false);
              void qc.invalidateQueries({ queryKey: DICTATION_KEY });
            }
            throw e;
          }),
        put: (said, capped) =>
          flushSync(() => {
            // In the panel (its composer empty): shown there for 보내기 — one cut at two minutes in the composer.
            if (talk.snapshot().open) {
              if (capped) talk.close();
              else talk.hear(said);
            }
            setText((cur) => appendSaid(cur, said));
          }),
        locked: () => outbox.locked,
      }),
  );
  const talking = useSyncExternalStore(voice.subscribe, () => voice.busy());
  useSendPresses(talking || !!props.onStop);
  // The panel gone: a press meant for it sends nothing (고치기 pressed twice) — the mouse's neither.
  useSendPresses(panel.open, true);
  useEffect(() => {
    const stop = outbox.subscribe(() => {
      if (!outbox.locked) return;
      voice.cancel();
      talk.close();
    });
    return () => {
      stop();
      voice.cancel();
    };
  }, [outbox, voice, talk]);
  const tookInitial = !!props.initial;
  // …from an artifact's "다른 형식으로" (#478). Speech: what sending it means, said until that text is sent or cleared.
  const asked = props.initial?.ask;
  const [speechNote, setSpeechNote] = useState(() => asked === "speech");
  if (speechNote && !text.trim()) setSpeechNote(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const { onInitialTaken } = props;
  /** This composer instance (#308): its own sends' refusals come back to it by itself; the tray may hand it others. */
  const [composerId] = useState(() => `c-${crypto.randomUUID()}`);
  const [initialRestored] = useState(() => props.initial?.restored ?? []);
  useEffect(() => {
    // What the new chat's composer held that had been put back into it: this composer holds it now.
    for (const k of initialRestored) outbox.markRestored(k, composerId);
    if (tookInitial) onInitialTaken?.();
    // Asked for on an artifact's page (#478): the user writes on at the end of what it filled in.
    if (asked) box.current?.setSelectionRange(text.length, text.length);
    if (asked) box.current?.focus();
    // Once, on mount: the hand-over is this composer's from now on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /** A send without the outbox (`sendAndWait`), or a 깊이 조사 question, on its way. */
  const [waiting, setWaitingState] = useState(false);
  /**
   * A 깊이 조사 question whose answer was lost (it may be asked): exactly what it sent. While the composer holds just
   * that, neither Enter nor 깊이 조사 sends it again — changed, it is a new message (r12). Whether it is said: `lost`.
   */
  const [maybeAsked, setMaybeAsked] = useState<{
    kind: ResearchKind;
    text: string;
    fileIds: string[];
    keys: string[];
  } | null>(null);
  // The tray's 버리기 of the last message it took: let go here too — nothing of it kept (r14).
  useEffect(() => {
    const keys = maybeAsked?.keys;
    if (!keys?.length) return;
    return outbox.subscribe(() => {
      if (!keys.some((k) => !!outbox.get(k))) setMaybeAsked((m) => (m?.keys === keys ? null : m));
    });
  }, [outbox, maybeAsked]);
  /** (Thrown away — its 버리기 here, or the tray's for the messages it took: the same text may be sent afresh, r13.) */
  const isMaybeAsked = (t: string, ids: readonly string[]) =>
    !!maybeAsked &&
    (!maybeAsked.keys.length || maybeAsked.keys.some((k) => !!outbox.get(k))) &&
    maybeAsked.text === t.trim() &&
    maybeAsked.fileIds.length === ids.length &&
    maybeAsked.fileIds.every((f) => ids.includes(f));
  const waitingNow = useRef(false);
  const setWaiting = (v: boolean) => {
    waitingNow.current = v;
    setWaitingState(v);
  };
  /**
   * A send without the outbox on its way (a shared reader's: no optimistic path, 확정 5): the composer keeps exactly
   * what it sent — read-only, nothing queued, no file in or out — until the server answers (r13).
   */
  const [holding, setHolding] = useState(false);
  /** The legacy send's guard (an Enter and a click in the same instant send once). */
  const inFlight = useRef(false);
  /**
   * What is said beside the composer: its words, then the files of a send that are not put back (#376 U3 review 3) —
   * kept by their ids and what they are (`what`), each named when it is drawn (`namedNote`), never by a name kept here.
   */
  const [error, setSaid] = useState<{ text: string; files: readonly FileNote[] } | null>(null);
  const setError = (text: string | null, files: readonly FileNote[] = []) =>
    setSaid(text || files.length ? { text: text ?? "", files } : null);
  const held = useCallback(() => outbox.heldFiles(), [outbox]);
  /**
   * Files of a send that are not put back, named when drawn (#376 U3 reviews 2 and 3, S4): each by its id, as the
   * account names it now — the list just read, or one read after it (masked since) — never by the name it was sent
   * with; none known, it is counted, not named. The composer is drawn again on every change of the account's lists.
   */
  const namedNote = ({ what, ids }: FileNote) => {
    const names = ids.flatMap((id) => {
      const n = id === undefined ? undefined : big?.lists.nameOf(id);
      return n === undefined ? [] : [n];
    });
    const rest = ids.length - names.length;
    if (!names.length) return ` (${what} ${rest}개)`;
    return ` (${what}: ${names.join(", ")}${rest ? ` 외 ${rest}개` : ""})`;
  };
  const [initialChips] = useState(() => props.initial?.chips);
  const attach = useAttachments(props.conversation, props.existingFiles, held, initialChips, {
    conversationId: props.bigConversation,
    fromNewChat: props.fromNewChat ?? false,
    undecided: props.target?.undecided,
  });
  const { onDraft, onUsed } = props;
  const restoredHere = useSyncExternalStore(outbox.subscribe, outbox.snapshot)
    .flatMap((e) => (e.restoredTo === composerId ? [e.key] : []))
    .join(",");
  useEffect(() => {
    onDraft?.({
      text,
      chips: attach.items.filter((a) => a.status === "done" && !!a.file),
      // What was put back into it goes along: sent from where it lands, it is done with there (#308).
      restored: restoredHere ? restoredHere.split(",") : [],
      ...(panel.open ? { talk: true } : {}),
    });
  }, [text, attach.items, onDraft, restoredHere, panel.open]);
  // Before anything else is drawn: the defaults coming at the same moment never take the screen away (#480).
  useLayoutEffect(() => {
    if (text || attach.items.length || talking) onUsed?.();
  }, [text, attach.items, talking, onUsed]);
  /** #308: this composer's messages (its conversation's, or its new-chat screen's). */
  const owns = (e: Outgoing) =>
    !!out && (out.draft !== null ? e.draft === out.draft : e.target === out.target);
  /** One of them on its way, not answered nor in the list yet — read from the store itself, so the guard holds
   * from the very moment a send is decided, whoever decided it (Enter, the button, "다시 보내기", the #141 queue). */
  const ownSending = () =>
    outbox.snapshot().some((e) => owns(e) && (e.state === "sending" || e.state === "held") && !e.confirmed);
  const outgoing = useSyncExternalStore(outbox.subscribe, outbox.snapshot);
  // Kept as things are now, here and on the messages it stopped (#480).
  const { stopped } = props;
  const stale = (said: string | null | undefined) =>
    stopped !== undefined && !!said && said !== stopped && STOPPED.includes(said);
  if (error && stale(error.text)) setError(stopped ?? null, error.files);
  useEffect(() => {
    for (const e of outgoing) if (stale(e.error)) outbox.patch(e.key, { error: stopped ?? null });
  });
  const sending =
    waiting || outgoing.some((e) => owns(e) && (e.state === "sending" || e.state === "held") && !e.confirmed);
  const heldOne = outgoing.find((e) => owns(e) && e.state === "held");
  /** Text or chips (uploading ones too) typed since: a refused send never comes back over them. */
  const occupied = !!text.trim() || attach.items.length > 0;
  const occupiedNow = useRef(occupied);
  // Emptied by the user: what was put back into it shows in the tray again at once (a send takes it first, see
  // deliver) — a later send of something else never takes it along.
  useEffect(() => {
    if (occupied) return;
    outbox.unrestore(composerId);
  }, [outbox, composerId, occupied]);
  useEffect(() => {
    occupiedNow.current = occupied;
  }, [occupied]);
  // What loading the page again would lose (#499): of the files, those there or on their way — not one that failed.
  const losing = useEffectEvent(
    () => !!text.trim() || attach.items.some((a) => a.status !== "failed") || voice.busy(),
  );
  useEffect(() => holdReload(() => losing()), []);
  const [deferred, setDeferred] = useState<Deferred>(IDLE);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /** As before #308 (no outbox): the text and chips go only once the server has the message. */
  const sendAndWait = async (q: Queued) => {
    if (!props.onSend) return;
    inFlight.current = true;
    setHolding(true);
    setWaiting(true);
    setError(null);
    const fileIds = [...q.fileIds];
    const took = outbox.restoredIn(composerId);
    try {
      await props.onSend(q.text.trim(), fileIds);
      setText((cur) => (cur === q.text ? "" : cur));
      attach.sent(fileIds);
      outbox.resent(composerId, took);
    } catch (e) {
      setError(errorText(e));
      // Files that are gone (deleted elsewhere, or already sent): drop their chips so the next send works.
      if (e instanceof ApiError && e.code === "invalid_attachment")
        void attach.reconcile().catch(() => undefined);
    } finally {
      inFlight.current = false;
      setHolding(false);
      setWaiting(false);
    }
  };
  /**
   * Sends exactly `q` — the text and files of this Enter, or of the queued one (#141). #308: decided here, at once:
   * the message goes into the outbox (shown in the thread), and only its text and its chips leave the composer.
   */
  /** The new chat's first send waits for its target's check (#376 review 3): this many at a time — one. */
  const checkingRef = useRef(false);
  const [checking, setChecking] = useState(false);
  /** Enter pressed while the new chat's target is read: said beside the composer until it is known. */
  const [targetHint, setTargetHint] = useState(false);
  const attachRef = useRef(attach);
  useEffect(() => {
    attachRef.current = attach;
  });
  /**
   * The composer changed (its text, files, uploads) since a check began — at all: cleared and the same words typed
   * again is another text, the user's own (#514, #687).
   */
  const edited = useRef(false);
  const chipsNow = `${attach.ready.join(",")}\u0000${attach.items.map((x) => `${x.key}:${x.status}`).join(",")}`;
  useLayoutEffect(() => {
    edited.current = true;
  }, [text, chipsNow]);
  /**
   * Sent only once the new chat's target says so (#376 review 3): its pair read again right before anything is queued
   * — changed: nothing is sent, its text stays (chips of files no longer unsent there go); the composer changed
   * meanwhile (text, files, uploads — `deferred-send`'s rule): nothing is sent either; the screen gone meanwhile:
   * nothing was stored, nothing is sent (spec ⑦).
   */
  const gated = async (fileIds: readonly string[], then: (sent: () => void) => void | Promise<void>) => {
    const gate = props.target;
    if (!gate || checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    setError(null);
    edited.current = false;
    try {
      const shown = attachRef.current.items.flatMap((x) =>
        x.status === "done" && x.file ? [x.file.id] : [],
      );
      const verdict = await gate.check(fileIds, shown);
      if (!alive.current) return;
      if (verdict !== "go") {
        attachRef.current.drop(verdict.drop);
        setError(TARGET_CHANGED_TEXT);
        return;
      }
      if (edited.current) {
        setError(TARGET_EDITED_TEXT);
        return;
      }
      await then(gate.sent);
    } finally {
      checkingRef.current = false;
      if (alive.current) setChecking(false);
    }
  };
  /** Why `q` cannot be a 토론's topic, here or as it is (#665): its button says so, and a press. */
  const noDiscussion = (q: Queued) =>
    props.research?.noDiscussion ?? topicOff(q.text, attach.uploading || q.fileIds.length > 0);
  /** What `whyNot` (chat/can-send.ts) asks of a send, or a question, as drawn. */
  const factsOf = (kind: "send" | ResearchKind, q: Queued): SendFacts => ({
    recording: talking,
    maybeAsked: isMaybeAsked(q.text, q.fileIds),
    locked: outbox.locked,
    blocked:
      kind === "send"
        ? !!props.blocked
        : !props.research || !!(kind === "research" ? props.research.disabled : noDiscussion(q)),
    empty: !q.text.trim(),
    sending,
    checking,
    busy: props.busy,
    uploading: attach.uploading,
    // (A send without the outbox is tried all the same.)
    offline: !!out && !navigator.onLine,
  });
  /** At this very moment: whether it stops here — why, said, when nothing else on the screen does. */
  const stops = (kind: "send" | ResearchKind, q: Queued): boolean => {
    const why = whyNot({
      ...factsOf(kind, q),
      recording: voice.busy(),
      sending: inFlight.current || waitingNow.current || ownSending(),
      // (The one it waited for let it through.)
      checking: false,
    });
    const said = why === "blocked" && kind === "discussion" ? noDiscussion(q) : why && SAID[why];
    if (said) setError(said);
    return !!why;
  };
  const deliver = (q: Queued) => {
    const as = props.sendAs?.();
    if (props.target) return void gated(q.fileIds, (sent) => deliverNow(q, as, sent));
    deliverNow(q, as);
  };
  /** `sent`: told once the message is queued (the new chat's first one: its pair fixed from then on). */
  const deliverNow = (q: Queued, as?: SendAs, sent?: () => void) => {
    if (stops("send", q)) return;
    if (!out) return void sendAndWait(q);
    const fileIds = [...q.fileIds];
    const chips = sentChips(attach.items, fileIds);
    // Whose conversation it is not known yet: held in the account's outbox — nothing sent, nothing shown in the thread —
    // and sent by the page once the owner is known (a deleted one: back on the new-chat screen).
    const hold = !!props.ownerUnknown;
    // What was put back into this composer (still in it: emptied, it is let go at once) goes with this send.
    const took = outbox.restoredIn(composerId);
    const key = newKey();
    const kept = outbox.add(
      {
        key,
        // The new chat: the conversation its files already belong to (made by an upload) — refused before it is made
        // again (the chip's preview), the text and those files come back there.
        target: out.target ?? chips.find((a) => a.file)?.file?.conversationId ?? null,
        draft: out.draft,
        text: q.text.trim(),
        input: q.text,
        speech: speechNote,
        fileIds,
        attachments: chips,
        composer: composerId,
      },
      hold,
      took,
    );
    if (!kept) return setError(FULL_TEXT);
    sent?.();
    setError(null);
    voice.forget();
    setText("");
    attach.sent(fileIds);
    if (!hold) void out.go(key, as);
  };
  // A send the server refused (or that failed before its request) comes back: at once if the composer is empty (no
  // text, no chips), else on "입력창으로" once it is — what was typed or attached since is never mixed in (#308).
  // #308 RY6: only this composer, still mounted, takes back by itself what it sent and the server refused (its
  // conversation still there) — everything else goes to the account's tray, never into another screen by itself.
  // Locked (the sign-in being checked again, or a write refused for another account): nothing comes back meanwhile.
  // (A conversation's composer only once it is known to be this account's — the new chat's always.)
  const writable = !!out && (out.draft !== null || !props.ownerUnknown);
  const writableNow = useRef(writable);
  useEffect(() => {
    writableNow.current = writable;
  }, [writable]);
  // Only where it can send: elsewhere (a shared reader's page, the owner not known yet) the tray has it (r12).
  const back =
    !outbox.locked && writable
      ? outgoing.find(
          (e) =>
            e.state === "refused" && e.composer === composerId && !e.gone && !e.restoredTo && restorable(e),
        )
      : undefined;
  const restoring = useRef<string | null>(null);
  const [puttingBack, setPuttingBack] = useState(false);
  /**
   * Whether a sent message may be put into this composer now — one rule for its own refusal (by itself or its
   * 입력창으로) and the tray: a composer that can send here, empty, with nothing on its way that could still clear it
   * (a 깊이 조사 question, a send without the outbox), the account not locked.
   */
  const eligible = writable && !occupied && !waiting && !outbox.locked && !talking;
  const eligibleNow = () =>
    writableNow.current &&
    alive.current &&
    !occupiedNow.current &&
    !waitingNow.current &&
    !inFlight.current &&
    !outbox.locked &&
    !voice.busy();
  /** Takes an entry back into this composer (its own refusal, or one the tray hands over): true once it is in. */
  const giveBack = async (e: Outgoing): Promise<boolean> => {
    // Only one surely not stored (#308 r11): anything possibly stored is never a second message.
    if (restoring.current || !eligibleNow() || !restorable(outbox.get(e.key))) return false;
    restoring.current = e.key;
    setPuttingBack(true);
    try {
      let chips = e.attachments;
      const note = e.error ?? "";
      const notes: FileNote[] = [];
      // Files fit only where they were uploaded: this composer's own send, or the conversation this composer is for.
      // Elsewhere (another screen, a deleted conversation) they are named, never attached here.
      const filesFit =
        !e.gone && (e.composer === composerId || (!!out && out.draft === null && out.target === e.target));
      if (chips.length && !filesFit) {
        notes.push(fileNote("다시 붙일 수 없는 파일", chips));
        chips = [];
      }
      // Refused for its files: only those still unsent here come back; the others are named. The files could not be
      // looked at: nothing is decided — kept as it is, "입력창으로" looks again.
      if (e.code === "invalid_attachment" && e.target && chips.length) {
        // The account's read (#376 U3 I3-4): the newest list — the names as it has them now.
        const list = await (
          big ? big.lists.read(e.target, undefined, filesApi.list) : filesApi.list(e.target)
        ).catch(() => null);
        if (!list) {
          outbox.patch(e.key, { error: CHECK_FILES_TEXT });
          return false;
        }
        const unsent = new Map(list.flatMap((f) => (f.messageId === null ? [[f.id, f] as const] : [])));
        const kept = chips.filter((a) => !!a.file && unsent.has(a.file.id));
        const lost = chips.filter((a) => !kept.includes(a));
        if (lost.length) notes.push(fileNote("빠진 파일", lost));
        chips = kept.map((a) => ({ ...a, file: unsent.get(a.file!.id)! }));
      }
      // Something typed or attached meanwhile (the file look-up took a while): offered by "입력창으로" instead.
      if (!eligibleNow() || !restorable(outbox.get(e.key))) return false;
      // Kept in the store all the same (#308): until this composer sends again, the user throws it away, or the
      // server accepts it — this composer may still go (the conversation found deleted, the screen left).
      outbox.markRestored(e.key, composerId);
      setDeferred(IDLE);
      setText(e.input);
      setSpeechNote(!!e.speech);
      attach.restore(chips);
      setError(note || null, notes);
      return true;
    } finally {
      restoring.current = null;
      setPuttingBack(false);
    }
  };
  const seenBack = useRef(new Set<string>());
  const onBack = useEffectEvent((e: Outgoing) => {
    if (seenBack.current.has(e.key)) return;
    seenBack.current.add(e.key);
    if (eligibleNow()) void giveBack(e);
  });
  useEffect(() => {
    if (back) onBack(back);
  }, [back]);
  // Free (the run confirmed ended, and the owner known) — not while locked (#308 RY8): the queue stays as it is until the
  // account is known again.
  const ready =
    !props.busy &&
    !props.readRun &&
    !sending &&
    !attach.uploading &&
    !props.ownerUnknown &&
    !outbox.locked &&
    !talking;
  /** What to do next (#668), pressed: the composer's own send, of these words alone — as things are at this very moment. */
  const say = useEffectEvent((words: string) => {
    if (!ready || panel.open || !eligibleNow()) return false;
    let taken = false;
    deliverNow({ text: words, fileIds: [] }, undefined, () => (taken = true));
    return taken;
  });
  const sayable = ready && eligible && !panel.open;
  // On screen (#308): the tray may hand this composer an entry, while it is empty.
  const takeFromTray = useEffectEvent((e: Outgoing) => giveBack(e));
  const slotTarget = out && out.draft === null ? out.target : null;
  useEffect(() => {
    // Usable for the tray only while nothing it sent can still clear it (a 깊이 조사 question on its way).
    outbox.setComposer(composerId, {
      target: slotTarget,
      empty: eligible,
      writable,
      take: (e) => takeFromTray(e),
      say: sayable ? (words) => say(words) : null,
    });
  }, [outbox, composerId, slotTarget, eligible, writable, sayable]);
  useEffect(() => () => outbox.setComposer(composerId, null), [outbox, composerId]);
  /** Sends the composer's text and files as a 깊이 조사 question, or its text as a 토론's topic (never queued: a plan card comes first). */
  const startResearch = async (kind: ResearchKind) => {
    // (Asked at the press alone: what it waits for then — the target's check, the new chat made — goes on as it is.)
    if (stops(kind, { text, fileIds: attach.ready })) return;
    const as = props.sendAs?.();
    // The new chat's first question: its target checked first, as a send's (#376 review 3).
    if (props.target) {
      if (props.target.reading || !attach.settled()) return setTargetHint(true);
      return void gated([...attach.ready], (sent) => startResearchNow(kind, as, sent));
    }
    await startResearchNow(kind, as);
  };
  const startResearchNow = async (kind: ResearchKind, as?: SendAs, sent?: () => void) => {
    if (!props.research || !text.trim() || voice.busy()) return;
    setWaiting(true);
    setError(null);
    const fileIds = [...attach.ready];
    // Only what it took is cleared when it is answered (#308): text put into the composer meanwhile (the tray's
    // 입력창으로) stays.
    const asked = text;
    const filesNow = () => attachRef.current.items.filter((a) => a.status === "done" && !!a.file);
    const had = filesNow();
    // What was put back into it goes with the question: taken (put into no composer) until it is answered.
    const took = outbox.restoredIn(composerId);
    outbox.researching(took, kind);
    sent?.();
    try {
      await props.research.start(text.trim(), fileIds, as, kind);
      setText((cur) => (cur === asked ? "" : cur));
      attach.sent(fileIds);
      outbox.resent(composerId, took);
    } catch (e) {
      // Refused (or failed before its request): as it was (put back again if wanted); no answer: it may be that
      // question now — copied or thrown away, and what is still in the composer unchanged is not sent again (r12).
      const how = firstOutcome(e) === "refused" ? "refused" : "unknown";
      outbox.researched(took, how);
      if (how === "unknown") setMaybeAsked({ kind, text: asked.trim(), fileIds, keys: took });
      // The new chat's conversation found deleted (#687): its files (never another one's, put in since) fit nowhere
      // else — named, as a send's coming back. (Its chips may have gone with the conversation already.)
      const lost =
        props.fromNewChat && isGone(failureOf(e))
          ? [...new Map([...had, ...filesNow()].map((a) => [a.file!.id, a])).values()].filter((a) =>
              outbox.isDeleted(a.file!.conversationId),
            )
          : [];
      attachRef.current.drop(lost.map((a) => a.file!.id));
      setError(
        askErrorText(kind, failureOf(e)),
        lost.length ? [fileNote("다시 붙일 수 없는 파일", lost)] : [],
      );
    } finally {
      setWaiting(false);
    }
  };
  const submit = () => {
    if (props.blocked || voice.refuses()) return;
    // A send without the outbox on its way: nothing else goes (nor is queued) until it is answered.
    if (!out && inFlight.current) return;
    // The new chat's target is being read (or checked), or its chips are not in yet: nothing is sent — the text stays
    // (#376 review 3, spec ⑥).
    if (checkingRef.current) return;
    if (props.target && (props.target.reading || !attach.settled())) return setTargetHint(true);
    // (Offline, as `deliverNow` sees it: said there as ever — nothing goes, nor can be read.)
    const unread = !!props.readRun && navigator.onLine;
    if (unread) props.readRun?.();
    const step = enter(deferred, {
      text,
      fileIds: attach.ready,
      sending: sending || inFlight.current || ownSending(),
      uploading: attach.uploading,
      busy: props.busy || unread,
      finishing: !!props.finishing && !unread,
    });
    setDeferred(step.next);
    if (step.send) deliver(step.send);
  };
  /** 보내기 in the panel (#655): the composer's own send, to the letter. */
  const sendHeard = () => {
    if (talk.go()) submit();
  };
  // What became of the panel's turn, whoever sent it — and anything else put into the composer meanwhile (a file, a
  // message come back): the panel goes, the recording too, and what was heard stays in the composer.
  const { open: panelOpen, going } = panel;
  const saidText = panel.heard ?? "";
  const strange = text !== saidText || attach.items.length > 0 || !out;
  useLayoutEffect(() => {
    if (!panelOpen) return;
    // (Only the outbox taking it empties the composer.)
    if (going && saidText && !text) talk.turn();
    else if (strange || (going && !checking)) {
      voice.cancel();
      talk.close();
    }
  }, [panelOpen, going, checking, saidText, text, strange, talk, voice]);
  // The app left: the microphone goes. (Words already shown stay there, for 보내기.)
  useEffect(() => {
    const away = () => {
      if (!document.hidden || !talk.snapshot().open || !voice.busy()) return;
      voice.cancel();
      talk.stopped(TALK_PAUSED);
    };
    document.addEventListener("visibilitychange", away);
    return () => document.removeEventListener("visibilitychange", away);
  }, [talk, voice]);
  const canTalk = useDictationAccess();
  const startsMeeting = useStartHere(props.meeting?.c.id, !!props.meeting?.opened);
  const noMeeting = useNoMeeting({
    spoken: talking || panel.open,
    sending: sending || holding || checking,
  });
  const tellNoMeeting = props.meeting?.no;
  useLayoutEffect(() => tellNoMeeting?.(noMeeting), [tellNoMeeting, noMeeting]);
  /** A start to listen is taken (`hears`): as drawn — 말하기 and 눌러서 말하기 are pressed only then — and at this moment. */
  const hearing = hears({ sending: sending || holding, checking, puttingBack, locked: outbox.locked });
  const hearsNow = () =>
    hears({
      sending: ownSending() || inFlight.current || waitingNow.current,
      checking: checkingRef.current,
      puttingBack: !!restoring.current,
      locked: outbox.locked,
    });
  /** 말하기: the panel in the composer's place, listening at once (#707) — or why not, or that a reply is waited for. */
  const openTalk = () => {
    if (!hearsNow()) return;
    setDeferred(IDLE);
    setError(null);
    voice.forget();
    setFocusFirst(false);
    talk.open();
    if (!props.answering) startVoice();
  };
  const replying = sending || props.busy;
  // Free again: a queued Enter goes now, as it was — only if the composer still holds it.
  const onReady = useEffectEvent(() => {
    if (outbox.locked || voice.busy()) return;
    const step = free(deferred, { text, fileIds: attach.ready });
    setDeferred(step.next);
    if (step.send) deliver(step.send);
  });
  useEffect(() => {
    if (!ready || deferred === IDLE) return;
    // A task of its own, not this effect: an edit, a stop or leaving the conversation before it cancels it.
    const t = setTimeout(onReady, 0);
    return () => clearTimeout(t);
  }, [ready, deferred]);
  // Another file in or out changes what would be sent: a queued Enter is dropped (#141). Folders dropped (#361) go the
  // same way — under the same guards — and are refused on chips of their own.
  const addFiles = (picked: Iterable<File>, folders = 0) => {
    if (holding) return;
    setDeferred(IDLE);
    attach.add(picked, folders);
  };
  // A file dropped anywhere on this screen comes here (#361): the composer on view takes it.
  useDropTarget(({ files, folders }) => addFiles(files, folders));
  const removeFile = (key: string) => {
    if (holding) return;
    setDeferred(IDLE);
    attach.remove(key);
  };
  /**
   * 🎤 (#477): not while something it holds is on its way out or in (its text would change under the words said), nor
   * while this tab records a meeting. A queued Enter is dropped.
   */
  const startVoice = () => {
    if (!hearsNow() || recorder.active()) return;
    setDeferred(IDLE);
    const { open } = talk.snapshot();
    talk.turn();
    voice.start(outbox.account, open);
  };
  const stop = props.onStop
    ? () => {
        setDeferred(IDLE);
        props.onStop?.();
      }
    : undefined;
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!e.repeat) submit();
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    // Pasted files (a screenshot, files copied in Finder) are attached; pasted text stays text.
    if (!e.clipboardData.files.length) return;
    e.preventDefault();
    addFiles(e.clipboardData.files);
  };
  // What 깊이 조사, 토론 and 보내기 look like. While it is dictated into, others that only say why nothing is sent stand there,
  // looking the same (`GoingButton`): the ones that send are new once the words are in.
  const asIs = { text, fileIds: attach.ready };
  const researchLook = props.research && {
    className: "small research-start",
    "data-testid": "research-start",
    disabled: !!whyNot(factsOf("research", asIs), true),
    title:
      props.research.disabled ??
      "입력한 질문을 깊이 조사해요: 계획을 먼저 보여 드리고, 승인하면 여러 출처를 찾아 검증한 보고서를 만들어요 (최대 30분)",
    "aria-label": props.research.disabled ? `깊이 조사 — ${props.research.disabled}` : "깊이 조사",
    children: (
      <>
        <span aria-hidden>🔬</span>
        <span className="research-label"> 깊이 조사</span>
      </>
    ),
  };
  const noTopic = noDiscussion(asIs);
  // A question whose answer was lost: said while the composer holds it — of a 토론 (#665), whatever it holds by now.
  const asAsked = isMaybeAsked(text, attach.ready);
  const lost = asAsked || maybeAsked?.kind === "discussion" ? maybeAsked : null;
  const discussionLook = props.research && {
    className: "small discussion-start",
    "data-testid": "discussion-start",
    // Why not, if it is its own reason: said at a press too — a finger finds no title.
    disabled: !noTopic && !!whyNot(factsOf("discussion", asIs), true),
    "aria-disabled": !!noTopic || undefined,
    title:
      noTopic ?? "입력한 주제로 네 사람이 따로 쓰고, 서로 따지고, 고쳐 쓰는 과정을 보여 드려요 (최대 15분)",
    "aria-label": noTopic ? `토론 — ${noTopic}` : "토론",
    children: (
      <>
        <span aria-hidden>🗣️</span>
        <span className="research-label"> 토론</span>
      </>
    ),
  };
  const sendLook = {
    className: "primary",
    disabled: !!whyNot(factsOf("send", asIs), true),
    title: props.blocked ?? (attach.uploading ? "파일을 다 올린 뒤에 보낼 수 있어요" : undefined),
    children: "보내기",
  };
  // #724: in the composer's place, as the talking panel — what is written and attached stays here.
  if (props.meeting && startsMeeting)
    return (
      <div className="composer">
        <div key="box" className="box" role="group" aria-label="회의 시작" tabIndex={-1}>
          <StartHere
            c={props.meeting.c}
            selection={props.meeting.selection}
            onClose={() => props.meeting?.open(false)}
          />
        </div>
      </div>
    );
  if (panel.open) {
    const close = () => {
      voice.cancel();
      talk.close();
    };
    return (
      <div className="composer">
        {/* The same box as below (`key`): the focus it took from a button that went stays in it. */}
        <div
          key="box"
          className="box"
          role="group"
          aria-label="말로 묻기"
          tabIndex={-1}
          data-testid="talk"
          onPointerDown={() => setPressed((n) => n + 1)}
          onKeyDown={(e) => {
            setPressed((n) => n + 1);
            // 고치기, or 취소.
            if (e.key !== "Escape" || going) return;
            if (saidText) close();
            else voice.cancel();
          }}
        >
          <TalkPanel
            state={panel}
            pressed={pressed}
            voice={voice}
            replying={replying || !!props.answering}
            askedAt={props.askedAt}
            onStop={stop}
            onSpeak={startVoice}
            mute={!writable || !canTalk || !hearing}
            onSend={() => flushSync(sendHeard)}
            onClose={close}
          />
        </div>
      </div>
    );
  }
  const talkHere =
    canTalk && writable && !props.blocked && !text && !attach.items.length && !replying && hearing;
  return (
    <div className="composer">
      {speechNote && (
        <p className="speech-note muted small" role="status" data-testid="speech-note">
          {SPEECH_NOTE}
        </p>
      )}
      {/* Files dropped on the box, or anywhere else on the screen, come through `useDropTarget` above (#361). */}
      <div
        key="box"
        className="box"
        role="group"
        aria-label="메시지 쓰기"
        tabIndex={-1}
        data-testid="composer"
      >
        <AttachmentChips items={attach.items} onRemove={removeFile} />
        <ZipNotes notes={attach.notes} onDismiss={attach.dismissNote} />
        <textarea
          ref={box}
          onPaste={onPaste}
          id={COMPOSER_INPUT}
          aria-label="메시지 입력"
          placeholder="메시지를 입력하세요 (Shift+Enter 줄바꿈)"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setDeferred(IDLE);
            voice.forget();
          }}
          onKeyDown={onKey}
          rows={2}
          // Not as it comes back from the panel: a second Enter on 고치기 would be this one's, and send.
          autoFocus={props.autoFocus && focusFirst}
          readOnly={holding || talking}
          aria-busy={holding || undefined}
        />
        <div className="bar">
          <AttachButton onPick={addFiles} />
          <VoiceInput
            voice={voice}
            start={startVoice}
            disabled={sending || holding || checking || outbox.locked}
          />
          {error && (
            <span className="error small" role="alert">
              {error.text + error.files.map(namedNote).join("")}
            </span>
          )}
          {deferred.queued && (
            <span className="muted small" role="status" data-testid="queued-send">
              답변을 마무리하는 중이에요. 끝나면 바로 보낼게요.{" "}
              <button type="button" className="ghost small" onClick={() => setDeferred(IDLE)}>
                취소
              </button>
            </span>
          )}
          {heldOne && (
            <span className="muted small" role="status" data-testid="queued-send">
              대화를 불러오는 중이에요. 불러오면 바로 보낼게요: “{heldOne.text.slice(0, 30)}
              {heldOne.text.length > 30 ? "…" : ""}”{" "}
              <button
                type="button"
                className="ghost small"
                // Not sent: back into the composer (nothing to say about it).
                onClick={() => outbox.fail(heldOne.key, "refused", "", null)}
              >
                취소
              </button>
            </span>
          )}
          {lost && (
            <span className="error small" role="alert" data-testid="research-maybe-asked">
              {ASKED_AS[lost.kind]} 보냈는지 확인하지 못했어요
              {asAsked ? " — 그대로는 다시 보내지 않아요." : "."}{" "}
              <button
                type="button"
                className="ghost small"
                onClick={() =>
                  void navigator.clipboard.writeText(asAsked ? text : lost.text).catch(() => undefined)
                }
              >
                복사
              </button>{" "}
              <button
                type="button"
                className="ghost small"
                onClick={() => {
                  // Thrown away by the user: the question, and the messages it took (the tray's rows) — together.
                  for (const k of lost.keys) outbox.remove(k);
                  setMaybeAsked(null);
                  setError(null);
                  // (What the composer holds since is not it.)
                  if (!asAsked) return;
                  setText("");
                  attach.sent([...attach.ready]);
                }}
              >
                버리기
              </button>
            </span>
          )}
          {back && (
            <span className="error small" role="alert" data-testid="send-refused">
              보내지 못했어요{back.error && ` — ${back.error}`}{" "}
              <button
                type="button"
                className="ghost small"
                disabled={!eligible}
                title={
                  occupied
                    ? "입력창(글·첨부)을 비우면 되돌릴 수 있어요"
                    : !eligible
                      ? "보내는 중인 요청이 끝나면 되돌릴 수 있어요"
                      : undefined
                }
                onClick={() => void giveBack(back)}
              >
                입력창으로
              </button>
            </span>
          )}
          {deferred.hint === "busy" && (props.busy || sending || props.readRun) && (
            <span className="muted small" role="status" data-testid="busy-hint">
              답변이 끝난 뒤에 보낼 수 있어요.
            </span>
          )}
          {deferred.hint === "uploading" && attach.uploading && (
            <span className="muted small" role="status" data-testid="upload-hint">
              파일을 다 올린 뒤에 보낼 수 있어요.
            </span>
          )}
          {targetHint && !!props.target && (props.target.reading || checking) && (
            <span className="muted small" role="status" data-testid="target-hint">
              {TARGET_READING_TEXT}
            </span>
          )}
          <span className="grow" />
          {props.chip}
          {researchLook &&
            !stop &&
            (talking ? (
              <GoingButton {...researchLook} aria-disabled onClick={() => voice.refuses()} />
            ) : (
              <button
                {...researchLook}
                type="button"
                data-sends
                onClick={() => void startResearch("research")}
              />
            ))}
          {discussionLook &&
            !stop &&
            (talking ? (
              <GoingButton {...discussionLook} aria-disabled onClick={() => voice.refuses()} />
            ) : (
              <button
                {...discussionLook}
                type="button"
                data-sends
                onClick={() => void startResearch("discussion")}
              />
            ))}
          {props.meeting && <MeetingOpen onOpen={() => props.meeting?.open(true)} no={noMeeting} />}
          {stop ? (
            <GoingButton key="stop" onClick={stop}>
              ■ 중지
            </GoingButton>
          ) : talking ? (
            <GoingButton key="held" {...sendLook} aria-disabled onClick={() => voice.refuses()} />
          ) : talkHere ? (
            <GoingButton key="talk" className="primary talk-open" data-after-panel onClick={openTalk}>
              말하기
            </GoingButton>
          ) : (
            <button {...sendLook} type="button" data-sends onClick={submit} />
          )}
        </div>
      </div>
    </div>
  );
}
