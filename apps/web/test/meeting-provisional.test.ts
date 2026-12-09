import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MEETING_PROVISIONAL_OFF_TEXT,
  meetingLines,
  type MeetingStreamEvent,
  type MeetingTranscript,
} from "@agentlee/shared";
import {
  followKey,
  panelProvisional,
  sameSnapshot,
  shownProvisional,
  shownTranscript,
  Transcript,
} from "../src/meeting/Meeting.js";
import { shownText } from "./helpers/transcript-text.js";

/**
 * #286 stage 2 — the provisional text on the page: the server's one string, drawn exactly as it is (replan 3, RT8:
 * `white-space: pre-wrap`, never joined or folded here), dimmed after the confirmed transcript ('받아쓰는 중…'), only
 * while the meeting records and never once this tab's own recording is being finished; never translated and never
 * part of the translation's source. Rendered on the server (no browser).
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

const render = (provisional: string, lines = meetingLines(transcript), provisionalOff = false) =>
  renderToStaticMarkup(
    createElement(Transcript, {
      lines,
      provisional,
      provisionalOff,
      head: "",
      folded: false,
      onFold: () => undefined,
      hideTranslation: false,
    }),
  );

it("shown dimmed after every confirmed line, the server's one string as it is — never with a translation", () => {
  const html = render("방금 한 말  그 다음 말");
  const shown = html.indexOf('data-testid="meeting-provisional"');
  expect(html.indexOf("확정된 첫 줄")).toBeGreaterThan(-1);
  expect(shown).toBeGreaterThan(html.lastIndexOf('data-testid="meeting-translation"'));
  const part = html.slice(html.lastIndexOf("<p", shown));
  expect(part).toContain('class="meeting-line meeting-provisional"');
  expect(part).toContain("받아쓰는 중…");
  // One element, the text exactly as given (two spaces kept).
  expect(part).toContain(
    '<span class="meeting-provisional-text" data-testid="meeting-provisional-text">방금 한 말  그 다음 말</span>',
  );
  expect(part).not.toContain("meeting-translation");
  expect(part).not.toContain("meeting-time");
  expect(render("")).not.toContain("meeting-provisional");
  // Only provisional text yet: it stands in for '아직 받아쓴 내용이 없어요'.
  const only = render("첫 말", []);
  expect(only).toContain("첫 말");
  expect(only).not.toContain("아직 받아쓴 내용이 없어요");
  expect(render("", [])).toContain("아직 받아쓴 내용이 없어요");
});

it("replan 3 (RT8): the provisional text is drawn `pre-wrap` — a browser folds none of its spaces", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const css = fs.readFileSync(path.join(here, "../src/styles.css"), "utf8");
  const rule = css.match(/\.meeting-provisional-text\s*\{([^}]*)\}/);
  expect(rule?.[1]).toMatch(/white-space:\s*pre-wrap;/);
  expect(render("a  b")).toContain('class="meeting-provisional-text"');
  // The helper the tests read the screen with keeps it as it is too — the rest of the list folded as a browser does.
  const ev = {
    view: { status: "recording" },
    transcript,
    provisional: { text: "a  b\t c" },
  } as unknown as MeetingStreamEvent;
  expect(shownText(ev)).toContain("받아쓰는 중… a  b\t c");
});

it("only while the meeting records, and never once this tab's own recording is being finished (or over)", () => {
  const p = { text: "잠정" };
  const shown = { text: "잠정", off: false };
  const none = { text: "", off: false };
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
  const off = { text: "", off: true };
  expect(shownProvisional(off, { status: "recording" }, null)).toEqual({ text: "", off: true });
  expect(shownProvisional(off, { status: "recording" }, { phase: "finishing" })).toEqual({
    text: "",
    off: false,
  });
  expect(shownProvisional(off, { status: "stopped" }, null)).toEqual({ text: "", off: false });
  const html = render("", meetingLines(transcript), true);
  expect(html).toContain('data-testid="meeting-provisional-off"');
  expect(html).toContain(MEETING_PROVISIONAL_OFF_TEXT);
  expect(render("")).not.toContain("meeting-provisional-off");
});

it("the list follows the text as it changes (and the off notice alone); the translation's source is the transcript alone", () => {
  const lines = meetingLines(transcript);
  expect(followKey(lines, "가")).not.toBe(followKey(lines));
  expect(followKey(lines, "가나")).not.toBe(followKey(lines, "가"));
  // PR #293 r11: only the off notice coming (no line changed) — followed too.
  expect(followKey(lines, "", true)).not.toBe(followKey(lines, "", false));
  // The transcript shown (and adopted for translations) has no place for it.
  expect(JSON.stringify(shownTranscript(transcript, null, true))).not.toContain("provisional");
});

it("PR #293 r14: the text only beside its own snapshot's transcript (a read of its own: hidden until the next snapshot); the off notice whatever the list", () => {
  const stream = { p: { text: "잠정" }, transcript };
  const rec = { status: "recording" } as const;
  // Its own snapshot (the same object, or the cache's copy of it).
  expect(sameSnapshot(transcript, transcript)).toBe(true);
  expect(sameSnapshot(JSON.parse(JSON.stringify(transcript)) as MeetingTranscript, transcript)).toBe(true);
  expect(panelProvisional(stream, true, rec, null)).toEqual({ text: "잠정", off: false });
  // Another transcript (a read of its own, the held words masked otherwise): not with it.
  const read: MeetingTranscript = { ...transcript, liveTail: [{ seq: 1, index: 0, text: "앞말" }] };
  expect(sameSnapshot(read, transcript)).toBe(false);
  expect(sameSnapshot(undefined, transcript)).toBe(false);
  expect(panelProvisional(stream, false, rec, null)).toEqual({ text: "", off: false });
  // The off notice has no words: shown beside any list.
  expect(panelProvisional({ p: { text: "", off: true }, transcript }, false, rec, null)).toEqual({
    text: "",
    off: true,
  });
  expect(panelProvisional(null, false, rec, null)).toEqual({ text: "", off: false });
});

it("PR #293 r14 P3: a replacement of the same length is followed too", () => {
  const lines = meetingLines(transcript);
  expect(followKey(lines, "가 나 다 라")).not.toBe(followKey(lines, "가\n나\n다\n라"));
});

it("#300 (A4): the provisional translation — dimmed under the provisional text as '(잠정)', hidden with the translations, only with its text and only beside its own snapshot", () => {
  const withTr = (hideTranslation: boolean) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        lines: meetingLines(transcript),
        provisional: "회의를 시작합니다. 오늘",
        provisionalTranslation: "[en] 회의를 시작합니다.",
        head: "",
        folded: false,
        onFold: () => undefined,
        hideTranslation,
      }),
    );
  const html = withTr(false);
  const p = html.slice(html.indexOf('data-testid="meeting-provisional"'));
  expect(p).toContain('data-testid="meeting-provisional-translation"');
  expect(p).toContain("(잠정)");
  expect(p.indexOf("[en] 회의를 시작합니다.")).toBeGreaterThan(p.indexOf("회의를 시작합니다. 오늘"));
  // Hidden with the translations (this browser's choice).
  expect(withTr(true)).not.toContain("meeting-provisional-translation");
  expect(withTr(true)).toContain("회의를 시작합니다. 오늘");
  // Its text drawn as it is too.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const css = fs.readFileSync(path.join(here, "../src/styles.css"), "utf8");
  expect(css.match(/\.meeting-provisional-translation-text\s*\{([^}]*)\}/)?.[1]).toMatch(
    /white-space:\s*pre-wrap;/,
  );
  // The same rules as its text: while it records, never once this tab finishes, only with its text.
  const pr = { text: "잠정", translation: "[en] 잠정." };
  expect(shownProvisional(pr, { status: "recording" }, null)).toEqual({
    text: "잠정",
    off: false,
    translation: "[en] 잠정.",
  });
  expect(shownProvisional(pr, { status: "recording" }, { phase: "finishing" })).toEqual({
    text: "",
    off: false,
  });
  expect(shownProvisional(pr, { status: "finalizing" }, null)).toEqual({ text: "", off: false });
  expect(shownProvisional({ text: "", translation: "[en] 잠정." }, { status: "recording" }, null)).toEqual({
    text: "",
    off: false,
  });
  // A read of its own beside it (another transcript): neither.
  const stream = { p: pr, transcript };
  const rec = { status: "recording" } as const;
  expect(panelProvisional(stream, true, rec, null)).toMatchObject({ translation: "[en] 잠정." });
  expect(panelProvisional(stream, false, rec, null)).toEqual({ text: "", off: false });
  // The list follows it as it grows.
  const lines = meetingLines(transcript);
  expect(followKey(lines, "잠정", false, "[en] 잠정.")).not.toBe(followKey(lines, "잠정", false, ""));
  // The helper the server's tests read the page with shows it.
  const ev = { view: { status: "recording" }, transcript, provisional: pr } as unknown as MeetingStreamEvent;
  expect(shownText(ev)).toContain("(잠정) [en] 잠정.");
});
