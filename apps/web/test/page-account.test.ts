import { MutationObserver, onlineManager, QueryClient } from "@tanstack/react-query";
import { ACCOUNT_HEADER, type CreateScheduleRequest } from "@agentlee/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  access,
  admin,
  artifacts,
  auth,
  connections,
  conversations,
  files,
  instructions,
  meetingsApi,
  schedules,
  setPageAccount,
  shares,
} from "../src/api.js";

/** #510: the page's account goes with every write; the server refuses it in another account's session. */

let sent: { method: string; url: string; account: string | null }[];
beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    sent.push({ method: init.method!, url, account: new Headers(init.headers).get(ACCOUNT_HEADER) });
    return Response.json({ error: "synthetic" }, { status: 400 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  onlineManager.setOnline(true);
});
const accounts = () => sent.map((s) => s.account);
const save = () => connections.remove("c1");

// First in this file: no account has been shown yet.
it("before any account's screens: nothing is said", async () => {
  await expect(auth.login("a@example.com", "synthetic")).rejects.toThrow();
  await expect(access.confirm()).rejects.toThrow();
  expect(accounts()).toEqual([null, null]);
});

it.each([
  ["POST", () => connections.test("c1")],
  ["PUT", () => admin.setYouth("u1", true)],
  ["PATCH", () => schedules.update("s1", {})],
  ["DELETE", () => connections.remove("c1")],
])("a %s says the page's account, and the next account's once its screens are up", async (method, write) => {
  setPageAccount("user-a");
  await expect(write()).rejects.toThrow();
  setPageAccount("user-b");
  await expect(write()).rejects.toThrow();
  expect(sent.map((s) => [s.method, s.account])).toEqual([
    [method, "user-a"],
    [method, "user-b"],
  ]);
});

it.each([
  ["a read", () => instructions.list()],
  ["a login", () => auth.login("a@example.com", "synthetic")],
  ["the first set-up", () => auth.setup("a", "synthetic")],
  ["a logout", () => auth.logout()],
])("%s never says it", async (_name, request) => {
  setPageAccount("user-a");
  await expect(request()).rejects.toThrow();
  expect(accounts()).toEqual([null]);
});

it.each([
  ["the list of conversations", () => conversations.list()],
  ["its next page", () => conversations.list("글", "cursor")],
  ["one conversation", () => conversations.get("c1")],
  ["the sidebar's other list", () => shares.incoming()],
  ["the list of artifacts", () => artifacts.mine()],
  ["its next page", () => artifacts.mine("1:cursor")],
])("%s says the page's account (#712)", async (_name, request) => {
  setPageAccount("user-a");
  await expect(request()).rejects.toThrow();
  expect(accounts()).toEqual(["user-a"]);
});

const settings = { runtime: "codex" } as never;
it.each<[string, (account: string) => Promise<unknown>]>([
  ["a new conversation", (a) => conversations.create(undefined, a)],
  ["its settings", (a) => conversations.changeSettings("c1", settings, a)],
  ["a message", (a) => conversations.send("c1", "글", {}, [], "key", a)],
  ["a big file's start", (a) => files.startBig("c1", { uploadId: "u1", name: "a.mp3", bytes: 1 }, a)],
  ["its piece", (a) => files.putPiece("c1", "u1", 0, new Blob(["x"]), "sha", a)],
  ["its end", (a) => files.finishBig("c1", "u1", a)],
  ["its cancel", (a) => files.cancelUpload("u1", a)],
  ["a meeting", (a) => meetingsApi.create(undefined, {}, a)],
  ["a schedule", (a) => schedules.create({} as CreateScheduleRequest, a)],
])("%s keeps the account it was started for", async (_name, write) => {
  setPageAccount("user-b");
  await expect(write("user-a")).rejects.toThrow();
  expect(accounts()).toEqual(["user-a"]);
});

it("online, a one-step save: its request is out before any other task runs", async () => {
  const client = new QueryClient();
  client.mount();
  setPageAccount("user-a");
  // The first task that can run after the press: another account's screens coming up.
  const next = new Promise<number>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      const n = sent.length;
      setPageAccount("user-b");
      channel.port1.close();
      resolve(n);
    };
    channel.port2.postMessage(0);
  });
  const m = new MutationObserver(client, { mutationFn: save, onMutate: () => undefined });
  void m.mutate().catch(() => {});
  expect(await next).toBe(1);
  expect(accounts()).toEqual(["user-a"]);
  client.unmount();
});

it("pressed offline: sent once back online, for the page's account", async () => {
  const client = new QueryClient();
  client.mount();
  onlineManager.setOnline(false);
  setPageAccount("user-a");
  void new MutationObserver(client, { mutationFn: save }).mutate().catch(() => {});
  await new Promise((r) => setTimeout(r, 5));
  expect(sent).toEqual([]);
  onlineManager.setOnline(true);
  await vi.waitFor(() => expect(accounts()).toEqual(["user-a"]));
  client.unmount();
});

it("pressed offline, another account's screens up meanwhile: dropped, never sent", async () => {
  const client = new QueryClient();
  client.mount();
  onlineManager.setOnline(false);
  setPageAccount("user-a");
  void new MutationObserver(client, { mutationFn: save }).mutate().catch(() => {});
  await new Promise((r) => setTimeout(r, 5));
  // What `AccountData` does as it goes.
  setPageAccount("user-b");
  client.clear();
  client.unmount();
  onlineManager.setOnline(true);
  await new Promise((r) => setTimeout(r, 20));
  expect(sent).toEqual([]);
});
