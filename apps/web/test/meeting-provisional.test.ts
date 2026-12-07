import { expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MEETING_PROVISIONAL_JOIN,
  MEETING_PROVISIONAL_OFF_TEXT,
  meetingLines,
  meetingProvisionalText,
  type MeetingTranscript,
} from "@agentlee/shared";
import { followKey, shownProvisional, shownTranscript, Transcript } from "../src/meeting/Meeting.js";

/**
 * #286 stage 2 — the provisional lines on the page: shown dimmed after the confirmed transcript ('받아쓰는 중…'), only
 * while the meeting records and never once this tab's own recording is being finished; never translated and never
 * part of the translation's source (the transcript shown is the same with or without them). Rendered on the server
 * (no browser).
 */

vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));

const transcript: MeetingTranscript = {
  version: 3,
  liveTail: [],
  pieces: [
    {
      seq: 1,
      status: "done",
      errorCode: null,
      segments: [
        {
          startMs: 0,
          endMs: 2000,
          text: "확정된 첫 줄",
          speaker: 0,
          translation: { lang: "en", text: "[en] 확정된 첫 줄" },
        },
      ],
    },
  ],
};

const render = (provisional: readonly string[], lines = meetingLines(transcript)) =>
  renderToStaticMarkup(
    createElement(Transcript, {
      lines,
      provisional,
      head: "",
      folded: false,
      onFold: () => undefined,
      hideTranslation: false,
    }),
  );

it("shown dimmed after every confirmed line, in order, with '받아쓰는 중…' — never with a translation", () => {
  const html = render(["방금 한 말", "그 다음 말"]);
  const confirmed = html.indexOf("확정된 첫 줄");
  const shown = html.indexOf('data-testid="meeting-provisional"');
  expect(confirmed).toBeGreaterThan(-1);
  expect(shown).toBeGreaterThan(html.lastIndexOf('data-testid="meeting-translation"'));
  const part = html.slice(html.lastIndexOf("<p", shown));
  expect(part).toContain('class="meeting-line meeting-provisional"');
  expect(part).toContain("받아쓰는 중…");
  expect(part.indexOf("방금 한 말")).toBeLessThan(part.indexOf("그 다음 말"));
  expect(part).not.toContain("meeting-translation");
  expect(part).not.toContain("meeting-time");
  // None: nothing of it.
  expect(render([])).not.toContain("meeting-provisional");
  // Only provisional lines yet: they stand in for '아직 받아쓴 내용이 없어요'.
  const only = render(["첫 말"], []);
  expect(only).toContain("첫 말");
  expect(only).not.toContain("아직 받아쓴 내용이 없어요");
  expect(render([], [])).toContain("아직 받아쓴 내용이 없어요");
});

it("only while the meeting records, and never once this tab's own recording is being finished (or over)", () => {
  const p = { lines: ["잠정"] };
  const shown = { lines: ["잠정"], off: false };
  const none = { lines: [], off: false };
  expect(shownProvisional(p, { status: "recording" }, null)).toEqual(shown);
  expect(shownProvisional(p, { status: "recording" }, { phase: "recording" })).toEqual(shown);
  for (const phase of ["finishing", "done", "failed"] as const)
    expect(shownProvisional(p, { status: "recording" }, { phase }), phase).toEqual(none);
  for (const status of ["finishing", "finalizing", "stopped", "done"] as const)
    expect(shownProvisional(p, { status }, null), status).toEqual(none);
  expect(shownProvisional(null, { status: "recording" }, null)).toEqual(none);
  expect(shownProvisional(p, undefined, null)).toEqual(none);
});

it("PR #293 r10 P3: lines off for this meeting (too many failures) — said so while it records, the recording going on", () => {
  const off = { lines: [], off: true };
  expect(shownProvisional(off, { status: "recording" }, null)).toEqual({ lines: [], off: true });
  expect(shownProvisional(off, { status: "recording" }, { phase: "finishing" })).toEqual({
    lines: [],
    off: false,
  });
  expect(shownProvisional(off, { status: "stopped" }, null)).toEqual({ lines: [], off: false });
  const html = renderToStaticMarkup(
    createElement(Transcript, {
      lines: meetingLines(transcript),
      provisional: [],
      provisionalOff: true,
      head: "",
      folded: false,
      onFold: () => undefined,
      hideTranslation: false,
    }),
  );
  expect(html).toContain('data-testid="meeting-provisional-off"');
  expect(html).toContain(MEETING_PROVISIONAL_OFF_TEXT);
  expect(render([])).not.toContain("meeting-provisional-off");
});

it("PR #293 r10 P1: the lines are shown joined by the one shared join (what the server masks in that form)", () => {
  const html = render(["violet", "tulip"]);
  const text = html.replace(/<[^>]+>/g, "");
  expect(text).toContain(`violet${MEETING_PROVISIONAL_JOIN}tulip`);
  expect(meetingProvisionalText(["violet", "tulip"])).toBe(`violet${MEETING_PROVISIONAL_JOIN}tulip`);
});

it("the list follows them as they change; the translation's source is the transcript alone", () => {
  const lines = meetingLines(transcript);
  expect(followKey(lines, ["가"])).not.toBe(followKey(lines));
  expect(followKey(lines, ["가나"])).not.toBe(followKey(lines, ["가"]));
  // PR #293 r11: only the off notice coming (no line changed) — followed too.
  expect(followKey(lines, [], true)).not.toBe(followKey(lines, [], false));
  // The transcript shown (and adopted for translations) has no place for them.
  expect(JSON.stringify(shownTranscript(transcript, null, true))).not.toContain("provisional");
});
