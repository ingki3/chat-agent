import { describe, expect, it } from "vitest";
import type { Message } from "@agentlee/shared";
import {
  FIRST_DISPLAY_MS,
  firstDisplayOpen,
  firstDisplayWaits,
  needsRenderer,
  type FirstDisplayState,
} from "../src/chat/first-display.js";

/**
 * #358: a conversation opened on a page whose Markdown renderer has not come yet shows its list once the renderer is
 * here (or could not come) — at most FIRST_DISPLAY_MS after the list was read, then as plain text — and at once when
 * nothing in it needs the renderer or this conversation's own message or action is on its way. (The cap's timing on a
 * real page: e2e `thread-follow-renderer.spec.ts` C8.)
 */

const read: FirstDisplayState = { listed: true, needs: true, settled: false, own: false, late: false };

const msg = (role: Message["role"], parts: Message["parts"]): Message => ({
  id: `m${Math.random()}`,
  conversationId: "c",
  seq: 1,
  role,
  parts,
  runtime: null,
  model: null,
  effort: null,
  status: "complete",
  revision: 1,
  replaces: null,
  createdAt: 1,
});

describe("the first display (#358)", () => {
  it("nothing to show, and no time counted, before the list is read", () => {
    expect(firstDisplayOpen({ ...read, listed: false })).toBe(false);
    expect(firstDisplayWaits({ ...read, listed: false })).toBe(false);
  });

  it("waits for the renderer once the list is read, the time running — at most FIRST_DISPLAY_MS", () => {
    expect(FIRST_DISPLAY_MS).toBe(2000);
    expect(firstDisplayOpen(read)).toBe(false);
    expect(firstDisplayWaits(read)).toBe(true);
    expect(firstDisplayOpen({ ...read, late: true })).toBe(true);
    expect(firstDisplayWaits({ ...read, late: true })).toBe(false);
  });

  it("shows as soon as the renderer is here, or could not come", () => {
    expect(firstDisplayOpen({ ...read, settled: true })).toBe(true);
    expect(firstDisplayWaits({ ...read, settled: true })).toBe(false);
  });

  it("shows at once when nothing in the list needs the renderer", () => {
    expect(firstDisplayOpen({ ...read, needs: false })).toBe(true);
    expect(firstDisplayWaits({ ...read, needs: false })).toBe(false);
  });

  it("this conversation's own message or action shows it at once — before the list is read too", () => {
    expect(firstDisplayOpen({ ...read, own: true })).toBe(true);
    expect(firstDisplayOpen({ ...read, listed: false, own: true })).toBe(true);
    expect(firstDisplayWaits({ ...read, own: true })).toBe(false);
  });

  it("an answer's text needs the renderer — not a card, a tool call, an empty text or a user's message", () => {
    expect(needsRenderer([msg("assistant", [{ type: "text", text: "**굵게**" }])])).toBe(true);
    expect(needsRenderer([msg("assistant", [{ type: "research", jobId: "j" }])])).toBe(false);
    expect(needsRenderer([msg("assistant", [{ type: "text", text: "" }])])).toBe(false);
    expect(needsRenderer([msg("user", [{ type: "text", text: "**질문**" }])])).toBe(false);
    // A text part marked plain (#242, a 깊이 조사 card's 요약 미리보기) is drawn as written: no renderer for it alone.
    expect(
      needsRenderer([
        msg("assistant", [
          { type: "research", jobId: "j" },
          { type: "text", text: "미리보기", plain: true },
        ]),
      ]),
    ).toBe(false);
    expect(
      needsRenderer([
        msg("assistant", [
          { type: "research", jobId: "j" },
          { type: "text", text: "**깊이 조사 보고서**를 만들었어요" },
          { type: "text", text: "미리보기", plain: true },
        ]),
      ]),
    ).toBe(true);
    expect(needsRenderer([])).toBe(false);
    expect(
      needsRenderer([
        msg("user", [{ type: "text", text: "질문" }]),
        msg("assistant", [{ type: "research", jobId: "j" }]),
        msg("assistant", [{ type: "text", text: "답" }]),
      ]),
    ).toBe(true);
  });
});
