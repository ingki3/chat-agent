import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { meetingLines, type MeetingStreamEvent } from "@agentlee/shared";
import {
  panelProvisional,
  sameSnapshot,
  shownProvisional,
  Transcript,
  type StreamProvisional,
} from "../../src/meeting/Meeting.js";

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");

/** The provisional text's element (replan 3, RT8): drawn with `white-space: pre-wrap` (styles.css). */
const PRE_WRAP = /(<span class="meeting-provisional-text"[^>]*>)([^<]*)(<\/span>)/;

/**
 * The text the panel's transcript list shows for one live-stream event (PR #293 r10): the real `Transcript`, rendered
 * on the server, its tags stripped, its white space as a browser shows it — folded (`white-space: normal`, the list)
 * everywhere but in the provisional text, which is `pre-wrap` (replan 3, RT8: kept as it is). For the server's tests
 * too (the importer mocks `src/Sidebar.js`, as the web tests do).
 */
export function shownText(ev: MeetingStreamEvent): string {
  return render(ev.transcript, shownProvisional(ev.provisional ?? null, ev.view, null));
}

/**
 * The panel's list as it decides it (PR #293 r14): the transcript it shows (`shown` — a snapshot's, or a read of its
 * own), and the provisional text of the stream's last snapshot only beside that snapshot's own transcript.
 */
export function panelText(
  view: MeetingStreamEvent["view"],
  shown: MeetingStreamEvent["transcript"],
  stream: StreamProvisional | null,
): string {
  return render(shown, panelProvisional(stream, sameSnapshot(shown, stream?.transcript), view, null));
}

function render(
  transcript: MeetingStreamEvent["transcript"],
  p: { text: string; off: boolean; translation?: string },
): string {
  const html = renderToStaticMarkup(
    createElement(Transcript, {
      lines: meetingLines(transcript),
      provisional: p.text,
      provisionalOff: p.off,
      provisionalTranslation: p.translation ?? "",
      head: "",
      folded: false,
      onFold: () => undefined,
      hideTranslation: false,
    }),
  );
  const kept = html.match(PRE_WRAP)?.[2];
  const fold = (part: string) => decode(part.replace(/<[^>]+>/g, "").replace(/[ \t\n\r\f]+/g, " "));
  if (kept === undefined) return fold(html);
  const [before, after] = html.split(PRE_WRAP).filter((_, i) => i === 0 || i === 4);
  return fold(before ?? "") + decode(kept) + fold(after ?? "");
}
