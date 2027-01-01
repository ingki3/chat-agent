import { useEffect, useEffectEvent, useSyncExternalStore, type ReactNode } from "react";
import { recorder } from "../meeting/recorder.js";
import { DICTATION_TEXT, type Dictation } from "./dictation.js";
import type { TalkState } from "./talk.js";
import { Elapsed, GoingButton } from "./VoiceInput.js";

/** Its turn, and nothing pressed in the panel for so long (#707): the composer comes back. */
const BACK_MS = 3000;

/** The one round button of the panel: what a press of it does now is its name, under it. */
function Mic(props: { name: string; icon: string; on?: boolean; onClick?: (() => void) | undefined }) {
  return (
    <GoingButton
      className={`talk-mic${props.on ? " on" : ""}`}
      aria-label={props.name}
      disabled={!props.onClick}
      onClick={props.onClick}
    >
      <span className="talk-round" aria-hidden>
        {props.icon}
      </span>
      <span>{props.name}</span>
    </GoingButton>
  );
}

/**
 * 말하기 (#655), in the composer's place: whose turn it is, what was heard, and the buttons for it. It keeps nothing —
 * what is heard is `Dictation`'s, and it is sent only by its 보내기. Every button goes with the press begun on it
 * (`GoingButton`): the one that comes in its place is another. One status all along, so each change is read out.
 */
export function TalkPanel(props: {
  state: TalkState;
  /** Counts the presses and keys in its box: the time it stays is counted anew from each (#707). */
  pressed: number;
  voice: Dictation;
  replying: boolean;
  /** When that reply's question was written, if that is known. */
  askedAt?: number | undefined;
  onStop?: (() => void) | undefined;
  onSpeak: () => void;
  /** Nothing can be said into it: not (yet) known to be this account's, it may not dictate any more, or the composer
   *  can't start listening just now (e.g. the attachments of a message that was sent back are being looked up). */
  mute: boolean;
  onSend: () => void;
  onClose: () => void;
}) {
  const { state, voice } = props;
  const s = useSyncExternalStore(voice.subscribe, voice.snapshot);
  const meeting = useSyncExternalStore(recorder.subscribe, () => recorder.active());
  const note = state.note ?? s.note?.text;
  /** "말할 차례예요", with nothing else to be read there: it goes by itself. */
  const over = state.heard === null && s.phase === "idle" && !props.replying && !note && !meeting;
  const back = useEffectEvent(props.onClose);
  useEffect(() => {
    if (!over) return;
    const t = setTimeout(back, BACK_MS);
    return () => clearTimeout(t);
  }, [over, props.pressed]);
  const cancel = (
    <GoingButton key="cancel" onClick={() => voice.cancel()}>
      취소
    </GoingButton>
  );
  let title: ReactNode;
  let hint: ReactNode;
  let left: ReactNode = null;
  let mic: ReactNode = null;
  let wrong = false;
  if (state.heard !== null) {
    title = state.going ? "보내는 중…" : "이렇게 들었어요";
    hint = state.going ? "" : "확인하고 보내기를 누르세요.";
  } else if (s.phase === "idle" && props.replying) {
    title = <>답을 만드는 중 {props.askedAt !== undefined && <Elapsed since={props.askedAt} />}</>;
    hint = "답은 위의 대화에 나와요. 끝나면 이어서 말할 수 있어요.";
    if (props.onStop)
      left = (
        <GoingButton key="stop" onClick={props.onStop}>
          ■ 답 중지
        </GoingButton>
      );
    mic = <Mic key="wait" name="답이 끝난 뒤에" icon="🎤" />;
  } else if (s.phase === "idle") {
    wrong = !!s.note?.error;
    title = note ?? "말할 차례예요";
    hint = meeting
      ? `${DICTATION_TEXT.meeting}.`
      : state.note
        ? "다시 눌러 처음부터 말해 주세요."
        : note
          ? "보낸 것은 없어요."
          : "단추를 누르고 말하세요. 가만히 두면 글 입력으로 바뀌어요.";
    mic = (
      <Mic
        key="speak"
        name="눌러서 말하기"
        icon="🎤"
        onClick={props.mute || meeting ? undefined : props.onSpeak}
      />
    );
  } else if (s.phase === "listening") {
    title = (
      <>
        <span className="voice-dot" aria-hidden>
          ●
        </span>{" "}
        듣는 중 <Elapsed since={s.startedAt} />
      </>
    );
    const counted = typeof s.hush === "number";
    // The count is not read out: the microphone would hear it. Nor is what stands there read anew after it.
    hint = (
      <>
        {counted && <span aria-hidden>{s.hush}초 뒤에 끝내요. 이어서 말해도 돼요.</span>}
        <span className={counted ? "sr-only" : undefined}>
          {s.hush === "unheard"
            ? "말소리가 잘 들리지 않아요. 다 말했으면 단추를 눌러 주세요."
            : s.hush === "blind"
              ? "여기서는 저절로 끝나지 않아요. 다 말했으면 단추를 눌러 주세요."
              : "말을 멈추면 3초 뒤에 끝나요. 누르면 바로 끝나요."}
        </span>
      </>
    );
    left = cancel;
    mic = (
      <Mic
        key="done"
        name="다 말했어요"
        icon={counted ? `${s.hush}` : "✓"}
        on
        onClick={() => voice.finish()}
      />
    );
  } else {
    const asking = s.phase === "asking";
    title = asking ? "마이크를 여는 중…" : "글로 바꾸는 중…";
    hint = asking
      ? "마이크를 써도 되는지 물으면 허용해 주세요."
      : s.waiting
        ? "다른 받아쓰기와 겹쳤어요. 말한 것은 그대로 두고 다시 해 보고 있어요."
        : "보통 4~5초 걸려요.";
    left = cancel;
    mic = <Mic key="busy" name="잠시만요" icon="…" />;
  }
  return (
    <div className="talk">
      <div role="status">
        <p className={wrong ? "talk-title error" : "talk-title"}>
          <span>{title}</span>
        </p>
        {state.heard && <p className="talk-heard">{state.heard}</p>}
        {hint && <p className="talk-hint muted">{hint}</p>}
      </div>
      {state.heard !== null ? (
        !state.going && (
          <div className="talk-send">
            <GoingButton key="fix" onClick={props.onClose}>
              고치기
            </GoingButton>
            <GoingButton key="send" className="primary" data-sends onClick={props.onSend}>
              보내기
            </GoingButton>
          </div>
        )
      ) : (
        <div className="talk-row">
          <span>{left}</span>
          {mic}
          <span />
        </div>
      )}
      <GoingButton key="close" className="ghost small talk-close" onClick={props.onClose}>
        ✕ 말하기 끝내기
      </GoingButton>
    </div>
  );
}
