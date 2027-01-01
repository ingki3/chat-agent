import type { Conversation } from "@agentlee/shared";
import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { onceEach, sidebarLists } from "../src/conversation-list.js";
import { MoreButton } from "../src/ItemList.js";
import { byDate } from "../src/list-view.js";

/** #712: what the sidebar shows of the conversations read, and how `/conversations` bundles them by date. */

const c = (id: string, updatedAt: number, more: Partial<Conversation> = {}): Conversation => ({
  id,
  title: id,
  pinned: false,
  kind: "normal",
  lastRuntime: null,
  forkedFrom: null,
  revision: 0,
  researchMode: false,
  settings: null,
  fallbackNotice: null,
  newResult: false,
  owned: true,
  createdAt: 0,
  updatedAt,
  ...more,
});
/** `n` conversations in the server's order: c0 the most recent. */
const many = (n: number) => Array.from({ length: n }, (_, i) => c(`c${i}`, 10_000 - i));
const ids = (items: readonly Conversation[]) => items.map((x) => x.id);
const TEN = ids(many(10));

describe("the sidebar's lists (C1, C2)", () => {
  it("every pinned one and the ten most recent, however many were read", () => {
    const pinned = Array.from({ length: 60 }, (_, i) => c(`p${i}`, 9_000 - i * 100, { pinned: true }));
    const lists = sidebarLists([...pinned, ...many(40)], undefined);
    expect(ids(lists.pinned)).toEqual(ids(pinned));
    expect(ids(lists.recent)).toEqual(TEN);
    expect(ids(sidebarLists(many(3), undefined).recent)).toEqual(["c0", "c1", "c2"]);
  });

  it("a result not opened yet shows from any page read, in its place by time — gone once seen", () => {
    const read = many(100);
    read[30] = { ...read[30]!, newResult: true };
    read[70] = { ...read[70]!, newResult: true };
    expect(ids(sidebarLists(read, undefined).recent)).toEqual([...TEN, "c30", "c70"]);
    read[30] = { ...read[30]!, newResult: false };
    expect(ids(sidebarLists(read, undefined).recent)).toEqual([...TEN, "c70"]);
  });

  it("the one on screen shows, read by the list or not — once, and never twice", () => {
    expect(ids(sidebarLists(many(40), c("c20", 9_980)).recent)).toEqual([...TEN, "c20"]);
    expect(ids(sidebarLists(many(40), c("c3", 9_997)).recent)).toEqual(TEN);
    expect(ids(sidebarLists(many(40), c("far", 1)).recent)).toEqual([...TEN, "far"]);
    expect(ids(sidebarLists(many(40), c("far", 1, { pinned: true })).pinned)).toEqual(["far"]);
  });

  it("one just made and not in the list yet is one of the ten", () => {
    expect(ids(sidebarLists(many(40), c("new", 20_000)).recent)).toEqual(["new", ...TEN.slice(0, 9)]);
  });

  it("in both, the list's own name, pin and time are shown, not the screen's older ones", () => {
    const sent = [c("old", 20_000, { title: "새 이름" }), ...many(40)];
    const lists = sidebarLists(sent, c("old", 1, { title: "옛 이름", pinned: true }));
    expect(lists.pinned).toEqual([]);
    expect(lists.recent[0]).toEqual(sent[0]);
    expect(ids(lists.recent)).toEqual(["old", ...TEN.slice(0, 9)]);
  });

  it("a family member's conversation on screen is never in my list", () => {
    for (const owned of [false, undefined]) {
      const lists = sidebarLists(many(2), c("theirs", 20_000, { owned }));
      expect(ids([...lists.pinned, ...lists.recent])).toEqual(["c0", "c1"]);
    }
  });

  it("one that moved between two pages' reads is there once, as the later read says", () => {
    const pages = [c("a", 9, { pinned: true }), c("b", 8), c("a", 7)];
    expect(onceEach(pages)).toEqual([pages[1], pages[2]]);
  });
});

describe("더 보기 (C3, C4)", () => {
  /** A list of two pages, its first one read: as drawn then, and its reads. */
  async function drawn() {
    const reads: { page: number; signal: AbortSignal; answer: () => void }[] = [];
    const list = new InfiniteQueryObserver(new QueryClient(), {
      queryKey: ["list"],
      queryFn: ({ pageParam, signal }) =>
        new Promise<number>((done) => reads.push({ page: pageParam, signal, answer: () => done(pageParam) })),
      initialPageParam: 1,
      getNextPageParam: (last) => (last === 1 ? 2 : undefined),
    });
    list.subscribe(() => {});
    reads[0]!.answer();
    await expect.poll(() => list.getCurrentResult().fetchStatus).toBe("idle");
    const button = MoreButton(list.getCurrentResult())!;
    return { list, reads, press: (button.props as { onClick: () => void }).onClick };
  }

  it("reads the next page", async () => {
    const { list, reads, press } = await drawn();
    press();
    await expect.poll(() => reads.map((r) => r.page)).toEqual([1, 2]);
    reads[1]!.answer();
    await expect.poll(() => list.getCurrentResult().data?.pages).toEqual([1, 2]);
  });

  it("pressed just as the list is read again, before that shows: that read is not cut off", async () => {
    const { list, reads, press } = await drawn();
    const again = list.refetch();
    press();
    await expect.poll(() => reads.length).toBe(2);
    expect(reads.map((r) => [r.page, r.signal.aborted])).toEqual([
      [1, false],
      [1, false],
    ]);
    reads[1]!.answer();
    expect((await again).data?.pages).toEqual([1]);
    expect(reads).toHaveLength(2);
  });
});

describe("bundles by date, on this device's clock (C3)", () => {
  const at = (y: number, m: number, d: number, h = 0, min = 0, ms = 0) =>
    new Date(y, m - 1, d, h, min, 0, ms).getTime();
  const now = at(2027, 1, 10, 15);
  const label = (updatedAt: number, pinned = false, when = now) =>
    byDate([{ updatedAt, pinned }], when).map((g) => g.label);

  it.each([
    ["오늘", at(2027, 1, 10), at(2027, 1, 10, 15)],
    ["지난 7일", at(2027, 1, 3), at(2027, 1, 10) - 1],
    ["지난 30일", at(2026, 12, 11), at(2027, 1, 3) - 1],
    ["2026년 12월", at(2026, 12, 1), at(2026, 12, 11) - 1],
    ["2026년 11월", at(2026, 11, 1), at(2026, 12, 1) - 1],
    ["2025년 12월", at(2025, 12, 31), at(2026, 1, 1) - 1],
  ])("%s: from its first moment to its last", (name, first, last) => {
    expect([label(first), label(last)]).toEqual([[name], [name]]);
  });

  it("right after midnight, yesterday evening is no longer today", () => {
    const midnight = at(2027, 1, 11);
    expect(label(midnight - 1, false, midnight)).toEqual(["지난 7일"]);
    expect(label(midnight, false, midnight)).toEqual(["오늘"]);
  });

  it("a pinned one is under 고정 only; each bundle once, in the order given", () => {
    const items = [
      { id: 1, updatedAt: at(2026, 5, 1), pinned: true },
      { id: 2, updatedAt: now, pinned: true },
      { id: 3, updatedAt: now },
      { id: 4, updatedAt: at(2027, 1, 9) },
      { id: 5, updatedAt: now },
      { id: 6, updatedAt: at(2026, 5, 2) },
    ];
    expect(byDate(items, now).map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ["고정", [1, 2]],
      ["오늘", [3, 5]],
      ["지난 7일", [4]],
      ["2026년 5월", [6]],
    ]);
    expect(byDate([], now)).toEqual([]);
  });
});
