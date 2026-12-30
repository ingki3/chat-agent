import { DeckStyle, type DeckStylesResponse } from "@agentlee/shared";
import { deckHtml } from "./deck.js";
import { deckStyle, StyleError } from "./deck-style.js";

/**
 * What the window that picks a deck's style shows (#591 ②): one slide a style, the same made-up plan told in each
 * one's own way, drawn by the function that draws every deck. The words and the numbers are invented.
 */
export const SAMPLES: Record<DeckStyle, string> = {
  basic: `## 야간 개방은 금·토에만 하는 안이 알맞다

- 매일 열기: 이용은 가장 많지만 인력이 모자람
- 금·토만 열기: 이용의 7할을 지금 인력으로 받음
- 열지 않기: 비용은 없지만 요청이 계속됨
- 밤 근무 2명을 정하고 8주 동안 시험`,
  conclusion: `야간 개방 방식 비교

## 금·토에만 밤 9시까지 열면 지금 인력으로 이용의 70%를 받을 수 있다

### 견준 안

| 안 | 하루 이용 | 더 드는 인력 | 걸리는 점 | 판정 |
|---|---|---|---|---|
| 매일 열기 | 96명 | 5명 | 밤 근무자를 새로 뽑아야 한다 | △ 조건부 |
| 금·토만 열기 | 67명 | 없음 | 평일 요청은 받지 못한다 | ✓ 가능 |
| 무인으로 열기 | 80명 | 1명 | 안전 규정에 맞지 않는다 | ✕ 불가 |
| 지금 그대로 | 0명 | 없음 | 해마다 느는 요청이 남는다 | ✕ 불가 |

### 까닭

- ✓ **요일이 몰린다.** 밤 이용의 70%가 금요일과 토요일이다
- ✓ **지금 인력으로 된다.** 두 요일은 낮 근무 두 명을 밤으로 옮기면 채워진다
- △ **매일 열려면 사람이 더 든다.** 밤 근무 5명을 새로 정해야 한다
- ✕ **무인은 규정에 맞지 않는다.** 밤에는 안전 담당이 한 명 있어야 한다`,
  evidence: `## 밤 이용의 70%는 금요일과 토요일에 몰린다

\`\`\`chart
{"type":"bar","labels":["월","화","수","목","금","토"],"series":[{"name":"밤 이용자","values":[9,8,10,11,42,46]}],"unit":"명"}
\`\`\`

오른쪽 두 막대가 나머지 네 요일을 모두 더한 것보다 크다.`,
  bigword: `## 밤에도 **열자**

금요일과 토요일, 밤 9시까지`,
};

/** Every style as its file says now; one whose file is wrong is left out and named. No script: a sample is not paged. */
export function deckStyles(): DeckStylesResponse {
  const out: DeckStylesResponse = { styles: [], broken: [] };
  for (const id of DeckStyle.options)
    try {
      const { name, description } = deckStyle(id);
      const sample = deckHtml(name, [SAMPLES[id]], id).replace(/<script>[\s\S]*?<\/script>/g, "");
      out.styles.push({ id, name, description, sample });
    } catch (e) {
      if (!(e instanceof StyleError)) throw e;
      out.broken.push(id);
    }
  return out;
}
