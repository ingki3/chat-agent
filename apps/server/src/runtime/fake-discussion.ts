import { DISCUSSION_MARK } from "../research/discussion-text.js";
import { KITCHEN_PAGES, type FixturePage } from "./fake-citations.js";
import type { FakeStep } from "./fake.js";

/**
 * 토론 (#665) as the FakeRuntime answers it — the server tests and the e2e run (FAKE_RUNTIME=1). Each step is told by
 * its turn's first line (`DISCUSSION_MARK`). Of the topic's words: "모호" asks one question back first; "느린 토론" makes
 * each text take a second; "정리 없이" leaves the closing out; "자료 없이" finds nothing to gather (#721). With two things
 * gathered, each text names the second and one there is none of. Who does what a page is to show: "비용을 보는 사람" writes
 * neither `달라진 점` nor `남는 반대`, "시간을 보는 사람" asks two, "자리를 보는 사람" nobody, "반대하는 사람" stays.
 */
export const DISCUSSION_FIXTURE = {
  title: "작은 부엌을 넓게 쓰기",
  people: [
    { name: "비용을 보는 사람", care: "돈을 적게 쓰는 것", against: false },
    { name: "시간을 보는 사람", care: "하루에 드는 손이 적은 것", against: false },
    { name: "자리를 보는 사람", care: "조리대가 비어 있는 것", against: false },
    { name: "반대하는 사람", care: "지금 그대로 두는 것의 좋은 점", against: true },
  ],
  gather: ["조리대가 덮여 있는 집의 비율", "벽 선반의 값", "이웃집의 사례"],
  closing:
    "## 의견이 어떻게 움직였나\n\n- 시간을 보는 사람은 순서를 바꿨다.\n\n## 모인 곳\n\n- 조리대를 비우는 것부터 한다.\n\n## 남은 갈림\n\n- 새 선반을 살지 말지.\n\n## 고를 때 볼 것\n\n- 얼마나 오래 살 집인가.",
} as const;

const SAYS = { first: "첫 의견이에요", ask: "질문이에요", answer: "답이에요", revise: "고쳐 쓴 의견이에요" };
/** One text of a fixture person, as its tests look for it. */
export const fixtureText = (name: string, stage: keyof typeof SAYS) =>
  `${name}의 ${SAYS[stage]}. 조리대를 먼저 비워요.`;

export function discussionSteps(t: string): FakeStep[] | undefined {
  const usage: FakeStep = { usage: { inputTokens: 100, outputTokens: 30, costUsd: 0.0002 } };
  if (t.startsWith(DISCUSSION_MARK.plan)) {
    if (/모호/.test(t) && !/사용자의 답:/.test(t))
      return [{ text: JSON.stringify({ clarify: "몇 사람이 쓰는 부엌인가요?" }) }, usage];
    const { title, people, gather } = DISCUSSION_FIXTURE;
    return [{ text: JSON.stringify({ title, mode: "analyze", people, gather }) }, usage];
  }
  const slow: FakeStep[] = /느린 토론/.test(t) ? [{ delayMs: 1000 }] : [];
  if (t.startsWith(DISCUSSION_MARK.gather)) {
    if (/자료 없이/.test(t)) return [...slow, { text: "DONE" }, usage];
    const [a, b] = KITCHEN_PAGES as [FixturePage, FixturePage];
    const note = (line: number, claim: string, sourceId: string, quote: string) =>
      `NOTE ${JSON.stringify({ line, claim, sourceId, quote })}\n`;
    return [
      { call: "web_fetch", input: { url: a.url } },
      { call: "web_fetch", input: { url: b.url } },
      ...slow,
      {
        textRefs:
          note(1, "조리대의 절반은 물건으로 덮여 있다", "{{$0.sourceId}}", a.text.split("\n")[0]!) +
          note(2, "벽 선반의 값은 세 배까지 다르다", "{{$1.sourceId}}", b.text) +
          note(3, "벽 선반은 모두 무료다", "{{$1.sourceId}}", "벽 선반은 무료로 달아 준다.") +
          "DONE",
      },
      usage,
    ];
  }
  if (t.startsWith(DISCUSSION_MARK.close))
    return /정리 없이/.test(t) ? [...slow, usage] : [...slow, { text: DISCUSSION_FIXTURE.closing }, usage];
  const stage = (["first", "ask", "answer", "revise"] as const).find((s) => t.startsWith(DISCUSSION_MARK[s]));
  if (!stage) return undefined;
  const name = /^너의 이름: (.+)$/m.exec(t)?.[1] ?? "";
  const [cost, time, space, against] = DISCUSSION_FIXTURE.people.map((p) => p.name);
  const says =
    fixtureText(name, stage) + (/^\[자료 2\]$/m.test(t) ? " 값은 달라요 [자료 2]. 길이도요 [자료 9]." : "");
  const write = {
    first: () => [says, "", `한 줄: ${name}의 처음 한 줄`],
    ask: () =>
      name === space
        ? ["물을 것이 없어요."]
        : // The names it is given to ask, as they are to be written.
          [...t.matchAll(/^(@.+: )$/gm)].slice(0, name === time ? 2 : 1).map((m) => m[1] + says),
    answer: () => {
      const asked = [...t.matchAll(/^질문 (\d+) \(/gm)].map((m) => m[1]);
      return asked.length > 1 ? asked.map((n) => `답 ${n}: ${says}`) : [says];
    },
    revise: () => [
      says,
      "",
      ...(name === cost
        ? []
        : [
            name === against
              ? "달라진 점: 없음. 바꿀 말은 없었어요."
              : `달라진 점: @${cost}의 말에 순서를 바꿨어요.`,
            `남는 반대: ${name}은 선반을 사는 데 반대해요.`,
          ]),
      `한 줄: ${name}의 지금 한 줄`,
    ],
  };
  return [...slow, { text: write[stage]().join("\n") }, usage];
}
