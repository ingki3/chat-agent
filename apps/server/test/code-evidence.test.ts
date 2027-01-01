import { describe, expect, it } from "vitest";
import { evidenceIn, evidenceProblem, unreadable } from "./helpers/code-evidence.js";

/** #690: evidence by file and name, on made-up code — what holds, and what fails and says so. */
const CODE = `
import { mask } from "./mask.js";
type Row = { text: string };
export function save(row: Row): string;
export function save(row: Row) {
  const clean = mask(row.text);
  if (!clean) throw new Error("no_text");
  return files
    .url(clean);
}
class Store {
  // read() once called mask() too.
  read(mask: string) {
    return "mask() is not called here";
  }
}
const first = () => { const r = mask("a"); };
const second = () => { const r = mask("b"); };
const config = () => ({ level: "strict", look: mask("c"), locked: ["level", "strict"], a: { depth: 1 }, b: { depth: 1 } });
`;
const problem = (ref: string, code: string | undefined = CODE) => {
  const [e, ...more] = evidenceIn(ref);
  expect(more).toEqual([]);
  return evidenceProblem(e!, code);
};

describe("evidence by name (#690)", () => {
  it.each([
    "`save` (`a/b.ts`)", // its overload's signature is not a second definition
    "`Row` (`a/b.ts`)",
    "`Store` (`a/b.ts`)",
    "`read` (`a/b.ts`)",
    "`clean` (`a/b.ts`)",
    "`mask` (`a/b.ts` `clean`)",
    "`no_text` (`a/b.ts` `save`)",
    "`files.url` (`a/b.ts` `save`)",
    "`strict` (`a/b.ts` `config.level`)",
    "`mask` (`a/b.ts` `config.look`)",
  ])("%s holds, wherever its line is", (ref) => {
    expect(problem(ref)).toBeUndefined();
    expect(
      problem(ref, "\n\n" + CODE.replace("class Store", "\nconst other = 1;\nclass Store")),
    ).toBeUndefined();
  });

  it.each([
    ["the name is gone", "`save` (`a/b.ts`)", CODE.replaceAll("save", "store"), "`save`의 정의가 없다"],
    [
      "the outer name changed",
      "`mask` (`a/b.ts` `save`)",
      CODE.replaceAll("save", "store"),
      "`save`의 정의가 없다",
    ],
    [
      "the use left the outer name",
      "`mask` (`a/b.ts` `save`)",
      CODE.replace("mask(row.text)", "row.text"),
      "`save` 안에서 `mask`을(를) 쓰지 않는다",
    ],
    ["only a comment, a sentence and a parameter have it", "`mask` (`a/b.ts` `read`)", CODE, "쓰지 않는다"],
    ["two definitions", "`mask` (`a/b.ts` `r`)", CODE, "`r`의 정의가 2개"],
    [
      "the attribute has another value, which is still used elsewhere",
      "`strict` (`a/b.ts` `config.level`)",
      CODE.replace('level: "strict"', 'level: "loose"'),
      "`config.level` 안에서 `strict`을(를) 쓰지 않는다",
    ],
    [
      "the attribute is gone, its name still used elsewhere",
      "`strict` (`a/b.ts` `config.level`)",
      CODE.replace('level: "strict", ', ""),
      "`config` 안에 `level` 속성이 0개",
    ],
    ["two attributes", "`x` (`a/b.ts` `config.depth`)", CODE, "`depth` 속성이 2개"],
    ["an import is not a definition", "`mask` (`a/b.ts`)", CODE, "`mask`의 정의가 없다"],
  ])("fails when %s", (_why, ref, code, says) => {
    const found = problem(ref, code);
    expect(found).toContain(says);
    expect(found).toContain(ref);
    expect(found).toMatch(/(고친다|적는다)\.$/);
  });

  it("fails when the file moved", () => {
    const [e] = evidenceIn("`save` (`a/b.ts`)");
    expect(evidenceProblem(e!, undefined)).toBe("`save` (`a/b.ts`): 파일이 없다. 옮긴 파일의 경로로 고친다.");
  });

  it("finds a code file named in any other form — the old `file:line`, a path alone", () => {
    const good = "`save` (`a/b.ts`), `mask` (`a/b.tsx` `save`)";
    expect(unreadable(good)).toEqual([]);
    expect(unreadable(`${good}, \`save\` (\`a/b.ts:12-14\`), \`c.ts\``)).toEqual([
      "`a/b.ts:12-14`",
      "`c.ts`",
    ]);
  });
});
