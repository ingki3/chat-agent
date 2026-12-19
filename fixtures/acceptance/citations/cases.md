# AC-3 인용 실패 상태 만들기

자동 시험(#25)은 FakeRuntime이 정해진 `cite` 도구 호출을 내보내게 해서, 각 상태를 결정적으로 만든다. 실제 런타임 시험은 같은 페이지로 수동 1회 기록한다.

| 상태 | 만드는 방법 | 기대 표시 |
|---|---|---|
| `verified` | `page-claims.html`을 가져온 뒤 snippet "1377년에 금속 활자로 인쇄되었다"로 `cite` | 원문 구절 확인 |
| `snippet_not_found` | 같은 페이지에 snippet "1500년에 처음 발명되었다"로 `cite` | ⚠️ 출처에서 이 내용을 찾지 못했어요 |
| `fetch_failed` | `web_search` 결과의 `sourceId`를 가져오기(`web_fetch`) 전에 그대로 `cite` — 본문이 없는 출처(검색 결과)라서다(`apps/server/src/citations/store.ts` `checkAgainst`). 가져오지 못한 주소(404 등)는 출처가 생기지 않으므로 이 상태를 만들지 않는다 | 칩 `n⚠️`, 출처 줄과 미리보기에 ⚠️ 출처를 가져오지 못했어요 |
| `unknown_source` | 등록되지 않은 sourceId로 `cite`, 다른 대화의 sourceId로 `cite`, 또는 페이지를 가져온 뒤 `cite` 없이 `[n]`을 씀(#383 — FakeRuntime `/cite uncited`) | 칩 `n⚠️`, 미리보기·`aria-label`에 ⚠️ 근거에 연결되지 않은 번호. 출처 상자에는 번호마다 줄을 두지 않고 한 줄 "⚠️ 근거에 연결되지 않은 번호 N개: 1·2·…"만 보이며, 요약 줄의 출처 수에 들지 않는다(#383) |
| 출처 표시 없음 | 웹 도구를 쓴 답변에 `cite` 없는 본문 문단 포함 | 해당 문단에 ⚠️ 표시 + "출처 표시 없는 문단 N개" 한 줄(#202, 문단 글자 반복 없음) |
