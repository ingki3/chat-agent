import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, meetingsApi, setUnauthenticatedHandler } from "../src/api.js";

/**
 * #286 (PR #293 r1 P1): a live frame's request is its own — an answer the outer login (Cloudflare Access, the code page)
 * or the session refused is only that frame's error: the recording page is never reloaded, sent to the login screen or
 * checked for an outer-login redirect (that would cost the piece being recorded). Other requests keep `ask()`'s.
 */
afterEach(() => {
  vi.unstubAllGlobals();
  setUnauthenticatedHandler(() => {});
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function stub(answers: (() => Response)[]) {
  const reload = vi.fn();
  vi.stubGlobal("window", { location: { reload } });
  const seen: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      const next = answers.shift();
      if (!next) throw new TypeError("network");
      return next();
    }),
  );
  return { reload, seen };
}

const frame = { seq: 2, sample: 512, at: 64_512, pcm: new Int16Array([1, -1, 2, -2]) };

describe("the live frame's request", () => {
  it("sends its piece, places and session as headers, the PCM as the body", async () => {
    const f = stub([() => json(200, { ok: true, kept: 4, gap: false })]);
    expect(await meetingsApi.live("m1", frame, "sess")).toEqual({ ok: true, kept: 4, gap: false });
    const h = f.seen[0]!.init.headers as Record<string, string>;
    expect(f.seen[0]!.url).toBe("/api/meetings/m1/live");
    expect(f.seen[0]!.init.method).toBe("PUT");
    expect(h).toMatchObject({
      "x-meeting-session": "sess",
      "x-live-seq": "2",
      "x-live-sample": "512",
      "x-live-at": "64512",
      "Content-Type": "application/octet-stream",
    });
    expect(Object.keys(h).some((k) => k.toLowerCase() === "x-agent-lee")).toBe(true);
    expect((f.seen[0]!.init.body as Blob).size).toBe(8);
    expect(h["x-live-reset"]).toBeUndefined();
    // PR #293 r2: a frame after a boundary noted late carries the mark.
    const g = stub([() => json(200, { ok: true, kept: 4, gap: true })]);
    await meetingsApi.live("m1", { ...frame, reset: true }, "sess");
    expect((g.seen[0]!.init.headers as Record<string, string>)["x-live-reset"]).toBe("1");
  });

  it("an outer-login refusal, a 401, a page that is not ours, the network: an error only — no reload, no login screen", async () => {
    const out = vi.fn();
    setUnauthenticatedHandler(out);
    const f = stub([
      () => json(403, { error: "gate_required" }),
      () => json(401, { error: "unauthenticated" }),
      () => new Response("<html>login</html>", { status: 403, headers: { "content-type": "text/html" } }),
    ]);
    const codes: unknown[] = [];
    for (let i = 0; i < 4; i++)
      try {
        await meetingsApi.live("m1", frame, "sess");
      } catch (e) {
        codes.push(e instanceof ApiError ? [e.status, e.code] : "network");
      }
    expect(codes).toEqual([[403, "gate_required"], [401, "unauthenticated"], [403, "unknown"], "network"]);
    expect(f.reload).not.toHaveBeenCalled();
    expect(out).not.toHaveBeenCalled();
    // Only the four frames went out: no outer-login look (`/api/health`) after the network failure.
    expect(f.seen.map((x) => x.url)).toEqual(Array(4).fill("/api/meetings/m1/live"));
  });

  it("other requests keep `ask()`'s behaviour: the outer login's refusal reloads the page", async () => {
    const f = stub([() => json(403, { error: "gate_required" })]);
    await expect(meetingsApi.stop("m1", "user")).rejects.toBeInstanceOf(ApiError);
    expect(f.reload).toHaveBeenCalledTimes(1);
  });
});
