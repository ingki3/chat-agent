import { createElement as h, useLayoutEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileExtract, UploadedFile, ZipSkipped, ZipUploadResponse } from "@agentlee/shared";
import { ApiError, files, ZIP_SKIP_TEXT, zipRefusalText } from "../src/api.js";
import {
  AttachmentChips,
  chipName,
  precheck,
  uploadOf,
  useAttachments,
  ZIP_NOTE_NAMES,
  ZipNotes,
  type Attachment,
  type ZipNote,
} from "../src/chat/Attachments.js";
import { FileDropContext, FileDropLayer, useDropTarget } from "../src/chat/FileDrop.js";
import type { DropRegistry } from "../src/chat/file-drop.js";
import { drop, stage } from "./helpers/fake-page.js";

/**
 * Zips in the composer (#372 C7–C12): a zip dropped or picked is one chip while the server unpacks it ('ZIP 파일 ·
 * 압축 푸는 중' — never the zip's own name), then a chip for each file it took, in zip order, each watched like an
 * upload; what it left out is said below the chips. Its files are one upload (the zip's upload id, `<id>:<n>` on
 * each): a list read meanwhile does not make them twice, its ✕ cancels them all, a file's own ✕ only that file, and
 * while it is unpacked it holds as many places as the list already shows of it — one at least.
 *
 * The composer is the app's (`useAttachments`, the drop layer); the server is a fake whose answers the test gives in
 * the order it wants. Waits are on commits React signals (`helpers/fake-page.ts`).
 */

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
let listed: readonly UploadedFile[] = [];
/** What the next zip holds: the names the server gives its files, what it leaves out — or its refusal. */
let next: { names?: string[]; skipped?: ZipSkipped[]; refuse?: ApiError } = {};
/** The zips' answers not given yet, in order: back (201 or the refusal) or lost on the way. */
const zips: { back: () => void; lost: () => void; uploadId: string }[] = [];
/** The cancels' answers not given yet, in order. */
const cancels: (() => void)[] = [];
const calls = {
  zips: 0,
  posts: 0,
  extracts: [] as string[],
  cancels: [] as string[],
  removes: [] as string[],
};
const conversation = async () => "B";

/** What the composer holds after its last commit. */
const now: {
  items: Attachment[];
  ready: string[];
  notes: ZipNote[];
  add: (picked: Iterable<File>) => void;
  remove: (key: string) => void;
  sent: (ids: readonly string[]) => void;
  dismissNote: (key: string) => void;
} = {
  items: [],
  ready: [],
  notes: [],
  add: () => {},
  remove: () => {},
  sent: () => {},
  dismissNote: () => {},
};

function Composer({ existing }: { existing: readonly UploadedFile[] }) {
  // The conversation's composer, as the page gives it (#376 U3 review 2: its conversation is the one it counts).
  const a = useAttachments(conversation, existing, undefined, undefined, { conversationId: "B" });
  useDropTarget(({ files: picked, folders }) => a.add(picked, folders));
  useLayoutEffect(() => {
    now.items = a.items;
    now.ready = a.ready;
    now.notes = a.notes;
    now.add = a.add;
    now.remove = a.remove;
    now.sent = a.sent;
    now.dismissNote = a.dismissNote;
  });
  return null;
}

let page: ReturnType<typeof stage> | undefined;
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
    await page!.caughtUp();
    const state = JSON.stringify([
      now.items.map((x) => [x.status, x.file?.id ?? null, x.error]),
      now.ready,
      now.notes,
    ]);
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
/** `n` files sent before, on the server and in the list. */
const sentBefore = (n: number) => {
  stored = Array.from({ length: n }, (_, i) => row(`sent-${i + 1}`, `보낸-${i + 1}.txt`, `m${i + 1}`, null));
  listed = [...stored];
};
const chips = () => now.items.map((x) => [x.status, chipName(x)]);
const statuses = () => now.items.map((x) => x.status);
const html = () =>
  renderToStaticMarkup(
    h(
      "div",
      null,
      h(AttachmentChips, { items: now.items, onRemove: () => {} }),
      h(ZipNotes, { notes: now.notes, onDismiss: () => {} }),
    ),
  );

beforeEach(() => {
  stored = [];
  listed = [];
  next = {};
  zips.length = 0;
  cancels.length = 0;
  calls.zips = calls.posts = 0;
  calls.extracts = [];
  calls.cancels = [];
  calls.removes = [];
  vi.spyOn(files, "uploadZip").mockImplementation((_conversationId, _picked, uploadId) => {
    calls.zips++;
    const { names = [], skipped = [], refuse } = next;
    // Stored at once, all together (as the server does before it answers); the answer comes when the test says.
    const made = refuse
      ? []
      : names.map((name, k) => row(`${uploadId.slice(0, 4)}-${k + 1}`, name, null, `${uploadId}:${k}`));
    stored.push(...made);
    return new Promise<ZipUploadResponse>((resolve, reject) =>
      zips.push({
        uploadId,
        back: () => (refuse ? reject(refuse) : resolve({ files: made, skipped })),
        lost: () => reject(new Error("network")),
      }),
    );
  });
  vi.spyOn(files, "upload").mockImplementation(async (_conversationId, picked, uploadId) => {
    calls.posts++;
    const f = row(`file-${calls.posts}`, picked.name, null, uploadId);
    stored.push(f);
    return f;
  });
  vi.spyOn(files, "extract").mockImplementation(async (id) => {
    calls.extracts.push(id);
    return { status: "ok", code: null } as unknown as FileExtract;
  });
  // A cancel by upload id: the server lets all of that upload's files go once the test answers.
  vi.spyOn(files, "cancelUpload").mockImplementation((uploadId) => {
    calls.cancels.push(uploadId);
    return new Promise((resolve) =>
      cancels.push(() => {
        stored = stored.filter((f) => uploadOf(f.uploadId) !== uploadId);
        resolve(undefined);
      }),
    );
  });
  // A file's own ✕ (by file id): that file only.
  vi.spyOn(files, "remove").mockImplementation(async (id) => {
    calls.removes.push(id);
    stored = stored.filter((f) => f.id !== id);
    return undefined;
  });
});

afterEach(() => {
  page?.unmount();
  page = undefined;
  vi.restoreAllMocks();
});

describe("C7 — a zip is one chip while it is unpacked, then a chip for each of its files", () => {
  it("dropped: 'ZIP 파일 · 압축 푸는 중' (not its own name), then its files in zip order, each watched, all to send", async () => {
    open();
    await settle();
    next = { names: ["보고서.pdf", "표.xlsx", "메모.txt"] };
    expect(drop(page!.win, "비밀 자료.zip"), "default prevented").toBe(true);
    await settle();
    expect(chips()).toEqual([["uploading", "ZIP 파일"]]);
    expect(html()).toContain("ZIP 파일");
    expect(html()).toContain("압축 푸는 중");
    expect(html()).not.toContain("비밀 자료");
    zips[0]!.back();
    await settle();
    const ids = stored.map((f) => f.id);
    expect(chips()).toEqual([
      ["done", "보고서.pdf"],
      ["done", "표.xlsx"],
      ["done", "메모.txt"],
    ]);
    expect(now.items.map((x) => x.file!.id)).toEqual(ids);
    expect(now.ready).toEqual(ids);
    expect([...calls.extracts].sort()).toEqual([...ids].sort());
    expect(now.notes).toEqual([]);
    // Read again after it: the same three chips, never twice.
    await listArrives();
    expect(now.items.map((x) => x.file!.id)).toEqual(ids);
  });

  it("picked with 📎 among other files: the zip's chip becomes its files where it stood", async () => {
    open();
    await settle();
    next = { names: ["가.txt", "나.txt"] };
    now.add([file("앞.txt"), new File(["PK"], "묶음.zip"), file("뒤.txt")]);
    await settle();
    expect(chips()).toEqual([
      ["done", "앞.txt"],
      ["uploading", "ZIP 파일"],
      ["done", "뒤.txt"],
    ]);
    zips[0]!.back();
    await settle();
    expect(chips().map(([, name]) => name)).toEqual(["앞.txt", "가.txt", "나.txt", "뒤.txt"]);
  });

  it("the list back while it is unpacked, holding its files: still one chip, then its files once", async () => {
    open();
    await settle();
    next = { names: ["가.txt", "나.txt"] };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    await listArrives();
    expect(chips()).toEqual([["uploading", "ZIP 파일"]]);
    expect(now.ready).toEqual([]);
    zips[0]!.back();
    await settle();
    await listArrives();
    expect(chips()).toEqual([
      ["done", "가.txt"],
      ["done", "나.txt"],
    ]);
    expect(now.ready).toHaveLength(2);
  });

  it("its answer lost after the list showed its files: they come back as that list has them", async () => {
    open();
    await settle();
    next = { names: ["가.txt", "나.txt"] };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    await listArrives();
    zips[0]!.lost();
    await settle();
    expect(statuses().sort()).toEqual(["done", "done", "failed"]);
    expect(now.ready).toEqual(stored.map((f) => f.id));
  });
});

describe("C8 · C9 — what a zip left out, said below the chips", () => {
  const reasons: ZipSkipped[] = [
    { name: "d.exe", reason: "unsupported" },
    { name: "h.txt", reason: "empty" },
    { name: "i.pdf", reason: "mismatch" },
    { name: "j.zip", reason: "nested" },
    { name: "k.txt", reason: "too_large" },
  ];

  it("'n개를 받았어요. m개는 받지 않았어요.' and each by the server's name with its reason; closed with ✕; gone with a send", async () => {
    open();
    await settle();
    next = { names: ["a.pdf", "b.docx", "c.csv"], skipped: reasons };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    zips[0]!.back();
    await settle();
    expect(now.notes).toHaveLength(1);
    const text = html();
    expect(text).toContain("3개를 받았어요. 5개는 받지 않았어요.");
    expect(text).toContain("d.exe — 지원하지 않는 형식");
    expect(text).toContain("h.txt — 빈 파일");
    expect(text).toContain("i.pdf — 내용이 확장자와 다름");
    expect(text).toContain("j.zip — 압축 안의 압축은 풀지 않아요");
    expect(text).toContain("k.txt — 50MB 넘음");
    now.dismissNote(now.notes[0]!.key);
    await settle();
    expect(now.notes).toEqual([]);
    // Another one, then a send: what it left out was said for that message.
    next = { names: ["e.txt"], skipped: reasons.slice(0, 1) };
    now.add([new File(["PK"], "둘.zip")]);
    await settle();
    zips[1]!.back();
    await settle();
    expect(now.notes).toHaveLength(1);
    now.sent(now.ready);
    await settle();
    expect(now.notes).toEqual([]);
  });

  it("ten names at most, then how many more", () => {
    const skipped = Array.from({ length: ZIP_NOTE_NAMES + 2 }, (_, i): ZipSkipped => ({
      name: `${i + 1}.exe`,
      reason: "unsupported",
    }));
    const text = renderToStaticMarkup(
      h(ZipNotes, { notes: [{ key: "k", received: 1, skipped }], onDismiss: () => {} }),
    );
    expect(text.match(/data-testid="zip-skipped"/g)).toHaveLength(ZIP_NOTE_NAMES);
    expect(text).toContain("10.exe");
    expect(text).not.toContain("11.exe");
    expect(text).toContain("외 2개");
    expect(Object.keys(ZIP_SKIP_TEXT).sort()).toEqual([
      "empty",
      "mismatch",
      "nested",
      "too_large",
      "unsupported",
    ]);
  });

  it("nothing to take (zip_empty): a failed chip says so, and the note gives each entry's reason (C9)", async () => {
    open();
    await settle();
    next = { refuse: new ApiError(422, "zip_empty", { error: "zip_empty", skipped: reasons.slice(0, 2) }) };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    zips[0]!.back();
    await settle();
    expect(now.items.map((x) => [x.status, chipName(x), x.error])).toEqual([
      ["failed", "ZIP 파일", "zip에 받을 수 있는 파일이 없어요"],
    ]);
    const text = html();
    expect(text).toContain("2개는 받지 않았어요.");
    expect(text).toContain("d.exe — 지원하지 않는 형식");
    expect(text).toContain("h.txt — 빈 파일");
    // The failed chip's ✕ takes its note too.
    now.remove(now.items[0]!.key);
    await settle();
    expect(now.notes).toEqual([]);
  });

  it("each refusal of a whole zip has its words — every other problem of its structure one reason (C9, spec v3)", () => {
    const words: [string, string][] = [
      ["zip_path", "zip 안 파일 이름에 허용되지 않는 경로가 있어요"],
      ["zip_encrypted", "암호가 걸린 zip은 받을 수 없어요"],
      ["zip_unreadable", "열 수 없는 zip이에요. 손상됐거나 지원하지 않는 형식이에요."],
      ["zip_too_large", "너무 크거나 복잡한 zip이에요"],
      ["zip_empty", "zip에 받을 수 있는 파일이 없어요"],
      ["zip_timeout", "시간이 너무 걸려 zip을 풀지 못했어요"],
      ["file_type_mismatch", "파일 내용이 확장자와 달라요. 원래 형식 그대로 올려 주세요."],
    ];
    for (const [code, text] of words)
      expect(zipRefusalText(new ApiError(422, code, { error: code })), code).toBe(text);
    // A zip over 50 MB never leaves: refused on its chip before it is sent, as any file.
    const big = new File(["x"], "큰.zip");
    Object.defineProperty(big, "size", { value: 50 * 1024 * 1024 + 1 });
    expect(precheck(big, 0)).toBe("50MB를 넘어서 올릴 수 없어요.");
  });
});

describe("C10 — on screen, only names the server gave", () => {
  it("a known secret in a zip's name or its files' names: the chips and the note show what the server masked", async () => {
    // A synthetic value, made here (never a real key).
    const value = `sk-ant-SCREENSECRET${"7".repeat(16)}`;
    open();
    await settle();
    next = { names: ["키-[숨김].txt"], skipped: [{ name: "[숨김].exe", reason: "unsupported" }] };
    now.add([new File(["PK"], `${value}.zip`)]);
    await settle();
    expect(html()).not.toContain(value);
    zips[0]!.back();
    await settle();
    const text = html();
    expect(text).toContain("키-[숨김].txt");
    expect(text).toContain("[숨김].exe — 지원하지 않는 형식");
    expect(text).not.toContain(value);
    // Refused whole: the failed chip is still 'ZIP 파일'.
    next = { refuse: new ApiError(422, "zip_unreadable", { error: "zip_unreadable" }) };
    now.add([new File(["PK"], `${value}-2.zip`)]);
    await settle();
    zips[1]!.back();
    await settle();
    expect(html()).not.toContain("SCREENSECRET");
  });
});

describe("C11 — places", () => {
  it("being unpacked, a zip holds one place while the list shows none of it: 17 sent — two more files go, a third waits", async () => {
    sentBefore(17);
    open();
    await settle();
    next = { names: ["가.txt", "나.txt", "다.txt"] };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    now.add([file("1.txt"), file("2.txt"), file("3.txt")]);
    await settle();
    expect(statuses()).toEqual(["uploading", "done", "done", "failed"]);
  });

  it("…and as many as the list already shows of it: 17 sent and its 3 files listed — the next file is refused before it is sent", async () => {
    sentBefore(17);
    open();
    await settle();
    next = { names: ["가.txt", "나.txt", "다.txt"] };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    await listArrives();
    now.add([file("1.txt")]);
    await settle();
    expect(statuses()).toEqual(["uploading", "failed"]);
    expect(calls.posts, "uploads sent").toBe(0);
  });

  it("its files sent from another tab meanwhile (review 1): they count as places, and its late answer never offers them again", async () => {
    sentBefore(17);
    open();
    await settle();
    next = { names: ["가.txt", "나.txt", "다.txt"] };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    // Stored, then sent with a message in another tab, before this one heard back: the list shows them sent.
    stored = stored.map((f) => (f.uploadId?.includes(":") ? { ...f, messageId: "m-other" } : f));
    await listArrives();
    now.add([file("1.txt")]);
    await settle();
    expect(statuses()).toEqual(["uploading", "failed"]);
    expect(calls.posts, "uploads sent").toBe(0);
    zips[0]!.back();
    await settle();
    expect(statuses()).toEqual(["failed"]);
    expect(now.ready).toEqual([]);
    expect(calls.extracts).toEqual([]);
  });

  it("refused for room: the chip gives the places left and the files the zip holds (C11(a))", async () => {
    sentBefore(17);
    open();
    await settle();
    next = { refuse: new ApiError(409, "zip_no_room", { error: "zip_no_room", remaining: 3, entries: 4 }) };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    zips[0]!.back();
    await settle();
    expect(now.items.map((x) => [x.status, x.error])).toEqual([
      ["failed", "자리가 모자라요 — 남은 자리 3개, zip 안 파일 4개. 새 대화에서 이어서 해 주세요."],
    ]);
    // Without its numbers (an old answer): the words alone.
    expect(zipRefusalText(new ApiError(409, "zip_no_room", { error: "zip_no_room" }))).toBe(
      "자리가 모자라요. 새 대화에서 이어서 해 주세요.",
    );
  });
});

describe("C12 — taken back", () => {
  it("the zip's ✕ while it is unpacked: cancelled by its upload id; nothing comes back; its places free once cancelled", async () => {
    sentBefore(17);
    open();
    await settle();
    next = { names: ["가.txt", "나.txt", "다.txt"] };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    await listArrives();
    now.remove(now.items[0]!.key);
    await settle();
    expect(now.items).toEqual([]);
    expect(calls.cancels).toEqual([zips[0]!.uploadId]);
    expect(calls.removes).toEqual([]);
    // Its answer comes anyway (stored before the cancel): no chip. The cancel done: its three places are free.
    zips[0]!.back();
    await settle();
    expect(now.items).toEqual([]);
    cancels[0]!();
    await settle();
    now.add([file("1.txt"), file("2.txt"), file("3.txt")]);
    await settle();
    expect(statuses()).toEqual(["done", "done", "done"]);
    // Read again: nothing of it comes back.
    await listArrives();
    expect(now.items.map((x) => x.name)).toEqual(["1.txt", "2.txt", "3.txt"]);
  });

  it("one file's ✕ after it was unpacked: that file only, by its file id — the others stay, come back on a reload and go with the message", async () => {
    open();
    await settle();
    next = { names: ["가.txt", "나.txt", "다.txt"] };
    now.add([new File(["PK"], "묶음.zip")]);
    await settle();
    zips[0]!.back();
    await settle();
    const [first, second, third] = now.items.map((x) => x.file!.id);
    now.remove(now.items[1]!.key);
    await settle();
    expect(calls.removes).toEqual([second]);
    expect(calls.cancels).toEqual([]);
    await listArrives();
    expect(now.items.map((x) => x.file!.id)).toEqual([first, third]);
    expect(now.ready).toEqual([first, third]);
    // The page opened again (a reload, a switch back): the two come back, the one taken out does not.
    page!.unmount();
    open();
    await settle();
    expect(now.items.map((x) => x.file!.id).sort()).toEqual([first, third].sort());
    expect(now.ready.sort()).toEqual([first, third].sort());
  });

  it("an entry's upload id names its zip", () => {
    expect(uploadOf("0b0d6a4e-7a8e-4f1b-9a51-2f6d1f0d9c11:4")).toBe("0b0d6a4e-7a8e-4f1b-9a51-2f6d1f0d9c11");
    expect(uploadOf("0b0d6a4e-7a8e-4f1b-9a51-2f6d1f0d9c11")).toBe("0b0d6a4e-7a8e-4f1b-9a51-2f6d1f0d9c11");
    expect(uploadOf(null)).toBeUndefined();
  });
});
