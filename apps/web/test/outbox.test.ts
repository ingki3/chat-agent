import { describe, expect, it, vi } from "vitest";
import { sendTagOfKey, type Message, type Run } from "@agentlee/shared";
import { ApiError, ResponseReadError } from "../src/api.js";
import { firstReplyOf } from "../src/chat/send.js";
import {
  OUTBOX_LIMIT,
  Outbox,
  PreSendError,
  restorable,
  dispatchSend,
  firstOutcome,
  followsAnswer,
  listed,
  pendingOf,
  replaced,
  sentChips,
  trayOf,
  type SendResult,
} from "../src/chat/outbox.js";

/** #308: messages on their way — one key per send, matched by id or send tag, refused / unknown kept apart. */

const entry = (key: string, extra: Partial<Parameters<Outbox["add"]>[0]> = {}) => ({
  key,
  target: "c1",
  draft: null,
  text: "안녕",
  input: "안녕 ",
  fileIds: [] as string[],
  attachments: [],
  ...extra,
});
const msg = (id: string, extra: Partial<Message> = {}): Message => ({
  id,
  conversationId: "c1",
  seq: 1,
  role: "user",
  parts: [{ type: "text", text: "안녕" }],
  runtime: null,
  model: null,
  effort: null,
  status: "complete",
  revision: 1,
  replaces: null,
  createdAt: 0,
  ...extra,
});
const run = (id: string, extra: Partial<Run> = {}): Run => ({
  id,
  conversationId: "c1",
  assistantMessageId: `a-${id}`,
  status: "running",
  errorCode: null,
  runtime: "claude-code",
  model: "m",
  effort: null,
  connectionId: null,
  createdAt: 10,
  endedAt: null,
  ...extra,
});
const result = (m: Message, r = run("r1")): SendResult => ({
  message: m,
  assistant: msg("a1", { role: "assistant" }),
  run: r,
  revision: 1,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("what a failure says about the send", () => {
  it("first attempt: a refusal of the server (or a failure before the request) wrote nothing", () => {
    expect(firstOutcome(new PreSendError(new TypeError("fetch failed")))).toBe("refused");
    for (const [status, code] of [
      [409, "run_in_progress"],
      [400, "invalid_attachment"],
      [400, "invalid_request"],
      [403, "forbidden"],
      [401, "unauthenticated"],
      [503, "shutting_down"],
    ] as const)
      expect(firstOutcome(new ApiError(status, code))).toBe("refused");
  });

  it("first attempt: no answer, a proxy's page, another 5xx or an unreadable answer may have written it", () => {
    for (const e of [
      new TypeError("Failed to fetch"),
      new DOMException("aborted", "AbortError"),
      new ApiError(502, "unknown"),
      new ApiError(403, "unknown"),
      new ApiError(503, "unknown"),
      new ApiError(500, "internal"),
      new ResponseReadError("json", "match"),
      new ResponseReadError("schema", "mismatch"),
    ])
      expect(firstOutcome(e)).toBe("unknown");
  });
});

describe("the outbox", () => {
  it("keeps a send with its key's send tag; full or closed, a new one is not taken (the composer keeps its text)", async () => {
    const o = new Outbox();
    expect(o.add(entry("k-1"))).toBe(true);
    await flush();
    await vi.waitFor(() => expect(o.get("k-1")?.tag).not.toBeNull());
    expect(o.get("k-1")?.tag).toBe(await sendTagOfKey("k-1"));
    for (let i = 2; i <= OUTBOX_LIMIT; i++) expect(o.add(entry(`k-${i}`))).toBe(true);
    expect(o.add(entry("k-over"))).toBe(false);
    const closed = new Outbox();
    closed.close();
    expect(closed.add(entry("k-x"))).toBe(false);
  });

  it("a list shows an entry by the answer's message id, or by its send tag before any answer", async () => {
    const o = new Outbox();
    o.add(entry("k-a"));
    o.add(entry("k-b"));
    o.add(entry("k-c", { target: "c2" }));
    await vi.waitFor(() => expect(o.snapshot().every((e) => e.tag)).toBe(true));
    o.confirm("k-a", msg("m-a"));
    const tagB = o.get("k-b")!.tag!;
    const rows = [msg("m-a"), msg("m-b", { sendTag: tagB }), msg("x", { role: "assistant", sendTag: "no" })];
    expect(listed(o.get("k-a")!, rows)).toBe(true);
    expect(listed(o.get("k-b")!, rows)).toBe(true);
    expect(pendingOf(o.snapshot(), (e) => e.target === "c1", rows)).toEqual([]);
    expect(pendingOf(o.snapshot(), (e) => e.target === "c1", [])).toHaveLength(2);
    o.settleListed("c1", rows);
    expect(o.snapshot().map((e) => e.key)).toEqual(["k-c"]);
  });

  it("accepted ones do not count toward the cap", () => {
    const o = new Outbox();
    for (let i = 1; i <= OUTBOX_LIMIT; i++) {
      o.add(entry(`k-${i}`));
      o.confirm(`k-${i}`, msg(`m-${i}`));
    }
    expect(o.add(entry("k-more"))).toBe(true);
  });

  it("a 502 that carries a `not_found` code is not a deletion", async () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    const post = vi.fn(async () => {
      throw new ApiError(502, "not_found");
    });
    expect(await dispatchSend(o, "k-1", { post, accepted: () => {} })).toBe("unknown");
    expect(o.get("k-1")?.gone).toBe(false);
  });

  it("a refused send is the composer's, not the thread's; its files stay held until it is done", () => {
    const o = new Outbox();
    o.add(entry("k-r", { fileIds: ["f1", "f2"] }));
    o.fail("k-r", "refused", "아직 답하는 중이에요.", "run_in_progress");
    expect(pendingOf(o.snapshot(), () => true, [])).toEqual([]);
    expect([...o.heldFiles()]).toEqual(["f1", "f2"]);
    o.remove("k-r");
    expect(o.heldFiles().size).toBe(0);
  });

  it("a confirmed send the list never showed (replaced in another tab) is dropped, not shown again", () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    o.dropConfirmed("k-1");
    expect(o.get("k-1")).toBeDefined(); // not answered yet: kept
    o.confirm("k-1", msg("m-1"));
    o.dropConfirmed("k-1");
    expect(o.get("k-1")).toBeUndefined();
  });

  it("another account drops everything at once", () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    o.markStarted("c1", "r1");
    o.ended.add("r0");
    o.close();
    expect(o.snapshot()).toEqual([]);
    expect(o.startedIn("c1")).toBeNull();
    expect(o.ended.size).toBe(0);
    expect(o.closed).toBe(true);
  });
});

describe("dispatchSend", () => {
  it("an answer confirms the entry with the server's message, then follows it", async () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    const accepted = vi.fn();
    const keys: string[] = [];
    const post = vi.fn(async (e: { key: string }) => {
      keys.push(e.key);
      return result(msg("m-1", { parts: [{ type: "text", text: "가린 글" }] }));
    });
    expect(await dispatchSend(o, "k-1", { post, accepted })).toBe("sent");
    expect(keys).toEqual(["k-1"]);
    expect(o.get("k-1")?.confirmed?.parts).toEqual([{ type: "text", text: "가린 글" }]);
    expect(accepted).toHaveBeenCalledOnce();
  });

  it("refused → back to the composer; unknown → said so, the list is read; never sent again by itself", async () => {
    const o = new Outbox();
    o.add(entry("k-r"));
    o.add(entry("k-u"));
    const unknown = vi.fn();
    const accepted = vi.fn();
    expect(
      await dispatchSend(o, "k-r", {
        post: () => Promise.reject(new ApiError(409, "run_in_progress")),
        accepted,
        unknown,
      }),
    ).toBe("refused");
    expect(o.get("k-r")).toMatchObject({ state: "refused", code: "run_in_progress" });
    const post = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await dispatchSend(o, "k-u", { post, accepted, unknown })).toBe("unknown");
    expect(o.get("k-u")).toMatchObject({ state: "unknown", error: "서버에 연결하지 못했어요." });
    expect(unknown).toHaveBeenCalledOnce();
    await flush();
    expect(post).toHaveBeenCalledOnce();
    expect(accepted).not.toHaveBeenCalled();
  });

  it("once unknown, always the same key: a refused 다시 보내기 (even 409 or 400) never gives it back to the composer", async () => {
    const o = new Outbox();
    o.add(entry("k-1", { fileIds: ["f1"] }));
    const keys: string[] = [];
    const answers: unknown[] = [
      new TypeError("Failed to fetch"),
      new ApiError(409, "run_in_progress"),
      new ApiError(400, "invalid_request"),
      new ApiError(400, "invalid_attachment"),
    ];
    const post = async (e: { key: string }) => {
      keys.push(e.key);
      throw answers.shift();
    };
    expect(await dispatchSend(o, "k-1", { post, accepted: () => {} })).toBe("unknown");
    for (const code of ["run_in_progress", "invalid_request", "invalid_attachment"]) {
      expect(await dispatchSend(o, "k-1", { post, accepted: () => {} })).toBe("unknown");
      expect(o.get("k-1")).toMatchObject({ state: "unknown", uncertain: true, code });
    }
    expect(keys).toEqual(["k-1", "k-1", "k-1", "k-1"]);
    const ok = vi.fn(async () => result(msg("m-1")));
    expect(await dispatchSend(o, "k-1", { post: ok, accepted: () => {} })).toBe("sent");
    expect(o.get("k-1")?.confirmed?.id).toBe("m-1");
  });

  it("one request per key at a time; none while offline; none before its send tag is ready", async () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    let answer!: (r: SendResult) => void;
    const post = vi.fn(
      (e: { tag: string | null }) =>
        new Promise<SendResult>((resolve) => {
          expect(e.tag).toBe(o.get("k-1")!.tag);
          expect(e.tag).not.toBeNull();
          answer = resolve;
        }),
    );
    const first = dispatchSend(o, "k-1", { post, accepted: () => {} });
    expect(await dispatchSend(o, "k-1", { post, accepted: () => {} })).toBe("busy");
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    answer(result(msg("m-1")));
    expect(await first).toBe("sent");

    o.add(entry("k-off"));
    const was = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
    try {
      const off = vi.fn(async () => result(msg("m-2")));
      expect(await dispatchSend(o, "k-off", { post: off, accepted: () => {} })).toBe("refused");
      expect(off).not.toHaveBeenCalled();
      o.add(entry("k-u"));
      o.fail("k-u", "unknown", "x", null);
      expect(await dispatchSend(o, "k-u", { post: off, accepted: () => {} })).toBe("unknown");
      expect(off).not.toHaveBeenCalled();
    } finally {
      if (was) Object.defineProperty(globalThis, "navigator", was);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  it("offline by the time the request would go: a send never made goes back; an unknown one keeps its key", async () => {
    const was = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const nav = { onLine: true };
    Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true });
    try {
      const o = new Outbox();
      o.add(entry("k-1"));
      const tag = o.tagOf("k-1");
      vi.spyOn(o, "tagOf").mockImplementation(async () => {
        const t = await tag;
        nav.onLine = false; // the network went while it was being prepared
        return t;
      });
      const post = vi.fn(async () => result(msg("m-1")));
      expect(await dispatchSend(o, "k-1", { post, accepted: () => {} })).toBe("refused");
      expect(o.get("k-1")?.code).toBe("offline");
      o.add(entry("k-2"));
      o.fail("k-2", "unknown", "x", null);
      expect(await dispatchSend(o, "k-2", { post, accepted: () => {} })).toBe("unknown");
      expect(post).not.toHaveBeenCalled();
    } finally {
      if (was) Object.defineProperty(globalThis, "navigator", was);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  it("the steps after the request get only the key, the conversation and the file ids", async () => {
    const o = new Outbox();
    o.add(entry("k-1", { text: "원문 비밀 글", input: "원문 비밀 글", fileIds: ["f1"] }));
    const seen: unknown[] = [];
    let answer!: (r: SendResult) => void;
    const p = dispatchSend(o, "k-1", {
      post: () => new Promise<SendResult>((resolve) => (answer = resolve)),
      follow: (_r, ref) => void seen.push(ref),
      accepted: (_r, ref) => void seen.push(ref),
    });
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    // The list shows it first (the entry is gone), then the answer comes.
    o.settleListed("c1", [msg("m-1", { sendTag: o.get("k-1")!.tag! })]);
    answer(result(msg("m-1")));
    expect(await p).toBe("sent");
    expect(seen).toEqual([
      { key: "k-1", target: "c1", fileIds: ["f1"] },
      { key: "k-1", target: "c1", fileIds: ["f1"] },
    ]);
    expect(JSON.stringify(seen)).not.toContain("원문");
  });

  it("a send tag that cannot be computed is a failure before the request: back to the composer", async () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    vi.spyOn(o, "tagOf").mockRejectedValue(new Error("no crypto"));
    const post = vi.fn(async () => result(msg("m-1")));
    expect(await dispatchSend(o, "k-1", { post, accepted: () => {} })).toBe("refused");
    expect(post).not.toHaveBeenCalled();
  });

  it("the run is picked before the message counts as accepted; after that only the server's message is kept", async () => {
    const o = new Outbox();
    o.add(
      entry("k-1", {
        text: "원문 비밀 글",
        input: "원문 비밀 글",
        fileIds: ["f1"],
        attachments: [{ key: "a1", name: "서버이름.txt", bytes: 1, status: "done" }],
      }),
    );
    const order: string[] = [];
    await dispatchSend(o, "k-1", {
      post: async () => result(msg("m-1")),
      follow: () => {
        order.push(`follow:${o.get("k-1")!.confirmed ? "confirmed" : "sending"}`);
      },
      accepted: () => {
        order.push(`accepted:${o.get("k-1")!.confirmed ? "confirmed" : "sending"}`);
      },
    });
    expect(order).toEqual(["follow:sending", "accepted:confirmed"]);
    const e = o.get("k-1")!;
    expect([e.text, e.input, e.attachments]).toEqual(["", "", []]);
    expect(e.fileIds).toEqual(["f1"]);
    expect(JSON.stringify(o.snapshot())).not.toContain("원문 비밀");
    expect(JSON.stringify(o.snapshot())).not.toContain("서버이름");
  });

  it("shown by a list read before the answer failed: the failure says nothing", async () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    let fail!: (e: unknown) => void;
    const p = dispatchSend(o, "k-1", {
      post: () => new Promise<SendResult>((_, reject) => (fail = reject)),
      accepted: () => {},
    });
    await vi.waitFor(() => expect(o.get("k-1")?.tag).not.toBeNull());
    o.settleListed("c1", [msg("m-1", { sendTag: o.get("k-1")!.tag! })]);
    fail(new TypeError("Failed to fetch"));
    expect(await p).toBe("gone");
    expect(o.snapshot()).toEqual([]);
  });

  it("an answer after the account changed starts nothing (no move, no reads)", async () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    let answer!: (r: SendResult) => void;
    const accepted = vi.fn();
    const p = dispatchSend(o, "k-1", {
      post: () => new Promise<SendResult>((resolve) => (answer = resolve)),
      accepted,
    });
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    o.close();
    answer(result(msg("m-1")));
    expect(await p).toBe("gone");
    expect(accepted).not.toHaveBeenCalled();
  });
});

describe("a deleted conversation", () => {
  it("found deleted (its read, or a send answered 404): its entries are marked gone, whatever their state", () => {
    const o = new Outbox();
    o.add(entry("k-r"));
    o.add(entry("k-u"));
    o.add(entry("k-other", { target: "c2" }));
    o.fail("k-r", "refused", "아직 답하는 중이에요.", "run_in_progress");
    o.fail("k-u", "unknown", "x", null);
    o.targetGone("c1");
    expect(o.snapshot().map((e) => [e.key, e.gone])).toEqual([
      ["k-r", true],
      ["k-u", true],
      ["k-other", false],
    ]);
    o.add(entry("k-n", { target: "c3" }));
    // Only the verified decision (the server's 404 `not_found`, passed explicitly) marks it gone — not the code alone.
    o.fail("k-n", "refused", "찾을 수 없어요.", "not_found");
    expect(o.get("k-n")?.gone).toBe(false);
    o.fail("k-n", "refused", "찾을 수 없어요.", "not_found", true);
    expect(o.get("k-n")?.gone).toBe(true);
  });

  it("accepted and deleted, in either order: simply done (never shown on the new-chat screen)", () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    o.confirm("k-1", msg("m-1"));
    o.targetGone("c1");
    expect(o.get("k-1")).toBeUndefined();
    o.add(entry("k-2"));
    o.targetGone("c1");
    expect(o.get("k-2")?.gone).toBe(true);
    o.confirm("k-2", msg("m-2"));
    expect(o.get("k-2")).toBeUndefined();
  });

  it("an unknown send whose conversation turns out deleted (404): gone — kept as possibly stored (복사·버리기 only)", async () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    o.fail("k-1", "unknown", "x", null);
    const post = vi.fn(async () => {
      throw new ApiError(404, "not_found");
    });
    expect(await dispatchSend(o, "k-1", { post, accepted: () => {} })).toBe("refused");
    expect(o.get("k-1")).toMatchObject({ gone: true, uncertain: true });
    // Known gone: never sent again.
    expect(await dispatchSend(o, "k-1", { post, accepted: () => {} })).toBe("gone");
    expect(post).toHaveBeenCalledTimes(1);
    // Any other refusal keeps it unknown (same key).
    o.add(entry("k-2"));
    o.fail("k-2", "unknown", "x", null);
    const busy = vi.fn(async () => {
      throw new ApiError(409, "run_in_progress");
    });
    expect(await dispatchSend(o, "k-2", { post: busy, accepted: () => {} })).toBe("unknown");
  });
});

describe("held before the owner is known", () => {
  it("not shown, not sent; a deleted conversation gives it back as refused; sent like any entry once released", async () => {
    const o = new Outbox();
    o.add(entry("k-h"), true);
    expect(o.get("k-h")?.state).toBe("held");
    expect(pendingOf(o.snapshot(), () => true, [])).toEqual([]);
    o.targetGone("c1");
    expect(o.get("k-h")).toMatchObject({ state: "refused", gone: true });
    o.add(entry("k-2"), true);
    const post = vi.fn(async () => result(msg("m-2")));
    expect(await dispatchSend(o, "k-2", { post, accepted: () => {} })).toBe("sent");
    expect(post).toHaveBeenCalledOnce();
  });
});

describe("the sign-in checked again", () => {
  it("every write waits while locked: the same account goes on, a closed store writes nothing", async () => {
    const o = new Outbox();
    o.setLocked(true);
    let done: boolean | null = null;
    void o.ready().then((v) => (done = v));
    await flush();
    expect(done).toBeNull();
    o.setLocked(false);
    await vi.waitFor(() => expect(done).toBe(true));
    const c = new Outbox();
    c.setLocked(true);
    const closed = c.ready();
    c.close();
    expect(await closed).toBe(false);
    // A send's request waits too.
    const o2 = new Outbox();
    o2.add(entry("k-1"));
    o2.setLocked(true);
    const post = vi.fn(async () => result(msg("m-1")));
    const p = dispatchSend(o2, "k-1", { post, accepted: () => {} });
    await flush();
    await flush();
    expect(post).not.toHaveBeenCalled();
    o2.setLocked(false);
    expect(await p).toBe("sent");
    expect(post).toHaveBeenCalledOnce();
  });

  it("a write refused for another account locks at once; only a read started after the latest 409 unlocks", () => {
    const o = new Outbox("u-son");
    expect(o.locked).toBe(false);
    const first = o.mismatch();
    expect(o.locked).toBe(true);
    // The ordinary sign-in lock clearing says nothing about the mismatch.
    o.setLocked(false);
    expect(o.locked).toBe(true);
    // Another 409 meanwhile: a read started before it (generation `first`) does not unlock.
    const second = o.mismatch();
    o.clearMismatch(first);
    expect(o.locked).toBe(true);
    o.clearMismatch(second);
    expect(o.locked).toBe(false);
  });

  it("locking keeps every entry; only closing drops them", () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    o.fail("k-1", "unknown", "x", null);
    o.setLocked(true);
    expect(o.locked).toBe(true);
    expect(o.snapshot()).toHaveLength(1);
    o.setLocked(false);
    expect(o.get("k-1")?.state).toBe("unknown");
  });
});

describe("the tray (#308 RY6)", () => {
  it("holds what no mounted composer or open thread takes care of — and only those", () => {
    const o = new Outbox();
    o.setComposer("c-here", { target: "c1", empty: true, take: async () => true, writable: true });
    o.add(entry("k-own", { composer: "c-here" }));
    o.fail("k-own", "refused", "아직 답하는 중이에요.", "run_in_progress");
    o.add(entry("k-left", { composer: "c-gone" }));
    o.fail("k-left", "refused", "아직 답하는 중이에요.", "run_in_progress");
    o.add(entry("k-gone", { composer: "c-here" }));
    o.fail("k-gone", "refused", "찾을 수 없어요.", "not_found", true);
    o.add(entry("k-unk", { target: "c2" }));
    o.fail("k-unk", "unknown", "x", null);
    o.add(entry("k-held", { target: "c3" }), true);
    const tray = () => trayOf(o, o.snapshot()).map((e) => e.key);
    // Its own composer (still mounted) takes "k-own"; "k-unk" is unknown with its thread not on screen; "k-held" waits
    // for its owner with nothing on screen showing it.
    expect(tray()).toEqual(["k-left", "k-gone", "k-unk", "k-held"]);
    o.view("c2", true);
    o.view("c3", true);
    expect(tray()).toEqual(["k-left", "k-gone"]);
    o.view("c3", false);
    o.setComposer("c-here", null);
    expect(tray()).toEqual(["k-own", "k-left", "k-gone", "k-held"]);
    // A held message of a conversation not writable for this account: never sent, in the tray.
    o.refuseHeld("c3", "권한이 없어요.", "forbidden");
    expect(o.get("k-held")).toMatchObject({ state: "refused", composer: null });
    expect(tray()).toContain("k-held");
  });

  it("sent again from the tray: still there while on its way, with nothing on screen showing it", () => {
    const o = new Outbox();
    o.add(entry("k-1", { target: "c2", composer: "c-gone" }));
    o.fail("k-1", "unknown", "x", null);
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-1"]);
    o.patch("k-1", { state: "sending" });
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-1"]);
    o.view("c2", true);
    expect(trayOf(o, o.snapshot())).toEqual([]);
  });

  it("put back into a composer: kept until that composer sends again, shown again when it goes or is emptied", () => {
    const o = new Outbox();
    o.setComposer("c-1", { target: "c1", empty: true, take: async () => true, writable: true });
    o.add(entry("k-1", { target: "c1", composer: "c-1" }));
    o.fail("k-1", "refused", "아직 답하는 중이에요.", "run_in_progress");
    o.add(entry("k-2", { target: "c1", composer: "c-old" }));
    o.fail("k-2", "refused", "아직 답하는 중이에요.", "run_in_progress");
    o.markRestored("k-1", "c-1");
    o.markRestored("k-2", "c-1");
    // Kept (the tray folds it while that composer holds it).
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-1", "k-2"]);
    expect(o.restoredIn("c-1")).toEqual(["k-1", "k-2"]);
    // The composer goes: nothing lost, both in the tray.
    o.setComposer("c-1", null);
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-1", "k-2"]);
    // Emptied by the user: back to the tray as it was, not put back again by its own composer.
    o.setComposer("c-1", { target: "c1", empty: true, take: async () => true, writable: true });
    o.unrestore("c-1");
    expect(o.get("k-1")).toMatchObject({ restoredTo: null, composer: null });
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-1", "k-2"]);
    // Put back again and sent: done with — only what it took when a question took exactly those.
    o.markRestored("k-1", "c-1");
    o.markRestored("k-2", "c-1");
    o.resent("c-1", ["k-1"]);
    expect(o.get("k-1")).toBeUndefined();
    expect(o.get("k-2")).toBeDefined();
    o.resent("c-1");
    expect(o.snapshot()).toEqual([]);
  });

  it("one composer with several refused: only the one it offers stays out of the tray (r10)", () => {
    const o = new Outbox();
    o.setComposer("c-1", { target: "c1", empty: false, take: async () => true, writable: true });
    o.add(entry("k-a", { composer: "c-1" }));
    o.fail("k-a", "refused", "아직 답하는 중이에요.", "run_in_progress");
    o.add(entry("k-b", { composer: "c-1" }));
    o.fail("k-b", "refused", "아직 답하는 중이에요.", "run_in_progress");
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-b"]);
    // The first put back into it: the next one is what it offers now.
    o.markRestored("k-a", "c-1");
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-a"]);
  });

  it("a held message put into a composer is no longer sent by itself (r10)", async () => {
    const o = new Outbox();
    o.add(entry("k-h", { target: "c3" }), true);
    o.markRestored("k-h", "c-2");
    expect(o.get("k-h")).toMatchObject({ state: "refused", restoredTo: "c-2" });
    const post = vi.fn();
    expect(await dispatchSend(o, "k-h", { post, accepted: () => {} })).toBe("busy");
    expect(post).not.toHaveBeenCalled();
  });

  it("a send replacing what was put back is counted after the replacement, in one step (r10)", () => {
    const o = new Outbox();
    for (let i = 0; i < OUTBOX_LIMIT; i++) {
      o.add(entry(`k-${i}`));
      o.fail(`k-${i}`, "refused", "x", null);
    }
    o.markRestored("k-0", "c-1");
    expect(o.add(entry("k-new"))).toBe(false);
    expect(o.add(entry("k-new", { composer: "c-1" }), false, ["k-0"])).toBe(true);
    expect(o.get("k-0")).toBeUndefined();
    expect(o.snapshot()).toHaveLength(OUTBOX_LIMIT);
  });

  it("a question that took a restored message is done with it even if let go meanwhile — never one in another composer (r10)", () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    o.fail("k-1", "refused", "x", null);
    o.add(entry("k-2"));
    o.fail("k-2", "refused", "x", null);
    o.markRestored("k-1", "c-1");
    o.markRestored("k-2", "c-1");
    o.unrestore("c-1");
    o.markRestored("k-2", "c-9");
    o.resent("c-1", ["k-1", "k-2"]);
    expect(o.get("k-1")).toBeUndefined();
    expect(o.get("k-2")).toBeDefined();
  });

  it("uncertain for life (r11): a later refusal (a 503 too) never makes it a plain refusal, and it is never put into a composer", () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    o.fail("k-1", "unknown", "x", null);
    expect(restorable(o.get("k-1"))).toBe(false);
    o.patch("k-1", { state: "sending" });
    o.fail("k-1", "refused", "서버를 다시 시작하는 중이에요.", "shutting_down");
    expect(o.get("k-1")).toMatchObject({ state: "unknown", uncertain: true });
    expect(restorable(o.get("k-1"))).toBe(false);
    // Its conversation gone: still possibly stored — 복사·버리기 only.
    o.fail("k-1", "refused", "찾을 수 없어요.", "not_found", true);
    expect(o.get("k-1")).toMatchObject({ gone: true, uncertain: true });
    expect(restorable(o.get("k-1"))).toBe(false);
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-1"]);
  });

  it("a 깊이 조사 question that took a restored message (r11): put into no composer meanwhile; refused → as it was; no answer → copy only", () => {
    const o = new Outbox();
    for (const k of ["k-1", "k-2"]) {
      o.add(entry(k));
      o.fail(k, "refused", "x", null);
      o.markRestored(k, "c-1");
    }
    o.researching(["k-1", "k-2"]);
    expect(restorable(o.get("k-1"))).toBe(false);
    o.researched(["k-1"], "refused");
    expect(o.get("k-1")).toMatchObject({ research: null, restoredTo: "c-1" });
    expect(restorable(o.get("k-1"))).toBe(true);
    o.researched(["k-2"], "unknown");
    expect(o.get("k-2")).toMatchObject({ research: "unknown", restoredTo: null, composer: null });
    expect(restorable(o.get("k-2"))).toBe(false);
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toContain("k-2");
  });

  it("r12: a composer that cannot send where it is offers nothing — its refusals (a cancelled hold too) are in the tray, with the reason once known", () => {
    const o = new Outbox();
    o.setComposer("c-r", { target: "c1", empty: true, take: async () => true, writable: false });
    o.add(entry("k-1", { composer: "c-r" }), true);
    o.fail("k-1", "refused", "", null); // [취소]
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-1"]);
    o.markForbidden("c1", "권한이 없어요.");
    expect(o.get("k-1")).toMatchObject({ error: "권한이 없어요.", code: "forbidden" });
    o.setComposer("c-r", { target: "c1", empty: true, take: async () => true, writable: true });
    expect(trayOf(o, o.snapshot())).toEqual([]);
  });

  it("r12: a message whose conversation is gone is never a bubble, and is never sent again", async () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    o.fail("k-1", "unknown", "x", null);
    o.targetGone("c1");
    expect(pendingOf(o.snapshot(), () => true, undefined)).toEqual([]);
    const post = vi.fn();
    expect(await dispatchSend(o, "k-1", { post, accepted: () => {} })).toBe("gone");
    expect(post).not.toHaveBeenCalled();
  });

  it("r13: a first send whose conversation was deleted before any request: refused (back into a composer); once possibly stored: never", async () => {
    const o = new Outbox();
    o.add(entry("k-new"));
    o.targetGone("c1");
    const post = vi.fn();
    expect(await dispatchSend(o, "k-new", { post, accepted: () => {} })).toBe("gone");
    expect(post).not.toHaveBeenCalled();
    expect(o.get("k-new")).toMatchObject({ state: "refused", gone: true, uncertain: false });
    expect(restorable(o.get("k-new"))).toBe(true);
    expect(trayOf(o, o.snapshot()).map((e) => e.key)).toEqual(["k-new"]);
    // Possibly stored once: its key kept, uncertain — never into a composer.
    o.add(entry("k-unk", { target: "c2" }));
    o.fail("k-unk", "unknown", "x", null);
    o.patch("k-unk", { state: "sending" });
    o.targetGone("c2");
    expect(await dispatchSend(o, "k-unk", { post, accepted: () => {} })).toBe("gone");
    expect(o.get("k-unk")).toMatchObject({ gone: true, uncertain: true });
    expect(restorable(o.get("k-unk"))).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it("r14: a conversation deleted here is known deleted even with nothing sent to it (a new chat's file-made one)", () => {
    const o = new Outbox();
    expect(o.isDeleted("c-file")).toBe(false);
    o.targetGone("c-file");
    expect(o.isDeleted("c-file")).toBe(true);
    expect(o.snapshot()).toEqual([]);
    o.close();
    expect(o.isDeleted("c-file")).toBe(false);
  });

  it("offers the composer on screen only while it is empty", () => {
    const o = new Outbox();
    o.setComposer("c-1", { target: null, empty: false, take: async () => true, writable: true });
    expect(o.usableComposer()).toBeUndefined();
    o.setComposer("c-1", { target: null, empty: true, take: async () => true, writable: true });
    expect(o.usableComposer()).toBeDefined();
  });

  it("a first message belongs to its conversation once it is made", () => {
    const o = new Outbox();
    o.add(entry("k-1", { target: null, draft: "d1" }));
    o.attach("k-1", "c9");
    expect(o.get("k-1")).toMatchObject({ target: "c9", draft: null });
  });
});

describe("rows", () => {
  it("restored chips carry no file name of their own — not the one picked, not the server's (#376 U3 review 4)", () => {
    const chips = sentChips(
      [
        {
          key: "a1",
          name: "로컬-sk-secret.txt",
          bytes: 1,
          status: "done",
          file: { id: "f1", name: "로컬-[숨김].txt", kind: "txt" } as never,
        },
        {
          key: "a2",
          name: "다른.txt",
          bytes: 1,
          status: "done",
          file: { id: "f2", name: "다른.txt" } as never,
        },
      ],
      ["f1"],
    );
    // Named by its id when drawn (the account's one name): the chip keeps only its kind.
    expect(chips.map((c) => c.name)).toEqual(["TXT 파일"]);
  });

  it("a send whose answer was lost, edited in another tab: the server's replaced tag settles it — never without", async () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    await vi.waitFor(() => expect(o.get("k-1")?.tag).not.toBeNull());
    o.fail("k-1", "unknown", "x", null);
    const tagged = o.get("k-1")!.tag!;
    expect(o.settleListed("c1", [msg("m-2", { replaces: "m-0", revision: 3 })])).toHaveLength(0);
    expect(o.get("k-1")?.state).toBe("unknown");
    expect(o.settleListed("c1", [msg("m-2", { replaces: "m-1", replacedSendTags: [tagged] })])).toHaveLength(
      1,
    );
  });

  it("an answered message with only newer ones listed is on an older page; an older list, or none, says nothing (#645)", () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    const e = o.get("k-1")!;
    const rows = (...seqs: number[]) => seqs.map((seq) => msg(`m-${seq}`, { seq }));
    // Not answered: nothing to compare.
    expect(replaced(e, rows(6, 7))).toBe(false);
    o.confirm("k-1", msg("m-5", { seq: 5 }));
    const past = [[], [3, 4], [4, 6], [6, 7]].map((seqs) => replaced(o.get("k-1")!, rows(...seqs)));
    expect(past).toEqual([false, false, false, true]);
  });

  it("an answered message replaced in another tab (an edit read first) is not shown again", () => {
    const o = new Outbox();
    o.add(entry("k-1"));
    o.confirm("k-1", msg("m-1", { revision: 1, seq: 5 }));
    const e = o.get("k-1")!;
    expect(replaced(e, [msg("m-2", { replaces: "m-1", revision: 2 })])).toBe(true);
    expect(replaced(e, [msg("m-0", { revision: 3 })])).toBe(true);
    expect(replaced(e, [msg("m-0", { revision: 1 })])).toBe(false);
    expect(replaced(e, [msg("m-1"), msg("m-2", { revision: 2 })])).toBe(false);
    expect(pendingOf(o.snapshot(), () => true, [msg("m-2", { replaces: "m-1", revision: 2 })])).toEqual([]);
    expect(o.settleListed("c1", [msg("m-2", { replaces: "m-1", revision: 2 })])).toHaveLength(1);
  });
});

describe("which reply is this tab's", () => {
  it("only the first answer written with the message — never a regeneration", () => {
    const own = msg("u1", { seq: 3, revision: 2 });
    const first = msg("a1", { role: "assistant", seq: 4, revision: 2 });
    const regen = msg("a2", { role: "assistant", seq: 6, revision: 3, replaces: "a1" });
    const later = msg("a3", { role: "assistant", seq: 8, revision: 2 });
    expect(firstReplyOf(own, [own, first, later])?.id).toBe("a1");
    expect(firstReplyOf(own, [own, regen])).toBeUndefined();
    expect(firstReplyOf(own, [own, regen, later])?.id).toBe("a3");
  });
});

describe("followsAnswer: accepting a message is not choosing the run followed", () => {
  it("a run in progress nobody follows yet is followed", () => {
    expect(followsAnswer(null, run("r1"))).toBe(true);
    expect(followsAnswer(run("old", { endedAt: 5, createdAt: 1 }), run("r1"))).toBe(true);
    // An older run still marked in progress (its stream lost): the new one takes its place, as before.
    expect(followsAnswer(run("old", { createdAt: 1 }), run("r1", { createdAt: 10 }))).toBe(true);
  });

  it("an ended run, the run already followed, or one older than the run in progress is not", () => {
    expect(followsAnswer(null, run("r1", { endedAt: 20 }))).toBe(false);
    expect(followsAnswer(run("r1", { endedAt: 20 }), run("r1"))).toBe(false);
    expect(followsAnswer(run("r1"), run("r1"))).toBe(false);
    expect(followsAnswer(run("newer", { createdAt: 30 }), run("r1", { createdAt: 10 }))).toBe(false);
    // Its end was seen already (the run let go: nothing cached): never followed again.
    expect(followsAnswer(null, run("r1"), new Set(["r1"]))).toBe(false);
  });
});
