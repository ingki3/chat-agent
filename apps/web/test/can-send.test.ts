import { describe, expect, it } from "vitest";
import { SAID, whyNot, type SendFacts, type Why } from "../src/chat/can-send.js";

const none: SendFacts = {
  recording: false,
  maybeAsked: false,
  locked: false,
  blocked: false,
  empty: false,
  sending: false,
  checking: false,
  busy: false,
  uploading: false,
  offline: false,
};
const all = Object.keys(none) as Why[];

describe("whyNot (#688)", () => {
  it("nothing holds: it goes, and its button is on", () => {
    expect([whyNot(none), whyNot(none, true)]).toEqual([null, null]);
  });
  it.each(all)("%s alone stops it", (w) => expect(whyNot({ ...none, [w]: true })).toBe(w));
  it("the button is off for what nothing says at a press; on for the others, whatever else holds", () => {
    const off = all.filter((w) => whyNot({ ...none, [w]: true }, true));
    expect(off).toEqual(["blocked", "empty", "sending", "checking", "busy", "uploading"]);
    for (const w of off)
      expect(whyNot({ ...none, recording: true, locked: true, offline: true, [w]: true }, true)).toBe(w);
    expect(Object.keys(SAID)).toEqual(["locked", "offline"]);
  });
  // (As a send has always been stopped: what is said when two hold is the first one's.)
  const order: Why[] = [
    "recording",
    "maybeAsked",
    "locked",
    "blocked",
    "empty",
    "sending",
    "checking",
    "busy",
    "uploading",
    "offline",
  ];
  it.each(order.slice(1).map((w, i) => [order[i]!, w] as const))("%s comes before %s", (first, then) => {
    expect(whyNot({ ...none, [then]: true, [first]: true })).toBe(first);
  });
  it("locked is said before offline", () =>
    expect(whyNot({ ...none, locked: true, offline: true })).toBe("locked"));
});
