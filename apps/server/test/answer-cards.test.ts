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
/**
 * The cells of each row among `lines`, read once: names, cells and evidence all go by them. Whatever stands before a
 * row's first `|` is no matter; a line with a `|` that is no whole row cannot be read, and fails.
 */
const rowsIn = (lines: string[]): string[][] =>
  lines.flatMap((l) => {
    const line = l.trim();
    if (!line.includes("|")) return [];
    if (!/^\|.*\|$/.test(line))
      throw new Error(`표의 줄로 보이는데 읽지 못했다(\`| 칸 |\` 꼴로 적는다): ${line}`);
    const cells = line.slice(1, -1).split("|");
    return [cells.map((c) => c.trim())];
  });
/** The cells after the first of the one row that begins with `name`. */
const rowOf = (rows: string[][], name: string) => {
  const found = rows.filter(([first]) => first === name || first?.startsWith(`${name} `));
  expect(found, `${DOC}의 '카드' 절에 '${name}' 행이 하나 있어야 한다`).toHaveLength(1);
  return found[0]!.slice(1);
};
const evidenceOf = (rows: string[][]) => rows.flat().flatMap(evidenceIn);

describe("the cards (#725)", () => {
  it("C1: the convention holds for them, with four rules — each says what breaking it does — and two test lines", () => {
    const lines = section();
    const rows = rowsIn(lines);
    expect(lines.join("\n")).toContain("규약 본문의 칸과 규칙을 그대로 따르고");
    for (const rule of ["**K1**", "**K2**", "**K3**", "**K4**"]) {
      const row = rowOf(rows, rule);
      expect(row, rule).toHaveLength(2);
      for (const cell of row) expect(cell, rule).not.toBe("");
    }
    for (const line of ["**T7**", "**T8**"]) expect(lines.join("\n")).toContain(line);
  });

  it("C3: the seven, each once, with what F1 to F3 ask", () => {
    expect(ANSWER_CARDS.map((c) => c.id)).toEqual([
      "card.research",
      "card.discussion",
      "card.schedule",
      "card.memory",
      "card.video",
      "card.compose",
      "card.meeting",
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
            `${id} ${line}: ${t.file}에 이름이 "${t.test}"인 시험이 없거나, ${DOC} '카드' 절이 인정하는 모양이 아니다`,
          ).toBe(true);
      }
    },
  );

  const BODY = "() => { run(); }";
  const VITEST = `import { describe, expect, it, test } from "vitest";\n`;
  const PLAYWRIGHT = `import { test } from "@playwright/test";\n`;
  it.each<[string, string]>([
    [
      "another module's",
      `import { expect } from "vitest"; import { test } from "./fake.js"; test("gone", ${BODY});`,
    ],
    ["another name of the library's", `import { expect as test } from "vitest"; test("gone", ${BODY});`],
    ["nobody's", `test("gone", ${BODY}); it("gone", ${BODY});`],
    [
      "without a body",
      `${VITEST}it("gone"); it("gone", () => {}); it("gone", () => { /* run(); */ }); it("gone", f);`,
    ],
    ["with options", `${VITEST}it("gone", { skip: true }, ${BODY}); it("gone", { todo: true }, ${BODY});`],
    [
      "with options last",
      `${VITEST}it("gone", ${BODY}, { skip: true }); it("gone", ${BODY}, 5, { skip: true });`,
    ],
    ...[
      "skip",
      "todo",
      "only",
      "skipIf(x)",
      "runIf(x)",
      "for([1])",
      "skip.each([1])",
      "each([1]).skip",
      "each([1]).skip([1])",
    ].map((m): [string, string] => [`it.${m}`, `${VITEST}it.${m}("gone", ${BODY});`]),
    ["test.fixme", `${PLAYWRIGHT}test.fixme("gone", ${BODY});`],
    ["under a condition", `${VITEST}if (x) { it("gone", ${BODY}); }\nx && it("gone", ${BODY});`],
    ["in a loop", `${VITEST}for (const x of xs) { it("gone", ${BODY}); }`],
    [
      "in another function",
      `${VITEST}function f() { it("gone", ${BODY}); }\nf(() => { it("gone", ${BODY}); });`,
    ],
    ...["describe.skip", "describe.skip.each([1])", "describe.skipIf(x)", "test.describe.fixme", "group"].map(
      (g): [string, string] => [`in ${g}`, `${VITEST}${g}("g", () => { it("gone", ${BODY}); });`],
    ),
    ["in a group with options", `${VITEST}describe("g", { skip: true }, () => { it("gone", ${BODY}); });`],
    ...["...group", "...group, 5", "NAME", "Store"].map((g): [string, string] => [
      `in a group called with (${g})`,
      `${VITEST}describe(${g}, () => { it("gone", ${BODY}); });`,
    ]),
    [
      "with its arguments spread",
      `${VITEST}it(...gone, ${BODY}); it("gone", ...rest); it("gone", ${BODY}, ...rest);`,
    ],
    ["with its table spread", `${VITEST}it.each(...tables)("gone", ${BODY}); it.each()("gone", ${BODY});`],
  ])("C3: only the shapes agreed on are tests: not one %s", (_, code) => {
    expect(testNames("a.test.ts", code)).toEqual([]);
  });

  it.each([
    ["a parameter", `function check(test: (s: string) => boolean) { return test("gone"); }`],
    ["an arrow's parameter", `const check = (it: (s: string) => void) => it("gone");`],
    ["a variable", `function check() { const it = (s: string) => s; it("gone"); }`],
    ["a name taken out of an object", `function check(o: O) { const { run: test } = o; test("gone"); }`],
    ["a function", `{ function test(s: string) {} test("gone"); }`],
    [
      "a group's parameter",
      `function check(describe: F) { describe("g", () => { it("gone", () => {}); }); }`,
    ],
  ])("C3: a file that gives the name to %s too is refused, whosever the call is", (_, more) => {
    const code = `${VITEST}it("here", ${BODY});\n${more}`;
    expect(() => testNames("a.test.ts", code)).toThrow("a.test.ts");
  });

  it("C3: a test is called by its name, or with a table, with a body: at the top of the file or in a group so called", () => {
    const code = `
      import { describe, it } from "vitest";
      import { test } from "@playwright/test";
      // it("only said", ${BODY});
      const s = 'it("in a text", ${BODY})';
      it("one (#1): 둘 \\"셋\\"", ${BODY});
      test(\`with \${s} in it\`, async ({ page }) => { await test.step("a step", ${BODY}); });
      describe("a group", () => {
        it.each([1])("each %s", ${BODY});
        describe.each(TABLE)("$name", function () { it("its time set", async ${BODY}, 60_000); });
      });
      submit("another call", ${BODY});
    `;
    expect(testNames("a.test.ts", code)).toEqual([
      'one (#1): 둘 "셋"',
      "with ${s} in it",
      "each %s",
      "its time set",
    ]);
  });

  it("C5: a row is read whatever stands before it, its evidence with it; a table's line that cannot be read fails", () => {
    const row = "| F3 값 | 맞음 — `gone` (`a.ts`) |";
    for (const before of ["", " ", "   ", "\t"]) {
      const rows = rowsIn([before + row]);
      expect(rowOf(rows, "F3")).toEqual(["맞음 — `gone` (`a.ts`)"]);
      expect(evidenceOf(rows).map((e) => e.name)).toEqual(["gone"]);
    }
    expect(rowsIn(["", "- 글 한 줄", "|---|---|"])).toEqual([["---", "---"]]);
    for (const line of ["F3 값 | 맞음 |", "| F3 값 | 맞음", "- | F3 값 | 맞음 |"])
      expect(() => rowsIn([line]), line).toThrow(line);
  });

  it("C5: the table has a column for each card, in the list's order, and every row is filled, with why", () => {
    const rows = rowsIn(section());
    const columns = rowOf(rows, "칸").map((c) => /^`([^`]+)`/.exec(c)?.[1]);
    const ids = ANSWER_CARDS.map((c) => c.id);
    const missing = ids.filter((id) => !columns.includes(id));
    expect(missing, `${DOC}의 '카드' 표에 열이 없다: ${missing.join(", ")}`).toEqual([]);
    expect(columns, "표의 열은 목록과 같은 차례다").toEqual(ids);
    for (const name of ROWS) {
      const row = rowOf(rows, name);
      expect(row, name).toHaveLength(ANSWER_CARDS.length);
      for (const [i, cell] of row.entries())
        expect(cell, `${ANSWER_CARDS[i]!.id}의 '${name}' 칸`).toMatch(
          /^(맞음( — \S.*)?|(차이|해당 없음) — \S.*)$/,
        );
    }
  });

  it("C5: what the table names is in the code as it is now", () => {
    const rows = rowsIn(section());
    expect(rows.flat().flatMap(unreadable), "근거는 `이름` (`파일`) 꼴로 적는다").toEqual([]);
    const refs = evidenceOf(rows);
    expect(refs.length).toBeGreaterThanOrEqual(30);
    const codeOf = (f: string) => (fs.existsSync(path.join(REPO_ROOT, f)) ? read(f) : undefined);
    const gone = refs.flatMap((e) => evidenceProblem(e, codeOf(e.file)) ?? []);
    expect(gone, gone.join("\n")).toEqual([]);
  });
});
