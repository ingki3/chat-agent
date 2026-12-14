import { useCallback, useEffect, useRef, useState } from "react";
import { FILE_ACCEPT, FILE_LIMITS, fileKindOf, type UploadedFile } from "@agentlee/shared";
import { useQueryClient } from "@tanstack/react-query";
import { errorText, files as filesApi, TOO_MANY_FILES_TEXT, UNSUPPORTED_TYPE_TEXT } from "../api.js";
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
};

/** What a dropped folder's chip says (#361; the zip issue #372 changes it once zips are taken). */
export const FOLDER_TEXT = "폴더는 받지 않아요. 안의 파일을 골라서 놓아 주세요.";

const sizeText = (n: number) =>
  n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`;

/** Why a file cannot be sent, before uploading it; undefined when it may go. */
export function precheck(file: File, taken: number): string | undefined {
  // The same words as the server's refusal (`file_type_unsupported`, #361 C14).
  if (!fileKindOf(file.name)) return UNSUPPORTED_TYPE_TEXT;
  if (file.size > FILE_LIMITS.bytes) return "50MB를 넘어서 올릴 수 없어요.";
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
/** A file's key in `discarded`: its upload id (files from before upload ids: the file id). */
const discardKey = (f: UploadedFile) => f.uploadId ?? f.id;

/**
 * A composer's uploads under way, by upload id (#361 reviews 2·3), each with its file as the latest list of the
 * conversation shows it — null when that list does not hold it unsent (not stored yet, deleted, or sent meanwhile).
 * The server stores a file before it answers its upload, so a list read meanwhile can hold it: that file is the
 * upload's own chip, never restored as a second one. Should the upload's answer be lost, the file comes back only
 * as the latest list has it.
 */
export type UnderWay = Map<string, UploadedFile | null>;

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
  if (underWay) for (const uploadId of underWay.keys()) underWay.set(uploadId, null);
  for (const f of existing) {
    if (f.messageId !== null || seen.has(f.id) || held.has(f.id)) continue;
    // Noted for its upload even when its chip was taken out: its cancel frees the place it holds (review 3).
    if (f.uploadId !== null && underWay?.has(f.uploadId)) underWay.set(f.uploadId, f);
    else if (!discarded.has(discardKey(f))) back.push(f);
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

/**
 * `conversation()`: the conversation to upload to (the new-chat screen makes one on the first file);
 * `existing`: the conversation's files on the server (sent ones count towards the 20 too). Unsent ones — uploaded
 * before a reload or on another device — come back as chips, so they can be sent or removed (review #102).
 */
export function useAttachments(
  conversation: () => Promise<string>,
  existing: readonly UploadedFile[],
  /** #308: the files of messages on their way (`Outbox.heldFiles`). */
  held?: () => ReadonlySet<string>,
  /** #308: chips the new chat hands over when it moves to its conversation (its uploaded, unsent files). */
  initial?: readonly Attachment[],
) {
  const qc = useQueryClient();
  const [items, setItems] = useState<Attachment[]>(() => [...(initial ?? [])]);
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  /** Server files this composer has shown or removed: never brought back again (a removed or sent one). */
  const seen = useRef(new Set<string>((initial ?? []).flatMap((a) => (a.file ? [a.file.id] : []))));
  /** Server files deleted from here: no longer counted, even before the server list is fetched again. */
  const gone = useRef(new Set<string>());
  /** Chips removed while their upload was still under way, with their cancel request (true: cancelled). */
  const cancelled = useRef(new Map<string, Promise<boolean>>());
  const patch = (key: string, p: Partial<Attachment>) =>
    setItems((xs) => xs.map((x) => (x.key === key ? { ...x, ...p } : x)));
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
  const register = useCallback((restored: Attachment[]) => {
    itemsRef.current = [...restored, ...itemsRef.current];
    setItems((xs) => [...restored, ...xs]);
  }, []);
  useEffect(() => {
    restoreChips(existing, seen.current, register, watch, heldRef.current?.(), underWay.current);
  }, [existing, register, watch]);

  const add = useCallback(
    (picked: Iterable<File>, folders = 0) => {
      const mine = new Set(itemsRef.current.flatMap((x) => (x.file ? [x.file.id] : [])));
      // A listed file of an upload still on its chip here is counted as that chip, not again (#361 review 2). A
      // chip taken out no longer counts: its file does, until its cancel is done (review 3).
      const uploading = new Set(
        itemsRef.current.flatMap((x) => (x.status === "uploading" && x.uploadId ? [x.uploadId] : [])),
      );
      const ours = (f: UploadedFile) => mine.has(f.id) || (f.uploadId !== null && uploading.has(f.uploadId));
      let taken =
        existing.filter((f) => !ours(f) && !gone.current.has(f.id)).length +
        itemsRef.current.filter((x) => x.status !== "failed").length;
      const next: { a: Attachment; file: File }[] = [];
      for (const file of picked) {
        const error = precheck(file, taken);
        const a: Attachment = {
          key: `a${++seq}`,
          name: file.name,
          bytes: file.size,
          status: error ? "failed" : "uploading",
          ...(error ? { error } : { uploadId: crypto.randomUUID() }),
        };
        if (!error) taken++;
        next.push({ a, file });
      }
      // Folders dropped with them (#361): a refused chip each, after the files.
      const refused = Array.from({ length: folders }, folderChip);
      setItems((xs) => [...xs, ...next.map((n) => n.a), ...refused]);
      for (const { a, file } of next) {
        if (a.status === "failed") continue;
        const uploadId = a.uploadId!;
        underWay.current.set(uploadId, null);
        void (async () => {
          try {
            const id = await conversation();
            // Cancelled while the conversation was being made: never sent at all (review #102 7차).
            if (discarded.has(uploadId)) {
              underWay.current.delete(uploadId);
              cancelled.current.delete(a.key);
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
              // Cancelled: its place is free at once (review 3), before the list is read again.
              if (await cancel) gone.current.add(uploaded.id);
              void qc.invalidateQueries({ queryKey: ["files", id] });
              return;
            }
            // The conversation's list is fetched again: if this composer is gone meanwhile (the new chat moved to
            // its conversation while this upload ran), the composer there shows the file as an unsent chip
            // (review #102 4차). This one has it in `seen` and does not add it twice.
            void qc.invalidateQueries({ queryKey: ["files", id] });
            // Named as the server names it from now on (it masks known secrets in file names).
            patch(a.key, { status: "done", file: uploaded, name: uploaded.name });
            watch(a.key, uploaded.id);
          } catch (e) {
            const listed = underWay.current.get(uploadId);
            underWay.current.delete(uploadId);
            // Cancelled (the server answers `upload_cancelled`) or failed after the chip went: nothing to show.
            if (cancelled.current.delete(a.key)) return;
            patch(a.key, { status: "failed", error: errorText(e) });
            // Stored all the same — the latest list holds it unsent, its answer was lost on the way: it comes back
            // as that list has it (never from an older one: deleted or sent meanwhile, it stays away — review 3).
            if (listed && alive.current)
              restoreChips([listed], seen.current, register, watch, heldRef.current?.());
          }
        })();
      }
    },
    [conversation, existing, qc, register, watch],
  );

  const remove = useCallback((key: string) => {
    const a = itemsRef.current.find((x) => x.key === key);
    setItems((xs) => xs.filter((x) => x.key !== key));
    if (!a || a.status === "failed") return;
    // Cancelled on the server by upload id, whether the upload is under way, stored or not yet arrived (review #102
    // 6차); a file from before upload ids by its file id. A failed cancel just leaves the file in the conversation
    // (it comes back as a chip on the next visit). A removed file frees its place in the 20 once the server has
    // cancelled it (review 2).
    const uploadId = a.uploadId ?? a.file?.uploadId ?? undefined;
    const fileId = a.file?.id;
    const key2 = uploadId ?? fileId;
    if (!key2) return;
    discarded.add(key2);
    const request = (uploadId ? filesApi.cancelUpload(uploadId) : filesApi.remove(fileId!)).then(
      () => {
        // Its place is free at once: its file, or the one the latest list shows for its upload (review 3).
        const listed = uploadId ? underWay.current.get(uploadId) : undefined;
        for (const id of [fileId, listed?.id]) if (id) gone.current.add(id);
        return true;
      },
      () => false,
    );
    if (a.status === "uploading") cancelled.current.set(key, request);
  }, []);

  /**
   * After a send: drops the chips of the files that went with it — only those (review #102 3차: files added while
   * the send was under way stay as unsent chips).
   */
  const sent = useCallback((ids: readonly string[]) => {
    const went = new Set(ids);
    setItems((xs) => xs.filter((x) => !(x.file && went.has(x.file.id))));
  }, []);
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
    const list = await filesApi.list(id);
    void qc.invalidateQueries({ queryKey: ["files", id] });
    const unsent = new Set(list.flatMap((f) => (f.messageId === null ? [f.id] : [])));
    setItems((xs) => xs.filter((x) => !x.file || unsent.has(x.file.id)));
  }, [conversation, qc]);
  const uploading = items.some((x) => x.status === "uploading");
  // Never a file this session has discarded (a chip restored from a list read before its delete finished).
  const ready = items.flatMap((x) =>
    x.status === "done" && x.file && !discarded.has(discardKey(x.file)) ? [x.file.id] : [],
  );
  return { items, add, remove, sent, restore, reconcile, uploading, ready };
}

/**
 * What a chip is called on screen: the server's name once it has the file (it masks known secrets in file names);
 * before that — uploading, or refused before upload — only its type, never the name as picked (#308 review).
 */
export function chipName(a: Attachment): string {
  if (a.folder) return "폴더";
  if (a.file) return a.file.name;
  const kind = fileKindOf(a.name);
  return kind ? `${kind.toUpperCase()} 파일` : "파일";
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
          title={a.error ?? a.notice ?? chipName(a)}
        >
          <span aria-hidden>{a.status === "uploading" ? "⏳" : a.status === "failed" ? "⚠️" : "📎"}</span>
          <span className="attach-name">{chipName(a)}</span>
          <span className="muted">
            {a.status === "uploading" ? "올리는 중…" : a.status === "failed" ? "실패" : sizeText(a.bytes)}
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

/** The 📎 button and its hidden file picker (several files at once). */
export function AttachButton({ onPick, disabled }: { onPick: (files: File[]) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className="ghost"
        aria-label="파일 첨부"
        title={`파일 첨부 (파일당 50MB) · ${TOO_MANY_FILES_TEXT}`}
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
