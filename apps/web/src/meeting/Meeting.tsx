import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import {
  MEETING_CODE_TEXT,
  MEETING_PRIVACY_NOTICE,
  meetingLineText,
  meetingLines,
  meetingSpeaker,
  meetingStamp,
  type ChangeSettingsRequest,
  type MeetingLine,
  type MeetingTranscript,
  type MeetingView,
} from "@agentlee/shared";
import { ApiError, errorText, meetingsApi } from "../api.js";
import { CONVERSATIONS_KEY } from "../Sidebar.js";
import { onStreamOpen } from "../build-version.js";
import { recorder, unsupportedReason } from "./recorder.js";
import { MeetingFollow, type MeetingFollowState } from "./stream.js";

/**
 * 회의록 모드 on screen (#273, desktop Chrome): the start button of the new-conversation screen, and the meeting
 * conversation's side panel — the recording bar with the input level, and the transcript followed live (stage ③:
 * server-sent events, never polled) — beside the conversation, where questions are asked while it records.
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
  failed: "실패",
};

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
      check: async (signal) => {
        try {
          await meetingsApi.view(conversationId, signal);
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            error,
            ...(error instanceof ApiError ? { status: error.status } : {}),
          };
        }
      },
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
  const qc = useQueryClient();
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
  // A piece's own code that stopped the meeting (a local transcription failure): said as the meeting's stop.
  const codeText =
    code && MEETING_CODE_TEXT[code]
      ? v?.status === "stopped" && !MEETING_CODE_TEXT[code]!.includes("멈췄")
        ? `${MEETING_CODE_TEXT[code]} — 회의를 멈췄어요. 받아쓴 내용은 남아 있어요.`
        : MEETING_CODE_TEXT[code]
      : null;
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
        <b data-testid="meeting-status">{v ? STATUS[v.status] : "…"}</b>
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
      <Transcript lines={lines} folded={folded} onFold={() => setFolded((f) => !f)} />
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
  folded,
  onFold,
}: {
  lines: readonly MeetingLine[];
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
        <p className="muted small">받아쓰기 · 화자 번호는 임시예요(회의가 끝난 뒤 다시 정리해요).</p>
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
