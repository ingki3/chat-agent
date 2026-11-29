import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkBuildNow,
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
  errorText,
  references,
  ResponseReadError,
  setUnauthenticatedHandler,
  STALE_BUILD_TEXT,
} from "../src/api.js";

/** 새 버전 안내 (#262): the page's build against each answer's, the banner state, and what a failure says. */

const PAGE = "index-PAGE1.js";
const OTHER = "index-OTHER2.js";

/** A media admin answer as the server sends it — `settings` with a field this page's schema does not know. */
const mediaWith = (extra: Record<string, unknown> = {}) => ({
  status: {
    key: { source: "none", hint: null, generation: 0 },
    settings: { ...extra },
  },
});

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
  it("one request at a time, at most one per interval, and a failure says nothing", async () => {
    let build: string | null = PAGE;
    const fn = stubFetch(() => answer({ status: "ok" }, { build }));
    await Promise.all([checkBuildNow(0, 1000), checkBuildNow(0, 1000)]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0]![0]).toBe("/api/health");
    expect(isStaleBuild()).toBe(false);

    build = OTHER;
    await checkBuildNow(VISIBLE_CHECK_INTERVAL_MS, 1000 + VISIBLE_CHECK_INTERVAL_MS - 1);
    expect(fn).toHaveBeenCalledTimes(1); // within the interval: not asked
    await checkBuildNow(VISIBLE_CHECK_INTERVAL_MS, 1000 + VISIBLE_CHECK_INTERVAL_MS);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(isStaleBuild()).toBe(true);

    resetBuildWatchForTests(PAGE);
    stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    await expect(checkBuildNow(0, 5000)).resolves.toBeUndefined();
    expect(isStaleBuild()).toBe(false);
  });
});

describe("what a failed request says (errorText)", () => {
  it("an answer of another build that does not fit: reload — with the banner", async () => {
    stubFetch(() => answer(mediaWith({ composeEnabled: true }), { build: OTHER }));
    const e = await failure(admin.media());
    expect(e).toBeInstanceOf(ResponseReadError);
    expect((e as ResponseReadError).kind).toBe("schema");
    expect((e as ResponseReadError).build).toBe("mismatch");
    expect(errorText(e)).toBe(STALE_BUILD_TEXT);
    expect(isStaleBuild()).toBe(true);
  });

  it("the same build (or no header) that does not fit: what was wrong, not 'no connection'", async () => {
    for (const build of [PAGE, null]) {
      stubFetch(() => answer(mediaWith({ composeEnabled: true }), { build }));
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
    expect(errorText(e)).toBe("오류가 났어요 (unknown)");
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
      if (url === "/api/admin/media") return answer(mediaWith({ composeEnabled: true }), { build: OTHER });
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
