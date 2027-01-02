import crypto from "node:crypto";
import fs from "node:fs";
import { and, eq } from "drizzle-orm";
import { MEDIA_TOOL_LIMITS, type FileKind } from "@agentlee/shared";
import type { Db } from "../db/client.js";
import { messages } from "../db/schema.js";
import type { FileRow, FileStore } from "../files/store.js";
import { carriesSecret } from "../secrets/egress.js";
import { MIN_KNOWN_LENGTH } from "../secrets/known.js";
import { MAX_IMAGE_PIXELS } from "./cost.js";
import { imageSize, stripImage, textRuns } from "./strip.js";

const REFERENCE_KINDS: ReadonlySet<FileKind> = new Set(["png", "jpg", "webp"]);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPG = Buffer.from([0xff, 0xd8, 0xff]);

/** The raster image kind of these bytes (by content, never by what the answer claims). */
export function imageKindOf(b: Buffer): "png" | "jpg" | "webp" | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG)) return "png";
  if (b.length >= 3 && b.subarray(0, 3).equals(JPG)) return "jpg";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP")
    return "webp";
  return undefined;
}

/** A stored file's bytes through the store's checked open, matching its size and hash; undefined otherwise. */
function readStored(store: FileStore, f: FileRow): Buffer | undefined {
  const fd = store.open(f);
  if (fd === undefined) return undefined;
  try {
    const buf = Buffer.alloc(f.bytes);
    let at = 0;
    while (at < buf.length) {
      const n = fs.readSync(fd, buf, at, buf.length - at, at);
      if (n <= 0) break;
      at += n;
    }
    if (at !== f.bytes || crypto.createHash("sha256").update(buf).digest("hex") !== f.sha256)
      return undefined;
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

/** Why a picture may not be sent: not one of this conversation's usable pictures, or a known secret is in it. */
export class PictureError extends Error {
  constructor(readonly code: "media_reference_invalid" | "media_secret_blocked") {
    super(code);
  }
}

export type ReferencePicture = {
  mediaType: string;
  data: Buffer;
  width: number;
  height: number;
  megapixels: number;
};

type Source = { db: Db; store: FileStore };
type Who = { userId: string; conversationId: string };
const bad = () => new PictureError("media_reference_invalid");

/** The file when it is this user's and conversation's sent png·jpg·webp picture on show (never a web picture's copy). */
export function usablePicture(o: Source, who: Who, id: string, maxBytes: number): FileRow | undefined {
  const f = o.store.get(id);
  if (!f || f.userId !== who.userId || f.conversationId !== who.conversationId || !f.messageId)
    return undefined;
  const m = o.db
    .select({ active: messages.active })
    .from(messages)
    .where(and(eq(messages.id, f.messageId), eq(messages.conversationId, who.conversationId)))
    .get();
  if (!m?.active || !REFERENCE_KINDS.has(f.kind) || f.bytes > maxBytes) return undefined;
  // A web picture's copy (#307 확정 4, `web_images`): never sent on to an outside generation model — in a fork
  // too (the copy keeps the mark).
  return o.db.$client.prepare("SELECT 1 FROM web_images WHERE file_id = ?").get(f.id) ? undefined : f;
}

/** A usable picture read, hash-checked and stripped (`strip.ts`) — not yet checked for secrets: the caller's. */
export function loadPicture(
  o: Source,
  who: Who,
  id: string,
  maxBytes: number = MEDIA_TOOL_LIMITS.referenceBytes,
): ReferencePicture & { original: Buffer; sha256: string } {
  const f = usablePicture(o, who, id, maxBytes);
  const original = f && readStored(o.store, f);
  const kind = original ? imageKindOf(original) : undefined;
  if (!f || !original || !kind || kind !== f.kind) throw bad();
  const clean = stripImage(original, kind);
  if (!clean || imageKindOf(clean) !== kind) throw bad();
  // Its real area (what an input priced per megapixel is reserved for), capped like an output.
  const size = imageSize(clean, kind);
  if (!size || size.width * size.height > MAX_IMAGE_PIXELS) throw bad();
  return {
    mediaType: f.mediaType,
    data: clean,
    ...size,
    megapixels: (size.width * size.height) / 1_000_000,
    original,
    sha256: f.sha256,
  };
}

/** The reference images of an image call (#238 stage 2): loaded, and what is left of each checked for known secrets. */
export function readReferences(
  o: Source & { secrets?: Readonly<Record<string, string>> | undefined },
  who: Who,
  ids: readonly string[],
): ReferencePicture[] {
  const unique = [...new Set(ids)];
  // The whole request's processing is bounded before any file is read.
  if (unique.reduce((a, id) => a + (o.store.get(id)?.bytes ?? 0), 0) > MEDIA_TOOL_LIMITS.referenceTotalBytes)
    throw bad();
  const config = Object.values(o.secrets ?? {});
  // The shortest secret the egress check knows (a configured `.env` value may be shorter than the registry's), in
  // UTF-16 units, as the registry measures (MIN_KNOWN_LENGTH) and as `textRuns` counts.
  const minRun = Math.max(4, Math.min(MIN_KNOWN_LENGTH, ...config.filter(Boolean).map((v) => v.length)));
  return unique.map((id) => {
    const p = loadPicture(o, who, id);
    const runs = textRuns(p.data, minRun);
    if (!runs) throw bad();
    if (carriesSecret(runs, { config })) throw new PictureError("media_secret_blocked");
    return p;
  });
}
