import crypto from "node:crypto";
import fs from "node:fs";
import { MEDIA_TOOL_LIMITS, type FileKind } from "@agentlee/shared";
import type { FileRow, FileStore } from "../files/store.js";
import { carriesSecret } from "../secrets/egress.js";
import { MIN_KNOWN_LENGTH } from "../secrets/known.js";
import { MAX_IMAGE_PIXELS } from "./cost.js";
import { imageSize, stripImage, textRuns } from "./strip.js";
import { orientationOf, type Upright } from "./upright.js";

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
  constructor(
    readonly code: "media_reference_invalid" | "media_secret_blocked",
    readonly hint?: string,
  ) {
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

/** A picture as stored but for its metadata, and how the screen turns it (`orientation`; 1: as it is). */
export type LoadedPicture = ReferencePicture & {
  kind: "png" | "jpg" | "webp";
  orientation: number;
  original: Buffer;
  sha256: string;
};

export const NOT_UPRIGHT =
  "이 사진은 보이는 방향대로 세우지 못해 보내지 않았어요. 화면에 띄워 캡처한 그림으로 올려 주세요.";
const TURNED_TOO_LARGE =
  "사진을 세우니 그림을 모두 합쳐 20MB를 넘었어요. 그림 수를 줄이거나 더 작게 줄여 올려 주세요.";
export const UNCHECKED =
  "이 그림은 보내도 되는지 끝까지 확인하지 못해 쓸 수 없어요. 더 작게 줄이거나 다시 저장해 올려 주세요.";

type Source = { store: FileStore };
type Who = { userId: string; conversationId: string };
const bad = () => new PictureError("media_reference_invalid");

/** The file when it is this user's and conversation's sent png·jpg·webp picture on show (never a web picture's copy). */
export function usablePicture(o: Source, who: Who, id: string, maxBytes: number): FileRow | undefined {
  const f = o.store.get(id);
  if (!f || f.userId !== who.userId || f.conversationId !== who.conversationId) return undefined;
  if (!o.store.isActiveAttachment(f) || !REFERENCE_KINDS.has(f.kind) || f.bytes > maxBytes) return undefined;
  // A web picture's copy (#307 확정 4, `web_images`): never sent on to an outside generation model — in a fork
  // too (the copy keeps the mark).
  return o.store.isWebImage(f.id) ? undefined : f;
}

/** Whether a picture read before is still a usable one of this conversation, its stored file there too. */
export function stillUsable(o: Source, who: Who, id: string, sha256: string, maxBytes: number): boolean {
  const f = usablePicture(o, who, id, maxBytes);
  const fd = f?.sha256 === sha256 ? o.store.open(f) : undefined;
  if (fd !== undefined) fs.closeSync(fd);
  return fd !== undefined;
}

/** A usable picture read, hash-checked and stripped (`strip.ts`) — not yet checked for secrets: the caller's. */
export function loadPicture(
  o: Source,
  who: Who,
  id: string,
  maxBytes: number = MEDIA_TOOL_LIMITS.referenceBytes,
): LoadedPicture {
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
    kind,
    orientation: orientationOf(original, kind),
    original,
    sha256: f.sha256,
  };
}

/**
 * The picture as the screen shows it: itself, or turned upright; undefined: it could not be, the search for the tool
 * included (never sent lying).
 */
export async function asShown(
  p: LoadedPicture,
  upright: (() => Upright | undefined) | undefined,
  o: { maxBytes: number; signal?: AbortSignal | undefined },
): Promise<ReferencePicture | undefined> {
  if (p.orientation === 1) return p;
  try {
    const turned = await upright?.()?.(p, o);
    return turned && { ...turned, megapixels: p.megapixels };
  } catch {
    return undefined;
  }
}

/**
 * The reference images of an image call (#238 stage 2): loaded, what is left of each checked for known secrets, then
 * turned as the screen shows them (#743). `again`, only with one turned (that took a while): what was true when they
 * were read still is, of the turned copies too (throws) — asked in the step that reserves, after the caller's check of
 * the whole body.
 */
export async function readReferences(
  o: Source & {
    secrets?: Readonly<Record<string, string>> | undefined;
    upright?: (() => Upright | undefined) | undefined;
    signal?: AbortSignal | undefined;
  },
  who: Who,
  ids: readonly string[],
): Promise<{ pictures: ReferencePicture[]; again?: () => void }> {
  const unique = [...new Set(ids)];
  // The whole request's processing is bounded before any file is read.
  if (unique.reduce((a, id) => a + (o.store.get(id)?.bytes ?? 0), 0) > MEDIA_TOOL_LIMITS.referenceTotalBytes)
    throw bad();
  const config = Object.values(o.secrets ?? {});
  // The shortest secret the egress check knows (a configured `.env` value may be shorter than the registry's), in
  // UTF-16 units, as the registry measures (MIN_KNOWN_LENGTH) and as `textRuns` counts.
  const minRun = Math.max(4, Math.min(MIN_KNOWN_LENGTH, ...config.filter(Boolean).map((v) => v.length)));
  const check = (p: ReferencePicture) => {
    const runs = textRuns(p.data, minRun);
    if (!runs) throw bad();
    if (carriesSecret(runs, { config })) throw new PictureError("media_secret_blocked");
  };
  const loaded = unique.map((id) => {
    const p = loadPicture(o, who, id);
    check(p);
    return p;
  });
  if (loaded.every((p) => p.orientation === 1)) return { pictures: loaded };
  const maxBytes = MEDIA_TOOL_LIMITS.referenceBytes;
  const pictures: ReferencePicture[] = [];
  for (const p of loaded) {
    const shown = await asShown(p, o.upright, { maxBytes, signal: o.signal });
    if (!shown) throw new PictureError("media_reference_invalid", NOT_UPRIGHT);
    pictures.push(shown);
  }
  // A turned copy may be larger than its file: what goes stays within the same total.
  if (pictures.reduce((a, p) => a + p.data.length, 0) > MEDIA_TOOL_LIMITS.referenceTotalBytes)
    throw new PictureError("media_reference_invalid", TURNED_TOO_LARGE);
  const again = () =>
    loaded.forEach((p, i) => {
      if (!stillUsable(o, who, unique[i]!, p.sha256, maxBytes)) throw bad();
      check(p);
      if (pictures[i] !== p) check(pictures[i]!);
    });
  return { pictures, again };
}
