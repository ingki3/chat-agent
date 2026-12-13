import { z } from "zod";
import {
  DOC_KINDS,
  DOC_LIMITS,
  DOC_REFUSED_KINDS,
  DocBlock,
  FILE_LIMITS,
  XLSX_CELL_REF,
  XLSX_FILL_LIMITS,
  XLSX_MAX_COLUMN,
  XlsxValue,
} from "@agentlee/shared";
import { xlsxSheetId } from "./files.js";
import type { ServerToolInfo } from "./index.js";

/**
 * Document generation tool of the common MCP server (#49, PRD FR-4.4·4.7·5.6): what the model sees. How the file is
 * made (a sandboxed worker with pinned libraries), checked and stored (the conversation's files, #22) is the host's
 * business (apps/server docgen). The scope — whose file, which conversation, which run — comes from the run's token.
 */
export const DOC_CREATE_TOOL: ServerToolInfo = {
  name: "doc_create",
  description:
    "Makes a downloadable document file from structured blocks and stores it with this conversation's files: kind docx (Word report), xlsx (Excel: each table becomes its own sheet), pptx (slides: the title slide, then a slide per heading; each table and image gets its own slide; ‰ ‱, ⸺ ⸻ and Arabic presentation-form ligatures are refused in pptx) or pdf. HWP/HWPX cannot be made — offer docx or pdf. Blocks, in order: heading (text, level 1-3), paragraph (text), list (items, ordered), table (columns, rows of cells — string, number or null; each row as long as columns; caption), image (fileId of a PNG/JPG file of this conversation that the user sent; never a URL), references (items, e.g. APA entries; title). Returns fileId, name, url (download) and `document` — pass that to artifact_create with kind document to show it on its artifact page. The download link is also shown under your reply. " +
    `Each call stores one new file in this conversation; a conversation holds at most ${FILE_LIMITS.perConversation} files — uploads and files made by tools together — and when they are all taken the call answers doc_too_many_files with a hint of what to tell the user.`,
  input: {
    kind: z.enum([...DOC_KINDS, ...DOC_REFUSED_KINDS]),
    title: z
      .string()
      .trim()
      .min(1)
      .max(DOC_LIMITS.title)
      .describe("Document title (first line / title slide)."),
    subtitle: z.string().max(DOC_LIMITS.title).optional(),
    author: z.string().max(100).optional(),
    fileName: z
      .string()
      .min(1)
      .max(DOC_LIMITS.fileName)
      .optional()
      .describe("File name without extension; default: the title."),
    blocks: z.array(DocBlock).max(DOC_LIMITS.blocks),
  },
};

const cellAddress = z.string().regex(XLSX_CELL_REF);

/**
 * Filling chosen cells of a conversation's workbook (#329): the result is a new file of the conversation; the original
 * is never changed. The working rules below are written in our own words after the idea of Anthropic's xlsx skill
 * (anthropics/skills, skills/xlsx, Apache-2.0: write only the designated input cells, leave every existing formula
 * as it is, follow the file's own conventions) — no text of it is copied (docs/ops.md §29.7).
 */
export const XLSX_FILL_TOOL: ServerToolInfo = {
  name: "xlsx_fill",
  description:
    'Fills chosen cells of an Excel workbook (.xlsx) of this conversation — an uploaded one, or one made in this conversation by this tool or doc_create — and saves the result as a NEW file "<name> (채움).xlsx"; the original file is never changed. Everything else in the workbook stays exactly as it was (other cells, sheets, formatting, formulas, notes, merged cells, charts). Working rules: write only the cells the user asked to fill — never any other cell; leave every existing formula as it is (formula cells are skipped); follow the file\'s own conventions (the units, number-or-text, date and wording style of the values already in that column); set overwrite: true only when the user asked to replace existing values — otherwise cells that already hold a value are skipped. Formula cells, merged cells other than the top-left one and Excel table header cells are never written. Name the sheet by its id from file_read ("sheet-2" = the second sheet) and each cell by its address (file_read shows it before each value, e.g. ⟦F2⟧). Give the values as cells [{cell, value}] or as blocks [{start, rows}] — a block is a table of values written right and down from its start cell (null leaves that cell as it is; a whole area in one block is much shorter than a list). value: a JSON number for numbers (a numeric cell), a string for text (always text — never a formula, even when it starts with = + - @); never an empty string. Up to 20,000 cells in one call, within a 1 MB request. Each call makes a new file (at most 20 files in a conversation), so do one task in one call; to change the result again, pass its fileId. When no cell can be written (every one skipped), no file is made and no file place is used: only written: 0 and the skipped cells with their reasons come back. Returns fileId, url, written, skipped (sheet, reason, cells) and manualCalc. In your answer, say how many cells were filled and list the skipped ones; when manualCalc is true, tell the user to press F9 in Excel to recalculate. Keep the sources of the values in your answer\'s citations (cite / file_cite), not in the file.',
  input: {
    fileId: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      .describe("The .xlsx file of this conversation (a fileId from file_list)."),
    sheets: z
      .array(
        z.strictObject({
          sheet: xlsxSheetId.describe('The sheet, by its id from file_read ("sheet-1" = the first sheet).'),
          cells: z
            .array(
              z.strictObject({
                cell: cellAddress.describe('The cell\'s address, like "B2".'),
                value: XlsxValue,
              }),
            )
            .max(XLSX_FILL_LIMITS.cells)
            .optional(),
          blocks: z
            .array(
              z.strictObject({
                start: cellAddress.describe("The block's top-left cell."),
                rows: z
                  .array(z.array(XlsxValue.nullable()).min(1).max(XLSX_MAX_COLUMN))
                  .min(1)
                  .max(XLSX_FILL_LIMITS.blockEntries)
                  .describe("Rows of values from the start cell rightwards; null leaves a cell as it is."),
              }),
            )
            .max(XLSX_FILL_LIMITS.cells)
            .optional(),
        }),
      )
      .min(1)
      .max(XLSX_FILL_LIMITS.sheets),
    overwrite: z
      .boolean()
      .optional()
      .describe("Replace cells that already hold a value — only when the user asked for that."),
  },
};

export const DOC_TOOLS: readonly ServerToolInfo[] = [DOC_CREATE_TOOL, XLSX_FILL_TOOL];
