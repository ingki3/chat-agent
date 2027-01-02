import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { runIsolated, type RunIsolatedOptions } from "../isolation/sandbox.js";
import { decodeVerdict, makeSpeechWorkdir, removeSpeechWorkdir, speechTools } from "./speech-audio.js";
import { imageSize, MAX_PARTS, stripImage } from "./strip.js";

/**
 * A phone's photo is often stored lying down, with a note of which side is up (EXIF orientation, 1–8). `strip.ts`
 * drops that note with everything else, so a picture that leaves this server is first turned the way the screen shows
 * it (#743): its pixels written anew by ffmpeg in the sandbox. One without a note (or with "1") never comes here.
 */
type Kind = "png" | "jpg" | "webp";

/** What each orientation asks of the stored pixels (ffmpeg filters); 1: nothing. */
const TURNS: Readonly<Record<number, string>> = {
  2: "hflip",
  3: "hflip,vflip",
  4: "vflip",
  5: "transpose=0",
  6: "transpose=1",
  7: "transpose=3",
  8: "transpose=2",
};

const UPRIGHT_LIMITS = { timeoutMs: 15_000, memoryBytes: 1024 * 1024 * 1024 } as const;
/** Before an EXIF segment's block, and one byte more (any, as Chrome reads it). */
const EXIF = Buffer.from("Exif\0", "latin1");

/**
 * The orientation the picture asks for, read as Chrome reads it (Safari agrees on all but oddly written files); 1
 * when it has none that can be read. WebP: always 1 — Safari turns one, Chrome does not.
 */
export function orientationOf(b: Buffer, kind: Kind): number {
  try {
    const exif = kind === "jpg" ? jpegExif(b) : kind === "png" ? pngExif(b) : undefined;
    return exif ? tiffOrientation(exif) : 1;
  } catch {
    return 1; // cut short
  }
}

/** The first EXIF segment before the pixels (one too short for a TIFF head is none). */
function jpegExif(b: Buffer): Buffer | undefined {
  let p = 2;
  for (let n = 0; n < MAX_PARTS && b[p] === 0xff; n++) {
    const m = b[p + 1]!;
    if (m === 0xda || m === 0xd9) return undefined;
    if (m === 0xff || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      p += m === 0xff ? 1 : 2; // a fill byte, a marker without data
      continue;
    }
    const end = p + 2 + b.readUInt16BE(p + 2);
    if (m === 0xe1 && end - p >= 18 && b.subarray(p + 4, p + 9).equals(EXIF)) return b.subarray(p + 10, end);
    p = end;
  }
  return undefined;
}

/** The first `eXIf` chunk before the pixels, its checksum right (the browsers drop another). */
function pngExif(b: Buffer): Buffer | undefined {
  let p = 8;
  for (let n = 0; n < MAX_PARTS; n++) {
    const end = p + 8 + b.readUInt32BE(p);
    const type = b.toString("latin1", p + 4, p + 8);
    if (type === "IDAT" || type === "IEND") return undefined;
    if (type === "eXIf" && zlib.crc32(b.subarray(p + 4, end)) === b.readUInt32BE(end))
      return b.subarray(p + 8, end);
    p = end + 4;
  }
  return undefined;
}

/** The first usable orientation (0x0112, one SHORT, 1–8) in the first directory of a TIFF block. */
function tiffOrientation(t: Buffer): number {
  const order = t.toString("latin1", 0, 2);
  if (order !== "II" && order !== "MM") return 1;
  const le = order === "II";
  const u16 = (p: number) => (le ? t.readUInt16LE(p) : t.readUInt16BE(p));
  const u32 = (p: number) => (le ? t.readUInt32LE(p) : t.readUInt32BE(p));
  if (u16(2) !== 42) return 1;
  const dir = u32(4);
  for (let i = 0, count = u16(dir); i < count; i++) {
    const e = dir + 2 + i * 12;
    u32(e + 8); // the whole entry is there
    if (u16(e) !== 0x0112 || u16(e + 2) !== 3 || u32(e + 4) !== 1) continue;
    const value = u16(e + 8);
    if (value >= 1 && value <= 8) return value;
  }
  return 1;
}

/** Turns a stripped picture as `orientation` asks; undefined: it could not be (never the picture as it was). */
export type Upright = (
  p: { kind: Kind; data: Buffer; width: number; height: number; orientation: number },
  o: { maxBytes: number; signal?: AbortSignal | undefined },
) => Promise<{ mediaType: string; data: Buffer; width: number; height: number } | undefined>;

type Tool = { exe: string; trusted: string[] };

/** The ffmpeg run of one turn (exported for tests): the first picture only, at its full size. */
export function uprightOptions(
  tool: Tool,
  job: { input: string; output: string; orientation: number; maxBytes: number },
): RunIsolatedOptions {
  const outDir = path.dirname(job.output);
  return {
    command: tool.exe,
    args: [
      ...["-nostdin", "-hide_banner", "-nostats", "-v", "error", "-xerror", "-err_detect", "explode"],
      ...["-noautorotate", "-f", "image2", "-pattern_type", "none", "-i", job.input],
      ...["-frames:v", "1", "-map_metadata", "-1", "-vf", TURNS[job.orientation]!],
      ...(job.output.endsWith(".jpg") ? ["-c:v", "mjpeg", "-q:v", "3"] : ["-c:v", "png"]),
      // A little over its limit at most (checked again after).
      ...["-fs", String(job.maxBytes + 1), "-f", "image2", "-update", "1", job.output],
    ],
    cwd: outDir,
    env: { HOME: outDir, LANG: "en_US.UTF-8" },
    read: [path.dirname(job.input)],
    write: [outDir],
    trusted: tool.trusted,
    network: "none",
    noFlagChanges: true,
    timeoutMs: UPRIGHT_LIMITS.timeoutMs,
    maxRssBytes: UPRIGHT_LIMITS.memoryBytes,
    maxOutputBytes: 64 * 1024,
  };
}

/** `audio_transcribe`'s ffmpeg, sandboxed (macOS only); undefined without it. */
export function sandboxedUpright(o: {
  dataDir: string;
  ffmpegPath?: string | undefined;
  platform?: NodeJS.Platform;
}): Upright | undefined {
  const tools = speechTools(o.ffmpegPath, o.dataDir, o.platform);
  return tools && uprightBy(tools.ffmpeg, o.dataDir);
}

/** Turning by this ffmpeg (exported for tests, which stand in for the run). */
export function uprightBy(tool: Tool, dataDir: string, run = runIsolated): Upright {
  return async (p, o) => {
    let dir: string | undefined;
    try {
      dir = makeSpeechWorkdir(dataDir);
      const kind = p.kind === "jpg" ? "jpg" : "png";
      const input = path.join(dir, "in", `in.${p.kind}`);
      const output = path.join(dir, "out", `out.${kind}`);
      fs.writeFileSync(input, p.data, { flag: "wx", mode: 0o600 });
      const r = await run({
        ...uprightOptions(tool, { input, output, orientation: p.orientation, maxBytes: o.maxBytes }),
        ...(o.signal ? { signal: o.signal } : {}),
      });
      const st = fs.lstatSync(output, { throwIfNoEntry: false });
      if (decodeVerdict(r) !== "ok" || !st?.isFile() || st.nlink !== 1 || st.size > o.maxBytes)
        return undefined;
      const data = stripImage(fs.readFileSync(output), kind);
      const size = data && imageSize(data, kind);
      const [width, height] = p.orientation > 4 ? [p.height, p.width] : [p.width, p.height];
      if (!data || size?.width !== width || size.height !== height) return undefined;
      return { mediaType: kind === "jpg" ? "image/jpeg" : "image/png", data, width, height };
    } catch {
      return undefined;
    } finally {
      if (dir) removeSpeechWorkdir(dir);
    }
  };
}
