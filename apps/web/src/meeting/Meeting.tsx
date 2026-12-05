import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import {
  MEETING_CODE_TEXT,
  MEETING_FAILED_TEXT,
  MEETING_MINUTES_PROMPT,
  MEETING_PRIVACY_NOTICE,
  meetingLineText,
  meetingLines,
  meetingSpeaker,
  meetingStamp,
  type ChangeSettingsRequest,
  type MeetingLine,
  type MeetingTranscript,
  type MeetingView,
  type Message,
  type Run,
} from "@agentlee/shared";
import { errorText, meetingsApi } from "../api.js";
import { CONVERSATIONS_KEY } from "../Sidebar.js";
import { onStreamOpen } from "../build-version.js";
import { recorder, unsupportedReason } from "./recorder.js";
import { MeetingFollow, viewCheck, type MeetingFollowState } from "./stream.js";

/**
 * 회의록 모드 on screen (#273, desktop Chrome): the start button of the new-conversation screen, and the meeting
 * conversation's side panel — the recording bar with the input level, and the transcript followed live (stage ③:
 * server-sent events, never polled) — beside the conversation, where questions are asked while it records. Stage ④:
 * after 회의 종료 the bar says where the end is (화자 정리 → 회의록 작성 → 완료 · 회의록 보기, or 회의록 다시 만들기); the
 * minutes run itself is followed by the conversation like any reply (its two queries invalidated — no stream of ours).
 */

export const MEETINGS_KEY = ["meetings", "state"] as const;
/** What the live stream last delivered: the view and the whole transcript (never fetched by these keys). */
export const meetingKey = (id: string) => ["meeting", id] as const;
export const meetingTranscriptKey = (id: string) => ["meeting-transcript", id] as const;

const useRecorder = () => useSyncExternalStore(recorder.subscribe, recorder.snapshot);

/** `m분 s초` of milliseconds. */
export function minSec(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return m ? `${m}분 ${s % 60}초` : `${s % 60}초`;
}

/**
 * "🎙️ 회의록 모드로 시작" (shown only while the admin's switch is on and this account may transcribe). Checks the
 * browser first — nothing is made where it cannot record — then asks for the microphone, then makes the meeting;
 * on any failure the microphone is closed at once. A second click while starting does nothing.
 */
export function MeetingStart(props: { settings: () => Promise<ChangeSettingsRequest | undefined> }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const state = useQuery({ queryKey: MEETINGS_KEY, queryFn: meetingsApi.state });
  const [starting, setStarting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = useRef(false);
  const s = state.data;
  if (!s?.enabled) return null;
  const start = async () => {
    if (busy.current) return;
    const why = unsupportedReason();
    if (why) {
      setNotice(why);
      return;
    }
    busy.current = true;
    setStarting(true);
    setNotice(null);
    let stream: MediaStream | undefined;
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        setNotice("마이크를 쓸 수 없어요. 브라우저의 마이크 권한과 연결된 마이크를 확인해 주세요.");
        return;
      }
      const made = await meetingsApi.create(await props.settings());
      qc.setQueryData(["conversation", made.conversation.id], made.conversation);
      qc.setQueryData(meetingKey(made.conversation.id), made.meeting);
      recorder.begin(stream, {
        conversationId: made.conversation.id,
        session: made.recorderSession,
        pieceSeconds: s.pieceSeconds,
        maxSeconds: s.maxSeconds,
      });
      stream = undefined;
      void qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      void qc.invalidateQueries({ queryKey: MEETINGS_KEY });
      navigate(`/c/${made.conversation.id}`);
    } catch (e) {
      setNotice(errorText(e));
      void qc.invalidateQueries({ queryKey: MEETINGS_KEY });
    } finally {
      // Not handed to the recorder: the microphone is closed now.
      for (const t of stream?.getTracks() ?? []) t.stop();
      busy.current = false;
      setStarting(false);
    }
  };
  return (
    <div className="meeting-start" data-testid="meeting-start">
      {s.open ? (
        <button type="button" onClick={() => navigate(`/c/${s.open!.conversationId}`)}>
          🎙️ 녹음 중인 회의로 가기
        </button>
      ) : (
        <button type="button" className="primary" disabled={starting} onClick={() => void start()}>
          {starting ? "마이크 준비 중…" : "🎙️ 회의록 모드로 시작"}
        </button>
      )}
      <p className="muted small" data-testid="meeting-privacy">
        {MEETING_PRIVACY_NOTICE}
      </p>
      {notice && (
        <p className="notice warn small" role="alert" data-testid="meeting-start-notice">
          {notice}
        </p>
      )}
    </div>
  );
}

const STATUS: Record<MeetingView["status"], string> = {
  recording: "녹음 중",
  finishing: "마무리 중",
  ended: "녹음 끝",
  finalizing: "정리 중",
  done: "완료",
  stopped: "멈춤",
  failed: "회의록 실패",
};

/** The bar's state (stage ④): while `finalizing`, which step it is in. */
export function meetingStatusText(v: Pick<MeetingView, "status" | "finalPass" | "minutes">): string {
  if (v.status !== "finalizing") return STATUS[v.status];
  if (!v.finalPass) return "화자 정리 중";
  if (!v.minutes?.runId) return "회의록 작성 대기(진행 중인 답변이 끝나면 시작)";
  return "회의록 작성 중";
}

/** The transcript's header (stage ④): provisional while recording; final, or kept provisional, once it is over. */
export function transcriptHead(v: Pick<MeetingView, "status" | "finalPass"> | undefined): string {
  if (v?.finalPass === "final")
    return "받아쓰기 · 화자 구분을 마쳤어요(전체 녹음 기준). 이름은 회의록에서 추정해요.";
  if (v?.finalPass === "kept") return "받아쓰기 · 화자 번호는 임시예요(최종 정리를 하지 못했어요).";
  if (v?.status === "stopped" || v?.status === "ended") return "받아쓰기 · 화자 번호는 임시예요.";
  return "받아쓰기 · 화자 번호는 임시예요(회의가 끝난 뒤 다시 정리해요).";
}

/** What of a meeting's end the conversation follows: its minutes run and its state. */
export const minutesState = (v: Pick<MeetingView, "status" | "minutes">): string =>
  `${v.minutes?.runId ?? ""}:${v.status}`;

/**
 * The conversation is read again only when the end moved while this page followed the meeting — a minutes run named,
 * or the meeting done or failed — never for the first state the page sees.
 */
export function minutesMoved(before: string | null, now: string | null): boolean {
  if (before === null || now === null || before === now) return false;
  const [runId, status] = now.split(":");
  return !!runId || status === "done" || status === "failed";
}

/**
 * Whether the conversation as this page holds it already shows the meeting's minutes (the first state seen, PR #278
 * review r2): no minutes run — nothing to show; done — its artifact's card is in the messages; writing — the page
 * follows that run; failed — the request is in the messages and no reply is still being written. Otherwise the two
 * standard queries are read again (once: a page that already shows the card never reads again).
 */
export function minutesShown(
  qc: QueryClient,
  conversationId: string,
  v: Pick<MeetingView, "status" | "minutes">,
): boolean {
  const runId = v.minutes?.runId ?? null;
  if (!runId) return true;
  const pages = qc.getQueryData<{ pages: { items: Message[] }[] }>(["messages", conversationId])?.pages ?? [];
  const items = pages.flatMap((p) => p.items);
  if (v.status === "done")
    return items.some((m) =>
      m.parts.some((p) => p.type === "artifact_ref" && p.artifactId === v.minutes?.artifactId),
    );
  const run = qc.getQueryData<Run | null>(["active-run", conversationId]) ?? null;
  if (v.status === "finalizing") return run?.id === runId;
  if (v.status === "failed")
    return (
      items.some(
        (m) =>
          m.role === "user" && m.parts.some((p) => p.type === "text" && p.text === MEETING_MINUTES_PROMPT),
      ) &&
      !items.some((m) => m.status === "pending" || m.status === "streaming") &&
      (run === null || run.endedAt !== null)
    );
  return true;
}

/**
 * The minutes run (stage ④) is followed as any reply: when the meeting names another run (or ends), the
 * conversation's run and messages are read again — the page's own run stream takes it from there.
 */
export function followMinutes(qc: QueryClient, conversationId: string): void {
  void qc.invalidateQueries({ queryKey: ["active-run", conversationId] });
  void qc.invalidateQueries({ queryKey: ["messages", conversationId] });
}

/**
 * 회의록 다시 만들기 (stage ④, review R10): the failed attempt this page saw is sent; the answer replaces the view and
 * the live stream (ended with the failure) is opened again.
 */
export async function retryMinutes(
  qc: QueryClient,
  conversationId: string,
  attempt: number,
  reopen: () => void,
): Promise<void> {
  qc.setQueryData(meetingKey(conversationId), await meetingsApi.retryMinutes(conversationId, attempt));
  reopen();
}

/** Ticks every second while `on` (the elapsed time). */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/**
 * The meeting followed live (stage ③): each event's view and whole transcript replace what the panel shows (the
 * query cache holds them for the panel; nothing fetches them by these keys).
 */
function useMeetingFollow(conversationId: string): { state: MeetingFollowState; reopen: () => void } {
  const qc = useQueryClient();
  const [state, setState] = useState<MeetingFollowState>({ phase: "connecting" });
  const follow = useRef<MeetingFollow | null>(null);
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const f = new MeetingFollow(conversationId, {
      open: (url) => new EventSource(url),
      // The standard read (replan after review r3): its refusal stops (401/403/404), its words are the panel's.
      check: viewCheck((signal) => meetingsApi.view(conversationId, signal)),
      onData: (ev) => {
        qc.setQueryData(meetingKey(conversationId), ev.view);
        qc.setQueryData(meetingTranscriptKey(conversationId), ev.transcript);
      },
      onState: setState,
      // The stream's own headers cannot be read: its server's build is asked for when it (re)connects (#262).
      onOpen: onStreamOpen,
    });
    follow.current = f;
    f.start();
    return () => {
      f.stop();
      follow.current = null;
    };
  }, [conversationId, qc]);
  return { state, reopen: () => follow.current?.reopen() };
}

/** This tab's microphone level, read ten times a second while it records here (null: no meter to show). */
function useLevel(conversationId: string, on: boolean): number | null {
  const [level, setLevel] = useState<number | null>(null);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setLevel(recorder.level(conversationId)), 100);
    return () => {
      clearInterval(t);
      setLevel(null);
    };
  }, [conversationId, on]);
  return on ? level : null;
}

/** Narrow screens start with the transcript list folded (the bar and the composer first). */
const NARROW = "(max-width: 600px)";
const startsFolded = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia(NARROW).matches;

/** The meeting conversation's side panel (its owner only): the bar, the input level, the live transcript. */
export function MeetingPanel({ conversationId }: { conversationId: string }) {
  const rec = useRecorder();
  const mine = rec?.conversationId === conversationId ? rec : null;
  const recordingHere = mine?.phase === "recording" || mine?.phase === "finishing";
  const live = useMeetingFollow(conversationId);
  const view = useQuery<MeetingView>({
    queryKey: meetingKey(conversationId),
    queryFn: () => meetingsApi.view(conversationId),
    enabled: false,
  });
  const v = view.data;
  const transcript = useQuery<MeetingTranscript>({
    queryKey: meetingTranscriptKey(conversationId),
    queryFn: () => meetingsApi.transcript(conversationId),
    enabled: false,
  });
  const open = v?.status === "recording" || v?.status === "finishing";
  const now = useNow(open || recordingHere);
  const level = useLevel(conversationId, mine?.phase === "recording");
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [folded, setFolded] = useState(startsFolded);
  const [retrying, setRetrying] = useState(false);
  const qc = useQueryClient();
  // The minutes followed as any reply. A change seen while this page follows the meeting: the conversation read
  // again. The first state seen (PR #278 review r2): read again only when the conversation as this page holds it does
  // not show it yet — the page may have read it before the minutes began, and a done meeting's stream ends at once.
  const minutesKey = v ? minutesState(v) : null;
  const seenMinutes = useRef<string | null>(null);
  useEffect(() => {
    const before = seenMinutes.current;
    seenMinutes.current = minutesKey;
    if (before === null) {
      if (v && !minutesShown(qc, conversationId, v)) followMinutes(qc, conversationId);
    } else if (minutesMoved(before, minutesKey)) followMinutes(qc, conversationId);
  }, [minutesKey, v, qc, conversationId]);
  // This tab's clock while it records; otherwise the server's times — an ended meeting reopened later shows its
  // own length, never "until now" (review r1 P3).
  // While it records: the clock. This tab, from its microphone closing until the server has the final length (its
  // last piece still on its way, or still being taken in — `lengthFinal`): the moment it closed. Then — and in every
  // other tab once the recording is closed — the length of what was recorded, from the server, even while speaker
  // steps remain (review r6, r7, r8). A `finishing` response without it is never taken as final (review r9).
  const serverFinal = !!v && v.status !== "recording" && (v.lengthFinal === true || v.status !== "finishing");
  const elapsed =
    mine?.phase === "recording"
      ? now - mine.startedAt
      : mine?.closedAt && !serverFinal
        ? mine.closedAt - mine.startedAt
        : v?.status === "recording"
          ? now - v.startedAt
          : (v?.recordedSeconds ?? 0) * 1000;
  const code = mine?.endCode ?? v?.errorCode ?? null;
  // A piece's own code that stopped the meeting (a local transcription failure): said as the meeting's stop. Failed
  // minutes (stage ④): why, in the words for the minutes.
  const codeText =
    v?.status === "failed"
      ? (MEETING_FAILED_TEXT[code ?? ""] ?? MEETING_FAILED_TEXT.meeting_minutes_failed!)
      : code && MEETING_CODE_TEXT[code]
        ? v?.status === "stopped" && !MEETING_CODE_TEXT[code]!.includes("멈췄")
          ? `${MEETING_CODE_TEXT[code]} — 회의를 멈췄어요. 받아쓴 내용은 남아 있어요.`
          : MEETING_CODE_TEXT[code]
        : null;
  const retry = async () => {
    if (!v || retrying) return;
    setRetrying(true);
    setError(null);
    try {
      await retryMinutes(qc, conversationId, v.minutes?.attempt ?? 0, live.reopen);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setRetrying(false);
    }
  };
  const stop = async () => {
    setStopping(true);
    try {
      qc.setQueryData(meetingKey(conversationId), await meetingsApi.stop(conversationId, "user"));
      void qc.invalidateQueries({ queryKey: MEETINGS_KEY });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setStopping(false);
    }
  };
  const finish = async () => {
    await recorder.finish();
    void qc.invalidateQueries({ queryKey: MEETINGS_KEY });
  };
  const lines = transcript.data ? meetingLines(transcript.data) : [];
  return (
    <section className="meeting" aria-label="회의 녹음" data-testid="meeting-panel">
      <div className="meeting-bar" data-testid="meeting-bar">
        <span className={`meeting-dot${open ? " live" : ""}`} aria-hidden="true" />
        <b data-testid="meeting-status">{v ? meetingStatusText(v) : "…"}</b>
        <span className="muted" data-testid="meeting-elapsed">
          {minSec(elapsed)}
        </span>
        {level !== null && (
          <span
            className="meeting-level"
            role="meter"
            aria-label="마이크 입력"
            aria-valuemin={0}
            aria-valuemax={1}
            aria-valuenow={Math.min(1, level)}
            data-testid="meeting-level"
            data-level={level.toFixed(4)}
          >
            <span style={{ width: `${Math.min(100, Math.round(level * 400))}%` }} />
          </span>
        )}
        {v && (
          <span className="muted" data-testid="meeting-progress">
            {minSec(v.transcribedUntilMs)}까지 받아씀
            {v.pieces.pending > 0 ? ` · 처리 대기 ${v.pieces.pending}개` : ""}
            {(v.pieces.waiting ?? 0) > 0 ? ` · 아직 안 온 조각 ${v.pieces.waiting}개` : ""}
          </span>
        )}
        <span className="meeting-actions">
          {mine?.phase === "recording" && (
            <button
              type="button"
              className="primary"
              onClick={() => void finish()}
              data-testid="meeting-finish"
            >
              회의 종료
            </button>
          )}
          {mine?.phase === "finishing" && <span className="muted small">마지막 조각을 보내는 중…</span>}
          {v?.status === "recording" && !recordingHere && (
            <button type="button" disabled={stopping} onClick={() => void stop()} data-testid="meeting-stop">
              녹음 중단
            </button>
          )}
          {v?.status === "done" && v.minutes?.artifactId && (
            <Link
              className="meeting-minutes-link"
              to={`/a/${v.minutes.artifactId}`}
              data-testid="meeting-minutes-link"
            >
              회의록 보기
            </Link>
          )}
          {v?.status === "failed" && (
            <button
              type="button"
              className="primary"
              disabled={retrying}
              onClick={() => void retry()}
              data-testid="meeting-retry"
            >
              회의록 다시 만들기
            </button>
          )}
        </span>
      </div>
      {v?.status === "recording" && !recordingHere && (
        <p className="notice warn small" data-testid="meeting-elsewhere">
          이 창에서는 녹음하고 있지 않아요. 다른 창에서 녹음 중이거나 녹음이 끊겼어요.
        </p>
      )}
      {mine?.nearLimit && mine.phase === "recording" && (
        <p className="notice warn small" role="status">
          회의는 최대 2시간이에요. 5분 뒤 자동으로 회의를 마쳐요.
        </p>
      )}
      {codeText && (
        <p className="notice err small" role="alert" data-testid="meeting-error">
          {codeText}
        </p>
      )}
      {live.state.phase === "evicted" && (
        <p className="notice warn small" data-testid="meeting-evicted">
          다른 창에서 받아쓰기를 보고 있어요 ·{" "}
          <button type="button" className="small" onClick={live.reopen} data-testid="meeting-reopen">
            다시 보기
          </button>
        </p>
      )}
      {live.state.phase === "refused" && (
        <p className="notice err small" role="alert" data-testid="meeting-refused">
          {errorText(live.state.error)}
        </p>
      )}
      {live.state.phase === "retrying" && (
        <p className="muted small" role="status" data-testid="meeting-reconnecting">
          받아쓰기 연결을 다시 잇는 중…
        </p>
      )}
      {error && (
        <p className="notice err small" role="alert">
          {error}
        </p>
      )}
      <Transcript
        lines={lines}
        head={transcriptHead(v)}
        folded={folded}
        onFold={() => setFolded((f) => !f)}
      />
    </section>
  );
}

/** The list is at its bottom (within a few pixels): it follows new words; scrolled up to read, it does not. */
export const atBottom = (el: { scrollHeight: number; scrollTop: number; clientHeight: number }) =>
  el.scrollHeight - el.scrollTop - el.clientHeight < 24;

/**
 * What changes when the list grows: its lines and the length of its last one — the newest words often lengthen the
 * line they belong to (review R10), not only add one.
 */
export const followKey = (lines: readonly MeetingLine[]): string => {
  const last = lines.at(-1);
  return `${lines.length}:${last?.id ?? ""}:${last?.kind === "speech" ? last.text.length : 0}`;
};

function Transcript({
  lines,
  head,
  folded,
  onFold,
}: {
  lines: readonly MeetingLine[];
  head: string;
  folded: boolean;
  onFold: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const key = followKey(lines);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [key, folded]);
  return (
    <div className="meeting-transcript">
      <div className="meeting-transcript-head">
        <p className="muted small" data-testid="meeting-transcript-head">
          {head}
        </p>
        <button
          type="button"
          className="ghost small"
          aria-expanded={!folded}
          onClick={onFold}
          data-testid="meeting-fold"
        >
          {folded ? "받아쓰기 펼치기" : "받아쓰기 접기"}
        </button>
      </div>
      {!folded && (
        <div
          className="meeting-lines"
          ref={box}
          data-testid="meeting-transcript"
          onScroll={(e) => {
            // Scrolled up to read: the list stops following until it is at the bottom again.
            follow.current = atBottom(e.currentTarget);
          }}
        >
          {lines.length === 0 && <p className="muted small">아직 받아쓴 내용이 없어요.</p>}
          {lines.map((l) =>
            l.kind === "speech" ? (
              <p key={l.id} className="meeting-line" data-testid="meeting-line">
                <span className="meeting-time">[{meetingStamp(l.startMs)}]</span>{" "}
                {l.speaker !== null && <span className="meeting-speaker">{meetingSpeaker(l.speaker)}</span>}{" "}
                <span>{l.text}</span>
              </p>
            ) : (
              // The same words the model reads (`[--:--] (조각 n …)`): which piece, and whether only its end failed.
              <p key={`${l.id}-${l.kind}`} className="meeting-line muted small" data-testid="meeting-gap">
                {meetingLineText(l)}
              </p>
            ),
          )}
        </div>
      )}
    </div>
  );
}
