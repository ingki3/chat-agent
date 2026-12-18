// Names of zip entries as a person sees them (#372). An entry's name is bytes: with the UTF-8 flag (bit 11) they are
// UTF-8; without it they are whatever the tool that made the zip used — UTF-8 again on most systems today, CP949 on
// Korean Windows. So: UTF-8 when the bytes are valid UTF-8, else CP949, else `항목 N.<extension>` (N: the entry's
// place in the zip). No dependency: Node's `TextDecoder('euc-kr')` reads KS X 1001 (the 2,350 common syllables,
// hanja, symbols) but passes CP949's extension area through as stray bytes without an error (measured on Node 22 —
// `8C 63` '똠' came out as U+008C U+0063). That area is the 8,822 Hangul syllables KS X 1001 lacks, in Unicode
// order, over the code points 0x8141–0xC652 (lead 0x81–0xA0 with trail 0x41–0x5A, 0x61–0x7A, 0x81–0xFE; lead
// 0xA1–0xC6 with trail 0x41–0x5A, 0x61–0x7A, 0x81–0xA0), so the table is made from the decoder itself (a test checks
// it against a reference digest of Python's `cp949` codec).

const utf8 = new TextDecoder("utf-8", { fatal: true });
const ksx = new TextDecoder("euc-kr", { fatal: true });
/** KS X 1001:1998's two additions, which Node's EUC-KR table lacks: € and ®. */
const KSX_1998 = new Map([
  [0xa2e6, 0x20ac],
  [0xa2e7, 0x00ae],
]);

/** The trail bytes of an extension-area lead. */
const trailsOf = (lead) => {
  const t = [];
  for (let b = 0x41; b <= 0x5a; b++) t.push(b);
  for (let b = 0x61; b <= 0x7a; b++) t.push(b);
  for (let b = 0x81; b <= (lead < 0xa1 ? 0xfe : 0xa0); b++) t.push(b);
  return t;
};

let extension;
/** CP949's extension area: `lead << 8 | trail` → code point (made once, on first use). */
export function cp949Extension() {
  if (extension) return extension;
  const common = new Set();
  for (let lead = 0xb0; lead <= 0xc8; lead++)
    for (let trail = 0xa1; trail <= 0xfe; trail++) {
      let s;
      try {
        s = ksx.decode(Uint8Array.of(lead, trail));
      } catch {
        continue;
      }
      const c = s.codePointAt(0);
      if (s.length === 1 && c >= 0xac00 && c <= 0xd7a3) common.add(c);
    }
  const rest = [];
  for (let c = 0xac00; c <= 0xd7a3; c++) if (!common.has(c)) rest.push(c);
  extension = new Map();
  let i = 0;
  for (let lead = 0x81; lead <= 0xc6 && i < rest.length; lead++)
    for (const trail of trailsOf(lead)) {
      if (i >= rest.length) break;
      extension.set((lead << 8) | trail, rest[i++]);
    }
  return extension;
}

/** `bytes` read as CP949, or undefined when they are not CP949 (an unknown pair, a lone lead byte). */
export function decodeCp949(bytes) {
  const ext = cp949Extension();
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i];
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i++;
      continue;
    }
    if (i + 1 >= bytes.length || b === 0x80 || b === 0xff) return undefined;
    const t = bytes[i + 1];
    const added = KSX_1998.get((b << 8) | t);
    if (added !== undefined) out += String.fromCodePoint(added);
    else if (b >= 0xa1 && t >= 0xa1 && t <= 0xfe) {
      // KS X 1001: the decoder knows it (and throws on a pair it has no character for).
      let s;
      try {
        s = ksx.decode(Uint8Array.of(b, t));
      } catch {
        return undefined;
      }
      const c = s.codePointAt(0);
      // One real character: not a C1 control (a pair the decoder passed through), not the user-defined rows (0xC9xx,
      // 0xFExx — private-use code points, no character of CP949).
      if (Array.from(s).length !== 1 || c < 0xa0 || (c >= 0xe000 && c <= 0xf8ff)) return undefined;
      out += s;
    } else {
      const c = ext.get((b << 8) | t);
      if (c === undefined) return undefined;
      out += String.fromCodePoint(c);
    }
    i += 2;
  }
  return out;
}

/** The extension of an entry's last path segment, if it is plain (ASCII letters and digits, at most 10). */
function asciiExtension(bytes) {
  const s = Buffer.from(bytes).toString("latin1");
  const base = s.slice(s.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  return /^[A-Za-z0-9]{1,10}$/.test(ext) ? ext.toLowerCase() : "";
}

/**
 * The name of entry `index` (0-based place in the central directory) as a person sees it: the whole path, which the
 * server cuts to its last segment. With the UTF-8 flag the bytes must be UTF-8; without it they may be either
 * encoding. A name neither encoding reads is `항목 N.<extension>`.
 */
export function entryName(raw, flagUtf8, index) {
  const bytes = raw instanceof Uint8Array ? raw : Buffer.from(raw);
  try {
    return utf8.decode(bytes);
  } catch {
    // not UTF-8
  }
  if (!flagUtf8) {
    const k = decodeCp949(bytes);
    if (k !== undefined) return k;
  }
  const ext = asciiExtension(bytes);
  return `항목 ${index + 1}${ext ? `.${ext}` : ""}`;
}

/**
 * Entries an OS adds to a zip, and folder entries: left out without a word (#372 C8). `path` is the entry's name as
 * the ZIP reader has it — the ASCII these rules look at is the same bytes in any encoding.
 */
export function isQuietEntry(path) {
  if (path.endsWith("/")) return true;
  const segments = path.split("/");
  if (segments[0] === "__MACOSX") return true;
  const base = segments.at(-1);
  return base.startsWith("._") || base === ".DS_Store" || base.toLowerCase() === "thumbs.db";
}
