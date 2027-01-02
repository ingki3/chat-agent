import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ARTIFACT_REDACTED_NOTICE } from "@agentlee/shared";
import { ApiError, artifacts } from "../src/api.js";
import {
  ViewerBody,
  artifactErrorText,
  artifactKey,
  fenceFor,
  fenced,
  kindLabel,
  type ArtifactViewer,
  useArtifactViewer,
} from "../src/artifacts/viewer.js";
import { convertAsks, convertRequest } from "../src/artifacts/ConvertMenu.js";
import { splitBlocks } from "../src/chat/blocks.js";
import { loadRenderer } from "../src/chat/RichText.js";
import { AFTER_RUN_LIMITS, afterSize, clearAfter, keepAfter, takeAfter } from "../src/chat/after-run.js";
import { recoverLost, retryUntil } from "../src/artifacts/follow-run.js";
import {
  ArtifactCard,
  resolveCardVersion,
  artifactLink,
  fromOf,
  legacyPanelTarget,
  pinnedVersion,
} from "../src/artifacts/ArtifactCard.js";
import { MemoryRouter } from "react-router";
import { FakeElement, stage } from "./helpers/fake-page.js";

const viewer = (v: Partial<ArtifactViewer>) =>
  ({ revoked: false, data: undefined, error: null, ...v }) as ArtifactViewer;
const render = (v: Partial<ArtifactViewer>, qc = new QueryClient()) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(QueryClientProvider, { client: qc }, createElement(ViewerBody, { v: viewer(v) })),
    ),
  );

describe("the artifact page body (#29, review #117)", () => {
  it("shows the revoke notice — not 'loading' — once a share no longer shows the artifact", () => {
    const html = render({ revoked: true });
    expect(html).toContain('data-testid="artifact-revoked"');
    expect(html).toContain("이미 내려받은 파일");
    expect(html).not.toContain("불러오는 중");
    expect(html).not.toContain("artifact-frame");
  });

  it("still says loading while there is nothing yet", () => {
    expect(render({})).toContain("불러오는 중");
  });
});

describe('"다른 형식으로" (#478 C1, T1)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const version = (n: number, redacted?: true) => ({
    version: n,
    contentHash: "h",
    bytes: 1,
    title: "제목",
    language: null,
    runId: null,
    revertedFrom: null,
    createdAt: 1,
    ...(redacted ? { redacted } : {}),
  });
  const page = (
    o: { kind?: string; speech?: true; confirmed?: boolean; at?: number; owner?: boolean; mine?: boolean },
    item = "artifact-convert",
  ) => {
    const { kind = "markdown", confirmed = true, at = 1, owner = true, mine = owner, speech } = o;
    const v = viewer({
      data: {
        id: "a1",
        conversationId: "c1",
        messageId: null,
        runId: null,
        kind,
        title: "제목",
        language: null,
        latestVersion: 2,
        createdAt: 1,
        updatedAt: 1,
        versions: [version(1), version(2, true)],
        ...(speech ? { speech } : {}),
        ...(mine ? { mine } : {}),
      },
      version: at,
      title: "제목",
      owner,
      confirmed,
      revert: { isPending: false, isError: false },
    } as never);
    return renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ViewerBody, { v })),
      ),
    ).includes(`data-testid="${item}"`);
  };
  const asks = (kind: string, speech: boolean, owner: boolean, mine = owner) =>
    convertAsks({ kind, ...(speech ? { speech } : {}), ...(mine ? { mine } : {}) } as never, owner);

  it("is there for the four kinds with something to tell — not for code, SVG or a document's file", () => {
    for (const speech of [true, undefined]) {
      const shown = ["markdown", "html", "table", "chart", "code", "svg", "document"].filter((kind) =>
        page({ kind, ...(speech ? { speech } : {}) }),
      );
      expect(shown).toEqual(["markdown", "html", "table", "chart"]);
    }
  });

  it("the button stays while the detail is read again (only what is in it waits); never on a redacted version, nor for someone it is shared with", () => {
    expect(page({ speech: true })).toBe(true);
    // Speech off: slides are still there.
    expect(page({})).toBe(true);
    expect(page({ owner: false })).toBe(false);
    // The detail and the page must both say it is theirs (#591 ②).
    expect(page({ mine: false })).toBe(false);
    expect(page({ owner: false, mine: true })).toBe(false);
    for (const speech of [{ speech: true } as const, {}]) {
      // Being read again: in its place (#563), with nothing in it until it is confirmed (the e2e).
      expect(page({ ...speech, confirmed: false })).toBe(true);
      expect(page({ ...speech, at: 2 })).toBe(false);
    }
  });

  it('"크게 보기" (C6, T6): on an HTML version anyone may see, where the browser can show it alone', () => {
    const full = (o: Parameters<typeof page>[0]) => page({ kind: "html", ...o }, "artifact-full");
    expect(full({})).toBe(false); // no browser
    vi.stubGlobal("document", { fullscreenEnabled: true });
    expect(full({})).toBe(true);
    expect(full({ owner: false })).toBe(true);
    // Being read again: it keeps its place (whether it can be pressed: the e2e).
    expect(full({ confirmed: false })).toBe(true);
    expect(full({ at: 2 })).toBe(false);
    for (const kind of ["markdown", "table", "chart", "code", "svg", "document"])
      expect(full({ kind }), kind).toBe(false);
    // A phone whose browser cannot.
    for (const fullscreenEnabled of [false, undefined]) {
      vi.stubGlobal("document", { fullscreenEnabled });
      expect(full({})).toBe(false);
    }
  });

  it("offers speech when the detail says it can be made, and slides to the owner, once the detail says so too", () => {
    for (const kind of ["markdown", "html", "table", "chart"]) {
      expect(asks(kind, true, true, false)).toEqual(["speech"]);
      expect(asks(kind, false, true, false)).toEqual([]);
      expect(asks(kind, false, false, true)).toEqual([]);
      expect(asks(kind, true, true)).toEqual(["speech", "slides"]);
      expect(asks(kind, false, true)).toEqual(["slides"]);
      expect(asks(kind, true, false)).toEqual(["speech"]);
      expect(asks(kind, false, false)).toEqual([]);
    }
    for (const kind of ["code", "svg", "document"]) expect(asks(kind, true, true)).toEqual([]);
  });

  it("T4: the request names the id and version on screen — a copy's own after a fork —, the slides' style by both its names, and ends for the user to go on", () => {
    expect(convertRequest("speech", "abc-1", 3)).toBe(
      "아티팩트 /a/abc-1?v=3 (버전 3)을 음성으로 만들어 줘. 풀어서 5분 안팎으로.\n추가 지시: ",
    );
    expect(convertRequest("slides", "abc-1", 3, { id: "conclusion", name: "결론 먼저 보고서형" })).toBe(
      "아티팩트 /a/abc-1?v=3 (버전 3)을 화면에서 넘겨 보는 HTML 발표 자료로 만들어 줘. 10장 안팎으로. 스타일: 결론 먼저 보고서형(conclusion).\n추가 지시: ",
    );
    expect(convertRequest("speech", "copy-9", 1)).toContain("/a/copy-9?v=1 (버전 1)");
  });
});

describe("a redacted version (#53 review)", () => {
  const base = {
    id: "a1",
    conversationId: "c1",
    messageId: null,
    runId: null,
    kind: "table" as const,
    title: "표",
    language: null,
    latestVersion: 2,
    createdAt: 1,
    updatedAt: 1,
  };
  const ver = (version: number, redacted?: true) => ({
    version,
    contentHash: "h",
    bytes: 1,
    title: "표",
    language: null,
    runId: null,
    revertedFrom: null,
    createdAt: 1,
    ...(redacted ? { redacted } : {}),
  });
  const data = { ...base, versions: [ver(1), ver(2, true)] };

  it("shows the notice instead of the frame, and offers no download, export or restore of it", () => {
    const html = render({
      data,
      version: 2,
      title: "표",
      owner: false,
      revert: { isPending: false, isError: false },
    } as never);
    expect(html).toContain('data-testid="artifact-redacted"');
    expect(html).toContain(ARTIFACT_REDACTED_NOTICE);
    expect(html).not.toContain("artifact-frame");
    expect(html).not.toContain("/raw");
    expect(html).not.toContain("artifact-download");
    expect(html).not.toContain("artifact-export-");
    // In the version list it is marked.
    expect(html).toContain("· 가림");
  });

  it("tells its owner what to ask for, naming the document and version on screen (#423)", () => {
    const shown = (o: { id?: string; version: number; rewritable?: true }) => {
      const { id = "a1", version, rewritable } = o;
      const versions = [{ ...ver(1, true), ...(rewritable ? { rewritable } : {}) }, ver(2, true)];
      const html = render({
        data: { ...base, id, kind: "html", versions },
        version,
        title: "표",
        owner: true,
        confirmed: true,
        revert: { isPending: false, isError: false },
      } as never);
      expect(html).toContain('data-testid="artifact-redacted"');
      expect(html).not.toContain("artifact-frame");
      expect(html).not.toContain("artifact-download");
      return /data-testid="artifact-redacted"><p>(.*?)<\/p>/.exec(html)![1]!.replaceAll("&quot;", '"');
    };
    expect(shown({ version: 1, rewritable: true })).toBe(
      '이 버전에는 지켜야 할 비밀 값이 보이는 곳이 있어 가렸어요. 문서는 지워지지 않았어요. 이 문서를 만든 대화에서 이렇게 부탁해 보세요: "아티팩트 /a/a1?v=1 (버전 1)에서 비밀 값을 빼고 다시 써 줘."',
    );
    expect(shown({ id: "copy-9", version: 1, rewritable: true })).toContain("/a/copy-9?v=1 (버전 1)");
    // Someone it is shared with, and a version whose text is not kept: as before.
    expect(shown({ version: 1 })).toBe(ARTIFACT_REDACTED_NOTICE);
    expect(shown({ version: 2, rewritable: true })).toBe(ARTIFACT_REDACTED_NOTICE);
  });

  it("another version of the same artifact still opens in the frame", () => {
    const html = render({
      data,
      version: 1,
      title: "표",
      owner: false,
      // Confirmed (#306): a frame is made only from a confirmed detail.
      confirmed: true,
      revert: { isPending: false, isError: false },
    } as never);
    expect(html).toContain('data-testid="artifact-frame"');
    expect(html).not.toContain('data-testid="artifact-redacted"');
    expect(html).toContain("artifact-revert");
  });

  it("the version API's 409 artifact_redacted reads as the notice too", () => {
    expect(artifactErrorText(new ApiError(409, "artifact_redacted"))).toBe(ARTIFACT_REDACTED_NOTICE);
    expect(artifactErrorText(new ApiError(404, "not_found"))).toBe("아티팩트를 찾을 수 없어요.");
  });
});

describe("markdown and code artifacts (#172)", () => {
  const md = {
    id: "m1",
    conversationId: "c1",
    messageId: null,
    runId: null,
    kind: "markdown" as const,
    title: "메모",
    language: null,
    latestVersion: 2,
    createdAt: 1,
    updatedAt: 1,
  };
  const ver = (version: number, redacted?: true) => ({
    version,
    contentHash: "h",
    bytes: 1,
    title: "메모",
    language: null,
    runId: null,
    revertedFrom: null,
    createdAt: 1,
    ...(redacted ? { redacted } : {}),
  });
  const viewed = (version: number) => ({
    data: { ...md, versions: [ver(1), ver(2, true)] },
    version,
    title: "메모",
    owner: true,
    revert: { isPending: false, isError: false },
  });

  it("is rendered by the app from the version's text — no frame, no raw original", () => {
    const qc = new QueryClient();
    qc.setQueryData([...artifactKey("m1"), "v", 1, "h"], { version: 1, kind: "markdown", content: "# 제목" });
    const html = render(viewed(1) as never, qc);
    expect(html).toContain('data-testid="artifact-text"');
    expect(html).toContain('data-kind="markdown"');
    // Until the renderer's chunk is there, the text shows as plain text (the chat's fallback).
    expect(html).toContain("# 제목");
    expect(html).not.toContain("artifact-frame");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("/raw");
    // The original download stays the .md file.
    expect(html).toContain("/a/m1/v/1/download");
  });

  it("a redacted version shows the notice and nothing of its text", () => {
    const html = render(viewed(2) as never);
    expect(html).toContain('data-testid="artifact-redacted"');
    expect(html).not.toContain("artifact-text");
  });
});

describe("artifact page addresses (#172)", () => {
  it("links: the newest is followed, a version is in ?v=", () => {
    expect(artifactLink("a 1")).toBe("/a/a%201");
    expect(artifactLink("a1", 3)).toBe("/a/a1?v=3");
  });

  it("a card pins ?v= only for a version that really is older than the newest (review #175 4차)", () => {
    expect(pinnedVersion(1, 1)).toBeUndefined(); // the newest: follows the newest
    expect(pinnedVersion(1, undefined)).toBeUndefined(); // newest not known (yet): follows the newest
    expect(pinnedVersion(undefined, 3)).toBeUndefined();
    expect(pinnedVersion(1, 2)).toBe(1);
  });

  it("an old split-panel link goes to the artifact page", () => {
    expect(legacyPanelTarget("?artifact=a1")).toBe("/a/a1");
    expect(legacyPanelTarget("?artifact=a1&v=2")).toBe("/a/a1?v=2");
    expect(legacyPanelTarget("?artifact=a1&v=x")).toBe("/a/a1");
    expect(legacyPanelTarget("?v=2")).toBeUndefined();
    expect(legacyPanelTarget("")).toBeUndefined();
  });

  it("only a conversation or a shared view counts as where it was opened from", () => {
    expect(fromOf({ from: "/c/abc" })).toBe("/c/abc");
    expect(fromOf({ from: "/shared/s1" })).toBe("/shared/s1");
    for (const bad of ["//evil.example/c/x", "https://evil.example/", "/c/x/../../admin", "/settings", "/c/"])
      expect(fromOf({ from: bad })).toBeUndefined();
    expect(fromOf(null)).toBeUndefined();
    expect(fromOf({ from: 1 })).toBeUndefined();
  });
});

describe("code artifacts as one fenced block (review #175)", () => {
  it("the fence is longer than any backtick run, at least three", () => {
    expect(fenceFor("print(1)")).toBe("```");
    expect(fenceFor("a ```` b ` c")).toBe("`````");
    expect(fenced("x", "python")).toBe("```python\nx\n```");
  });

  it("a very large text with many backtick runs does not throw (no spread of every run into one call)", () => {
    const content = "` ".repeat(200_000); // 400,000 bytes: within the artifact limit
    expect(fenceFor(content)).toBe("```");
    const many = "`".repeat(5000) + "x";
    expect(fenceFor(many)).toHaveLength(5001);
    const text = fenced(content, "");
    expect(text.startsWith("```\n")).toBe(true);
    // One block for the renderer: the fence holds the whole text.
    expect(splitBlocks(text)).toHaveLength(1);
  });

  it("the page renders such a code artifact", () => {
    const content = "` ".repeat(200_000);
    const qc = new QueryClient();
    qc.setQueryData([...artifactKey("c1"), "v", 1, "h"], { version: 1, kind: "code", content });
    const html = render(
      {
        data: {
          id: "c1",
          conversationId: "c",
          messageId: null,
          runId: null,
          kind: "code",
          title: "코드",
          language: null,
          latestVersion: 1,
          createdAt: 1,
          updatedAt: 1,
          versions: [
            {
              version: 1,
              contentHash: "h",
              bytes: 400_000,
              title: "코드",
              language: null,
              runId: null,
              revertedFrom: null,
              createdAt: 1,
            },
          ],
        },
        version: 1,
        title: "코드",
        owner: true,
        revert: { isPending: false, isError: false },
      } as never,
      qc,
    );
    expect(html).toContain('data-kind="code"');
  });
});

describe("what a run left behind while the chat was not on screen (review #175)", () => {
  afterEach(() => clearAfter());
  const note = (message: string) => ({ notices: [{ level: "info" as const, code: "x", message }] });

  it("is kept per conversation and message, and taken once by the chat screen", () => {
    keepAfter("conv-a", "m1", note("알림"));
    keepAfter("conv-a", "m2", { notices: [], error: { code: "e", message: "오류" } });
    const got = takeAfter("conv-a");
    expect(Object.keys(got)).toEqual(["m1", "m2"]);
    expect(got.m2?.error?.code).toBe("e");
    expect(takeAfter("conv-a")).toEqual({}); // consumed (also how a deleted conversation's entry goes)
    expect(takeAfter("conv-b")).toEqual({});
  });

  it("an expired notice does not come back with a newer one of the same conversation", () => {
    keepAfter("conv-t", "old", note("old"), 0);
    keepAfter("conv-t", "new", note("new"), AFTER_RUN_LIMITS.ttlMs + 1);
    expect(Object.keys(takeAfter("conv-t", AFTER_RUN_LIMITS.ttlMs + 2))).toEqual(["new"]);
    // Each message by its own time: one still fresh stays while an older one in the same conversation expires.
    keepAfter("conv-u", "a", note("a"), 0);
    keepAfter("conv-u", "b", note("b"), AFTER_RUN_LIMITS.ttlMs / 2);
    expect(Object.keys(takeAfter("conv-u", AFTER_RUN_LIMITS.ttlMs + 1))).toEqual(["b"]);
  });

  it("is bounded: the oldest conversations go past the cap, entries expire, sign-out empties it", () => {
    for (let i = 0; i < AFTER_RUN_LIMITS.conversations + 5; i++)
      keepAfter(`c${i}`, "m", note(`${i}`), 1000 + i);
    expect(afterSize()).toBe(AFTER_RUN_LIMITS.conversations);
    expect(takeAfter("c0", 2000)).toEqual({});
    expect(takeAfter(`c${AFTER_RUN_LIMITS.conversations + 4}`, 2000).m).toBeDefined();
    keepAfter("old", "m", note("old"), 0);
    expect(takeAfter("old", AFTER_RUN_LIMITS.ttlMs + 1)).toEqual({});
    keepAfter("x", "m", note("x"));
    clearAfter();
    expect(afterSize()).toBe(0);
  });
});

describe("a lost run stream on the artifact page recovers (review #175 2·3·4차)", () => {
  afterEach(() => vi.useRealTimers());
  const run = (id: string, endedAt: number | null) => ({ id, endedAt }) as never;
  /** A page whose visibility the test sets. */
  const visibility = () => {
    const listeners = new Set<() => void>();
    return {
      hidden: false,
      addEventListener: (_: string, f: () => void) => void listeners.add(f),
      removeEventListener: (_: string, f: () => void) => void listeners.delete(f),
      show(this: { hidden: boolean }) {
        this.hidden = false;
        for (const f of [...listeners]) f();
      },
      listeners,
    };
  };
  const base = (over: Partial<Parameters<typeof recoverLost>[0]> = {}) => {
    const o = {
      runId: "r1",
      read: vi.fn().mockResolvedValue(run("r1", null)),
      reconnect: vi.fn(),
      ended: vi.fn(),
      gone: vi.fn(),
      everyMs: 1000,
      maxMs: 4000,
      doc: undefined,
      ...over,
    };
    return { o, stop: recoverLost(o) };
  };

  it("still running: subscribes again; a failed read is tried again later (backing off)", async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(run("r1", null));
    const { o, stop } = base({ read });
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1999); // after one failure: 2 s
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(o.reconnect).toHaveBeenCalledTimes(1);
    expect(o.ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2); // done: no more reads
    stop();
  });

  it("ended, none or another run: hands over to the final refresh, which lives on after the recovery stops", async () => {
    vi.useFakeTimers();
    for (const answer of [run("r1", 5), null, run("r2", null)]) {
      const { o } = base({ read: vi.fn().mockResolvedValue(answer) });
      await vi.advanceTimersByTimeAsync(1000);
      expect(o.ended).toHaveBeenCalledTimes(1);
      expect(o.reconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(o.read).toHaveBeenCalledTimes(1);
    }
    // Review #175 4차, the exact sequence: the run is confirmed ended; the final refresh's active-run read succeeds
    // (null — the end shows, `lostRun` goes and the recovery is stopped) but the artifact read fails (500). The
    // final refresh (`settle`, owned by the page) still goes on until it succeeds.
    let settleStop: (() => void) | undefined;
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(500, "server"))
      .mockRejectedValueOnce(new ApiError(500, "server"))
      .mockResolvedValue(undefined);
    const ended = vi.fn(() => {
      settleStop = retryUntil(refresh, { firstMs: 0, everyMs: 1000, maxMs: 4000, doc: undefined });
    });
    const recoveryStop = base({ read: vi.fn().mockResolvedValue(null), ended }).stop;
    await vi.advanceTimersByTimeAsync(1000);
    expect(ended).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); // the final refresh starts at once (a 0 ms timer)
    expect(refresh).toHaveBeenCalledTimes(1); // failed
    recoveryStop(); // the end showed: the recovery effect is cleaned up
    await vi.advanceTimersByTimeAsync(2000);
    expect(refresh).toHaveBeenCalledTimes(2); // failed again, still retrying
    await vi.advanceTimersByTimeAsync(4000);
    expect(refresh).toHaveBeenCalledTimes(3); // succeeded
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    settleStop?.();
  });

  it("stopped while the read is in flight: the read is aborted and neither reconnect nor the refresh follows", async () => {
    vi.useFakeTimers();
    for (const answer of [run("r1", null), null]) {
      let signal: AbortSignal | undefined;
      let answerRead: (r: unknown) => void = () => {};
      const read = vi.fn(
        (s: AbortSignal) =>
          new Promise((resolve) => {
            signal = s;
            answerRead = resolve; // a read that answers even after the abort (as a cached or late response could)
          }),
      );
      const { o, stop } = base({ read: read as never });
      await vi.advanceTimersByTimeAsync(1000);
      expect(read).toHaveBeenCalledTimes(1);
      stop();
      expect(signal?.aborted).toBe(true);
      answerRead(answer);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(o.reconnect).not.toHaveBeenCalled();
      expect(o.ended).not.toHaveBeenCalled();
      expect(o.gone).not.toHaveBeenCalled();
    }
  });

  it("403/404 (no access, conversation gone): stops at once and forgets", async () => {
    vi.useFakeTimers();
    for (const status of [403, 404]) {
      const { o } = base({ read: vi.fn().mockRejectedValue(new ApiError(status, "x")) });
      await vi.advanceTimersByTimeAsync(1000);
      expect(o.gone).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(o.read).toHaveBeenCalledTimes(1);
      expect(o.ended).not.toHaveBeenCalled();
    }
    // A final refresh failing with 404 ends too.
    const refresh = vi.fn().mockRejectedValue(new ApiError(404, "x"));
    const onGone = vi.fn();
    retryUntil(refresh, { firstMs: 0, everyMs: 1000, doc: undefined, onGone });
    await vi.advanceTimersByTimeAsync(0);
    expect(onGone).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("long transient errors back off to the cap", async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValue(new Error("down"));
    const { stop } = base({ read });
    const at: number[] = [];
    read.mockImplementation(() => {
      at.push(Date.now());
      return Promise.reject(new Error("down"));
    });
    const t0 = Date.now();
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 4000 + 4000);
    expect(at.map((t) => t - t0)).toEqual([1000, 3000, 7000, 11000, 15000]);
    stop();
  });

  it("nothing is tried while the page is hidden; the due try runs as it shows", async () => {
    vi.useFakeTimers();
    const doc = visibility();
    doc.hidden = true;
    const { o } = base({ doc: doc as unknown as Document });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(o.read).not.toHaveBeenCalled();
    doc.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(o.read).toHaveBeenCalledTimes(1);
    expect(o.reconnect).toHaveBeenCalledTimes(1);
    expect(doc.listeners.size).toBe(0);
  });

  it("stopped (the page left or the stream came back): nothing more happens", async () => {
    vi.useFakeTimers();
    const doc = visibility();
    doc.hidden = true;
    const { o, stop } = base({ doc: doc as unknown as Document });
    await vi.advanceTimersByTimeAsync(1000);
    stop();
    doc.show();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(o.read).not.toHaveBeenCalled();
    expect(doc.listeners.size).toBe(0);
  });

  it("the refresh after a run's end (retryUntil) goes on until it succeeds", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    retryUntil(refresh, { firstMs: 0, everyMs: 1000, doc: undefined });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe("a card is a link to where it opens (review #175 5차)", () => {
  const detail = (latest: number) => ({
    id: "a1",
    conversationId: "c1",
    messageId: null,
    runId: null,
    kind: "markdown" as const,
    title: "메모",
    language: null,
    latestVersion: latest,
    createdAt: 1,
    updatedAt: 1,
    versions: Array.from({ length: latest }, (_, i) => ({
      version: i + 1,
      contentHash: "h",
      bytes: 1,
      title: "메모",
      language: null,
      runId: null,
      revertedFrom: null,
      createdAt: 1,
    })),
  });
  const card = (version: number | undefined, latest?: number) => {
    const qc = new QueryClient();
    if (latest) qc.setQueryData(artifactKey("a1"), detail(latest));
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          MemoryRouter,
          { initialEntries: ["/c/c1"] },
          createElement(ArtifactCard, { id: "a1", version }),
        ),
      ),
    );
  };

  it("the href carries the card's own version as an intent, the same whether its details are known or not", () => {
    expect(card(1, 2)).toContain('href="/a/a1?cv=1"');
    expect(card(1)).toContain('href="/a/a1?cv=1"'); // still loading: the same address
    expect(card(2, 2)).toContain('href="/a/a1?cv=2"');
    expect(card(undefined, 2)).toContain('href="/a/a1"');
    expect(card(1)).not.toContain("aria-busy");
  });

  it("the page resolves the intent: an older version is pinned; the newest, a missing one or no answer follow the newest", () => {
    const d = detail(2);
    expect(resolveCardVersion("1", d)).toBe(1);
    expect(resolveCardVersion("2", d)).toBeUndefined();
    expect(resolveCardVersion("7", d)).toBeUndefined();
    expect(resolveCardVersion("x", d)).toBeUndefined();
    expect(resolveCardVersion("1", undefined)).toBeUndefined(); // the read failed
    // A shared viewer sees only some versions: one not shown to them is not pinned.
    expect(
      resolveCardVersion("1", { latestVersion: 3, versions: [{ version: 2 }, { version: 3 }] }),
    ).toBeUndefined();
  });
});

describe("an explicit pin the viewer no longer has (#306 review)", () => {
  const detail = {
    id: "a1",
    conversationId: "c1",
    messageId: null,
    runId: null,
    kind: "chart" as const,
    title: "차트",
    language: null,
    latestVersion: 2,
    createdAt: 1,
    updatedAt: 1,
    // A shared viewer's projection: v2 only.
    versions: [
      {
        version: 2,
        contentHash: "h2",
        bytes: 1,
        title: "차트",
        language: null,
        runId: null,
        revertedFrom: null,
        createdAt: 1,
      },
    ],
  };
  const page = (version: number, pinned: boolean) => {
    function Page() {
      const v = useArtifactViewer("a1", { version, setVersion: () => {}, pinned });
      return createElement(ViewerBody, { v });
    }
    const qc = new QueryClient();
    qc.setQueryData(artifactKey("a1"), detail);
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(MemoryRouter, null, createElement(Page)),
      ),
    );
  };
  it("?v=1 when only v2 is there: a notice, never v2 in its place; a card intent still follows the newest", () => {
    const pinned = page(1, true);
    expect(pinned).toContain('data-testid="artifact-version-missing"');
    expect(pinned).not.toContain("<iframe");
    expect(pinned).not.toContain("/v/2/");
    const intent = page(1, false);
    expect(intent).not.toContain("artifact-version-missing");
    // Until the detail was confirmed, no frame is made at all (nothing from a cached value).
    expect(intent).not.toContain("<iframe");
    expect(intent).toContain("불러오는 중");
  });
});

describe("a document artifact before the detail is confirmed again (#306 review)", () => {
  const data = {
    id: "d1",
    conversationId: "c1",
    messageId: null,
    runId: null,
    kind: "document" as const,
    title: "문서",
    language: null,
    latestVersion: 1,
    createdAt: 1,
    updatedAt: 1,
    versions: [
      {
        version: 1,
        contentHash: "hd",
        bytes: 1,
        title: "문서",
        language: null,
        runId: null,
        revertedFrom: null,
        createdAt: 1,
      },
    ],
  };
  it("shows no file name until confirmed, and reads the reference again under the confirmed content hash", () => {
    const qc = new QueryClient();
    qc.setQueryData([...artifactKey("d1"), "v", 1, "document", "hd"], {
      fileId: "f1",
      name: "보고서-이름.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    const before = render(
      {
        data,
        version: 1,
        title: "아티팩트",
        confirmed: false,
        revert: { isPending: false, isError: false },
      } as never,
      qc,
    );
    expect(before).not.toContain("보고서-이름");
    expect(before).not.toContain("document-download");
    const after = render(
      {
        data,
        version: 1,
        title: "문서",
        confirmed: true,
        revert: { isPending: false, isError: false },
      } as never,
      qc,
    );
    expect(after).toContain("보고서-이름.docx");
    // A reference cached under another hash (before a rescrub) is never the one shown.
    const old = new QueryClient();
    old.setQueryData([...artifactKey("d1"), "v", 1, "document"], {
      fileId: "f1",
      name: "옛-이름.docx",
      mimeType: "x/y",
    });
    expect(
      render(
        {
          data,
          version: 1,
          title: "문서",
          confirmed: true,
          revert: { isPending: false, isError: false },
        } as never,
        old,
      ),
    ).not.toContain("옛-이름");
  });
});

describe("a 깊이 조사 report: its name and its frame (#386)", () => {
  const ver = (version: number, over: Record<string, unknown> = {}) => ({
    version,
    contentHash: `h${version}`,
    bytes: 1,
    title: "조사",
    language: null,
    runId: null,
    revertedFrom: null,
    createdAt: 1,
    ...over,
  });
  // As the server says it: the job's version, a model's edit, a revert to the first.
  const data = {
    id: "r1",
    conversationId: "c1",
    messageId: null,
    runId: "research:j1",
    kind: "markdown" as const,
    title: "조사",
    language: null,
    latestVersion: 3,
    createdAt: 1,
    updatedAt: 1,
    versions: [ver(1, { report: true as const }), ver(2), ver(3, { report: true as const, revertedFrom: 1 })],
  };
  const text =
    "# `조사`\n\n> 깊이 조사 보고서 · 하위 질문 2개\n\n본문[1] [링크](https://example.org/a)\n\n## 출처\n\n1. 가\n\n## 한계\n\n- 나";
  const body = (version: number) => {
    const qc = new QueryClient();
    qc.setQueryData([...artifactKey("r1"), "v", version, `h${version}`], {
      version,
      kind: "markdown",
      content: text,
    });
    const revert = { isPending: false, isError: false };
    return render({ data, version, title: "조사", confirmed: true, owner: false, revert } as never, qc);
  };
  const doc = (html: string) => html.slice(html.indexOf('data-testid="artifact-text"'));

  it("only a report's version has the frame's class; what is inside is the same, and both have the HTML file", async () => {
    await loadRenderer();
    const [report, edited] = [body(1), body(2)];
    expect(report).toContain('class="artifact-doc report"');
    expect(edited).toContain('class="artifact-doc"');
    expect(doc(report)).toContain("<h1><code>조사</code></h1>");
    expect(doc(report)).toContain('target="_blank"');
    expect(doc(report)).toBe(doc(edited).replace('data-version="2"', 'data-version="1"'));
    for (const v of [1, 2, 3]) expect(body(v)).toContain(`/a/r1/v/${v}/download?format=html`);
  });

  it("the card is named by its own version", () => {
    const card = (version: number) => {
      const qc = new QueryClient();
      qc.setQueryData(artifactKey("r1"), data);
      const el = createElement(ArtifactCard, { id: "r1", version });
      return renderToStaticMarkup(
        createElement(QueryClientProvider, { client: qc }, createElement(MemoryRouter, null, el)),
      );
    };
    expect(card(1)).toContain(">깊이 조사 보고서 · v1 만듦<");
    expect(card(2)).toContain(">마크다운 아티팩트 · v2 새 버전<");
    expect(card(3)).toContain(">깊이 조사 보고서 · v3 복원<");
  });

  it("a deck is called one, by its version too; any other page is HTML (#738)", () => {
    expect(kindLabel("html", { deck: true })).toBe("발표 자료");
    expect(kindLabel("html", {})).toBe("HTML");
    expect(kindLabel("html", undefined)).toBe("HTML");
    const versions = [ver(1, { deck: true as const }), ver(2)];
    const qc = new QueryClient();
    qc.setQueryData(artifactKey("r1"), { ...data, kind: "html", latestVersion: 2, versions });
    const card = (version: number) =>
      renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(MemoryRouter, null, createElement(ArtifactCard, { id: "r1", version })),
        ),
      );
    expect(card(1)).toContain(">발표 자료 · v1 만듦<");
    expect(card(2)).toContain(">HTML 아티팩트 · v2 새 버전<");
  });
});

// Last here: the fake page's globals stay for the rest of the file (helpers/fake-page.ts).
describe("a card on screen whose version is stored later (#738, review 1 of #752)", () => {
  const ver = (version: number, deck: boolean) => ({
    version,
    contentHash: `h${version}`,
    bytes: 1,
    title: "쪽",
    language: null,
    runId: null,
    revertedFrom: null,
    createdAt: 1,
    ...(deck ? { deck: true as const } : {}),
  });
  /** The detail with these versions, oldest first: whether each is a deck. */
  const detail = (...decks: boolean[]) => ({
    id: "a1",
    conversationId: "c1",
    messageId: null,
    runId: null,
    kind: "html" as const,
    title: "쪽",
    language: null,
    latestVersion: decks.length,
    createdAt: 1,
    updatedAt: 1,
    versions: decks.map((deck, i) => ver(i + 1, deck)),
  });
  type Node = FakeElement & { kids: Node[]; nodeValue?: string };
  let page: ReturnType<typeof stage> | undefined;
  afterEach(() => {
    page?.unmount();
    vi.restoreAllMocks();
  });

  /**
   * Cards of one artifact on a page that stays, the server's answers read from `server.now` — each a moment later, so
   * the page is drawn while a read is on its way, as with a real one.
   */
  function cards(first: ReturnType<typeof detail>, ...versions: number[]) {
    const server: { now: unknown } = { now: first };
    const get = vi.spyOn(artifacts, "get").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 1));
      if (server.now instanceof Error) throw server.now;
      return structuredClone(server.now) as never;
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 5000 } } });
    const at = { versions };
    const mine = (page = stage(() =>
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          MemoryRouter,
          null,
          ...at.versions.map((version, key) => createElement(ArtifactCard, { key, id: "a1", version })),
        ),
      ),
    ));
    (mine.win.document as unknown as { createTextNode: (s: string) => unknown }).createTextNode = (s) =>
      Object.assign(new FakeElement("span", mine.win.document as never), { nodeType: 3, nodeValue: s });
    const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
    const text = () =>
      all(mine.box as unknown as Node)
        .map((n) => n.nodeValue ?? n.textContent)
        .join("");
    /** Every read it starts has come back and is on screen. */
    const settled = async () => {
      for (let i = 0; i < 6; i++) {
        await mine.caughtUp();
        await new Promise((r) => setTimeout(r, 2));
      }
    };
    return { server, get, at, text, settled };
  }

  it.each([
    ["a page of one's own, then a deck", false, true, "HTML 아티팩트 · v1 만듦", "발표 자료 · v2 새 버전"],
    ["a deck, then a page of one's own", true, false, "발표 자료 · v1 만듦", "HTML 아티팩트 · v2 새 버전"],
  ])("is called what that version is: %s", async (_what, one, two, before, after) => {
    const c = cards(detail(one), 1);
    await c.settled();
    expect(c.text()).toContain(before);
    expect(c.get).toHaveBeenCalledTimes(1);

    c.server.now = detail(one, two);
    c.at.versions = [2];
    await c.settled();
    expect(c.text()).toContain(after);
    expect(c.get).toHaveBeenCalledTimes(2);
  });

  it("reads nothing more for a version it has", async () => {
    const c = cards(detail(false, true), 2);
    await c.settled();
    c.at.versions = [1];
    await c.settled();
    expect(c.text()).toContain("HTML 아티팩트 · v1 만듦");
    expect(c.get).toHaveBeenCalledTimes(1);
  });

  it("asks once for a version that is not there, and once more only for another", async () => {
    const c = cards(detail(true), 1);
    await c.settled();
    c.at.versions = [2];
    await c.settled();
    await c.settled();
    expect(c.text()).toContain("HTML 아티팩트 · v2 새 버전");
    expect(c.get).toHaveBeenCalledTimes(2);
    c.at.versions = [3];
    await c.settled();
    expect(c.get).toHaveBeenCalledTimes(3);
  });

  it("cards of the same artifact share that one read", async () => {
    const c = cards(detail(true), 1, 1);
    await c.settled();
    c.server.now = detail(true, true);
    c.at.versions = [2, 2];
    await c.settled();
    expect(c.text().match(/발표 자료 · v2 새 버전/g)).toHaveLength(2);
    expect(c.get).toHaveBeenCalledTimes(2);
  });

  it("no longer theirs to see: the refusal, asked once", async () => {
    const c = cards(detail(true), 1);
    await c.settled();
    c.server.now = new ApiError(403, "forbidden");
    c.at.versions = [2];
    await c.settled();
    expect(c.text()).toContain("이 아티팩트를 볼 권한이 없어요.");
    expect(c.get).toHaveBeenCalledTimes(2);
  });
});
