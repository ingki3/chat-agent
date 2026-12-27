import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #499: the login in front of the server ran out. With something typed held, the page says so instead of loading itself
 * again, and only a sign-in read asked after that ends it; with nothing held it loads itself again once, as before.
 */

/** Fresh modules per case: a page loads itself again at most once in its life. */
async function fresh() {
  vi.resetModules();
  const reload = vi.fn();
  vi.stubGlobal("window", { location: { reload } });
  const outer = await import("../src/outer-login.js");
  const api = await import("../src/api.js");
  return { ...outer, api, reload };
}
type Page = Awaited<ReturnType<typeof fresh>>;

/** The next answers, in order, each given when the test says so. */
let asked: { url: string; answer: (r: Response) => void; fail: () => void }[];
beforeEach(() => {
  asked = [];
  vi.stubGlobal(
    "fetch",
    (url: string) =>
      new Promise<Response>((answer, no) =>
        asked.push({ url, answer, fail: () => no(new TypeError("Failed to fetch")) }),
      ),
  );
});
afterEach(() => vi.unstubAllGlobals());

const front = (status = 401) =>
  new Response("<html>login</html>", { status, headers: { "content-type": "text/html" } });
const refused = (status: number, error: string) => Response.json({ error }, { status });
/** A read of the page's: asked now, answered later. */
function read(p: Page) {
  const done = p.api.conversations.get("c1").catch((e: unknown) => e);
  const mine = asked.at(-1)!;
  return async (r: Response) => (mine.answer(r), done);
}
const over = async (p: Page) => read(p)(front());

describe("nothing held", () => {
  it.each([
    ["a 401 page", () => front(401)],
    ["a 403 page", () => front(403)],
    ["the code page's word", () => refused(401, "gate_required")],
  ])("%s: the page is loaded again, once, and nothing is said", async (_name, answer) => {
    const p = await fresh();
    await read(p)(answer());
    await read(p)(answer());
    expect(p.reload).toHaveBeenCalledTimes(1);
    expect(p.isOuterExpired()).toBe(false);
  });
});

describe("something held", () => {
  it("never loaded again however often it is over; said once; let go, the next answer loads it", async () => {
    const p = await fresh();
    const heard = vi.fn();
    p.subscribeOuter(heard);
    let typed = true;
    p.holdReload(() => false);
    const release = p.holdReload(() => typed);
    for (let i = 0; i < 4; i++) await over(p);
    expect([p.reload.mock.calls.length, heard.mock.calls.length, p.isOuterExpired()]).toEqual([0, 1, true]);
    typed = false;
    await over(p);
    expect(p.reload).toHaveBeenCalledTimes(1);
    release();
  });

  it("its screen gone: held no more", async () => {
    const p = await fresh();
    p.holdReload(() => true)();
    await over(p);
    expect(p.reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a request that failed outright", (p: Page) => p.api.conversations.get("c1")],
    ["a download that did", (p: Page) => p.api.references.download("c1", "apa", false, "txt")],
  ])("%s, the look at the login answered late: said then", async (_name, request) => {
    const p = await fresh();
    p.holdReload(() => true);
    const done = request(p).catch(() => undefined);
    asked[0]!.fail();
    await done;
    expect(asked.map((a) => a.url)[1]).toBe("/api/health");
    expect(p.isOuterExpired()).toBe(false);
    asked[1]!.answer(front());
    await vi.waitFor(() => expect(p.isOuterExpired()).toBe(true));
    expect(p.reload).not.toHaveBeenCalled();
  });

  it("only a sign-in read asked since it was over ends it; then it can be over again", async () => {
    const p = await fresh();
    p.holdReload(() => true);
    const before = p.outerEra();
    await over(p);
    p.outerConfirmed(before);
    expect(p.isOuterExpired()).toBe(true);
    await read(p)(Response.json({}));
    expect(p.isOuterExpired()).toBe(true);
    const first = p.outerEra();
    p.outerConfirmed(first);
    expect(p.isOuterExpired()).toBe(false);
    await over(p);
    p.outerConfirmed(first);
    expect(p.isOuterExpired()).toBe(true);
    p.outerConfirmed(p.outerEra());
    expect(p.isOuterExpired()).toBe(false);
  });

  it("asked before the login was renewed, answered after: neither says it again nor loads the page", async () => {
    const p = await fresh();
    let typed = true;
    p.holdReload(() => typed);
    const [atFirst, look] = [read(p), p.api.conversations.get("c2").catch(() => undefined)];
    const second = asked.at(-1)!;
    await over(p);
    const meanwhile = read(p);
    p.outerConfirmed(p.outerEra());
    for (const nothingTyped of [false, true]) {
      typed = !nothingTyped;
      if (nothingTyped) await meanwhile(front(403));
      else await atFirst(front());
      expect([p.isOuterExpired(), p.reload.mock.calls.length]).toEqual([false, 0]);
    }
    // One that failed outright: its look at the login goes by when it was asked, too.
    second.fail();
    await look;
    asked.at(-1)!.answer(front());
    await new Promise((r) => setTimeout(r, 5));
    expect([p.isOuterExpired(), p.reload.mock.calls.length]).toEqual([false, 0]);
  });

  it("over again: an answer to a request from before the last sign-in still says nothing; one asked since does", async () => {
    const p = await fresh();
    let typed = true;
    p.holdReload(() => typed);
    const atFirst = read(p);
    await over(p);
    const meanwhile = read(p);
    p.outerConfirmed(p.outerEra());
    const since = read(p);
    await over(p);
    typed = false;
    await atFirst(front());
    await meanwhile(front());
    expect([p.isOuterExpired(), p.reload.mock.calls.length]).toEqual([true, 0]);
    await since(front());
    expect(p.reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, "unauthenticated"],
    [403, "access_email_mismatch"],
    [409, "account_mismatch"],
  ])(
    "the app's own %s %s while it is over: the lock and the sign-in read are asked for once each, it stays said",
    async (status, error) => {
      const p = await fresh();
      p.holdReload(() => true);
      const [lock, again] = [vi.fn(), vi.fn()];
      p.api.setAccountMismatchHandler(lock);
      p.api.setUnauthenticatedHandler(again);
      await over(p);
      expect([lock.mock.calls.length, again.mock.calls.length]).toEqual([0, 0]);
      await read(p)(refused(status, error));
      expect([lock.mock.calls.length, again.mock.calls.length]).toEqual([1, 1]);
      expect([p.isOuterExpired(), p.reload.mock.calls.length]).toEqual([true, 0]);
    },
  );
});
