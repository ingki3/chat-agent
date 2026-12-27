import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MEDIA_SETTINGS, type MediaAdmin } from "@agentlee/shared";
import {
  checkBuildNow,
  onStreamOpen,
  SSE_CHECK_INTERVAL_MS,
  isStaleBuild,
  judgeBuild,
  noteServerBuild,
  resetBuildWatchForTests,
  subscribeStaleBuild,
  VISIBLE_CHECK_INTERVAL_MS,
} from "../src/build-version.js";
import {
  admin,
  ApiError,
  artifacts,
  conversations,
  errorCode,
  errorText,
  references,
  ResponseReadError,
  setUnauthenticatedHandler,
  STALE_BUILD_TEXT,
} from "../src/api.js";
import { artifactErrorText } from "../src/artifacts/viewer.js";

/** 새 버전 안내 (#262): the page's build against each answer's, the banner state, and what a failure says. */

const PAGE = "index-PAGE1.js";
const OTHER = "index-OTHER2.js";

/** A valid media admin answer (as the server sends it today). */
const MEDIA: MediaAdmin = {
  key: {
    source: "none",
    last4: null,
    limitUsd: null,
    limitRemainingUsd: null,
    usageUsd: null,
    checkedAt: null,
    generation: "g-1:0",
  },
  settings: DEFAULT_MEDIA_SETTINGS,
  settingsRevision: "rev-1",
  youthStrictModeration: true,
};
/** The same answer from a newer server: exactly one field in `settings` this page's (strict) schema does not know. */
const MEDIA_NEWER = { ...MEDIA, settings: { ...MEDIA.settings, futureSwitch: true } };

function answer(body: unknown, init: { status?: number; build?: string | null; type?: string } = {}) {
  const headers = new Headers({ "content-type": init.type ?? "application/json" });
  if (init.build) headers.set("X-App-Build", init.build);
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: init.status ?? 200,
    headers,
  });
}

type Route = (url: string) => Response | Promise<Response>;
function stubFetch(route: Route) {
  const fn = vi.fn((input: RequestInfo | URL) => Promise.resolve(route(String(input))));
  vi.stubGlobal("fetch", fn);
  return fn;
}

/** The error a request ends with (it must fail). */
async function failure(p: Promise<unknown>) {
  const r = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(r).toBeDefined();
  return r;
}

beforeEach(() => resetBuildWatchForTests(PAGE));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setUnauthenticatedHandler(() => {});
});

describe("build verdict", () => {
  it("compares only when both sides name a build", () => {
    expect(judgeBuild(PAGE, PAGE)).toBe("match");
    expect(judgeBuild(OTHER, PAGE)).toBe("mismatch");
    expect(judgeBuild(null, PAGE)).toBe("unknown");
    expect(judgeBuild("", PAGE)).toBe("unknown");
    expect(judgeBuild(OTHER, undefined)).toBe("unknown");
  });

  it("turns the tab's banner on at the first mismatch, once, and keeps it on", () => {
    const seen = vi.fn();
    subscribeStaleBuild(seen);
    expect(noteServerBuild(PAGE)).toBe("match");
    expect(noteServerBuild(null)).toBe("unknown");
    expect(isStaleBuild()).toBe(false);
    expect(noteServerBuild(OTHER)).toBe("mismatch");
    expect(isStaleBuild()).toBe(true);
    expect(noteServerBuild("index-THIRD3.js")).toBe("mismatch");
    // A later answer of this page's own build (another server back, a rollback) does not hide it again.
    expect(noteServerBuild(PAGE)).toBe("match");
    expect(isStaleBuild()).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("never turns it on in development (no built entry script)", () => {
    resetBuildWatchForTests(undefined);
    expect(noteServerBuild(OTHER)).toBe("unknown");
    expect(isStaleBuild()).toBe(false);
  });
});

describe("asking /api/health (streams, tab shown again)", () => {
  it("one request at a time; the tab's check at most once a minute; a failure says nothing", async () => {
    vi.useFakeTimers({ now: 1_000 });
    let build: string | null = PAGE;
    const fn = stubFetch(() => answer({ status: "ok" }, { build }));
    // A second tab return during the request: remembered, but not due (under a minute since it started).
    await Promise.all([checkBuildNow("visible"), checkBuildNow("visible")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0]![0]).toBe("/api/health");
    expect(isStaleBuild()).toBe(false);

    build = OTHER;
    await vi.advanceTimersByTimeAsync(VISIBLE_CHECK_INTERVAL_MS - 1);
    await checkBuildNow("visible");
    expect(fn).toHaveBeenCalledTimes(1); // within the minute: not asked
    await vi.advanceTimersByTimeAsync(1);
    await checkBuildNow("visible");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(isStaleBuild()).toBe(true);

    resetBuildWatchForTests(PAGE);
    stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    await expect(checkBuildNow("visible")).resolves.toBeUndefined();
    expect(isStaleBuild()).toBe(false);
  });

  it("the tab shown again past a minute while an old request is still under way: one follow-up at once", async () => {
    vi.useFakeTimers({ now: 100_000 });
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const fn = vi.fn(async () => {
      if (++calls === 1) {
        await held; // hidden meanwhile; the old server answers late
        return answer({ status: "ok" }, { build: PAGE });
      }
      return answer({ status: "ok" }, { build: OTHER });
    });
    vi.stubGlobal("fetch", fn);
    void checkBuildNow("visible");
    await vi.advanceTimersByTimeAsync(65_000);
    void checkBuildNow("visible"); // back after 65 s: the request is still under way
    expect(fn).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(isStaleBuild()).toBe(true);
    await vi.advanceTimersByTimeAsync(VISIBLE_CHECK_INTERVAL_MS * 3);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("a tab return during a request that is not due by its end is dropped (the minute's throttle)", async () => {
    vi.useFakeTimers({ now: 100_000 });
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const fn = vi.fn(async () => {
      await held;
      return answer({ status: "ok" }, { build: PAGE });
    });
    vi.stubGlobal("fetch", fn);
    void checkBuildNow("visible");
    await vi.advanceTimersByTimeAsync(10_000);
    void checkBuildNow("visible");
    release();
    await vi.advanceTimersByTimeAsync(VISIBLE_CHECK_INTERVAL_MS * 2);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("asking /api/health: reconnects and development", () => {
  it("a stream reconnecting inside the interval is checked once the interval is over", async () => {
    vi.useFakeTimers({ now: 10_000 });
    let build = PAGE;
    const fn = stubFetch(() => answer({ status: "ok" }, { build }));
    onStreamOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(1);
    // 3 s later the stream reconnects — to a server of another build.
    build = OTHER;
    await vi.advanceTimersByTimeAsync(3_000);
    onStreamOpen();
    onStreamOpen(); // more opens inside the window: still one trailing check
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(isStaleBuild()).toBe(false);
    await vi.advanceTimersByTimeAsync(SSE_CHECK_INTERVAL_MS - 3_000);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(isStaleBuild()).toBe(true);
    await vi.advanceTimersByTimeAsync(SSE_CHECK_INTERVAL_MS * 3);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("never asks in development (no build of its own to compare)", async () => {
    resetBuildWatchForTests(undefined);
    const fn = stubFetch(() => answer({ status: "ok" }, { build: OTHER }));
    await checkBuildNow("stream", 1);
    onStreamOpen();
    await Promise.resolve();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("what a failed request says (errorText)", () => {
  it("the fixture: today's media answer is read as it is", async () => {
    stubFetch(() => answer(MEDIA, { build: PAGE }));
    await expect(admin.media()).resolves.toEqual(MEDIA);
    stubFetch(() => answer(MEDIA_NEWER, { build: PAGE }));
    await expect(admin.media()).rejects.toBeInstanceOf(ResponseReadError);
  });

  it("an answer of another build that does not fit: reload — with the banner", async () => {
    stubFetch(() => answer(MEDIA_NEWER, { build: OTHER }));
    const e = await failure(admin.media());
    expect(e).toBeInstanceOf(ResponseReadError);
    expect((e as ResponseReadError).kind).toBe("schema");
    expect((e as ResponseReadError).build).toBe("mismatch");
    expect(errorText(e)).toBe(STALE_BUILD_TEXT);
    expect(isStaleBuild()).toBe(true);
  });

  it("the same build (or no header) that does not fit: what was wrong, not 'no connection'", async () => {
    for (const build of [PAGE, null]) {
      stubFetch(() => answer(MEDIA_NEWER, { build }));
      const e = await failure(admin.media());
      expect(errorText(e), String(build)).toBe("서버 응답의 형식이 예상과 달라요.");
    }
    // A property the caller reads before the schema (`users`) missing is the same kind of failure.
    stubFetch(() => answer({}, { build: PAGE }));
    expect(errorText(await failure(admin.users()))).toBe("서버 응답의 형식이 예상과 달라요.");
    stubFetch(() => answer({}, { build: OTHER }));
    expect(errorText(await failure(admin.users()))).toBe(STALE_BUILD_TEXT);
  });

  it("a success with broken JSON: unreadable (same build) or reload (another one)", async () => {
    stubFetch(() => answer("{not json", { build: PAGE }));
    const same = await failure(admin.media());
    expect((same as ResponseReadError).kind).toBe("json");
    expect(errorText(same)).toBe("서버 응답을 읽지 못했어요.");
    stubFetch(() => answer("{not json", { build: OTHER }));
    expect(errorText(await failure(admin.media()))).toBe(STALE_BUILD_TEXT);
  });

  it("a refusal stays the server's refusal, by status code, whatever its body or build", async () => {
    stubFetch(() => answer("<html>oops</html>", { status: 500, build: OTHER }));
    const e = await failure(admin.media());
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(500);
    expect(errorText(e)).toBe("서버에서 문제가 생겼어요. 잠시 뒤 다시 확인해 주세요.");
    expect(isStaleBuild()).toBe(true); // the refusal's header still counts for the banner

    // 401 of our server: the app re-checks its login, as before.
    const recheck = vi.fn();
    setUnauthenticatedHandler(recheck);
    stubFetch(() => answer("{broken", { status: 401, build: OTHER }));
    const u = await failure(admin.media());
    expect((u as ApiError).status).toBe(401);
    expect(recheck).toHaveBeenCalledTimes(1);
  });

  it("no answer at all: 'no connection' — and no banner", async () => {
    stubFetch((url) =>
      url === "/api/health" ? answer({}, { build: PAGE }) : Promise.reject(new TypeError("Failed to fetch")),
    );
    const e = await failure(admin.media());
    expect(e).toBeInstanceOf(TypeError);
    expect(errorText(e)).toBe("서버에 연결하지 못했어요.");
    expect(isStaleBuild()).toBe(false);
  });

  it("concurrent answers each keep their own verdict, whatever came first", async () => {
    let releaseSame: () => void = () => {};
    const sameHeld = new Promise<void>((r) => (releaseSame = r));
    stubFetch(async (url) => {
      if (url === "/api/admin/media") return answer(MEDIA_NEWER, { build: OTHER });
      await sameHeld; // arrives after the other build's answer turned the banner on
      return answer({}, { build: PAGE });
    });
    const stale = failure(admin.media());
    const same = failure(admin.users());
    expect(errorText(await stale)).toBe(STALE_BUILD_TEXT);
    expect(isStaleBuild()).toBe(true);
    releaseSame();
    expect(errorText(await same)).toBe("서버 응답의 형식이 예상과 달라요.");
  });
});

describe("the reference download's own fetch (#26)", () => {
  it("reads the build of its answer, a file and a refusal alike", async () => {
    stubFetch(() => new Response("1. A", { status: 200, headers: { "X-App-Build": OTHER } }));
    const r = await references.download("c1", "apa", false, "txt");
    expect(r.blob.size).toBe(4);
    expect(isStaleBuild()).toBe(true);

    resetBuildWatchForTests(PAGE);
    stubFetch(() => answer({ error: "not_found" }, { status: 404, build: OTHER }));
    const e = await failure(references.download("c1", "apa", false, "txt"));
    expect((e as ApiError).code).toBe("not_found");
    expect(isStaleBuild()).toBe(true);
  });
});

describe("bodies of any shape keep their answer's verdict", () => {
  it("a success whose JSON is not an object (null, a number)", async () => {
    for (const body of ["null", "42"]) {
      stubFetch(() => answer(body, { build: OTHER }));
      expect(errorText(await failure(admin.media())), body).toBe(STALE_BUILD_TEXT);
      stubFetch(() => answer(body, { build: PAGE }));
      expect(errorText(await failure(admin.media())), body).toBe("서버 응답의 형식이 예상과 달라요.");
    }
  });

  it("the active run: `{ run: null }` is nothing running; a body that is not an object is a misfit", async () => {
    stubFetch(() => answer({ run: null }, { build: PAGE }));
    await expect(conversations.activeRun("c1")).resolves.toBeNull();
    stubFetch(() => answer("null", { build: OTHER }));
    const e = await failure(conversations.activeRun("c1"));
    expect(e).toBeInstanceOf(ResponseReadError);
    expect(errorText(e)).toBe(STALE_BUILD_TEXT);
    stubFetch(() => answer("null", { build: PAGE }));
    expect(errorText(await failure(conversations.activeRun("c1")))).toBe("서버 응답의 형식이 예상과 달라요.");
  });

  it("a refusal with a JSON null body still goes by its status code (401: re-check the login)", async () => {
    const recheck = vi.fn();
    setUnauthenticatedHandler(recheck);
    stubFetch(() => answer("null", { status: 401, build: PAGE }));
    const e = await failure(admin.media());
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(401);
    expect((e as ApiError).code).toBe("unknown");
    expect(recheck).toHaveBeenCalledTimes(1);
    // A non-string `error` is no code either.
    stubFetch(() => answer({ error: 7 }, { status: 409, build: PAGE }));
    expect(((await failure(admin.media())) as ApiError).code).toBe("unknown");

    stubFetch(() => answer("null", { status: 401, build: PAGE }));
    const d = await failure(references.download("c1", "apa", false, "txt"));
    expect(d).toBeInstanceOf(ApiError);
    expect((d as ApiError).status).toBe(401);
    expect(recheck).toHaveBeenCalledTimes(2);
  });

  it("a success that is not JSON where JSON was asked for is unreadable, not done; no body (204) is done", async () => {
    stubFetch(() => answer("<html>login</html>", { build: PAGE, type: "text/html" }));
    const e = await failure(conversations.remove("c1"));
    expect(e).toBeInstanceOf(ResponseReadError);
    expect((e as ResponseReadError).kind).toBe("json");
    expect(errorText(e)).toBe("서버 응답을 읽지 못했어요.");
    stubFetch(() => answer("<html>login</html>", { build: OTHER, type: "text/html" }));
    expect(errorText(await failure(conversations.remove("c1")))).toBe(STALE_BUILD_TEXT);

    stubFetch(() => new Response(null, { status: 204, headers: { "X-App-Build": PAGE } }));
    await expect(conversations.remove("c1")).resolves.toEqual({});
    stubFetch(() => answer({ ok: true }, { build: PAGE }));
    await expect(conversations.remove("c1")).resolves.toEqual({ ok: true });
  });
});

describe("screens that keep a failure themselves keep its verdict", () => {
  it("as a code (the media settings save, the Access apply): another build's misfit reads as 'reload'", async () => {
    stubFetch(() => answer(MEDIA_NEWER, { build: OTHER }));
    const stale = await failure(admin.saveMediaSettings(DEFAULT_MEDIA_SETTINGS, "rev-1"));
    expect(errorCode(stale)).toBe("stale_build");
    expect(errorText(new ApiError(0, errorCode(stale)))).toBe(STALE_BUILD_TEXT);

    resetBuildWatchForTests(PAGE);
    stubFetch(() => answer(MEDIA_NEWER, { build: PAGE }));
    const same = await failure(admin.saveMediaSettings(DEFAULT_MEDIA_SETTINGS, "rev-1"));
    expect(errorText(new ApiError(0, errorCode(same)))).toBe("서버 응답의 형식이 예상과 달라요.");
    // Refusals keep their own codes and texts (the conflict notice is chosen by its code).
    stubFetch(() => answer({ error: "media_settings_changed" }, { status: 409, build: OTHER }));
    expect(errorCode(await failure(admin.saveMediaSettings(DEFAULT_MEDIA_SETTINGS, "rev-1")))).toBe(
      "media_settings_changed",
    );
    expect(errorCode(new TypeError("Failed to fetch"))).toBe("connection_failed");
    expect(errorText(new ApiError(0, "connection_failed"))).toBe("서버에 연결하지 못했어요.");
  });

  it("the artifact read: a misfit says why; refusals keep their texts", async () => {
    stubFetch(() => answer({ id: "a1", futureField: 1 }, { build: OTHER }));
    expect(artifactErrorText(await failure(artifacts.get("a1")))).toBe(STALE_BUILD_TEXT);
    stubFetch(() => answer({ id: "a1" }, { build: PAGE }));
    expect(artifactErrorText(await failure(artifacts.get("a1")))).toBe("서버 응답의 형식이 예상과 달라요.");
    stubFetch(() => answer({ error: "forbidden" }, { status: 403, build: OTHER }));
    expect(artifactErrorText(await failure(artifacts.get("a1")))).toBe("이 아티팩트를 볼 권한이 없어요.");
    stubFetch(() => answer({ error: "not_found" }, { status: 404, build: PAGE }));
    expect(artifactErrorText(await failure(artifacts.get("a1")))).toBe("아티팩트를 찾을 수 없어요.");
  });
});

describe("review round 2: a document artifact's reference", () => {
  const REF = { fileId: "f_1", name: "보고서.docx", mimeType: "application/vnd.test+zip" };
  const version = (content: unknown) => ({ version: 1, kind: "document", content: JSON.stringify(content) });

  it("the document reference is read with its answer's verdict", async () => {
    stubFetch(() => answer(version(REF), { build: PAGE }));
    await expect(artifacts.document("a1", 1)).resolves.toEqual(REF);
    // One field more in the stored reference (a newer server's): reload from another build, a misfit otherwise.
    stubFetch(() => answer(version({ ...REF, pages: 3 }), { build: OTHER }));
    expect(errorText(await failure(artifacts.document("a1", 1)))).toBe(STALE_BUILD_TEXT);
    stubFetch(() => answer(version({ ...REF, pages: 3 }), { build: PAGE }));
    expect(errorText(await failure(artifacts.document("a1", 1)))).toBe("서버 응답의 형식이 예상과 달라요.");
    // The outer answer itself not fitting, and content that is not JSON: the same.
    stubFetch(() => answer({ version: 1 }, { build: OTHER }));
    expect(errorText(await failure(artifacts.document("a1", 1)))).toBe(STALE_BUILD_TEXT);
    stubFetch(() => answer({ version: 1, kind: "document", content: "{" }, { build: PAGE }));
    expect(errorText(await failure(artifacts.document("a1", 1)))).toBe("서버 응답의 형식이 예상과 달라요.");
  });
});

describe("review round 3: a success that declares JSON and sends nothing", () => {
  const empty = (build: string, type = "application/json", status = 200) =>
    new Response(status === 204 ? null : "", {
      status,
      headers: { "content-type": type, "X-App-Build": build },
    });

  it("is unreadable with its own verdict — a delete is not taken for done", async () => {
    stubFetch(() => empty(PAGE));
    const same = await failure(admin.media());
    expect((same as ResponseReadError).kind).toBe("json");
    expect(errorText(same)).toBe("서버 응답을 읽지 못했어요.");
    const removed = await failure(conversations.remove("c1"));
    expect(removed).toBeInstanceOf(ResponseReadError);
    expect(errorText(removed)).toBe("서버 응답을 읽지 못했어요.");
    stubFetch(() => empty(OTHER));
    expect(errorText(await failure(conversations.remove("c1")))).toBe(STALE_BUILD_TEXT);
    expect(isStaleBuild()).toBe(true);
  });

  it("204, and an empty success that does not claim JSON, stay done", async () => {
    stubFetch(() => empty(PAGE, "application/json", 204));
    await expect(conversations.remove("c1")).resolves.toEqual({});
    stubFetch(() => empty(PAGE, "text/plain"));
    await expect(conversations.remove("c1")).resolves.toEqual({});
    // A refusal with an empty JSON body is still the refusal (its status code).
    stubFetch(() => new Response("", { status: 404, headers: { "content-type": "application/json" } }));
    const e = await failure(conversations.remove("c1"));
    expect((e as ApiError).status).toBe(404);
  });
});

describe("review round 4: JSON by its media type; a stream opened during a check", () => {
  it("a JSON declaration in any case or with parameters counts (an empty one is not a done delete)", async () => {
    const type = "Application/JSON; charset=UTF-8";
    stubFetch(
      () => new Response("", { status: 200, headers: { "content-type": type, "X-App-Build": PAGE } }),
    );
    const e = await failure(conversations.remove("c1"));
    expect(e).toBeInstanceOf(ResponseReadError);
    expect((e as ResponseReadError).kind).toBe("json");
    stubFetch(() => answer(MEDIA, { build: PAGE, type: " APPLICATION/json ;charset=utf-8" }));
    await expect(admin.media()).resolves.toEqual(MEDIA);
    // Not JSON: a look-alike type is not it.
    stubFetch(() => answer(MEDIA, { build: PAGE, type: "application/json-seq" }));
    expect((await failure(admin.media())) as ResponseReadError).toBeInstanceOf(ResponseReadError);
  });

  for (const first of ["same build", "connection error"] as const)
    it(`a reconnect while a check is under way (that one: ${first}) gets one follow-up check`, async () => {
      vi.useFakeTimers({ now: 50_000 });
      let release: () => void = () => {};
      const held = new Promise<void>((r) => (release = r));
      let calls = 0;
      const fn = vi.fn(async () => {
        calls++;
        if (calls === 1) {
          await held;
          if (first === "connection error") throw new TypeError("Failed to fetch");
          return answer({ status: "ok" }, { build: PAGE });
        }
        return answer({ status: "ok" }, { build: OTHER });
      });
      vi.stubGlobal("fetch", fn);
      onStreamOpen(); // the check starts
      await vi.advanceTimersByTimeAsync(1_000);
      onStreamOpen(); // the stream reconnects — to a new server — while it is under way
      onStreamOpen();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fn).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(isStaleBuild()).toBe(false);
      expect(fn).toHaveBeenCalledTimes(1); // not sooner than 5 s after the first check started
      await vi.advanceTimersByTimeAsync(SSE_CHECK_INTERVAL_MS - 2_000);
      expect(fn).toHaveBeenCalledTimes(2);
      expect(isStaleBuild()).toBe(true);
      await vi.advanceTimersByTimeAsync(SSE_CHECK_INTERVAL_MS * 4);
      expect(fn).toHaveBeenCalledTimes(2); // exactly one follow-up
    });
});
