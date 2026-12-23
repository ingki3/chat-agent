import { createElement as h } from "react";
import { MemoryRouter } from "react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { it, expect } from "vitest";
import { REDACTED, type UploadedFile } from "@agentlee/shared";
import { KnownSecrets } from "../../server/src/secrets/known.js";
import { syntheticSecret } from "../../server/test/helpers/stored-name.js";
import { scrubName } from "../../server/src/files/store.js";
import { FileRef } from "../src/chat/Parts.js";
import { FileViewContext } from "../src/files/context.js";
import { BigUploads, BigUploadsContext, type BigDeps } from "../src/chat/big-upload.js";

// #376 U3 review 5. Only synthetic values. Mask counts can decrease as covered ranges grow.
const f = (name: string) =>
  ({
    id: "F",
    conversationId: "C",
    messageId: null,
    uploadId: "U",
    name,
    kind: name.endsWith(".png") ? "png" : "m4a",
    bytes: 66000000,
    mediaType: name.endsWith(".png") ? "image/png" : "audio/mp4",
    createdAt: 1,
  }) as UploadedFile;
function sample(count: number, ext = ".m4a") {
  const registry = new KnownSecrets(),
    left = syntheticSecret(),
    s = syntheticSecret(),
    right = count === 2 ? syntheticSecret() : "";
  const raw = left + s + right + ext;
  const scrub = () => scrubName(raw, { registry });
  registry.add(left);
  if (right) registry.add(right);
  const before = scrub();
  registry.add(s);
  const after = scrub();
  expect([before.includes(s), before.split(REDACTED).length - 1, after === REDACTED + ext]).toEqual([
    true,
    count,
    true,
  ]);
  return { raw, s, before, after };
}
function account() {
  // A list read again (#376 U3 review 6: a name not sure) never answers here: the tests read the lists themselves.
  const api = { list: () => new Promise<never>(() => {}) } as unknown as BigDeps["api"];
  const b = new BigUploads("account", { window: undefined, api });
  const l = b.lists;
  const read = (name: string) => l.read("C", undefined, async () => [f(name)]);
  const show = (name: string, preview = true) =>
    renderToStaticMarkup(
      h(
        MemoryRouter,
        null,
        h(
          BigUploadsContext.Provider,
          { value: b },
          h(
            FileViewContext.Provider,
            { value: "C" },
            h(FileRef, { part: { fileId: "F", type: "file_ref", name }, preview }),
          ),
        ),
      ),
    );
  const late = () => {
    let resolve!: (a: UploadedFile[]) => void;
    const p = l.read(
      "C",
      undefined,
      () =>
        new Promise<UploadedFile[]>((r) => {
          resolve = r;
        }),
    );
    return async (name: string) => {
      resolve([f(name)]);
      await p;
    };
  };
  return { read, show, l, late };
}
for (const ext of [".m4a", ".png"])
  it("ordinary 0 to 1 including labels " + ext, async () => {
    const { read, show } = account();
    const name = "기록-보고서" + ext;
    const masked = "기록-" + REDACTED + ext;
    await read(name);
    expect(show(name).split(name).length - 1).toBe(3);
    await read(masked);
    expect([
      show(name).split(masked).length - 1,
      show(name).includes(name),
      show(name, false).split(masked).length - 1,
    ]).toEqual([3, false, 2]);
  });
for (const order of [
  "read-read",
  "new-read-old-save",
  "old-read-new-save",
  "old-message-new-list",
  "new-message-old-list",
])
  it("two masks to one " + order, async () => {
    const { s, before, after } = sample(2);
    const { l, read, show } = account();
    await read(order.startsWith("new-read") || order.startsWith("old-message") ? after : before);
    if (order === "read-read") await read(after);
    if (order.includes("save")) l.saved([f(order.startsWith("new-read") ? before : after)]);
    if (order.includes("message")) {
      const name = order.startsWith("old-message") ? before : after;
      expect([show(name, false).split(s).length - 1, show(name).split(s).length - 1]).toEqual([0, 0]);
    } else
      expect([!!l.nameOf("F")?.includes(s), !!l.latest("C")?.[0]?.name.includes(s)]).toEqual([false, false]);
  });
it("same count: previous read returns across a masked answer", async () => {
  const { s, before, after, raw } = sample(1);
  const { l, read, late } = account();
  await read(raw);
  const resolve = late();
  l.saved([f(after)]);
  // An answer of a time not known, named otherwise (#376 U3 review 6): not sure — its kind.
  expect(l.nameOf("F")).toBeUndefined();
  await resolve(before);
  expect([!!l.nameOf("F")?.includes(s), !!l.latest("C")?.[0]?.name.includes(s)]).toEqual([false, false]);
});
it("same count: the earlier request reaches the server last", async () => {
  const { s, before, after } = sample(1);
  const { l, read, late } = account();
  const resolve = late();
  await read(before);
  await resolve(after);
  expect([!!l.nameOf("F")?.includes(s), !!l.latest("C")?.[0]?.name.includes(s)]).toEqual([false, false]);
});
it("same count: recover message name on a list started after conflict", async () => {
  const { s, before, after } = sample(1);
  const { l, read, show } = account();
  await read(after);
  // A message's name other than the account's, its time not known (#376 U3 review 6 — never by what either masks): by
  // its kind, never the message's.
  expect([
    show(before).includes(s),
    show(before).split(after).length - 1,
    show(before).includes("M4A 파일"),
  ]).toEqual([false, 0, true]);
  // Heard by the account (the page's effect): not sure until a list read after it — that list's name, the message's
  // settled against.
  l.heardIn("F", before, "C");
  expect(l.nameOf("F")).toBeUndefined();
  await read(after);
  expect(l.nameOf("F") === after).toBe(true);
  expect(show(before).split(after).length - 1).toBe(3);
});

// #376 U3 review 5 P2, on a page with its effects: a message's name the account's cannot be put before or after is
// heard by the account — the message and the account both by its kind — and a list read started after it settles both.
it("a message's name heard by the account: by its kind everywhere, then the name of a list read after it", async () => {
  const { FakeElement, stage } = await import("./helpers/fake-page.js");
  const { l, read } = account();
  const b = { lists: l } as unknown as BigUploads;
  const one = "가-" + REDACTED + "-1.m4a";
  const two = "가-" + REDACTED + "-2.m4a";
  await read(one);
  const page = stage(() =>
    h(
      MemoryRouter,
      null,
      h(
        BigUploadsContext.Provider,
        { value: b },
        h(
          FileViewContext.Provider,
          { value: "C" },
          h(FileRef, { part: { fileId: "F", type: "file_ref", name: two }, preview: true }),
        ),
      ),
    ),
  );
  // Text beside other nodes: a node of text (the fake page makes elements only).
  const doc = page.win.document as unknown as { createTextNode: (s: string) => unknown };
  doc.createTextNode = (s: string) =>
    Object.assign(new FakeElement("span", page.win.document as never), { nodeType: 3, nodeValue: s });
  type El = { kids: El[]; textContent?: string; nodeValue?: string; attrs?: Map<string, string> };
  const all = (n: El): El[] => [n, ...(n.kids ?? []).flatMap(all)];
  const text = () =>
    all(page.box as unknown as El)
      .flatMap((k) => [k.textContent ?? "", k.nodeValue ?? "", ...(k.attrs ? [...k.attrs.values()] : [])])
      .join("|");
  try {
    await page.caughtUp();
    await page.caughtUp();
    expect([text().includes(one), text().includes(two), text().includes("M4A 파일"), l.nameOf("F")]).toEqual([
      false,
      false,
      true,
      undefined,
    ]);
    await read(two);
    await page.caughtUp();
    expect([text().includes(two), text().includes("M4A 파일"), l.nameOf("F")]).toEqual([true, false, two]);
  } finally {
    page.unmount();
  }
});
