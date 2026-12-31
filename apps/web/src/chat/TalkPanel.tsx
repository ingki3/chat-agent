import { useSyncExternalStore, type ReactNode } from "react";
import { recorder } from "../meeting/recorder.js";
import { DICTATION_TEXT, type Dictation } from "./dictation.js";
import { SHOW_MS, type TalkState, type Turn } from "./talk.js";
import { Elapsed, GoingButton } from "./VoiceInput.js";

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
 * what is heard is `Dictation`'s, whether it is sent `Talk`'s. Every button goes with the press begun on it
 * (`GoingButton`): the one that comes in its place is another. One status all along, so each change is read out.
 */
export function TalkPanel(props: {
  state: TalkState;
  voice: Dictation;
  replying: boolean;
  onStop?: (() => void) | undefined;
  onSpeak: () => void;
  /** Nothing can be said into it: not (yet) known to be this account's, or it may not dictate any more. */
  mute: boolean;
  onSend: (turn: Turn) => void;
  onClose: () => void;
}) {
  const { state, voice } = props;
  const s = useSyncExternalStore(voice.subscribe, voice.snapshot);
  const meeting = useSyncExternalStore(recorder.subscribe, () => recorder.active());
  const { turn } = state;
  const cancel = (
    <GoingButton key="cancel" onClick={() => voice.cancel()}>
      취소
    </GoingButton>
  );
  let title: ReactNode;
  let hint: string;
  let left: ReactNode = null;
  let mic: ReactNode = null;
  let wrong = false;
  if (turn && turn.text !== null) {
    title = state.going ? "보내는 중…" : "이렇게 들었어요";
    hint = state.going
      ? ""
      : turn.auto
        ? `${SHOW_MS / 1000}초 뒤에 보내요.`
        : "저절로 보내지 않아요. 확인하고 보내기를 눌러 주세요.";
  } else if (s.phase === "idle" && props.replying) {
    title = <>답을 만드는 중 {state.sentAt !== null && <Elapsed since={state.sentAt} />}</>;
    hint = "답은 위의 대화에 나와요. 끝나면 이어서 말할 수 있어요.";
    if (props.onStop)
      left = (
        <GoingButton key="stop" onClick={props.onStop}>
          ■ 답 중지
        </GoingButton>
      );
    mic = <Mic key="wait" name="답이 끝난 뒤에" icon="🎤" />;
  } else if (s.phase === "idle") {
    const note = state.note ?? s.note?.text;
    wrong = !!s.note?.error;
    title = note ?? "말할 차례예요";
    hint = meeting
      ? `${DICTATION_TEXT.meeting}.`
      : state.note
        ? "다시 눌러 처음부터 말해 주세요."
        : note
          ? "보낸 것은 없어요."
          : "아래 단추를 누르고 말하세요. 한 번에 2분까지예요.";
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
    hint = "다 말했으면 한 번 더 눌러 주세요.";
    left = cancel;
    mic = <Mic key="done" name="다 말했어요" icon="✓" on onClick={() => voice.finish()} />;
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
        {turn?.text && <p className="talk-heard">{turn.text}</p>}
        {hint && <p className="talk-hint muted">{hint}</p>}
      </div>
      {turn?.auto && turn.text !== null && (
        <div className="talk-count" aria-hidden>
          <i style={{ animationDuration: `${SHOW_MS}ms` }} />
        </div>
      )}
      {turn && turn.text !== null ? (
        !state.going && (
          <div className="talk-send">
            <GoingButton key="fix" onClick={props.onClose}>
              고치기
            </GoingButton>
            <GoingButton key="send" className="primary" data-sends onClick={() => props.onSend(turn)}>
              {turn.auto ? "지금 보내기" : "보내기"}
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
