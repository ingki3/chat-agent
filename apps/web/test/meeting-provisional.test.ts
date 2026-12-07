import { expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { meetingLines, type MeetingTranscript } from "@agentlee/shared";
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
  const lines = ["잠정"];
  expect(shownProvisional(lines, { status: "recording" }, null)).toEqual(lines);
  expect(shownProvisional(lines, { status: "recording" }, { phase: "recording" })).toEqual(lines);
  for (const phase of ["finishing", "done", "failed"] as const)
    expect(shownProvisional(lines, { status: "recording" }, { phase }), phase).toEqual([]);
  for (const status of ["finishing", "finalizing", "stopped", "done"] as const)
    expect(shownProvisional(lines, { status }, null), status).toEqual([]);
  expect(shownProvisional(null, { status: "recording" }, null)).toEqual([]);
  expect(shownProvisional(lines, undefined, null)).toEqual([]);
});

it("the list follows them as they change; the translation's source is the transcript alone", () => {
  const lines = meetingLines(transcript);
  expect(followKey(lines, ["가"])).not.toBe(followKey(lines));
  expect(followKey(lines, ["가나"])).not.toBe(followKey(lines, ["가"]));
  // The transcript shown (and adopted for translations) has no place for them.
  expect(JSON.stringify(shownTranscript(transcript, null, true))).not.toContain("provisional");
});
