import { DISCUSSION_MARK } from "../research/discussion-text.js";
import type { FakeStep } from "./fake.js";

/**
 * 토론 (#665) as the FakeRuntime answers it — the server tests and the e2e run (FAKE_RUNTIME=1). Each step is told by
 * its turn's first line (`DISCUSSION_MARK`). Of the topic's words: "모호" asks one question back first; "느린 토론" makes
 * each text take a second; "정리 없이" leaves the closing out; a person whose text a page shows cut off or unlabelled —
 * "비용을 보는 사람" writes neither `바꾼 것` nor `남는 반대`.
 */
export const DISCUSSION_FIXTURE = {
  title: "작은 부엌을 넓게 쓰기",
  people: [
    { name: "비용을 보는 사람", care: "돈을 적게 쓰는 것", against: false },
    { name: "시간을 보는 사람", care: "하루에 드는 손이 적은 것", against: false },
    { name: "자리를 보는 사람", care: "조리대가 비어 있는 것", against: false },
    { name: "반대하는 사람", care: "지금 그대로 두는 것의 좋은 점", against: true },
  ],
  closing:
    "## 모인 곳\n\n- 조리대를 비우는 것부터 한다.\n\n## 갈린 곳\n\n- 새 선반을 살지 말지.\n\n## 고를 때 볼 것\n\n- 얼마나 오래 살 집인가.\n\n## 아직 모르는 것\n\n- 벽이 선반을 버티는지.",
} as const;

/** One text of a fixture person, as its tests look for it. */
export const fixtureText = (name: string, round: 1 | 2 | 3) =>
  `${name}의 ${["", "첫 생각이에요", "따지는 글이에요", "고쳐 쓴 생각이에요"][round]}. 조리대를 먼저 비워요.`;

export function discussionSteps(t: string): FakeStep[] | undefined {
  const usage: FakeStep = { usage: { inputTokens: 100, outputTokens: 30, costUsd: 0.0002 } };
  if (t.startsWith(DISCUSSION_MARK.plan)) {
    if (/모호/.test(t) && !/사용자의 답:/.test(t))
      return [{ text: JSON.stringify({ clarify: "몇 사람이 쓰는 부엌인가요?" }) }, usage];
    const { title, people } = DISCUSSION_FIXTURE;
    return [{ text: JSON.stringify({ title, mode: "analyze", people }) }, usage];
  }
  const slow: FakeStep[] = /느린 토론/.test(t) ? [{ delayMs: 1000 }] : [];
  if (t.startsWith(DISCUSSION_MARK.close))
    return /정리 없이/.test(t) ? [...slow, usage] : [...slow, { text: DISCUSSION_FIXTURE.closing }, usage];
  const round = ([1, 2, 3] as const).find((n) =>
    t.startsWith(DISCUSSION_MARK[({ 1: "first", 2: "argue", 3: "revise" } as const)[n]]),
  );
  if (!round) return undefined;
  const name = /^너의 이름: (.+)$/m.exec(t)?.[1] ?? "";
  const notes =
    round === 3 && name !== DISCUSSION_FIXTURE.people[0].name
      ? [`바꾼 것: ${name}이 순서를 바꿨어요.`, `남는 반대: ${name}은 선반을 사는 데 반대해요.`]
      : [];
  return [
    ...slow,
    { text: [fixtureText(name, round), "", ...notes, `한 줄: ${name}의 ${round}번째 한 줄`].join("\n") },
    usage,
  ];
}
