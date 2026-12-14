import { createElement as h, useLayoutEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileExtract, UploadedFile } from "@agentlee/shared";
import { files } from "../src/api.js";
import { useAttachments, type Attachment } from "../src/chat/Attachments.js";
import { FileDropContext, FileDropLayer, useDropTarget } from "../src/chat/FileDrop.js";
import type { DropRegistry } from "../src/chat/file-drop.js";
import { drop, stage } from "./helpers/fake-page.js";

/**
 * One file, one chip (#361 review 2). A file dropped on a conversation's composer just come up — as right after a
 * switch to it — or picked with 📎 before its first list is back, is uploaded while that list is still on its way.
 * The server stores the file before it answers the upload, so the list can come back holding it before the upload's
 * answer does. That file is the upload's own chip: no list makes a second one, and the 20 count it once.
 *
 * The composer is the app's (`useAttachments`, the drop layer); the server is a fake whose answers the test gives in
 * the order it wants. Waits are on commits React signals (`helpers/fake-page.ts`).
 */

const NO_FILES: readonly UploadedFile[] = [];
const row = (id: string, name: string, messageId: string | null, uploadId: string | null): UploadedFile => ({
  id,
  conversationId: "B",
  messageId,
  uploadId,
  name,
  kind: "txt",
  mediaType: "text/plain",
  bytes: 1,
  createdAt: 1,
});
const file = (name: string) => new File(["x"], name, { type: "text/plain" });

/** The conversation's files on the server, and its list as the composer last got it. */
let stored: UploadedFile[] = [];
let listed: readonly UploadedFile[] = NO_FILES;
/** The uploads' answers not given yet, in order: back (201) or lost on the way. */
const answers: { back: () => void; lost: () => void }[] = [];
const conversation = async () => "B";

/** What the composer holds after its last commit: its chips, the file ids a send would carry, its 📎 way in. */
const now: { items: Attachment[]; ready: string[]; add: (picked: Iterable<File>) => void } = {
  items: [],
  ready: [],
  add: () => {},
};

function Composer({ existing }: { existing: readonly UploadedFile[] }) {
  const a = useAttachments(conversation, existing);
  useDropTarget(({ files: picked, folders }) => a.add(picked, folders));
  useLayoutEffect(() => {
    now.items = a.items;
    now.ready = a.ready;
    now.add = a.add;
  });
  return null;
}

let page: ReturnType<typeof stage>;
function open() {
  const client = new QueryClient();
  const reg: DropRegistry = { current: null };
  page = stage(() =>
    h(
      QueryClientProvider,
      { client },
      h(
        FileDropContext.Provider,
        { value: reg },
        h(Composer, { existing: listed }),
        h(FileDropLayer, { registry: reg }),
      ),
    ),
  );
}

/** Until the composer holds still: React's commits, until one changes nothing. */
async function settle() {
  let before = "";
  for (let i = 0; i < 20; i++) {
    await page.caughtUp();
    const state = JSON.stringify([now.items.map((x) => [x.status, x.file?.id ?? null]), now.ready]);
    if (state === before) return;
    before = state;
  }
  throw new Error("the composer never held still");
}
/** The conversation's list comes back as the server has it now. */
async function listArrives() {
  listed = [...stored];
  await settle();
}

beforeEach(() => {
  stored = [];
  listed = NO_FILES;
  answers.length = 0;
  vi.spyOn(files, "upload").mockImplementation((conversationId, picked, uploadId) => {
    // Stored at once (as the server does before it answers); the answer comes when the test says.
    const f = { ...row(`file-${stored.length + 1}`, picked.name, null, uploadId), conversationId };
    stored.push(f);
    return new Promise<UploadedFile>((resolve, reject) =>
      answers.push({ back: () => resolve(f), lost: () => reject(new Error("network")) }),
    );
  });
  vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as unknown as FileExtract);
});

afterEach(() => {
  page.unmount();
  vi.restoreAllMocks();
});

const ways: [string, () => void][] = [
  ["dropped anywhere", () => expect(drop(page.win, "놓은.txt"), "default prevented").toBe(true)],
  ["picked with 📎", () => now.add([file("고른.txt")])],
];

describe("a file under way when the conversation's list comes back is that upload's chip (#361 review 2)", () => {
  for (const [way, add] of ways) {
    it(`${way}: the list back before the upload's answer — one chip, one file to send`, async () => {
      open();
      await settle();
      add();
      await settle();
      expect(answers).toHaveLength(1);
      await listArrives();
      answers[0]!.back();
      await settle();
      // Read again after the upload, as the composer asks.
      await listArrives();
      expect(now.items.map((x) => [x.status, x.file?.id])).toEqual([["done", "file-1"]]);
      expect(now.ready).toEqual(["file-1"]);
    });

    it(`${way}: the upload's answer before the list — one chip, one file to send`, async () => {
      open();
      await settle();
      add();
      await settle();
      answers[0]!.back();
      await settle();
      await listArrives();
      expect(now.items.map((x) => [x.status, x.file?.id])).toEqual([["done", "file-1"]]);
      expect(now.ready).toEqual(["file-1"]);
    });
  }

  it("its answer lost after the list showed it stored: the file comes back as that list would have brought it", async () => {
    open();
    await settle();
    now.add([file("고른.txt")]);
    await settle();
    await listArrives();
    answers[0]!.lost();
    await settle();
    expect(now.items.map((x) => x.status).sort()).toEqual(["done", "failed"]);
    expect(now.ready).toEqual(["file-1"]);
  });

  it("the 20 count it once: 18 sent and one under way already listed — the 20th file still goes", async () => {
    stored = Array.from({ length: 18 }, (_, i) =>
      row(`sent-${i + 1}`, `보낸-${i + 1}.txt`, `m${i + 1}`, null),
    );
    listed = [...stored];
    open();
    await settle();
    now.add([file("19.txt")]);
    await settle();
    await listArrives();
    now.add([file("20.txt")]);
    await settle();
    expect(now.items.map((x) => x.status)).toEqual(["uploading", "uploading"]);
  });
});
