import { useContext, useRef, type ReactNode } from "react";
import { artifactRawPath, type ArtifactVersionInfo } from "@agentlee/shared";
import { MotionPlay } from "../chat/motion-play.js";
import { Mp4Button } from "./Mp4Button.js";
import { ARTIFACT_SANDBOX } from "./viewer.js";

/**
 * A moving picture in the conversation (#758): at rest until it is pressed — nothing of the page is asked for before —,
 * then its original in the artifact page's own sandboxed frame, where the page's bar plays and pauses it. The
 * card under it (`children`) opens that page.
 */
export function MotionCard({
  id,
  info,
  mp4,
  children,
}: {
  id: string;
  info: ArtifactVersionInfo;
  /** Whether its MP4 can be made. */
  mp4: boolean;
  children: ReactNode;
}) {
  const { playing, play } = useContext(MotionPlay)!;
  const pressed = useRef(false);
  const on = playing?.artifactId === id && playing.version === info.version;
  return (
    <div className="motion-card" data-testid="motion-card">
      <div className="motion-stage">
        {on ? (
          <iframe
            // Another text of the same version (a value masked since): another frame.
            key={info.contentHash}
            ref={(frame) => {
              if (frame && pressed.current) frame.focus({ preventScroll: true });
              pressed.current = false;
            }}
            title={info.title}
            src={artifactRawPath(id, info.version)}
            sandbox={ARTIFACT_SANDBOX}
            referrerPolicy="no-referrer"
            data-testid="motion-frame"
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              pressed.current = true;
              play({ artifactId: id, version: info.version });
            }}
          >
            <span aria-hidden>▶</span> 누르면 재생돼요
          </button>
        )}
      </div>
      <div className="motion-row">
        {children}
        {on && (
          <button type="button" className="small ghost" onClick={() => play(null)}>
            닫기
          </button>
        )}
        {mp4 && <Mp4Button key={info.version} id={id} version={info.version} />}
      </div>
    </div>
  );
}

/** Its place while the answer makes one. */
export const MotionMaking = () => (
  <div className="motion-stage" role="status" data-testid="motion-making">
    <p className="muted">움직이는 그림을 만드는 중…</p>
  </div>
);
