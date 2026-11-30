import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * #262 review round 2: an answer's body is read only after the outer-login check. A 401/403 page that is not JSON
 * (Cloudflare Access in front of the server) reloads at once — even when its body never finishes — while our own
 * JSON login answers keep the sign-in's body deadline (#178 round 3). Fresh modules per case: the page reloads at
 * most once per page life.
 */

/** A response whose body never finishes unless the request is aborted (then it errors, as a real fetch does). */
function stalled(status: number, type: string, signal?: AbortSignal | null) {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(type.includes("json") ? '{"user":' : "<html>"));
      signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
    },
  });
  return new Response(body, { status, headers: { "content-type": type, "X-App-Build": "index-PAGE1.js" } });
}

async function fresh() {
  vi.resetModules();
  const reload = vi.fn();
  vi.stubGlobal("window", { location: { reload } });
  const bv = await import("../src/build-version.js");
  bv.resetBuildWatchForTests("index-PAGE1.js");
  const api = await import("../src/api.js");
  return { api, reload };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("an outer login page that never finishes", () => {
  it("the sign-in reloads at once (exactly once) and does not wait for the body", async () => {
    const { api, reload } = await fresh();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => Promise.resolve(stalled(401, "text/html", init?.signal))),
    );
    const t0 = Date.now();
    const e = await api.auth.accessLogin().then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(e).toBeInstanceOf(api.ApiError);
    expect((e as InstanceType<typeof api.ApiError>).status).toBe(401);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("any other call too (403), once", async () => {
    const { api, reload } = await fresh();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => Promise.resolve(stalled(403, "text/html", init?.signal))),
    );
    await expect(api.admin.media()).rejects.toBeInstanceOf(api.ApiError);
    await expect(api.admin.media()).rejects.toBeInstanceOf(api.ApiError);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("our own JSON login answer whose body stalls keeps the body deadline (no reload)", async () => {
    const { api, reload } = await fresh();
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) =>
        Promise.resolve(stalled(200, "application/json", init?.signal)),
      ),
    );
    const p = api.auth.accessLogin().then(
      () => undefined,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(api.ACCESS_LOGIN_TIMEOUT_MS + 10);
    const e = await p;
    expect((e as InstanceType<typeof api.ApiError>).code).toBe("access_login_timeout");
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("review round 4: a refusal that is not JSON, its body stalled", () => {
  it("is decided by its status at once (503), no reload; the reference download too", async () => {
    const { api, reload } = await fresh();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => Promise.resolve(stalled(503, "text/html", init?.signal))),
    );
    const t0 = Date.now();
    const e = await api.conversations.remove("c1").then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(api.ApiError);
    expect((e as InstanceType<typeof api.ApiError>).status).toBe(503);
    const d = await api.references.download("c1", "apa", false, "txt").then(
      () => undefined,
      (err: unknown) => err,
    );
    expect((d as InstanceType<typeof api.ApiError>).status).toBe(503);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(reload).not.toHaveBeenCalled();
  });
});
