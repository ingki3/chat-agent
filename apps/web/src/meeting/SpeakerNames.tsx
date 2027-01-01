import { useRef, useState, type FormEvent } from "react";
import {
  meetingNameOf,
  meetingNameShown,
  meetingSpeaker,
  meetingStamp,
  MEETING_ERRORS,
  MEETING_FOUND_MARK,
  type MeetingLine,
} from "@agentlee/shared";
import { ApiError, errorText } from "../api.js";

type Speech = Extract<MeetingLine, { kind: "speech" }>;
/** The place to correct names: closed, open (whether or not a name is being typed), or one name on its way. */
export type Naming = "closed" | "open" | "saving";

/** Who says a line: the speaker's name — marked when it was found, not written — or number. */
export const speakerShown = (l: Speech) =>
  l.name ? meetingNameShown({ name: l.name, foundMs: l.foundMs }) : meetingSpeaker(l.speaker);

/** On a phone the panel scrolls in little room: a refusal is brought into sight. */
const inSight = (el: HTMLElement | null) => el?.scrollIntoView({ block: "nearest" });

/**
 * Who each speaker number is (#660), above the transcript: the names written or found — and, once names can be written
 * (`onName`), every number with a place to write, correct or clear its name, one at a time. What is typed lives here
 * only: kept when a save fails, gone when the panel goes.
 */
export function SpeakerNames({
  lines,
  onName,
  naming,
  onNaming,
  locked = false,
}: {
  lines: readonly MeetingLine[];
  /** Stores one name; `naming` is "saving" until it is answered. */
  onName?: ((speaker: number, name: string) => Promise<void>) | undefined;
  naming: Naming;
  onNaming?: ((n: Naming) => void) | undefined;
  /** The minutes are being asked for again: names are not opened until that attempt is shown. */
  locked?: boolean | undefined;
}) {
  const [edit, setEdit] = useState<{ speaker: number; text: string } | null>(null);
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const speech = lines.filter((l): l is Speech => l.kind === "speech" && l.speaker !== null);
  const first = new Map<number, Speech>();
  for (const l of speech) if (!first.has(l.speaker!)) first.set(l.speaker!, l);
  const editing = naming !== "closed" && !!onName;
  const busy = naming === "saving";
  const rows = [...first].sort(([a], [b]) => a - b).filter(([, l]) => editing || l.name);
  if (!rows.length && !(onName && first.size)) return null;

  const begin = (speaker: number, text: string) => {
    setError(null);
    setEdit({ speaker, text });
  };
  const save = async (speaker: number, text: string) => {
    if (sending.current || !onName) return;
    const name = meetingNameOf(text);
    if (name === null) return setError(MEETING_ERRORS.meeting_name_invalid!);
    sending.current = true;
    setError(null);
    try {
      await onName(speaker, name);
      setEdit(null);
    } catch (e) {
      // No answer: it may have been stored — the same name again is the same.
      setError(e instanceof ApiError ? errorText(e) : "저장됐는지 확인하지 못했어요. 다시 눌러 주세요.");
    } finally {
      sending.current = false;
    }
  };
  return (
    <div className="meeting-names small" data-testid="meeting-names">
      <ul className={editing ? "editing" : undefined}>
        {rows.map(([speaker, l]) => {
          const number = meetingSpeaker(speaker)!;
          if (editing && edit?.speaker === speaker)
            return (
              <li key={speaker}>
                <form
                  onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    void save(speaker, edit.text);
                  }}
                >
                  <label>
                    <span className="meeting-speaker">{number}</span>
                    <input
                      autoFocus
                      value={edit.text}
                      placeholder="이름"
                      aria-label={`${number}의 이름`}
                      disabled={busy}
                      onChange={(e) => setEdit({ speaker, text: e.target.value })}
                    />
                  </label>
                  <button type="submit" className="primary small" disabled={busy || !edit.text.trim()}>
                    {busy ? "저장 중…" : "저장"}
                  </button>
                  {l.name && (
                    <button
                      type="button"
                      className="small"
                      disabled={busy}
                      onClick={() => void save(speaker, "")}
                    >
                      이름 지우기
                    </button>
                  )}
                  <button type="button" className="ghost small" disabled={busy} onClick={() => setEdit(null)}>
                    취소
                  </button>
                </form>
                {error && (
                  <p className="notice err" role="alert" ref={inSight}>
                    {error}
                  </p>
                )}
              </li>
            );
          return (
            <li key={speaker}>
              <span className="meeting-speaker">{speakerShown(l)}</span>
              {l.name && ` · ${number}`}{" "}
              <span className="meeting-time">[{meetingStamp(l.foundMs ?? l.startMs)}]</span>
              {editing && (
                <>
                  {!l.name && <span className="muted meeting-first">{l.text}</span>}
                  <button
                    type="button"
                    className="ghost small"
                    disabled={busy}
                    onClick={() => begin(speaker, l.name ?? "")}
                  >
                    {l.name ? "고치기" : "이름 적기"}
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {rows.some(([, l]) => l.foundMs !== undefined) && (
        <p className="muted">{MEETING_FOUND_MARK}은 대화에서 찾은 이름이에요.</p>
      )}
      {editing && <p className="muted">이미 만든 회의록과 앞서 한 답은 바뀌지 않아요.</p>}
      {onName && (
        <button
          type="button"
          className="ghost small"
          aria-expanded={editing}
          disabled={busy || locked}
          onClick={() => {
            onNaming?.(editing ? "closed" : "open");
            setEdit(null);
          }}
        >
          {editing ? "이름 고치기 닫기" : "이름 고치기"}
        </button>
      )}
      {onName && locked && <span className="muted"> 회의록을 다시 만드는 동안에는 고칠 수 없어요.</span>}
    </div>
  );
}
