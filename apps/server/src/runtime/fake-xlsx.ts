/**
 * Filling an uploaded workbook (#329) for the FakeRuntime, the e2e run and the unit tests: "이 엑셀의 AB~BC 열을 채워
 * 줘" as real calls of our MCP tools — `file_list`, then ONE `xlsx_fill` whose single block holds the 135 × 28 values of
 * AB2:BC136 of the first sheet (C10) — and a short answer quoting what the tool wrote. Made for
 * `fixtures/xlsx/fill-form.xlsx` (its "명단" sheet); the values are fixed so the tests can find them in the result.
 */

/** The filled area: sheet-1, rows 2–136, columns AB (28) to BC (55). */
export const FILL_AREA = {
  sheet: "sheet-1",
  start: "AB2",
  firstRow: 2,
  rows: 135,
  firstCol: 28,
  cols: 28,
} as const;

/** The value written at a row and column of the area: text in odd columns, a number in even ones. */
export const fillValue = (row: number, col: number): string | number =>
  col % 2 ? `값 ${row}-${col}` : row * 100 + col;

export type XlsxCall = { tool: "file_list" | "xlsx_fill"; input: Record<string, unknown> };

/** The calls of the turn (`$0.…` = the file list's answer) and its answer (`{{$1.…}}` = the fill's). */
export function xlsxFillScenario(): { calls: XlsxCall[]; answer: string } {
  const rows = Array.from({ length: FILL_AREA.rows }, (_, r) =>
    Array.from({ length: FILL_AREA.cols }, (_, c) =>
      fillValue(FILL_AREA.firstRow + r, FILL_AREA.firstCol + c),
    ),
  );
  return {
    calls: [
      { tool: "file_list", input: {} },
      {
        tool: "xlsx_fill",
        input: {
          fileId: "$0.items.0.fileId",
          sheets: [{ sheet: FILL_AREA.sheet, blocks: [{ start: FILL_AREA.start, rows }] }],
        },
      },
    ],
    answer: "{{$1.written}}칸을 채운 사본을 만들었어요. 원본은 그대로예요. 아래에서 내려받을 수 있어요.",
  };
}
