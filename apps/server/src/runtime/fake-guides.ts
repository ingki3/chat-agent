import { FIXTURE_PAGES } from "./fake-citations.js";
import { REPORT_PAGE12 } from "./fake-files.js";

/**
 * #391: the answer of the issue's case — a report made from cited material, then the guide units around it: what the
 * run did ("…새로 만들었어요"), a line with only the link to the artifact it made, the report's features as a list, a
 * `[!NOTE]` box and a closing offer. Used by the FakeRuntime (`/guide-web`, `/guide-file`, FAKE_RUNTIME=1 — the e2e
 * run) and by the Claude and Codex replays, so the same answer goes through every runtime. The calls are real calls
 * of our tools; the answer's link is the address `artifact_create` returned (`{{$6.url}}`, filled in by `fillRefs` —
 * the FakeRuntime's `textRefs` and the replays alike).
 *
 * - `web`: two fixture pages read and four of their passages cited (the e2e on every machine, the Linux CI too).
 * - `file`: the conversation's first upload (`fixtures/extract/report.pdf`) read and four of its passages cited
 *   (the e2e on macOS, where the server extracts uploads; the server tests extract in process everywhere).
 *
 * Variants: `case` — as the issue's answer was written; `boxed` — as the instructions ask (`common@16`): what the run
 * did and the features in a `[!NOTE]` box; `unlinked` — the case with one more number no citation stands for (`[5]`,
 * #383: a ⚠️ chip and the line of unlinked numbers next to the summary line).
 */

export type GuideCall = {
  tool: "web_fetch" | "cite" | "file_list" | "file_read" | "file_cite" | "artifact_create";
  input: Record<string, unknown>;
};
export type GuideForm = "web" | "file";
export type GuideVariant = "case" | "boxed" | "unlinked";

const [A, B] = FIXTURE_PAGES as [(typeof FIXTURE_PAGES)[number], (typeof FIXTURE_PAGES)[number]];
const FIRST = "$0.items.0.fileId";

/** Passages of report.pdf other than page 12's: pages 1 and 2 (fixtures/extract/make-fixtures.py). */
export const REPORT_SECTIONS = {
  one: "Section 1 covers the river survey, part 1.",
  two: "Section 2 covers the river survey, part 2.",
};

/** The report the run makes (`artifact_create`, the seventh call of either form: `$6`). */
const REPORT = {
  tool: "artifact_create",
  input: {
    kind: "html",
    title: "자료 정리 보고서",
    content: "<h1>자료 정리 보고서</h1><p>인용한 자료를 항목별로 정리했어요.</p>",
  },
} as const satisfies GuideCall;

const CALLS: Record<GuideForm, GuideCall[]> = {
  web: [
    { tool: "web_fetch", input: { url: A.url } },
    { tool: "web_fetch", input: { url: B.url } },
    {
      tool: "cite",
      input: {
        sourceId: "$0.sourceId",
        snippet:
          "산업통상자원부는 10일 10월 반도체 수출이 전년 같은 달보다 32% 늘어난 142억 달러로 집계됐다고 밝혔다.",
      },
    },
    { tool: "cite", input: { sourceId: "$0.sourceId", snippet: "메모리 가격 회복이 증가를 이끌었다" } },
    {
      tool: "cite",
      input: { sourceId: "$0.sourceId", snippet: "업계는 연말까지 증가세가 이어질 것으로 본다" },
    },
    {
      tool: "cite",
      input: { sourceId: "$1.sourceId", snippet: "이는 선적 기준과 통관 기준의 차이 때문이다." },
    },
    REPORT,
  ],
  file: [
    { tool: "file_list", input: {} },
    { tool: "file_read", input: { fileId: FIRST } },
    { tool: "file_cite", input: { fileId: FIRST, snippet: REPORT_PAGE12.summary, page: 12 } },
    { tool: "file_cite", input: { fileId: FIRST, snippet: REPORT_PAGE12.volunteers, page: 12 } },
    { tool: "file_cite", input: { fileId: FIRST, snippet: REPORT_SECTIONS.one, page: 1 } },
    { tool: "file_cite", input: { fileId: FIRST, snippet: REPORT_SECTIONS.two, page: 2 } },
    REPORT,
  ],
};

/** The four paragraphs of facts, each with its marker. */
const FACTS: Record<GuideForm, string[]> = {
  web: [
    "10월 반도체 수출은 전년 같은 달보다 32% 늘어 142억 달러였어요[1].",
    "증가는 메모리 가격 회복이 이끌었어요[2].",
    "업계는 연말까지 증가세가 이어질 것으로 봐요[3].",
    "통계마다 수치가 다른 것은 선적 기준과 통관 기준의 차이 때문이에요[4].",
  ],
  file: [
    "강 정화 활동으로 쓰레기 340kg을 치웠어요[1].",
    "2026년 3월에 12개 학교의 자원봉사자가 함께했어요[2].",
    "보고서 1장은 강 조사의 앞부분을 다뤄요[3].",
    "보고서 2장은 그다음 부분을 다뤄요[4].",
  ],
};

/** What the run did, the line with the report's link, the features, the box and the offer — as the case had them. */
export const GUIDE_UNITS = {
  report: "HTML 보고서를 새로 만들었어요.",
  link: "[보고서 열기]({{$6.url}})",
  features: [
    "항목별 내용을 한눈에 볼 수 있게 정리했어요",
    "표와 그래프를 함께 넣었어요",
    "인쇄하기 좋게 꾸몄어요",
    "휴대폰에서도 잘 보여요",
  ],
  note: "보고서는 이 대화의 아티팩트 목록에서도 다시 열 수 있어요.",
  offer: "PDF나 Word 파일로도 뽑아 드릴 수 있어요.",
} as const;

/** The answer of a form and variant, with `{{$6.url}}` where the report's address goes. */
export function guideAnswer(form: GuideForm, variant: GuideVariant = "case"): string {
  const facts = FACTS[form].map((f, i) =>
    variant === "unlinked" && i === 3 ? f.replace("[4]", "[4][5]") : f,
  );
  const u = GUIDE_UNITS;
  const features = u.features.map((f) => `- ${f}`);
  const done =
    variant === "boxed"
      ? ["> [!NOTE]", `> ${u.report}`, ">", ...features.map((f) => `> ${f}`), "", u.link]
      : [u.report, "", u.link, "", ...features];
  return [
    "## 자료 정리",
    "",
    ...facts.flatMap((f) => [f, ""]),
    ...done,
    "",
    "> [!NOTE]",
    `> ${u.note}`,
    "",
    u.offer,
  ].join("\n");
}

export const guideCalls = (form: GuideForm): GuideCall[] => CALLS[form];

/** `/guide-web [boxed|unlinked]`, `/guide-file [boxed|unlinked]`: the form's calls, then its answer. */
export function guideCommand(t: string): { calls: GuideCall[]; answer: string } | undefined {
  const m = /^\/guide-(web|file)(?:\s+(case|boxed|unlinked))?$/.exec(t);
  if (!m) return undefined;
  const form = m[1] as GuideForm;
  return { calls: CALLS[form], answer: guideAnswer(form, (m[2] ?? "case") as GuideVariant) };
}
