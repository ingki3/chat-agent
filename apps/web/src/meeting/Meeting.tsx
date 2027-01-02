import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import {
  MEETING_CLOSED,
  MEETING_CODE_TEXT,
  MEETING_ERRORS,
  MEETING_FAILED_TEXT,
  MEETING_LANG_TEXT,
  MEETING_PLACE_TEXT,
  MEETING_PLACES,
  MEETING_PRIVACY_NOTICE,
  MEETING_PROVISIONAL_OFF_TEXT,
  MEETING_SOURCE_LANGS,
  MEETING_TARGET_LANGS,
  MEETING_TRANSLATION_HALTED,
  MEETING_TRANSLATION_NOTICE,
  meetingTranslationHaltText,
  MEETING_TRANSLATION_TEXT,
  meetingLineText,
  meetingLines,
  meetingStamp,
  type ChangeSettingsRequest,
  type ChatSettings,
  type MeetingLine,
  type MeetingLineTranslation,
  type MeetingPlace,
  type MeetingProvisional,
  type MeetingSourceLang,
  type MeetingTargetLang,
  type MeetingTranscript,
  type MeetingView,
  type RuntimeId,
} from "@agentlee/shared";
import { ApiError, errorCode, errorText, meetingsApi } from "../api.js";
import { CONVERSATIONS_KEY } from "../Sidebar.js";
import { onStreamOpen } from "../build-version.js";
import { firstOutcome, useOutbox } from "../chat/outbox.js";
import { conversationChanged, rereadQuery } from "../chat/reread.js";
import {
  recorder,
  Start,
  unsupportedReason,
  WEB_END_TEXT,
  WEB_FAIL_TEXT,
  type RecorderState,
  type StartFailure,
} from "./recorder.js";
import {
  CaptureError,
  captureFailureText,
  hasMic,
  isSystem,
  openSource,
  systemAudioSupport,
  tabAudioSupport,
  type Levels,
  type Source,
  type SourceMode,
} from "./capture.js";
import { SpeakerNames, speakerShown, type Naming } from "./SpeakerNames.js";
import { MeetingFollow, viewCheck, type MeetingFollowState } from "./stream.js";

/**
 * 회의록 모드 on screen (#273, desktop Chrome): the start button of the new-conversation screen, and the meeting
 * conversation's side panel — the recording bar with the input level, and the transcript followed live (stage ③:
 * server-sent events, never polled) — beside the conversation, where questions are asked while it records. Stage ④:
 * after 회의 종료 the bar says where the end is (화자 정리 → 회의록 작성 → 완료 · 회의록 보기, or 회의록 다시 만들기); the
 * minutes run itself is followed by the conversation like any reply (its two queries invalidated — no stream of ours).
 */

export const MEETINGS_KEY = ["meetings", "state"] as const;
/** Whether the chip's current choice could be translated (#287, PR #289 r2): one entry per choice. */
export const translationAccessKey = (s: ChatSettings | null | undefined) =>
  [
    "meetings",
    "translation-access",
    s?.runtime ?? null,
    s?.model ?? null,
    s?.effort ?? null,
    s?.useShared ?? null,
  ] as const;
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
 * The start (#277, review R3, R8): the chosen sources opened — the share first in the tab modes, the click's user
 * activation — then the meeting made and handed to the recorder with them. What is opened is the recorder's `start`
 * from the moment it is there (#724), closed by it on any failure and when its account leaves; never closed here.
 */
export async function startMeeting<T>(
  mode: SourceMode,
  {
    make,
    hand,
    open = openSource,
    start = new Start(),
  }: {
    make: () => Promise<T>;
    hand: (source: Source, made: T) => void;
    open?: typeof openSource;
    start?: Start;
  },
): Promise<T> {
  try {
    start.hold(await open(mode, undefined, start.signal));
    const made = await make();
    start.give((source) => hand(source, made));
    return made;
  } finally {
    start.close();
  }
}

/** 실시간 번역 (#287): why translation cannot be turned on, in words (a fixed code's text, or a general one). */
export const translationReasonText = (code: string | null | undefined): string =>
  START_CHECK_TEXT[code ?? ""] ??
  MEETING_TRANSLATION_TEXT[code ?? ""] ??
  MEETING_TRANSLATION_TEXT.meeting_translation_unavailable!;

/**
 * The start screen's own states while it asks about the chip's current choice (PR #289 replan RA9): never the default
 * connection's answer instead — still asking, or the asking failed.
 */
export const START_CHECKING = "start_translation_checking";
export const START_CHECK_FAILED = "start_translation_check_failed";
const START_CHECK_TEXT: Record<string, string> = {
  [START_CHECKING]: "이 선택으로 번역할 수 있는지 확인하는 중이에요.",
  [START_CHECK_FAILED]: "이 선택으로 번역할 수 있는지 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.",
};

/**
 * Why the start screen's translation choice is off (#287): the chip's runtime is not Claude, or the server says this
 * account cannot use Haiku 5.5 on its Claude connection (an older server that says nothing: off too). Null: on.
 */
export function startTranslationReason(
  runtime: RuntimeId | null | undefined,
  access: { available: boolean; reason: string | null } | undefined,
): string | null {
  if (runtime && runtime !== "claude-code") return "meeting_translation_runtime";
  if (!access) return "meeting_translation_unavailable";
  return access.available ? null : (access.reason ?? "meeting_translation_unavailable");
}

/** A line's translation as the panel words it: its text, or 번역 중 / 번역 실패. */
export const translationText = (t: MeetingLineTranslation): string =>
  "text" in t ? t.text : t.state === "pending" ? "번역 중" : "번역 실패";

/** The '번역 숨기기' choice: this browser's own convenience (kept where the browser allows it). */
const HIDE_KEY = "agentlee.meeting.hideTranslation";
function readHide(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(HIDE_KEY) === "1";
  } catch {
    return false;
  }
}
function useHideTranslation(): [boolean, () => void] {
  const [hide, setHide] = useState(readHide);
  const toggle = () =>
    setHide((h) => {
      try {
        if (!h) localStorage.setItem(HIDE_KEY, "1");
        else localStorage.removeItem(HIDE_KEY);
      } catch {
        // kept for this page only
      }
      return !h;
    });
  return [hide, toggle];
}

const SOURCES: { mode: SourceMode; label: string; help: string }[] = [
  { mode: "mic", label: "마이크", help: "이 기기 마이크로 녹음해요." },
  { mode: "tab_mic", label: "회의 탭 + 마이크", help: "회의 탭의 소리와 내 마이크를 함께 녹음해요." },
  { mode: "tab", label: "회의 탭만", help: "회의 탭의 소리만 녹음해요." },
  {
    mode: "system_mic",
    label: "시스템 소리 + 마이크",
    help: "이 Mac에서 나는 소리 전체와 내 마이크를 함께 녹음해요.",
  },
  { mode: "system", label: "시스템 소리만", help: "이 Mac에서 나는 소리 전체를 녹음해요." },
];

/** Whether two choices of the chip go to the same connection (#724): what translation is started on. */
const sameConnection = (a: ChatSettings | null, b: ChatSettings | null) =>
  a?.runtime === b?.runtime && a?.useShared === b?.useShared;

/** The start whose answer was lost (#724): whether the meeting began is the conversation's to show. */
export const START_LOST = "start_lost";
const START_LOST_TEXT =
  "회의가 시작됐는지 확인하지 못했어요. 이 대화에 회의 카드가 생겼으면 '녹음 중단'을 누르고, 새 대화에서 다시 시작해 주세요.";

/**
 * #724: what a failed start `here` says, in its panel and in the bar alike. A refusal of a meeting — whatever its status,
 * a full disk's 507 too — is the server's own word that nothing was made: its reason. Lost: no such word came.
 */
export function hereFailure(e: unknown): StartFailure {
  const code = errorCode(e);
  const said =
    code === "account_unsure" ||
    (e instanceof ApiError && Object.hasOwn(MEETING_ERRORS, code)) ||
    firstOutcome(e) === "refused";
  return said ? { code, text: errorText(e) } : { code: START_LOST, text: START_LOST_TEXT };
}

/**
 * "🎙️ 회의록 모드로 시작" (shown only while the admin's switch is on and this account may transcribe). Checks the
 * browser first — nothing is made where it cannot record — then opens the chosen sound source (#277: the microphone,
 * the meeting tab or — #301 — the system's sound, with the microphone or alone), then makes the meeting; on any
 * failure what was opened is closed at once. A second click while starting does nothing. The choice is not remembered: the microphone each time.
 *
 * `here` (#724): the same in a used conversation, in its composer's place — it goes on when the screen is left, and its
 * answer is that conversation's whatever is on screen by then.
 */
export function MeetingStart(props: {
  here?: { id: string; onClose: () => void };
  settings?: () => Promise<ChangeSettingsRequest | undefined>;
  /** The chip's runtime now (#287: translation only on Claude). */
  runtime?: RuntimeId | null | undefined;
  /**
   * The chip's whole choice now (PR #289 r2): whether translation can be turned on is asked for it — the connection
   * it would use (공용으로 쓰기 too), its Haiku and its limit — and asked again whenever it changes.
   */
  selection?: ChatSettings | null | undefined;
  /**
   * The chip's choice is still being computed by the server (a runtime picked before the defaults came, #312): 확인 중
   * — never the defaults' answer meanwhile; asked for the confirmed settings once they come.
   */
  checking?: boolean | undefined;
  /** Nothing can be started now (#480; the page says why, once): no sound source is opened. */
  blocked?: boolean | undefined;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const state = useQuery({ queryKey: MEETINGS_KEY, queryFn: meetingsApi.state });
  const { here } = props;
  const now = props.selection ?? null;
  // `here`: the choice shown as the panel was opened.
  const [opened] = useState(now);
  const sel = here ? opened : now;
  const access = useQuery({
    queryKey: translationAccessKey(sel),
    queryFn: () => meetingsApi.translationAccess(sel),
    enabled: !!state.data?.enabled && !props.checking && (!sel || sel.runtime === "claude-code"),
  });
  const conversationId = here?.id ?? null;
  const shown = useSyncExternalStore(recorder.subscribe, recorder.starting);
  const starting = !!shown && !shown.failed;
  const failed = shown?.conversationId === conversationId ? shown.failed : undefined;
  // Told here: not again by the bar once this screen is left. (`StartHere` does so for its own.)
  const told = !!failed && !here;
  useEffect(() => (told ? recorder.forget : undefined), [told]);
  const [mode, setMode] = useState<SourceMode>("mic");
  // #287: the source language (fixed for the meeting) and the translation (off by default).
  const [sourceLang, setSourceLang] = useState<MeetingSourceLang>("ko");
  const [targetLang, setTargetLang] = useState<MeetingTargetLang | null>(null);
  // #465: where it is held (fixed for the meeting).
  const [place, setPlace] = useState<MeetingPlace>("usual");
  const outbox = useOutbox();
  const s = state.data;
  // (An open panel stays when the switch goes off: the server says so to a press, and it can be closed.)
  if (!s || !(s.enabled || here)) return null;
  // The chip's own choice is asked about (RA9): its answer, or 확인 중 / 확인 실패 — never the default's meanwhile.
  const claudeChoice = !!sel && sel.runtime === "claude-code";
  const choiceAccess = props.checking
    ? { available: false, reason: START_CHECKING }
    : !claudeChoice
      ? s.translation
      : access.isError
        ? { available: false, reason: START_CHECK_FAILED }
        : access.data === undefined
          ? { available: false, reason: START_CHECKING }
          : (access.data ?? { available: false, reason: START_CHECK_FAILED });
  const noTranslation = startTranslationReason(props.runtime ?? sel?.runtime, choiceAccess);
  // With translation, no start on a connection other than the one shown: the panel is opened again first.
  const unseen =
    !!here &&
    !noTranslation &&
    targetLang !== null &&
    (!sameConnection(opened, now) || failed?.code === "meeting_connection_changed");
  const notice = unseen ? MEETING_ERRORS.meeting_connection_changed : failed?.text;
  // Lock L3: standard features only; where they are missing the tab's or the system's choices are off and say why.
  const noTab = tabAudioSupport();
  const noSystem = systemAudioSupport();
  const offOf = (m: SourceMode) => (m === "mic" ? null : isSystem(m) ? noSystem : noTab);
  // #301 (C9): the sign-in may be another's now (or is being read again) — nothing is started for it.
  const checkAccount = () => {
    if (!outbox.sure) throw new ApiError(0, "account_unsure");
  };
  const start = async () => {
    const mine = props.blocked ? null : recorder.press(outbox.account, conversationId);
    if (!mine) return;
    const why = unsupportedReason() ?? offOf(mode);
    if (why) {
      recorder.end(mine, { code: "unsupported", text: why });
      return;
    }
    try {
      const made = await startMeeting(mode, {
        start: mine,
        make: async () => {
          const settings = await props.settings?.();
          checkAccount();
          const langs = { sourceLang, targetLang: noTranslation ? null : targetLang, place };
          if (!here) return meetingsApi.create(settings, langs, outbox.account);
          // The connection choice this page showed: the server starts translation with no other.
          const choice = { ...langs, useShared: sel?.useShared ?? null };
          return meetingsApi.startHere(here.id, choice, outbox.account);
        },
        hand: (source, m) => {
          checkAccount();
          if (here) void conversationChanged(qc, m.conversation, ["kind", "meetingCardId", "meetingCardSeq"]);
          else qc.setQueryData(["conversation", m.conversation.id], m.conversation);
          qc.setQueryData(meetingKey(m.conversation.id), m.meeting);
          recorder.begin(source, {
            conversationId: m.conversation.id,
            account: outbox.account,
            session: m.recorderSession,
            pieceSeconds: s.pieceSeconds,
            maxSeconds: s.maxSeconds,
          });
        },
      });
      void qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      void qc.invalidateQueries({ queryKey: MEETINGS_KEY });
      if (here) {
        // Its card is a message the list does not have yet.
        void rereadQuery(qc, ["messages", here.id]);
        here.onClose();
      } else navigate(`/c/${made.conversation.id}`);
      recorder.end(mine, null);
    } catch (e) {
      if (e instanceof CaptureError) {
        recorder.end(mine, { code: e.kind, text: captureFailureText(e.kind, mode) });
        return;
      }
      const code = errorCode(e);
      const failure = here ? hereFailure(e) : { code, text: errorText(e) };
      // (Blocked meanwhile: said by the page, #480.)
      if (!recorder.end(mine, code === "runtime_not_chosen" ? null : failure)) return;
      void qc.invalidateQueries({ queryKey: MEETINGS_KEY });
      // It may have begun there, or the conversation is not what this page knew: read as it is now.
      if (here) for (const key of ["conversation", "messages"]) void rereadQuery(qc, [key, here.id]);
    }
  };
  return (
    <div className={`meeting-start${here ? " here" : ""}`} data-testid="meeting-start">
      {here && <h3>🎙️ 이 대화에서 회의 시작</h3>}
      {s.open && !here ? (
        <button type="button" onClick={() => navigate(`/c/${s.open!.conversationId}`)}>
          🎙️ 녹음 중인 회의로 가기
        </button>
      ) : (
        <>
          {!here && (
            <button type="button" className="primary" disabled={starting} onClick={() => void start()}>
              {starting
                ? `${mode === "mic" ? "마이크" : isSystem(mode) ? "시스템 소리" : "회의 탭"} 준비 중…`
                : "🎙️ 회의록 모드로 시작"}
            </button>
          )}
          {here && (
            <fieldset className="meeting-langs" disabled={starting}>
              <label className="small">
                소리{" "}
                <select
                  value={mode}
                  onChange={(e) => setMode(e.target.value as SourceMode)}
                  data-testid="meeting-source-choice"
                >
                  {SOURCES.map((o) => (
                    <option key={o.mode} value={o.mode} disabled={!!offOf(o.mode)}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="muted small">
                {SOURCES.find((o) => o.mode === mode)!.help}
                {isSystem(mode) && " 공유 창에서 전체 화면을 고르고 '시스템 오디오 공유'를 켜 주세요."}
                {(noTab ?? noSystem) && ` ${noTab ?? noSystem}.`} 녹음 사실을 참석자에게 알려 주세요.
              </p>
            </fieldset>
          )}
          <fieldset
            className="meeting-source"
            data-testid="meeting-source"
            disabled={starting}
            hidden={!!here}
          >
            <legend className="small">소리 출처</legend>
            {SOURCES.map((o) => (
              <label key={o.mode} className="meeting-source-option small">
                <input
                  type="radio"
                  name="meeting-source"
                  value={o.mode}
                  checked={mode === o.mode}
                  disabled={!!offOf(o.mode)}
                  onChange={() => setMode(o.mode)}
                  data-testid={`meeting-source-${o.mode}`}
                />{" "}
                <b>{o.label}</b> <span className="muted">{o.help}</span>
              </label>
            ))}
            <p className="muted small" data-testid="meeting-source-hint">
              Chrome 탭 회의의 상대 목소리는 &apos;회의 탭 + 마이크&apos;로 받아요.
            </p>
            {noTab && (
              <p className="muted small" data-testid="meeting-source-unsupported">
                {noTab}
              </p>
            )}
            <p className="muted small" data-testid="meeting-source-system-hint">
              {noSystem ??
                "'시스템 소리'는 공유 창에서 전체 화면을 고르고 '시스템 오디오 공유'를 켜야 녹음돼요. 알림, 다른 앱, 이 페이지의 소리도 녹음될 수 있어요. 시작한 뒤 '시스템 소리' 막대가 움직이는지 봐 주세요."}
            </p>
            <p className="muted small" data-testid="meeting-source-echo">
              스피커로 들으면 상대 목소리가 마이크에도 들어갈 수 있어요. 이어폰을 쓰면 더 깨끗해요.
            </p>
            <p className="muted small" data-testid="meeting-source-consent">
              다른 참석자의 목소리도 녹음돼요. 녹음 사실을 참석자에게 알려 주세요.
            </p>
          </fieldset>
          <fieldset className="meeting-langs" data-testid="meeting-place" disabled={starting}>
            <legend className="small">회의 환경</legend>
            <label className="small">
              장소{" "}
              <select
                value={place}
                onChange={(e) => setPlace(e.target.value as MeetingPlace)}
                data-testid="meeting-place-choice"
              >
                {MEETING_PLACES.map((p) => (
                  <option key={p} value={p}>
                    {MEETING_PLACE_TEXT[p].label}
                  </option>
                ))}
              </select>
            </label>
            <p className="muted small" data-testid="meeting-place-help">
              {MEETING_PLACE_TEXT[place].help}
            </p>
          </fieldset>
          <fieldset className="meeting-langs" data-testid="meeting-langs" disabled={starting}>
            <legend className="small">언어</legend>
            <label className="small">
              원문 언어{" "}
              <select
                value={sourceLang}
                onChange={(e) => setSourceLang(e.target.value as MeetingSourceLang)}
                data-testid="meeting-source-lang"
              >
                {MEETING_SOURCE_LANGS.map((l) => (
                  <option key={l} value={l}>
                    {MEETING_LANG_TEXT[l]}
                  </option>
                ))}
              </select>
            </label>
            <label className="small">
              번역{" "}
              <select
                value={noTranslation ? "" : (targetLang ?? "")}
                disabled={!!noTranslation}
                onChange={(e) => setTargetLang((e.target.value || null) as MeetingTargetLang | null)}
                data-testid="meeting-target-lang"
              >
                <option value="">끔</option>
                {MEETING_TARGET_LANGS.map((l) => (
                  <option key={l} value={l}>
                    {MEETING_LANG_TEXT[l]}
                  </option>
                ))}
              </select>
            </label>
            {noTranslation ? (
              <p className="muted small" data-testid="meeting-translation-reason">
                {translationReasonText(noTranslation)}
              </p>
            ) : (
              <p className="muted small" data-testid="meeting-translation-notice">
                {MEETING_TRANSLATION_NOTICE}
              </p>
            )}
            {!noTranslation && targetLang !== null && targetLang === sourceLang && (
              <p className="muted small" data-testid="meeting-translation-same">
                원문과 같은 언어는 번역하지 않아요.
              </p>
            )}
          </fieldset>
        </>
      )}
      {here && (
        <p className="small" data-testid="meeting-here-private">
          🔒 회의를 넣으면 이 대화는 <b>나만 볼 수 있어요</b>. 대화를 통째로 공유할 수 없고, 다 쓴 회의록은
          따로 공유할 수 있어요.
        </p>
      )}
      <p className="muted small" data-testid="meeting-privacy">
        {MEETING_PRIVACY_NOTICE}
      </p>
      {notice && (
        <p className="notice warn small" role="alert" data-testid="meeting-start-notice">
          {notice}
        </p>
      )}
      {here && (
        <div className="meeting-here-actions">
          <button
            type="button"
            className="primary"
            disabled={starting || unseen}
            onClick={() => void start()}
          >
            {starting ? "시작하는 중…" : "녹음 시작"}
          </button>
          <button type="button" className="ghost" disabled={starting} onClick={here.onClose}>
            취소
          </button>
        </div>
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
    return "받아쓰기 · 화자 구분을 마쳤어요(전체 녹음 기준). 이름은 회의록을 만들 때 대화에서 찾아요.";
  if (v?.finalPass === "kept") return "받아쓰기 · 화자 번호는 임시예요(최종 정리를 하지 못했어요).";
  if (v?.status === "stopped" || v?.status === "ended") return "받아쓰기 · 화자 번호는 임시예요.";
  return "받아쓰기 · 화자 번호는 임시예요(회의가 끝난 뒤 다시 정리해요).";
}

/** The minutes' state as the page applies it (PR #278 replan RP2): status, attempt, run, artifact. */
export const minutesKeyOf = (v: Pick<MeetingView, "status" | "minutes">): string =>
  [v.status, v.minutes?.attempt ?? 0, v.minutes?.runId ?? "", v.minutes?.artifactId ?? ""].join(":");

/**
 * The conversation is read again when the minutes' state differs from the one last applied — the first state seen
 * too, unless the meeting still records then (nothing of the minutes yet). No guess from what the cache holds.
 */
export function minutesChanged(applied: string | null, v: Pick<MeetingView, "status" | "minutes">): boolean {
  // Only the first state seen is let go while it records (PR #278 review r4 P3); after that, any other key is a change.
  if (applied === null) return v.status !== "recording" && v.status !== "finishing";
  return minutesKeyOf(v) !== applied;
}

/**
 * The minutes run (stage ④) is followed as any reply: the conversation's messages and run read again — a read under
 * way cancelled and started anew (it may have begun before the minutes did) — and the page's own run stream takes it
 * from there.
 */
export function followMinutes(qc: QueryClient, conversationId: string): void {
  for (const queryKey of [
    ["messages", conversationId],
    ["active-run", conversationId],
  ]) {
    // `cancelRefetch` alone joins a first read still under way (no data yet) instead of starting anew: cancelled first.
    void qc
      .cancelQueries({ queryKey })
      .then(() => qc.refetchQueries({ queryKey }, { cancelRefetch: true }))
      .catch(() => undefined);
  }
}

/**
 * The one way an answer about a meeting under way becomes the state shown (#660): dropped when another state came after
 * it was asked for — the stream's are newer, or bring this one's change next. (The stream's own: `useMeetingFollow`.)
 */
export async function takeAnswer(
  qc: QueryClient,
  conversationId: string,
  ask: () => Promise<MeetingView>,
): Promise<void> {
  const key = meetingKey(conversationId);
  const taken = () => qc.getQueryState(key)?.dataUpdateCount ?? 0;
  const before = taken();
  const view = await ask();
  if (taken() === before) qc.setQueryData(key, view);
}

/**
 * 회의록 다시 만들기 (stage ④, review R10): the failed attempt this page saw is sent. The answer is taken as any other
 * (`takeAnswer`: dropped when another state came meanwhile), and the live stream (ended with the failure) is opened
 * again: its first state tells of the next attempt either way.
 */
export async function retryMinutes(
  qc: QueryClient,
  conversationId: string,
  attempt: number,
  reopen: () => void,
): Promise<void> {
  await takeAnswer(qc, conversationId, () => meetingsApi.retryMinutes(conversationId, attempt));
  reopen();
}

/** #660: 회의록 다시 만들기, pressed on attempt `pressed` (null: not), is under way until a later attempt is shown. */
export const retryPending = (pressed: number | null, v: Pick<MeetingView, "minutes"> | undefined): boolean =>
  pressed !== null && (v?.minutes?.attempt ?? 0) <= pressed;

/** Ticks every second while `on` (the elapsed time). */
export function useNow(on: boolean): number {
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
function useMeetingFollow(
  conversationId: string,
  onSnapshot?: (t: MeetingTranscript, v: MeetingView) => void,
): { state: MeetingFollowState; reopen: () => void; provisional: StreamProvisional | null } {
  const qc = useQueryClient();
  // This panel's own subscription's snapshots (PR #289 r11 — the follower already drops another connection's).
  const snapshot = useRef(onSnapshot);
  useEffect(() => {
    snapshot.current = onSnapshot;
  });
  const [state, setState] = useState<MeetingFollowState>({ phase: "connecting" });
  // #286 stage 2: the provisional text of this subscription's last snapshot — the stream's only (never the query cache
  // or the translation's source) — with that snapshot's transcript (PR #293 r14: shown only beside that very one);
  // gone with the connection (`onDrop`).
  const [provisional, setProvisional] = useState<StreamProvisional | null>(null);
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
        snapshot.current?.(ev.transcript, ev.view);
        setProvisional(ev.provisional ? { p: ev.provisional, transcript: ev.transcript } : null);
      },
      onState: setState,
      onDrop: () => setProvisional(null),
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
  return { state, reopen: () => follow.current?.reopen(), provisional };
}

/** A snapshot's provisional text with the transcript it was masked with (PR #293 r14). */
export type StreamProvisional = { p: MeetingProvisional; transcript: MeetingTranscript };

/**
 * Whether the transcript the list shows is the one of the provisional text's own snapshot (PR #293 r14): the server
 * masked the held words and the provisional text together, in that snapshot — beside any other transcript (a read of
 * its own, the cache written by something else) the text is not shown; the next snapshot brings both again. Compared
 * by content (the query cache keeps its own objects).
 */
export function sameSnapshot(
  shown: MeetingTranscript | undefined,
  own: MeetingTranscript | undefined,
): boolean {
  if (!shown || !own) return false;
  return shown === own || JSON.stringify(shown) === JSON.stringify(own);
}

/**
 * What the panel shows of a snapshot's provisional text (PR #293 r14): its text only beside its own snapshot's
 * transcript (`own` — `sameSnapshot`), its off notice whatever the list; then `shownProvisional`'s rules.
 */
export function panelProvisional(
  stream: StreamProvisional | null,
  own: boolean,
  v: Pick<MeetingView, "status"> | undefined,
  mine: Pick<RecorderState, "phase"> | null,
): { text: string; off: boolean; translation?: string } {
  const p = stream?.p ?? null;
  return shownProvisional(p && !own ? { text: "", ...(p.off ? { off: true } : {}) } : p, v, mine);
}

/**
 * The provisional text the panel shows (#286 stage 2 — the server's one string, drawn as it is: replan 3, RT8), and
 * whether the lines are off for this meeting (PR #293 r10): the stream's, only while the meeting records — never once
 * this tab's own recording is being finished (or ended), whatever comes late.
 */
export function shownProvisional(
  p: MeetingProvisional | null,
  v: Pick<MeetingView, "status"> | undefined,
  mine: Pick<RecorderState, "phase"> | null,
): { text: string; off: boolean; translation?: string } {
  const none = { text: "", off: false };
  if (!p || v?.status !== "recording") return none;
  if (mine && mine.phase !== "recording") return none;
  // #300 (A4): its provisional translation only with its text (the same snapshot, the same rules).
  return {
    text: p.text,
    off: p.off === true && !p.text,
    ...(p.text && p.translation ? { translation: p.translation } : {}),
  };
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

/** This tab's sources' levels (#277 tab modes), read ten times a second while it records here (null: none to show). */
function useLevels(conversationId: string, on: boolean): Levels | null {
  const [levels, setLevels] = useState<Levels | null>(null);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setLevels(recorder.levels(conversationId)), 100);
    return () => {
      clearInterval(t);
      setLevels(null);
    };
  }, [conversationId, on]);
  return on ? levels : null;
}

/** `mm:ss` of milliseconds — whole minutes, however many (review R9: `60:00` at an hour). */
export function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** The '탭 소리 끊김(mm:ss)' ('시스템 소리 …') note of a recording with the microphone (from its start), or null. */
export const tabLostText = (
  r:
    | (Pick<RecorderState, "startedAt" | "tabLostAt"> & Partial<Pick<RecorderState, "source">>)
    | null
    | undefined,
) =>
  r?.tabLostAt == null
    ? null
    : `${r.source && isSystem(r.source) ? "시스템" : "탭"} 소리 끊김(${mmss(r.tabLostAt - r.startedAt)})`;

/**
 * The code the panel words (review R7): this tab's recording's own code first — but the page's own end codes
 * (`WEB_END_TEXT`, never sent) only once its normal finish was taken and the server did not stop or fail it; otherwise
 * the server's. A tab recording (#277, review r1 P2) also yields to the server's reason for a stopped or failed
 * meeting — unless that is the stop this tab sent itself; the microphone mode keeps its order (lock L2).
 */
export function endText(
  mine:
    (Pick<RecorderState, "phase" | "endCode"> & Partial<Pick<RecorderState, "source" | "stoppedAs">>) | null,
  v: Pick<MeetingView, "status" | "errorCode"> | undefined,
): string | null {
  const local = mine?.endCode ?? null;
  const web = local !== null && (WEB_END_TEXT[local] || WEB_FAIL_TEXT[local]) ? local : null;
  const tabMode = !!mine?.source && mine.source !== "mic";
  const server =
    tabMode &&
    (v?.status === "stopped" || v?.status === "failed") &&
    v.errorCode &&
    v.errorCode !== mine?.stoppedAs
      ? v.errorCode
      : null;
  const code = server ?? (web ? (v?.errorCode ?? null) : (local ?? v?.errorCode ?? null));
  // A piece's own code that stopped the meeting (a local transcription failure): said as the meeting's stop. Failed
  // minutes (stage ④): why, in the words for the minutes.
  if (v?.status === "failed")
    return MEETING_FAILED_TEXT[code ?? ""] ?? MEETING_FAILED_TEXT.meeting_minutes_failed!;
  // This tab's own failure (#277 tab modes), its stop being the one the server shows.
  if (!server && web && WEB_FAIL_TEXT[web] && mine?.phase === "failed") return WEB_FAIL_TEXT[web];
  if (code && MEETING_CODE_TEXT[code])
    return v?.status === "stopped" && !MEETING_CODE_TEXT[code].includes("멈췄")
      ? `${MEETING_CODE_TEXT[code]} — 회의를 멈췄어요. 받아쓴 내용은 남아 있어요.`
      : MEETING_CODE_TEXT[code];
  if (web && WEB_END_TEXT[web] && mine?.phase === "done" && v?.status !== "stopped") return WEB_END_TEXT[web];
  return null;
}

/**
 * What a translated meeting's panel shows (PR #289 r9 P1-2, r10, r11, r12) — never the shared transcript cache's
 * translations (other reads and writes race in it): a transcript adopted whole (its words, held words and
 * translations) from (a) this panel's own subscription's snapshot, or (b) a read of its own, started after every
 * action that shows it (the panel opened, the transcript unfolded, '번역 보이기' pressed — whatever the stream's
 * state). A read is adopted only while it is the latest one and no snapshot of the subscription came after it began
 * (the stream is newer then). Until one is adopted, the shared cache's words show without translations.
 */
export type TranslationSource = {
  /** The transcript adopted (null: none yet — the cache's words without translations). */
  source: MeetingTranscript | null;
  /** The latest read asked for; `snaps`: this subscription's snapshots applied when it began. */
  pending: { nonce: number; snaps: number } | null;
  /** Snapshots of this panel's subscription applied so far. */
  snaps: number;
};
export const TRANSLATION_SOURCE: TranslationSource = { source: null, pending: null, snaps: 0 };
export type TranslationSourceEvent =
  | { type: "snapshot"; transcript: MeetingTranscript }
  | { type: "open"; nonce: number }
  | { type: "reveal"; nonce: number }
  | { type: "read"; nonce: number; transcript: MeetingTranscript }
  | { type: "readFailed"; nonce: number };
export function translationSourceReducer(s: TranslationSource, e: TranslationSourceEvent): TranslationSource {
  switch (e.type) {
    case "snapshot":
      return { ...s, source: e.transcript, snaps: s.snaps + 1 };
    case "open":
      // The panel opened (r13): its read counts from the mount — a snapshot this subscription sent since is kept,
      // and the read is dropped if any came.
      return { ...s, pending: { nonce: e.nonce, snaps: 0 } };
    case "reveal":
      // Shown again ('받아쓰기 펼치기', '번역 보이기'): nothing adopted until the read made for it answers (or the
      // subscription sends a snapshot).
      return { ...s, source: null, pending: { nonce: e.nonce, snaps: s.snaps } };
    case "read":
      if (s.pending?.nonce !== e.nonce) return s;
      // A snapshot came after the read began: the stream is newer — the read is dropped.
      if (s.snaps !== s.pending.snaps) return { ...s, pending: null };
      return { ...s, source: e.transcript, pending: null };
    case "readFailed":
      return s.pending?.nonce === e.nonce ? { ...s, pending: null } : s;
  }
}
/** Every read's own number, for the whole page (r12: a panel mounted again never reuses an earlier read's key). */
let translationReads = 0;
export const nextTranslationRead = (): number => ++translationReads;
/** A translation read's own query key — never the shared transcript's (an in-flight read is never reused). */
export const translationReadKey = (id: string, nonce: number) =>
  ["meeting-translation-read", id, nonce] as const;
/**
 * The transcript the list shows: a meeting never translated — the shared cache as it is; a translated one — the
 * adopted transcript whole, or (none adopted yet) the cache's words without any translation.
 */
export function shownTranscript(
  cache: MeetingTranscript | undefined,
  source: MeetingTranscript | null,
  withTranslations: boolean,
): MeetingTranscript | undefined {
  // The adopted transcript first, whatever else changed (r13: turning translation off never brings the cache back).
  if (source) return source;
  if (!withTranslations) return cache;
  if (!cache) return undefined;
  return {
    ...cache,
    pieces: cache.pieces.map((p) => ({
      ...p,
      segments: p.segments.map((x) => {
        const { translation: _t, ...rest } = x;
        void _t;
        return rest;
      }),
    })),
  };
}

const STARTED = new Intl.DateTimeFormat("ko-KR", {
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Narrow screens start with the transcript list folded (the bar and the composer first). */
const NARROW = "(max-width: 600px)";
const startsFolded = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia(NARROW).matches;

const isOpen = (v: MeetingView | undefined) => v?.status === "recording" || v?.status === "finishing";

/** Tells the recorder whether this meeting's bar is wholly in view (#724: else the page's own stands at the top). */
function useInView(conversationId: string) {
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!bar.current || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver(
      (all) => recorder.view(conversationId, all.at(-1)!.intersectionRatio > 0.95),
      { threshold: [0, 0.95, 1] },
    );
    seen.observe(bar.current);
    return () => {
      seen.disconnect();
      recorder.view(conversationId, false);
    };
  }, [conversationId]);
  return bar;
}

/**
 * The meeting (its owner only): the bar, the input level, the live transcript — in its card in the conversation (#724,
 * `card`), or beside a conversation whose meeting has none.
 */
export function MeetingPanel({
  conversationId,
  card,
  translationSeed,
}: {
  conversationId: string;
  card?: boolean;
  /** A snapshot this panel's subscription already sent (server-rendered tests only; a page never passes it). */
  translationSeed?: MeetingTranscript;
}) {
  const rec = useRecorder();
  const mine = rec?.conversationId === conversationId ? rec : null;
  const recordingHere = mine?.phase === "recording" || mine?.phase === "finishing";
  const [tr, dispatchTr] = useReducer(translationSourceReducer, translationSeed, (seed) =>
    seed
      ? translationSourceReducer(TRANSLATION_SOURCE, { type: "snapshot", transcript: seed })
      : TRANSLATION_SOURCE,
  );
  // A card opens by the meeting's state as it is first told of — then only a press changes it (until then, by what
  // this page knew of it).
  const [fold, setFold] = useState(() => (card ? null : startsFolded()));
  const live = useMeetingFollow(conversationId, (t, now) => {
    dispatchTr({ type: "snapshot", transcript: t });
    setFold((f) => f ?? !isOpen(now));
  });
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
  const open = isOpen(v);
  const now = useNow(open || recordingHere);
  const tabMode = !!mine && mine.source !== "mic";
  const level = useLevel(conversationId, mine?.phase === "recording" && !tabMode);
  const levels = useLevels(conversationId, mine?.phase === "recording" && tabMode);
  const tabLost = tabLostText(mine);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const folded = fold ?? !open;
  const bar = useInView(conversationId);
  const [retried, setRetried] = useState<number | null>(null);
  const retrying = retryPending(retried, v);
  /** Asked for again while the failure is still the state shown: the wait is told instead of it. */
  const remaking = retrying && v?.status === "failed";
  const canRemake = !retrying && v?.status === "failed";
  /** #660: the speakers' names being corrected. */
  const [naming, setNaming] = useState<Naming>("closed");
  // #287: the translation's target while it records, and this browser's '번역 숨기기'.
  const [hideTranslation, toggleTranslation] = useHideTranslation();
  const [changing, setChanging] = useState(false);
  const qc = useQueryClient();
  // PR #289 r9 P1-2, r10–r12: a translated meeting shows only a transcript this panel adopted (`TranslationSource`) —
  // its subscription's snapshot, or a read of its own after every action that shows it; never the shared cache's.
  const translatedNow =
    (v?.translation?.targetLang ?? null) !== null ||
    !!transcript.data?.pieces.some((p) => p.segments.some((x) => x.translation)) ||
    !!tr.source?.pieces.some((p) => p.segments.some((x) => x.translation));
  // Once a translated meeting, for the panel's whole life (r13: turning translation off changes nothing of it).
  const [translatedSeen, setTranslatedSeen] = useState(false);
  if (translatedNow && !translatedSeen) setTranslatedSeen(true);
  const withTranslations = translatedNow || translatedSeen;
  const reveal = (kind: "open" | "reveal" = "reveal") => {
    if (!withTranslations) return;
    const nonce = nextTranslationRead();
    dispatchTr({ type: kind, nonce });
    void qc
      .fetchQuery({
        queryKey: translationReadKey(conversationId, nonce),
        queryFn: () => meetingsApi.transcript(conversationId),
        staleTime: 0,
        gcTime: 0,
      })
      .then(
        (t) => dispatchTr({ type: "read", nonce, transcript: t }),
        () => dispatchTr({ type: "readFailed", nonce }),
      );
  };
  // The panel opened: a read of its own (a translated meeting — known from what this page holds).
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !withTranslations) return;
    opened.current = true;
    reveal("open");
  });
  const translationHidden = hideTranslation;
  // '번역 보이기' and '받아쓰기 펼치기': each a read of its own, whatever the stream's state (r12).
  const onToggleTranslation = () => {
    if (hideTranslation) reveal();
    toggleTranslation();
  };
  const onFold = () => {
    if (folded) reveal();
    setFold(!folded);
    setNaming("closed");
  };
  // The minutes followed as any reply (PR #278 replan RP2): whenever their state differs from the one last applied —
  // the first state seen too — the conversation is read again.
  const applied = useRef<string | null>(null);
  useEffect(() => {
    if (!v) return;
    const changed = minutesChanged(applied.current, v);
    applied.current = minutesKeyOf(v);
    if (changed) followMinutes(qc, conversationId);
  }, [v, qc, conversationId]);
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
  const codeText = endText(mine, v);
  const retry = async () => {
    if (!v || retrying) return;
    const attempt = v.minutes?.attempt ?? 0;
    setRetried(attempt);
    setError(null);
    try {
      await retryMinutes(qc, conversationId, attempt, live.reopen);
    } catch (e) {
      // A later attempt is shown already (and may be asked for again): this late failure says nothing of it.
      if (!retryPending(attempt, qc.getQueryData<MeetingView>(meetingKey(conversationId)))) return;
      setRetried(null);
      setError(errorText(e));
      // Its answer may be lost only: the state as it is now.
      live.reopen();
    }
  };
  const stop = async () => {
    setStopping(true);
    try {
      await takeAnswer(qc, conversationId, () => meetingsApi.stop(conversationId, "user"));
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
  const translate = async (targetLang: MeetingTargetLang | null) => {
    if (changing) return;
    setChanging(true);
    setError(null);
    try {
      await takeAnswer(qc, conversationId, () => meetingsApi.setTranslation(conversationId, targetLang));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setChanging(false);
    }
  };
  // What the transcript list shows: the words from the shared cache, each translation from this panel's source only.
  const shown = shownTranscript(transcript.data, tr.source, withTranslations);
  // #660: a name is a number's in the transcript of its own state only: a newer state beside older words (a
  // stop answered by a meeting already over) waits for the stream's next snapshot — no names, nothing to write.
  const sameVersion = !!v && shown?.version === v.version;
  const shownLines = shown ? meetingLines(shown, sameVersion ? v.names : undefined) : [];
  const canName = sameVersion && MEETING_CLOSED.has(v.status);
  // One of the two at a time: the minutes made again would read a name half corrected, and close what is being written.
  const namingLocks = naming === "saving" || (naming === "open" && canName);
  const nameSpeaker = async (speaker: number, name: string) => {
    setNaming("saving");
    try {
      await meetingsApi.setName(conversationId, { speaker, name, version: shown!.version });
      // The answer is never shown: the stream opened again brings the state and its transcript together — whatever an
      // earlier connection still sends is dropped, and an ended one is opened anew.
      live.reopen();
    } catch (e) {
      if (e instanceof ApiError && e.code === "meeting_names_stale") live.reopen();
      throw e;
    } finally {
      setNaming("open");
    }
  };
  // Whether there is a translation to hide: of what the list shows (r13).
  const shownTranslated = shownLines.some((l) => l.kind === "speech" && l.translation);
  // #286 stage 2: after the confirmed lines, dimmed — never translated, never from the translation's source.
  // Only beside the transcript of its own snapshot (PR #293 r14); the off notice has no words — shown whatever the list.
  const ownSnapshot = useMemo(
    () => sameSnapshot(shown, live.provisional?.transcript),
    [shown, live.provisional],
  );
  const provisional = panelProvisional(live.provisional, ownSnapshot, v, mine);
  const tv = v?.translation;
  // A language may be chosen while translating or off (its owner's own off), never once halted (RC1: for good here).
  const halted = tv?.halted ?? null;
  const canChoose = !!tv && tv.available && !halted;
  const translated = shownTranslated;
  return (
    <section
      className={card ? "meeting-in-card" : "meeting"}
      aria-label="회의 녹음"
      data-testid="meeting-panel"
    >
      {card && (
        <div className="meeting-card-head">
          <b>🎙️ 회의{v && ` · ${STARTED.format(v.startedAt)}`}</b>
          <span className="muted small">나만 볼 수 있어요</span>
        </div>
      )}
      <div className="meeting-bar" data-testid="meeting-bar" ref={bar}>
        <span className={`meeting-dot${open ? " live" : ""}`} aria-hidden="true" />
        {!remaking && <b data-testid="meeting-status">{v ? meetingStatusText(v) : "…"}</b>}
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
        {levels && mine && hasMic(mine.source) && <LevelBar label="마이크" level={levels.mic} id="mic" />}
        {levels && mine && (
          <LevelBar label={isSystem(mine.source) ? "시스템 소리" : "회의 탭"} level={levels.tab} id="tab" />
        )}
        {tabLost && (
          <span className="notice warn small" data-testid="meeting-tab-lost">
            {tabLost}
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
            <span className="muted small" role="status">
              {remaking && "회의록을 다시 만들고 있어요"}
            </span>
          )}
          {canRemake && (
            <button
              type="button"
              className="primary"
              disabled={namingLocks}
              onClick={() => void retry()}
              data-testid="meeting-retry"
            >
              회의록 다시 만들기
            </button>
          )}
        </span>
        {canRemake && namingLocks && (
          <span className="muted small" data-testid="meeting-retry-locked">
            이름 고치기를 닫으면 다시 만들 수 있어요.
          </span>
        )}
      </div>
      {card && v?.status === "finalizing" && (
        <p className="muted small">녹음은 끝났어요. 화면을 닫아도 계속하고, 다 되면 알려 드려요.</p>
      )}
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
      {codeText && !remaking && (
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
      {tv && (open || tv.targetLang !== null || translated || !!halted) && (
        <div className="meeting-translation-bar small" data-testid="meeting-translation-bar">
          {open && (
            <label>
              번역{" "}
              <select
                value={tv.targetLang ?? ""}
                disabled={changing || !!halted || (!canChoose && tv.targetLang === null)}
                onChange={(e) => void translate((e.target.value || null) as MeetingTargetLang | null)}
                data-testid="meeting-translation-target"
              >
                <option value="">끔</option>
                {MEETING_TARGET_LANGS.map((l) => (
                  <option key={l} value={l} disabled={!canChoose}>
                    {MEETING_LANG_TEXT[l]}
                  </option>
                ))}
              </select>
            </label>
          )}
          {(tv.targetLang !== null || translated) && (
            <button
              type="button"
              className="ghost small"
              aria-pressed={hideTranslation}
              onClick={onToggleTranslation}
              data-testid="meeting-translation-hide"
            >
              {hideTranslation ? "번역 보이기" : "번역 숨기기"}
            </button>
          )}
          {/* RC1, RD6: halted — why (an ended meeting too); while it records, that it never comes back here. */}
          {halted && (
            <span className="muted" data-testid="meeting-translation-halted">
              {open
                ? `${meetingTranslationHaltText(halted)} ${MEETING_TRANSLATION_HALTED}`
                : meetingTranslationHaltText(halted)}
            </span>
          )}
          {open && !halted && !tv.available && (
            <span className="muted" data-testid="meeting-translation-unavailable">
              {translationReasonText(tv.reason)}
            </span>
          )}
          {open && tv.available && tv.targetLang !== null && (
            <span className="muted" data-testid="meeting-translation-note">
              원문 {MEETING_LANG_TEXT[tv.sourceLang]} · 바꾸면 다음 줄부터 적용돼요
            </span>
          )}
          {/* Turning it on here sends the transcript too — said wherever it can be turned on (r2 P3). */}
          {open && canChoose && (
            <span className="muted" data-testid="meeting-translation-panel-notice">
              {MEETING_TRANSLATION_NOTICE}
            </span>
          )}
        </div>
      )}
      <Transcript
        lines={shownLines}
        provisional={provisional.text}
        provisionalOff={provisional.off}
        provisionalTranslation={provisional.translation ?? ""}
        head={transcriptHead(v)}
        folded={folded}
        onFold={onFold}
        hideTranslation={translationHidden}
        onName={canName ? nameSpeaker : undefined}
        naming={naming}
        onNaming={setNaming}
        namingLocked={retrying}
      />
    </section>
  );
}

/** One source's level bar in the tab modes (#277): named, with its own test id. */
function LevelBar({ label, level, id }: { label: string; level: number | null; id: "mic" | "tab" }) {
  const v = level ?? 0;
  return (
    <span className="meeting-level-source small">
      <span className="muted">{label}</span>
      <span
        className="meeting-level"
        role="meter"
        aria-label={`${label} 입력`}
        aria-valuemin={0}
        aria-valuemax={1}
        aria-valuenow={Math.min(1, v)}
        data-testid={`meeting-level-${id}`}
        data-level={v.toFixed(4)}
      >
        <span style={{ width: `${Math.min(100, Math.round(v * 400))}%` }} />
      </span>
    </span>
  );
}

/** The list is at its bottom (within a few pixels): it follows new words; scrolled up to read, it does not. */
export const atBottom = (el: { scrollHeight: number; scrollTop: number; clientHeight: number }) =>
  el.scrollHeight - el.scrollTop - el.clientHeight < 24;

/**
 * What changes when the list grows: its lines and the length of its last one — the newest words often lengthen the
 * line they belong to (review R10), not only add one.
 */
export const followKey = (
  lines: readonly MeetingLine[],
  provisional = "",
  provisionalOff = false,
  provisionalTranslation = "",
): string => {
  const last = lines.at(-1);
  // #287: a translation coming under a line lengthens the list too.
  const translated = lines.filter(
    (l) => l.kind === "speech" && l.translation && "text" in l.translation,
  ).length;
  // #286 stage 2: the provisional text at the end too; the notice of lines turned off alone too (PR #293 r11).
  // The provisional text itself (PR #293 r14): a replacement of the same length changes what is shown too.
  // #300 (A4): its provisional translation too (it grows under the provisional text).
  return `${lines.length}:${last?.id ?? ""}:${last?.kind === "speech" ? last.text.length : 0}:${translated}:${provisionalOff ? 1 : 0}:${provisional}:${provisionalTranslation}`;
};

export function Transcript({
  lines,
  provisional = "",
  provisionalOff = false,
  provisionalTranslation = "",
  head,
  folded,
  onFold,
  hideTranslation,
  onName,
  naming = "closed",
  onNaming,
  namingLocked,
}: {
  lines: readonly MeetingLine[];
  /** The server's provisional text, drawn exactly as it is (replan 3, RT8). */
  provisional?: string;
  /** The provisional lines are off for this meeting (too many failures): said so — the recording goes on. */
  provisionalOff?: boolean;
  /** #300 (A4): the server's provisional translation of it, drawn as it is (hidden with the translations). */
  provisionalTranslation?: string;
  head: string;
  folded: boolean;
  onFold: () => void;
  hideTranslation: boolean;
  /** #660: writes a speaker's name — only while names can be written. */
  onName?: ((speaker: number, name: string) => Promise<void>) | undefined;
  /** #660: whether names are being corrected; while one is saved the list is not folded (its words and error live there). */
  naming?: Naming;
  onNaming?: ((n: Naming) => void) | undefined;
  /** #660: the minutes are asked for again: names wait for the next attempt. */
  namingLocked?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const key = followKey(lines, provisional, provisionalOff, hideTranslation ? "" : provisionalTranslation);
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
          disabled={naming === "saving"}
          onClick={onFold}
          data-testid="meeting-fold"
        >
          {folded ? "받아쓰기 펼치기" : "받아쓰기 접기"}
        </button>
      </div>
      {!folded && (
        <SpeakerNames
          lines={lines}
          onName={onName}
          naming={naming}
          onNaming={onNaming}
          locked={namingLocked}
        />
      )}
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
          {lines.length === 0 && provisional.length === 0 && (
            <p className="muted small">아직 받아쓴 내용이 없어요.</p>
          )}
          {lines.map((l) =>
            l.kind === "speech" ? (
              <p key={l.id} className="meeting-line" data-testid="meeting-line">
                <span className="meeting-time">[{meetingStamp(l.startMs)}]</span>{" "}
                {l.speaker !== null && <span className="meeting-speaker">{speakerShown(l)}</span>}{" "}
                <span data-testid="meeting-line-text">{l.text}</span>
                {/* #287: the translation under the original (which stays as it is) — muted; hidden by choice. */}
                {l.translation && !hideTranslation && (
                  <span
                    className={`meeting-translation${"text" in l.translation ? "" : ` ${l.translation.state}`}`}
                    lang={l.translation.lang}
                    data-testid="meeting-translation"
                    data-state={"text" in l.translation ? "done" : l.translation.state}
                  >
                    {translationText(l.translation)}
                  </span>
                )}
              </p>
            ) : (
              // The same words the model reads (`[--:--] (조각 n …)`): which piece, and whether only its end failed.
              <p key={`${l.id}-${l.kind}`} className="meeting-line muted small" data-testid="meeting-gap">
                {meetingLineText(l)}
              </p>
            ),
          )}
          {/* #286 stage 2: what was just said, not confirmed yet — dimmed, after everything confirmed (no time: RT3);
              replaced by the confirmed lines as they come. The server's one string as it is (replan 3, RT8): never
              joined or folded here — `pre-wrap` keeps every space it masked around. */}
          {provisional.length > 0 && (
            <p className="meeting-line meeting-provisional" data-testid="meeting-provisional" aria-live="off">
              <span className="meeting-provisional-label">받아쓰는 중…</span>{" "}
              <span className="meeting-provisional-text" data-testid="meeting-provisional-text">
                {provisional}
              </span>
              {/* #300 (A4): the provisional translation — dimmed under it, said to be provisional; hidden by choice.
                  The confirmed line's own translation (or 번역 중) replaces it once its words are confirmed. */}
              {provisionalTranslation.length > 0 && !hideTranslation && (
                <span
                  className="meeting-translation meeting-provisional-translation"
                  data-testid="meeting-provisional-translation"
                >
                  <span className="meeting-provisional-label">(잠정)</span>{" "}
                  <span
                    className="meeting-provisional-translation-text"
                    data-testid="meeting-provisional-translation-text"
                  >
                    {provisionalTranslation}
                  </span>
                </span>
              )}
            </p>
          )}
          {provisionalOff && (
            <p className="meeting-line muted small" data-testid="meeting-provisional-off" role="status">
              {MEETING_PROVISIONAL_OFF_TEXT}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
