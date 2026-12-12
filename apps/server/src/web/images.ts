import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { SkillResult, ToolScope } from "@agentlee/mcp-tools";
import { requestKey, type ImageHit } from "@agentlee/mcp-tools/skills";
import { WEB_IMAGE_ATTACH_TOOL } from "@agentlee/mcp-tools/web";
import { FILE_LIMITS, FileFigure, figureMarker, refusesPictures, WEB_IMAGE_LIMITS } from "@agentlee/shared";
import type { Db } from "../db/client.js";
import { conversations, runs } from "../db/schema.js";
import { FileAddCancelledError, FileLimitError, type FileRow, type FileStore } from "../files/store.js";
import { runIsolated, type RunIsolatedOptions } from "../isolation/sandbox.js";
import { imageKindOf } from "../media/generate.js";
import { decodeVerdict, makeScratchDir, speechTools, sweepScratch } from "../media/speech-audio.js";
import { imageSize, MAX_PARTS, stripImage } from "../media/strip.js";
import { removeTree } from "../python/service.js";
import { carriesSecret, urlTexts } from "../secrets/egress.js";
import { scrubKnown, scrubKnownDeep } from "../secrets/known.js";
import { storagePaths } from "../storage/paths.js";
import { cut, IMAGE_PROVIDER_SUFFIX } from "./sources.js";
import { checkUrl, type WebCode, type WebService } from "./service.js";

/**
 * 답변 안 출처 이미지 (#307). A picture of the web reaches an answer only like this:
 *
 * 0. **May this run add pictures now** — one decision (`denial`) for every path below: an active, non-youth account,
 *    no skill scope (a scheduled run), the decoder ready, and a turn whose user message does not refuse pictures
 *    (#328: whether to add one is the model's call; a turn whose message cannot be read gets none).
 * 1. **Candidates** — the representative picture of a page read in this answer (`web_fetch`: og:image → twitter:image,
 *    worker.mjs `pageImage`) or an image search result (search-google `type: "images"`). Its address is checked when
 *    it is taken (the server's URL check, and no known secret in it — `carriesSecret` on its texts: a candidate that
 *    carries one is dropped, never requested) and kept **in memory, for the run** — the model gets a handle (`w1`…),
 *    never the address. A run's candidates go when its tokens are revoked (the run ended).
 * 2. **`web_image_attach`** — the model asks for a handle with its caption. Before anything is requested: the run may
 *    add pictures (step 0), the run still open with its reply, the answer's 3 pictures (확정 2), a place among the
 *    conversation's files. Then the address is checked again (and the egress
 *    guard checks it, and every redirect hop, before it is sent — web/service.ts `follow`) and fetched through the
 *    public-only proxy, at most 5 MiB.
 * 3. **Checks** — the bytes are PNG, JPEG or WebP by their signature (and by their type, when one was declared), not
 *    animated, structurally sound (`stripImage`: every declared length checked, metadata dropped), 48–8192 px a side,
 *    at most 40 MP, at most 8:1.
 * 4. **Decode and re-encode** — ffmpeg in the sandbox (no network, its own folder only, time, memory and output-file
 *    limits): the first frame only, the long side at most 1600 px, written anew (JPEG stays JPEG, PNG/WebP become
 *    PNG). The output is checked again. What is stored and served is this output, never the site's bytes.
 * 5. **Stored** — a file of the conversation linked to the reply, and in the same transaction its `web_images` row:
 *    the persistent web mark (refused as an `image_generate` reference; kept by a fork), the answer's figure number,
 *    the caption, the source page and its domain, the size.
 *
 * Nothing of it is logged but the fixed outcome code (`web.finished`, `webCode`).
 */

export const WEB_IMAGE_CHECKS = {
  /** Bytes of a picture as fetched (worker.mjs `maxImageBytes`). */
  maxBytes: 5 * 1024 * 1024,
  minSide: WEB_IMAGE_LIMITS.minSide,
  maxSide: 8192,
  maxPixels: 40_000_000,
  /** Long side ÷ short side at most. */
  maxAspect: WEB_IMAGE_LIMITS.maxAspect,
  /** The stored copy's long side at most (the screen boxes pictures by these sizes, #332). */
  outSide: WEB_IMAGE_LIMITS.storedMaxSide,
  /** The stored copy's bytes at most (ffmpeg's `-fs` stops it a little over; checked again after). */
  outBytes: 5 * 1024 * 1024,
  decodeTimeoutMs: 15_000,
  decodeRssBytes: 512 * 1024 * 1024,
  /** Candidates one run keeps at most. */
  candidatesPerRun: 60,
} as const;

/** How long a failed readiness check keeps the tool away before it is tried again. */
const READY_RETRY_MS = 10 * 60_000;
/** How long the decoder found on this server is used before it is looked up again (ffmpeg removed or installed). */
const DECODER_TTL_MS = 60_000;

export type ImageKind = "png" | "jpg" | "webp";
export type CheckedImage = { kind: ImageKind; bytes: Buffer; width: number; height: number };
type Fail<C extends string = WebCode> = { ok: false; code: C };

// ---------------------------------------------------------------------------------------------------------------
// Form checks

/** Whether a PNG or WebP holds an animation (APNG `acTL`; WebP's VP8X animation flag or `ANIM`/`ANMF`). */
export function isAnimated(b: Buffer, kind: ImageKind): boolean {
  if (kind === "png") {
    let p = 8;
    for (let n = 0; n < MAX_PARTS && p + 8 <= b.length; n++) {
      const len = b.readUInt32BE(p);
      const type = b.toString("latin1", p + 4, p + 8);
      if (type === "acTL" || type === "fcTL" || type === "fdAT") return true;
      if (type === "IEND") return false;
      p += 12 + len;
    }
    return false;
  }
  if (kind === "webp") {
    if (b.length >= 21 && b.toString("latin1", 12, 16) === "VP8X" && (b[20]! & 0x02) !== 0) return true;
    let p = 12;
    for (let n = 0; n < MAX_PARTS && p + 8 <= b.length; n++) {
      const fourcc = b.toString("latin1", p, p + 4);
      if (fourcc === "ANIM" || fourcc === "ANMF") return true;
      const len = b.readUInt32LE(p + 4);
      p += 8 + len + (len % 2);
    }
  }
  return false;
}

/** Whether a picture's size is one we show: each side 48–8192 px, at most 40 MP, at most 8:1. */
export function sizeOk(width: number, height: number, maxSide: number = WEB_IMAGE_CHECKS.maxSide): boolean {
  const c = WEB_IMAGE_CHECKS;
  if (width < c.minSide || height < c.minSide || width > maxSide || height > maxSide) return false;
  if (width * height > c.maxPixels) return false;
  return Math.max(width, height) / Math.min(width, height) <= c.maxAspect;
}

/**
 * The fetched bytes' form (step 3): their signature is the kind the worker reported, not animated, structurally
 * sound (metadata dropped — what goes to the decoder), and a size we show.
 */
export function checkSource(
  bytes: Buffer,
  fetched: ImageKind,
): ({ ok: true } & CheckedImage) | Fail<"web_too_large" | "web_bad_content" | "web_unsupported_type"> {
  if (bytes.length > WEB_IMAGE_CHECKS.maxBytes) return { ok: false, code: "web_too_large" };
  const kind = imageKindOf(bytes);
  if (!kind || kind !== fetched) return { ok: false, code: "web_bad_content" };
  if (isAnimated(bytes, kind)) return { ok: false, code: "web_unsupported_type" };
  const clean = stripImage(bytes, kind);
  if (!clean || imageKindOf(clean) !== kind || isAnimated(clean, kind))
    return { ok: false, code: "web_bad_content" };
  const size = imageSize(clean, kind);
  if (!size || !sizeOk(size.width, size.height)) return { ok: false, code: "web_bad_content" };
  return { ok: true, kind, bytes: clean, ...size };
}

/** The decoder's output checked again: the kind it was asked for, sound, not animated, ≤ 1600 px, ≤ `outBytes`. */
export function checkOutput(
  bytes: Buffer,
  want: ImageKind,
): ({ ok: true } & CheckedImage) | Fail<"web_bad_content" | "web_too_large"> {
  if (bytes.length > WEB_IMAGE_CHECKS.outBytes) return { ok: false, code: "web_too_large" };
  const kind = imageKindOf(bytes);
  if (kind !== want || isAnimated(bytes, kind)) return { ok: false, code: "web_bad_content" };
  const clean = stripImage(bytes, kind);
  if (!clean || imageKindOf(clean) !== kind) return { ok: false, code: "web_bad_content" };
  const size = imageSize(clean, kind);
  if (!size || !sizeOk(size.width, size.height, WEB_IMAGE_CHECKS.outSide))
    return { ok: false, code: "web_bad_content" };
  return { ok: true, kind, bytes: clean, ...size };
}

// ---------------------------------------------------------------------------------------------------------------
// The decoder (step 4)

export type DecodeResult =
  ({ ok: true } & CheckedImage) | Fail<"web_bad_content" | "web_too_large" | "web_image_unavailable">;
export type ImageDecoder = {
  /** Decodes the checked picture strictly and writes it anew (JPEG → JPEG, PNG/WebP → PNG), checked again. */
  reencode(input: CheckedImage, signal?: AbortSignal): Promise<DecodeResult>;
  /** Whether decoding really works here: a known PNG re-encoded in the same sandbox. */
  ready(signal?: AbortSignal): Promise<boolean>;
};

/** The output kind of an input kind: a photo stays JPEG; PNG and WebP (transparency) become PNG. */
export const outputKind = (k: ImageKind): "png" | "jpg" => (k === "jpg" ? "jpg" : "png");

/**
 * A PNG of `w`×`h` (RGB, no metadata), each pixel the colour `paint(x, y)` gives — the readiness check's input (one
 * colour, `solidPng`) and the e2e fixture's pictures (coloured bands, #332).
 */
export function paintedPng(
  w: number,
  h: number,
  paint: (x: number, y: number) => readonly [number, number, number],
): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(h * (1 + w * 3)); // each row: filter type 0 (none), then its pixels
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(paint(x, y), y * (1 + w * 3) + 1 + x * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A PNG of one colour, `w`×`h` — the readiness check's input (the same bytes as before `paintedPng`, #332). */
export function solidPng(w: number, h: number, rgb: readonly [number, number, number]): Buffer {
  return paintedPng(w, h, () => rgb);
}

/** The ffmpeg run of one decode (exported for tests): `in/in.<ext>` → `out/out.<ext>`, nothing else. */
export function decodeImageOptions(
  tools: { exe: string; trusted: string[] },
  job: { input: string; output: string; out: "png" | "jpg" },
): RunIsolatedOptions {
  const inDir = path.dirname(job.input);
  const outDir = path.dirname(job.output);
  const side = WEB_IMAGE_CHECKS.outSide;
  // The long side to at most 1600 px (a smaller picture keeps its size); JPEG needs even sides.
  const scale = `scale=w='min(${side},iw)':h='min(${side},ih)':force_original_aspect_ratio=decrease${
    job.out === "jpg" ? ":force_divisible_by=2" : ""
  }`;
  return {
    command: tools.exe,
    args: [
      "-nostdin",
      "-hide_banner",
      "-nostats",
      "-v",
      "error",
      // The first decoding error stops the run with a non-zero exit status.
      "-xerror",
      "-err_detect",
      "explode",
      "-f",
      "image2",
      "-pattern_type",
      "none",
      "-i",
      job.input,
      "-frames:v",
      "1",
      "-map_metadata",
      "-1",
      "-vf",
      scale,
      ...(job.out === "jpg" ? ["-c:v", "mjpeg", "-q:v", "3", "-pix_fmt", "yuvj420p"] : ["-c:v", "png"]),
      // The output file a little over its limit at most (checked again after).
      "-fs",
      String(WEB_IMAGE_CHECKS.outBytes + 1),
      "-f",
      "image2",
      "-update",
      "1",
      job.output,
    ],
    cwd: outDir,
    env: { HOME: outDir, LANG: "en_US.UTF-8" },
    read: [inDir],
    write: [outDir],
    trusted: tools.trusted,
    network: "none",
    noFlagChanges: true,
    timeoutMs: WEB_IMAGE_CHECKS.decodeTimeoutMs,
    maxRssBytes: WEB_IMAGE_CHECKS.decodeRssBytes,
    maxOutputBytes: 64 * 1024,
  };
}

/** `web-image-scratch/<uuid>/{in,out}` under the data folder (checked like `speech-scratch`). */
function makeWorkdir(dataDir: string): string {
  const dir = makeScratchDir(dataDir, storagePaths(dataDir).webImageScratch);
  fs.mkdirSync(path.join(dir, "in"), { mode: 0o700 });
  fs.mkdirSync(path.join(dir, "out"), { mode: 0o700 });
  return dir;
}

/** Working folders an earlier process left (server start). */
export const sweepWebImageScratch = (dataDir: string): boolean =>
  sweepScratch(dataDir, storagePaths(dataDir).webImageScratch);

/** The decoder the app uses: ffmpeg beside `audio_transcribe`'s, sandboxed (macOS only); undefined without. */
export function sandboxedImageDecoder(o: {
  dataDir: string;
  ffmpegPath?: string | undefined;
  platform?: NodeJS.Platform;
  run?: typeof runIsolated;
}): ImageDecoder | undefined {
  const tools = speechTools(o.ffmpegPath, o.dataDir, o.platform);
  if (!tools) return undefined;
  const run = o.run ?? runIsolated;
  const decoder: ImageDecoder = {
    async reencode(input, signal) {
      let dir: string | undefined;
      try {
        dir = makeWorkdir(o.dataDir);
        const out = outputKind(input.kind);
        const file = path.join(dir, "in", `in.${input.kind}`);
        const dest = path.join(dir, "out", `out.${out}`);
        fs.writeFileSync(file, input.bytes, { flag: "wx", mode: 0o600 });
        let r;
        try {
          r = await run({
            ...decodeImageOptions(tools.ffmpeg, { input: file, output: dest, out }),
            ...(signal ? { signal } : {}),
          });
        } catch {
          return { ok: false, code: "web_image_unavailable" };
        }
        const v = decodeVerdict(r);
        if (v === "failed") return { ok: false, code: "web_image_unavailable" };
        if (v === "corrupt") return { ok: false, code: "web_bad_content" };
        const st = fs.lstatSync(dest, { throwIfNoEntry: false });
        if (!st?.isFile() || st.nlink !== 1) return { ok: false, code: "web_bad_content" };
        if (st.size > WEB_IMAGE_CHECKS.outBytes) return { ok: false, code: "web_too_large" };
        return checkOutput(fs.readFileSync(dest), out);
      } catch {
        return { ok: false, code: "web_image_unavailable" };
      } finally {
        if (dir) removeTree(dir);
      }
    },
    ready: (signal) => readyOf(decoder, signal),
  };
  return decoder;
}

async function readyOf(decoder: ImageDecoder, signal?: AbortSignal): Promise<boolean> {
  const png = solidPng(64, 48, [40, 120, 200]);
  const r = await decoder.reencode({ kind: "png", bytes: png, width: 64, height: 48 }, signal);
  return r.ok && r.kind === "png" && r.width === 64 && r.height === 48;
}

/**
 * The FAKE_RUNTIME (e2e) and test decoder — no program runs: the checked picture is handed back as its checked form
 * (metadata already dropped) when it is within the stored copy's limits. A real decoder is not modelled.
 */
export function fixtureImageDecoder(only?: Iterable<Buffer>): ImageDecoder {
  // `only` (the FAKE_RUNTIME server, #307 review): the registered synthetic pictures and the readiness check's own —
  // anything else is refused (a picture that came from elsewhere is never "re-encoded" by this stand-in).
  const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
  const allowed = only
    ? new Set(
        [...only, solidPng(64, 48, [40, 120, 200])].flatMap((b) => {
          const k = imageKindOf(b);
          const c = k ? stripImage(b, k) : null;
          return c ? [sha(c)] : [];
        }),
      )
    : undefined;
  const decoder: ImageDecoder = {
    async reencode(input) {
      if (allowed && !allowed.has(sha(input.bytes))) return { ok: false, code: "web_bad_content" };
      return checkOutput(input.bytes, input.kind);
    },
    ready: (signal) => readyOf(decoder, signal),
  };
  return decoder;
}

// ---------------------------------------------------------------------------------------------------------------
// The stored mark (step 5)

export type WebImageRow = {
  fileId: string;
  figure: number;
  caption: string;
  site: string;
  pageUrl: string;
  width: number;
  height: number;
  createdAt: number;
};

/** `web_images` (#307): one row per stored web picture — its file's persistent web mark. */
export class WebImageStore {
  constructor(private readonly db: Db) {}

  private get sql() {
    return this.db.$client;
  }

  /**
   * The mark of a file just inserted (inside `FileStore.addGenerated`'s transaction — `commit`): the next figure
   * number of its reply. Undefined (nothing written) when the reply already has its pictures.
   */
  insert(
    row: Pick<FileRow, "id" | "messageId" | "createdAt">,
    meta: { caption: string; site: string; pageUrl: string; width: number; height: number },
  ): number | undefined {
    if (!row.messageId) return undefined;
    const { n } = this.sql
      .prepare(
        `SELECT coalesce(max(w.figure), 0) AS n FROM web_images w JOIN files f ON f.id = w.file_id
         WHERE f.message_id = ?`,
      )
      .get(row.messageId) as { n: number };
    const figure = n + 1;
    if (figure > WEB_IMAGE_LIMITS.perAnswer) return undefined;
    this.sql
      .prepare(
        `INSERT INTO web_images (file_id, figure, caption, site, page_url, width, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        figure,
        scrubKnown(meta.caption),
        scrubKnown(meta.site),
        scrubKnown(meta.pageUrl),
        meta.width,
        meta.height,
        row.createdAt,
      );
    return figure;
  }

  get(fileId: string): WebImageRow | undefined {
    const r = this.sql
      .prepare(
        `SELECT file_id AS fileId, figure, caption, site, page_url AS pageUrl, width, height, created_at AS createdAt
         FROM web_images WHERE file_id = ?`,
      )
      .get(fileId) as WebImageRow | undefined;
    return r;
  }

  /** The web pictures among these files. */
  ofFiles(ids: Iterable<string>): Map<string, WebImageRow> {
    const list = [...new Set(ids)];
    if (!list.length) return new Map();
    const rows = this.sql
      .prepare(
        `SELECT file_id AS fileId, figure, caption, site, page_url AS pageUrl, width, height, created_at AS createdAt
         FROM web_images WHERE file_id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(list)) as WebImageRow[];
    return new Map(rows.map((r) => [r.fileId, r]));
  }

  /** A fork's copy keeps the mark (#307 확정 4): same figure, caption and source (in the fork's transaction). */
  copy(fromFileId: string, toFileId: string): void {
    const r = this.get(fromFileId);
    if (!r) return;
    this.sql
      .prepare(
        `INSERT INTO web_images (file_id, figure, caption, site, page_url, width, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        toFileId,
        r.figure,
        scrubKnown(r.caption),
        scrubKnown(r.site),
        scrubKnown(r.pageUrl),
        r.width,
        r.height,
        r.createdAt,
      );
  }
}

/** Whether a file is a web picture's copy (`web_images` has its mark). */
export function isWebImageFile(db: Db, fileId: string): boolean {
  return !!db.$client.prepare("SELECT 1 FROM web_images WHERE file_id = ?").get(fileId);
}

/** A stored mark as the answer's `file_ref` shows it (scrubbed again for secrets registered since). */
export function figureOf(r: WebImageRow): FileFigure {
  return {
    n: r.figure,
    caption: scrubKnown(r.caption),
    site: scrubKnown(r.site),
    pageUrl: scrubKnown(r.pageUrl),
    width: r.width,
    height: r.height,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Candidates and the tool

/**
 * search-google `type: "images"` (#307, replan RZ1·RZ2): the results the model gets, built from the server's own values
 * (the caller puts them in a **new** answer `{ images }` — nothing else of the provider's output goes).
 * Each result (`hits`: only results whose page is not the picture itself, compared as requests — mcp-tools
 * `imageResultOf`) goes to `keep`, which decides whether its page link may be a source and its picture a candidate,
 * registers the source from server-derived values and returns the handle and the page's host — or nothing: then the
 * whole result is left out (no source, nothing returned). What the model gets of a result is only
 * `{ imageHandle, position, domain, imageWidth, imageHeight }` — never a title, a source name or a link (any of
 * them may spell the picture's address).
 */
export function shapeImageResults(
  hits: ImageHit[],
  keep: (hit: ImageHit) => { handle: string; domain: string } | undefined,
): Record<string, unknown>[] {
  const shaped: Record<string, unknown>[] = [];
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  for (const h of hits) {
    const kept = keep(h);
    if (!kept) continue;
    const out: Record<string, unknown> = { imageHandle: kept.handle };
    const position = num(h.item.position);
    if (position !== undefined) out.position = position;
    out.domain = kept.domain;
    const w = num(h.item.imageWidth);
    const hh = num(h.item.imageHeight);
    if (w !== undefined) out.imageWidth = w;
    if (hh !== undefined) out.imageHeight = hh;
    shaped.push(out);
  }
  return shaped;
}

/** A search image result as the skill printed it (#307): its raw picture address and the executor's verdict. */
export type RawImage = { url?: string; refused: boolean };
const RAW_IMAGES = new WeakMap<object, readonly (RawImage | undefined)[]>();

/**
 * The executor's verdict on each image result of a skill's output (#307 review: inside its trust boundary, on what
 * the skill printed — before any secret is masked or an address normalized): refused when the picture's address, its
 * thumbnail's or its page carries a known or configured secret. Kept beside the masked output (`rawImagesOf`).
 */
export function noteRawImages(output: unknown, stdout: string, secrets: readonly string[]): void {
  if (!output || typeof output !== "object") return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return;
  }
  const list = (parsed as { images?: unknown } | null)?.images;
  if (!Array.isArray(list)) return;
  RAW_IMAGES.set(
    output,
    list.map((x): RawImage | undefined => {
      if (!x || typeof x !== "object") return undefined;
      const o = x as Record<string, unknown>;
      const texts = [o.imageUrl, o.thumbnailUrl, o.link].filter((v): v is string => typeof v === "string");
      const url = typeof o.imageUrl === "string" ? o.imageUrl : undefined;
      return { ...(url ? { url } : {}), refused: carriesSecret(texts, { config: secrets }) };
    }),
  );
}

/** The executor's verdicts on an output's image results (`noteRawImages`), if it made any. */
export const rawImagesOf = (output: unknown) =>
  output && typeof output === "object" ? RAW_IMAGES.get(output) : undefined;

/** The masking markers a value carries once a secret was taken out of it (skill output, known secrets). */
const MASKS = ["[redacted]", "[숨김]"];
/**
 * Whether an address went through secret masking (#307 review): a skill's output reaches the server masked, so a
 * picture address that carried a secret arrives with a marker in its place — refused (never requested), like one
 * that still carries the secret itself.
 */
function masked(u: string): boolean {
  let decoded = u;
  try {
    decoded = decodeURIComponent(u);
  } catch {
    // not decodable: judged as it is
  }
  return MASKS.some((m) => u.includes(m) || decoded.includes(m));
}

type Candidate = {
  handle: string;
  userId: string;
  conversationId: string;
  /** The picture's address (checked when taken; memory only, never stored or shown). */
  url: string;
  /** The address as written (the page's meta value, the skill's raw output): checked again right before the attach. */
  raw: string[];
  pageUrl: string;
  site: string;
};

type RunCandidates = {
  at: number;
  byHandle: Map<string, Candidate>;
  /** `<picture>\n<page>` → handle: the same picture on another page is another candidate (its own source). */
  byKey: Map<string, string>;
  /** The next handle's number (a handle taken back is never given again). */
  next: number;
  /** A page (its final address as requested) → the representative picture's handle adopted for it (`pageImage`). */
  pages: Map<string, string>;
  off: () => void;
};

export type WebImagesOptions = {
  db: Db;
  files: () => FileStore | undefined;
  web: () => WebService | undefined;
  /** The decoder on this server now (undefined: the tool is not offered). */
  decoder: () => ImageDecoder | undefined;
  users: { byId(id: string): { active?: unknown; youth?: unknown } | undefined };
  /** The calling run's token still valid. */
  alive: (scope: ToolScope) => boolean;
  /** Calls `fn` when the calling run is stopped (its tokens revoked); returns the unsubscribe. */
  onStop: (scope: ToolScope, fn: () => void) => () => void;
  now?: () => number;
};

/** The model's answer of a stored picture. */
type Attached = { figure: number; marker: string; width: number; height: number; site: string; note: string };

const ATTACH_NOTE =
  "Write the marker alone on its own line (a paragraph by itself) where the picture belongs. The caption and a link to the source page are shown with it. Never write an image URL or image markdown.";

/** The site shown for a page: its address's host, without `www.` (never the page's own words). */
export const siteOfUrl = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

export class WebImages {
  readonly store: WebImageStore;
  private readonly now: () => number;
  private readonly candidates = new Map<string, RunCandidates>();
  /** `<run>\n<handle>` → the call in flight (a second call of the same picture waits for it). */
  private readonly inflight = new Map<string, Promise<SkillResult>>();
  /** `<run>\n<handle>` → the stored picture's answer (the same picture again: the same figure). */
  private readonly done = new Map<string, Attached>();
  /** Pictures of a run stored or in flight (확정 2: 3 per answer). */
  private readonly perRun = new Map<string, number>();
  /** Places among a conversation's files held by calls in flight. */
  private readonly filesInFlight = new Map<string, number>();
  private decoderCache: { at: number; d: ImageDecoder | undefined } | undefined;
  private readyState: { ok: boolean; at: number } | undefined;
  private readying: Promise<boolean> | undefined;

  constructor(private readonly o: WebImagesOptions) {
    this.store = new WebImageStore(o.db);
    this.now = o.now ?? Date.now;
  }

  private decoder(): ImageDecoder | undefined {
    const t = this.now();
    if (!this.decoderCache || t - this.decoderCache.at > DECODER_TTL_MS) {
      let d: ImageDecoder | undefined;
      try {
        d = this.o.decoder();
      } catch {
        d = undefined;
      }
      // Found or gone since the last look: its check is due again.
      if (!!d !== !!this.decoderCache?.d) this.readyState = undefined;
      this.decoderCache = { at: t, d };
    }
    return this.decoderCache.d;
  }

  /** Whether the decoder works here (checked once, again after a failure only after a while). */
  private ensureReady(d: ImageDecoder): Promise<boolean> {
    const s = this.readyState;
    if (s && (s.ok || this.now() - s.at < READY_RETRY_MS)) return Promise.resolve(s.ok);
    this.readying ??= d
      .ready()
      .catch(() => false)
      .then((ok) => {
        this.readyState = { ok, at: this.now() };
        this.readying = undefined;
        return ok;
      });
    return this.readying;
  }

  /** Set by `warm`: before it, no check runs (the app starts it after the scratch folder was swept). */
  private warmed = false;

  /** Checks the decoder now (the tool is offered once this succeeded); later checks may then start on their own. */
  async warm(): Promise<boolean> {
    this.warmed = true;
    const d = this.decoder();
    return d ? this.ensureReady(d) : false;
  }

  /** The account may add web pictures now: active and not a youth account (확정 3). */
  private adult(userId: string): boolean {
    const u = this.o.users.byId(userId);
    return !!u?.active && u.youth !== true;
  }

  /**
   * Whether the tool is offered to this run (its tool list; `denial` adds the turn for candidates and calls): a
   * decoder here whose check **succeeded** (until it does, or after a runtime failure, the tool is not offered — the
   * check runs meanwhile), an active account that is not a youth account (확정 3), and no skill scope (a scheduled run).
   */
  offered(scope: Pick<ToolScope, "userId" | "skills">): boolean {
    if (scope.skills) return false;
    if (!this.adult(scope.userId)) return false;
    const d = this.decoder();
    if (!d) return false;
    const s = this.readyState;
    if (this.warmed && (!s || (!s.ok && this.now() - s.at >= READY_RETRY_MS))) void this.ensureReady(d);
    return !!s?.ok;
  }

  /** Per run: whether its turn refuses pictures (read once — the turn's message is the run's). */
  private readonly turns = new Map<string, { at: number; refused: boolean }>();
  /**
   * Whether the run's turn refuses pictures (#328, `refusesPictures` — documented, simple): its user message says no
   * outright. A run whose turn has no user message to read — no run row with its reply (a deep-research step, a
   * connection test) — or whose read fails is refused too: the closed side, as before #328.
   */
  private refused(scope: Pick<ToolScope, "runId" | "conversationId">): boolean {
    const known = this.turns.get(scope.runId);
    if (known) return known.refused;
    let refused: boolean;
    try {
      // The message the runtime takes as the turn's input (runs.ts `execute`): the last active user message before
      // the reply — also for a regenerated answer, whose run has no user message of its own (#307 review).
      const r = this.o.db.$client
        .prepare(
          `SELECT u.parts AS parts FROM runs r
             JOIN messages a ON a.id = r.assistant_message_id
             JOIN messages u ON u.conversation_id = r.conversation_id AND u.role = 'user' AND u.active = 1
               AND u.seq < a.seq
           WHERE r.id = ? AND r.conversation_id = ?
           ORDER BY u.seq DESC LIMIT 1`,
        )
        .get(scope.runId, scope.conversationId) as { parts: string } | undefined;
      if (!r) refused = true;
      else {
        const parts = JSON.parse(r.parts) as { type?: unknown; text?: unknown }[];
        const text = parts
          .flatMap((p) => (p?.type === "text" && typeof p.text === "string" ? [p.text] : []))
          .join("\n");
        refused = refusesPictures(text);
      }
    } catch {
      refused = true;
    }
    const t = this.now();
    this.turns.set(scope.runId, { at: t, refused });
    if (this.turns.size > 500)
      for (const [k, v] of this.turns) if (t - v.at > 6 * 3600_000) this.turns.delete(k);
    return refused;
  }

  /**
   * Whether this run may add web pictures now (#328) — the one decision every path asks: a candidate (`validate`), a
   * page's adopted picture (`pinnedPage`), the attach, and image search (mcp/service.ts). Undefined: it may; else why
   * not — `web_not_allowed` (a scheduled run's skill scope, or not an active adult account: 확정 3),
   * `web_image_unavailable` (no decoder here, or its check has not succeeded), `web_image_refused` (the turn's user
   * message refuses pictures, or there is no turn to read).
   */
  denial(
    scope: Pick<ToolScope, "userId" | "skills" | "runId" | "conversationId">,
  ): "web_not_allowed" | "web_image_unavailable" | "web_image_refused" | undefined {
    if (!this.offered(scope))
      return this.adult(scope.userId) && !scope.skills ? "web_image_unavailable" : "web_not_allowed";
    return this.refused(scope) ? "web_image_refused" : undefined;
  }

  /**
   * A candidate's checks (step 1): its normalized parts, or undefined when the run may not add pictures now
   * (`denial`), the address is refused — the URL check; a known secret in the address as written (`rawUrl`), in
   * its absolute form or its parts; a masking marker in it (it carried a secret before the server saw it) — the page
   * address is the picture itself or too long to keep, or the run has its candidates already. Nothing refused here is
   * ever requested. The same picture of the same page again: the same handle.
   */
  private validate(
    scope: ToolScope,
    c: { url: string; rawUrl: string | undefined; pageUrl: string },
  ): { url: string; raw: string[]; pageUrl: string } | undefined {
    if (this.denial(scope)) return undefined;
    // No address as written to judge (replan RZ3): fail closed.
    if (c.rawUrl === undefined) return undefined;
    const raws = [c.url, c.rawUrl];
    if (raws.some(masked)) return undefined;
    const checked = checkUrl(c.url);
    if (!checked.ok) return undefined;
    const full = checked.url.toString();
    if (masked(full) || carriesSecret([...raws, ...urlTexts(full)])) return undefined;
    const page = checkUrl(c.pageUrl);
    if (!page.ok) return undefined;
    const fullPage = page.url.toString();
    // The source link is shown and stored: never one that carries a secret (masking would leave a broken link).
    if (masked(fullPage) || carriesSecret([c.pageUrl, fullPage])) return undefined;
    // From here on both are what a request asks for — the fragment is never sent (review r6): the same article read
    // as `/story` and `/story#section` is one candidate, and `og:image="#cover"` is the page itself.
    const url = requestKey(checked.url)!;
    const pageUrl = requestKey(page.url)!;
    // The page must be a page: never the picture's own address (it would be shown as the source link).
    if (pageUrl === url) return undefined;
    // What is stored and shown must fit (`FileFigure.pageUrl`), masked as it will be.
    if (scrubKnown(pageUrl).length > WEB_IMAGE_LIMITS.pageUrlChars) return undefined;
    return { url, raw: [...new Set(raws)], pageUrl };
  }

  /**
   * A page's representative picture (`web_fetch`, #307 확정 1: one per page): the first handle adopted for the page
   * (its final address as requested) in this run, again on every later read — even when the page names another
   * picture meanwhile (review r8); otherwise a new candidate, pinned to the page once adopted.
   */
  pageImage(
    scope: ToolScope,
    c: { url: string; rawUrl: string | undefined; pageUrl: string },
  ): string | undefined {
    const pageKey = requestKey(c.pageUrl);
    if (!pageKey) return undefined;
    const pinned = this.pinnedPage(scope, c.pageUrl);
    if (pinned !== undefined) return pinned || undefined;
    const handle = this.candidate(scope, c);
    if (handle) this.candidates.get(scope.runId)?.pages.set(pageKey, handle);
    return handle;
  }

  /**
   * The handle this run adopted for a page (its final address as requested), looked up before any of the page's
   * candidates (review r9: a re-read whose page names no picture any more still gets it). Undefined: none adopted;
   * "": adopted, but the run may not add pictures now.
   */
  pinnedPage(scope: ToolScope, pageUrl: string): string | undefined {
    const pageKey = requestKey(pageUrl);
    const run = this.candidates.get(scope.runId);
    const pinned = pageKey ? run?.pages.get(pageKey) : undefined;
    if (!pinned || !run?.byHandle.has(pinned)) return undefined;
    return this.denial(scope) ? "" : pinned;
  }

  /**
   * A candidate of the run (step 1): validated (`validate`), then published — its handle. The same picture of the same
   * page again: the same handle.
   */
  candidate(
    scope: ToolScope,
    c: { url: string; rawUrl: string | undefined; pageUrl: string },
  ): string | undefined {
    const v = this.validate(scope, c);
    return v ? this.publish(scope, v) : undefined;
  }

  /** Whether `publish` would give a handle now: the run alive, and the same candidate's handle or a free one. */
  private publishable(scope: ToolScope, v: { url: string; pageUrl: string }): boolean {
    if (!this.o.alive(scope)) return false;
    const run = this.candidates.get(scope.runId);
    if (!run) return true;
    return run.byKey.has(`${v.url}\n${v.pageUrl}`) || run.next <= WEB_IMAGE_CHECKS.candidatesPerRun;
  }

  /**
   * A validated candidate published in the run (its handle), or undefined when the run was stopped or has its
   * candidates already. Nothing else creates a candidate: a caller that must do something first (register a source)
   * validates, does it, then publishes — a failure in between leaves nothing behind.
   */
  private publish(scope: ToolScope, v: { url: string; raw: string[]; pageUrl: string }): string | undefined {
    const { url, raw, pageUrl } = v;
    let run = this.candidates.get(scope.runId);
    if (!run) {
      const off = this.o.onStop(scope, () => this.forget(scope.runId));
      // Stopped already (onStop ran `forget` at once): nothing is kept.
      if (!this.o.alive(scope)) {
        off();
        return undefined;
      }
      run = { at: this.now(), byHandle: new Map(), byKey: new Map(), next: 1, pages: new Map(), off };
      this.candidates.set(scope.runId, run);
      this.bound();
    }
    const key = `${url}\n${pageUrl}`;
    const known = run.byKey.get(key);
    if (known) return known;
    if (run.next > WEB_IMAGE_CHECKS.candidatesPerRun) return undefined;
    const handle = `w${run.next++}`;
    run.byHandle.set(handle, {
      handle,
      userId: scope.userId,
      conversationId: scope.conversationId,
      url,
      raw,
      pageUrl,
      site: cut(siteOfUrl(pageUrl), 200),
    });
    run.byKey.set(key, handle);
    return handle;
  }

  /**
   * One search-google image result (#307, replan RZ2·RZ3): its handle and its page's host, or undefined — then the
   * result is left out whole. In this order, before anything is stored:
   * 1. the executor's verdict on the result as the skill printed it (`raw`, `rawImagesOf`) — none, or refused: no
   *    handle (fail closed);
   * 2. the page link is eligible: a public http(s) page (the URL check), normalized without its fragment and not the
   *    picture or its thumbnail, no secret and no masking marker in it as printed or as normalized, short enough to
   *    keep once masked;
   * 3. the picture's checks (`validate`, its raw address carried for the check before the attach);
   * 4. the page registered as a source from the server's own values (its address, its host as title and site);
   * 5. only then the handle published (`publish`) — a failed or throwing registration leaves no candidate.
   */
  searchImage(
    scope: ToolScope,
    provider: string,
    hit: ImageHit,
    raw: RawImage | undefined,
  ): { handle: string; domain: string } | undefined {
    if (!raw || raw.refused || raw.url === undefined) return undefined;
    const web = this.o.web();
    if (!web) return undefined;
    // Eligibility on the raw values first (review r8: `requestKey` would drop user information), identity after.
    const rawLink = typeof hit.item.link === "string" ? hit.item.link : "";
    const rawImage = typeof hit.item.imageUrl === "string" ? hit.item.imageUrl : "";
    const rawThumb = typeof hit.item.thumbnailUrl === "string" ? hit.item.thumbnailUrl : "";
    if (!checkUrl(rawLink).ok || !checkUrl(rawImage).ok) return undefined;
    // A masking marker in any of its three addresses — page, picture, thumbnail (review r9): it carried a secret.
    if (masked(rawLink) || masked(rawImage) || masked(rawThumb) || carriesSecret([rawLink])) return undefined;
    const v = this.validate(scope, { url: rawImage, rawUrl: raw.url, pageUrl: rawLink });
    if (!v) return undefined;
    const pageUrl = v.pageUrl;
    // Whether it can be published at all (the run alive; its handle again, or a free one) — before the source is
    // registered: a result that would get no handle leaves no source either (review r5).
    if (!this.publishable(scope, v)) return undefined;
    // The source first; the handle only once it is there (a failure — or a throw — leaves no candidate behind).
    const site = siteOfUrl(pageUrl);
    let id: string | undefined;
    try {
      // Its own kind of source row (`IMAGE_PROVIDER_SUFFIX`): never a web search's row of the same link, nor reused by one.
      id = web.registerHit(
        `${provider}${IMAGE_PROVIDER_SUFFIX}`,
        { url: pageUrl, title: site, site },
        scope,
      )?.id;
    } catch {
      id = undefined;
    }
    if (!id) return undefined;
    const handle = this.publish(scope, v);
    return handle ? { handle, domain: site } : undefined;
  }

  /** A run's candidates and answers gone (its tokens were revoked: it ended). */
  forget(runId: string): void {
    const run = this.candidates.get(runId);
    run?.off();
    this.candidates.delete(runId);
    this.perRun.delete(runId);
    this.turns.delete(runId);
    for (const k of [...this.done.keys()]) if (k.startsWith(`${runId}\n`)) this.done.delete(k);
  }

  /** Bounded like the MCP service's per-run maps: runs older than a run can live go. */
  private bound(): void {
    if (this.candidates.size <= 500) return;
    const t = this.now();
    for (const [id, r] of this.candidates) if (t - r.at > 6 * 3600_000) this.forget(id);
  }

  /** The run's reply message (the run open, the conversation the token's user's own), or undefined. */
  private replyOf(scope: ToolScope): string | undefined {
    const r = this.o.db
      .select({ ownerId: conversations.ownerId, messageId: runs.assistantMessageId, endedAt: runs.endedAt })
      .from(runs)
      .innerJoin(conversations, eq(conversations.id, runs.conversationId))
      .where(and(eq(runs.id, scope.runId), eq(runs.conversationId, scope.conversationId)))
      .get();
    return r && r.ownerId === scope.userId && r.endedAt === null ? r.messageId : undefined;
  }

  private runOpen(scope: ToolScope): boolean {
    const r = this.o.db.select({ endedAt: runs.endedAt }).from(runs).where(eq(runs.id, scope.runId)).get();
    return !!r && r.endedAt === null;
  }

  /**
   * `web_image_attach` (step 2–5). Codes: `web_bad_input`, `web_not_allowed`, `web_image_unavailable`,
   * `web_image_refused` (the turn's user message refuses pictures — `denial`), `web_image_none` (no such handle in
   * this run), `web_image_limit` (the answer has its 3), `web_image_file_limit` (the conversation's files are full),
   * the fetch's own (`web_blocked`, `web_http_error`, `web_too_large`, …) and `web_secret_blocked` (the caller shows it
   * as `web_blocked`).
   */
  async attach(scope: ToolScope, raw: Record<string, unknown>): Promise<SkillResult> {
    const parsed = z.strictObject(WEB_IMAGE_ATTACH_TOOL.input).safeParse(raw);
    if (!parsed.success) return { ok: false, code: "web_bad_input" };
    const input = parsed.data as { image: string; caption: string };
    const denied = this.denial(scope);
    if (denied) return { ok: false, code: denied };
    const decoder = this.decoder();
    const web = this.o.web();
    const files = this.o.files();
    if (!decoder || !web || !files) return { ok: false, code: "web_image_unavailable" };
    if (!this.o.alive(scope)) return { ok: false, code: "web_not_allowed" };
    const messageId = this.replyOf(scope);
    if (!messageId) return { ok: false, code: "web_not_allowed" };
    const cand = this.candidates.get(scope.runId)?.byHandle.get(input.image);
    if (!cand || cand.userId !== scope.userId || cand.conversationId !== scope.conversationId)
      return { ok: false, code: "web_image_none" };
    const key = `${scope.runId}\n${cand.handle}`;
    // The same picture again: the same answer — masked again for secrets registered since it was made.
    const done = this.done.get(key);
    if (done) return { ok: true, output: scrubKnownDeep(done, { tail: false }) };
    const pending = this.inflight.get(key);
    if (pending) return pending;
    // The answer's pictures and a place among the conversation's files — held before the first wait.
    const used = this.perRun.get(scope.runId) ?? 0;
    if (used >= WEB_IMAGE_LIMITS.perAnswer) return { ok: false, code: "web_image_limit" };
    const held = this.filesInFlight.get(scope.conversationId) ?? 0;
    if (files.placesTaken(scope.conversationId) + held >= FILE_LIMITS.perConversation)
      return { ok: false, code: "web_image_file_limit" };
    this.perRun.set(scope.runId, used + 1);
    this.filesInFlight.set(scope.conversationId, held + 1);
    let stored = false;
    const p = this.fetchAndStore(scope, cand, input.caption, messageId, { decoder, web, files })
      .then((r) => {
        if (r.ok) {
          stored = true;
          this.done.set(key, r.output as Attached);
        }
        return r;
      })
      .finally(() => {
        this.inflight.delete(key);
        const left = (this.filesInFlight.get(scope.conversationId) ?? 1) - 1;
        if (left > 0) this.filesInFlight.set(scope.conversationId, left);
        else this.filesInFlight.delete(scope.conversationId);
        if (!stored && this.candidates.has(scope.runId)) {
          const n = (this.perRun.get(scope.runId) ?? 1) - 1;
          if (n > 0) this.perRun.set(scope.runId, n);
          else this.perRun.delete(scope.runId);
        }
      });
    this.inflight.set(key, p);
    return p;
  }

  private async fetchAndStore(
    scope: ToolScope,
    cand: Candidate,
    caption: string,
    messageId: string,
    t: { decoder: ImageDecoder; web: WebService; files: FileStore },
  ): Promise<SkillResult> {
    // Checked again right before anything goes out (a secret registered since the candidate was taken).
    if (carriesSecret([...cand.raw, ...urlTexts(cand.url)])) return { ok: false, code: "web_secret_blocked" };
    if (!(await this.ensureReady(t.decoder))) return { ok: false, code: "web_image_unavailable" };
    // Asked before every hop is requested, before the decode, and inside the file lock right before the store:
    // the run still open and the account still an active adult (확정 3 — an account made a youth one meanwhile
    // stores nothing).
    const alive = () => {
      try {
        return (
          this.o.alive(scope) &&
          this.adult(scope.userId) &&
          this.runOpen(scope) &&
          this.candidates.has(scope.runId)
        );
      } catch {
        return false;
      }
    };
    if (!alive()) return { ok: false, code: "web_not_allowed" };
    const fetched = await t.web.fetchImage(cand.url, alive);
    if (!fetched.ok) return fetched;
    const source = checkSource(fetched.bytes, fetched.kind);
    if (!source.ok) return source;
    if (!alive()) return { ok: false, code: "web_not_allowed" };
    // The run stopped meanwhile (its token revoked): the decode is killed at once.
    const stop = new AbortController();
    const off = this.o.onStop(scope, () => stop.abort());
    let out: DecodeResult;
    try {
      out = await t.decoder.reencode(source, stop.signal);
    } finally {
      off();
    }
    if (!out.ok) {
      // The decoder itself failed (not this picture): the tool is withdrawn until its check succeeds again.
      if (out.code === "web_image_unavailable") {
        this.readyState = undefined;
        void this.ensureReady(t.decoder);
      }
      return out;
    }
    if (!alive()) return { ok: false, code: "web_not_allowed" };
    const tmp = t.files.tempFile();
    let figure: number | undefined;
    try {
      fs.writeFileSync(tmp, out.bytes, { flag: "wx", mode: 0o600 });
      const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, "").slice(0, 15);
      await t.files.addGenerated({
        userId: scope.userId,
        conversationId: scope.conversationId,
        messageId,
        name: `web-image-${stamp}.${out.kind}`,
        kind: out.kind,
        bytes: out.bytes.length,
        sha256: crypto.createHash("sha256").update(out.bytes).digest("hex"),
        tmp,
        guard: alive,
        commit: (row) => {
          figure = this.store.insert(row, {
            caption: cut(caption.replace(/\s+/g, " ").trim(), WEB_IMAGE_LIMITS.captionChars),
            site: cand.site,
            pageUrl: cand.pageUrl,
            width: out.width,
            height: out.height,
          });
          // What the answer's part will carry must be a valid one (else nothing is stored).
          const stored = figure === undefined ? undefined : this.store.get(row.id);
          return !!stored && FileFigure.safeParse(figureOf(stored)).success;
        },
      });
    } catch (e) {
      if (e instanceof FileLimitError) return { ok: false, code: "web_image_file_limit" };
      if (e instanceof FileAddCancelledError)
        return { ok: false, code: alive() ? "web_image_limit" : "web_not_allowed" };
      if ((e as { code?: unknown }).code === "SQLITE_CONSTRAINT_FOREIGNKEY")
        return { ok: false, code: "web_not_allowed" };
      throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return {
      ok: true,
      output: {
        figure: figure!,
        marker: figureMarker(figure!),
        width: out.width,
        height: out.height,
        site: scrubKnown(cand.site),
        note: ATTACH_NOTE,
      } satisfies Attached,
    };
  }
}
