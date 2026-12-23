import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  BIG_FILE_KINDS,
  FILE_ACCEPT,
  FILE_LIMITS,
  fileKindOf,
  fileLimitOf,
  isBigUpload,
  isZipName,
  type UploadedFile,
  type ZipSkipped,
} from "@agentlee/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  BIG_PROGRESS_TEXT,
  BIG_QUEUED_TEXT,
  BIG_WAITING_TEXT,
  errorText,
  FILE_SIZE_LIMITS,
  files as filesApi,
  overLimitText,
  TOO_MANY_FILES_TEXT,
  UNSUPPORTED_TYPE_TEXT,
  ZIP_SKIP_TEXT,
  zipRefusalText,
  zipSkippedOf,
} from "../api.js";
import { FileLists, kindName, placesTaken, progressOf, uploadOf, useBigUploads } from "./big-upload.js";

export { kindName };
import { watchExtract } from "./extract-watch.js";

/**
 * Composer attachments (#22, FR-4.1·4.6): files picked, dropped or pasted are checked here first — size, count
 * and type, so the user hears about it before anything is sent — then uploaded one by one to the conversation.
 * The server checks everything again; its answer replaces the chip's state.
 */
export type Attachment = {
  key: string;
  name: string;
  bytes: number;
  status: "uploading" | "done" | "failed";
  error?: string;
  /** The client's id for the upload (sent with it): cancelling by it works before the file's id is known. */
  uploadId?: string;
  file?: UploadedFile;
  /** The server could not read the file's text (#23): said at once, the file still goes with the message. */
  notice?: string;
  /** A dropped folder (#361): refused before anything is sent — no upload, no place taken, its name not shown. */
  folder?: true;
  /** A zip (#372): unpacked by the server — while it is, one chip; then a chip for each entry it took. */
  zip?: true;
  /** Audio or video over 50 MB (#376): sent in pieces by the account's `BigUploads`, its chip following it. */
  big?: true;
  /** Its progress: the share of the file the server holds (whole percent, never back). */
  progress?: number | undefined;
  /** Waiting for its turn, or for the connection after a break (else: sending). */
  phase?: "queued" | "waiting" | "sending" | undefined;
};

/** What a dropped folder's chip says (#361, #372 C15): a folder is not taken — a zip of it is. */
export const FOLDER_TEXT = "폴더는 받지 않아요. zip으로 묶어서 놓아 주세요.";

/** The entries of one zip left out (#372 C8), said below the chips until a send or until closed. */
export type ZipNote = { key: string; received: number; skipped: ZipSkipped[] };
/** Entries listed by name in a zip's note; the rest are counted ('외 k개'). */
export const ZIP_NOTE_NAMES = 10;

const sizeText = (n: number) =>
  n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`;

/** Why a file cannot be sent, before uploading it; undefined when it may go. */
export function precheck(file: File, taken: number): string | undefined {
  // The same words as the server's refusal (`file_type_unsupported`, #361 C14). A zip (#372) is unpacked by the server:
  // checked here as a file of its own — its entries are counted once it is open.
  if (!fileKindOf(file.name) && !isZipName(file.name)) return UNSUPPORTED_TYPE_TEXT;
  // The kind's limit (#376 Q1 A): audio and video 500 MB, every other file (a zip too) 50 MB.
  const limit = isZipName(file.name) ? FILE_LIMITS.bytes : fileLimitOf(fileKindOf(file.name));
  if (file.size > limit) return overLimitText(limit);
  if (file.size === 0) return "빈 파일이에요.";
  // Files the agent made in this conversation are among `taken` too (#340: the same words as the server's refusal).
  if (taken >= FILE_LIMITS.perConversation) return TOO_MANY_FILES_TEXT;
  return undefined;
}

let seq = 0;

/** The chip of a dropped folder (#361): failed from the start, so it neither uploads nor takes one of the places. */
export function folderChip(): Attachment {
  return { key: `a${++seq}`, name: "", bytes: 0, status: "failed", error: FOLDER_TEXT, folder: true };
}

/**
 * Uploads this browser session has cancelled or removed, by upload id (review #102 5·6차), shared by every composer:
 * known from the moment the upload starts, so a composer that mounts later (the new chat's conversation page) never
 * brings one back — whatever order the upload, the cancel and its list read finish in — and a send never carries
 * one. The server refuses them too (FileStore.refs).
 */
const discarded = new Set<string>();

export { uploadOf };

/**
 * The files a list shows as sent — from here or from another tab. A file that finished arriving after that list was
 * read is never offered to be sent again when the list says it went: a zip's late answer (#372 review 1) and a big
 * upload that finished while its composer was away (#376 review 1) alike.
 */
export const sentIn = (list: readonly UploadedFile[]): ReadonlySet<string> =>
  new Set(list.flatMap((f) => (f.messageId !== null ? [f.id] : [])));

/**
 * Whether this session discarded the file: by its own key (its upload id; files from before upload ids: the file id),
 * or by its upload's — a zip taken out with every entry (#372). A zip's entry taken out alone is discarded by its own
 * upload id (`<zip>:<n>`), so its siblings stay.
 */
const isDiscarded = (f: UploadedFile) =>
  discarded.has(f.uploadId ?? f.id) || (f.uploadId !== null && discarded.has(uploadOf(f.uploadId)!));

/**
 * A composer's uploads under way, by upload id (#361 reviews 2·3), each with its files as the latest list of the
 * conversation shows them — none when that list does not hold them unsent (not stored yet, deleted, or sent
 * meanwhile); a zip's entries are its files (#372). The server stores files before it answers their upload, so a list
 * read meanwhile can hold them: they are the upload's own chip, never restored as more. Should the upload's answer be
 * lost, they come back only as the latest list has them.
 */
export type UnderWay = Map<string, UploadedFile[]>;

/**
 * Chips for the conversation's unsent files this composer has not shown yet (uploaded before a reload or on
 * another device): marked as shown in `seen`, handed to `register` (the composer's list), and only then each
 * watched until its extraction is final (`watch`) — so a file the server cannot read says so after a reload too
 * (review #120). A file of an upload under way here (`underWay`) is that upload's chip: noted, not restored — and
 * every upload under way takes its file as this list has it (none, when it is not here unsent).
 */
export function restoreChips(
  existing: readonly UploadedFile[],
  seen: Set<string>,
  register: (chips: Attachment[]) => void,
  watch: (key: string, fileId: string) => void,
  /** #308: files of a message on its way (not attached yet on the server) — never offered to be sent again. */
  held: ReadonlySet<string> = new Set(),
  underWay?: UnderWay,
): Attachment[] {
  const back: UploadedFile[] = [];
  if (underWay) for (const uploadId of underWay.keys()) underWay.set(uploadId, []);
  for (const f of existing) {
    if (f.messageId !== null || seen.has(f.id) || held.has(f.id)) continue;
    // Noted for its upload even when its chip was taken out: its cancel frees the places they hold (review 3).
    const upload = uploadOf(f.uploadId);
    if (upload !== undefined && underWay?.has(upload)) underWay.get(upload)!.push(f);
    else if (!isDiscarded(f)) back.push(f);
  }
  const out = back.map((f): Attachment => ({
    key: `a${++seq}`,
    name: f.name,
    bytes: f.bytes,
    status: "done",
    file: f,
  }));
  if (!out.length) return out;
  for (const a of out) seen.add(a.file!.id);
  register(out);
  for (const a of out) watch(a.key, a.file!.id);
  return out;
}

/** No list (yet): the same empty one every time. */
const NO_LIST: readonly UploadedFile[] = [];

/**
 * `conversation()`: the conversation to upload to (the new-chat screen makes one on the first file);
 * `known`: the conversation's files on the server (sent ones count towards the 20 too) — undefined while they are not
 * read yet (#376 review 3: never taken for an empty list — files picked meanwhile are counted on a read of their own,
 * big ones in the account's uploads from the pick: `add`, review 4). Unsent ones — uploaded before a reload or on
 * another device — come back as chips, so they can be sent or removed (review #102).
 */
export function useAttachments(
  /** `signal`: the caller no longer waits (#376 U3 — a new chat's decision is cut once nothing waits for it). */
  conversation: (signal?: AbortSignal) => Promise<string>,
  known: readonly UploadedFile[] | undefined,
  /** #308: the files of messages on their way (`Outbox.heldFiles`). */
  held?: () => ReadonlySet<string>,
  /** #308: chips the new chat hands over when it moves to its conversation (its uploaded, unsent files). */
  initial?: readonly Attachment[],
  /**
   * Big uploads (#376): `conversationId` — this composer's conversation when known (its big uploads come back here as
   * chips when it mounts again, Q5 A); `fromNewChat` — the new-chat screen's (its next screen picks them up again).
   */
  opts: {
    conversationId?: string | undefined;
    fromNewChat?: boolean;
    /**
     * The new chat's conversation still to be decided (#376 review 4): files picked meanwhile wait for `conversation`
     * — its decision, the one every file of the new chat waits for, big or not (#376 U3 review 2) — then are counted
     * on a fresh read of the list there. Decided: the list given counts, as for any conversation.
     */
    undecided?: (() => boolean) | undefined;
  } = {},
) {
  const qc = useQueryClient();
  const big = useBigUploads();
  const { conversationId, fromNewChat = false, undecided } = opts;
  const undecidedRef = useRef(undecided);
  useEffect(() => {
    undecidedRef.current = undecided;
  }, [undecided]);
  // What a conversation holds is the account's list's (#376 U3 I3-4) — what was stored, removed, cancelled or sent,
  // from any screen — never a copy kept here. Outside an account (a screen alone) this composer's own lists, over the
  // list it is given.
  const [ownLists] = useState(() => new FileLists({ read: (c, signal) => filesApi.list(c, signal) }));
  const lists = big?.lists ?? ownLists;
  const version = useSyncExternalStore(lists.subscribe, lists.version);
  /**
   * The conversation whose files this composer shows, counts and sends: the one it is given, only (#376 U3 review 2 —
   * never one its files went to before: a new chat turned to its own conversation counts and sends there alone).
   */
  const listId = conversationId;
  /** The conversation's list as it is now: the one given (undefined: not read yet), as the account has it since. */
  const view = useMemo(
    () => (known === undefined || listId === undefined ? known : (lists.view(listId, known) ?? known)),
    // `version`: the lists changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lists, listId, known, version],
  );
  const existing = view ?? NO_LIST;
  const [items, setItems] = useState<Attachment[]>(() => [...(initial ?? [])]);
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  /** Server files this composer has shown or removed: never brought back again (a removed or sent one). */
  const seen = useRef(new Set<string>((initial ?? []).flatMap((a) => (a.file ? [a.file.id] : []))));
  /**
   * Chips waiting for where they go, by the pick they came with: that pick's wait ends once none of them is left. Each
   * has its upload id from the pick — under way in its conversation from then when that is known (#376 U3 ⑬).
   */
  const waits = useRef(
    new Map<string, { keys: Set<string>; cut: AbortController; ids: Map<string, string> }>(),
  );
  /** Chips removed while their upload was still under way, with their cancel request (true: cancelled). */
  const cancelled = useRef(new Map<string, Promise<boolean>>());
  /** Zips' entries left out (#372 C8), below the chips. */
  const [notes, setNotes] = useState<ZipNote[]>([]);
  const patch = (key: string, p: Partial<Attachment>) =>
    setItems((xs) => xs.map((x) => (x.key === key ? { ...x, ...p } : x)));
  const dropChip = (key: string) => {
    itemsRef.current = itemsRef.current.filter((x) => x.key !== key);
    setItems((xs) => xs.filter((x) => x.key !== key));
  };
  /** False once the composer is gone: its watches stop. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /**
   * A file the server cannot read (password, distribution-only HWP, damaged …) is said on its chip — watched until
   * its extraction is final, for new uploads and for chips restored after a reload (review #120).
   */
  const watch = useCallback((key: string, fileId: string) => {
    void watchExtract(() => filesApi.extract(fileId), {
      stopped: () => !alive.current || !itemsRef.current.some((x) => x.key === key),
    }).then((notice) => {
      if (notice && alive.current) patch(key, { notice });
    });
  }, []);
  const heldRef = useRef(held);
  useEffect(() => {
    heldRef.current = held;
  }, [held]);
  // Chips handed over by the new chat: their extraction is looked at here too (a notice may come after the move).
  const [handed] = useState(() => [...(initial ?? [])]);
  useEffect(() => {
    for (const a of handed) if (a.file) watch(a.key, a.file.id);
  }, [handed, watch]);
  /** This composer's uploads under way (#361 review 2): their files are those chips, whatever a list says first. */
  const underWay = useRef<UnderWay>(new Map());
  /** The conversation each chip's upload went to, once known (by chip key). */
  const uploadTo = useRef(new Map<string, string>());
  const register = useCallback((restored: Attachment[]) => {
    itemsRef.current = [...restored, ...itemsRef.current];
    setItems((xs) => [...restored, ...xs]);
  }, []);
  /** The latest list whose chips are in (restored, and the ones it shows sent taken out). */
  const latest = useRef(existing);
  /** …its conversation. */
  const latestId = useRef(listId);
  /** A file as the newest list of its conversation has it (undefined: removed, or its upload cancelled). */
  const nowOf = useCallback(
    (f: UploadedFile) => lists.now(f, f.conversationId === latestId.current ? latest.current : undefined),
    [lists],
  );
  useEffect(() => {
    if (view === undefined) return;
    latest.current = view;
    latestId.current = listId;
    restoreChips(view, seen.current, register, watch, heldRef.current?.(), underWay.current);
    // A finished file the list now shows as sent — from another tab — is never offered to be sent again (#376 review
    // 2, the zip's rule): its chip goes, whichever way it came (restored from a list, added here, brought back from the
    // account's uploads), matched by its file and by its upload — and a new chat no longer goes on for it.
    const sent = sentIn(view);
    const sentUploads = new Set(
      view.flatMap((f) => (f.messageId !== null && f.uploadId ? [f.uploadId] : [])),
    );
    const went = itemsRef.current.filter(
      (x) =>
        x.status === "done" &&
        x.file !== undefined &&
        (sent.has(x.file.id) || (x.file.uploadId !== null && sentUploads.has(x.file.uploadId))),
    );
    if (!went.length) return;
    const keys = new Set(went.map((x) => x.key));
    itemsRef.current = itemsRef.current.filter((x) => !keys.has(x.key));
    setItems((xs) => xs.filter((x) => !keys.has(x.key)));
    for (const x of went) {
      const own = x.uploadId ?? uploadOf(x.file?.uploadId);
      if (own) big?.discard(own);
    }
  }, [big, view, listId, register, watch]);

  /**
   * Files go in: their places counted on `list` — the conversation's files as last read (undefined: not known — only
   * big ones come so: the account's uploads count their places right before their start, #376 review 3) — as the
   * account's list of `cid` has them now, when it is known. `ids`: their upload ids from the pick (files that waited).
   */
  const addNow = useCallback(
    (
      picked: readonly File[],
      folders: number,
      list: readonly UploadedFile[] | undefined,
      cid?: string,
      ids?: readonly (string | undefined)[],
      /** The pick's upload ids in the order picked, its conversation not known yet (#376 U3 review 3). */
      pick?: readonly string[],
    ) => {
      const at = (cid !== undefined && list !== undefined ? lists.view(cid, list) : list) ?? NO_LIST;
      // The places rule (#376 U3 I3-3, the account's too): the list's files by id, then each upload under way with no
      // file there yet — in their order: the account's there picked before it (any composer's, big ones too), this
      // composer's own not after it, and the ones of this pick before it. A chip whose file is no longer in the list
      // (removed elsewhere) holds nothing; a failed one nothing.
      const mine = itemsRef.current.flatMap((x) =>
        x.status === "uploading" && x.uploadId ? [x.uploadId] : [],
      );
      const accepted: string[] = [];
      const next: { a: Attachment; file: File }[] = [];
      for (const [k, file] of picked.entries()) {
        const uploadId = ids?.[k] ?? crypto.randomUUID();
        const order = big?.order(uploadId);
        const taken = placesTaken({
          list: at,
          underWay: [
            ...(big && cid !== undefined
              ? big.underWay(cid, order === undefined ? undefined : uploadId)
              : []),
            ...mine.filter((u) => u !== uploadId && !(order !== undefined && (big?.order(u) ?? 0) > order)),
            ...accepted,
          ],
        });
        // Its places not counted here (`list` unknown: a big one — the account's uploads count them at its start).
        const error = precheck(file, list === undefined ? 0 : taken);
        const a: Attachment = {
          key: `a${++seq}`,
          name: file.name,
          bytes: file.size,
          status: error ? "failed" : "uploading",
          ...(error ? { error } : { uploadId }),
          ...(isZipName(file.name) ? { zip: true as const } : {}),
          ...(!error && big && isBigUpload(file.name, file.size)
            ? { big: true as const, phase: "queued" as const, progress: 0 }
            : {}),
        };
        if (error) big?.delist(uploadId);
        else {
          accepted.push(uploadId);
          // Under way there from the pick, its conversation known (#376 U3 ⑬): every count after it has it.
          if (cid !== undefined && !a.big) big?.enlist(uploadId, cid);
        }
        next.push({ a, file });
      }
      // Folders dropped with them (#361): a refused chip each, after the files.
      const refused = Array.from({ length: folders }, folderChip);
      const added = [...next.map((n) => n.a), ...refused];
      // Known at once (not only once drawn): a big upload's news, which may come first, finds its chip (#376).
      itemsRef.current = [...itemsRef.current, ...added];
      setItems((xs) => [...xs, ...added]);
      for (const { a, file } of next) {
        if (a.status === "failed") continue;
        const uploadId = a.uploadId!;
        underWay.current.set(uploadId, []);
        // Audio or video over 50 MB (#376): the account's uploads send it in pieces; its chip follows them (below).
        if (a.big && big) {
          big.add({ uploadId, file, conversation, fromNewChat, ...(pick ? { pick } : {}) });
          continue;
        }
        void (async () => {
          try {
            const id = await conversation();
            uploadTo.current.set(a.key, id);
            // Cancelled while the conversation was being made: never sent at all (review #102 7차).
            if (discarded.has(uploadId)) {
              underWay.current.delete(uploadId);
              cancelled.current.delete(a.key);
              big?.delist(uploadId);
              return;
            }
            // Under way there (#376 U3 I3-3): every composer's places count it until it is stored, failed or cancelled.
            big?.enlist(uploadId, id);
            // Its answer names the files as the server does while it is under way (#376 U3 review 5: numbered).
            const from = lists.tick();
            if (a.zip) {
              const got = await filesApi.uploadZip(id, file, uploadId);
              for (const f of got.files) seen.current.add(f.id);
              underWay.current.delete(uploadId);
              const cancel = cancelled.current.get(a.key);
              if (cancel) {
                cancelled.current.delete(a.key);
                // Its cancel refused: stored after all — its files are there, counted (#376 U3).
                if (!(await cancel)) lists.saved(got.files, from);
                big?.delist(uploadId);
                void qc.invalidateQueries({ queryKey: ["files", id] });
                return;
              }
              big?.delist(uploadId);
              // Cancelled on the server (its answer late — from any screen, #376 U3): never taken, its chip goes.
              if (lists.isCancelled(uploadId)) return dropChip(a.key);
              lists.saved(got.files, from);
              void qc.invalidateQueries({ queryKey: ["files", id] });
              // Its entries take the zip's chip's place, in zip order, each watched like an upload — each as the newest
              // list has it: none removed since (one taken out in another composer, #376 U3), none it shows as sent
              // already (from another tab, say: review 1) — never offered to be sent again.
              const entries = got.files
                .flatMap((f) => {
                  const now = nowOf(f);
                  return now && now.messageId === null ? [now] : [];
                })
                .map((f): Attachment => ({
                  key: `a${++seq}`,
                  name: f.name,
                  bytes: f.bytes,
                  status: "done",
                  file: f,
                }));
              itemsRef.current = itemsRef.current.flatMap((x) => (x.key === a.key ? entries : [x]));
              setItems((xs) => xs.flatMap((x) => (x.key === a.key ? entries : [x])));
              for (const c of entries) watch(c.key, c.file!.id);
              if (got.skipped.length && alive.current)
                setNotes((ns) => [...ns, { key: a.key, received: got.files.length, skipped: got.skipped }]);
              return;
            }
            const uploaded = await filesApi.upload(id, file, uploadId);
            seen.current.add(uploaded.id);
            underWay.current.delete(uploadId);
            // Removed while it was uploading: the server was told at once, by upload id (review #102 6차) — it
            // discards the upload, or deletes it if it was already stored. The list is fetched again once the
            // cancel is done.
            const cancel = cancelled.current.get(a.key);
            if (cancel) {
              cancelled.current.delete(a.key);
              // Cancelled: its place is free at once (review 3 — the account's lists have it out). Its cancel refused:
              // stored after all — it is there, counted (#376 U3).
              if (!(await cancel)) lists.saved([uploaded], from);
              big?.delist(uploadId);
              void qc.invalidateQueries({ queryKey: ["files", id] });
              return;
            }
            big?.delist(uploadId);
            // Cancelled on the server (its answer late — from any screen, #376 U3): never taken, its chip goes.
            if (lists.isCancelled(uploadId)) return dropChip(a.key);
            lists.saved([uploaded], from);
            // The conversation's list is fetched again: if this composer is gone meanwhile (the new chat moved to
            // its conversation while this upload ran), the composer there shows the file as an unsent chip
            // (review #102 4차). This one has it in `seen` and does not add it twice.
            void qc.invalidateQueries({ queryKey: ["files", id] });
            // As the newest list has it (#376 U3): named as the server names it now (it masks known secrets in file
            // names); removed or sent there already (another tab — its list came before this answer): no chip.
            const now = nowOf(uploaded);
            if (!now || now.messageId !== null) return dropChip(a.key);
            patch(a.key, { status: "done", file: now, name: now.name });
            watch(a.key, now.id);
          } catch (e) {
            const listed = underWay.current.get(uploadId) ?? [];
            underWay.current.delete(uploadId);
            big?.delist(uploadId);
            // Cancelled (the server answers `upload_cancelled`) or failed after the chip went: nothing to show.
            if (cancelled.current.delete(a.key)) return;
            patch(a.key, { status: "failed", error: a.zip ? zipRefusalText(e) : errorText(e) });
            // A zip with nothing to take says why for each entry (#372 C9).
            const skipped = a.zip ? zipSkippedOf(e) : [];
            if (skipped.length && alive.current)
              setNotes((ns) => [...ns, { key: a.key, received: 0, skipped }]);
            // Stored all the same — the latest list holds them unsent, the answer was lost on the way: they come back
            // as that list has them (never from an older one: deleted or sent meanwhile, they stay away — review 3).
            if (listed.length && alive.current)
              restoreChips(listed, seen.current, register, watch, heldRef.current?.());
          }
        })();
      }
    },
    [big, conversation, fromNewChat, lists, nowOf, qc, register, watch],
  );
  /**
   * Picked files. Each takes its turn at the pick, in the order picked, big or not (#376 U3 review 2): under way in its
   * conversation from then when that is known, counted there once it is otherwise. Their places counted on the list
   * given — unless it is not known for sure (#376 review 4): not read yet, or the new chat's conversation still to be
   * decided (`undecided`). Then big ones go to the account's uploads at once — they hold them from the pick (another
   * screen and back, the page asking before it is left) and count their places right before their start — and the
   * others wait for `conversation` (the same decision, the same run as every file of the new chat: #376 U3 review 2)
   * and a fresh read of its list, shown as waiting chips, their places counted on it: whether this composer is still
   * there or not, as an upload goes on (leaving the page meanwhile, the browser does not ask — only a big upload under
   * way makes it ask, #376 U3 I3-5).
   */
  const add = useCallback(
    (picked: Iterable<File>, folders = 0) => {
      const files = [...picked];
      // Only files that can go at all ask where they go (#376 U3 I3-2: a type, a size or an empty file refused here
      // decides nothing — refused at once, as ever).
      const goes = files.map((f) => precheck(f, 0) === undefined);
      const decided = !undecidedRef.current?.();
      const ids = files.map((_, k) => (goes[k] ? crypto.randomUUID() : undefined));
      for (const id of ids) if (id !== undefined) big?.enlist(id, decided ? listId : undefined);
      if (decided && (view !== undefined || !goes.some(Boolean)))
        return addNow(files, folders, existing, listId, ids);
      const pickedOf = (ks: number[]) => ks.map((k) => files[k]!);
      const all = files.map((_, k) => k);
      const bigs = big ? all.filter((k) => goes[k] && isBigUpload(files[k]!.name, files[k]!.size)) : [];
      const later = all.filter((k) => goes[k] && !bigs.includes(k));
      const refusedNow = all.filter((k) => !goes[k]);
      // The pick's uploads, in the order picked: where it goes known — by whichever of it hears first — all of them are
      // under way there at once, before any of them is counted (#376 U3 review 3).
      const pick = ids.flatMap((id) => (id === undefined ? [] : [id]));
      // Big ones go to the account's uploads at once — each waits for where it goes itself (its ✕ ends that wait).
      if (bigs.length)
        addNow(
          pickedOf(bigs),
          0,
          undefined,
          undefined,
          bigs.map((k) => ids[k]),
          pick,
        );
      if (refusedNow.length || folders) addNow(pickedOf(refusedNow), folders, NO_LIST);
      if (!later.length) return;
      const placeholders = later.map((k): Attachment => ({
        key: `a${++seq}`,
        name: files[k]!.name,
        bytes: files[k]!.size,
        status: "uploading",
      }));
      itemsRef.current = [...itemsRef.current, ...placeholders];
      setItems((xs) => [...xs, ...placeholders]);
      // Their wait — no leaving-the-page question for it (#376 U3 I3-5): ✕ on the last of them ends it.
      const cut = new AbortController();
      const waiting = new Map(placeholders.map((a, i) => [a.key, ids[later[i]!]!]));
      const group = { keys: new Set(placeholders.map((a) => a.key)), cut, ids: waiting };
      for (const a of placeholders) waits.current.set(a.key, group);
      // A read of the list there started after this pick is fresh enough: the one its decision was made on (the new
      // chat's), or another — else it is read now.
      const picking = lists.tick();
      void (async () => {
        const cid = await conversation(cut.signal);
        big?.settle(pick, cid);
        const list = big
          ? (lists.since(cid, picking) ?? (await lists.read(cid, undefined, (c) => filesApi.list(c))))
          : await filesApi.list(cid);
        return { list, cid };
      })()
        .then(
          ({ list, cid }) => {
            const keys = new Set(placeholders.map((a) => a.key));
            // Taken out meanwhile (✕): never sent.
            const still = placeholders.flatMap((a, i) =>
              itemsRef.current.some((x) => x.key === a.key)
                ? [{ file: files[later[i]!]!, id: waiting.get(a.key)! }]
                : [],
            );
            itemsRef.current = itemsRef.current.filter((x) => !keys.has(x.key));
            setItems((xs) => xs.filter((x) => !keys.has(x.key)));
            if (still.length)
              addNow(
                still.map((x) => x.file),
                0,
                list,
                cid,
                still.map((x) => x.id),
              );
          },
          (e: unknown) => {
            for (const id of waiting.values()) big?.delist(id);
            if (cut.signal.aborted) return;
            for (const a of placeholders) patch(a.key, { status: "failed", error: errorText(e) });
          },
        )
        .finally(() => {
          for (const a of placeholders) waits.current.delete(a.key);
        });
    },
    [addNow, big, conversation, listId, existing, lists, view],
  );

  // Big uploads (#376): their chips follow the account's uploads — the ones added here, and (Q5 A) this conversation's
  // under way or finished while this composer was not mounted. A finished one becomes a chip like an upload's (its file
  // seen, its extraction watched); a failed one a failed chip; either is then taken off the account's list.
  /** Chips the account's uploads brought in, by the conversation their upload belongs to. */
  const broughtIn = useRef(new Map<string, string>());
  /** The conversation this composer showed so far. */
  const shownHere = useRef(conversationId);
  useEffect(() => {
    // A conversation this composer no longer shows (a new chat that does not go on with it, #376 review 2): the chips
    // brought in for it, and its files restored from its list, go from here — its uploads go on, and that
    // conversation's composer shows them all.
    const was = shownHere.current;
    shownHere.current = conversationId;
    const keys = new Set([...broughtIn.current].filter(([, c]) => c !== conversationId).map(([k]) => k));
    if (was !== undefined && was !== conversationId) {
      // …and the chips of uploads that went there, under way too (#376 review 4: a file picked while the first send
      // was checked) — never a file of that conversation sent from here.
      const there = new Set(
        (big?.list() ?? []).flatMap((e) => (e.conversationId === was ? [e.uploadId] : [])),
      );
      for (const x of itemsRef.current)
        if (
          (x.status === "done" && x.file?.conversationId === was) ||
          uploadTo.current.get(x.key) === was ||
          (x.uploadId !== undefined && there.has(x.uploadId))
        )
          keys.add(x.key);
    }
    if (keys.size) {
      for (const k of keys) broughtIn.current.delete(k);
      itemsRef.current = itemsRef.current.filter((x) => !keys.has(x.key));
      setItems((xs) => xs.filter((x) => !keys.has(x.key)));
    }
    if (!big) return;
    const sync = () => {
      if (!alive.current) return;
      for (const e of big.list()) {
        let chip = itemsRef.current.find((x) => x.uploadId === e.uploadId || x.file?.uploadId === e.uploadId);
        // Brought in: this conversation's — or, on a new-chat screen, the new chat's still waiting to know where it
        // goes (#376 U3 I3-1: a screen back before it was decided shows it at once).
        const ours =
          (conversationId !== undefined && e.conversationId === conversationId) ||
          (fromNewChat && e.fromNewChat && e.conversationId === undefined);
        if (!chip && (!ours || discarded.has(e.uploadId))) continue;
        // Taken first: the news its taking sends finds it gone (and so does any composer after this one).
        if ((e.state === "done" || e.state === "failed") && !big.take(e.uploadId)) continue;
        if (e.state === "done" && e.file) {
          seen.current.add(e.file.id);
          underWay.current.delete(e.uploadId);
          void qc.invalidateQueries({ queryKey: ["files", e.file.conversationId] });
          // As the newest list has it (#376 U3: its name masked since). Sent meanwhile from another tab, as that list
          // shows (#376 review 1) — or as its finish said, asked again after a lost answer (U2) — or removed: never
          // offered again — no chip.
          const file = nowOf(e.file);
          if (!file || file.messageId !== null) {
            big.discard(e.uploadId);
            if (chip) {
              const gone = chip.key;
              itemsRef.current = itemsRef.current.filter((x) => x.key !== gone);
              setItems((xs) => xs.filter((x) => x.key !== gone));
            }
            continue;
          }
          const done = {
            status: "done" as const,
            file,
            name: file.name,
            bytes: file.bytes,
            uploadId: e.uploadId,
            big: true as const,
            phase: undefined,
            progress: undefined,
          };
          if (!chip) {
            const added: Attachment = { key: `a${++seq}`, ...done };
            itemsRef.current = [...itemsRef.current, added];
            setItems((xs) => [...xs, added]);
            if (e.conversationId !== undefined) broughtIn.current.set(added.key, e.conversationId);
            watch(added.key, file.id);
          } else if (chip.file?.id !== file.id) {
            patch(chip.key, done);
            watch(chip.key, file.id);
          }
          continue;
        }
        if (!chip) {
          chip = {
            key: `a${++seq}`,
            name: e.name,
            bytes: e.bytes,
            status: "uploading",
            uploadId: e.uploadId,
            big: true,
          };
          underWay.current.set(e.uploadId, []);
          const added = chip;
          itemsRef.current = [...itemsRef.current, added];
          setItems((xs) => [...xs, added]);
          if (e.conversationId !== undefined) broughtIn.current.set(added.key, e.conversationId);
        }
        if (e.state === "failed") {
          underWay.current.delete(e.uploadId);
          patch(chip.key, { status: "failed", error: e.error ?? "", phase: undefined });
        } else {
          const progress = progressOf(e.received, e.bytes);
          const phase = e.waiting ? "waiting" : e.state === "queued" ? "queued" : "sending";
          if (chip.progress !== progress || chip.phase !== phase) patch(chip.key, { progress, phase });
        }
      }
    };
    sync();
    return big.subscribe(sync);
  }, [big, conversationId, fromNewChat, nowOf, qc, watch]);

  const remove = useCallback(
    (key: string) => {
      const a = itemsRef.current.find((x) => x.key === key);
      setItems((xs) => xs.filter((x) => x.key !== key));
      setNotes((ns) => ns.filter((n) => n.key !== key));
      // A chip waiting for where it goes: the last of its pick gone, that wait ends (#376 U3 I3-2).
      const wait = waits.current.get(key);
      if (wait) {
        waits.current.delete(key);
        wait.keys.delete(key);
        const id = wait.ids.get(key);
        if (id !== undefined) big?.delist(id);
        if (!wait.keys.size) wait.cut.abort();
      }
      if (!a || a.status === "failed") return;
      // A big upload (#376): under way — nothing more of it is sent, the server's cancel below ends it there; finished —
      // its file is no longer an unsent attachment (a new chat no longer goes on with its conversation for it).
      const own = a.uploadId ?? uploadOf(a.file?.uploadId);
      if (own && a.status === "uploading") big?.cancel(own);
      else if (own) big?.discard(own);
      // Its cancel says the account that started it (another session's is refused — #308). A file restored from a list:
      // by its kind and size, never by its name (the server's, masked — #376 U3).
      const bigOne =
        a.big === true ||
        (a.file !== undefined && BIG_FILE_KINDS.has(a.file.kind) && a.file.bytes > FILE_LIMITS.bytes);
      // Cancelled on the server by upload id, whether the upload is under way, stored or not yet arrived (review #102
      // 6차) — a zip with all its entries (#372); a file from before upload ids, and one entry of a zip taken out alone,
      // by its file id. A failed cancel just leaves the file in the conversation (it comes back as a chip on the next
      // visit). A removed file frees its place in the 20 once the server has cancelled it (review 2).
      const entry = a.file?.uploadId?.includes(":") === true;
      const uploadId = entry ? undefined : (a.uploadId ?? a.file?.uploadId ?? undefined);
      const fileId = a.file?.id;
      const key2 = entry ? a.file!.uploadId! : (uploadId ?? fileId);
      if (!key2) return;
      discarded.add(key2);
      // A big upload's chip (#376) has no request of its own here to wait for its cancel: the upload id is done with.
      const done = () => {
        if (a.big && uploadId) underWay.current.delete(uploadId);
      };
      const request = (
        uploadId
          ? filesApi.cancelUpload(uploadId, bigOne ? big?.account : undefined)
          : filesApi.remove(fileId!)
      ).then(
        () => {
          // Their places are free at once (review 3) — the account's lists know (#376 U3): its upload cancelled (none
          // of its files there, its late answer never taken, whichever screen it reaches), its file removed — out of
          // every list, also one read before; out of what is under way.
          if (uploadId) {
            lists.cancel(uploadId);
            big?.delist(uploadId);
          }
          if (a.file) lists.removed([a.file]);
          done();
          return true;
        },
        () => {
          done();
          return false;
        },
      );
      if (a.status === "uploading" && !a.big) cancelled.current.set(key, request);
    },
    [big, lists],
  );
  /** Closes a zip's note (#372). */
  const dismissNote = useCallback((key: string) => setNotes((ns) => ns.filter((n) => n.key !== key)), []);

  /**
   * After a send: drops the chips of the files that went with it — only those (review #102 3차: files added while
   * the send was under way stay as unsent chips).
   */
  const sent = useCallback(
    (ids: readonly string[]) => {
      const went = new Set(ids);
      setItems((xs) => xs.filter((x) => !(x.file && went.has(x.file.id))));
      // What a zip left out was said for this message.
      setNotes([]);
      // Something went to it: a new chat no longer picks this conversation up (#376). The new-chat screen's own send
      // says so once it is in its conversation (`NewChatPage`) — not here, before the screen has confirmed where it
      // goes (review 2: its read right before the use must still find this new chat's uploads).
      if (conversationId !== undefined && !fromNewChat) big?.forgetNewChat(conversationId);
    },
    [big, conversationId, fromNewChat],
  );
  /**
   * #308: chips of a send the server refused come back (before the ones added since; named as the server names
   * them); a file already shown is not added twice.
   */
  const restore = useCallback(
    (back: readonly Attachment[]) => {
      const have = new Set(itemsRef.current.flatMap((x) => (x.file ? [x.file.id] : [])));
      const add = back.filter((a) => a.file && !have.has(a.file.id));
      if (!add.length) return;
      for (const a of add) seen.current.add(a.file!.id);
      itemsRef.current = [...add, ...itemsRef.current];
      setItems((xs) => [...add, ...xs]);
      // Its extraction may have ended while it was away (in the message): looked at again, as for restored chips.
      for (const a of add) watch(a.key, a.file!.id);
    },
    [watch],
  );
  /**
   * After a send was refused for its files (`invalid_attachment`): the server's list decides — chips whose file is
   * gone or already sent are dropped, so the next send goes through (review #102 5차).
   */
  const reconcile = useCallback(async () => {
    const id = await conversation();
    // The account's read (#376 U3 I3-4): numbered with every other — an older one never lands after it.
    const list = big
      ? await lists.read(id, undefined, (c) => filesApi.list(c))
      : (lists.view(id, await filesApi.list(id)) ?? []);
    if (!big) void qc.invalidateQueries({ queryKey: ["files", id] });
    const unsent = new Set(list.flatMap((f) => (f.messageId === null ? [f.id] : [])));
    setItems((xs) => xs.filter((x) => !x.file || unsent.has(x.file.id)));
  }, [big, conversation, lists, qc]);
  /**
   * The chips as shown (#376 U3): a file's name is the account's for its id (`nameFor`) — the newest the server gave it,
   * by the one rule (`hearName`, #376 U3 review 6: by time alone; the server names it again on every list and answer) — asked
   * again whenever the lists change (a new name from any read, in whatever order the reads come back: `version`), never
   * the one the chip came with (#376 U3 review 3).
   */
  const named = useMemo(() => {
    let renamed = false;
    const out = items.map((x) => {
      if (!x.file) return x;
      const name =
        lists.nameFor(
          x.file.id,
          x.file.conversationId,
          x.file.conversationId === listId ? known : undefined,
        ) ?? kindName(x.file.kind);
      if (name === x.file.name && name === x.name) return x;
      renamed = true;
      return { ...x, name, file: { ...x.file, name } };
    });
    return renamed ? out : items;
    // `version`: the lists changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, known, lists, listId, version]);
  const uploading = items.some((x) => x.status === "uploading");
  // Never a file this session has discarded (a chip restored from a list read before its delete finished), and, for a
  // composer given its conversation (a conversation's, the new chat's), only files of it (#376 U3 review 2: never one
  // of a conversation it no longer goes on with — none while its own is not made yet; a send carries none of them).
  const ready = items.flatMap((x) =>
    x.status === "done" &&
    x.file &&
    !isDiscarded(x.file) &&
    ((conversationId === undefined && !fromNewChat) || x.file.conversationId === listId)
      ? [x.file.id]
      : [],
  );
  /**
   * Chips of these files go (#376 review 3: a send stopped because they are no longer unsent in its conversation —
   * sent or removed elsewhere), as their uploads no longer keep a new chat going.
   */
  const drop = useCallback(
    (fileIds: readonly string[]) => {
      if (!fileIds.length) return;
      const ids = new Set(fileIds);
      const went = itemsRef.current.filter((x) => x.file !== undefined && ids.has(x.file.id));
      if (!went.length) return;
      const keys = new Set(went.map((x) => x.key));
      itemsRef.current = itemsRef.current.filter((x) => !keys.has(x.key));
      setItems((xs) => xs.filter((x) => !keys.has(x.key)));
      for (const x of went) {
        const own = x.uploadId ?? uploadOf(x.file?.uploadId);
        if (own) big?.discard(own);
      }
    },
    [big],
  );
  /** The latest list is read and its chips are in (a send of a new chat waits for that — #376 review 3). */
  const settled = useCallback(() => view !== undefined && latest.current === view, [view]);
  return {
    items: named,
    add,
    remove,
    sent,
    restore,
    reconcile,
    uploading,
    ready,
    notes,
    dismissNote,
    drop,
    settled,
  };
}

/**
 * What a chip is called on screen: the server's name once it has the file (it masks known secrets in file names);
 * before that — uploading, or refused before upload — only its type, never the name as picked (#308 review).
 */
export function chipName(a: Attachment): string {
  if (a.folder) return "폴더";
  if (a.file) return a.file.name;
  if (a.zip) return "ZIP 파일";
  return kindName(fileKindOf(a.name));
}

export function AttachmentChips({
  items,
  onRemove,
}: {
  items: readonly Attachment[];
  onRemove: (key: string) => void;
}) {
  if (!items.length) return null;
  return (
    <ul className="attachments" aria-label="첨부 파일">
      {items.map((a) => (
        <li
          key={a.key}
          className={`chip attach ${a.status}`}
          data-testid="attachment"
          data-status={a.status}
          data-progress={a.big && a.status === "uploading" ? a.progress : undefined}
          title={a.error ?? a.notice ?? chipName(a)}
        >
          <span aria-hidden>{a.status === "uploading" ? "⏳" : a.status === "failed" ? "⚠️" : "📎"}</span>
          <span className="attach-name">{chipName(a)}</span>
          <span className="muted">
            {a.status === "uploading"
              ? a.zip
                ? "압축 푸는 중"
                : a.big
                  ? a.phase === "queued"
                    ? BIG_QUEUED_TEXT
                    : a.phase === "waiting"
                      ? BIG_WAITING_TEXT
                      : BIG_PROGRESS_TEXT(a.progress ?? 0)
                  : "올리는 중…"
              : a.status === "failed"
                ? "실패"
                : sizeText(a.bytes)}
          </span>
          {a.status === "done" && a.notice && (
            <span className="attach-notice" role="status" data-testid="attachment-notice">
              {a.notice}
            </span>
          )}
          {a.status === "failed" && a.error && (
            <span className="attach-error" role="alert">
              {a.error}
            </span>
          )}
          <button
            type="button"
            className="ghost small"
            aria-label={`${chipName(a)} 빼기`}
            onClick={() => onRemove(a.key)}
          >
            ✕
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * What zips left out (#372 C8·C9): for each, how many entries it took and how many it did not, and each left out by
 * the name the server gives it ('이름 — 이유'), the first `ZIP_NOTE_NAMES`, then how many more.
 */
export function ZipNotes({
  notes,
  onDismiss,
}: {
  notes: readonly ZipNote[];
  onDismiss: (key: string) => void;
}) {
  if (!notes.length) return null;
  return (
    <div className="zip-notes">
      {notes.map((n) => (
        <div key={n.key} className="zip-note" role="status" data-testid="zip-note">
          <p className="zip-note-head">
            {n.received
              ? `${n.received}개를 받았어요. ${n.skipped.length}개는 받지 않았어요.`
              : `${n.skipped.length}개는 받지 않았어요.`}
          </p>
          <ul>
            {n.skipped.slice(0, ZIP_NOTE_NAMES).map((s, i) => (
              <li key={i} data-testid="zip-skipped">
                {s.name} — {ZIP_SKIP_TEXT[s.reason]}
              </li>
            ))}
          </ul>
          {n.skipped.length > ZIP_NOTE_NAMES && <p>외 {n.skipped.length - ZIP_NOTE_NAMES}개</p>}
          <button
            type="button"
            className="ghost small"
            aria-label="알림 닫기"
            onClick={() => onDismiss(n.key)}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}

/** The 📎 button and its hidden file picker (several files at once). */
export function AttachButton({ onPick, disabled }: { onPick: (files: File[]) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className="ghost"
        aria-label="파일 첨부"
        title={`파일 첨부 (${FILE_SIZE_LIMITS}) · ${TOO_MANY_FILES_TEXT}`}
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        📎
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        accept={FILE_ACCEPT}
        data-testid="file-input"
        onChange={(e) => {
          const picked = [...(e.target.files ?? [])];
          e.target.value = "";
          if (picked.length) onPick(picked);
        }}
      />
    </>
  );
}
