import { createElement } from "react";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ACCOUNT_HEADER } from "@agentlee/shared";
import { ApiError, setAccountMismatchHandler, setUnauthenticatedHandler } from "../src/api.js";
import { AUTH_KEY, signedInAs } from "../src/App.js";
import { Mp4Button, mp4ErrorText, saveMp4 } from "../src/artifacts/Mp4Button.js";
import { Outbox } from "../src/chat/outbox.js";

/** #758: when the MP4 of a moving picture is saved, and what is said when it is not. */
afterEach(() => {
  vi.unstubAllGlobals();
  setAccountMismatchHandler(() => {});
  setUnauthenticatedHandler(() => {});
});

/** Account A's real outbox and sign-in; the file's answer held back. */
async function pressed() {
  const auth = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const who = (id: string) => auth.setQueryData(AUTH_KEY, { user: { id } } as never);
  who("A");
  const outbox = new Outbox("A", Date.now, () => signedInAs(auth, "A"));
  let give!: (r: Response) => void;
  const fetched = vi.fn<(...a: unknown[]) => Promise<Response>>(() => new Promise((r) => (give = r)));
  vi.stubGlobal("fetch", fetched);
  const save = vi.fn();
  const done = saveMp4("/a/x/v/1/mp4", outbox, save).then(
    () => "saved",
    (e: { code: string }) => e.code,
  );
  const file = () => give(new Response("mp4", { headers: { "content-type": "video/mp4" } }));
  return { auth, who, outbox, fetched, save, done, file, give: (r: Response) => give(r) };
}

it("the MP4: asked for as the account that pressed, saved while it is still that account", async () => {
  const t = await pressed();
  const sent = new Headers((t.fetched.mock.calls[0]![1] as RequestInit).headers);
  expect(sent.get(ACCOUNT_HEADER)).toBe("A");
  t.file();
  expect(await t.done).toBe("saved");
  expect(t.save).toHaveBeenCalledTimes(1);
});

it.each([
  ["being checked", (t) => t.outbox.setLocked(true)],
  ["refused", (t) => void t.outbox.mismatch()],
  ["read again", (t) => void t.auth.invalidateQueries({ queryKey: AUTH_KEY })],
  ["another account", (t) => void t.who("B")],
  ["closed", (t) => t.outbox.close()],
] as [string, (t: Awaited<ReturnType<typeof pressed>>) => void][])(
  "the MP4 that comes after is not saved: %s",
  async (_n, change) => {
    const t = await pressed();
    change(t);
    t.file();
    expect(await t.done).toBe("account_unsure");
    expect(t.save).not.toHaveBeenCalled();
  },
);

it("confirmed again before the file comes: saved; a refusal says the server's code", async () => {
  const a = await pressed();
  a.outbox.setLocked(true);
  a.outbox.setLocked(false);
  a.file();
  expect(await a.done).toBe("saved");
  const b = await pressed();
  b.give(Response.json({ error: "export_busy" }, { status: 503 }));
  expect(await b.done).toBe("export_busy");
  expect(b.save).not.toHaveBeenCalled();
});

it("a refusal that names the sign-in has it read again, as any request's does; another does not", async () => {
  const [lock, login] = [vi.fn(), vi.fn()];
  setAccountMismatchHandler(lock);
  setUnauthenticatedHandler(login);
  const refused = async (status: number, error: string) => {
    const t = await pressed();
    lock.mockClear();
    login.mockClear();
    t.give(Response.json({ error }, { status }));
    expect(await t.done).toBe(error);
    expect(t.save).not.toHaveBeenCalled();
    return [lock.mock.calls, login.mock.calls.length];
  };
  expect(await refused(409, "account_mismatch")).toEqual([[["A"]], 1]);
  expect(await refused(401, "unauthenticated")).toEqual([[[undefined]], 1]);
  for (const [status, error] of [
    [403, "forbidden"],
    [404, "not_found"],
    [503, "export_busy"],
  ] as const)
    expect(await refused(status, error)).toEqual([[], 0]);
});

it("why there is none, by the code or by the status alone", () => {
  const said = (status: number, code = "unknown") => mp4ErrorText(new ApiError(status, code));
  expect(said(503, "export_busy")).toMatch(/^다른 그림의 MP4를 만들고 있어요/);
  for (const e of [said(504), said(504, "export_timeout"), said(413), said(413, "export_limit")])
    expect(e).toMatch(/^그림이 무거워 MP4로 만들지 못했어요/);
  expect(said(0, "account_unsure")).toMatch(/저장하지 않았어요/);
  for (const e of [said(503), said(502, "export_failed"), mp4ErrorText(new TypeError("offline"))])
    expect(e).toBe("MP4 파일을 만들지 못했어요. 잠시 뒤 다시 해 보세요.");
  expect(renderToStaticMarkup(createElement(Mp4Button, { id: "a", version: 1 }))).toContain(">MP4</button>");
});
