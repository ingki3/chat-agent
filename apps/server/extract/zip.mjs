// ZIP reader of the extractor (#48) for the Office formats (DOCX, XLSX, PPTX). No dependency: the central
// directory is read here and each entry is inflated by Node's zlib with a hard output limit — the number of bytes
// an entry *says* it holds is checked before anything is inflated, and the inflater itself stops at that number,
// so an entry whose header lies (a zip bomb that claims 1 KB) cannot produce more. Nothing is ever written to
// disk, and an entry name that could point outside the archive (`../`, `/abs`, `C:`, `\`) refuses the whole file
// (zip slip): an archive that holds one is not a document we read.
//
// Refused: ZIP64 (any of its marks — #372 review 1: the end record, a central entry, a local header, an extra field;
// its own end records, as anything between the central directory and the end record: review 3), multi-disk archives
// (the end record or an entry's own disk), encrypted entries, methods other than stored/deflate, duplicate paths (the
// same name bytes whatever the UTF-8 flag says: review 3 — and, for the readers that look entries up by name, the same
// read name), an end-record signature with no whole record after it (review 4), a central directory that is not as
// long as the end record says, does not end right where the end record starts or does not hold as many entries as it
// counts (walked by their lengths before the count is believed: review 5), entries whose local header or data lie
// outside the archive's data or overlap each other, sizes or CRC-32 that do not match. The structure is checked for every entry when the archive is opened, whether the entry is ever
// read or not; an entry's own CRC and size only when it is read.
//
// The zip receiver (#372, unzip.mjs) reads its archives through this same reader: every refusal carries one fixed
// `reason` (below), and `entries` lists what the central directory says of each entry (its name's own bytes too). The
// stricter structure checks apply to the extractor and `xlsx_fill` as well (docs/decisions/isolation.md #48 'ZIP').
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
/** The ZIP64 extended information extra field. */
const ZIP64_EXTRA = 0x0001;
/** A digital signature record, which may close the central directory (APPNOTE 4.3.13). */
const DIGITAL_SIGNATURE = 0x05054b50;

/**
 * Where an archive's end record is: the last end-record signature in the last 64 KiB + 22 bytes (its comment is at
 * most 65535 bytes) — the true last one, however few bytes follow it (review 4: a signature in a comment's last 21
 * bytes was not looked at, and the record before it was read). -1 when there is none. Python's `zipfile` and JSZip
 * (`xlsx_fill`'s writer) take this same signature, so an archive comment holding one is refused by all of them; the
 * upload detector (`detect.ts` `zipEntries`, #22) looks from 22 bytes before the end, as this reader did before.
 */
function findEndRecord(buf) {
  for (let i = buf.length - 4; i >= Math.max(0, buf.length - 22 - 0xffff); i--)
    if (buf.readUInt32LE(i) === EOCD) return i;
  return -1;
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
 * `entries` (#372): in central-directory order, `{ name, raw, utf8, usize, csize, dir }` — `name` read as `names` has
 * it, `raw` the name's own bytes, `utf8` its flag — and `readAt(index)` reads one by its place. `opts.shown(raw, utf8,
 * index)`, when given, is the name a person will see: the length limit then counts its characters (not the bytes of a
 * name read one byte to a character); the path check stays on the bytes. `opts.byPlace` (the zip receiver): entries
 * are told apart by their place, never by a read name — a duplicate is the same name bytes only (review 4: an
 * unflagged CP949 `가/a.txt` and a UTF-8 `°¡/a.txt` read alike one byte to a character), and `names`, `has`, `read`
 * and `info` find nothing.
 */
export function openZip(buf, limits = ZIP_LIMITS, opts = {}) {
  if (buf.length < 22) throw refuse("extract_zip_invalid", "damaged");
  const eocd = findEndRecord(buf);
  // None, or the last signature with no whole record after it — a comment's bytes: refused, as Python's zipfile
  // refuses it (review 4).
  if (eocd < 0 || eocd + 22 > buf.length) throw refuse("extract_zip_invalid", "damaged");
  const commentLen = buf.readUInt16LE(eocd + 20);
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const countHere = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  // ZIP64 (its 0xFFFF / 0xFFFFFFFF markers) and spanned archives are not read.
  if (
    count === 0xffff ||
    countHere === 0xffff ||
    disk === 0xffff ||
    cdDisk === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  )
    throw refuse("extract_zip_invalid", "zip64");
  if (disk !== 0 || cdDisk !== 0 || countHere !== count) throw refuse("extract_zip_invalid", "split");
  // The record holds before its count is believed (review 4: a comment's bytes read as a record were "too many
  // entries"): its comment inside the bytes (review 1), and the directory ending right where the record starts —
  // nothing between them: a ZIP64 archive's own end record and locator are there, whatever they say (review 3).
  if (eocd + 22 + commentLen > buf.length || cdOffset + cdSize !== eocd)
    throw refuse("extract_zip_invalid", "damaged");
  // Then the directory's entries, walked by their own lengths: exactly as many as the record counts, the last one
  // ending where the directory does (a digital signature record may close it). A count the directory does not hold —
  // more or fewer — is damage; only entries that are really there past the limit are too many (review 5: 5,000
  // entries with 5,001 declared were "too many").
  let walked = 0;
  let q = cdOffset;
  while (walked < count && q + 46 <= cdOffset + cdSize && buf.readUInt32LE(q) === CEN) {
    q += 46 + buf.readUInt16LE(q + 28) + buf.readUInt16LE(q + 30) + buf.readUInt16LE(q + 32);
    walked++;
  }
  if (q + 6 <= cdOffset + cdSize && buf.readUInt32LE(q) === DIGITAL_SIGNATURE)
    q += 6 + buf.readUInt16LE(q + 4);
  if (walked !== count || q !== cdOffset + cdSize) throw refuse("extract_zip_invalid", "damaged");
  if (count > limits.maxEntries) throw refuse("extract_too_large", "entries");

  /** Every entry's record, by its place in the directory. */
  const records = [];
  /** Places by read name — the extractor's and `xlsx_fill`'s lookup (not kept by place: `opts.byPlace`). */
  const byName = new Map();
  /** Names by their own bytes (review 3: the same bytes with and without the UTF-8 flag read as two names). */
  const raws = new Set();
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
    const rawKey = raw.toString("latin1");
    if (raws.has(rawKey) || (!opts.byPlace && byName.has(name)))
      throw refuse("extract_zip_invalid", "duplicate");
    raws.add(rawKey);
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
    records.push({ method, crc, csize, usize, local, start });
    if (!opts.byPlace) byName.set(name, i);
    listed.push({ name, raw, utf8, usize, csize, dir: name.endsWith("/") });
  }
  // The directory is exactly as long as the end record says — a digital signature record may close it.
  if (p + 6 <= cdEnd && buf.readUInt32LE(p) === DIGITAL_SIGNATURE) p += 6 + buf.readUInt16LE(p + 4);
  if (p !== cdEnd) throw refuse("extract_zip_invalid", "damaged");
  // No two entries share bytes (a local header and its data): one archive, one place for each.
  const spans = [...records].sort((a, b) => a.local - b.local);
  for (let k = 1; k < spans.length; k++)
    if (spans[k].local < spans[k - 1].start + spans[k - 1].csize)
      throw refuse("extract_zip_invalid", "damaged");
  if (declared > limits.maxTotalBytes) throw refuse("extract_too_large", "total");

  let total = 0;
  const readRecord = (e) => {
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
  const at = (i) => (Number.isInteger(i) ? records[i] : undefined);
  const read = (name) => {
    const e = at(byName.get(name));
    return e ? readRecord(e) : undefined;
  };
  const readAt = (i) => {
    const e = at(i);
    return e ? readRecord(e) : undefined;
  };
  const info = (name) => {
    const e = at(byName.get(name));
    return e ? { crc: e.crc, usize: e.usize } : undefined;
  };
  return { names: [...byName.keys()], entries: listed, has: (n) => byName.has(n), read, readAt, info };
}
