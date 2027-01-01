import { z } from "zod";
import { AUDIO_FILE_KINDS } from "./audio.js";

/**
 * File uploads (#22, PRD FR-4.1·4.2·4.6). The client checks these before it sends anything (FR-4.6: "업로드 전에
 * 알려준다"); the server checks every one of them again — the size while the body streams in, the count in the
 * same statement that adds the row, and the type by extension *and* content.
 */
export const FILE_LIMITS = {
  /** Per file (FR-4.6 초안: 50MB — inside Cloudflare's 100MB request limit, one request per file). */
  bytes: 50 * 1024 * 1024,
  /**
   * Per audio or video file (#376 Q1 A): sent in pieces of `pieceBytes`, so no request comes near Cloudflare's 100MB
   * limit. A 2-hour recording of up to 320 kbit/s fits, and so does `audio_transcribe`'s 1 GB working folder (this
   * input + the 2-hour WAV + the fallback's MP3 pieces ≈ 775 MB).
   */
  bigBytes: 500 * 1024 * 1024,
  /** One piece of such an upload (#376): a request's whole body — the meeting recorder's piece size (`MEETING_LIMITS`). */
  pieceBytes: 8 * 1024 * 1024,
  /**
   * Per conversation (FR-4.6 초안: 20개): every file of it — uploads (sent or not), files the agent made (#340) and
   * fork copies, a regenerated answer's too — and the places held by video and composition jobs (`placesTaken`).
   */
  perConversation: 20,
  /** Characters of a file name kept (code points). */
  nameChars: 200,
} as const;

/**
 * The supported formats (FR-4.2): PDF, HWP/HWPX, DOCX, XLSX/CSV, PPTX, TXT/MD, PNG/JPG/WebP images and — for
 * `audio_transcribe` (#173) — M4A/AAC/MP3/WAV audio and MP4 video (no text is extracted from those). Nothing else is
 * stored — in particular no SVG, HTML or XML (active content), no archives and no executables. A zip (#372) is not a
 * kind either: its own route unpacks it and stores the entries of these kinds (`ZIP_ERRORS`). `exts` are the
 * extensions a name may end with; `mediaType` is what the server answers with (never the browser's guess).
 */
export const FILE_KINDS = {
  pdf: { exts: ["pdf"], mediaType: "application/pdf", label: "PDF" },
  hwp: { exts: ["hwp"], mediaType: "application/x-hwp", label: "한글(HWP)" },
  hwpx: { exts: ["hwpx"], mediaType: "application/hwp+zip", label: "한글(HWPX)" },
  docx: {
    exts: ["docx"],
    mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    label: "Word",
  },
  xlsx: {
    exts: ["xlsx"],
    mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    label: "Excel",
  },
  pptx: {
    exts: ["pptx"],
    mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    label: "PowerPoint",
  },
  csv: { exts: ["csv"], mediaType: "text/csv", label: "CSV" },
  txt: { exts: ["txt"], mediaType: "text/plain", label: "텍스트" },
  md: { exts: ["md", "markdown"], mediaType: "text/markdown", label: "마크다운" },
  png: { exts: ["png"], mediaType: "image/png", label: "PNG 이미지" },
  jpg: { exts: ["jpg", "jpeg"], mediaType: "image/jpeg", label: "JPG 이미지" },
  /** #238: what image models often return; a raster image like PNG/JPG. */
  webp: { exts: ["webp"], mediaType: "image/webp", label: "WebP 이미지" },
  m4a: { exts: ["m4a"], mediaType: "audio/mp4", label: "M4A 음성" },
  mp3: { exts: ["mp3"], mediaType: "audio/mpeg", label: "MP3 음성" },
  /** #702: AAC without a container (ADTS). In an MP4 container it is `m4a`. */
  aac: { exts: ["aac"], mediaType: "audio/aac", label: "AAC 음성" },
  wav: { exts: ["wav"], mediaType: "audio/wav", label: "WAV 음성" },
  mp4: { exts: ["mp4", "mov"], mediaType: "video/mp4", label: "동영상" },
} as const satisfies Record<string, { exts: readonly string[]; mediaType: string; label: string }>;

export const FileKind = z.enum(
  Object.keys(FILE_KINDS) as [keyof typeof FILE_KINDS, ...(keyof typeof FILE_KINDS)[]],
);
export type FileKind = z.infer<typeof FileKind>;

/** `accept` for the file picker: every allowed extension, and zips (#372 — unpacked by the server). */
export const FILE_ACCEPT = [
  ...Object.values(FILE_KINDS).flatMap((k) => k.exts.map((e) => `.${e}`)),
  ".zip",
].join(",");

/** A zip by its name (#372): sent to `POST /api/conversations/:id/zips`, never stored as a file of its own. */
export const isZipName = (name: string) => fileExtension(name) === "zip";

/** The kinds a file may be `FILE_LIMITS.bigBytes` of (#376 Q1 A): audio and video — what `audio_transcribe` takes. */
export const BIG_FILE_KINDS: ReadonlySet<string> = new Set(AUDIO_FILE_KINDS);

/** The largest file of this kind (#376): 500 MB for audio and video, 50 MB for every other kind. */
export const fileLimitOf = (kind: FileKind | undefined): number =>
  kind !== undefined && BIG_FILE_KINDS.has(kind) ? FILE_LIMITS.bigBytes : FILE_LIMITS.bytes;

/**
 * Whether a file goes in pieces (#376): audio or video over the one-request limit (50 MB — `oneRequest`, which the
 * server's tests make small). Every other file — and these up to that limit — goes as before, one request. The page
 * decides with it; the server refuses a start in pieces that it does not say (one rule, D1).
 */
export const isBigUpload = (name: string, size: number, oneRequest: number = FILE_LIMITS.bytes): boolean => {
  const kind = fileKindOf(name);
  return kind !== undefined && BIG_FILE_KINDS.has(kind) && size > oneRequest;
};

/** Lower-cased extension of a name (after the last dot), or "" when it has none. */
export function fileExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** The kind a name claims by its extension; undefined when the extension is not supported. */
export function fileKindOf(name: string): FileKind | undefined {
  const ext = fileExtension(name);
  if (!ext) return undefined;
  for (const [kind, k] of Object.entries(FILE_KINDS))
    if ((k.exts as readonly string[]).includes(ext)) return kind as FileKind;
  return undefined;
}

/**
 * Why an upload was refused (`{ error }`). Status: 413 `file_too_large`, 409 `too_many_files`, 415 the type codes,
 * 400 `file_empty` / `invalid_request`.
 */
export const FILE_ERRORS = [
  "file_too_large",
  "too_many_files",
  "file_type_unsupported",
  "file_type_mismatch",
  "file_empty",
  "file_attached",
  "upload_cancelled",
  "too_many_cancels",
] as const;
export type FileError = (typeof FILE_ERRORS)[number];

/**
 * A zip refused whole (#372 C9·C11, `{ error }` of `POST /api/conversations/:id/zips`): 422 — a name that leaves the
 * archive (`zip_path`), an encrypted entry, any other problem of its structure — ZIP64, split or spanned, another
 * method, a duplicate path, a CRC or directory that does not match: one reason, `zip_unreadable` (spec v3, W7) —, past a
 * size, ratio or count limit (`zip_too_large`), nothing to take
 * (`zip_empty`, with `skipped`), unpacking past its time (`zip_timeout`); 409 `zip_no_room` with `remaining` (places
 * left) and `entries` (files it holds); 503 `zip_unavailable` when the server could not unpack it at all (no sandbox,
 * a run that failed — nothing about the zip). The upload codes (`FILE_ERRORS`) apply to the zip file itself.
 */
export const ZIP_ERRORS = [
  "zip_path",
  "zip_encrypted",
  "zip_unreadable",
  "zip_too_large",
  "zip_empty",
  "zip_no_room",
  "zip_timeout",
  "zip_unavailable",
] as const;
export type ZipError = (typeof ZIP_ERRORS)[number];

/**
 * Why an entry of a zip was left out (#372 C8), said next to its name: not a supported format, empty, its content is
 * not what its extension says, a zip inside the zip (one level only), over the file size limit. Entries the OS adds
 * (`__MACOSX/`, `._*`, `.DS_Store`, `Thumbs.db`) and folder entries are left out without a word.
 */
export const ZIP_SKIP_REASONS = ["unsupported", "empty", "mismatch", "nested", "too_large"] as const;
export type ZipSkipReason = (typeof ZIP_SKIP_REASONS)[number];
/** An entry left out: its name as the server shows names (cleaned, known secrets masked) and why. */
export const ZipSkipped = z.object({ name: z.string(), reason: z.enum(ZIP_SKIP_REASONS) });
export type ZipSkipped = z.infer<typeof ZipSkipped>;

/**
 * Why a big upload (#376) was refused (`{ error }`), beyond the upload codes (`FILE_ERRORS`, which apply to it too):
 * 404 `upload_not_found` — no such unfinished upload here (the server restarted, or it was never started; the answer
 * carries this server's `boot`), 410 `upload_expired` — kept past its time (an hour without a piece, 6 hours in all),
 * 409 `upload_incomplete` (finished before every piece), `upload_piece_order` (a piece after a missing one),
 * `upload_piece_conflict` (a piece again with other bytes), 400 `upload_piece_size`, `upload_piece_hash` (the bytes
 * are not what the piece's SHA-256 says), 429 `too_many_uploads` (three unfinished big uploads already), 507
 * `upload_disk_full` (the server's room for unfinished uploads, or its disk, is short), 500 `upload_failed` (storing
 * it failed on the server). Every one of them is final: it ends the upload — the server keeps none of its pieces —
 * and a later request of that upload gets the same answer (the server remembers how it ended for 6 hours). One start
 * refusal is not an end: 429 `too_many_recent_uploads` — the server's memory of how this user's uploads ended (a
 * thousand within 6 hours) is full, so nothing was taken: it is neither remembered nor logged, and the same start
 * may be sent again later (review 3, spec ①②; with three unfinished as well, `too_many_uploads` is the answer).
 */
export const BIG_UPLOAD_ERRORS = [
  "upload_not_found",
  "upload_expired",
  "upload_incomplete",
  "upload_piece_order",
  "upload_piece_conflict",
  "upload_piece_size",
  "upload_piece_hash",
  "too_many_uploads",
  "too_many_recent_uploads",
  "upload_disk_full",
  "upload_failed",
] as const;
export type BigUploadError = (typeof BIG_UPLOAD_ERRORS)[number];

/** A big upload's start (#376, `POST /api/conversations/:id/uploads`): its upload id, the file's name and size. */
export const BigUploadStart = z
  .object({
    uploadId: z.string().max(64),
    name: z.string().min(1).max(4096),
    bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type BigUploadStart = z.infer<typeof BigUploadStart>;
/**
 * Where a big upload stands (#376): the piece size and count, the bytes the server holds, and this server process's
 * `boot` (a later `upload_not_found` with another one means the server restarted meanwhile).
 */
export const BigUploadState = z.object({
  pieceBytes: z.number().int().positive(),
  pieces: z.number().int().positive(),
  received: z.number().int().nonnegative(),
  boot: z.string(),
});
export type BigUploadState = z.infer<typeof BigUploadState>;
/** A piece taken (or the same piece again): the bytes the server holds now. */
export const BigPieceAck = z.object({ received: z.number().int().nonnegative() });
export type BigPieceAck = z.infer<typeof BigPieceAck>;
/** Header of a big upload's piece (#376): its SHA-256 as the browser computed it (hex) — checked against what came. */
export const PIECE_SHA_HEADER = "x-piece-sha256";

/** Header that carries the file name of an upload, percent-encoded UTF-8 (the body is the raw bytes). */
export const FILE_NAME_HEADER = "x-file-name";
/**
 * Header with the upload's own id (a UUID the client makes before it sends anything, review #102 6차): the client
 * can cancel it on the server (`DELETE /api/uploads/:uploadId`) before it knows the file's id — whether the upload
 * is still under way or already stored.
 */
export const UPLOAD_ID_HEADER = "x-upload-id";

/** One uploaded file as the API returns it. */
export const UploadedFile = z.object({
  id: z.string(),
  conversationId: z.string(),
  /** The user message it was sent with; null while it is only in the composer. */
  messageId: z.string().nullable(),
  /** The client's upload id (`UPLOAD_ID_HEADER`). */
  uploadId: z.string().nullable(),
  name: z.string(),
  kind: FileKind,
  mediaType: z.string(),
  bytes: z.number().int().nonnegative(),
  createdAt: z.number(),
});
export type UploadedFile = z.infer<typeof UploadedFile>;
export const FileListResponse = z.object({ items: z.array(UploadedFile) });
/** A zip unpacked and taken (#372, 201): the files made from its entries in zip order, and the entries left out. */
export const ZipUploadResponse = z.object({ files: z.array(UploadedFile), skipped: z.array(ZipSkipped) });
export type ZipUploadResponse = z.infer<typeof ZipUploadResponse>;
export type FileListResponse = z.infer<typeof FileListResponse>;
