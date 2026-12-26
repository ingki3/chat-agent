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

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  // Not read out every second.
  return <span aria-hidden>{elapsed(now - since)}</span>;
}

/**
 * A button of the composer in whose place one that sends may stand next (#477): ■ 중지, 취소, and the ones that only say
 * why nothing is sent while it is dictated into. It goes with the press begun on it — a
 * key, the mouse, a finger, let go only after that — and nothing is sent. The one that comes is another element (another
 * type or `key`): that is all a key's or the mouse's press takes. If this has the focus as it goes, the composer's box
 * takes it: a key still held would press the new button or 🎤, or type a space into the text — there it does nothing,
 * and Tab goes on to the text. A finger's tap the browser gives to whatever is there as it is lifted: refused here.
 */
export function GoingButton(look: ComponentProps<"button">) {
  const self = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const me = self.current!;
    // (Heard after it went too: a touch ends where it began.)
    me.addEventListener("touchend", (e) => {
      if (!me.isConnected) e.preventDefault();
    });
    return () => {
      if (document.activeElement === me) me.closest<HTMLElement>(".box")?.focus();
    };
  }, []);
  return <button {...look} ref={self} type="button" />;
}

/**
 * 🎤 음성으로 입력 (#477), beside 📎: the button, what it is doing in its place, and what became of it. Not there at all
 * where it cannot be used: the account or the server has no transcription, no https, a browser that cannot record WebM.
 */
export function VoiceInput(props: { voice: Dictation; start: () => void; disabled: boolean }) {
  const { voice } = props;
  const s = useSyncExternalStore(voice.subscribe, voice.snapshot);
  const meeting = useSyncExternalStore(recorder.subscribe, () => recorder.active());
  const access = useQuery({
    queryKey: DICTATION_KEY,
    queryFn: dictationApi.available,
    enabled: unsupportedReason() === null,
    retry: false,
    staleTime: 60_000,
  });
  const cancel = (
    <GoingButton className="small" onClick={() => voice.cancel()}>
      취소
    </GoingButton>
  );
  if (s.phase === "idle")
    return (
      <>
        {access.data && (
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
