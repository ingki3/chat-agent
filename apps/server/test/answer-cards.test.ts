import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ANSWER_CARDS, ANSWER_COMPONENTS } from "@agentlee/shared";
import { REPO_ROOT } from "../src/config.js";
import { evidenceIn, evidenceProblem, testNames, unreadable } from "./helpers/code-evidence.js";

/** The cards of a conversation (#725, docs/decisions/answer-components.md '카드'): their rules, list and column each. */
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const DOC = "docs/decisions/answer-components.md";
const LINES = ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8"];
const ROWS = "F2·K4,F3,F4,F5 S2·S3,F5 S7,F5 S8,F6 B5,F7,K1,K2,K3,T4,F8,F9,F10".split(",");

const section = () => {
  const doc = read(DOC);
  const at = doc.indexOf("\n## 카드 (#725)\n");
  expect(at, `${DOC}에 '## 카드 (#725)' 절이 없다`).toBeGreaterThan(-1);
  return doc.slice(at + 1, doc.indexOf("\n## ", at + 1)).split("\n");
};
const cells = (row: string) =>
  row
    .split("|")
    .slice(1, -1)
    .map((c) => c.trim());
/** The cells after the first of the one row that begins with `name`. */
const rowOf = (lines: string[], name: string) => {
  const rows = lines.map(cells).filter(([first]) => first === name || first?.startsWith(`${name} `));
  expect(rows, `${DOC}의 '카드' 절에 '${name}' 행이 하나 있어야 한다`).toHaveLength(1);
  return rows[0]!.slice(1);
};

describe("the cards (#725)", () => {
  it("C1: the convention holds for them, with four rules — each says what breaking it does — and two test lines", () => {
    const lines = section();
    expect(lines.join("\n")).toContain("규약 본문의 칸과 규칙을 그대로 따르고");
    for (const rule of ["**K1**", "**K2**", "**K3**", "**K4**"]) {
      const row = rowOf(lines, rule);
      expect(row, rule).toHaveLength(2);
      for (const cell of row) expect(cell, rule).not.toBe("");
    }
    for (const line of ["**T7**", "**T8**"]) expect(lines.join("\n")).toContain(line);
  });

  it("C3: the six, each once, with what F1 to F3 ask", () => {
    expect(ANSWER_CARDS.map((c) => c.id)).toEqual([
      "card.research",
      "card.discussion",
      "card.schedule",
      "card.memory",
      "card.video",
      "card.compose",
    ]);
    const ids = [...ANSWER_CARDS, ...ANSWER_COMPONENTS].map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of ANSWER_CARDS) {
      expect(c.name.trim(), c.id).not.toBe("");
      expect(c.issue, c.id).toBeGreaterThan(0);
    }
  });

  it.each(ANSWER_CARDS.map((c) => [c.id, c] as const))(
    "C3: %s names its tests for T1–T8 by their whole names, or says why there is none",
    (id, card) => {
      expect(Object.keys(card.tests), `${id}의 시험 줄`).toEqual(LINES);
      for (const [line, tests] of Object.entries(card.tests)) {
        if ("none" in tests) {
          expect(tests.none.trim(), `${id} ${line}: 시험이 없는 까닭`).not.toBe("");
          continue;
        }
        expect(tests.length, `${id} ${line}: 시험도 까닭도 없다`).toBeGreaterThan(0);
        for (const t of tests)
          expect(
            testNames(t.file, read(t.file)).includes(t.test),
            `${id} ${line}: ${t.file}에 이름이 "${t.test}"인 시험이 없다`,
          ).toBe(true);
      }
    },
  );

  it("C3: a test's name is a call's in the code: not a comment's, a longer name's, a skipped test's or a step's", () => {
    const code = `
      // it("only said", () => {});
      /* test("only said too", () => {}); */
      const s = 'it("in a text", () => {})';
      it("one (#1): 둘 \\"셋\\"", () => {});
      it.each([1])("each %s", () => {});
      it.skipIf(!s)("when there", () => {});
      test(\`with \${s} in it\`, async () => { await test.step("a step", f); });
      test.describe("a group", () => {});
      it.skip("left out", () => {});
      it.todo("to come");
      submit("another call");
    `;
    expect(testNames("a.test.ts", code)).toEqual([
      'one (#1): 둘 "셋"',
      "each %s",
      "when there",
      "with ${s} in it",
    ]);
  });

  it("C5: the table has a column for each card, in the list's order, and every row is filled, with why", () => {
    const lines = section();
    const columns = rowOf(lines, "칸").map((c) => /^`([^`]+)`/.exec(c)?.[1]);
    const ids = ANSWER_CARDS.map((c) => c.id);
    const missing = ids.filter((id) => !columns.includes(id));
    expect(missing, `${DOC}의 '카드' 표에 열이 없다: ${missing.join(", ")}`).toEqual([]);
    expect(columns, "표의 열은 목록과 같은 차례다").toEqual(ids);
    for (const name of ROWS) {
      const row = rowOf(lines, name);
      expect(row, name).toHaveLength(ANSWER_CARDS.length);
      for (const [i, cell] of row.entries())
        expect(cell, `${ANSWER_CARDS[i]!.id}의 '${name}' 칸`).toMatch(
          /^(맞음( — \S.*)?|(차이|해당 없음) — \S.*)$/,
        );
    }
  });

  it("C5: what the table names is in the code as it is now", () => {
    const table = section().filter((l) => l.startsWith("|"));
    expect(table.flatMap(unreadable), "근거는 `이름` (`파일`) 꼴로 적는다").toEqual([]);
    const refs = table.flatMap(evidenceIn);
    expect(refs.length).toBeGreaterThanOrEqual(30);
    const codeOf = (f: string) => (fs.existsSync(path.join(REPO_ROOT, f)) ? read(f) : undefined);
    const gone = refs.flatMap((e) => evidenceProblem(e, codeOf(e.file)) ?? []);
    expect(gone, gone.join("\n")).toEqual([]);
  });
});
