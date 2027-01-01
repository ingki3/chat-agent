import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getListView, setListView } from "../src/list-view.js";

/** #712 C8: how a list page is drawn, each page's own choice, kept in this browser. */

let kept: Map<string, string>;
let fails: { read: boolean; write: boolean };
beforeEach(() => {
  kept = new Map();
  fails = { read: false, write: false };
  const refuse = () => {
    throw new DOMException("synthetic", "SecurityError");
  };
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => (fails.read ? refuse() : (kept.get(k) ?? null)),
    setItem: (k: string, v: string) => (fails.write ? refuse() : kept.set(k, v)),
  });
});
afterEach(() => void vi.unstubAllGlobals());

const both = () => [getListView("artifacts", "cards"), getListView("conversations", "list")];

it("nothing chosen yet: each page's own first view", () => {
  expect(both()).toEqual(["cards", "list"]);
});

it("each page keeps its own choice, and nothing else is kept", () => {
  setListView("artifacts", "list");
  expect(both()).toEqual(["list", "list"]);
  setListView("conversations", "cards");
  expect(both()).toEqual(["list", "cards"]);
  expect([...kept]).toEqual([
    ["agentlee.view.artifacts", "list"],
    ["agentlee.view.conversations", "cards"],
  ]);
});

it.each(["", "grid", "CARDS", '"list"', "null"])(
  "a kept value it does not know (%j): the first view",
  (v) => {
    kept.set("agentlee.view.artifacts", v).set("agentlee.view.conversations", v);
    expect(both()).toEqual(["cards", "list"]);
  },
);

it("the storage cannot be read: the first view", () => {
  setListView("artifacts", "list");
  fails.read = true;
  expect(both()).toEqual(["cards", "list"]);
});

it("the storage cannot be written: no error, and what was kept before stays", () => {
  setListView("artifacts", "list");
  fails.write = true;
  setListView("artifacts", "cards");
  setListView("conversations", "cards");
  expect(both()).toEqual(["list", "list"]);
});
