import { z } from "zod";
import { FILE_LIMITS } from "./files.js";

/**
 * Document generation (#49, PRD FR-4.4·4.7·5.6): the agent makes a report, a table or a slide deck as a real file
 * — DOCX, XLSX, PPTX or PDF — through the common MCP tool `doc_create`, from structured blocks (never from code or
 * markup it writes). The file is stored with the conversation's files (#22), downloaded through the original-file
 * route and can be linked as a `document` artifact (#27). No HWP output in v1 (FR-4.4): the tool answers with a
 * guidance message instead.
 */

export const DOC_KINDS = ["docx", "xlsx", "pptx", "pdf"] as const;
export const DocKind = z.enum(DOC_KINDS);
export type DocKind = z.infer<typeof DocKind>;
/** Formats the tool names but never makes (FR-4.4): it answers with `DOC_HWP_HINT`. */
export const DOC_REFUSED_KINDS = ["hwp", "hwpx"] as const;

/** What the model is told when it asks for HWP (fixed words, FR-4.4). */
export const DOC_HWP_HINT =
  "한글(HWP·HWPX) 파일은 만들 수 없어요. 같은 내용을 DOCX(한글에서도 열려요)나 PDF로 만들 수 있어요 — kind를 docx 또는 pdf로 다시 요청하세요.";

/**
 * What the model is told when the conversation's file places are all taken (`doc_too_many_files` of `doc_create` and
 * `xlsx_fill`, the hint of `python_run`; fixed words, #340, #351): made files take places like uploads; the user goes
 * on in a new conversation, and a schedule's next run moves to a new one by itself — no file is promised (its input
 * may stay behind).
 */
export const DOC_TOO_MANY_FILES_HINT = `이 대화의 파일 자리(${FILE_LIMITS.perConversation}개 — 올린 파일과 에이전트가 만든 파일을 합쳐서)가 다 찼어요. 이 대화에서는 파일을 더 만들 수 없으니, 사용자에게 새 대화에서 이어서 하자고 알리세요. 예약이면 다음 회차는 새 예약 대화에서 실행돼요.`;

/** What the model is told when a PPTX holds characters whose width cannot be bounded (fixed words, #49). */
export const DOC_UNSUPPORTED_TEXT_HINT =
  "슬라이드(PPTX)에는 ‰·‱, 두세 칸 대시(⸺ ⸻), 아랍어 표현형 합자(ﷺ ﷽ 등)를 넣을 수 없어요. 그 글자를 다른 표기로 바꾸거나(예: ‰ → 퍼밀), docx·pdf로 만드세요.";

/**
 * Bounds of one `doc_create` call. The MCP request itself is at most 1 MB (packages/mcp-tools MAX_BODY_BYTES); these
 * keep one document's work small and predictable inside that. The output limit is below the upload limit
 * (FILE_LIMITS.bytes), and a generated file takes one of the conversation's `FILE_LIMITS.perConversation` places.
 */
export const DOC_LIMITS = {
  title: 200,
  fileName: 120,
  blocks: 300,
  /** One paragraph, heading, list item, caption or reference. */
  textChars: 10_000,
  /** All text of the document (every string counted, cells included). */
  totalChars: 300_000,
  listItems: 200,
  tables: 30,
  tableColumns: 30,
  tableRows: 1_000,
  cellChars: 1_000,
  /** Cells of all tables together. */
  totalCells: 20_000,
  images: 10,
  /** One image as stored (its upload). */
  imageBytes: 10 * 1024 * 1024,
  imagesTotalBytes: 25 * 1024 * 1024,
  /** Decoded size of one image (width × height): refused above it (a small file can be a huge picture). */
  imagePixels: 40_000_000,
  references: 200,
  /** The generated file. */
  outputBytes: 25 * 1024 * 1024,
} as const;

/**
 * Only characters an XML 1.0 document may hold (the office formats are XML): no C0 controls but tab, line feed and
 * carriage return, no DEL, no lone surrogate (as code points, `u` flag) and no U+FFFE / U+FFFF. Refused, never
 * changed: the file says what was asked or is not made.
 */
// eslint-disable-next-line no-control-regex -- refusing control characters is the point (tab and newlines allowed)
const TEXT = /^[^\0-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufffe\uffff]*$/u;
// eslint-disable-next-line no-control-regex -- a single line: no control characters at all except tab
const LINE = /^[^\0-\x08\x0a-\x1f\x7f\ud800-\udfff\ufffe\uffff]*$/u;
const text = (max: number = DOC_LIMITS.textChars) => z.string().max(max).regex(TEXT);
const line = (max: number) => z.string().max(max).regex(LINE);

/** A file of this conversation (#22): its id as the file list or an upload returned it. */
export const DocFileId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  .describe("id of a PNG or JPG file of this conversation (an upload sent with a message)");

export const DocCell = z.union([
  z.string().max(DOC_LIMITS.cellChars).regex(TEXT),
  z.number().finite(),
  z.null(),
]);
export type DocCell = z.infer<typeof DocCell>;

export const DocBlock = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("heading"),
    text: line(DOC_LIMITS.textChars).min(1),
    level: z.number().int().min(1).max(3).optional().describe("1 (default) to 3"),
  }),
  z.strictObject({ type: z.literal("paragraph"), text: text().min(1) }),
  z.strictObject({
    type: z.literal("list"),
    items: z.array(text().min(1)).min(1).max(DOC_LIMITS.listItems),
    ordered: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("table"),
    columns: z.array(line(DOC_LIMITS.cellChars)).min(1).max(DOC_LIMITS.tableColumns),
    rows: z.array(z.array(DocCell).max(DOC_LIMITS.tableColumns)).max(DOC_LIMITS.tableRows),
    caption: line(DOC_LIMITS.title).optional(),
  }),
  z.strictObject({
    type: z.literal("image"),
    fileId: DocFileId,
    caption: line(DOC_LIMITS.title).optional(),
  }),
  z.strictObject({
    type: z.literal("references"),
    title: line(DOC_LIMITS.title).optional().describe('default "참고문헌"'),
    items: z.array(text().min(1)).min(1).max(DOC_LIMITS.references),
  }),
]);
export type DocBlock = z.infer<typeof DocBlock>;

/** The document as the generator gets it (checked: `docInputProblem` is undefined). */
export const DocContent = z.strictObject({
  title: line(DOC_LIMITS.title).trim().min(1),
  subtitle: line(DOC_LIMITS.title).optional(),
  author: line(100).optional(),
  blocks: z.array(DocBlock).max(DOC_LIMITS.blocks),
});
export type DocContent = z.infer<typeof DocContent>;

/**
 * The limits the schema cannot express (totals across blocks, row widths). Undefined when the document fits;
 * otherwise the code: `doc_bad_input` (a row wider than its columns) or `doc_too_large`.
 */
export function docInputProblem(doc: DocContent): "doc_bad_input" | "doc_too_large" | undefined {
  let chars = doc.title.length + (doc.subtitle?.length ?? 0) + (doc.author?.length ?? 0);
  let cells = 0;
  let tables = 0;
  let images = 0;
  for (const b of doc.blocks) {
    switch (b.type) {
      case "heading":
      case "paragraph":
        chars += b.text.length;
        break;
      case "list":
        for (const i of b.items) chars += i.length;
        break;
      case "references":
        chars += b.title?.length ?? 0;
        for (const i of b.items) chars += i.length;
        break;
      case "image":
        images++;
        chars += b.caption?.length ?? 0;
        break;
      case "table":
        tables++;
        if (b.rows.some((r) => r.length !== b.columns.length)) return "doc_bad_input";
        cells += b.columns.length * (b.rows.length + 1);
        chars += b.caption?.length ?? 0;
        for (const c of b.columns) chars += c.length;
        for (const r of b.rows) for (const c of r) chars += typeof c === "string" ? c.length : 0;
        break;
    }
  }
  if (tables > DOC_LIMITS.tables || images > DOC_LIMITS.images) return "doc_too_large";
  if (cells > DOC_LIMITS.totalCells || chars > DOC_LIMITS.totalChars) return "doc_too_large";
  return undefined;
}

/** Outcome codes of `doc_create` and `xlsx_fill` (shown to the model as `{ error }`, logged as `docCode`). */
export const DOC_CODES = [
  "doc_not_allowed",
  "doc_bad_input",
  "doc_too_large",
  "doc_unsupported_text",
  "doc_hwp_unsupported",
  "doc_image_not_found",
  "doc_image_unsupported",
  "doc_image_too_large",
  "doc_output_too_large",
  "doc_too_many_files",
  "doc_invalid",
  "doc_failed",
  "doc_timeout",
  "doc_limit",
  "doc_busy",
  "doc_unavailable",
  // xlsx_fill (#329): the input workbook.
  "doc_file_not_found",
  "doc_file_unsupported",
  "doc_file_encrypted",
  "doc_file_invalid",
  "doc_file_too_large",
  "doc_sheet_not_found",
] as const;
export type DocCode = (typeof DOC_CODES)[number];

// ---- xlsx_fill (#329) ------------------------------------------------------------------------------------------

/**
 * Filling chosen cells of an Excel workbook of the conversation (#329): the agent names cells — a list, or blocks (a
 * start cell and a table of values) — and gets a NEW conversation file in which only those cells changed. Bounds of
 * one call; the MCP request itself is at most 1 MB (packages/mcp-tools MAX_BODY_BYTES), so many cells fit only with
 * short values. The document worker keeps the same numbers (apps/server/docgen/xlsx-fill.mjs `FILL_LIMITS`, tested).
 */
export const XLSX_FILL_LIMITS = {
  /** The workbook as stored (zipped). */
  fileBytes: 10 * 1024 * 1024,
  /** All entries of the package together once unzipped (one entry included). */
  unzippedBytes: 100 * 1024 * 1024,
  /** Entries of the package. */
  entries: 5_000,
  /** Unzipped / zipped of an entry above 1 MiB (an ordinary XML part is about 10:1). */
  ratio: 400,
  /** Cells written by one call: listed cells and block values together (a block's `null` is not a cell). */
  cells: 20_000,
  /** Values of all blocks of one call, `null` included, before they are expanded. */
  blockEntries: 100_000,
  /** Sheets one call names. */
  sheets: 50,
  /** One value, and all text values together (as `doc_create`'s table cells). */
  valueChars: DOC_LIMITS.cellChars,
  totalChars: DOC_LIMITS.totalChars,
} as const;

/** Excel's last column (XFD) and row. */
export const XLSX_MAX_COLUMN = 16_384;
export const XLSX_MAX_ROW = 1_048_576;

/** Why a designated cell was not written (C3): always for the first three, without `overwrite` for the last. */
export const XLSX_SKIP_REASONS = ["formula", "merged", "table_header", "has_value"] as const;
export type XlsxSkipReason = (typeof XLSX_SKIP_REASONS)[number];

/** A cell's address as the tool takes it: column letters and a row number (`AB12`) — no `$`, no sheet. */
export const XLSX_CELL_REF = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/;

/** Row and column (1-based) of an address inside Excel's grid; undefined otherwise. */
export function parseCellRef(ref: string): { row: number; col: number } | undefined {
  const m = XLSX_CELL_REF.exec(ref);
  if (!m) return undefined;
  let col = 0;
  for (const ch of m[1]!) col = col * 26 + (ch.charCodeAt(0) - 64);
  const row = Number(m[2]);
  return col <= XLSX_MAX_COLUMN && row <= XLSX_MAX_ROW ? { row, col } : undefined;
}

/** The address of a 1-based row and column (`2, 28` → `AB2`). */
export function cellRef(row: number, col: number): string {
  let s = "";
  for (let x = col; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return `${s}${row}`;
}

/**
 * A value to write: a number (a numeric cell) or text (always a text cell — never a formula, whatever it starts
 * with). XML-safe characters only, as every document text; an empty string is no value (a block leaves a cell out
 * with `null`).
 */
export const XlsxValue = z.union([
  z.string().min(1).max(XLSX_FILL_LIMITS.valueChars).regex(TEXT),
  z.number().finite(),
]);
export type XlsxValue = z.infer<typeof XlsxValue>;

/** One designated cell after expansion: the sheet's place in the workbook (`sheet-<n>`), row, column and value. */
export type XlsxTarget = { sheetNo: number; row: number; col: number; value: XlsxValue };

/** A call's sheets as the tool takes them (packages/mcp-tools `XLSX_FILL_TOOL`): cells, blocks or both. */
export type XlsxFillSheet = {
  sheet: string;
  cells?: { cell: string; value: XlsxValue }[] | undefined;
  blocks?: { start: string; rows: (XlsxValue | null)[][] }[] | undefined;
};

/**
 * The designated cells of a call (C13): each sheet's listed cells in order, then its blocks expanded row by row from
 * their start cell (`null` leaves a cell out; rows may differ in length). One list, whatever the input form — the
 * same checks and the same file follow. The code when the call is not acceptable: `doc_bad_input` (a sheet named
 * twice or with nothing, an address outside the grid, a cell named twice), `doc_too_large` (over the limits).
 */
export function expandXlsxFill(
  sheets: readonly XlsxFillSheet[],
): { targets: XlsxTarget[] } | { problem: "doc_bad_input" | "doc_too_large" } {
  const targets: XlsxTarget[] = [];
  const seenSheets = new Set<number>();
  const seen = new Set<string>();
  let entries = 0;
  let chars = 0;
  const add = (sheetNo: number, row: number, col: number, value: XlsxValue): boolean => {
    const key = `${sheetNo}:${row}:${col}`;
    if (seen.has(key)) return false;
    seen.add(key);
    targets.push({ sheetNo, row, col, value });
    if (typeof value === "string") chars += value.length;
    return true;
  };
  for (const s of sheets) {
    const m = /^sheet-([1-9][0-9]{0,4})$/.exec(s.sheet);
    if (!m) return { problem: "doc_bad_input" };
    const sheetNo = Number(m[1]);
    if (seenSheets.has(sheetNo) || (!s.cells?.length && !s.blocks?.length))
      return { problem: "doc_bad_input" };
    seenSheets.add(sheetNo);
    for (const c of s.cells ?? []) {
      const at = parseCellRef(c.cell);
      if (!at || !add(sheetNo, at.row, at.col, c.value)) return { problem: "doc_bad_input" };
    }
    for (const b of s.blocks ?? []) {
      const at = parseCellRef(b.start);
      if (!at) return { problem: "doc_bad_input" };
      for (const [i, values] of b.rows.entries()) {
        entries += values.length;
        if (entries > XLSX_FILL_LIMITS.blockEntries) return { problem: "doc_too_large" };
        for (const [j, value] of values.entries()) {
          if (value === null) continue;
          const row = at.row + i;
          const col = at.col + j;
          if (row > XLSX_MAX_ROW || col > XLSX_MAX_COLUMN || !add(sheetNo, row, col, value))
            return { problem: "doc_bad_input" };
        }
      }
    }
    if (targets.length > XLSX_FILL_LIMITS.cells) return { problem: "doc_too_large" };
  }
  if (!targets.length) return { problem: "doc_bad_input" };
  if (chars > XLSX_FILL_LIMITS.totalChars) return { problem: "doc_too_large" };
  return { targets };
}

/** Fixed words the model gets with a refusal of the input workbook (C7, D8): what to ask the user for. */
export const XLSX_FILL_HINTS: Partial<Record<DocCode, string>> = {
  doc_file_encrypted:
    "암호가 걸린 엑셀 파일이라 열 수 없어요. 엑셀에서 암호를 푼 뒤 다시 올려 달라고 안내하세요.",
  doc_file_unsupported:
    "칸을 채울 수 있는 파일은 매크로가 없는 표준 엑셀 통합 문서(.xlsx)뿐이에요. 엑셀에서 'Excel 통합 문서(*.xlsx)'로 다시 저장해 올려 달라고 안내하세요.",
  doc_file_too_large:
    "파일이 너무 커요(압축 10MB, 풀었을 때 100MB, 내부 항목 5,000개까지). 필요한 시트만 남긴 파일을 올려 달라고 안내하세요.",
  doc_file_invalid:
    "파일이 손상됐거나 읽을 수 없는 구조예요. 엑셀에서 열어 다시 저장한 뒤 올려 달라고 안내하세요.",
};
