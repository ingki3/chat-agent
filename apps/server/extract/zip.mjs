// ZIP reader of the extractor (#48) for the Office formats (DOCX, XLSX, PPTX). No dependency: the central
// directory is read here and each entry is inflated by Node's zlib with a hard output limit — the number of bytes
// an entry *says* it holds is checked before anything is inflated, and the inflater itself stops at that number,
// so an entry whose header lies (a zip bomb that claims 1 KB) cannot produce more. Nothing is ever written to
// disk, and an entry name that could point outside the archive (`../`, `/abs`, `C:`, `\`) refuses the whole file
// (zip slip): an archive that holds one is not a document we read.
//
// Refused: ZIP64, multi-disk archives, encrypted entries, methods other than stored/deflate, duplicate names,
// entries that overlap the central directory or each other's bounds, sizes or CRC-32 that do not match.
//
// The zip receiver (#372, unzip.mjs) reads its archives through this same reader: every refusal carries one fixed
// `reason` (below) so it can say which rule refused, and `entries` lists what the central directory says of each
// entry (its name's own bytes too). Neither changes what the extractor and `xlsx_fill` get.
import zlib from "node:zlib";
import { ExtractError } from "./errors.mjs";

/** Which rule refused an archive (`ExtractError.reason`, #372). */
export const ZIP_REASONS = [
  "damaged",
  "zip64",
  "split",
  "encrypted",
  "method",
  "duplicate",
  "crc",
  "path",
  "entries",
  "entry_size",
  "ratio",
  "total",
  "bomb",
];
const refuse = (code, reason) => new ExtractError(code, reason);

export const ZIP_LIMITS = {
  /** Entries in the central directory. */
  maxEntries: 5000,
  /** Bytes one entry may hold once inflated. */
  maxEntryBytes: 64 * 1024 * 1024,
  /** Bytes all entries read from one archive may hold together once inflated. */
  maxTotalBytes: 256 * 1024 * 1024,
  /** Inflated / compressed for entries above 1 MiB (an ordinary XML part compresses about 10:1). */
  maxRatio: 400,
};

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const LOC = 0x04034b50;

/** Longest entry name, in characters. */
export const MAX_NAME_CHARS = 1024;

/**
 * An entry path that stays inside the archive: relative, `/`-separated, no `..` or `.` segment, no NUL, no `\\`, no
 * drive letter. Checked on the name as read here — one character per byte for a name without the UTF-8 flag, and
 * the same ASCII bytes for a UTF-8 one — so it is a check of the name's bytes whatever its encoding (#372).
 */
export function safeEntryPath(name) {
  if (!name) return false;
  if (name.includes("\0") || name.includes("\\")) return false;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return false;
  return name.split("/").every((seg) => seg !== ".." && seg !== ".");
}

/** An entry name that stays inside the archive and is not too long (the extractor's rule: both on the name). */
export function safeEntryName(name) {
  return safeEntryPath(name) && name.length <= MAX_NAME_CHARS;
}

/**
 * Resolves a part reference (an OOXML relationship target) against the folder of the part that names it, the way
 * OPC does: `/x/y.xml` from the package root, `../y.xml` one folder up. A reference that leaves the package
 * (more `..` than folders, a scheme, a NUL) throws `extract_path_escape`.
 */
export function resolvePart(baseDir, target) {
  let t = String(target ?? "");
  try {
    t = decodeURIComponent(t);
  } catch {
    throw new ExtractError("extract_path_escape");
  }
  if (!t || t.includes("\0") || t.includes("\\") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(t))
    throw new ExtractError("extract_path_escape");
  const parts = t.startsWith("/") ? [] : baseDir.split("/").filter(Boolean);
  for (const seg of t.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) throw new ExtractError("extract_path_escape");
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

/**
 * Opens an archive held in `buf`. Returns `{ names, entries, has(name), read(name), info(name) }`; `read` inflates
 * one entry (checked sizes, CRC) and counts it against the archive's total; `info` is what the central directory says
 * of an entry (`{ crc, usize }` — checked only once it is read). Every refusal is an `ExtractError` with a fixed code
 * and `reason`. The document worker's `xlsx_fill` (#329) reads workbooks through this same reader.
 *
 * `entries` (#372): in central-directory order, `{ name, raw, utf8, usize, csize, dir }` — `name` as `names` has it,
 * `raw` the name's own bytes, `utf8` its flag. `opts.shown(raw, utf8, index)`, when given, is the name a person will
 * see: the length limit then counts its characters (not the bytes of a name read one byte to a character); the path
 * check stays on the bytes.
 */
export function openZip(buf, limits = ZIP_LIMITS, opts = {}) {
  if (buf.length < 22) throw refuse("extract_zip_invalid", "damaged");
  // The end record is in the last 64 KiB + 22 bytes (its comment is at most 65535 bytes).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--)
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw refuse("extract_zip_invalid", "damaged");
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const countHere = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  // ZIP64 (0xFFFF / 0xFFFFFFFF markers) and spanned archives are not read.
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff)
    throw refuse("extract_zip_invalid", "zip64");
  if (disk !== 0 || cdDisk !== 0 || countHere !== count) throw refuse("extract_zip_invalid", "split");
  if (count > limits.maxEntries) throw refuse("extract_too_large", "entries");
  if (cdOffset + cdSize > eocd) throw refuse("extract_zip_invalid", "damaged");

  const entries = new Map();
  const listed = [];
  let declared = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== CEN) throw refuse("extract_zip_invalid", "damaged");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const end = p + 46 + nameLen + extraLen + commentLen;
    if (end > eocd) throw refuse("extract_zip_invalid", "damaged");
    const raw = buf.subarray(p + 46, p + 46 + nameLen);
    const utf8 = (flags & 0x800) !== 0;
    // Bit 11: UTF-8 names; otherwise CP437 — read as latin1 (the names we look for are ASCII).
    const name = raw.toString(utf8 ? "utf8" : "latin1");
    p = end;
    const tooLong = opts.shown
      ? Array.from(opts.shown(raw, utf8, i)).length > MAX_NAME_CHARS
      : name.length > MAX_NAME_CHARS;
    if (!safeEntryPath(name) || tooLong) throw refuse("extract_path_escape", "path");
    if (entries.has(name)) throw refuse("extract_zip_invalid", "duplicate");
    if (flags & 0x1) throw refuse("extract_zip_invalid", "encrypted");
    if (method !== 0 && method !== 8) throw refuse("extract_zip_invalid", "method");
    if (csize === 0xffffffff || usize === 0xffffffff || local === 0xffffffff)
      throw refuse("extract_zip_invalid", "zip64");
    if (method === 0 && csize !== usize) throw refuse("extract_zip_invalid", "damaged");
    if (usize > limits.maxEntryBytes) throw refuse("extract_too_large", "entry_size");
    if (usize > 1024 * 1024 && usize / Math.max(1, csize) > limits.maxRatio)
      throw refuse("extract_too_large", "ratio");
    declared += usize;
    if (local + 30 > cdOffset) throw refuse("extract_zip_invalid", "damaged");
    entries.set(name, { method, crc, csize, usize, local });
    listed.push({ name, raw, utf8, usize, csize, dir: name.endsWith("/") });
  }
  if (declared > limits.maxTotalBytes) throw refuse("extract_too_large", "total");

  let total = 0;
  const read = (name) => {
    const e = entries.get(name);
    if (!e) return undefined;
    if (buf.readUInt32LE(e.local) !== LOC) throw refuse("extract_zip_invalid", "damaged");
    const lName = buf.readUInt16LE(e.local + 26);
    const lExtra = buf.readUInt16LE(e.local + 28);
    const start = e.local + 30 + lName + lExtra;
    if (start + e.csize > cdOffset) throw refuse("extract_zip_invalid", "damaged");
    const data = buf.subarray(start, start + e.csize);
    let out;
    if (e.method === 0) out = data;
    else {
      try {
        // The inflater stops at the declared size (+1 to see that there is more): a header that lies cannot
        // make it produce more than what was checked above.
        out = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, e.usize + 1) });
      } catch (err) {
        if (err instanceof RangeError || err?.code === "ERR_BUFFER_TOO_LARGE")
          throw refuse("extract_too_large", "bomb");
        throw refuse("extract_zip_invalid", "damaged");
      }
    }
    if (out.length !== e.usize)
      throw out.length > e.usize
        ? refuse("extract_too_large", "bomb")
        : refuse("extract_zip_invalid", "damaged");
    if (zlib.crc32(out) >>> 0 !== e.crc) throw refuse("extract_zip_invalid", "crc");
    total += out.length;
    if (total > limits.maxTotalBytes) throw refuse("extract_too_large", "total");
    return out;
  };
  const info = (name) => {
    const e = entries.get(name);
    return e ? { crc: e.crc, usize: e.usize } : undefined;
  };
  return { names: [...entries.keys()], entries: listed, has: (n) => entries.has(n), read, info };
}
