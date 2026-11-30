import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import {
  MEETING_CODE_TEXT,
  MEETING_PRIVACY_NOTICE,
  type ChangeSettingsRequest,
  type MeetingSegment,
  type MeetingTranscriptPiece,
  type MeetingView,
} from "@agentlee/shared";
import { errorText, meetingsApi } from "../api.js";
import { MEETING_POLL_MS, meetingPollMs } from "./poll.js";
import { CONVERSATIONS_KEY } from "../Sidebar.js";
import { recorder, unsupportedReason } from "./recorder.js";

/**
 * 회의록 모드 on screen (#273 stage ②, desktop Chrome): the start button of the new-conversation screen, and the
 * meeting conversation's recording bar and transcript list (polled; the live panel and questions come in stage ③).
 */

export const MEETINGS_KEY = ["meetings", "state"] as const;

const useRecorder = () => useSyncExternalStore(recorder.subscribe, recorder.snapshot);

/** `m분 s초` of milliseconds. */
export function minSec(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return m ? `${m}분 ${s % 60}초` : `${s % 60}초`;
}
/** `[mm:ss]` (or `[h:mm:ss]`) of milliseconds from the meeting's start. */
export function stamp(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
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
      qc.setQueryData(["meeting", made.conversation.id], made.meeting);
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

/** The meeting conversation's bar and transcript (its owner only). */
export function MeetingPanel({ conversationId }: { conversationId: string }) {
  const rec = useRecorder();
  const mine = rec?.conversationId === conversationId ? rec : null;
  const recordingHere = mine?.phase === "recording" || mine?.phase === "finishing";
  const view = useQuery({
    queryKey: ["meeting", conversationId],
    queryFn: () => meetingsApi.view(conversationId),
    refetchInterval: (q) => meetingPollMs(q.state, recordingHere),
  });
  const v = view.data;
  const transcript = useQuery({
    queryKey: ["meeting-transcript", conversationId, v?.version ?? -1],
    queryFn: () => meetingsApi.transcript(conversationId),
    enabled: !!v,
    placeholderData: keepPreviousData,
    // The newest words (`liveTail`) are not versioned: asked again while the meeting is open.
    refetchInterval: v?.status === "recording" || v?.status === "finishing" ? MEETING_POLL_MS : false,
  });
  const open = v?.status === "recording" || v?.status === "finishing";
  const now = useNow(open || recordingHere);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
      qc.setQueryData(["meeting", conversationId], await meetingsApi.stop(conversationId, "user"));
      void qc.invalidateQueries({ queryKey: MEETINGS_KEY });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setStopping(false);
    }
  };
  const finish = async () => {
    await recorder.finish();
    void qc.invalidateQueries({ queryKey: ["meeting", conversationId] });
    void qc.invalidateQueries({ queryKey: MEETINGS_KEY });
  };
  return (
    <section className="meeting" aria-label="회의 녹음" data-testid="meeting-panel">
      <div className="meeting-bar" data-testid="meeting-bar">
        <span className={`meeting-dot${open ? " live" : ""}`} aria-hidden="true" />
        <b data-testid="meeting-status">{v ? STATUS[v.status] : "…"}</b>
        <span className="muted" data-testid="meeting-elapsed">
          {minSec(elapsed)}
        </span>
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
      {view.isError && (
        <p className="notice err small" role="alert">
          {errorText(view.error)}
        </p>
      )}
      {error && (
        <p className="notice err small" role="alert">
          {error}
        </p>
      )}
      <Transcript pieces={transcript.data?.pieces ?? []} liveTail={transcript.data?.liveTail ?? []} />
    </section>
  );
}

function Transcript({
  pieces,
  liveTail,
}: {
  pieces: MeetingTranscriptPiece[];
  liveTail: { seq: number; index: number; text: string }[];
}) {
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  type Row = { key: string; s: MeetingSegment | null; note: string | null };
  // The newest words not stored yet (already masked by the server) follow their segment's stored words.
  const live = new Map(liveTail.map((l) => [`${l.seq}-${l.index}`, l.text]));
  const rows = pieces.flatMap((p): Row[] =>
    p.status === "done"
      ? p.segments.flatMap((s, i) => {
          const text = s.text + (live.get(`${p.seq}-${i}`) ?? "");
          return text ? [{ key: `${p.seq}-${i}`, s: { ...s, text }, note: null }] : [];
        })
      : p.status === "failed" || p.status === "missing"
        ? [
            {
              key: `${p.seq}-x`,
              s: null,
              note: MEETING_CODE_TEXT[p.errorCode ?? ""] ?? "이 구간은 받아쓰지 못했어요",
            },
          ]
        : [],
  );
  useEffect(() => {
    const el = box.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [rows.length]);
  return (
    <div className="meeting-transcript">
      <p className="muted small">받아쓰기 · 화자 번호는 임시예요(회의가 끝난 뒤 다시 정리해요).</p>
      <div
        className="meeting-lines"
        ref={box}
        data-testid="meeting-transcript"
        onScroll={(e) => {
          const el = e.currentTarget;
          // Scrolled up to read: the list stops following until it is at the bottom again.
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {rows.length === 0 && <p className="muted small">아직 받아쓴 내용이 없어요.</p>}
        {rows.map((r) =>
          r.s ? (
            <p key={r.key} className="meeting-line" data-testid="meeting-line">
              <span className="meeting-time">[{stamp(r.s.startMs)}]</span>{" "}
              {r.s.speaker !== null && <span className="meeting-speaker">화자 {r.s.speaker + 1}</span>}{" "}
              <span>{r.s.text}</span>
            </p>
          ) : (
            <p key={r.key} className="meeting-line muted small" data-testid="meeting-gap">
              {r.note}
            </p>
          ),
        )}
      </div>
    </div>
  );
}
