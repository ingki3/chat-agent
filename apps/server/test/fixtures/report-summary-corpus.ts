/**
 * The #242 summary counterexamples (review rounds 1–6, A–Q and T): each a writer's "요약" section, the preview's lines
 * and whether it is cut. Used as they are by the preview table (`research-report.test.ts`) and, as answers and report
 * summaries, by the results kept from before #370's change (`citation-positions.test.ts`).
 */
const long = `${"나".repeat(1494)}[1].`;
export const REPORT_SUMMARY_CASES: readonly [name: string, summary: string, lines: string[], cut: boolean][] =
  [
    ["A", `결과는[1] \`완료.\` ${long}`, ["결과는 완료."], true],
    ["B", "수출이 늘었다 **[1]**.", ["수출이 늘었다."], false],
    [
      "C",
      `${"가".repeat(1479)}[1].\n\n### 수출이 늘었다[1]. 수입도 계속해서 늘었다[1].\n\n본문은 이어져요[1].`,
      [`${"가".repeat(1479)}.`, "수출이 늘었다."],
      true,
    ],
    ["D-1", "수출은 [1] __증가__.", ["수출은 증가."], false],
    ["D-2", "- [1] **수출** 증가.", ["수출 증가."], false],
    ["D-3", "### [1] **수출** 증가.\n\n본문이에요[1].", ["수출 증가.", "본문이에요."], false],
    ["D-4", "수출이 늘었다. [1] **수입**도 늘었다[1].", ["수출이 늘었다. 수입도 늘었다."], false],
    ["E", "수출이 **늘었다 *[1]***.", ["수출이 늘었다."], false],
    ["F", `결과는[1] \` 완료. \` ${long}`, ["결과는 완료."], true],
    ["G-1", "수출은 **[1] 증가**.", ["수출은 증가."], false],
    ["G-2", `수출은 **[1] 증가했다. ${"나".repeat(1494)}[1].**`, ["수출은 증가했다."], true],
    ["H-1", "- [1]수출 증가.", ["수출 증가."], false],
    ["H-2", "### [1]수출 증가.\n\n본문이에요[1].", ["수출 증가.", "본문이에요."], false],
    ["I", "수출은 **![](https://example.org/a[1])** 증가[1].", ["수출은 🖼 그림 증가."], false],
    ["J", "수출이 **[1]&#32;** 늘었다.", ["수출이 늘었다."], false],
    ["K", `결과는[1] [완료&#46;](https://example.org) ${long}`, ["결과는 완료."], true],
    ["L", `결과는[1] \`  완료.  \` ${long}`, ["결과는 완료."], true],
    // Round 4: a link GFM finds in decoded text, with the text around it (M); an address or mail in code (N — the
    // web shows the part as text); a no-break space before a marker (O), at the limit too; a line break written as
    // a character reference (P, CR — and CRLF).
    ["M", "수출은 www&#46;example.org 참고 **증가**[1].", ["수출은 www.example.org 참고 증가."], false],
    ["N-1", "출처는 `https://example.org` 입니다[1].", ["출처는 https://example.org 입니다."], false],
    ["N-2", "연락처는 `a@b.org` 입니다[1].", ["연락처는 a@b.org 입니다."], false],
    ["O-1", "수출이 늘었다&nbsp;[1].", ["수출이 늘었다."], false],
    ["O-2", `${"가".repeat(1499)}&nbsp;[1].`, [`${"가".repeat(1499)}.`], false],
    [
      "O-3",
      "수출이&#x2003;늘었다&#x3000;[1]. 수입도&nbsp;&nbsp;늘었다[1].",
      ["수출이 늘었다. 수입도 늘었다."],
      false,
    ],
    ["P-1", "금액&#13;다음 줄[1].", ["금액", "다음 줄."], false],
    ["P-2", "금액&#13;&#10;다음 줄[1].", ["금액", "다음 줄."], false],
    // Round 5: U+0085 (NEL) is Unicode `White_Space` but not JavaScript's `\s` — before a marker, two in a row
    // (one space), and before the marker of a sentence exactly at the limit.
    ["Q-1", "수출이 늘었다\u0085[1].", ["수출이 늘었다."], false],
    ["Q-2", "수입\u0085\u0085증가[1].", ["수입 증가."], false],
    ["Q-3", `${"가".repeat(1499)}\u0085[1].`, [`${"가".repeat(1499)}.`], false],
    // Round 6: U+FEFF is no space (not Unicode `White_Space`, though JavaScript's `\s` and `trim` take it) — before a
    // marker, at a line's end and start (written or as a reference), at 1,501 characters, and at a cut after a line
    // whose last sentence it ends. #242 kept and counted it; since #370's spec v5 none is left — the report's cleanup
    // takes out each one written, the preview what a reference stands for (T-5 is then 1,500 characters, whole).
    ["T-1", "수출\uFEFF[1].", ["수출."], false],
    ["T-2", "수출\uFEFF[1]", ["수출"], false],
    ["T-3", "&#xFEFF;수출[1].", ["수출."], false],
    ["T-4", "수입\uFEFF[1]\n\n수입&#xFEFF;[1].", ["수입", "수입."], false],
    ["T-5", `&#xFEFF;${"가".repeat(1499)}[1].`, [`${"가".repeat(1499)}.`], false],
    ["T-6", `${"가".repeat(999)}\uFEFF[1]\n\n${"나".repeat(599)}[1].`, ["가".repeat(999)], true],
  ];
