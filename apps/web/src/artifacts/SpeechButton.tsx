import { useRef } from "react";
import { useNavigate } from "react-router";
import type { ArtifactDetail } from "@agentlee/shared";
import type { HandoverState } from "../chat/handover.js";

/** The kinds with words or values to tell (#478): not code, SVG, nor a document's file. */
export const SPEECH_KINDS: ReadonlySet<ArtifactDetail["kind"]> = new Set([
  "markdown",
  "html",
  "table",
  "chart",
]);

/** The request filled in: the id and version on screen — never the title, which is data and not the user's words. */
export const speechRequest = (id: string, version: number) =>
  `아티팩트 /a/${id}?v=${version} (버전 ${version})을 음성으로 만들어 줘. 풀어서 5분 안팎으로.\n추가 지시: `;

/**
 * "음성으로 만들기" (#478): opens the artifact's conversation with the request in its composer. Nothing is sent and
 * nothing is asked here: the user writes on and sends it.
 */
export function SpeechButton({ data, version }: { data: ArtifactDetail; version: number }) {
  const navigate = useNavigate();
  // Once per screen: a held Enter or a double click adds no second history entry.
  const handed = useRef(false);
  const hand = () => {
    if (handed.current) return;
    handed.current = true;
    void navigate(`/c/${encodeURIComponent(data.conversationId)}`, {
      state: {
        handover: { text: speechRequest(data.id, version), chips: [], speech: true },
      } satisfies HandoverState,
    });
  };
  return (
    <button type="button" onClick={hand} data-testid="artifact-speech">
      음성으로 만들기
    </button>
  );
}
