import { memo, useEffect, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { catalogued, type ChatSettings, type Conversation } from "@agentlee/shared";
import { ApiError, errorText, meetingsApi } from "../api.js";
import { MeetingPanel, MEETINGS_KEY, MeetingStart, START_LOST } from "./Meeting.js";
import { recorder } from "./recorder.js";

/**
 * A meeting in a used conversation (#724): its button in the composer, the panel that starts it in the composer's place
 * (what is written and attached stays the composer's), and its card among the messages.
 */

/** The switch is on for this account. */
const useMeetings = (): boolean =>
  useQuery({ queryKey: MEETINGS_KEY, queryFn: meetingsApi.state }).data?.enabled === true;

/**
 * Why no meeting can be started from the composer now, in words (null: one can) — one answer for the two ways in, its
 * button and the menu's. One sound at a time: none of a meeting's is open here, nor is the composer spoken to.
 */
export const useNoMeeting = (composer: { spoken: boolean; sending: boolean }): string | null => {
  const meeting = useSyncExternalStore(recorder.subscribe, () => recorder.active());
  if (meeting) return "녹음 중인 회의가 있어요";
  if (composer.spoken) return "음성 입력을 끝낸 뒤에 시작할 수 있어요";
  return composer.sending ? "보내는 중이에요. 잠시 뒤에 시작해 주세요" : null;
};

type Way = { onOpen: () => void; no: string | null };
export function MeetingOpen({ onOpen, no }: Way) {
  if (!useMeetings()) return null;
  return (
    <button
      type="button"
      className="small meeting-open"
      disabled={!!no}
      title={no ?? "이 대화에서 회의를 녹음하고 받아써요"}
      onClick={onOpen}
      data-testid="meeting-open"
    >
      🎙️ 회의
    </button>
  );
}

/** The same in the conversation's menu, where the composer has no room for it. */
export function MeetingMenuItem({ onOpen, no }: Way) {
  if (!useMeetings()) return null;
  return (
    <button type="button" role="menuitem" className="meeting-menu" disabled={!!no} onClick={onOpen}>
      🎙️ 회의
      {/* (A finger finds no title.) */}
      {no && <small>{no}</small>}
    </button>
  );
}

/** The panel stands for `id` while it is opened, and while a start of it is under way or failed (come back to). */
export const useStartHere = (id: string | undefined, opened: boolean): boolean => {
  const start = useSyncExternalStore(recorder.subscribe, recorder.starting);
  return opened || (!!id && start?.conversationId === id);
};

/** No meeting in this conversation, ever or while it is shared: a new one is where to go. */
const NOT_HERE: Record<string, string> = {
  meeting_here_already: "이 대화에는 이미 회의가 있어요",
  meeting_not_here: "여기서는 회의를 시작할 수 없어요",
  meeting_shared_here: "공유 중인 대화예요",
};

/** In the composer's place: the start's choices — or that no meeting can be here, or whether one began is not known. */
export function StartHere({
  c,
  selection,
  onClose,
}: {
  c: Conversation;
  selection: ChatSettings | null | undefined;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const start = useSyncExternalStore(recorder.subscribe, recorder.starting);
  const mine = start?.conversationId === c.id ? start : null;
  const failed = mine?.failed;
  // Told here: not again by the bar once this conversation is left.
  const told = !!failed;
  useEffect(() => (told ? recorder.forget : undefined), [told]);
  const close = () => {
    recorder.forget();
    onClose();
  };
  // What this page knows already is said before anything is asked for; the rest by the server's refusal.
  const known = c.kind === "meeting" ? "meeting_here_already" : c.kind !== "normal" ? "meeting_not_here" : "";
  const code = mine && !failed ? "" : (failed?.code ?? known);
  const lost = code === START_LOST;
  if (!lost && !NOT_HERE[code])
    return <MeetingStart here={{ id: c.id, onClose: close }} selection={selection} />;
  return (
    <div className="meeting-start here" data-testid="meeting-start">
      {!lost && <h3>🎙️ {NOT_HERE[code]}</h3>}
      <p className="small" role="alert" data-testid="meeting-start-notice">
        {failed?.text ?? errorText(new ApiError(409, code))}
      </p>
      <div className="meeting-here-actions">
        {!lost && (
          <button
            type="button"
            className="primary"
            onClick={() => {
              close();
              void navigate("/");
            }}
          >
            새 대화에서 회의 시작
          </button>
        )}
        <button type="button" className="ghost" onClick={close}>
          {lost ? "닫기" : "취소"}
        </button>
      </div>
    </div>
  );
}

const MeetingCard = memo(function MeetingCard({
  id,
  conversationId,
}: {
  id: string;
  conversationId: string;
}) {
  return (
    <div id={`m-${id}`} data-key={id} className="msg assistant" data-testid="meeting-card">
      <div className="research-card meeting-card">
        <MeetingPanel conversationId={conversationId} card />
      </div>
    </div>
  );
});
/** The meeting's card, in the place of its message `id` (#608: by its listed name). */
export const meetingCard = catalogued("card.meeting", (id: string, conversationId: string) => (
  <MeetingCard key={id} id={id} conversationId={conversationId} />
)).item;
