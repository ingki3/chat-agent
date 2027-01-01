import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { dictationApi } from "../api.js";
import { recorder, unsupportedReason } from "../meeting/recorder.js";
import { DICTATION_KEY, DICTATION_TEXT, type Dictation } from "./dictation.js";

const elapsed = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  // Not read out every second.
  return <span aria-hidden>{elapsed(now - since)}</span>;
}

/**
 * A button of the composer in whose place one that sends may stand next (#477): ■ 중지, 취소, and the ones that only say
 * why nothing is sent while it is dictated into. It goes with the press begun on it — a key or the mouse, let go only
 * after that — and nothing is sent: the one that comes is another element (another type or `key`). (A finger:
 * `useSendPresses`.) If this has the focus as it goes, the composer's box takes it: a key still held would press the new
 * button or 🎤, or type a space into the text — there it does nothing, and Tab goes on to the text.
 */
export function GoingButton(look: ComponentProps<"button">) {
  const self = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const me = self.current!;
    return () => {
      if (document.activeElement === me) me.closest<HTMLElement>(".box")?.focus();
    };
  }, []);
  return <button {...look} ref={self} type="button" />;
}

/**
 * How long after the end of a dictation or a reply a finger or a pen that comes down sends nothing yet (ms): the words
 * are to be seen, and ■ 중지 stood where 보내기 comes (#550).
 */
const SEEN_MS = 500;

/**
 * The two buttons that send what the composer holds (`data-sends`: 보내기, 깊이 조사) are not pressed by a finger or a
 * pen that came down while `held` — dictated into (#477), or a reply on its way (#550) — or within `SEEN_MS` after: the
 * browser gives a tap to whatever is there by then, and that button came under it as that ended. Nor by one whose own
 * button went meanwhile (■ 중지, the reply over). When it came down is the event's own time, and which one it was its
 * `pointerId`: a busy page hears of both later, and of two taps' clicks after the second came down. Every other button is
 * pressed as ever, and so are these by the mouse, a key and a screen reader. (A tap's click calls itself the mouse's in
 * Safari: not asked.) `panel`: the talking panel's going — the mouse's press is one of these too, a double click on its
 * 고치기 (#655); and so are the presses on what comes back as it goes by itself (`data-after-panel`, #707): 말하기, which
 * opens the microphone, and 이어서 할 일, which are sent as they stand.
 */
export function useSendPresses(held: boolean, panel = false) {
  const over = useRef(-Infinity);
  // Over as the buttons that send are put there.
  useLayoutEffect(() => {
    if (held) return () => void (over.current = performance.now());
  }, [held]);
  useEffect(() => {
    const fingers = new Map<number, PointerEvent>();
    const down = (e: PointerEvent) => {
      if (panel || e.pointerType !== "mouse") fingers.set(e.pointerId, e);
    };
    const gone = (e: PointerEvent) => void fingers.delete(e.pointerId);
    const click = (e: MouseEvent) => {
      const { pointerId } = e as PointerEvent;
      const by = fingers.get(pointerId);
      fingers.delete(pointerId);
      const these = panel ? "[data-sends], [data-after-panel]" : "[data-sends]";
      if (!by || !(e.target as Element).closest(these)) return;
      if (by.timeStamp >= over.current + SEEN_MS && (by.target as Node).isConnected) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointercancel", gone, true);
    window.addEventListener("click", click, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointercancel", gone, true);
      window.removeEventListener("click", click, true);
    };
  }, [panel]);
}

/** Whether this account can dictate here, in this browser. */
export const useDictationAccess = () =>
  useQuery({
    queryKey: DICTATION_KEY,
    queryFn: dictationApi.available,
    enabled: unsupportedReason() === null,
    retry: false,
    staleTime: 60_000,
  }).data === true;

/**
 * 🎤 음성으로 입력 (#477), beside 📎: the button, what it is doing in its place, and what became of it. Not there at all
 * where it cannot be used: the account or the server has no transcription, no https, a browser that cannot record WebM.
 */
export function VoiceInput(props: { voice: Dictation; start: () => void; disabled: boolean }) {
  const { voice } = props;
  const s = useSyncExternalStore(voice.subscribe, voice.snapshot);
  const meeting = useSyncExternalStore(recorder.subscribe, () => recorder.active());
  const access = useDictationAccess();
  const cancel = (
    <GoingButton className="small" onClick={() => voice.cancel()}>
      취소
    </GoingButton>
  );
  if (s.phase === "idle")
    return (
      <>
        {access && (
          <button
            type="button"
            className="ghost"
            aria-label={meeting ? `음성으로 입력 — ${DICTATION_TEXT.meeting}` : "음성으로 입력"}
            title={meeting ? DICTATION_TEXT.meeting : "음성으로 입력"}
            disabled={meeting || props.disabled}
            onClick={props.start}
          >
            🎤
          </button>
        )}
        {s.note && (
          <span
            className={`${s.note.error ? "error" : "muted"} small`}
            role={s.note.error ? "alert" : "status"}
            data-testid="voice-note"
          >
            {s.note.text}
          </span>
        )}
      </>
    );
  return (
    <span className="voice small" data-testid="voice">
      <span role="status">
        {s.phase === "asking" ? (
          "마이크를 여는 중…"
        ) : s.phase === "listening" ? (
          <>
            <span className="voice-dot" aria-hidden>
              ●
            </span>{" "}
            듣는 중 <Elapsed since={s.startedAt} />
          </>
        ) : (
          "글로 바꾸는 중…"
        )}
      </span>
      {s.phase === "listening" && (
        <button type="button" className="small" onClick={() => voice.finish()}>
          끝내기
        </button>
      )}
      {cancel}
      {s.held && (
        <span className="muted" role="status" data-testid="voice-held">
          {DICTATION_TEXT.held}
        </span>
      )}
    </span>
  );
}
