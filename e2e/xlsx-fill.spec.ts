import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { FILL_AREA, fillValue } from "../apps/server/src/runtime/fake-xlsx.js";
import { readXlsx } from "../apps/server/test/helpers/doc-parse.js";
import { newConversation, newMember, signIn } from "./helpers.js";

/**
 * 올린 엑셀의 지정한 칸만 채운 사본 (#329, C10): the son uploads a workbook and asks to fill AB2:BC136 — the FakeRuntime
 * (`/xlsx-fill`, fake-xlsx.ts) calls our real `file_list` and ONE `xlsx_fill` whose single block holds the 3,780
 * values. The reply shows exactly one file chip; the browser downloads it and the 3,780 cells hold the values; the
 * conversation holds the upload and that one result. Desktop and mobile projects.
 *
 * The e2e server is a production build, and production always runs the document worker in the macOS sandbox (the
 * in-process test switch is refused there) — so this spec runs where that sandbox exists. Elsewhere the same scenario
 * runs in `apps/server/test/xlsx-fill.test.ts` (FakeRuntime, the worker in process).
 */
test.skip(process.platform !== "darwin", "xlsx_fill needs the macOS sandbox in a production server");

const WORKBOOK = fs.readFileSync(path.join(import.meta.dirname, "../fixtures/xlsx/fill-form.xlsx"));
const NAME = "fill-form (채움).xlsx";

test("올린 엑셀 → 블록 입력 한 번으로 3,780칸 → 결과 파일 칩 하나 → 내려받은 파일의 지정한 칸에 값", async ({
  page,
  browser,
  baseURL,
}) => {
  // A member of their own for each test: the document worker takes one run per user at a time (DOC_SLOTS).
  await signIn(page, baseURL!, await newMember(browser, baseURL!, "xlsx-son", true));
  const conv = await newConversation(page.request, baseURL!, `엑셀 ${crypto.randomUUID().slice(0, 8)}`);
  await page.goto(`/c/${conv.id}`);
  await page.getByTestId("file-input").setInputFiles([
    {
      name: "fill-form.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: WORKBOOK,
    },
  ]);
  await expect(page.getByTestId("attachment").first()).toHaveAttribute("data-status", "done");
  const replies = page.getByTestId("assistant");
  // The server runs at most two document jobs at once (DOC_SLOTS, as for doc_create): when the other tests of this run
  // hold both, the tool answers `doc_busy` and makes nothing — the next turn asks again, as the agent would. Each turn
  // is still ONE block call of the 3,780 cells, and the conversation ends with exactly one result file (checked below).
  const reply = replies.last();
  for (let attempt = 1; ; attempt++) {
    const before = await replies.count();
    await page.getByLabel("메시지 입력").fill("/xlsx-fill");
    await page.getByLabel("메시지 입력").press("Enter");
    await expect(replies).toHaveCount(before + 1, { timeout: 30_000 });
    await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 60_000 });
    if (attempt === 8 || !(await reply.textContent())?.includes("doc_busy")) break;
    await page.waitForTimeout(400 * attempt);
  }
  await expect(reply).toContainText("3780칸을 채운 사본을 만들었어요");
  const chip = reply.getByTestId("file-ref");
  await expect(chip).toHaveCount(1);
  await expect(chip).toHaveText(/fill-form \(채움\)\.xlsx/);

  // A real download through the browser (#22's original-file route).
  const [download] = await Promise.all([page.waitForEvent("download"), chip.click()]);
  expect(download.suggestedFilename()).toBe(NAME);
  const sheet = (await readXlsx(fs.readFileSync((await download.path())!))).getWorksheet("명단")!;
  let cells = 0;
  for (let r = FILL_AREA.firstRow; r < FILL_AREA.firstRow + FILL_AREA.rows; r++)
    for (let c = FILL_AREA.firstCol; c < FILL_AREA.firstCol + FILL_AREA.cols; c++) {
      expect(sheet.getCell(r, c).value).toBe(fillValue(r, c));
      cells++;
    }
  expect(cells).toBe(3_780);
  // The upload and exactly one result file in the conversation.
  const list = (await (await page.request.get(`/api/conversations/${conv.id}/files`)).json()) as {
    items: { name: string }[];
  };
  expect(list.items.map((f) => f.name).sort()).toEqual([NAME, "fill-form.xlsx"]);
});
