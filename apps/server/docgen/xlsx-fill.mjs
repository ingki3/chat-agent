// Filling chosen cells of an Excel workbook (#329): the cells the agent named get their values and nothing else of the
// file changes. The workbook is never saved again by a library (that rewrites every part and drops what the library
// does not know — charts, drawings, extensions). Instead:
// - the package is read with the extractor's checked ZIP reader (`openZip`: sizes and ratios before anything is
//   inflated, an inflater that stops at the declared size, CRC, safe names), and **every entry is read once** —
//   damage anywhere refuses the file, and every XML part must be well-formed XML 1.0 in UTF-8 without a DTD;
// - each target sheet is parsed from its bytes a piece at a time (saxes; a sheet may be 100 MiB — its text is never
//   whole in memory) and cut where the named cells are: only those cells are written or inserted, every other byte of
//   the part is copied as it was; the cut part is read back (the written cells, their values, the cell count);
// - the workbook part gets Excel's "recalculate when opened" flag (`calcPr fullCalcOnLoad`), nothing else;
// - JSZip writes the package again with exactly those parts replaced, and the result is opened again before it is
//   handed back: the same entries, every other entry read (CRC) with the same contents, the written parts recorded
//   with the CRC and size of what was read back.
//
// stdin job: `{ kind: "xlsx_fill", fill: { file: base64, overwrite, sheets: [{ sheet, cells: [{ i, row, col, value }] }] } }`.
// Result: the file, `checks: { written, skipped }` and `report: { written: [[i, xml]], skipped: [[i, reason]],
// manualCalc }` — `i` is the server's own number of a cell it asked for, `xml` the exact `<c>` written for it (the
// server checks those against the known secrets right before storing).
import zlib from "node:zlib";
import { ExtractError } from "../extract/errors.mjs";
import { openZip, resolvePart } from "../extract/zip.mjs";
import { DocError } from "./common.mjs";

/** packages/shared `XLSX_FILL_LIMITS` (a test keeps them equal). */
export const FILL_LIMITS = {
  fileBytes: 10 * 1024 * 1024,
  unzippedBytes: 100 * 1024 * 1024,
  entries: 5_000,
  ratio: 400,
};
const MAX_ROW = 1_048_576;
const MAX_COL = 16_384;
/** The written file may hold a little more than the input (the new cells): room for that when it is re-opened. */
const OUT_HEADROOM = 8 * 1024 * 1024;

/** Why a cell was not written — the numbers of the report (packages/shared `XLSX_SKIP_REASONS`, in order). */
export const SKIP = { formula: 0, merged: 1, table_header: 2, has_value: 3 };

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const STRICT = "http://purl.oclc.org/ooxml/spreadsheetml/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CONTENT_TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";
const OFFICE_DOCUMENT = `${REL}/officeDocument`;
const WORKSHEET = `${REL}/worksheet`;
const TABLE = `${REL}/table`;
const SHARED_STRINGS = `${REL}/sharedStrings`;
const SML = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
const WORKBOOK_TYPE = `${SML}sheet.main+xml`;
const WORKSHEET_TYPE = `${SML}worksheet+xml`;
const SST_TYPE = `${SML}sharedstrings+xml`;
const RELS_TYPE = "application/vnd.openxmlformats-package.relationships+xml";
const VML_TYPE = "application/vnd.openxmlformats-officedocument.vmldrawing";
const DRAWINGML = "http://schemas.openxmlformats.org/drawingml/2006";
/**
 * The root element a part of a known content type must have: its namespace and local name. (Content types are
 * compared in lower case — `contentTypes` keeps them so.)
 */
const ROOTS = new Map([
  [WORKBOOK_TYPE, [MAIN, "workbook"]],
  [WORKSHEET_TYPE, [MAIN, "worksheet"]],
  [`${SML}chartsheet+xml`, [MAIN, "chartsheet"]],
  [`${SML}dialogsheet+xml`, [MAIN, "dialogsheet"]],
  [SST_TYPE, [MAIN, "sst"]],
  [`${SML}styles+xml`, [MAIN, "styleSheet"]],
  [`${SML}table+xml`, [MAIN, "table"]],
  [`${SML}comments+xml`, [MAIN, "comments"]],
  [`${SML}calcchain+xml`, [MAIN, "calcChain"]],
  ["application/vnd.openxmlformats-officedocument.drawing+xml", [`${DRAWINGML}/spreadsheetDrawing`, "wsDr"]],
  ["application/vnd.openxmlformats-officedocument.drawingml.chart+xml", [`${DRAWINGML}/chart`, "chartSpace"]],
  ["application/vnd.openxmlformats-officedocument.theme+xml", [`${DRAWINGML}/main`, "theme"]],
  [RELS_TYPE, [PKG_REL, "Relationships"]],
  [
    "application/vnd.openxmlformats-package.core-properties+xml",
    ["http://schemas.openxmlformats.org/package/2006/metadata/core-properties", "coreProperties"],
  ],
  [
    "application/vnd.openxmlformats-officedocument.extended-properties+xml",
    ["http://schemas.openxmlformats.org/officeDocument/2006/extended-properties", "Properties"],
  ],
  [
    "application/vnd.openxmlformats-officedocument.custom-properties+xml",
    ["http://schemas.openxmlformats.org/officeDocument/2006/custom-properties", "Properties"],
  ],
]);
/** An XML content type (`…/xml`, `…+xml`). */
const XML_TYPE = /[+/]xml$/;
/** The kinds of sheet a workbook's `<sheet>` may name — each with the content type its part must have. */
const SHEET_KINDS = new Map([
  [WORKSHEET, WORKSHEET_TYPE],
  [`${REL}/chartsheet`, `${SML}chartsheet+xml`],
  [`${REL}/dialogsheet`, `${SML}dialogsheet+xml`],
]);
const image = (type) => type !== undefined && type.startsWith("image/");
/**
 * What a relationship's target must be by the relationship's kind (C7: the content type agrees with it): the content
 * type of a sheet, the shared strings, the styles … — a kind not listed here is not checked.
 */
const TARGET_TYPES = new Map([
  ...[...SHEET_KINDS].map(([rel, type]) => [rel, (t) => t === type]),
  [SHARED_STRINGS, (t) => t === SST_TYPE],
  [`${REL}/styles`, (t) => t === `${SML}styles+xml`],
  [TABLE, (t) => t === `${SML}table+xml`],
  [`${REL}/comments`, (t) => t === `${SML}comments+xml`],
  [`${REL}/calcChain`, (t) => t === `${SML}calcchain+xml`],
  [`${REL}/theme`, (t) => t === "application/vnd.openxmlformats-officedocument.theme+xml"],
  [`${REL}/drawing`, (t) => t === "application/vnd.openxmlformats-officedocument.drawing+xml"],
  [`${REL}/chart`, (t) => t === "application/vnd.openxmlformats-officedocument.drawingml.chart+xml"],
  [`${REL}/vmlDrawing`, (t) => t === VML_TYPE],
  [`${REL}/image`, image],
  [
    `${REL}/extended-properties`,
    (t) => t === "application/vnd.openxmlformats-officedocument.extended-properties+xml",
  ],
  [
    `${PKG_REL}/metadata/core-properties`,
    (t) => t === "application/vnd.openxmlformats-package.core-properties+xml",
  ],
  [
    `${REL}/metadata/core-properties`,
    (t) => t === "application/vnd.openxmlformats-package.core-properties+xml",
  ],
  [
    `${REL}/custom-properties`,
    (t) => t === "application/vnd.openxmlformats-officedocument.custom-properties+xml",
  ],
  [`${PKG_REL}/metadata/thumbnail`, image],
]);
/**
 * A comment drawing (VML) as XML. Excel has written HTML's unclosed `<br>` and `&nbsp;` into it: read as `<br/>` and
 * U+00A0, as other OOXML readers do — anything else must be well-formed XML with its namespaces, like every part.
 */
const vmlText = (b) =>
  textOf(b)
    .replace(/<br\s*>/gi, "<br/>")
    .replaceAll("&nbsp;", "&#160;");
/** Macro projects (`.xlsm`'s workbook type, `vbaProject.bin`) and binary workbooks are not filled. */
const MACRO_TYPE = /macroEnabled|vbaProject|binary|macrosheet/i;
const CFB = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
/** CT_Workbook's children after `calcPr` (ECMA-376 Part 1 §18.2.28): a new `calcPr` goes before the first of them. */
const AFTER_CALC = new Set([
  "oleSize",
  "customWorkbookViews",
  "pivotCaches",
  "smartTagPr",
  "smartTagTypes",
  "webPublishing",
  "fileRecoveryPr",
  "webPublishObjects",
  "extLst",
]);

const invalid = () => new DocError("doc_file_invalid");
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A part's XML as text: UTF-8 only (a UTF-16 part is not supported), every byte kept (a BOM too). */
function textOf(buf) {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)))
    throw new DocError("doc_file_unsupported");
  try {
    return UTF8.decode(buf);
  } catch {
    throw invalid();
  }
}

/** The extractor's refusals as ours: too large, or not a package we read. */
function fromZip(e) {
  if (e instanceof DocError) return e;
  if (e instanceof ExtractError && e.code === "extract_too_large") return new DocError("doc_file_too_large");
  return invalid();
}

/**
 * Parses one XML part with saxes and gives each element with where it is in `xml`: `[start, end)` of its start tag on
 * open, of its end tag on close (a self-closing one: an empty range at its end). The start is the last `<` before the
 * tag's end — exact, since an attribute value cannot hold a `<`. Any well-formedness error, a DTD or an encoding
 * other than UTF-8 refuses the file.
 */
function walk(SaxesParser, xml, h = {}, xmlns = true) {
  const p = new SaxesParser({ xmlns, position: true });
  const stack = [];
  p.on("error", () => {
    throw invalid();
  });
  // No DTD is ever read: no external entity, no entity expansion.
  p.on("doctype", () => {
    throw invalid();
  });
  p.on("xmldecl", (d) => {
    // XML 1.0 in UTF-8 only (C7): another version reads other characters (1.1 takes `&#x1;`).
    if (d.version !== undefined && d.version !== "1.0") throw new DocError("doc_file_unsupported");
    if (d.encoding !== undefined && !/^utf-?8$/i.test(d.encoding)) throw new DocError("doc_file_unsupported");
  });
  p.on("opentag", (t) => {
    const end = p.position;
    stack.push(t);
    h.open?.(t, xml.lastIndexOf("<", end - 1), end, stack);
  });
  p.on("closetag", (t) => {
    const end = p.position;
    h.close?.(t, t.isSelfClosing ? end : xml.lastIndexOf("<", end - 1), end, stack);
    stack.pop();
  });
  if (h.text) {
    p.on("text", (s) => h.text(s, stack));
    p.on("cdata", (s) => h.text(s, stack));
  }
  p.write(xml).close();
}

/** Text of a part, 1 MiB at a time when it is streamed (cut at a character's first byte). */
const PIECE = 1 << 20;

/**
 * `walk` for a sheet, from its bytes: the text is decoded and parsed a piece at a time (never whole in memory — a sheet
 * may be 100 MiB) and an element's place is in **bytes**, asked for only where it is needed (`where()`: its start tag's
 * `[start, end)` on open, its end tag's on close — positions only grow, so each is turned into bytes from the last
 * one). The start is the last `<` byte before the end: UTF-8 never puts that byte inside another character.
 */
function walkBytes(SaxesParser, buf, h) {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)))
    throw new DocError("doc_file_unsupported");
  const p = new SaxesParser({ xmlns: true, position: true });
  const stack = [];
  // The last two pieces written: their text, where they start in the text (UTF-16 units) and in the bytes.
  let cur = { s: "", u: 0, b: 0 };
  let prev = cur;
  let atU = 0;
  let atB = 0;
  const byteAt = (u) => {
    const piece = u >= cur.u ? cur : prev;
    if (u < piece.u || u < atU) throw new DocError("doc_invalid");
    if (atU < piece.u) {
      atU = piece.u;
      atB = piece.b;
    }
    atB += Buffer.byteLength(piece.s.slice(atU - piece.u, u - piece.u));
    atU = u;
    return atB;
  };
  p.on("error", () => {
    throw invalid();
  });
  p.on("doctype", () => {
    throw invalid();
  });
  p.on("xmldecl", (d) => {
    // XML 1.0 in UTF-8 only (C7): another version reads other characters (1.1 takes `&#x1;`).
    if (d.version !== undefined && d.version !== "1.0") throw new DocError("doc_file_unsupported");
    if (d.encoding !== undefined && !/^utf-?8$/i.test(d.encoding)) throw new DocError("doc_file_unsupported");
  });
  p.on("opentag", (t) => {
    stack.push(t);
    h.open?.(t, stack, () => {
      const end = byteAt(p.position);
      return { start: buf.lastIndexOf(0x3c, end - 1), end };
    });
  });
  p.on("closetag", (t) => {
    h.close?.(t, stack, () => {
      const end = byteAt(p.position);
      return { start: t.isSelfClosing ? end : buf.lastIndexOf(0x3c, end - 1), end };
    });
    stack.pop();
  });
  if (h.text) {
    p.on("text", (s) => h.text(s, stack));
    p.on("cdata", (s) => h.text(s, stack));
  }
  for (let off = 0; off < buf.length;) {
    let end = Math.min(buf.length, off + PIECE);
    while (end < buf.length && end > off && (buf[end] & 0xc0) === 0x80) end--;
    let s;
    try {
      s = UTF8.decode(buf.subarray(off, end));
    } catch {
      throw invalid();
    }
    prev = cur;
    cur = { s, u: prev.u + prev.s.length, b: off };
    p.write(s);
    off = end;
  }
  p.close();
}

/** An attribute's value by its local name and namespace (`""`: an unprefixed attribute). */
function attr(t, local, uri = "") {
  for (const a of Object.values(t.attributes)) if (a.local === local && a.uri === uri) return a.value;
  return undefined;
}

const isMain = (t, local) => t.uri === MAIN && t.local === local;
const relsOf = (part) => {
  const i = part.lastIndexOf("/");
  return `${part.slice(0, i + 1)}_rels/${part.slice(i + 1)}.rels`;
};
const dirOf = (part) => (part.includes("/") ? part.slice(0, part.lastIndexOf("/")) : "");

/** A non-negative integer attribute (a style or count), or undefined when absent; anything else is not our file. */
function intAttr(v) {
  if (v === undefined) return undefined;
  if (!/^[0-9]{1,9}$/.test(v)) throw invalid();
  return Number(v);
}

/** `B2` → row and column (1-based), inside Excel's grid. */
function cellAt(ref) {
  const m = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(ref);
  if (!m) return undefined;
  let col = 0;
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  const row = Number(m[2]);
  return row <= MAX_ROW && col <= MAX_COL ? { row, col } : undefined;
}

/** `A1:C3` (or one cell `B2`) → its corners; anything else refuses the file. */
function rangeAt(ref) {
  const [a, b = a, more] = String(ref ?? "").split(":");
  const p = cellAt(a ?? "");
  const q = cellAt(b ?? "");
  if (!p || !q || more !== undefined) throw invalid();
  return {
    r1: Math.min(p.row, q.row),
    c1: Math.min(p.col, q.col),
    r2: Math.max(p.row, q.row),
    c2: Math.max(p.col, q.col),
  };
}
const inRange = (r, row, col) => row >= r.r1 && row <= r.r2 && col >= r.c1 && col <= r.c2;

/** `2, 28` → `AB2`. */
export function cellRef(row, col) {
  let s = "";
  for (let x = col; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return `${s}${row}`;
}

// ---- writing a value -------------------------------------------------------------------------------------------

/**
 * Text as an inline string's XML: Excel reads `_xHHHH_` in a string as the character U+HHHH (ECMA-376 Part 1
 * §22.9.2.19, ST_Xstring), so a literal one keeps its `_` as `_x005F_`; then the XML escapes (a CR as `&#13;` — XML
 * readers turn a raw one into a line feed).
 */
export function escapeCellText(s) {
  return s
    .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, "_x005F_")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#13;");
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/** XML text decoded (entities, character references) — the inverse of `escapeCellText`'s XML step. */
export function decodeXmlText(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
    e[0] === "#"
      ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
      : (ENTITIES[e] ?? m),
  );
}

/** A string as Excel reads it: `_xHHHH_` → U+HHHH, left to right. */
export const excelText = (s) =>
  s.replace(/_x([0-9A-Fa-f]{4})_/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));

/** The inverse of `escapeCellText` (the server masks a secret in a written form and takes the text back). */
export const unescapeCellText = (s) => excelText(decodeXmlText(s));

/**
 * One written cell: a number as a numeric cell (`<v>`), text as an inline string (`t="inlineStr"`) — never a formula,
 * whatever the text starts with, and never a shared string (the shared string table stays as it was). `s`: the
 * cell's style index (kept, or the row's or column's for a new cell). `p`: the sheet's prefix for its namespace.
 */
export function cellXml(p, ref, s, value) {
  const style = s === undefined ? "" : ` s="${s}"`;
  if (typeof value === "number") return `<${p}c r="${ref}"${style}><${p}v>${String(value)}</${p}v></${p}c>`;
  // Leading, trailing or repeated white space and line breaks are kept as they are.
  const space = /^\s|\s$|\s\s|[\t\n\r]/.test(value) ? ' xml:space="preserve"' : "";
  return `<${p}c r="${ref}"${style} t="inlineStr"><${p}is><${p}t${space}>${escapeCellText(value)}</${p}t></${p}is></${p}c>`;
}

// ---- the package -----------------------------------------------------------------------------------------------

/** `[Content_Types].xml`: a part's type, and whether the package declares a macro project or a binary workbook. */
function contentTypes(SaxesParser, xml) {
  const defaults = new Map();
  const overrides = new Map();
  let root = false;
  walk(SaxesParser, xml, {
    open(t, _s, _e, stack) {
      if (stack.length === 1) {
        if (t.uri !== CONTENT_TYPES || t.local !== "Types") throw invalid();
        root = true;
      } else if (stack.length === 2 && t.uri === CONTENT_TYPES) {
        // Media types are compared without case; an extension or a part declared twice with two types is not a
        // package (C7 — never the last one kept).
        const type = String(attr(t, "ContentType") ?? "").toLowerCase();
        const [map, key] =
          t.local === "Default"
            ? [defaults, String(attr(t, "Extension") ?? "").toLowerCase()]
            : t.local === "Override"
              ? [overrides, String(attr(t, "PartName") ?? "").toLowerCase()]
              : [undefined, ""];
        if (!map) return;
        if (!key || (map.has(key) && map.get(key) !== type)) throw invalid();
        map.set(key, type);
      }
    },
  });
  if (!root) throw invalid();
  return {
    macro: [...defaults.values(), ...overrides.values()].some((v) => MACRO_TYPE.test(v)),
    of: (part) =>
      overrides.get(`/${part}`.toLowerCase()) ??
      defaults.get(part.slice(part.lastIndexOf(".") + 1).toLowerCase()),
  };
}

/**
 * A part's relationships: id → its type and target — the package entry it names (`entry`: OPC names compared without
 * case; `found` false when there is none) — external targets left out. Every relationship, an external one too, has
 * an id of its own, a type and a target (C7): one missing, or one id twice, refuses the file.
 */
function relationships(SaxesParser, xml, base, entry) {
  const out = new Map();
  const ids = new Set();
  walk(SaxesParser, xml, {
    open(t, _s, _e, stack) {
      if (stack.length === 1 && (t.uri !== PKG_REL || t.local !== "Relationships")) throw invalid();
      if (stack.length !== 2 || t.uri !== PKG_REL || t.local !== "Relationship") return;
      const id = attr(t, "Id");
      const type = attr(t, "Type");
      const target = attr(t, "Target");
      const mode = attr(t, "TargetMode");
      if (!id || !type || target === undefined || ids.has(id)) throw invalid();
      if (mode !== undefined && mode !== "Internal" && mode !== "External") throw invalid();
      ids.add(id);
      if (mode === "External") return;
      let part;
      try {
        part = resolvePart(base, target);
      } catch {
        // A part named outside the package: not a workbook we read.
        throw invalid();
      }
      const name = entry(part);
      out.set(id, { type, target: name ?? part, found: name !== undefined });
    },
  });
  return out;
}

/** The workbook part: its sheets in order (their relationship ids), its `calcPr` and where a new one would go. */
function workbookOf(SaxesParser, xml) {
  const wb = { sheets: [], prefix: "", calc: undefined, insertAt: undefined, rootClose: undefined };
  walk(SaxesParser, xml, {
    open(t, start, end, stack) {
      const depth = stack.length;
      if (depth === 1) {
        if (t.uri === STRICT) throw new DocError("doc_file_unsupported");
        if (!isMain(t, "workbook")) throw invalid();
        wb.prefix = t.prefix ? `${t.prefix}:` : "";
      } else if (depth === 2 && t.uri === MAIN) {
        if (t.local === "calcPr")
          wb.calc = {
            start,
            end,
            self: t.isSelfClosing,
            mode: attr(t, "calcMode"),
            full: attr(t, "fullCalcOnLoad"),
          };
        else if (wb.insertAt === undefined && AFTER_CALC.has(t.local)) wb.insertAt = start;
      } else if (depth === 3 && isMain(t, "sheet") && isMain(stack[1], "sheets"))
        wb.sheets.push(attr(t, "id", REL));
    },
    close(t, start, _end, stack) {
      if (stack.length === 1) wb.rootClose = start;
    },
  });
  return wb;
}

/** The header rows of an Excel table (`xl/tables/tableN.xml`): writing there would break the table's column names. */
function tableHeader(SaxesParser, xml) {
  let header;
  walk(SaxesParser, xml, {
    open(t, _s, _e, stack) {
      if (stack.length !== 1) return;
      if (!isMain(t, "table")) throw invalid();
      const r = rangeAt(attr(t, "ref"));
      const rows = intAttr(attr(t, "headerRowCount")) ?? 1;
      if (rows > 0) header = { ...r, r2: Math.min(r.r2, r.r1 + rows - 1) };
    },
  });
  return header;
}

/**
 * One XML part checked from its bytes (a piece at a time): well-formed XML 1.0 with its namespaces (every prefix
 * bound), UTF-8, no DTD — and, for a known content type, the root element that type calls for. Returns how many
 * strings (`si`) the root holds (the shared strings' count).
 */
function checkPart(SaxesParser, buf, root) {
  let strings = 0;
  walkBytes(SaxesParser, buf, {
    open(t, stack) {
      if (stack.length === 1 && root && (t.uri !== root[0] || t.local !== root[1])) throw invalid();
      if (stack.length === 2 && isMain(t, "si")) strings++;
    },
  });
  return strings;
}

// ---- the sheet -------------------------------------------------------------------------------------------------

/**
 * What the sheet holds where the targets are (one pass): `sheetData`; column styles; merged ranges; array-formula
 * and data-table ranges; for each target row, its cells (column, place, style, formula, value) and where a cell is
 * inserted; for each missing target row, where it goes. Rows and cells must be in order (Excel writes them so; a
 * file that is not is refused rather than guessed), and only `row`s in `sheetData`, only `c`s then one `extLst` in
 * a row (CT_Row).
 */
function scanSheet(SaxesParser, buf, targetRows) {
  const wanted = [...targetRows.keys()].sort((a, b) => a - b);
  let next = 0;
  const f = {
    sheetData: undefined,
    cols: [],
    merges: [],
    arrays: [],
    rows: new Map(),
    missing: new Map(), // a target row the sheet does not have → where it goes
    cells: 0,
    tables: [], // the relationship ids of its Excel tables (`tableParts`)
    // The shared strings its cells name (the highest index, a value not an index) and its shared formulas (`si`).
    shared: { max: -1, bad: false, masters: new Set(), used: new Set() },
  };
  let prevRow = 0;
  let row; // the current row: { r, target }
  let prevCol = 0;
  let afterExt = false;
  let cell; // the current target cell's facts
  let inValue = 0; // inside <v> or <is> of a target cell
  let shared; // the current cell's `<v>` text when it is a shared string (`t="s"`, any cell)
  let inShared = false;
  walkBytes(SaxesParser, buf, {
    open(t, stack, where) {
      const depth = stack.length;
      if (depth === 1) {
        if (t.uri === STRICT) throw new DocError("doc_file_unsupported");
        if (!isMain(t, "worksheet")) throw invalid();
        return;
      }
      const parent = stack[depth - 2];
      if (depth === 2) {
        if (isMain(t, "sheetData")) {
          if (f.sheetData) throw invalid();
          f.sheetData = {
            ...where(),
            self: t.isSelfClosing,
            name: t.name,
            prefix: t.prefix ? `${t.prefix}:` : "",
          };
        }
        return;
      }
      if (depth === 3 && isMain(parent, "cols") && isMain(t, "col")) {
        const min = intAttr(attr(t, "min"));
        const max = intAttr(attr(t, "max"));
        const style = intAttr(attr(t, "style"));
        if (!min || !max || max < min) throw invalid();
        if (style !== undefined) f.cols.push({ min, max, style });
        return;
      }
      if (depth === 3 && isMain(parent, "mergeCells") && isMain(t, "mergeCell")) {
        f.merges.push(rangeAt(attr(t, "ref")));
        return;
      }
      if (depth === 3 && isMain(parent, "tableParts") && isMain(t, "tablePart")) {
        const id = attr(t, "id", REL);
        if (!id) throw invalid();
        f.tables.push(id);
        return;
      }
      if (depth === 3 && isMain(parent, "sheetData")) {
        if (!isMain(t, "row")) throw invalid();
        const rAttr = attr(t, "r");
        const r = rAttr === undefined ? prevRow + 1 : intAttr(rAttr);
        if (!r || r <= prevRow || r > MAX_ROW) throw invalid();
        prevRow = r;
        prevCol = 0;
        afterExt = false;
        // Target rows the sheet does not have go right before the first row after them.
        const at = next < wanted.length && wanted[next] <= r ? where() : undefined;
        while (next < wanted.length && wanted[next] < r) f.missing.set(wanted[next++], at.start);
        const target = next < wanted.length && wanted[next] === r;
        if (target) {
          next++;
          f.rows.set(r, {
            ...at,
            self: t.isSelfClosing,
            name: t.name,
            s: intAttr(attr(t, "s")),
            customFormat: ["1", "true"].includes(attr(t, "customFormat") ?? ""),
            cells: new Map(),
            order: [],
            extStart: undefined,
            closeStart: undefined,
          });
        }
        row = { r, target };
        return;
      }
      if (depth === 4 && isMain(stack[1], "sheetData") && isMain(parent, "row")) {
        if (isMain(t, "extLst")) {
          afterExt = true;
          if (row.target) f.rows.get(row.r).extStart ??= where().start;
          return;
        }
        if (!isMain(t, "c") || afterExt) throw invalid();
        const ref = attr(t, "r");
        let col;
        if (ref === undefined) col = prevCol + 1;
        else {
          const at = cellAt(ref);
          if (!at || at.row !== row.r) throw invalid();
          col = at.col;
        }
        if (col <= prevCol || col > MAX_COL) throw invalid();
        prevCol = col;
        f.cells++;
        shared = attr(t, "t") === "s" ? "" : undefined;
        const s = intAttr(attr(t, "s"));
        if (row.target) {
          cell = { col, ...where(), self: t.isSelfClosing, s, formula: false, value: false };
          const r = f.rows.get(row.r);
          r.cells.set(col, cell);
          r.order.push(cell);
        }
        return;
      }
      if (depth === 5 && isMain(stack[3], "c") && isMain(stack[1], "sheetData")) {
        if (shared !== undefined && isMain(t, "v")) inShared = true;
        if (isMain(t, "f")) {
          if (cell) cell.formula = true;
          const kind = attr(t, "t");
          const ref = attr(t, "ref");
          // An array formula or a data table owns its whole range, not only the cell that holds it: one without its
          // range cannot be kept out of (C7 — the sheet is refused, never written inside an area not known).
          if (kind === "array" || kind === "dataTable") {
            if (ref === undefined) throw invalid();
            f.arrays.push(rangeAt(ref));
          } else if (kind === "shared") {
            // A shared formula: its master (with the range) and the cells that use it, each by its `si`.
            const si = attr(t, "si");
            if (si === undefined || !/^\d{1,9}$/.test(si)) throw invalid();
            if (ref !== undefined) {
              if (f.shared.masters.has(si)) throw invalid();
              f.shared.masters.add(si);
            } else f.shared.used.add(si);
          }
        } else if (cell && (isMain(t, "v") || isMain(t, "is"))) inValue++;
      } else if (depth > 5 && cell && inValue) inValue++;
    },
    close(t, stack, where) {
      const depth = stack.length;
      if (depth === 5 && inShared && isMain(t, "v")) inShared = false;
      if (depth === 4 && shared !== undefined && isMain(t, "c")) {
        const v = shared.trim();
        if (/^\d{1,9}$/.test(v)) f.shared.max = Math.max(f.shared.max, Number(v));
        else if (v) f.shared.bad = true;
        shared = undefined;
      }
      if (depth === 2 && isMain(t, "sheetData")) {
        f.sheetData.closeStart = t.isSelfClosing ? undefined : where().start;
        while (next < wanted.length) f.missing.set(wanted[next++], "end");
      } else if (depth === 3 && row && isMain(t, "row") && isMain(stack[1], "sheetData")) {
        if (row.target) f.rows.get(row.r).closeStart = t.isSelfClosing ? undefined : where().start;
        row = undefined;
      } else if (depth === 4 && cell && isMain(t, "c")) {
        cell.end = where().end;
        cell = undefined;
        inValue = 0;
      } else if (cell && inValue) inValue--;
    },
    text(s, stack) {
      const top = stack.at(-1);
      // Only white space between rows and cells (Excel writes none).
      if (top && (isMain(top, "sheetData") || isMain(top, "row")) && s.trim()) throw invalid();
      if (cell && inValue && s.length) cell.value = true;
      if (inShared) shared += s;
    },
  });
  if (!f.sheetData) throw invalid();
  // Every shared formula a cell uses has its master in the sheet (else its formula cannot be told).
  for (const si of f.shared.used) if (!f.shared.masters.has(si)) throw invalid();
  return f;
}

/** The first of a row's cells (in column order) after column `col`, by halving. */
function firstAfter(order, col) {
  let lo = 0;
  let hi = order.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (order[mid].col > col) hi = mid;
    else lo = mid + 1;
  }
  return order[lo];
}

/** The style a new cell gets, as Excel gives one typed into an empty cell: the row's (when it has one), else its column's. */
function newStyle(f, rowFacts, col) {
  if (rowFacts?.customFormat && rowFacts.s !== undefined) return rowFacts.s;
  for (const c of f.cols) if (col >= c.min && col <= c.max) return c.style;
  return undefined;
}

/**
 * The sheet's edits: `[from, to, text]` over its XML, sorted and apart — each target cell replaced, inserted into its
 * row (before the first cell after it, else before the row's `extLst` or end) or in a new row (before the first row
 * after it, else before `sheetData`'s end). Formula cells (and every cell of an array formula's or data table's range),
 * merged cells but the top-left one, Excel table header cells — and cells with a value unless `overwrite` — are
 * left as they are and reported.
 */
function sheetEdits(f, targets, headers, overwrite) {
  const p = f.sheetData.prefix;
  const edits = [];
  const written = [];
  const skipped = [];
  const insertAt = new Map(); // place → [{ col, xml }]
  const newRows = new Map(); // place → Map(row → [{ col, xml }])
  const expand = new Map(); // a self-closing row → [{ col, xml }]
  let added = 0;
  for (const t of targets) {
    const rowFacts = f.rows.get(t.row);
    const cell = rowFacts?.cells.get(t.col);
    let reason;
    if (cell?.formula || f.arrays.some((r) => inRange(r, t.row, t.col))) reason = SKIP.formula;
    else if (f.merges.some((r) => inRange(r, t.row, t.col) && !(r.r1 === t.row && r.c1 === t.col)))
      reason = SKIP.merged;
    else if (headers.some((r) => inRange(r, t.row, t.col))) reason = SKIP.table_header;
    else if (cell?.value && !overwrite) reason = SKIP.has_value;
    if (reason !== undefined) {
      skipped.push([t.i, reason]);
      continue;
    }
    const ref = cellRef(t.row, t.col);
    if (cell) {
      // The cell's own style stays; its type, value metadata and children go with the old value.
      const xml = cellXml(p, ref, cell.s, t.value);
      edits.push([cell.start, cell.end, xml]);
      written.push([t.i, xml]);
      continue;
    }
    const xml = cellXml(p, ref, newStyle(f, rowFacts, t.col), t.value);
    written.push([t.i, xml]);
    added++;
    if (rowFacts?.self) {
      const list = expand.get(rowFacts) ?? [];
      list.push({ col: t.col, xml });
      expand.set(rowFacts, list);
    } else if (rowFacts) {
      const after = firstAfter(rowFacts.order, t.col);
      const at = after ? after.start : (rowFacts.extStart ?? rowFacts.closeStart);
      const list = insertAt.get(at) ?? [];
      list.push({ col: t.col, xml });
      insertAt.set(at, list);
    } else {
      const at = f.missing.get(t.row);
      const rows = newRows.get(at) ?? new Map();
      const list = rows.get(t.row) ?? [];
      list.push({ col: t.col, xml });
      rows.set(t.row, list);
      newRows.set(at, rows);
    }
  }
  const joined = (list) =>
    list
      .sort((a, b) => a.col - b.col)
      .map((c) => c.xml)
      .join("");
  for (const [at, list] of insertAt) edits.push([at, at, joined(list)]);
  // A self-closing row's `/>` becomes `>` + its cells + its end tag.
  for (const [r, list] of expand) edits.push([r.end - 2, r.end, `>${joined(list)}</${r.name}>`]);
  for (const [at, rows] of newRows) {
    const text = [...rows]
      .sort((a, b) => a[0] - b[0])
      .map(([n, list]) => `<${p}row r="${n}">${joined(list)}</${p}row>`)
      .join("");
    if (at !== "end") edits.push([at, at, text]);
    else if (f.sheetData.self)
      edits.push([f.sheetData.end - 2, f.sheetData.end, `>${text}</${f.sheetData.name}>`]);
    else edits.push([f.sheetData.closeStart, f.sheetData.closeStart, text]);
  }
  edits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { edits, written, skipped, inserted: added };
}

/** A part's bytes with the edits (byte places) applied — every byte between them as it was. */
function spliceBytes(buf, edits) {
  const parts = [];
  let at = 0;
  for (const [from, to, text] of edits) {
    if (from < at || to < from || to > buf.length) throw new DocError("doc_invalid");
    parts.push(buf.subarray(at, from), Buffer.from(text, "utf8"));
    at = to;
  }
  parts.push(buf.subarray(at));
  return Buffer.concat(parts);
}

/** `xml` with the edits applied, as UTF-8 — the untouched text between them re-encoded as it was (lossless). */
function splice(xml, edits) {
  let bytes = 0;
  let at = 0;
  for (const [from, to, text] of edits) {
    if (from < at || to < from) throw new DocError("doc_invalid");
    bytes += Buffer.byteLength(xml.slice(at, from)) + Buffer.byteLength(text);
    at = to;
  }
  bytes += Buffer.byteLength(xml.slice(at));
  const out = Buffer.allocUnsafe(bytes);
  let w = 0;
  at = 0;
  for (const [from, to, text] of edits) {
    w += out.write(xml.slice(at, from), w);
    w += out.write(text, w);
    at = to;
  }
  w += out.write(xml.slice(at), w);
  if (w !== bytes) throw new DocError("doc_invalid");
  return out;
}

/**
 * The workbook's recalculation flag (C5): `fullCalcOnLoad="1"` on `calcPr` — added, or a `0` made `1`; a missing
 * `calcPr` is inserted where CT_Workbook puts it. Nothing else changes. A workbook set to manual calculation is not
 * touched at all — its `calcPr` stays byte for byte (the user's setting); `manual` tells the answer to say "F9".
 */
function calcEdits(xml, wb) {
  if (wb.calc?.mode === "manual") return { edits: [], manual: true };
  if (!wb.calc) {
    const at = wb.insertAt ?? wb.rootClose;
    if (at === undefined) throw invalid();
    return { edits: [[at, at, `<${wb.prefix}calcPr fullCalcOnLoad="1"/>`]], manual: false };
  }
  const { start, end, self, full } = wb.calc;
  if (full === "1" || full === "true") return { edits: [], manual: false };
  const tag = xml.slice(start, end);
  if (full !== undefined) {
    const m = /(\sfullCalcOnLoad\s*=\s*)(["'])[^"']*\2/.exec(tag);
    if (!m) throw invalid();
    return { edits: [[start + m.index, start + m.index + m[0].length, `${m[1]}"1"`]], manual: false };
  }
  const at = start + (self ? tag.lastIndexOf("/") : tag.length - 1);
  return { edits: [[at, at, ' fullCalcOnLoad="1"']], manual: false };
}

// ---- reading the result again ----------------------------------------------------------------------------------

/**
 * The written sheet read back (in 1 MiB pieces — its text is never whole in memory): every target cell written is
 * there once with its value and type (no formula), and the sheet has exactly as many cells as before plus the new.
 */
function readBack(SaxesParser, buf, expected, cells) {
  const p = new SaxesParser({ xmlns: true });
  const stack = [];
  const seen = new Set();
  let count = 0;
  let cur;
  let prevCol = 0;
  let rowNo = 0;
  p.on("error", () => {
    throw new DocError("doc_invalid");
  });
  p.on("opentag", (t) => {
    stack.push(t);
    const d = stack.length;
    if (d === 3 && isMain(stack[1], "sheetData") && isMain(t, "row")) {
      const r = attr(t, "r");
      rowNo = r === undefined ? rowNo + 1 : Number(r);
      prevCol = 0;
    } else if (d === 4 && isMain(stack[1], "sheetData") && isMain(t, "c")) {
      count++;
      const ref = attr(t, "r");
      const col = ref === undefined ? prevCol + 1 : (cellAt(ref)?.col ?? 0);
      prevCol = col;
      const key = `${rowNo}:${col}`;
      const want = expected.get(key);
      cur = want === undefined ? undefined : { key, want, type: attr(t, "t"), text: "", formula: false };
    } else if (cur && isMain(t, "f")) cur.formula = true;
  });
  p.on("text", (s) => {
    if (!cur) return;
    const top = stack.at(-1);
    if (isMain(top, "v") || isMain(top, "t")) cur.text += s;
  });
  p.on("closetag", (t) => {
    if (stack.length === 4 && cur && isMain(t, "c")) {
      const { want, type, text, formula } = cur;
      const ok =
        !formula &&
        !seen.has(cur.key) &&
        (typeof want === "number"
          ? (type === undefined || type === "n") && Number(text) === want
          : type === "inlineStr" && excelText(text) === want);
      if (!ok) throw new DocError("doc_invalid");
      seen.add(cur.key);
      cur = undefined;
    }
    stack.pop();
  });
  const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    for (let i = 0; i < buf.length; i += 1 << 20)
      p.write(dec.decode(buf.subarray(i, i + (1 << 20)), { stream: true }));
    p.write(dec.decode());
    p.close();
  } catch (e) {
    throw e instanceof DocError ? e : new DocError("doc_invalid");
  }
  if (seen.size !== expected.size || count !== cells) throw new DocError("doc_invalid");
}

// ---- the job ---------------------------------------------------------------------------------------------------

/** The job as the server sent it (`fill`): any other shape is refused. */
function checkJob(fill) {
  const bad = () => new DocError("doc_bad_input");
  if (!fill || typeof fill.file !== "string" || typeof fill.overwrite !== "boolean") throw bad();
  if (!Array.isArray(fill.sheets) || !fill.sheets.length) throw bad();
  const sheets = new Set();
  const numbers = new Set();
  for (const s of fill.sheets) {
    if (!Number.isInteger(s?.sheet) || s.sheet < 1 || sheets.has(s.sheet)) throw bad();
    sheets.add(s.sheet);
    if (!Array.isArray(s.cells) || !s.cells.length) throw bad();
    const places = new Set();
    for (const c of s.cells) {
      const ok =
        Number.isInteger(c?.i) &&
        c.i >= 0 &&
        !numbers.has(c.i) &&
        Number.isInteger(c.row) &&
        c.row >= 1 &&
        c.row <= MAX_ROW &&
        Number.isInteger(c.col) &&
        c.col >= 1 &&
        c.col <= MAX_COL &&
        ((typeof c.value === "number" && Number.isFinite(c.value)) ||
          (typeof c.value === "string" && c.value.length > 0)) &&
        !places.has(`${c.row}:${c.col}`);
      if (!ok) throw bad();
      numbers.add(c.i);
      places.add(`${c.row}:${c.col}`);
    }
  }
  return fill;
}

/** Runs one fill job (see the file comment). */
export async function fillXlsx(fill, ctx) {
  const job = checkJob(fill);
  const buf = Buffer.from(job.file, "base64");
  // The job's own copy (base64) is not needed any more: memory for the sheet.
  job.file = "";
  // A password-protected workbook is an encrypted OLE container, not a ZIP.
  if (buf.length >= CFB.length && buf.subarray(0, CFB.length).equals(CFB))
    throw new DocError("doc_file_encrypted");
  if (buf.length > FILL_LIMITS.fileBytes) throw new DocError("doc_file_too_large");
  const { SaxesParser } = await ctx.lib("saxes");
  const limits = {
    maxEntries: FILL_LIMITS.entries,
    maxEntryBytes: FILL_LIMITS.unzippedBytes,
    maxTotalBytes: FILL_LIMITS.unzippedBytes,
    maxRatio: FILL_LIMITS.ratio,
  };
  let zip;
  try {
    zip = openZip(buf, limits);
  } catch (e) {
    throw fromZip(e);
  }
  // The package's parts by name. OPC compares part names without case: two entries alike but for case are not a
  // package, and every lookup — a relationship's target, a part to read — gets the entry's own name (`entry`).
  const entries = new Map();
  for (const n of zip.names) {
    const k = n.toLowerCase();
    if (entries.has(k)) throw invalid();
    entries.set(k, n);
  }
  const entry = (name) => entries.get(name.toLowerCase());
  // Each entry is inflated once (the reader counts what it inflates against the total).
  const kept = new Map();
  const read = (name) => {
    const n = entry(name);
    if (n === undefined) return undefined;
    if (kept.has(n)) return kept.get(n);
    let b;
    try {
      b = zip.read(n);
    } catch (e) {
      throw fromZip(e);
    }
    kept.set(n, b);
    return b;
  };
  const need = (name) => {
    const b = read(name);
    if (!b) throw invalid();
    return b;
  };

  // The package: no macro project, a transitional workbook as its main part.
  const typesName = entry("[Content_Types].xml");
  const types = contentTypes(SaxesParser, textOf(need("[Content_Types].xml")));
  if (types.macro || zip.names.some((n) => /(^|\/)vbaProject\.bin$/i.test(n)))
    throw new DocError("doc_file_unsupported");
  const pkgRels = [...relationships(SaxesParser, textOf(need("_rels/.rels")), "", entry).values()];
  const mainRel = pkgRels.find((r) => r.type === OFFICE_DOCUMENT);
  if (!mainRel) {
    if (pkgRels.some((r) => /\/officeDocument$/.test(r.type))) throw new DocError("doc_file_unsupported");
    throw invalid();
  }
  const main = mainRel.target;
  if (!mainRel.found || types.of(main) !== WORKBOOK_TYPE) throw new DocError("doc_file_unsupported");
  const wbXml = textOf(need(main));
  const wb = workbookOf(SaxesParser, wbXml);
  const wbRels = relationships(SaxesParser, textOf(need(relsOf(main))), dirOf(main), entry);
  // Every sheet the workbook names (C7): a relationship of a sheet's kind — a worksheet, a chart sheet or a dialog
  // sheet — whose part is there with that kind's content type, and no relationship or part two sheets share.
  const sheetIds = new Set();
  const sheetParts = new Set();
  for (const id of wb.sheets) {
    const rel = id === undefined ? undefined : wbRels.get(id);
    const kind = rel && SHEET_KINDS.get(rel.type);
    if (!kind || !rel.found || types.of(rel.target) !== kind) throw invalid();
    if (sheetIds.has(id) || sheetParts.has(rel.target)) throw invalid();
    sheetIds.add(id);
    sheetParts.add(rel.target);
  }
  const sst = [...wbRels.values()].find((r) => r.type === SHARED_STRINGS);

  // The target sheets (by their place in the workbook, as file_read names them), their relationships and the header
  // rows of their Excel tables (each table part read here: a sheet's `tableParts` must all be found among them).
  const parts = new Set();
  const sheets = job.sheets.map((s) => {
    const id = wb.sheets[s.sheet - 1];
    const rel = id === undefined ? undefined : wbRels.get(id);
    if (!rel || rel.type !== WORKSHEET) throw new DocError("doc_sheet_not_found");
    if (parts.has(rel.target)) throw invalid();
    parts.add(rel.target);
    need(rel.target);
    const own = read(relsOf(rel.target));
    const rels = own ? relationships(SaxesParser, textOf(own), dirOf(rel.target), entry) : undefined;
    const tables = new Map();
    for (const [rid, r] of rels ?? [])
      if (r.type === TABLE) tables.set(rid, tableHeader(SaxesParser, textOf(need(r.target))));
    return { ...s, part: rel.target, tables };
  });

  // Every entry once (C7 — the package's structure; what a sheet not written holds is copied as it is):
  // - its size and CRC;
  // - a content type that agrees with its name: a `.rels` part is relationships (and only it), a `.xml` part XML, a
  //   `.vml` part a drawing;
  // - every XML part (by its name or its content type, VML included — `vmlText`) well-formed with its namespaces, in
  //   UTF-8, without a DTD, and for a known type with the root that type calls for;
  // - every internal relationship's target a part of the package, of the content type the relationship's kind calls
  //   for (`TARGET_TYPES`).
  // The target sheets are parsed by their own reader below.
  let strings;
  for (const name of zip.names) {
    let b = kept.get(name);
    if (!b)
      try {
        b = zip.read(name);
      } catch (e) {
        throw fromZip(e);
      }
    if (name === typesName || name.endsWith("/")) continue;
    const type = types.of(name);
    if (!type) throw invalid();
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
    const xml = XML_TYPE.test(type);
    if ((ext === "rels") !== (type === RELS_TYPE)) throw invalid();
    if (ext === "xml" && !xml && type !== VML_TYPE) throw invalid();
    if (ext === "vml" && type !== VML_TYPE) throw invalid();
    if (parts.has(name)) continue;
    // VML's leniency (`vmlText`) for a part that is VML by its content type only; any other is checked as XML.
    if (type === VML_TYPE) walk(SaxesParser, vmlText(b));
    else if (xml) {
      const n = checkPart(SaxesParser, b, ROOTS.get(type));
      if (name === sst?.target) strings = n;
    }
    if (ext === "rels") {
      // A relationships part names its source by where it is: `<folder>/_rels/<name>.rels`.
      const m = /^(.*\/)?_rels\/([^/]*)\.rels$/i.exec(name);
      if (!m) throw invalid();
      const source = (m[1] ?? "") + m[2];
      for (const r of relationships(SaxesParser, textOf(b), dirOf(source), entry).values()) {
        if (!r.found) throw invalid();
        const want = TARGET_TYPES.get(r.type);
        if (want && !want(types.of(r.target))) throw invalid();
      }
    }
  }

  // The edits.
  const changed = new Map();
  const report = { written: [], skipped: [], manualCalc: false };
  for (const s of sheets) {
    // The sheet is scanned and cut as bytes (never decoded whole): every byte outside the edits is copied as it was.
    const sheet = kept.get(s.part);
    kept.delete(s.part);
    const byRow = new Map();
    for (const c of s.cells) {
      const cols = byRow.get(c.row) ?? new Map();
      cols.set(c.col, c);
      byRow.set(c.row, cols);
    }
    const facts = scanSheet(SaxesParser, sheet, byRow);
    // Every Excel table the sheet has must be one its relationships name (else its header could not be kept), and
    // every shared string its cells name must be there (C7 — the sheet written).
    if (facts.tables.some((rid) => !s.tables.has(rid))) throw invalid();
    if (facts.shared.bad || (facts.shared.max >= 0 && !(facts.shared.max < strings))) throw invalid();
    const headers = [...s.tables.values()].filter((h) => h !== undefined);
    const { edits, written, skipped, inserted } = sheetEdits(facts, s.cells, headers, job.overwrite);
    report.written.push(...written);
    report.skipped.push(...skipped);
    if (edits.length) {
      const part = spliceBytes(sheet, edits);
      // Read back at once (written cells, their values, the cell count) — what is packed is what was checked.
      const byI = new Map(s.cells.map((c) => [c.i, c]));
      const values = new Map(written.map(([i]) => [`${byI.get(i).row}:${byI.get(i).col}`, byI.get(i).value]));
      readBack(SaxesParser, part, values, facts.cells + inserted);
      changed.set(s.part, part);
    }
  }
  const calc = calcEdits(wbXml, wb);
  report.manualCalc = calc.manual;
  if (changed.size && calc.edits.length) {
    const part = splice(wbXml, calc.edits);
    if (!calcOn(SaxesParser, part)) throw new DocError("doc_invalid");
    changed.set(main, part);
  }
  kept.clear();

  let out = buf;
  if (changed.size) {
    // What each written part must be in the result: its CRC and size (the parts themselves can go once packed).
    const sums = new Map(
      [...changed].map(([name, data]) => [name, { crc: zlib.crc32(data) >>> 0, usize: data.length }]),
    );
    out = await rewrite(ctx, buf, changed);
    changed.clear();
    verifyResult(zip, out, sums, limits);
  }
  return {
    buf: out,
    checks: { written: report.written.length, skipped: report.skipped.length },
    report,
  };
}

/** The package written again: the changed parts replaced, every other entry as it was (no folder entries added). */
async function rewrite(ctx, buf, changed) {
  const JSZip = await ctx.lib("jszip");
  const z = await JSZip.loadAsync(buf, { createFolders: false });
  for (const [name, data] of changed) {
    const old = z.file(name);
    if (!old) throw new DocError("doc_invalid");
    z.file(name, data, {
      binary: true,
      createFolders: false,
      date: old.date,
      ...(old.comment ? { comment: old.comment } : {}),
      ...(old.unixPermissions !== null ? { unixPermissions: old.unixPermissions } : {}),
      ...(old.dosPermissions !== null ? { dosPermissions: old.dosPermissions } : {}),
    });
  }
  return z.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
}

/**
 * The result opened again with the same reader: the same entries; every entry not changed read (sizes, CRC) and with
 * the same contents as before (its CRC and size); every written part recorded with the CRC and size of the bytes that
 * were read back before they were packed.
 */
function verifyResult(before, out, sums, limits) {
  let zip;
  try {
    zip = openZip(out, {
      ...limits,
      maxTotalBytes: limits.maxTotalBytes + OUT_HEADROOM,
      maxEntryBytes: limits.maxEntryBytes + OUT_HEADROOM,
    });
  } catch {
    throw new DocError("doc_invalid");
  }
  if (zip.names.length !== before.names.length || before.names.some((n) => !zip.has(n)))
    throw new DocError("doc_invalid");
  for (const name of zip.names) {
    const want = sums.get(name) ?? before.info(name);
    const now = zip.info(name);
    if (want.crc !== now.crc || want.usize !== now.usize) throw new DocError("doc_invalid");
    if (sums.has(name)) continue;
    try {
      zip.read(name);
    } catch {
      throw new DocError("doc_invalid");
    }
  }
}

/** Whether a workbook part has the recalculation flag on (`calcPr fullCalcOnLoad`). */
function calcOn(SaxesParser, part) {
  let on = false;
  try {
    walk(SaxesParser, textOf(part), {
      open(t, _s, _e, stack) {
        if (stack.length === 2 && isMain(t, "calcPr"))
          on = ["1", "true"].includes(attr(t, "fullCalcOnLoad") ?? "");
      },
    });
  } catch {
    return false;
  }
  return on;
}
