import { useEffect, useState, useSyncExternalStore } from "react";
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
    <button type="button" className="small" onClick={() => voice.cancel()}>
      취소
    </button>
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
