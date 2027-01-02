import { useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMatch, useNavigate } from "react-router";
import { conversations } from "../api.js";
import { MEETINGS_KEY, mmss, useNow } from "./Meeting.js";
import { recorder } from "./recorder.js";

/** Made with the bar: its clock starts at the time it is then. */
function Recorded({ since }: { since: number }) {
  return `회의 녹음 중 ${mmss(useNow(true) - since)}`;
}

/**
 * At the top of every screen (#724) while this page records a meeting whose own bar is not in view: that it does, its
 * end and the way back. In the same place, a start that failed once its conversation had been left.
 */
export function RecordingBar() {
  const rec = useSyncExternalStore(recorder.subscribe, recorder.snapshot);
  const start = useSyncExternalStore(recorder.subscribe, recorder.starting);
  const viewed = useSyncExternalStore(recorder.subscribe, recorder.viewed);
  const at = useMatch("/c/:id")?.params.id ?? null;
  const home = useMatch("/") !== null;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const on = (rec?.phase === "recording" || rec?.phase === "finishing") && viewed !== rec.conversationId;
  // Where it was started says why itself.
  const told = start?.conversationId ? at === start.conversationId : home;
  const failed = told ? null : start?.failed;
  const id = failed ? start!.conversationId : on ? rec.conversationId : null;
  // What the page read of it (never asked for by this bar).
  const c = useQuery({
    queryKey: ["conversation", id],
    queryFn: () => conversations.get(id!),
    enabled: false,
  }).data;
  const go = () => navigate(`/c/${id}${c?.meetingCardId ? `#m-${c.meetingCardId}` : ""}`);
  if (failed)
    return (
      <div className="recording-bar failed" role="alert" data-testid="meeting-start-failed">
        <span className="recording-bar-text">
          <b>회의를 시작하지 못했어요</b> <span>{failed.text}</span>
        </span>
        {id && (
          <button type="button" className="small" onClick={() => void go()}>
            대화로 가기
          </button>
        )}
        <button type="button" className="small" onClick={recorder.forget}>
          닫기
        </button>
      </div>
    );
  if (!on) return null;
  const recording = rec.phase === "recording";
  return (
    <div className="recording-bar" role="region" aria-label="회의 녹음" data-testid="recording-bar">
      <span className={`meeting-dot${recording ? " live" : ""}`} aria-hidden="true" />
      <b>{recording ? <Recorded since={rec.startedAt} /> : "녹음을 마무리하는 중이에요"}</b>
      <span className="recording-bar-title muted">{c?.title}</span>
      <button type="button" className="small" onClick={() => void go()}>
        회의로 가기
      </button>
      {recording && (
        <button
          type="button"
          className="small danger"
          onClick={() => void recorder.finish().then(() => qc.invalidateQueries({ queryKey: MEETINGS_KEY }))}
          data-testid="recording-bar-finish"
        >
          회의 종료
        </button>
      )}
    </div>
  );
}
