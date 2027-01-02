import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANSWER_COMPONENTS,
  CHART_TYPES,
  FINANCE_CHART_COMPONENT,
  MAP_COMPONENT,
  MERMAID_COMPONENT,
  PICTURE_COMPONENT,
  PLACE_LIMITS,
  VISUAL_COMPONENT,
  VISUAL_LANGS,
  VISUAL_LIMITS,
  WEB_IMAGE_LIMITS,
  type TemplateLine,
} from "@agentlee/shared";
import { FINANCE_CHART_TOOL } from "@agentlee/mcp-tools/finance";
import { MAP_PLACES_DESCRIPTION, MAP_PLACES_SKILL, SKILL_CATALOGUE } from "@agentlee/mcp-tools/skills";
import { REPO_ROOT } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { fixtureImageDecoder, WebImages } from "../src/web/images.js";
import { evidenceIn, evidenceProblem, unreadable } from "./helpers/code-evidence.js";

/**
 * 답변 구성 요소 규약 (#367 v1, docs/decisions/answer-components.md) as code (#362 C12, C17): every component in the
 * registry names, for each line of the common test template T1–T6, tests that exist; its limits are the ones the
 * server enforces; its tool description carries the four things G2 asks for. And the map came without touching the
 * instructions of the four earlier components (#367 C8).
 */

const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const sha = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const LINES: TemplateLine[] = ["T1", "T2", "T3", "T4", "T5", "T6"];
/** A test's name: `it(` or `test(`, then a quoted string — group 2 — up to the same quote. */
const TEST_NAME = /\b(?:it|test)\(\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/g;

describe("the registry (#367 F9 — C12)", () => {
  it("each component names tests for T1–T6, and each named test is in its file", () => {
    expect(ANSWER_COMPONENTS.map((c) => c.id)).toEqual([
      "map",
      "finance-chart",
      "visual",
      "picture",
      "mermaid",
    ]);
    for (const c of ANSWER_COMPONENTS)
      for (const line of LINES) {
        expect(c.tests[line].length, `${c.id} ${line}`).toBeGreaterThan(0);
        for (const t of c.tests[line]) {
          const text = read(t.file);
          // In a test's name: the string right after `it(` / `test(`, to its closing quote (other quotes inside it).
          const named = [...text.matchAll(TEST_NAME)].some((m) => m[2]!.includes(t.test));
          expect(named, `${c.id} ${line}: "${t.test}" in ${t.file}`).toBe(true);
        }
      }
  });

  it("T2, T4 and T6 test each component's own behaviour (C12): its tests, not only shared ones", () => {
    const OWN: Record<string, RegExp> = {
      map: /places|map-frame|place-list/,
      "finance-chart": /finance-chart/,
      visual: /visual/,
      picture: /web-images|web-figure/,
      mermaid: /mermaid/,
    };
    for (const c of ANSWER_COMPONENTS)
      for (const line of ["T2", "T4", "T6"] as const)
        expect(
          c.tests[line].filter((t) => OWN[c.id]!.test(t.file)).length,
          `${c.id} ${line}`,
        ).toBeGreaterThan(0);
  });

  it("the finance chart's policies are the ones in force: its skills, and the instructions' limit", () => {
    const { policy, ...entry } = FINANCE_CHART_COMPONENT;
    expect(entry).toMatchObject({
      message: { kind: "optional-field", part: "table", field: "chart" },
      values: "server",
      exceptions: [],
    });
    // P4 and P2: offered with any of the tool's skills — the server's switches, the names a schedule selects (the
    // run itself: `schedule-run.test.ts`, T5).
    expect(policy.switchNames).toEqual(FINANCE_CHART_TOOL.skills);
    expect(policy.scheduled).toBe("chosen");
    // P1: each of them hidden from youth accounts until an admin names it.
    expect(policy.youth).toBe("hidden");
    for (const name of policy.switchNames)
      expect(
        SKILL_CATALOGUE.find((e) => e.name === name),
        name,
      ).toMatchObject({ youthHidden: true });
    // P3: no limit of the server's own — the one line of the instructions says it.
    expect(policy.enforcedBy).toBe("instructions");
    expect(lineStarting(read("apps/server/instructions/finance.md"), "- 주식·ETF의 기간·추세")).toContain(
      `한 답에 ${policy.maxPerAnswer}개까지다.`,
    );
  });

  it("the visual blocks' policies are the ones in force: nothing switches them, the instructions' limit (#412 C9)", () => {
    expect(VISUAL_COMPONENT).toMatchObject({
      message: { kind: "fence", langs: VISUAL_LANGS },
      values: "model",
      exceptions: [],
    });
    // P1, P2, P4: in every run's common instructions, no skill or tool of its own (a youth account's scheduled run:
    // `schedule-run.test.ts`, T5). P3: the instructions' limit — as it was before this entry.
    expect(VISUAL_COMPONENT.policy).toEqual({
      youth: "on",
      scheduled: "on",
      maxPerAnswer: 3,
      enforcedBy: "instructions",
      switchNames: [],
    });
    expect(lineStarting(read("apps/server/instructions/common.md"), "- **적합할 때만**")).toContain(
      `**최대 ${VISUAL_COMPONENT.policy.maxPerAnswer}개**`,
    );
  });

  it("the pictures' policies are the ones in force: the server gives the tool to an adult's own turn only, three an answer (#608)", async () => {
    expect(PICTURE_COMPONENT).toMatchObject({
      message: { kind: "optional-field", part: "file_ref", field: "figure" },
      values: "server",
      exceptions: [],
    });
    expect(PICTURE_COMPONENT.policy).toEqual({
      youth: "off",
      scheduled: "off",
      maxPerAnswer: WEB_IMAGE_LIMITS.perAnswer,
      enforcedBy: "server",
      switchNames: [],
    });
    expect(WEB_IMAGE_LIMITS.perAnswer).toBe(3);
    // P1, P2: the server's own decision (`offered`). P3: the attach refuses a fourth — web-images.test.ts, T6.
    let youth = false;
    const images = new WebImages({
      db: createTestDb(),
      users: { byId: () => ({ active: true, youth }) },
      decoder: () => fixtureImageDecoder(),
    } as unknown as ConstructorParameters<typeof WebImages>[0]);
    expect(await images.warm()).toBe(true);
    expect(images.offered({ userId: "u" })).toBe(true);
    // A scheduled run's token always carries the skills the schedule chose.
    expect(images.offered({ userId: "u", skills: ["search-google"] })).toBe(false);
    youth = true;
    expect(images.offered({ userId: "u" })).toBe(false);
    expect(read("apps/server/instructions/pictures.md")).toContain(
      `한 답에 최대 ${PICTURE_COMPONENT.policy.maxPerAnswer}장이다.`,
    );
  });

  it("the diagrams' policies are the ones in force: nothing switches them, and no number is set, by anyone (#608)", () => {
    expect(MERMAID_COMPONENT).toMatchObject({
      message: { kind: "fence", langs: ["mermaid"] },
      values: "model",
      exceptions: [],
    });
    // P1, P2, P4: in every run's common instructions, no skill or tool of its own (`schedule-run.test.ts`, T5).
    expect(MERMAID_COMPONENT.policy).toEqual({
      youth: "on",
      scheduled: "on",
      maxPerAnswer: null,
      enforcedBy: null,
      switchNames: [],
    });
    // P3: the section limits a diagram's size, not how many; the visual blocks' limit leaves diagrams out.
    const common = read("apps/server/instructions/common.md");
    const own = section(common, "## 다이어그램", "## 시각 요소");
    expect(own).toContain("` ```mermaid ` 블록으로 그린다");
    expect(own).toContain("노드는 15개 이하");
    expect(own).not.toMatch(/한 답변?에|최대 \d+개/);
    expect(lineStarting(common, "- **적합할 때만**")).toContain("mermaid 다이어그램은 이 개수에 넣지 않는다");
  });

  it("the document gives the fields and limits of the chart types of #412 and #765; all are drawn", () => {
    const doc = read("docs/decisions/answer-components.md");
    for (const type of ["waterfall", "heatmap", "dumbbell", "stacked100"])
      expect(doc).toContain(`| \`${type}\` `);
    expect(doc).toContain(`| 2~${VISUAL_LIMITS.waterfall}개`);
    expect(doc).toContain(`| 열 1~${VISUAL_LIMITS.heatmapColumns}개 | 행 1~${VISUAL_LIMITS.heatmapRows}개 |`);
    expect(doc).toContain(
      `| \`dumbbell\` 덤벨 | 1~${VISUAL_LIMITS.labels}개 | ${VISUAL_LIMITS.dumbbellSeries}개.`,
    );
    expect(doc).toContain(
      `| \`stacked100\` 100% 누적 막대 | 1~${VISUAL_LIMITS.stacked100}개 | 2~${VISUAL_LIMITS.series}개.`,
    );
    expect(CHART_TYPES.slice(-4)).toEqual(["waterfall", "heatmap", "dumbbell", "stacked100"]);
  });

  it("the map's limits and policies are the ones the server enforces", () => {
    // One list per answer (#429), whatever it searched: the searches have a limit of their own.
    expect(MAP_COMPONENT.policy).toEqual({
      youth: "on",
      scheduled: "chosen",
      maxPerAnswer: PLACE_LIMITS.perAnswer,
      enforcedBy: "server",
      switchNames: [MAP_PLACES_SKILL.name],
    });
    expect(PLACE_LIMITS.perAnswer).toBe(1);
    expect(MAP_PLACES_SKILL.maxCallsPerRun).toBe(PLACE_LIMITS.searches);
    // P1: a general skill, so youth accounts have it (finance skills are the hidden ones).
    expect(SKILL_CATALOGUE.find((e) => e.name === MAP_PLACES_SKILL.name)).toMatchObject({ finance: false });
    expect(MAP_COMPONENT.message).toEqual({ kind: "optional-field", part: "table", field: "map" });
  });

  it("the tool description carries G2's four: when (and not), how many, whose values, what to say on failure", () => {
    expect(MAP_PLACES_SKILL.description).toBe(MAP_PLACES_DESCRIPTION);
    expect(MAP_PLACES_DESCRIPTION).toMatch(/Use it when .+; not for routes, distances or travel times\./);
    expect(MAP_PLACES_DESCRIPTION).toContain(`At most ${PLACE_LIMITS.searches} searches per answer.`);
    // #429: a search finds candidates; one list, of the places chosen once before the answer is written.
    expect(MAP_PLACES_DESCRIPTION).toContain("only finds candidates: the user does not see them");
    expect(MAP_PLACES_DESCRIPTION).toMatch(
      /before you write the answer, call this tool once more with only show/,
    );
    expect(MAP_PLACES_DESCRIPTION).toContain("shown, as one numbered list with map links and a map");
    expect(MAP_PLACES_DESCRIPTION).toContain("do not write their coordinates or links");
    expect(MAP_PLACES_DESCRIPTION).toContain("If the search fails or finds nothing, say so briefly.");
  });

  it("the document holds the #367 confirmed text unchanged — its evidence as file:line, its rules, its gap table", () => {
    const doc = read("docs/decisions/answer-components.md");
    const start = "<!-- #367 확정본 시작 -->\n";
    const end = "<!-- #367 확정본 끝 -->";
    const a = doc.indexOf(start);
    const b = doc.indexOf(end);
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    const body = doc.slice(a + start.length, b);
    // The text the user accepted on 2026-12-18 (#367 spec v1, '규약 본문' — the map's skeleton entry aside, which the
    // entry below fills). Never edited here: what changed since goes to the map entry and the change record.
    expect(sha(body)).toBe("062ac94b2481fe65bd95a90f75518cf62e8ad3c9e820062ad4f16e4c244627f1");
    expect(body).toContain("| F6 보안 경계 | B1~B7을 지키는 방법 | 줄마다 근거 file:line |");
    expect(body).toContain("주소·좌표 없음 — `check.ts:161-190`");
  });

  /** The rows of a component's entry in the document. */
  const entryOf = (title: string) => {
    const doc = read("docs/decisions/answer-components.md");
    const at = doc.indexOf(`\n## ${title}`);
    expect(at, title).toBeGreaterThan(-1);
    return doc.slice(at + 1, doc.indexOf("\n## ", at + 1)).split("\n");
  };
  const ENTRIES = {
    map: "지도 항목",
    "finance-chart": "금융 차트 항목",
    visual: "시각 블록 항목",
    picture: "답변 그림 항목",
    mermaid: "다이어그램 항목",
  };

  it("#608: a component's F2 row names each language of its blocks: a new one is written there first", () => {
    for (const { id, message: m } of ANSWER_COMPONENTS)
      if (m.kind === "fence") {
        const title = ENTRIES[id as keyof typeof ENTRIES];
        const f2 = entryOf(title).find((l) => l.startsWith("| F2 "))!;
        const missing = m.langs.filter((l) => !f2.includes(`\`${l}\``));
        expect(missing, `docs/decisions/answer-components.md의 '${title}' F2에 먼저 적는다`).toEqual([]);
      }
  });

  it.each([
    [ENTRIES.map, 15],
    [ENTRIES["finance-chart"], 12],
    [ENTRIES.visual, 7],
    [ENTRIES.picture, 12],
    [ENTRIES.mermaid, 10],
  ])(
    "the evidence of %s: every bound B1–B7 has its own, each a name defined, or used, in the code it names (#690)",
    (title, least) => {
      const f6 = entryOf(title).find((l) => l.startsWith("| F6 "))!;
      // Its parts, each from its bold heading (`**B1**`, `**B1 예외**`) to the next bold one: a reference of its own,
      // or "해당 없음" with the reason in brackets.
      const parts = f6.split(/(?=\*\*(?:B\d|원칙))/).slice(1);
      const bound = (part: string) => /^\*\*(B\d)/.exec(part)?.[1];
      expect(parts.map(bound).filter(Boolean)).toEqual(["B1", "B2", "B3", "B4", "B5", "B6", "B7"]);
      for (const part of parts.filter(bound))
        if (!/^\*\*B\d\*\* 해당 없음\([^()]{5,}\)/.test(part))
          expect(evidenceIn(part).length, `${title} ${bound(part)}`).toBeGreaterThan(0);
      expect(unreadable(f6), "근거는 `이름` (`파일`) 또는 `이름` (`파일` `바깥 이름`)으로 적는다").toEqual(
        [],
      );
      const refs = evidenceIn(f6);
      expect(refs.length).toBeGreaterThanOrEqual(least);
      const codeOf = (file: string) => (fs.existsSync(path.join(REPO_ROOT, file)) ? read(file) : undefined);
      expect(refs.map((e) => evidenceProblem(e, codeOf(e.file))).filter(Boolean)).toEqual([]);
      // #690 C1: lines added above change nothing.
      expect(refs.map((e) => evidenceProblem(e, `\n\n${codeOf(e.file)}`)).filter(Boolean)).toEqual([]);
    },
  );

  // #690: in the code these two name, the name has another use in the same function. Their form in the document tells the
  // uses apart — shown on made-up code, so that no comment or line added to the real files touches this.
  const figure = (src: string) =>
    `function WebFigure() { return <a href={files.url(id)}><img src={${src}} /></a>; }`;
  const config = (level: string) =>
    `function mermaidConfig() { return { securityLevel: "${level}", secure: ["securityLevel", "strict"] }; }`;
  it.each([
    [
      ENTRIES.picture,
      "files.url",
      "apps/web/src/chat/WebFigure.tsx",
      figure("files.url(id)"),
      figure("page"),
    ],
    [ENTRIES.mermaid, "strict", "apps/web/src/chat/mermaid-config.ts", config("strict"), config("loose")],
  ])(
    "the evidence of %s, `%s` (`%s`), fails when only another use is left",
    (title, name, file, code, other) => {
      const refs = evidenceIn(entryOf(title).find((l) => l.startsWith("| F6 "))!).filter(
        (e) => e.name === name && e.file === file,
      );
      expect(refs).toHaveLength(1);
      expect(evidenceProblem(refs[0]!, code)).toBeUndefined();
      expect(evidenceProblem(refs[0]!, other)).toEqual(expect.stringContaining("쓰지 않는다"));
    },
  );

  it.each(Object.entries(ENTRIES))(
    "the document has the entry of %s with every field F1–F11 filled",
    (id, title) => {
      const entry = entryOf(title);
      expect(entry.find((l) => l.startsWith("| F1 "))).toContain(`\`${id}\``);
      for (const f of ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11"]) {
        const row = entry.find((l) => l.startsWith(`| ${f} `));
        expect(row, f).toBeDefined();
        const value = row!.split("|")[2]!.trim();
        expect(value.length, f).toBeGreaterThan(0);
      }
    },
  );
});

/**
 * #367 C8 (#362 C17): the instructions of the four earlier components are as they were at `726d6ef` — the text and the
 * template version. Pinned here by their SHA-256: a later change to these sections bumps the template's version and
 * notes it in docs/ops.md §14 (G3), and updates its pin here.
 */
const versionOf = (t: string) => /^---\nid: ([a-z-]+)\nversion: (\d+)\n---\n/.exec(t)?.[2];
function section(t: string, from: string, to: string): string {
  const a = t.indexOf(`\n${from}\n`);
  const b = t.indexOf(`\n${to}\n`, a + 1);
  expect(a, from).toBeGreaterThan(-1);
  expect(b, to).toBeGreaterThan(-1);
  return t.slice(a + 1, b + 1);
}
function lineStarting(t: string, start: string): string {
  const lines = t.split("\n").filter((l) => l.startsWith(start));
  expect(lines, start).toHaveLength(1);
  return lines[0]!;
}

describe("the earlier components' instructions are unchanged (#367 C8, #362 C17)", () => {
  it("common.md: '다이어그램' and '시각 요소' (mermaid, visual blocks) — the section as at common@21, but for the lines of common@22 to common@26", () => {
    const t = read("apps/server/instructions/common.md");
    // common@14 (#383) and common@15 (#386) changed the '출처' and '아티팩트' sections only; common@16 (#391, on dev)
    // added one line to '시각 요소' (a report's notes in a `[!NOTE]` box) — dev's, not this PR's: pinned as dev has it.
    // common@17 (#396) changed the opening words only. common@18 (#478) names slide decks in one line of '시각 요소' (and
    // one of '아티팩트'). common@19 (#412) adds the waterfall to '시각 요소': its type and limits, no `null`, an example;
    // common@20 (#412) the heatmap: its type and limits, a `null` as an empty cell, an example; common@21 (#412) the
    // dumbbell: its type and limits, a `null` as a dot less, an example.
    // common@22 (#657) adds three lines to '시각 요소' (a chart not asked for) and changes no other: without
    // them the section is common@21's, so its pin stays. The lines themselves are checked in instructions.test.ts.
    // common@23 (#657) adds two lines to '다이어그램' (a diagram not asked for) in the same way.
    // common@24 (#663) adds one line to those of common@22 (number cards not asked for) and names the cards in the first.
    // common@25 (#765) adds one line (charts asked for by name) and changes a few words of three (a combo of one axis, the
    // shares of a Pareto chart): without the line and with those words as they were, the section is common@24's. In all,
    // at most 350 characters more.
    // common@26 (#765) adds one line (when a 100% stacked bar is right) and names the type and its limits in the line of
    // the types: at most 260 characters, and without them the section is common@25's.
    expect(versionOf(t)).toBe("26");
    const lines = section(t, "## 다이어그램", "## 출처").split("\n");
    const added = lines.findIndex((l) => l.startsWith("- **일반 답변에 말하지 않아도"));
    expect(added).toBeGreaterThan(-1);
    lines.splice(added, 4);
    const diagram = lines.findIndex((l) => l.startsWith("- **일반 답변에 다이어그램을 넣는 때.**"));
    expect(diagram).toBeGreaterThan(-1);
    lines.splice(diagram, 2);
    const whole = lines.join("\n");
    const share = lines.findIndex((l) => l.startsWith("  - 100% 누적 막대: "));
    expect(share).toBeGreaterThan(-1);
    lines.splice(share, 1);
    for (const added of [
      "·`stacked100`(100% 누적 막대 — 때나 묶음마다의 비중)",
      ` 100% 누적 막대는 항목 ${VISUAL_LIMITS.stacked100}개까지, 계열 2~${VISUAL_LIMITS.series}개다.`,
    ]) {
      const at = lines.findIndex((l) => l.includes(added));
      expect(at, added).toBeGreaterThan(-1);
      lines[at] = lines[at]!.replace(added, "");
    }
    const now = lines.join("\n");
    expect(whole.length - now.length).toBeLessThanOrEqual(260);
    const named = lines.findIndex((l) => l.startsWith("  - 이름으로 부탁하면 이렇게 그린다: "));
    expect(named).toBeGreaterThan(-1);
    lines.splice(named, 1);
    let before = lines.join("\n");
    for (const [is, was] of [
      ["그 값만 쓴다(파레토의 비율과 누적 비율은 준 건수에서 계산한다).", "그 값만 쓴다."],
      [
        "`combo`(막대+선 — 단위가 같으면 `axis` 없이 한 축에, 다르면 왼쪽·오른쪽 축에)",
        "`combo`(막대+선, 단위가 다른 두 값 — 왼쪽·오른쪽 축을 모두 쓴다)",
      ],
      [
        '`"mark":"bar"|"line"`. 두 축이면 `"axis":"left"|"right"`도 적고 오른쪽 단위는 `unit2`, 한 축이면 `axis`와 `unit2`를 뺀다.',
        '`"mark":"bar"|"line"`, `"axis":"left"|"right"`, 오른쪽 단위는 `unit2`.',
      ],
    ] as const) {
      expect(before.split(is), is).toHaveLength(2);
      before = before.replace(is, was);
    }
    expect(now.length - before.length).toBeLessThanOrEqual(350);
    expect(sha(before)).toBe("6976a2fd7b7af1017e9fe038da81b949b15a0c678a65af7fb84ff78d8d35f42f");
  });

  it("finance.md: the chart lines (the finance chart; #402 added its indicators, adding to the last chart, and what cannot be drawn yet) — as at finance@15", () => {
    const t = read("apps/server/instructions/finance.md");
    // finance@11 (#369) changed the `kind` line only; finance@12 (#402) added MACD to these, finance@13 Bollinger bands,
    // finance@14 RSI on a comparison and the names the source check knows (the two lines about indicators), finance@15
    // MACD on a comparison (the same two).
    expect(versionOf(t)).toBe("15");
    const lines = [
      lineStarting(t, "- 주식·ETF의 기간·추세"),
      lineStarting(t, "- 이동평균, 볼린저 밴드, RSI, MACD를 차트로"),
      lineStarting(t, "- 지표를 더해 달라고"),
      lineStarting(t, "- 다른 기간의 이동평균"),
      lineStarting(t, "- 차트 없이 지표의 값만"),
      lineStarting(t, "- `finance_chart`의 가격 선"),
    ];
    // #306's second line is as it was.
    expect(sha(lines[5]!)).toBe("11b4a08fb0d6d88b92e02d675fb4ff712bb15164a389023366128821d89dad3c");
    expect(sha(lines.join("\n"))).toBe("d718c2f7f0e7b3b1ece47cf06369e082e716cdcb5b51a7f5e31aaa34de3a25ae");
  });

  it("pictures.md: the whole file, its front matter too (answer pictures) — as at pictures@1, but for the one line pictures@2 replaces", () => {
    const t = read("apps/server/instructions/pictures.md");
    // pictures@2 (#657) puts three lines (when a picture goes in, not asked for too) where one was: with that line back
    // and the version as it was, the file is pictures@1's, so its pin stays. The lines are checked in instructions.test.ts.
    expect(versionOf(t)).toBe("2");
    const lines = t.replace("\nversion: 2\n", "\nversion: 1\n").split("\n");
    const added = lines.findIndex((l) => l.startsWith("- **그림을 넣는 때.**"));
    expect(added).toBeGreaterThan(-1);
    lines.splice(
      added,
      3,
      "- 그림이 설명을 분명히 도울 때 넣는다. 생김새·장소·건물·작품·제품·동식물처럼 보면 이해가 쉬운 것이다.",
    );
    expect(sha(lines.join("\n"))).toBe("23a39d75bc306dbec22d9da612b2880cd9a27c47153586764e2c6fc837cb0a24");
  });
});
