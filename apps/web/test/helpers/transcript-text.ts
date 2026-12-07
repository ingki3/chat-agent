import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { meetingLines, type MeetingStreamEvent } from "@agentlee/shared";
import { shownProvisional, Transcript } from "../../src/meeting/Meeting.js";

/**
 * The text the panel's transcript list shows for one live-stream event (PR #293 r10): the real `Transcript`, rendered
 * on the server, its tags stripped — what a reader sees, joins and spacing included. For the server's tests too (the
 * importer mocks `src/Sidebar.js`, as the web tests do).
 */
export function shownText(ev: MeetingStreamEvent): string {
  const p = shownProvisional(ev.provisional ?? null, ev.view, null);
  const html = renderToStaticMarkup(
    createElement(Transcript, {
      lines: meetingLines(ev.transcript),
      provisional: p.lines,
      provisionalOff: p.off,
      head: "",
      folded: false,
      onFold: () => undefined,
      hideTranslation: false,
    }),
  );
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
}
