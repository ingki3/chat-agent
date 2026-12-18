// ZIP reader of the extractor (#48) for the Office formats (DOCX, XLSX, PPTX). No dependency: the central
// directory is read here and each entry is inflated by Node's zlib with a hard output limit — the number of bytes
// an entry *says* it holds is checked before anything is inflated, and the inflater itself stops at that number,
// so an entry whose header lies (a zip bomb that claims 1 KB) cannot produce more. Nothing is ever written to
// disk, and an entry name that could point outside the archive (`../`, `/abs`, `C:`, `\`) refuses the whole file
// (zip slip): an archive that holds one is not a document we read.
//
// Refused: ZIP64 (any of its marks — #372 review 1: the end records, a central entry, a local header, an extra
// field; a locator only where one can be — after the directory, pointing to a ZIP64 end record: review 2),
// multi-disk archives (the end record or an entry's own disk; a split archive's first volume), encrypted entries, methods other than
// stored/deflate, duplicate names, a central directory other than as long as the end record says, entries whose
// local header or data lie outside the archive's data or overlap each other, sizes or CRC-32 that do not match. The
// structure is checked for every entry when the archive is opened, whether the entry is ever read or not; an
// entry's own CRC and size only when it is read.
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
/** The ZIP64 end of central directory locator, right before the end record of a ZIP64 archive. */
const ZIP64_LOCATOR = 0x07064b50;
/** The ZIP64 end of central directory record the locator points to. */
const ZIP64_END = 0x06064b50;
/** The ZIP64 extended information extra field. */
const ZIP64_EXTRA = 0x0001;
/** The first bytes of a split or spanned archive's first volume (APPNOTE 8.5.3). */
const SPLIT = 0x08074b50;
/** A digital signature record, which may close the central directory (APPNOTE 4.3.13). */
const DIGITAL_SIGNATURE = 0x05054b50;

/**
 * Where an archive's end record is (#372 review 2): the one whose comment reaches the end of the bytes — a comment
 * may hold the record's own signature — or else the last one whose comment lies inside them; -1 when there is none.
 */
export function findEndRecord(buf) {
  let inside = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) !== EOCD) continue;
    const end = i + 22 + buf.readUInt16LE(i + 20);
    if (end === buf.length) return i;
    if (inside < 0 && end <= buf.length) inside = i;
  }
  return inside;
}

/**
 * A ZIP64 locator at `at` (#372 review 2): its signature, after the central directory (`cdEnd`) — not bytes of the
 * directory itself, as the last entry's name, extra field or comment may be — and pointing to a ZIP64 end record
 * before it.
 */
function zip64LocatorAt(buf, at, cdEnd) {
  if (at < cdEnd || buf.readUInt32LE(at) !== ZIP64_LOCATOR) return false;
  const record = buf.readBigUInt64LE(at + 8);
  if (record < BigInt(cdEnd) || record + 56n > BigInt(at)) return false;
  return buf.readUInt32LE(Number(record)) === ZIP64_END;
}

/** Whether an extra field area holds a ZIP64 field (read as id/size pairs; an area that is not one stops the look). */
function hasZip64Extra(buf, from, length) {
  const end = from + length;
  for (let q = from; q + 4 <= end;) {
    const id = buf.readUInt16LE(q);
    const size = buf.readUInt16LE(q + 2);
    if (q + 4 + size > end) return false;
    if (id === ZIP64_EXTRA) return true;
    q += 4 + size;
  }
  return false;
}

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
  // The end record is in the last 64 KiB + 22 bytes (its comment is at most 65535 bytes). None, and the split
  // signature first: the first volume of an archive split in several (its end record is in the last one).
  const eocd = findEndRecord(buf);
  if (eocd < 0) throw refuse("extract_zip_invalid", buf.readUInt32LE(0) === SPLIT ? "split" : "damaged");
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const countHere = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  // ZIP64 (its 0xFFFF / 0xFFFFFFFF markers, or its locator right before this record) and spanned archives are not read.
  if (
    count === 0xffff ||
    countHere === 0xffff ||
    disk === 0xffff ||
    cdDisk === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    (eocd >= 20 && zip64LocatorAt(buf, eocd - 20, cdOffset + cdSize))
  )
    throw refuse("extract_zip_invalid", "zip64");
  if (disk !== 0 || cdDisk !== 0 || countHere !== count) throw refuse("extract_zip_invalid", "split");
  if (count > limits.maxEntries) throw refuse("extract_too_large", "entries");
  // The directory lies where the record says (and the record's comment inside the bytes: `findEndRecord`).
  if (cdOffset + cdSize > eocd) throw refuse("extract_zip_invalid", "damaged");

  const entries = new Map();
  const listed = [];
  let declared = 0;
  let p = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cdEnd || buf.readUInt32LE(p) !== CEN) throw refuse("extract_zip_invalid", "damaged");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const entryCommentLen = buf.readUInt16LE(p + 32);
    const diskStart = buf.readUInt16LE(p + 34);
    const local = buf.readUInt32LE(p + 42);
    const end = p + 46 + nameLen + extraLen + entryCommentLen;
    if (end > cdEnd) throw refuse("extract_zip_invalid", "damaged");
    const zip64Extra = hasZip64Extra(buf, p + 46 + nameLen, extraLen);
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
    if (
      csize === 0xffffffff ||
      usize === 0xffffffff ||
      local === 0xffffffff ||
      diskStart === 0xffff ||
      zip64Extra
    )
      throw refuse("extract_zip_invalid", "zip64");
    // The entry starts on another disk: part of a spanned archive.
    if (diskStart !== 0) throw refuse("extract_zip_invalid", "split");
    if (method === 0 && csize !== usize) throw refuse("extract_zip_invalid", "damaged");
    if (usize > limits.maxEntryBytes) throw refuse("extract_too_large", "entry_size");
    if (usize > 1024 * 1024 && usize / Math.max(1, csize) > limits.maxRatio)
      throw refuse("extract_too_large", "ratio");
    declared += usize;
    // Its local header, for every entry (read later or never): in the data area, not ZIP64, its data inside too.
    if (local + 30 > cdOffset || buf.readUInt32LE(local) !== LOC)
      throw refuse("extract_zip_invalid", "damaged");
    const lName = buf.readUInt16LE(local + 26);
    const lExtra = buf.readUInt16LE(local + 28);
    const start = local + 30 + lName + lExtra;
    if (start > cdOffset) throw refuse("extract_zip_invalid", "damaged");
    if (
      buf.readUInt32LE(local + 18) === 0xffffffff ||
      buf.readUInt32LE(local + 22) === 0xffffffff ||
      hasZip64Extra(buf, local + 30 + lName, lExtra)
    )
      throw refuse("extract_zip_invalid", "zip64");
    if (start + csize > cdOffset) throw refuse("extract_zip_invalid", "damaged");
    entries.set(name, { method, crc, csize, usize, local, start });
    listed.push({ name, raw, utf8, usize, csize, dir: name.endsWith("/") });
  }
  // The directory is exactly as long as the end record says — a digital signature record may close it.
  if (p + 6 <= cdEnd && buf.readUInt32LE(p) === DIGITAL_SIGNATURE) p += 6 + buf.readUInt16LE(p + 4);
  if (p !== cdEnd) throw refuse("extract_zip_invalid", "damaged");
  // No two entries share bytes (a local header and its data): one archive, one place for each.
  const spans = [...entries.values()].sort((a, b) => a.local - b.local);
  for (let k = 1; k < spans.length; k++)
    if (spans[k].local < spans[k - 1].start + spans[k - 1].csize)
      throw refuse("extract_zip_invalid", "damaged");
  if (declared > limits.maxTotalBytes) throw refuse("extract_too_large", "total");

  let total = 0;
  const read = (name) => {
    const e = entries.get(name);
    if (!e) return undefined;
    // Its place was checked when the archive was opened.
    const data = buf.subarray(e.start, e.start + e.csize);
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
