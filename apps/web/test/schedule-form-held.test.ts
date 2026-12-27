import { createElement as h } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { ChangeSettingsRequest, ChatSettings, Schedule } from "@agentlee/shared";
import { schedules, settings } from "../src/api.js";
import { outerConfirmed, outerEra, outerExpired } from "../src/outer-login.js";
import { ScheduleForm } from "../src/schedules/ScheduleForm.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

/** #499: the schedule form holds the page while it says anything else than when it opened — its runtime·model too. */
const chip = vi.hoisted(() => ({ change: null as null | ((c: ChangeSettingsRequest) => Promise<void>) }));
vi.mock("../src/chat/RuntimeChip.js", () => ({
  RuntimeChip: (p: { onChange: (c: ChangeSettingsRequest) => Promise<void> }) => {
    chip.change = p.onChange;
    return null;
  },
}));

const LARGE: ChatSettings = { runtime: "claude-code", model: "large", effort: null, useShared: false };
const SMALL: ChatSettings = { ...LARGE, model: "small" };
const schedule: Schedule = {
  id: "s1",
  name: "예약",
  prompt: "y",
  timing: { type: "weekly", time: "08:00", weekdays: [1, 3] },
  timeZone: "Asia/Seoul",
  skills: ["a", "b"],
  notify: true,
  settings: LARGE,
  paused: false,
  nextRunAt: 1,
  conversationId: null,
  createdAt: 1,
  updatedAt: 1,
};

let page: ReturnType<typeof stage> | undefined;
afterEach(() => {
  page?.unmount();
  vi.restoreAllMocks();
});
/** Whether the page is held now (asked as an answer from in front asks). */
const held = () => {
  const loads = outerExpired(outerEra());
  outerConfirmed(outerEra());
  return !loads;
};
type Node = FakeElement & { kids: Node[] };
type Props = { type?: string; "aria-label"?: string; onChange: (e: object) => void };

it("held while its runtime·model is being changed or is changed, or anything ticked; as it opened again, not", async () => {
  vi.spyOn(settings, "usableRuntimes").mockResolvedValue([]);
  vi.spyOn(settings, "defaults").mockReturnValue(new Promise(() => {}));
  vi.spyOn(schedules, "preview").mockReturnValue(new Promise(() => {}));
  vi.spyOn(schedules, "options").mockResolvedValue({
    skills: [
      { name: "a", description: "" },
      { name: "b", description: "" },
    ],
  } as never);
  let answer!: (s: ChatSettings) => void;
  vi.spyOn(settings, "preview").mockImplementation(() => new Promise((r) => (answer = r)));
  const client = new QueryClient();
  const nothing = () => {};
  page = stage(() =>
    h(QueryClientProvider, { client }, h(ScheduleForm, { schedule, onSaved: nothing, onCancel: nothing })),
  );
  // What React DOM asks of text and of a <select>, the time zone's.
  Object.assign(FakeElement.prototype, { options: [] });
  Object.assign(page.win.document, {
    createTextNode: () =>
      Object.assign(new FakeElement("span", page!.win.document as never), { nodeType: 3, nodeValue: "" }),
  });
  const tick = async () => {
    await new Promise((r) => setTimeout(r, 5));
    await page!.caughtUp();
  };
  const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
  /** The boxes to tick, in the form's order: the days, the skills, the notification. */
  const boxes = () =>
    all(page!.box as unknown as Node).flatMap((el) => {
      const k = Object.keys(el).find((x) => x.startsWith("__reactProps"));
      const p = k && (el as unknown as Record<string, Props>)[k];
      return p && p.type === "checkbox" ? [p] : [];
    });
  const set = async (i: number, checked: boolean) => {
    boxes()[i]!.onChange({ target: { checked } });
    await tick();
  };
  await tick();
  expect(held()).toBe(false);
  for (const next of [SMALL, LARGE]) {
    const done = chip.change!({ model: next.model });
    await tick();
    expect(held()).toBe(true);
    answer({ ...next });
    await done;
    await tick();
    expect(held()).toBe(next === SMALL);
  }
  // The first of two days and of two skills, and the notification: taken out, and back in.
  expect(boxes()).toHaveLength(10);
  for (const i of [1, 7, 9]) {
    await set(i, false);
    expect(held()).toBe(true);
    await set(i, true);
    expect(held()).toBe(false);
  }
  await set(9, false);
  page.unmount();
  page = undefined;
  expect(held()).toBe(false);
});
