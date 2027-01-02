# 답변 구성 요소 규약 v1 (#367)

답변 본문 안에 글 말고 그림·차트·지도처럼 보이는 것을 더하는 구성 요소가 지킬 규약이다. 2026-12-18에 확정했다(#367 명세 v1 — 사용자가 명확화 Q1~Q3에서 추천안을 골랐다).

- **Q1 문서 규약부터:** 규약은 이 문서다. 코드 레지스트리는 첫 새 구성 요소(지도, #362)와 함께 시작했다 — 아래 '레지스트리 (코드)'.
- **Q2 기존 구성 요소는 그대로:** 기존 넷(시각 블록·금융 차트·답변 그림·mermaid)의 동작은 바꾸지 않았다. 규약과 다른 곳은 본문의 '기존 구성 요소 차이 표'에 있고, 그 구성 요소를 다음에 손대는 이슈에서 옮긴다.
- **Q3 내부 목록:** 외부 형식(A2UI 등)은 #267에서 다시 본다. F11은 참고로만 적는다.

아래 '규약 본문'은 #367 확정본을 한 글자도 바꾸지 않고 옮긴 것이다. 근거의 `file:line`은 확정 당시 코드(`726d6ef`) 기준이다. 그 뒤 달라진 사실은 본문을 고치지 않고 '지도 항목'과 '변경 기록'에 적는다. `apps/server/test/answer-components.test.ts`가 두 표시 사이의 본문이 확정본과 같은지 고정값(SHA-256)으로 대조한다.

## 규약 본문
<!-- #367 확정본 시작 -->
**적용 대상**: 답변 본문 안에 글 말고 그림·차트·지도처럼 보이는 것을 더하는 구성 요소. 첫 판 항목은 기존 넷(시각 블록·금융 차트·답변 그림·mermaid)과 지도(#362)다. #266(차트 2단계), #267(상호작용 카드), #183(mermaid 서버 원본·PDF)도 이 규약을 따른다. 구성 요소 명세에는 적용한 규약 버전(지금 '규약 v1')을 적는다.

**항목 필드 (항목마다 11칸)**
| 필드 | 뜻 | 적는 꼴 |
|---|---|---|
| F1 이름·상태 | 구성 요소 id, 화면 이름, 담당 이슈, 상태 | 상태: 규약대로 / 차이 있음(차이 표) / 예정 |
| F2 메시지 형태 | 메시지에 남는 것(규칙 M)과 스키마 위치 | (가) 기존 파트의 선택 필드 (나) 글 파트 안 펜스 블록 (다) 새 파트 종류 — 그리고 값 내장 / 참조(아티팩트 id·버전, 파일 id) |
| F3 값의 출처 등급 | 그리는 값을 누가 만드나 | (가) 서버가 도구 결과에서 검증한 값만(기본, D4) (나) 모델이 쓴 값 — 검증 규칙(형식·한도·거부 때 보이는 것)과 지침의 출처 규칙을 함께 적음 |
| F4 그리는 곳 | 앱과 서버에서 무엇이 그리나 | 앱(React / 격리 프레임), 서버(스크립트 없는 SVG·HTML / 서버 페이지), 둘이 같은 배치를 쓰는지 |
| F5 표면별 표시 | 표면 8개(S1~S8)마다 보이는 것 | 칸마다 '그림' / '대체 표현: 무엇' / '해당 없음: 근거' |
| F6 보안 경계 | B1~B7을 지키는 방법 | 줄마다 근거 file:line |
| F7 정책 | P1~P4 | 청소년 계정, 예약 실행, 한 답의 최대 개수와 강제 방법, 켜고 끄는 곳 |
| F8 모델 지침 | G1~G3 | 지침 파일·절·버전, 도구 설명 상수 |
| F9 시험 | 공통 시험 틀 T1~T6 | 틀의 줄마다 시험 파일 또는 '없음' |
| F10 문서 | 운영 문서 절, 결정 기록, PRD FR, 추적표 행 | 경로·절 |
| F11 외부 형식 대응(참고) | A2UI 같은 외부 형식으로 옮길 때 대응하는 컴포넌트 종류 | 종류 이름 또는 '없음' — #267 전까지 참고만, 동작을 정하지 않음 |

**메시지 형태 규칙 (M)**
- M1 구성 요소는 메시지의 공개 파트에 남는다. 도구 원본 결과(`tool_result`)에만 두지 않는다 — 공유·포크에서 출력이 비워진다(`projection.ts:87`, `fork.ts:70-74`).
- M2 이전 빌드 탭이 읽을 수 있는 꼴로 둔다: 기존 파트의 선택 필드(선례 `table.chart` #306 `chat.ts:68-74`, `file_ref.figure` #307 `chat.ts:50-56`, `text.plain` #366 `chat.ts:14-22`) 또는 글 파트 안 펜스 블록(#265 `spec.ts:5-13`, mermaid). 이전 빌드는 선택 필드를 버리고 그 파트를 기존대로 보인다 — 그것이 S8의 대체 표현이다. 새 파트 종류나 새 필수 필드는 이전 빌드 탭에서 대화 쪽 전체가 새로고침 안내가 되므로(`api.ts:681·970`, `docs/decisions/sources.md:203`), 쓰려면 그 구성 요소의 명세에서 따로 합의한다.
- M3 서버가 만든 큰 값은 메시지에 복사하지 않고 참조(아티팩트 id와 정확한 버전, 파일 id)로 남긴다. 화면은 그 참조를 기존 경로로 읽어 접근 검사와 지금 아는 비밀의 재가림을 받는다(선례 #306 `docs/ops.md:1417`, #307 `WebFigure.tsx:78-81`).
- M4 id를 담은 필드는 포크 규칙을 함께 정한다(사본 id로 바꾸거나 빼고, 대체 표현을 남긴다). 규칙이 없으면 포크가 원래 id를 그대로 복사한다(`fork.ts:124-125`).
- M5 공유 열람자·청소년 계정에게 달리 보이는 규칙은 투영 한 곳을 거친다(S6, `projection.ts:80-109`).
- M6 데이터 형식은 `packages/shared`의 스키마 한 곳에 두고, 앱과 서버가 같은 스키마로 검사한다(D1, 선례 `spec.ts:5-13`).

**표면과 필수 대체 표현 (S)**
| 표면 | 지금 경계·경로 | 필수 대체 표현 |
|---|---|---|
| S1 채팅 답(스트리밍 포함) | 앱 CSP(`app.ts:203-214`) | 그리지 못하면(값 거부·권한 없음·가림·불러오기 실패) 같은 자리에 안내 한 줄과 글·표 대체. 스트리밍 중 덜 온 블록은 자리 표시 |
| S2 가족 공유 `/shared/:id` | 앱 CSP, 같은 렌더러(`SharesPage.tsx:322`), 투영(`projection.ts:80-92`) | S1과 같다. 대체 표현이 공개 파트에 있어야 한다(M1). 청소년 열람자 규칙(P1) |
| S3 포크 사본 | 파트 종류별 규칙(`fork.ts:55-125`) | 사본에서 S1과 같다. 참조를 옮기지 못하면 대체 표현만 남긴다(M4) |
| S4 앱 아티팩트 페이지 `/a/:id` | 마크다운 아티팩트는 앱 렌더러(`Markdown.tsx:47-52`), 그 밖은 샌드박스 원본 | 아티팩트에 들어가지 않는 구성 요소는 '해당 없음'과 근거 |
| S5 서버 원본·공개 링크 | 원본 CSP(`serve.ts:125-137`), 공개 링크는 문서가 아닌 아티팩트만(`public-links/routes.ts:188`) | 스크립트 없는 SVG·HTML 또는 글. 바깥 요청 0건. 공개 링크 사전 검사에 잡히는 값인지 적는다(B6) |
| S6 PNG·PDF 내보내기 | 원본과 같은 문서·CSP, 허용 목록 밖 요청 차단(`export.ts:43-58`) | S5와 같은 정지 표현 |
| S7 좁은 화면(휴대폰, e2e mobile) | 마우스 올리기가 없다 | 마우스 올리기로만 보이는 값이 없다(누르는 전환, 예: '표로 보기'). 끌기·확대가 대화 스크롤을 막지 않는다 |
| S8 이전 빌드 탭 | 그 빌드의 스키마로 읽음(`api.ts:681`, `shares.ts:115`) | M2 — 기존 파트로 보이는 대체 |

**보안 경계 (B)**
- B1 키·인증 값은 서버에만 둔다(`PRD.md:365`). 구성 요소의 값·주소·링크에 키가 들어가지 않는다.
- B2 구성 요소를 보일 때 브라우저는 우리 출처 밖에 요청하지 않는다(그림·스크립트·글꼴·지도 타일·프레임·연결). 사용자가 누르는 링크(새 탭, `noopener noreferrer`, `Markdown.tsx:346-353`)만 예외다. 바깥 요청이 필요한 구성 요소는 그 명세에서 따로 합의한다(D6).
- B3 바깥 자원은 서버가 공개 주소 검사를 거쳐 받아 검사·재인코딩한 사본만 우리 출처에서 준다(S5, 선례 `images.ts:25-52`).
- B4 모델·외부 값으로 스크립트를 돌려 그리는 일은 앱 문서 밖 샌드박스 프레임(자기 CSP, `connect-src 'none'`)에서만 한다(`mermaid-frame.ts:35-53`, `serve.ts:125-137`).
- B5 알려진 비밀 값(S4): 항목은 값·주소·캡션의 가림 지점을 적는다 — 응답 가림(`app.ts:582`)과 함께 저장·외부 전송 지점. 알려진 비밀 값이 저장·표시·전송되면 P1이다.
- B6 공개 링크·공유에 나갈 수 있는 구성 요소는 그 값이 사전 검사 대상인지 적는다(지금 검사: 비밀 차단, 이메일·전화번호·외부 호스트 경고, 주소·좌표 없음 — `check.ts:161-190`).
- B7 링크는 http(s)만 남고(`Markdown.tsx:64-76`), 구성 요소가 보이는 링크는 서버가 만든 주소다. 모델이 쓴 주소는 S5 검사를 거친다.

**정책 필드 (P)**
- P1 청소년 계정: 켬 / 기본 숨김(관리자가 이름으로 켬) / 끔, 그리고 청소년 계정이 공유·포크로 볼 때. 판정은 함수 하나로 하고 그 값을 내보내는 응답 경로마다 거친다(S6, 선례 `docs/ops.md:704`).
- P2 예약 실행: 켬 / 예약이 고른 스킬일 때만(`service.ts:1055-1057`) / 끔(선례 `images.ts:689`).
- P3 한 답의 최대 개수와 강제 방법(서버 / 지침). 새 구성 요소의 기본은 서버 강제다(선례 #307 `web-images.ts:16`).
- P4 켜고 끄는 곳: 서버 스위치(`apps/server/src/mcp/switches.ts:7-11`), 사용자별 허용(`apps/server/src/users/routes.ts:113-121`), 설정 화면.

**모델 지침 규칙 (G)**
- G1 지침은 구성 요소마다 한 곳(지침 파일의 절 하나, 또는 도구 설명)에 둔다. 도구 설명과 지침이 같은 말을 하면 상수 하나를 함께 쓴다(선례 `WEB_IMAGE_WHEN`, `skills.ts:449`).
- G2 지침에 적는 것 4가지: 언제 쓰고 언제 쓰지 않나, 한 답의 최대 개수, 값의 출처(서버가 넣은 값은 모델이 다시 그리거나 옮기지 않음 — 선례 `common.md:42`, `service.ts:2073-2074`), 그리지 못했을 때 답에서 할 말.
- G3 지침을 바꾸면 그 템플릿 버전을 올리고 `docs/ops.md` §14 기록에 한 줄 남긴다(선례 `docs/ops.md:460`).

**공통 시험 틀 (T)**
- T1 표면별 표시: S1~S8마다 보이는 것(또는 '해당 없음' 근거)을 시험 하나 이상으로 확인한다.
- T2 대체 표현: 값 거부·권한 없음·가림·불러오기 실패 4가지마다 S1의 대체 표현을 확인한다.
- T3 이전 빌드: 구성 요소가 든 메시지 목록·공유 화면 응답을, 구성 요소가 생기기 전 빌드의 `Message`·`SharedView` 스키마로 읽어 실패 0건(선례 `apps/server/test/finance-runs.test.ts:650`의 #324 C7 — 이전 빌드의 `Message`·`SharedView`를 시험 안에 고정해 둠, `:526-565`).
- T4 접근성: 그림에 이름(대체 글·`aria-label`), 값의 글 대체(누르는 전환), 키보드로 열고 닫기.
- T5 보안: 표시 중 바깥 요청 0건(브라우저 요청 기록), 합성 비밀 값이 값·주소·캡션에 들어가면 가림 또는 거부(S3·S4), 공개 링크 사전 검사 결과(B6), 청소년 계정·예약 실행 판정(P1·P2).
- T6 값 검증: 지원하지 않는 입력(형식·한도·범위 밖)은 그리지 않고 사유를 보인다(D3·D4).

**기존 구성 요소 차이 표** (동작은 바꾸지 않는다 — Q2. '차이'는 그 구성 요소를 다음에 손댈 때 옮긴다.)
| 필드 | 시각 블록 #265 | 금융 차트 #306 | 답변 그림 #307 | mermaid #182·#200 |
|---|---|---|---|---|
| F2 메시지 형태 | 맞음 — 글 속 펜스 블록, 값 내장(`spec.ts:5-13`) | 맞음 — `table.chart` 선택 필드, 참조(`chat.ts:68-74`) | 맞음 — `file_ref.figure` 선택 필드, 파일 참조(`chat.ts:50-56`) | 맞음 — 글 속 펜스 블록(`docs/ops.md:2439`) |
| F3 값의 출처 | 차이 — (나) 모델 JSON. 형식·한도 검사는 있음(`spec.ts:8-10`), 숫자 출처는 지침뿐(`common.md:41`) | 맞음 — (가) 서버가 도구 결과로(`docs/ops.md:1416`) | 맞음 — (가) 서버 사본, 모델은 핸들만(`images.ts:25-52`) | 맞음 — (나) 모델 코드, 설정 머리말 제거·크기·시간 한도(`docs/ops.md:2442`) |
| F4 그리는 곳 | 맞음 — 앱 React SVG와 서버 SVG/HTML, 같은 배치(`spec.ts:7-8`) | 맞음 — 서버 페이지 하나(`serve.ts:504`), 앱은 샌드박스 프레임 | 맞음 — 서버 사본을 같은 출처로(`WebFigure.tsx:78-81`) | 차이 — 앱 격리 프레임만, 서버 그리기 없음(#183) |
| S1 채팅 | 맞음 — 실패 때 코드와 사유 | 맞음 — 거절·가림 때 안내 한 줄과 표(`docs/ops.md:1417`) | 맞음 | 맞음 — 실패 때 코드와 사유(`docs/ops.md:2442`) |
| S2 가족 공유 | 맞음 — 같은 렌더러(`SharesPage.tsx:322`) | 맞음 — 그 run의 버전, 철회면 안내(`docs/ops.md:1422`) | 맞음 — 청소년 열람자는 캡션·출처만(`docs/ops.md:699`) | 맞음 — 같은 렌더러 |
| S3 포크 | 맞음 — 글 그대로(`fork.ts:124-125`) | 맞음 — 쌍의 사본만(`fork.ts:86-99`) | 맞음 — 사본 id, 청소년 포크는 캡션·출처(`fork.ts:75-80`) | 맞음 — 글 그대로 |
| S4 앱 아티팩트 페이지 | 맞음 — 마크다운 아티팩트(`Markdown.tsx:47-52`) | 맞음 — 차트 아티팩트 | 해당 없음 — 아티팩트에 들어가지 않음(지금 동작 12) | 맞음(`docs/ops.md:2439`) |
| S5 서버 원본·공개 링크 | 맞음 — 서버 SVG/HTML(`visual.ts:28-35`) | 맞음 — 같은 서버 페이지(`docs/ops.md:1418`) | 해당 없음 — 같은 근거 | 차이 — 코드 블록(#183) |
| S6 PNG·PDF | 맞음 — S5와 같음 | 맞음 — S5와 같음 | 해당 없음 — 같은 근거 | 차이 — 코드 블록(#183) |
| S7 좁은 화면 | 맞음 — '표로 보기'(`VisualBlock.tsx:384`) | 맞음 — '표로 보기'(`docs/ops.md:1427`) | 맞음 — 화면 너비에 맞춤(`apps/web/src/chat/web-figure.css:4-5`) | 맞음 — '크게 보기'(`docs/ops.md:2441`) |
| S8 이전 빌드 탭 | 맞음 — 코드로 | 맞음 — 표만 | 맞음 — 파일로 | 맞음 — 코드로 |
| F6 보안 | 맞음 — 바깥 요청 없음, 글은 React 글 노드·서버는 이스케이프(`VisualBlock.tsx:34-37`, `visual.ts:28-35`) | 맞음 — 원본 CSP에 CDN 없음(`serve.ts:660-662`), 재가림(`docs/ops.md:1417`) | 맞음 — 공개 주소 검사, 비밀이 든 주소는 버림(`images.ts:31-35`) | 맞음 — 프레임 `connect-src 'none'`(`mermaid-frame.ts:35-53`) |
| P1 청소년 계정 | 차이 — 규칙이 적혀 있지 않음(지금은 제한 없음) | 맞음 — 금융 스킬로 숨김(`skills.ts:614-618`) | 맞음 — 꺼짐·보류(`images.ts:28-30`, `docs/ops.md:699`) | 차이 — 규칙이 적혀 있지 않음(지금은 제한 없음) |
| P2 예약 실행 | 차이 — 규칙이 적혀 있지 않음(지금은 제한 없음) | 맞음 — 고른 스킬일 때(`service.ts:1055-1057`) | 맞음 — 꺼짐(`images.ts:689`) | 차이 — 규칙이 적혀 있지 않음(지금은 제한 없음) |
| P3 최대 개수 | 차이 — 3개, 지침뿐(`common.md:39`) | 차이 — 지침뿐('여러 차트는 사용자가 원할 때만', `docs/ops.md:1428`) | 맞음 — 3장, 서버(`web-images.ts:16`) | 차이 — 정한 개수 없음(노드 15개 이하 지침, `common.md:34`) |
| F8 지침 | 맞음 — `common@13` '시각 요소'(`common.md:37-53`) | 맞음 — `finance@8`(`finance.md:14-15`)과 `shown`(`service.ts:2073-2074`) | 맞음 — `pictures@1`과 `WEB_IMAGE_WHEN`(`skills.ts:449`) | 맞음 — `common@13` '다이어그램'(`common.md:31-35`) |
| F9 시험 | 차이 — T1~T6 대응을 확인한 적 없음(파일은 지금 동작 17) | 차이 — 같음. T3 선례는 있음(#324 C7) | 차이 — 같음 | 차이 — 같음 |
| F10 문서 | 차이 — PRD·추적표·운영 문서 절·결정 기록 없음(지금 동작 18) | 맞음 | 차이 — PRD·추적표에 없음 | 맞음 |

옮길 곳: mermaid의 F4·S5·S6은 #183. 시각 블록의 F3·P3은 #266(차트 2단계)을 할 때나 시각 블록을 다음에 고칠 때. 나머지 '차이'(P1·P2·P3 기재, F9, F10)는 그 구성 요소를 다음에 손대는 이슈에서.
<!-- #367 확정본 끝 -->

## 레지스트리 (코드)
- `packages/shared/src/answer-components.ts`의 `ANSWER_COMPONENTS`: 규약대로 만든 구성 요소의 항목 — 메시지 형태(F2), 값의 출처(F3), 정책(F7), 합의한 예외(F6), T1~T6마다 시험(F9). 지도, 금융 차트, 시각 블록, 답변 그림, 다이어그램 다섯이다. 최대 개수가 `null`이면 정한 것이 없다는 뜻이다.
- `packages/shared/src/answer-cards.ts`의 `ANSWER_CARDS`: 상태가 바뀌거나 누르는 카드 일곱의 항목(#725, 회의는 #724). 아래 '카드'에 규칙과 표가 있고, `apps/server/test/answer-cards.test.ts`가 확인한다.
- `answer-components.ts`의 `NOT_COMPONENTS`: 구성 요소가 아닌 메시지 파트와 비워 둘 수 있는 필드(안쪽의 것도, 메시지 자체의 것도)를 이름 하나하나와 까닭으로 적는다. **답변에 새 파트나 필드를 더하면 세 목록 가운데 하나에 먼저 적는다.** `apps/server/test/answer-catalog.test.ts`가 메시지 스키마를 읽어 세 목록과 양쪽으로 견주고, 빠진 이름과 할 일을 말한다(#608). 파트와 필드의 이름은 비우지 않고 `.`, `[`, `]`를 쓰지 않는다. 그런 이름, 두 자리가 같은 이름이 되는 것, 이 시험이 읽을 줄 모르는 스키마 꼴은 지나치지 않고 그 자리와 목록에 올리는 방법을 말하며 실패한다. 늘 있어야 하는 새 필드는 이름과 꼴만 보고 목록에 올리라고 하지 않는다(여러 꼴 가운데 하나에만 있는 필드는 비워 둘 수 있는 것으로 센다). 이미 있는 필드의 값이 바뀌는 것은 보지 않는다. 메시지에 남지 않고 화면에만 그리는 것은 이 시험이 보지 못한다.
- `apps/server/test/answer-components.test.ts`가 확인한다.
  - 항목마다 T1~T6에 시험이 있고, 그 이름의 시험이 그 파일에 있는지. T2·T4·T6에는 그 구성 요소 자신의 시험이 있는지.
  - 최대 개수가 서버의 상한(금융 차트와 시각 블록은 지침의 개수, 다이어그램은 정한 개수 없음)과 같은지, 답변 그림을 서버가 청소년 계정과 예약 실행에 내놓지 않는지, 스위치 이름이 도구의 스킬과 같은지, 지도의 도구 설명에 G2 네 가지가 있는지.
  - 이 문서: 규약 본문이 확정본 그대로인지(고정값), 다섯 항목의 F1~F11이 모두 찼는지, 펜스 블록의 언어가 모두 F2에 적혀 있는지, F6의 B1~B7마다 근거가 하나 이상 있는지(해당 없으면 까닭), F6의 근거가 지금 코드에 있는지.
  - F6의 근거는 줄 번호가 아니라 파일과 이름으로 적는다(#690). 정의한 자리는 `` `이름` (`파일`) ``, 쓰는 자리는 `` `이름` (`파일` `바깥 이름`) ``다. 바깥 이름은 그 자리를 감싸는 함수, 변수, 클래스, 메서드, 형 가운데 그 파일에 정의가 하나뿐인 가장 가까운 것이다. 그 안의 다른 용도에도 같은 이름이 있으면 `` `바깥 이름.속성` ``으로 적어, 그 안에 하나뿐인 객체 속성이나 JSX 속성의 값에서 쓰는 자리로 좁힌다. 시험은 코드를 해석해 정의가 꼭 하나인지, 바깥 이름 안에서 그 이름을 쓰는지 본다. 주석과 글 속의 같은 낱말은 세지 않는다. 확정본의 F6에 적힌 `file:line`은 확정 때의 꼴이다.
  - 기존 넷의 지침(`common.md`의 '다이어그램'·'시각 요소', `finance.md`의 차트 줄 여섯, `pictures.md`)과 버전이 그대로인지(#367 C8 — 바꾸면 G3대로 버전을 올리고 시험의 고정값을 고친다).

### 넣는 자리 (#608)
답변에 그리는 것을 더하는 자리는 아래 일곱이다. 메시지의 자리는 시험이, 나머지 여섯은 타입 검사가 본다. 여섯은 `catalogued(이름, 넣을 것)`(`packages/shared/src/answer-components.ts`)만 받고, 작업 카드의 자리(종류마다 하나인 표)를 뺀 다섯은 읽기 전용 목록(`readonly Catalogued<…>[]`)이다. **이름은 `ANSWER_COMPONENTS`나 `ANSWER_CARDS`의 id이거나 `TEXT_MARKS`(구성 요소가 아닌 글 단계 일곱, 이름마다 까닭)의 이름이다.** 세 목록에 없는 이름을 넣으면 `pnpm typecheck`가 넣은 줄에서 그 이름과 목록에 올리는 방법을 말하며 실패한다. 조건을 붙여 넣거나, 두 갈래에 다른 이름을 넣거나, 이름을 조건으로 골라도 같다. 이름 없이 넣어도 실패한다. 이름이 타입에 구체적으로 남아 있을 때 오류가 이름과 방법을 말한다. 이름의 타입이 `string`으로 넓어지면 실패는 하지만 이름을 말하지 못하고 한글 안내가 문자 번호로 나온다. **이미 만든 목록에 나중에 넣거나(`push`, `splice`) 자리를 바꿔 넣는 것(`[0] =`)도 실패한다.** 새 것은 목록을 만드는 곳에 적는다.

| 넣는 것 | 자리 | 파일 | 잡는 것 |
|---|---|---|---|
| 메시지의 파트와 필드, 메시지 자체의 필드 | `MessagePart`, `Message` | `packages/shared/src/chat.ts` | `answer-catalog.test.ts` |
| 도구 결과 카드 | `TOOL_CARDS` | `apps/web/src/chat/Parts.tsx` | 타입 |
| 작업 카드(`research` 파트) | `JOB_CARDS`. `ResearchKind`에 종류를 더하면 카드를 정할 때까지 타입 오류다 | `apps/web/src/chat/Parts.tsx` | 타입 |
| 앱의 글 표식 | `remarkSteps`(강조 상자가 켜지면 하나 더), `rehypeSteps`(출처가 있는 답변은 뒤에 `md.citation`을 더하고, 출처 없는 범위와 표시 이름(`markId`)까지 있을 때만 앞에 `md.missing`을 더한다) | `apps/web/src/chat/Markdown.tsx` | 타입 |
| 앱의 블록 | `BLOCKS` | `apps/web/src/chat/Markdown.tsx` | 타입 |
| 서버의 글 표식 | `markdownHtml`의 `steps`(`htmlExtensions`는 이름을 풀어 라이브러리에 넘기는 곳이다) | `apps/server/src/artifacts/markdown.ts` | 타입 |
| 서버의 블록 | `BLOCKS` | `apps/server/src/artifacts/visual.ts` | 타입 |

- 적은 순서가 그리는 순서다. 블록은 먼저 받는 것이 그리고, 받는 것이 없으면 코드로 남는다. 같은 이름을 두 번 넣으면 둘 다 적은 순서대로 들어간다.
- 목록에 올리는 방법의 문장은 `listIt` 한 곳에 있고, 시험과 타입 오류가 함께 쓴다(이름의 타입이 `string`이면 위에 적은 대로 읽을 수 있는 글로 나오지 않는다).
- 카드와 블록은 이름이 붙은 채로 돌며 `.item`을 쓴다. 글 표식은 라이브러리가 고칠 수 있는 배열을 요구하므로 **넘기는 그 자리에서만** `inOrder`로 이름을 풀고, 푼 배열을 이름에 담지 않는다. 앱에서는 그 자리의 `useMemo`가 배열을 지녀 그릴 때마다 새로 만들지 않는다.
- **자리가 아닌 곳에 그린 것은 자동으로 잡지 않는다.** 이미 있는 보기나 단계의 안, 여섯 자리를 거치지 않고 따로 붙인 것, 답변의 둘레, 서버가 만든 HTML을 고치는 곳이 그렇다. 이름이나 넣을 것의 타입을 `any`나 타입 단언으로 지운 것, 목록에 있는 다른 이름을 붙여 넣은 것, `{...catalogued(…), item: 다른 것}`처럼 이름이 붙은 것을 베껴 속만 바꾼 것, 라이브러리에 넘기는 자리에서 푼 배열에 더 붙인 것도 타입에 보이지 않는다. 다른 곳에 그려야 하면 PR에 까닭을 적어 리뷰에서 본다.

## 카드 (#725)

답한 뒤에도 상태가 바뀌거나 누르는 단추가 있는 구성 요소가 카드다. 규약 본문의 칸과 규칙을 그대로 따르고, 아래 규칙 넷(K)과 시험 두 줄(T7, T8)만 더한다. 목록은 `packages/shared/src/answer-cards.ts`의 `ANSWER_CARDS`다. 카드는 대화에만 있으므로 S4, S5, S6은 해당 없음이고, 결과물(보고서, 기록 문서, 영상 파일)이 그 자리에 나간다.

| 규칙 | 지킬 것 | 어기면 |
|---|---|---|
| **K1** 상태 | 서버에 저장된 행이 정한다. 화면에만 있는 것은 적는 중인 글과 펼침이다. 서버가 다시 시작되면 도는 일은 이어 가거나 끝난 것으로 적는다 | 기기마다 다른 상태가 보이거나, 끝나지 않는 카드가 남는다 |
| **K2** 누르는 일 | 주인만 누르고 서버도 거절한다. 두 번 눌러도 한 번만 일어난다. 거절되거나 답을 잃으면 까닭을 말하고 다시 읽는다. 돈이 들거나 무엇을 만드는 일은 카드가 보여 준 것의 번호(`version`)를 함께 보내고, 달라졌으면 하지 않는다 | 두 번 만들거나 본 것과 다른 것을 만든다. 끝난 일의 단추가 남는다 |
| **K3** 다시 읽기 | `usePart`로 읽고, 도는 일은 `useJob`과 `useAction`을 쓴다. 쓰지 못하면 같은 셋을 지킨다: 돌아오면 새로 읽는다, 실시간이 끊기면 사이를 두고 읽는다, 늦게 온 것이 새 상태를 덮지 않는다 | 끝난 일이 도는 것으로 보인다 |
| **K4** 보는 사람 | 누가 보는지 정해 적는다. 카드는 메시지 파트에 둔다(M1). 이어 간 대화에는 카드 없이 결과물만 남긴다. 주인만 보는 지금의 카드 넷이 도구 결과에만 있는 것은 M1과의 차이이고, 새 카드에 허용하는 예외가 아니다. 새 카드가 그렇게 하려면 그 카드의 명세에서 따로 정한다 | 보이지 않아야 할 카드가 보인다 |

- **T7** 누른 일: 두 번 누름, 답을 잃음, 거절. **T8** 돌아옴: 떠났다 돌아옴, 실시간이 끊김.
- 시험은 이름을 통째로 적고, 없으면 `none`에 까닭을 적는다. `answer-cards.test.ts`는 코드를 해석해 그 이름의 시험이 있는지 본다. 인정하는 모양은 둘이다: 바로 부르는 `it("이름", 함수)`와 표로 여러 번 도는 `it.each(표)("이름", 함수)`(`test`도 같다). vitest나 Playwright에서 가져온 것을 파일의 맨 위나 같은 두 모양의 `describe` 바로 안에서 부르고, 함수의 본문은 그 자리에 중괄호로 적고 비우지 않으며, 그 뒤에는 시간 제한의 숫자만 둘 수 있다. 가져올 때 이름을 바꾸지 않고, 시험과 묶음의 이름은 글로 적는다. 그 밖의 모양(본문 없음, 옵션, `.skip`, 조건문 안 등)은 없는 시험으로 보아 실패하고, 새 모양이 필요하면 검사와 이 글을 함께 정해 고친다. 그 파일이 `it`, `test`, `describe`를 다시 선언하면(매개변수도) 실패한다. 표가 비었는지, 묶음이 그 시험에 닿기 전에 끝나는지, 시험이 도는 중에 건너뛰는지는 보지 못한다. 이 검사의 목표는 실수로 빠뜨리는 것을 잡는 것이고, 평소에 쓰지 않는 문법으로 검사를 지나는 모양까지 막지는 않는다. 적은 시험이 그 일을 정말 보는지는 리뷰에서 본다.
- 새 카드는 `ANSWER_CARDS`에 항목을, 아래 표에 열을 먼저 더한다. 표의 줄은 처음과 끝에 세로줄을 둔다(세로줄이 있는데 표의 줄로 읽지 못하면 실패한다). 칸은 '맞음', '차이', '해당 없음' 가운데 하나로 시작하고 뒤의 둘에는 까닭을 적는다. 근거는 F6과 같은 꼴(이름과 파일)로 적는다.

| 칸 | `card.research` 깊이 조사 | `card.discussion` 토론 | `card.schedule` 예약 확인 | `card.memory` 기억 확인 | `card.video` 영상 만들기 | `card.compose` 영상 합치기 | `card.meeting` 회의 |
|---|---|---|---|---|---|---|---|
| F2·K4 메시지, 보는 사람 | 맞음 — (다) `research` 파트의 작업 id. `ResearchPart` (`packages/shared/src/chat.ts`). 주인과 공유받은 사람 | 맞음 — 같은 파트에 `kind: discussion`. 주인과 공유받은 사람 | 차이 — 도구 결과의 제안 id에만 있음(M1). `proposalIds` (`apps/web/src/schedules/format.ts`). 주인만 | 차이 — 도구 결과의 제안 id에만 있음(M1). `memoryProposalIds` (`apps/web/src/instructions/memory-card.ts`). 주인만 | 차이 — 도구 결과의 작업 id에만 있음(M1). `videoJobIds` (`apps/web/src/chat/video-card.ts`). 주인만 | 차이 — 도구 결과의 작업 id에만 있음(M1). `composeJobIds` (`apps/web/src/chat/compose-card.ts`). 주인만 | 차이 — 파트가 아니라 메시지 하나가 통째로 카드이고, 대화가 알려 주는 메시지 id로 자리를 앎(#724의 명세에서 정함. 글이 나중에 가려져도 자리가 남게). `meetingCardId` (`apps/server/src/conversations/store.ts`). 주인만 |
| F3 값의 출처 | 맞음 — (나) 모델이 쓴 계획을 서버가 정한 꼴로 냄. `toResearchJob` (`apps/server/src/research/store.ts`) | 맞음 — (나) 사람들의 글과 모은 자료는 꾸밈 없는 글로만. 자료의 구절은 서버가 원문에서 확인. 붙인 파일은 서버가 센 개수만. `toDiscussionJob` (`apps/server/src/research/discussion.ts`) | 맞음 — (나) 모델의 제안을 서버가 검사. `callScheduleTool` (`apps/server/src/mcp/service.ts`) | 맞음 — (나) 모델의 제안을 서버가 검사. `MemoryProposals` (`apps/server/src/memory/proposals.ts`) | 맞음 — (나) 설명은 모델이 쓰고 최대 비용은 서버가 셈(첫 장면 그림이 있으면 그림값까지). 그림은 모델이 고른 것을 서버가 이 대화의 것인지 확인함. `videoCostBound` (`apps/server/src/media/cost.ts`) | 맞음 — (나) 모델의 편집 계획을 서버가 검사. `ComposeJobs` (`apps/server/src/media/compose-jobs.ts`) | 맞음 — (나) 대본은 서버가 받아쓴 글, 번역과 찾은 이름은 모델이 쓴 글. 모두 꾸밈 없는 글로만. `meetingLines` (`packages/shared/src/meeting.ts`) |
| F4 그리는 곳 | 맞음 — `ResearchCard` (`apps/web/src/chat/ResearchCard.tsx`) | 맞음 — `DiscussionCard` (`apps/web/src/chat/DiscussionCard.tsx`) | 맞음 — `ScheduleCard` (`apps/web/src/schedules/ScheduleCard.tsx`) | 맞음 — `MemoryCard` (`apps/web/src/instructions/MemoryCard.tsx`). 설정의 기억 정리에도 쓰임. `MemoryCard` (`apps/web/src/instructions/DreamingPanel.tsx` `DreamingPanel`) | 맞음 — `VideoCard` (`apps/web/src/chat/VideoCard.tsx`) | 맞음 — `ComposeCard` (`apps/web/src/chat/ComposeCard.tsx`) | 맞음 — `MeetingCard` (`apps/web/src/meeting/MeetingCard.tsx`). 카드가 없는 전의 회의는 같은 판을 대화 옆에 보임. `MeetingPanel` (`apps/web/src/meeting/Meeting.tsx`) |
| F5 S2·S3 공유, 이어 간 대화 | 맞음 — 공유: 읽기만. 이어 간 대화: 카드 없이 요약과 보고서. `remapParts` (`apps/server/src/shares/fork.ts`) | 맞음 — 공유: 읽기만. 이어 간 대화: 카드 없이 정리와 기록 문서 | 맞음 — 카드 없음. `projectPart` (`apps/server/src/shares/views.ts`) | 맞음 — 카드 없음 | 맞음 — 카드 없음 | 맞음 — 카드 없음 | 맞음 — 카드 없음. 회의가 든 대화는 공유와 이어 가기를 서버가 거절함. `meetingPrivate` (`apps/server/src/meetings/private.ts`) |
| F5 S7 휴대폰 | 맞음 | 맞음 | 맞음 | 맞음 | 차이 — 그림이 있는 카드만 휴대폰 너비에서 시험함 | 차이 — 시험이 컴퓨터 크기뿐임 | 맞음 |
| F5 S8 이전 빌드 | 맞음 — 조회가 모르는 상태를 받으면, 처음 읽는 카드는 불러오지 못했다고 보이고 이미 보이던 카드는 그대로 두고 최신 내용을 읽지 못했다고 함. `usePart` (`apps/web/src/closed.ts`). 이미 보이던 카드에 실시간으로 오면 그 갱신만 버리고 안내 없이 앞의 상태를 보임(다음 조회 때 안내가 나옴). `useJob` (`apps/web/src/chat/ResearchCard.tsx`) | 맞음 — 모르는 상태는 조회도 실시간도 깊이 조사와 같음. `useJob` (`apps/web/src/chat/DiscussionCard.tsx` `DiscussionCard`). 토론이 없던 버전으로는 되돌리지 않음(#665 결정) | 맞음 — 메시지의 꼴은 도구 결과 그대로 | 맞음 — 메시지의 꼴은 도구 결과 그대로 | 맞음 — 메시지의 꼴은 도구 결과 그대로. 그림을 모르는 화면의 승인은 거절하고 카드를 그대로 둠 | 맞음 — 메시지의 꼴은 도구 결과 그대로 | 맞음 — 글 한 줄("회의 9월 14일 14:00")인 답으로 보임 |
| F6 B5 가림 | 맞음 — 질문, 계획, 진행. `research_jobs.plan` (`apps/server/src/secrets/columns.ts` `TEXT_COLUMNS`) | 맞음 — 같은 칸. `research_jobs.state` (`apps/server/src/secrets/columns.ts` `TEXT_COLUMNS`) | 맞음 — 이름과 할 일. `schedule_proposals.prompt` (`apps/server/src/secrets/columns.ts` `TEXT_COLUMNS`) | 맞음 — 결정의 글. `memory_proposal_decisions.text` (`apps/server/src/secrets/columns.ts` `TEXT_COLUMNS`) | 맞음 — 설명 글. 걸리면 카드를 만들지 않음. `video_jobs.prompt` (`apps/server/src/secrets/columns.ts` `TEXT_COLUMNS`) | 맞음 — 편집 계획의 글. `compose_jobs.timeline_json` (`apps/server/src/secrets/columns.ts` `TEXT_COLUMNS`) | 맞음 — 대본, 번역, 이름. `meeting_pieces.segments` (`apps/server/src/secrets/columns.ts` `TEXT_COLUMNS`) |
| F7 청소년, 예약 실행, 한 답의 개수, 스위치 | 맞음 — 켬, 끔(사용자가 단추로만 시작), 1개(서버), 늘 켬 | 맞음 — 켬, 끔(사용자가 단추로만 시작), 1개(서버), `DISCUSSION_ENABLED`. `DISCUSSION_ENABLED` (`apps/server/src/config.ts` `ConfigSchema`) | 차이 — 켬, 켬(예약 실행의 답에도 나올 수 있는데 정한 기록이 없음), 정한 개수 없음, 늘 켬 | 차이 — 켬, 끔, 정한 개수 없음, 늘 켬. `memoryFor` (`apps/server/src/mcp/service.ts`) | 맞음 — 켬, 끔, 처음 값 1개(서버. 관리자가 바꿈), 관리자 설정. `mayGenerate` (`apps/server/src/mcp/service.ts`) | 맞음 — 켬, 끔, 처음 값 1개(서버. 관리자가 바꿈), 관리자 설정. 같은 함수 | 맞음 — 켬(받아쓰기를 쓸 수 있는 계정), 끔(사용자가 단추로만 시작), 대화 하나에 1개(서버), 관리자 설정. `refusal` (`apps/server/src/meetings/service.ts`) |
| K1 상태 | 맞음 — 작업 행. 끝난 것 넷 `RESEARCH_ENDED` (`packages/shared/src/research.ts`). 다시 시작하면 이어 가거나 끝냄 | 맞음 — 같은 행과 상태. 다시 시작하면 이어 감 | 맞음 — 제안 행: 기다림, 만듦, 취소함. 도는 일 없음. `ScheduleProposalStore` (`apps/server/src/schedules/proposals.ts`) | 맞음 — 제안 하나하나의 결정 행. 도는 일 없음. `MemoryProposals` (`apps/server/src/memory/proposals.ts`) | 맞음 — 작업 행. 끝난 것 넷 `VIDEO_ENDED` (`packages/shared/src/video.ts`). 다시 시작하면 이어 묻거나 확인하지 못한 것으로 끝냄 | 맞음 — 작업 행. 끝난 것 둘 `COMPOSE_ENDED` (`packages/shared/src/compose.ts`). 다시 시작하면 중단으로 끝냄 | 맞음 — 회의 행. 끝난 것 넷 `MEETING_CLOSED` (`packages/shared/src/meeting.ts`). 다시 시작하면 도는 녹음은 멈춤으로, 마무리는 실패나 완료로 끝냄 |
| K2 누르는 일 | 차이 — 승인, 답하기, 취소, 중지. 승인에 카드의 번호를 보내지 않음(승인은 한 번만 됨). 거절되거나 답을 잃으면 다시 읽음. `useAction` (`apps/web/src/chat/ResearchCard.tsx`) | 차이 — 같은 일과 부품. 승인에 카드의 번호를 보내지 않음(승인은 한 번만 됨) | 맞음 — 만들기(번호를 보냄), 취소. 거절에 지금 카드가 함께 오면(그사이 기본값이 바뀐 409) 그것을 보이고, 카드 없이 거절되거나 답을 잃으면 까닭을 말하고 다시 읽음. 답을 잃었다는 말은 상태와 번호가 누를 때와 같은 동안만 보임. 지워졌거나 볼 수 없다는 답이면 바로 닫힌 카드로 보임. `failed` (`apps/web/src/schedules/ScheduleCard.tsx`) | 맞음 — 반영, 거절, 되돌리기. 번호 대신 서버가 문서의 판을 견줌. 거절에 지금 카드가 함께 오면(409) 그것을 보이고, 서버가 없어졌다고 답하면(404) 바로 지웠다고 보임(서버 앞에서 온 404 화면은 답을 잃은 것). 그 밖의 거절이나 답을 잃었을 때는 까닭을 말하고 다시 읽음. 답을 잃었다는 말은 누른 제안의 상태가 누를 때와 같은 동안만 보임. `actedOn` (`apps/web/src/instructions/memory-card.ts`) | 맞음 — 승인(번호와, 그림이 있으면 화면에 보인 그림의 id를 보냄), 닫기(번호를 보냄). 그림이 보이기 전에는 승인할 수 없고 까닭을 말함. 거절에 지금 카드가 함께 오면(작업이 바뀜, 만료, 예산이나 자리가 모자람) 그것을 보이고, 카드 없이 거절되거나(키를 읽지 못함, 서버가 아직 준비되지 않음 등) 답을 잃으면 까닭을 말하고 다시 읽음. 답을 잃었다는 말은 상태와 번호가 누를 때와 같은 동안만 보임. 지워졌거나 볼 수 없다는 답이면 바로 닫힌 카드로 보임. `settle` (`apps/web/src/chat/VideoCard.tsx`) | 해당 없음 — 누르는 일이 없음 | 차이 — 회의 종료, 녹음 중단, 번역, 이름(대본의 판을 보냄), 회의록 다시 만들기(시도의 번호를 보냄). 녹음 중단과 번역이 거절되거나 답을 잃으면 까닭만 말하고 바로 다시 읽지 않음(바뀐 것은 실시간으로 옴). `takeAnswer` (`apps/web/src/meeting/Meeting.tsx`) |
| K3 다시 읽기 | 맞음 — `useJob` (`apps/web/src/chat/ResearchCard.tsx`) | 맞음 — 같은 부품. `useJob` (`apps/web/src/chat/DiscussionCard.tsx` `DiscussionCard`) | 차이 — `usePart`만 씀. 5초 안에 돌아오면 읽어 둔 것을 보임. `usePart` (`apps/web/src/schedules/ScheduleCard.tsx` `ScheduleCard`) | 차이 — `usePart`만 씀. 5초 안에 돌아오면 읽어 둔 것을 보임. `usePart` (`apps/web/src/instructions/MemoryCard.tsx` `MemoryCard`) | 차이 — 제 부품. 5초 안에 돌아오면 읽어 둔 것을 보임(도는 동안은 실시간). `useVideoJob` (`apps/web/src/chat/VideoCard.tsx`) | 차이 — 제 부품. 5초 안에 돌아오면 읽어 둔 것을 보임(도는 동안은 실시간). `useComposeJob` (`apps/web/src/chat/ComposeCard.tsx`) | 맞음 — 제 부품으로 같은 셋을 지킴: 돌아오면 실시간을 새로 열어 지금 상태를 받음, 끊기면 1·3·9·30초 사이를 두고 다시 이음, 늦게 온 답은 버림. `useMeetingFollow` (`apps/web/src/meeting/Meeting.tsx`) |
| T4 접근성 | 차이 — 카드에 이름이 없고, 바뀐 상태를 소리로 알리지 않음 | 차이 — 카드에 이름이 없고, 바뀐 상태를 소리로 알리지 않음 | 차이 — 이름은 있음. 시험이 없음 | 차이 — 이름은 있음. 시험이 없음 | 차이 — 이름은 있음. 시험이 없음 | 차이 — 이름은 있음. 시험이 없음 | 차이 — 이름은 있음(회의 녹음). 시험이 없음 |
| F8 지침 | 해당 없음 — 사용자가 단추로 시작 | 해당 없음 — 사용자가 단추로 시작 | 차이 — 도구 설명에 쓰지 않을 때, 한 답의 최대 개수, 거절됐을 때 할 말이 없음. `SCHEDULE_CREATE_TOOL` (`packages/mcp-tools/src/schedules.ts`) | 차이 — 도구 설명에 한 답의 최대 개수가 없음. `MEMORY_PROPOSE_TOOL` (`packages/mcp-tools/src/memory.ts`) | 차이 — 첫 장면 그림을 언제 쓰고 무엇은 쓰지 않는지(웹 그림, 실존 인물의 사진) 적음. 도구 설명에 한 답의 최대 개수가 없음(부탁한 것 하나에 한 번이라고만 함). 서버는 처음 값 1개에서 막음. `VIDEO_GENERATE_TOOL` (`packages/mcp-tools/src/media.ts`) | 차이 — 도구 설명에 한 답의 최대 개수가 없음(부탁한 영상 하나에 한 번이라고만 함). 서버는 처음 값 1개에서 막음. `COMPOSE_VIDEO_TOOL` (`packages/mcp-tools/src/media.ts`) | 해당 없음 — 사용자가 단추로 시작 |
| F9 시험 | 차이 — T3 없음. T6은 읽지 못할 진행 줄을 버리는 것만 보고 까닭을 보이는지는 보지 않음. T7은 답을 잃는 것을 보지 않음 | 차이 — T3 없음. T6은 승인 전에 고친 사람의 이름과 찾을 것의 줄만 봄(까닭을 보이고 승인을 막음). T7은 거절만 봄 | 차이 — T3, T4 없음. T6은 서버의 거절만 보고 화면의 까닭은 보지 않음. T8은 답을 기다리다 떠났다 돌아온 것을 봄(실시간 연결은 쓰지 않음) | 차이 — T3, T4 없음. T6은 서버의 거절만 보고 화면의 까닭은 보지 않음. T8은 답을 기다리다 떠났다 돌아온 것을 봄(실시간 연결은 쓰지 않음) | 차이 — T4 없음. T3은 그림이 있는 카드만 봄. T6은 그림을 불러오지 못한 화면의 까닭만 보고, 그 밖에는 서버의 거절만 봄 | 차이 — T3, T4 없음. T6은 서버의 거절만 보고 화면의 까닭은 보지 않음 | 차이 — T4 없음. T6은 적는 이름만 봄: 서버의 거절은 카드가 있는 회의에서, 화면의 까닭은 카드가 없는 전의 회의의 판에서만 봄(같은 부품). 고르는 값(소리, 장소, 언어)은 정해진 목록이라 보지 않음. T3은 저장된 꼴이 글 한 줄인 답인지만 보고, 앞 빌드의 스키마로 읽지는 않음. T7은 카드 안의 번역과 이름의 거절을 보지 않음 |
| F10 문서 | 맞음 — `docs/ops.md` 50, `docs/decisions/deep-research.md` | 맞음 — `docs/ops.md` 61, `docs/decisions/discussion.md` | 맞음 — `docs/ops.md` 28 | 맞음 — `docs/ops.md` 44.5 | 맞음 — `docs/ops.md` 51.8, `docs/decisions/media-generation.md` | 맞음 — `docs/ops.md` 51.9, `docs/decisions/media-generation.md` | 맞음 — `docs/ops.md` 53 |

'차이'는 그 카드를 다음에 손대는 이슈에서 옮긴다.

## 지도 항목 (#362)

| 필드 | 값 |
|---|---|
| F1 이름·상태 | `map` · 장소 목록과 지도 · #362 · 규약대로 |
| F2 메시지 형태 | (가) 기존 `table` 파트의 선택 필드 `map`(공급자 `naver_local_search`, 행 순서대로 `places:[{lat, lng, url}]` — 좌표가 없으면 `null`, 링크는 서버가 만든 Google 지도 주소), 값 내장(목록당 5곳 — 참조할 큰 값 없음, id 없음). 스키마 `packages/shared/src/chat.ts`의 `TablePart`, 꼴 `packages/shared/src/places.ts`의 `PlaceMap`. 행은 번호·이름·분류·주소, 표의 `source`·`asOf`는 '네이버 지역 검색'·조회 시각. 링크 글은 가릴 수 있는 본문 칸 |
| F3 값의 출처 | (가) 서버가 스킬 결과에서 검증한 값만(`placeListOf`): 좌표는 유한·한국 범위(위도 33–39, 경도 124–132)만, 글은 태그·문자 참조 정리·제어 문자 제거·길이(이름·분류 100자, 주소 200자), 가림 표시는 하나(`[숨김]`)로, 이름·주소가 모두 빈 장소는 뺌, 5곳까지. 쓸 장소(이름·주소가 있는 처음 다섯 곳)의 좌표 자리에 가림이 있으면 그 검색의 장소는 하나도 쓰지 않는다(#429 — 후보가 되지 않는다). 공급자의 `mapUrl`·`link`는 버리고 링크는 서버가 새로 만든다(`placeMapUrl` — 좌표가 있으면 좌표, 없으면 이름·주소의 처음 150자를 먼저 정하고 그 안에서 가림이 시작하면 링크 없음 — 그 뒤의 가림이나 좌표 링크는 그대로). 검색어는 스킬과 같은 규칙(공백 접기, 1–100자, 제어·서식 문자·`SAFE_TEXT` 밖 거부 — 어기면 `skill_bad_input`). 검색 결과는 후보로 실행별 메모리(`apps/server/src/places/lists.ts`)에만 두고 번호표(`<임의 글자 6개>-<1~5>`, 검색마다 새로, 그 답에서만)를 붙인다. 모델이 같은 도구의 `show`로 번호표를 보내면(#429) 서버가 자기 기록에서 그 곳들을 꺼내 목록 하나를 만들어 답에 한 번 붙이고, 실행이 끝나면 모두 지운다. 모델이 이름·주소·좌표·링크를 줄 칸은 없다. 모델에게는 번호표·이름·분류·주소만 간다 |
| F4 그리는 곳 | 앱: 목록(React, `apps/web/src/chat/places/PlaceList.tsx`) + 지도 프레임(격리, `GET /map-frame` — `apps/server/src/map-frame.ts`, 그 안에서 네이버 지도 스크립트). 서버 그리기 없음(아티팩트에 들어가지 않음) |
| F5 표면별 표시 | S1 목록 + 지도. 키 없음 → 목록만(안내 없음). 스크립트 실패·인증 실패·지도 자리가 처음 보인 뒤 10초 안에 그려지지 않음 → 지도 자리에 안내 한 줄('지도를 불러오지 못했어요. 목록의 링크로 열 수 있어요.') + 목록, 프레임을 내리고 늦은 성공은 무시. 좌표 있는 장소 0곳 → 지도 없이 목록. 고른 곳이 없음(검색만 함, 0건, 실패, 좌표가 가려진 검색) → 목록·지도 없이 답 글만(#429). 고른 목록의 좌표에 알려진 비밀이 걸림(고르기 전이든 답을 저장한 뒤든 등록된 값) → 목록 자리에 '[숨김]' 한 줄(저장·스트림·다시 읽기·다시 재생 같음). #429 전에 저장된 답은 목록이 둘 이상이어도, '[숨김]' 줄이 있어도 저장된 그대로. S2 S1과 같다(청소년 열람자도). S3 S1과 같다(id가 없어 그대로 복사). S4·S5·S6 해당 없음 — 메시지 파트라 아티팩트에 들어가지 않는다(아티팩트에 장소를 글로 쓰면 공개 링크 사전 검사가 경고 — B6). S7 목록 + 지도(높이 200px), 터치 기기는 '지도 움직이기'를 누른 뒤에만 끌기와 모든 확대(단추·두 손가락·두 번 탭), 그 전에는 대화 스크롤. S8 표(번호·이름·분류·주소)와 '출처·기준' 줄 — 지도·링크 없음 |
| F6 보안 경계 | **B1 예외**(합의): 지도 클라이언트 ID(`NCP_MAPS_CLIENT_ID`)는 브라우저에 보이는 키 — 프레임 HTML의 `data-sdk`에만(`registerMapFrame` (`apps/server/src/map-frame.ts`)), 알려진 비밀 등록부에는 넣지 않음(`registerConfigSecrets` (`apps/server/src/secrets/sources.ts`)), 로그·API 응답·메시지 0회(시험). 검색 키 둘은 서버 전용 — 스킬 프로세스 환경에만, 송신 승인이 `openapi.naver.com`의 두 헤더에서만(`MAP_PLACES_SKILL` (`packages/mcp-tools/src/skills.ts`), `skillSendGate` (`apps/server/src/mcp/service.ts`)). **B2 예외**(합의): 바깥 요청은 지도 프레임 안에서만, 이름 붙은 호스트로만 — 와일드카드 없음, 공급자 확인 전에는 넓히지 않음(`NAVER_MAP_HOSTS` (`apps/server/src/map-frame.ts`)), 목록이 처음 보일 때 한 번(`PlaceList` (`apps/web/src/chat/places/PlaceList.tsx`)). 앱 문서의 CSP는 그대로다. **B3** 해당 없음(서버가 바깥 자원을 받지 않음). **B4 예외**(계획 승인): 프레임의 `connect-src`는 지도 스크립트 호스트 하나, 글꼴 `'none'`(`mapFrameCsp` (`apps/server/src/map-frame.ts`)). 부트가 `RTC…` 생성자를 먼저 없애고 핀을 다시 검사(`BOOT` (`apps/server/src/map-frame.ts`)), DNS 미리 읽기·권한 끔(`HEADERS` (`apps/server/src/map-frame.ts`)), 앱은 상태 넷만 받음(`frameState` (`apps/web/src/chat/places/map-host.ts`)). **원칙 S7 예외**(계획 승인): 네이버 지도 스크립트는 버전 고정·무결성 확인 없음 — 고정 판이 생기면 고정(`NAVER_MAP_SCRIPT` (`apps/server/src/map-frame.ts`)). **B5**: 스킬 자신의 비밀은 `[redacted]`, 그다음 알려진 비밀은 `[숨김]` — 모든 스킬 결과의 한 순서(`maskSkillOutput` (`apps/server/src/mcp/service.ts`)). 화면의 가림 표시는 하나(`oneMask` (`packages/shared/src/places.ts`)), 좌표 자리에 가림이 있는 검색의 장소는 쓰지 않음(`placeListOf` (`packages/mcp-tools/src/skills.ts`)), 저장과 스트림이 같은 파트(`syncPlaceLists` (`apps/server/src/runtime/runs.ts`)), 답을 저장한 뒤 등록된 비밀도 목록이 실제로 쓰이는 모든 단위(저장된 메시지 배열, API의 네 보기, 다시 재생할 수 있는 갱신 이벤트)를 한 번에 보는 판정 하나로 읽기·재생·배경 재가림·재시작이 같은 파트, 완성된 답은 등록 시점과 무관(`judgePlaceLists` (`apps/server/src/conversations/place-lists.ts`), `replayableUpdates` (`apps/server/src/conversations/store.ts`)), 링크 글은 가릴 수 있는 칸(`PART_FREE` (`apps/server/src/secrets/serialized.ts`)). **B6**: 공개 링크 사전 검사가 주소·좌표·지도 링크를 경고(`checkVersion` (`apps/server/src/public-links/check.ts`), `countMapLinks` (`apps/server/src/public-links/check.ts`)) — 지도 링크는 공개 페이지가 가진 그대로(`readMarkdown` (`apps/server/src/public-links/markdown-links.ts`), `readHtml` (`apps/server/src/public-links/html-links.ts`), `readSvg` (`apps/server/src/public-links/svg-links.ts`)). **B7**: 화면의 링크는 서버가 만든 https Google 지도 꼴만, 가려진 글로는 만들지 않음(`placeMapUrl` (`packages/shared/src/places.ts`), `isPlaceMapUrl` (`packages/shared/src/places.ts`)) |
| F7 정책 | P1 청소년 켬(일반 스킬, 공유 열람 포함). P2 예약은 고른 경우만. P3 목록당 5곳, 한 답에 목록 1개·지도 1개 — 서버(고르기는 한 번만 받는다, `PLACE_LIMITS.perAnswer`). 검색은 한 답 6번(`PLACE_LIMITS.searches`, 스킬 호출 상한 `maxCallsPerRun`, 넘으면 `skill_quota`). P4 서버 스위치·사용자별 허용(스킬 이름 `map-places-skill`), 지도는 `NCP_MAPS_CLIENT_ID`가 있을 때만 |
| F8 모델 지침 | 도구 설명 하나(`MAP_PLACES_DESCRIPTION`)에 G2 네 가지 — 언제 쓰고(장소·가게·역) 쓰지 않나(경로·거리·이동 시간), 한 답에 검색 최대 6번, 목록·지도는 서버가 보이므로 좌표·링크를 다시 쓰지 않고 번호·이름으로 가리킴, 실패·0건이면 짧게 알림 — 에 고르기 안내 넷(#429: 검색 결과는 아직 보이지 않는 후보, 답을 쓰기 전에 추천할 곳을 한 번에 고름, 답에서 말할 순서로, 찾지 못한 추천은 지도에 없다고 씀)을 더한 것 — 과 결과의 안내 문구(후보 `PLACES_FOUND`, 고른 뒤 `PLACES_SHOWN`, 이미 고름 `PLACES_FIXED`, 좌표가 가려진 검색 `PLACES_HIDDEN`). 지침 파일·버전은 바꾸지 않았다 |
| F9 시험 | 레지스트리 `MAP_COMPONENT.tests`: T1 `e2e/places.spec.ts`(C1·C5, #429 C1), `apps/server/test/places-runs.test.ts`(C5·이전 빌드, #429 C1). T2 `places.test.ts`(거부·권한, 고르기 거절), `places-runs.test.ts`(가림), `e2e/places.spec.ts`(C4), `apps/web/test/map-frame.test.ts`. T3 `places-runs.test.ts`(#362 전과 #362 때의 빌드). T4 `apps/web/test/place-list.test.ts`, `e2e/places.spec.ts`(C3 — 키보드). T5 `e2e/places.spec.ts`(C8), `apps/server/test/map-frame.test.ts`, `public-links-location.test.ts`, `places.test.ts`. T6 `places.test.ts`, `places-runs.test.ts`, `map-frame.test.ts`, `e2e/places.spec.ts`(C9) |
| F10 문서 | `docs/ops.md` §58(지도), §15·§42·§49·§55, `docs/decisions/isolation.md` '지도 프레임 (#362)', `docs/skills.md` `map-places-skill`, PRD FR-3.2·FR-14.8·§7·NFR 보안, `docs/traceability.md` FR-3.2·FR-5.7·FR-14.8 |
| F11 외부 형식 대응(참고) | 없음 — #267에서 정함 |

## 금융 차트 항목 (#306, #402)

| 필드 | 값 |
|---|---|
| F1 이름·상태 | `finance-chart` · 금융 차트 · #306(답 안 차트), #402(지표·비교) · 규약대로 |
| F2 메시지 형태 | (가) 기존 `table` 파트의 선택 필드 `chart`(차트 아티팩트 id와 정확한 버전), 참조(M3). 그림의 값은 그 아티팩트의 `FinanceChartSpec`에만 있다. 지표는 이 구성 요소의 일부다: 이동평균·볼린저 밴드는 가격 칸에 겹치는 선(`overlays`), RSI·MACD는 아래 칸(`panes`), 비교 차트의 RSI는 칸 하나에 종목마다 선, MACD는 종목마다 칸. 스키마 `packages/shared/src/chat.ts`, `packages/shared/src/artifacts.ts` |
| F3 값의 출처 | (가) 서버가 금융 도구의 결과로 계산한 값만. 모델이 쓰는 `ChartSpec`은 지표 칸을 거절한다 |
| F4 그리는 곳 | 서버의 차트 페이지 하나(스크립트 없는 SVG와 CSS 전환). 앱은 그 페이지를 샌드박스 프레임으로 보인다 |
| F5 표면별 표시 | S1 차트, '표로 보기'로 표. 볼 수 없으면 안내 한 줄과 표. S2 S1과 같다(청소년 열람자도), 철회하면 안내. S3 사본의 표·차트 쌍, 쌍이 없으면 표만. S4·S5·S6 같은 서버 페이지. S7 '표로 보기'로 값을 읽고, 차트 위에서 끌면 대화가 움직인다. S8 표만. 모르는 지표가 든 차트는 안내 한 줄과 표 |
| F6 보안 경계 | 예외 없음. **B1** 금융 키는 서버에만 있고 공급자 요청의 정해진 자리 한 곳에만 들어간다(`carriesKnownSecret` (`apps/server/src/finance/service.ts`)). 도구 결과에서 지운 뒤에 차트를 만든다(`redactValue` (`apps/server/src/finance/service.ts` `run`)). **B2** 원본의 CSP가 바깥 자원과 연결을 막는다(`artifactCsp` (`apps/server/src/artifacts/serve.ts`)). **B3** 해당 없음(바깥 그림·글꼴·스크립트를 받아 쓰지 않는다. 공급자에게서 읽은 숫자로 서버가 그린다). **B4** 그림은 서버가 글을 이스케이프해 만든다(`chartPage` (`apps/server/src/artifacts/serve.ts`), `escapeHtml` (`apps/server/src/artifacts/serve.ts` `notes`)). 앱은 그 페이지를 자기 출처가 없는 샌드박스 프레임으로만 보인다(`ARTIFACT_SANDBOX` (`apps/web/src/artifacts/viewer.tsx`), `artifactRawPath` (`apps/web/src/chat/FinanceChart.tsx` `ChartFrame`)). **B5** 외부 전송: 공급자 요청에 알려진 비밀이 있으면 보내기 전에 거절한다(`carriesKnownSecret` (`apps/server/src/finance/service.ts` `run`)). 도구 결과: 알려진 비밀을 가린 값만 돌려준다(`scrubKnownDeep` (`apps/server/src/finance/service.ts` `run`)). 저장: 차트 아티팩트를 쓸 때 다시 가린다(`encodeScrubbed` (`apps/server/src/artifacts/store.ts`)). 읽기: 읽을 때마다 지금 아는 비밀을 가린다(`scrubStored` (`apps/server/src/artifacts/store.ts` `scrubVersion`), `scrubContent` (`apps/server/src/secrets/known.ts`)). **B6** 공개 링크로 나갈 수 있다 — 아티팩트의 사전 검사를 그대로 거친다(`checkVersion` (`apps/server/src/public-links/routes.ts` `check`)). 비밀이 있으면 링크를 만들지 않고(`public_link_secret` (`apps/server/src/public-links/routes.ts` `registerPublicLinkRoutes`)) 나머지는 경고한다. 서버가 저장한 차트와 표의 숫자는 좌표로 세지 않고 글은 센다(`isFinance`, #524). 이어서 만든 복사본의 숫자는 세어질 수 있다. **B7** 차트 페이지에 링크를 넣지 않는다 — 출처와 메모도 글로만 쓴다(`escapeHtml` (`apps/server/src/artifacts/serve.ts` `notes`)). 차트 옆 '크게 보기'는 앱 안의 주소다(`artifactLink` (`apps/web/src/chat/FinanceChart.tsx` `FinanceTable`)) |
| F7 정책 | P1 청소년 계정은 도구를 쓰는 것이 기본 숨김(금융 스킬 — 관리자가 이름으로 켬). 공유나 포크로 받은 차트를 보는 것은 막지 않는다. P2 예약은 고른 스킬일 때만. P3 한 답에 3개까지 — 지침(서버 상한 없음). P4 서버 스위치·사용자별 허용 `kr-stock-skill`·`us-stock-skill`(하나라도 켜져 있으면 도구가 보이고, 종목의 시장마다 다시 검사) |
| F8 모델 지침 | 지침 `apps/server/instructions/finance.md`(`finance@15`)의 차트 줄 여섯, 도구 설명 `FINANCE_CHART_TOOL`(`packages/mcp-tools/src/finance.ts`), 결과의 `shown` |
| F9 시험 | 레지스트리 `FINANCE_CHART_COMPONENT.tests` |
| F10 문서 | `docs/ops.md` §30.1, PRD FR-7.5, `docs/traceability.md` FR-7.5 |
| F11 외부 형식 대응(참고) | 없음 — #267에서 정함 |

## 시각 블록 항목 (#265, #412, #765)

| 필드 | 값 |
|---|---|
| F1 이름·상태 | `visual` · 시각 블록 · #265(차트와 카드), #412·#765(차트 종류 더하기) · 규약대로 |
| F2 메시지 형태 | (나) 글 파트 안 펜스 블록 다섯(`chart`, `stats`, `steps`, `compare`, `timeline`), 값 내장(JSON 객체 하나, 원본 20,000자까지). 스키마 `packages/shared/src/visual/spec.ts` 한 곳. 강조 상자 다섯(`[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`)도 이 구성 요소의 것이지만 펜스가 아니라 인용문 표식이다(`packages/shared/src/visual/callout.ts`) |
| F3 값의 출처 | (나) 모델이 쓴 값. 형식과 한도는 `parseVisualBlock`이 앱, 서버, 인용 검사에서 똑같이 정하고, 어긋나면 그리지 않는다. 숫자를 자료나 사용자가 준 값만 쓰라는 것은 지침이다. 폭포의 누계와 합계, 덤벨의 변화, 100% 누적 막대의 비중과 합계는 앱이 십진수로 정확히 계산한다 |
| F4 그리는 곳 | 앱(React SVG, `apps/web/src/chat/visual/VisualBlock.tsx`)과 서버(스크립트 없는 SVG·HTML, `apps/server/src/artifacts/visual.ts`)가 같은 배치(`layout.ts`)를 쓴다. 숫자 카드의 얇은 줄(#663)은 앱의 `visual.css`와 서버 문서의 `STAT_ROWS_STYLE`에 같은 규칙으로 있고, 발표 자료에는 넣지 않는다 |
| F5 표면별 표시 | S1 그림. 어긋나면 그 자리에 코드와 까닭 한 줄, 쓰는 중에는 자리 표시. S2·S3 S1과 같다(글이라 그대로 간다). S4 마크다운 아티팩트는 S1과 같고, 발표 자료는 만들 때의 그림이 HTML에 저장된다. S5·S6 서버의 그림(넓은 것과 좁은 것)과 접힌 표. 서버의 히트맵 칸에는 도움말이 없고 값은 표에 있다. S7 폭에 맞춰 다시 그리고, 값은 누르거나 '표로 보기'로 읽는다. S8 모르는 차트 종류면 코드와 까닭 |
| F6 보안 경계 | 예외 없음. **B1** 해당 없음(키를 쓰는 곳이 없다. 값은 모두 답변 글에 있다). **B2** 바깥 자원을 부르지 않고, 원본의 CSP도 막는다(`artifactCsp` (`apps/server/src/artifacts/serve.ts`)). **B3** 해당 없음(바깥 자원을 받지 않는다). **B4** 모델의 스크립트를 돌리지 않는다. JSON을 검사해 정해진 도형으로만 그리고 글은 이스케이프한다(`escapeXml` (`packages/shared/src/visual/render.ts`), `esc` (`apps/server/src/artifacts/visual.ts`)). **B5** 블록은 글 파트의 글이라 답변과 함께 가려진다(`PART_FREE` (`apps/server/src/secrets/serialized.ts`)). 아티팩트는 저장하고 읽을 때 가리고(`scrubStored` (`apps/server/src/artifacts/store.ts`)), 발표 자료는 그리기 전에 장의 글을 가린다(`pageOf` (`apps/server/src/artifacts/store.ts`)). **B6** 마크다운 아티팩트로 공개 링크에 나갈 수 있고, 사전 검사가 그려진 그림의 글까지 읽는다(`parseVisualBlock` (`apps/server/src/public-links/markdown-links.ts` `emitFence`), `checkVersion` (`apps/server/src/public-links/check.ts`)). **B7** 해당 없음(블록은 링크를 만들지 않는다. 주소도 글로만 보인다) |
| F7 정책 | P1 청소년 계정 켬. P2 예약 실행 켬. P3 한 답에 3개까지 — 지침(서버 상한 없음). P4 켜고 끄는 곳 없음(늘 켜짐). #412에서 바꾸지 않고 있던 그대로 적었다 |
| F8 모델 지침 | `apps/server/instructions/common.md`(`common@26`)의 '시각 요소' 절. 발표 자료의 규칙은 도구 설명 `ARTIFACT_CREATE_TOOL`(`packages/mcp-tools/src/artifacts.ts`) |
| F9 시험 | 레지스트리 `VISUAL_COMPONENT.tests` |
| F10 문서 | `docs/ops.md` §60, PRD FR-3.2, `docs/traceability.md` FR-3.2 |
| F11 외부 형식 대응(참고) | 없음 — #267에서 정함 |

**#412와 #765에서 더한 차트 종류.** 폭포, 히트맵, 덤벨(#412)과 100% 누적 막대(#765)가 들어 있다.

- 공통 선택 필드: `title`(100자), `source`(200자), `note`(300자), `unit`(20자), `xLabel`·`yLabel`(40자. `xLabel`은 항목이나 히트맵 열의 이름, `yLabel`은 값이나 히트맵 행의 이름). 항목과 계열의 이름은 1~40자다. 표에 없는 필드가 있으면 거절한다.
- 네 종류 모두 단위를 `단위: …`로 자기 줄에 온전히 적는다. 자리가 모자라면 이름만 줄인다. 숫자는 줄이거나 반올림하지 않는다. 히트맵, 덤벨, 100% 누적 막대의 제목·출처·설명은 필요한 만큼 줄을 바꿔 끝까지 보인다.

| `type` | `labels` | `series` | 빈 값(`null`) | 더하는 필드 |
|---|---|---|---|---|
| `waterfall` 폭포 | 2~20개. 첫 항목이 처음 값이고 나머지가 증감이다. 앱이 만드는 합계는 세지 않는다 | 1개 | 거절 | `totalLabel`(1~40자, 없으면 "합계") |
| `heatmap` 히트맵 | 열 1~31개 | 행 1~24개 | 빈 칸. 모든 칸이 비었을 때만 거절 | 없음 |
| `dumbbell` 덤벨 | 1~60개 | 2개. 앞의 것이 전, 뒤의 것이 후 | 그 점만 없음. 한 계열이 모두 비면 거절 | 없음 |
| `stacked100` 100% 누적 막대 | 1~30개 | 2~8개. 자료의 값 그대로(비중이 아니다). 음수는 거절 | 그 줄에 막대와 합계 없이 "빈 값 있음". 한 계열이 모두 비거나, 비중을 낼 줄이 하나도 없으면(빈 값, 합계 0) 거절 | 없음 |

## 답변 그림 항목 (#307, #328, #332)

| 필드 | 값 |
|---|---|
| F1 이름·상태 | `picture` · 답변 그림 · #307(답변 안 출처 이미지), #328(거절한 턴에만 없음), #332(비율과 크기) · 규약대로 |
| F2 메시지 형태 | (가) 기존 `file_ref` 파트의 선택 필드 `figure`(번호, 캡션, 출처 페이지와 사이트, 크기, 보류 표시), 참조(서버가 저장한 대화 파일의 id). 글에서는 혼자 한 문단인 `[그림 N]`이 그 번호의 자리이고, 자리가 없으면 답 아래에 나온다. 스키마 `packages/shared/src/chat.ts`의 `FileRefPart`, 꼴 `packages/shared/src/web-images.ts`의 `FileFigure` |
| F3 값의 출처 | (가) 그림, 크기, 출처 주소는 서버의 기록이다. 모델은 이번 답에서 받은 핸들(`w1` 같은 것)만 고르고 그림의 주소는 보지 못한다. **캡션은 모델이 쓴 글**이다(120자까지) |
| F4 그리는 곳 | 앱(React, `apps/web/src/chat/WebFigure.tsx`)만. 서버의 사본을 같은 출처에서 불러온다. 서버 그리기 없음(아티팩트에 들어가지 않음) |
| F5 표면별 표시 | S1 그림, 캡션, 출처 링크, '내려받기'. 쓰는 중에는 자리 표시, 파일을 불러오지 못하면 같은 상자에 캡션. 넣지 못한 그림은 파트가 없어 상자가 생기지 않는다. 사용자가 그림을 원했을 때만 답이 짧게 말한다(지침). 답에 그 번호의 그림이 없는 `[그림 N]`은 쓰는 중에만 자리 표시이고, 다 쓴 뒤에는 글자 그대로 남는다. S2 S1과 같다. 청소년 열람자는 캡션과 출처, 안내 한 줄만. S3 사본의 그림. 청소년이 이어 쓰면 파일을 복사하지 않아 캡션과 출처만. 청소년 계정은 자기 대화에서도 같다. S4·S5·S6 해당 없음 — 메시지 파트라 아티팩트에 들어가지 않는다. S7 답 칸의 너비에 맞춘다(비율은 1:4~4:1, 넘는 부분만 잘림). S8 파일로 보이고 글에는 `[그림 N]`이 글자로 남는다 |
| F6 보안 경계 | 예외 없음. **B1** 알려진 비밀이 든 그림 주소나 페이지 주소는 후보로 받지 않는다(`carriesSecret` (`apps/server/src/web/images.ts` `validate`)). **B2** 화면은 서버의 사본만 부르고(`files.url` (`apps/web/src/chat/WebFigure.tsx` `WebFigure.src`)) 앱의 CSP도 바깥 그림을 막는다(`APP_CSP` (`apps/server/src/app.ts`)). 출처 링크는 사용자가 눌러야 열린다. **B3** 서버가 공개 주소만 받아 온다(`checkUrl` (`apps/server/src/web/images.ts` `checked`), `fetchImage` (`apps/server/src/web/service.ts`)). 바이트를 검사하고(`checkSource` (`apps/server/src/web/images.ts` `source`)) 샌드박스에서 새로 만든 사본만 저장한다(`reencode` (`apps/server/src/web/images.ts` `fetchAndStore`)). **B4** 해당 없음(모델이나 바깥의 스크립트를 돌리지 않는다. 그림은 새로 만든 PNG나 JPEG이고 캡션은 글로 그린다). **B5** 외부 전송: 받아 오기 직전에 주소를 다시 본다(`carriesSecret` (`apps/server/src/web/images.ts` `fetchAndStore`)). 저장: 캡션, 사이트, 페이지 주소를 가려 쓴다(`scrubKnown` (`apps/server/src/web/images.ts` `insert`)). 저장된 답에서도 캡션, 사이트, 주소는 가릴 수 있는 칸이다(`PART_FREE` (`apps/server/src/secrets/serialized.ts`)). 읽기: 파트를 만들 때(`figureOf` (`apps/server/src/web/images.ts`))와 답을 읽어 줄 때(`scrubParts` (`apps/server/src/conversations/store.ts` `served`)) 지금 아는 비밀을 가리고, JSON과 글 응답은 보내기 전에 한 번 더 가린다(`registerResponseScrub` (`apps/server/src/app.ts` `buildApp`)). 스트림은 이 단계를 지나지 않는다. 실시간 이벤트(SSE)는 한 건씩 내보내는 자리에서 따로 가리고(`scrubForJson` (`apps/server/src/sse.ts` `checked`)), 그림 파일은 글이 아니라 B3의 사본을 그대로 보낸다. 화면은 받은 캡션을 글 그대로 보이므로 응답에서 가려지면 화면에서도 가려진다(`figcaption` (`apps/web/src/chat/WebFigure.tsx` `WebFigure`)). **B6** 공개 링크에는 나가지 않는다(아티팩트에 들어가지 않는다). 공유에서는 볼 수 없는 사람에게 그림을 뺀다(`projectPart` (`apps/server/src/shares/views.ts`), `withheldFigure` (`apps/server/src/shares/views.ts`)). **B7** 출처 링크는 서버가 검사한 페이지 주소이고(`checkUrl` (`apps/server/src/web/images.ts` `page`)) 화면은 http(s)만 링크로 만든다(`pageHref` (`apps/web/src/chat/WebFigure.tsx`)) |
| F7 정책 | P1 청소년 계정 끔(그림을 넣지도 보지도 못한다). P2 예약 실행 끔. P3 한 답에 3장까지 — 서버(`WEB_IMAGE_LIMITS.perAnswer`, 넷째는 `web_image_limit`). P4 켜고 끄는 스위치 없음. 그림 해독기의 확인이 끝났고 그 차례의 사용자 메시지가 그림을 거절하지 않았을 때만 쓸 수 있다(서버의 판정 `denial`) |
| F8 모델 지침 | 지침 `apps/server/instructions/pictures.md`(`pictures@2`), 도구 설명 `WEB_IMAGE_ATTACH_TOOL`과 이미지 검색의 설명이 함께 쓰는 상수 `WEB_IMAGE_WHEN`(언제 넣나), `WEB_IMAGE_MISSED`(넣지 못했을 때 할 말) |
| F9 시험 | 레지스트리 `PICTURE_COMPONENT.tests`. 캡션의 가림은 저장과 응답에서 본다. 화면이 캡션을 글 그대로 보이는 것은 `web-figure.test.ts`가 따로 본다 |
| F10 문서 | `docs/ops.md` §17.4, `docs/decisions/isolation.md` '답변 안 출처 이미지 (#307)', PRD FR-3.2, `docs/traceability.md` FR-3.2 |
| F11 외부 형식 대응(참고) | 없음 — #267에서 정함 |

## 다이어그램 항목 (#182, #200, #183)

| 필드 | 값 |
|---|---|
| F1 이름·상태 | `mermaid` · 다이어그램 · #182(답변과 문서 화면), #200(색과 모양), #183(PDF) · 규약대로 |
| F2 메시지 형태 | (나) 글 파트 안 펜스 블록 하나(`mermaid`), 값 내장(코드, 원본 20,000자까지). 스키마에 더한 것은 없다 |
| F3 값의 출처 | (나) 모델이 쓴 코드. 설정 머리말과 지시문은 그리기 전에 지우고, 원본의 길이, 그림의 크기, 그리는 시간에 한도가 있다. 어긋나면 그리지 않는다 |
| F4 그리는 곳 | 앱의 격리 프레임(`GET /mermaid-frame`)에서 그려 이미지 하나로 보인다. PDF는 서버가 같은 묶음을 내보내기 브라우저의 격리된 탭에서 돌려 그린다. 원본 페이지와 공개 링크의 화면에는 그리지 않는다 |
| F5 표면별 표시 | S1 그림(원본 보기, 크게 보기, SVG·PNG 저장). 쓰는 중에는 코드. 문법 오류, 너무 긴 원본, 너무 큰 그림, 시간 초과, 도구를 불러오지 못함은 코드와 까닭 한 줄이고, 문법 오류에는 대화에서 '다이어그램 고치기'가 있다. S2·S3 S1과 같다(글이라 그대로 간다. 공유 화면에는 고치기 단추가 없다). S4 마크다운 아티팩트는 S1과 같고 고치기 단추가 없다. S5 대체 표현: 코드. S6 PDF는 그림(공개 링크에서 받아도 같다). 그리지 못한 블록과 한도를 넘긴 뒤의 블록은 코드. S7 폭에 맞춰 줄이고 '크게 보기'로 읽는다. S8 코드 |
| F6 보안 경계 | 예외 없음. **B1** 해당 없음(키를 쓰는 곳이 없다. 값은 모두 답변 글에 있다). **B2** 그리는 프레임의 정책이 바깥 자원과 연결을 막고(`MERMAID_FRAME_CSP` (`apps/server/src/mermaid-frame.ts`)) 그리는 묶음은 앱이 우리 출처에서 받아 넣는다(`FRAME_BUNDLE_URL` (`apps/web/src/chat/mermaid.ts` `res`)). PDF의 그리는 탭은 문서 하나 말고는 모든 요청을 막는다(`DRAW_CSP` (`apps/server/src/artifacts/diagrams.ts`), `Fetch.failRequest` (`apps/server/src/artifacts/diagrams.ts` `draw`)). **B3** 해당 없음(바깥 자원을 받지 않는다). **B4** 모델의 코드는 자기 출처가 없는 샌드박스 프레임에서만 읽고(`iframeEnv` (`apps/web/src/chat/mermaid.ts`)) 설정은 먼저 지운다(`prepareSource` (`apps/web/src/chat/mermaid-config.ts`), `strict` (`apps/web/src/chat/mermaid-config.ts` `mermaidConfig.securityLevel`)). 앱 문서에는 이미지 하나만 들어온다(`DiagramImage` (`apps/web/src/chat/MermaidBlock.tsx`)). **B5** 블록은 글 파트의 글이라 답변과 함께 가려진다(`PART_FREE` (`apps/server/src/secrets/serialized.ts`)). 아티팩트는 저장하고 읽을 때 가리고(`scrubStored` (`apps/server/src/artifacts/store.ts`)), PDF는 그림의 글자에 알려진 비밀이 보이면 그 블록을 코드로 둔다(`o.known.in` (`apps/server/src/artifacts/diagrams.ts` `draw`)). **B6** 마크다운 아티팩트로 공개 링크에 나갈 수 있고, 사전 검사가 코드의 글까지 읽는다(`checkVersion` (`apps/server/src/public-links/check.ts`)). 비밀이 있으면 링크를 만들지 않는다(`public_link_secret` (`apps/server/src/public-links/routes.ts` `registerPublicLinkRoutes`)). **B7** 해당 없음(그림은 이미지라 안에 적힌 링크를 누를 수 없다) |
| F7 정책 | P1 청소년 계정 켬. P2 예약 실행 켬. P3 정한 개수 없음(레지스트리에서 `null`). 지침은 그림 하나의 크기(노드 15개 이하)만 말하고, 시각 블록의 3개에도 넣지 않는다. P4 켜고 끄는 곳 없음(늘 켜짐). 있던 그대로 적었다 |
| F8 모델 지침 | `apps/server/instructions/common.md`(`common@26`)의 '다이어그램' 절 |
| F9 시험 | 레지스트리 `MERMAID_COMPONENT.tests` |
| F10 문서 | `docs/ops.md` §47(다이어그램)·§18.4(PDF), `docs/decisions/isolation.md` 'mermaid 다이어그램 (#182)', PRD FR-3.2, `docs/traceability.md` FR-3.2 |
| F11 외부 형식 대응(참고) | 없음 — #267에서 정함 |

## 변경 기록
- 2026-12-18 규약 v1 확정(#367 명세 v1, 명확화 Q1~Q3).
- 2026-12-19 #362가 이 문서를 처음 더했다. 확정본의 '지도 항목 (#362, 골격)'은 위 '지도 항목'으로 채웠다(F1 상태 '예정' → '규약대로').
- #362 뒤 달라진 사실 — 본문은 확정본 그대로 두고 여기 적는다.
  - B6의 '지금 검사'에 주소·좌표·지도 링크 경고가 더해졌다(`checkVersion`, `apps/server/src/public-links/check.ts`). 본문의 '주소·좌표 없음'은 확정 당시의 사실이다.
  - #383이 공통 지침을 `common@14`로, #386이 `common@15`로 올렸다 — 바뀐 곳은 '출처'·'아티팩트' 절뿐이라, 위 F8과 기존 넷의 '다이어그램'·'시각 요소' 절은 확정 당시 그대로다(시험이 절의 고정값과 판을 대조).
  - #402가 금융 지침을 `finance@9`로 올렸다 — 금융 차트(`finance_chart`)의 기간·추세 줄에 '한 답에 3개까지'를 더하고, RSI 줄과 아직 그릴 수 없는 지표 줄을 새로 넣었다. '다시 그리지 않음' 줄은 그대로다. 금융 차트의 저장 형식은 서버 전용 `FinanceChartSpec`(= `ChartSpec` + `panes`)이 됐고 모델이 쓰는 `ChartSpec`은 그대로다.
  - #402의 두 번째 PR이 금융 지침을 `finance@10`으로 올렸다 — 이동평균과 봉 차트의 지표, 앞 차트에 더하는 규칙. `FinanceChartSpec`에 가격 칸에 겹치는 선(`overlays`)이 더해졌다.
  - #402의 세 번째 PR이 `finance@12`(MACD)로, 네 번째 PR이 `finance@13`(볼린저 밴드)으로 올렸다. `FinanceChartSpec`에는 칸 종류 `macd`와, 겹친 선 하나에 붙는 선택 필드 `band`(띠의 위·아래 값)가 더해졌다. 모델이 쓰는 `ChartSpec`은 그대로다.
  - #402의 다섯 번째 PR이 `finance@14`로 올렸다 — 여러 종목 비교 차트에 RSI(칸 하나에 종목마다 선 하나), "보조 지표"·"지표 모두"는 그 차트에 그릴 수 있는 전부. 저장 형식은 그대로다.
  - #402의 여섯 번째 PR이 `macd` 칸에 선택 필드 `symbol`을 더하고 칸 상한을 여섯으로 올렸다(읽기만). 일곱 번째 PR이 그 형식으로 비교 차트에 종목마다 MACD 칸을 저장하고 `finance@15`로 올렸다. 모델이 쓰는 `ChartSpec`은 그대로다.
  - 본문의 근거 줄 번호는 `726d6ef` 기준이다. 지도 항목의 근거는 이 문서를 고친 커밋의 코드 기준이고, 시험이 그 줄에 적은 이름이 있는지 확인한다.
- 2026-12-25 #429 — 한 답에 장소 목록 1개·지도 1개, 답이 추천한 곳만(사용자 결정).
  - 검색 결과를 답에 바로 붙이지 않고 후보로만 둔다. 같은 도구의 `show`로 고른 곳만 목록과 지도가 된다(F3·F5·F7·F8·F9). 저장 형식과 화면은 그대로다.
  - 좌표가 가려진 검색이 남기던 '[숨김]' 줄은 없어졌다(따로 승인). 고른 목록에 비밀이 걸릴 때의 '[숨김]' 줄은 그대로다.
  - 지도의 핀이 둘 이상이면 네 방향에 48px 여백을 두고 맞춘다(가장자리 핀이 잘리던 문제).
- 2026-12-26 #402 조각 7 — 금융 차트를 레지스트리에 올렸다('금융 차트 항목'). 차이 표의 '차이' 두 칸이 없어졌다: P3은 '한 답에 3개까지'(지침), F9는 T1~T6의 시험. 차이 표는 확정본이라 그대로 둔다. 레지스트리의 `switchName`은 스위치가 둘인 구성 요소가 있어 `switchNames`가 됐다. 동작은 바뀌지 않았다.
- 2026-12-27 #412 — 시각 블록을 레지스트리에 올리고('시각 블록 항목') 차트에 폭포를 더했다(사용자 결정: 폭포, 히트맵, 덤벨을 하나씩).
  - 차이 표의 F3·P1·P2·P3·F9·F10은 지금 동작을 그대로 적어 채웠다. 청소년 계정과 예약 실행은 켬, 한 답에 3개는 지침뿐이다. 차이 표는 확정본이라 그대로 둔다.
  - 레지스트리의 펜스 블록 형태는 언어 하나(`lang`) 대신 목록(`langs`)을 갖는다. 한 구성 요소가 다섯 언어를 쓰기 때문이다.
  - 공통 지침을 `common@19`로 올렸다(폭포의 쓰임, 한도, `null` 예외, 예 하나). 앞의 아홉 종류는 그림, 표, CSV가 그대로다(고정값 시험).
- 2026-12-27 #412 — 차트에 히트맵을 더했다(폭포에 이은 두 번째 종류). 이름, 필드, 한도는 위 표에 적어 둔 그대로다.
  - 색은 가장 진해도 60%여서 칸 위의 글자가 밝은 화면과 어두운 화면에서 모두 4.5:1 이상으로 읽힌다(모든 진하기를 시험이 잰다).
  - 행의 이름과 열의 이름은 한 줄에 `세로: … · 가로: …`로 적는다. 하나만 있어도 어느 쪽인지 알 수 있게 한다.
  - 서버가 만드는 그림에는 칸마다의 도움말을 넣지 않는다. 24행 31열이면 도움말만으로 HTML이 두 배가 넘게 커지고, 값은 바로 아래 표에 있다.
  - 공통 지침을 `common@20`으로 올렸다(히트맵의 쓰임, 한도, 빈 칸, 예 하나). 앞의 열 종류는 그림, 표, CSV가 그대로다(고정값 시험).
- 2026-12-28 #608 — 답변 그림과 다이어그램을 레지스트리에 올리고('답변 그림 항목', '다이어그램 항목'), 새 파트나 필드가 목록에 없으면 시험이 실패하게 했다. 기존 넷이 모두 들어왔다. 동작, 저장 형식, 지침은 그대로다.
  - 차이 표의 답변 그림 F9·F10과 다이어그램 F4·S5·S6·P1·P2·P3·F9는 지금 동작을 그대로 적어 채웠다. PDF의 그림은 #183에서 이미 들어왔고, 원본 페이지와 공개 링크의 화면은 코드가 대체 표현이다. 차이 표는 확정본이라 그대로 둔다.
  - 레지스트리의 메시지 형태에 새 파트(규약 F2의 (다))를, 최대 개수에 `null`(정한 것 없음)을 더했다.
  - 카드와 글 표식을 넣는 자리를 정해 목록에 없는 이름을 막는 것은 #608의 다음 PR이다.
- 2026-12-29 #412 — 차트에 덤벨을 더했다(세 번째이자 마지막 종류). 이름, 필드, 한도는 위 표에 적어 둔 그대로다.
  - 폭포와 같은 줄 차트의 틀(`rowsChart`)을 쓴다. 값 축은 늘 0을 포함하므로 값이 서로 가깝다는 까닭으로 거절되지 않는다.
  - 두 점이 3px 안으로 겹치면 전의 점을 테두리로 그려 둘 다 보인다. 한쪽이 `null`이면 점 하나만 있고 변화는 비운다(0으로 적지 않는다).
  - 계열 이름은 모델이 쓴 글이라 범례에서도 넓은 글꼴의 자리로 잰다.
  - 보고서형 발표 자료의 어두운 화면에서 진한 히트맵 칸의 숫자가 3.93:1이던 것을 고쳤다. 스타일 파일의 색은 그대로 두고, 원 차트의 조각 위 숫자처럼 칸의 색에서 숫자의 색을 정한다.
  - 공통 지침을 `common@21`로 올렸다(덤벨의 쓰임, 한도, `null`, 예 하나). 앞의 열한 종류는 그림, 표, CSV가 그대로다(고정값 시험).
- 2026-12-29 #608 — 카드, 글 표식, 블록을 목록에 있는 이름으로만 넣게 했다('넣는 자리'. 사용자 결정: 자리를 정하고, 자리 밖은 원칙과 리뷰로 본다).
  - 앱과 서버의 배열과 갈래를 이름을 붙여 넣는 자리 다섯으로 옮겼다. 이름은 객체의 열쇠가 아니라 함수의 인자로 받는다(열쇠로 받으면 조건에 따라 이름이 타입에서 사라져 목록에 없는 것이 지나갔다). 목록은 읽기 전용이라 만든 뒤에 끼워 넣지 못한다(사용자 결정: 목록을 잠그기). 순서와 조건은 그대로이고, 시험 자료의 HTML이 앞뒤로 바이트까지 같다(그릴 때마다 바뀌는 id는 빼고 견줌).
  - 구성 요소가 아닌 카드 넷과 글 단계 일곱을 까닭과 함께 `CARDS_AND_MARKS`에 적었다. 저장 형식과 지침은 그대로다.
- 2027-01-01 #657 — 공통 지침을 `common@22`로 올렸다. 사용자가 형식을 말하지 않은 일반 답변에 차트를 넣는 기준 세 줄을 '시각 요소' 절에 더했다(사용자 결정: 한눈에 보일 때 넣기, 애매하면 글로).
  - 숫자·금융·인용·개수 규칙, 이번에 말한 형식, 저장해 둔 형식 선호가 이 차례로 먼저다. 있던 줄, 저장 형식, 화면은 그대로다(세 줄을 뺀 절이 `common@21`의 고정값과 같은지 시험이 본다).
  - 숫자 카드, 단계, 비교, 연혁, 강조 상자, 다이어그램, 답변 그림을 넣는 때는 바꾸지 않았다. 숫자 카드는 사용자가 답의 보기에서 글을 골라 뺐다. 실제 모델이 따르는지는 재지 않았고, 설치하고 두 주 뒤에 센다(`docs/ops.md` 14.5).
- 2027-01-01 #657 — 공통 지침을 `common@23`으로 올렸다. 일반 답변에 부탁이 없어도 다이어그램을 넣는 기준 두 줄을 '다이어그램' 절에 더했다(사용자 결정: 갈림길이 둘 이상인 판단, 앞 단계로 되돌아가는 흐름, 셋 이상이 얽힌 관계를 모두 그리되 세로로, 옆으로는 셋까지).
  - 사용자가 말한 형식과 단계·연혁의 있던 기준이 먼저이고, 세 경우는 답이 짧아도 그리며, 나머지는 있던 "글만으로 충분하면 그리지 않는다"를 따른다. 있던 줄, 저장 형식, 화면은 그대로다(더한 줄을 뺀 두 절이 `common@21`의 고정값과 같은지 시험이 본다).
  - 옆으로 셋까지는 지침일 뿐 앱이 막지 않는다. 실제 모델이 따르는지는 재지 않았고, 설치하고 두 주 뒤에 센다(`docs/ops.md` 14.5).
- 2027-01-01 #657 — 답변 그림의 지침을 `pictures@2`로 올리고 `WEB_IMAGE_WHEN`을 같은 뜻으로 고쳤다(사용자 결정: 부탁이 없을 때는 한 가지의 생김새가 답의 요점일 때만 한 장, 둘을 견주는 답에는 넣지 않기, 넣을 사진이 없으면 이미지 검색 한 번).
  - 거절, 부탁, 부탁이 없을 때의 차례로 정한다. 그림이 "설명을 분명히 도울 때" 넣는다는 한 줄만 바꿨고 나머지 줄, 저장 형식, 화면, 서버의 판정과 한도는 그대로다(그 줄을 되돌리면 `pictures@1`의 고정값과 같은지 시험이 본다).
  - 모델은 그림을 보지 못한 채 고르므로 덜 맞는 그림이 나올 수 있다. 실제 모델이 따르는지는 재지 않았고, 설치하고 두 주 뒤에 센다(`docs/ops.md` 14.5).
- 2027-01-01 #663 — 공통 지침을 `common@24`로 올렸다. 사용자가 형식을 말하지 않은 일반 답변에 숫자 카드를 넣는 기준 한 줄을 '시각 요소' 절의 차트 줄 아래에 더했다(사용자 결정: 준 글이나 파일의 정리를 부탁했고 요점인 수치가 3~4개일 때. 다섯 이상은 점 목록, 애매하면 글로).
  - 차트로 보일 값을 먼저 정해 빼고 센다. 먼저 지킬 것의 차례는 차트와 같다. 부탁한 카드와 문서·발표 자료의 카드는 있던 2~6개를 따른다. 첫 줄의 "차트"를 "차트·숫자 카드"로 바꾼 것 말고는 있던 줄, 저장 형식, 화면이 그대로다(더한 줄을 뺀 두 절이 `common@21`의 고정값과 같은지 시험이 본다).
  - 사용자가 견주어 본 것은 값이 넷과 다섯인 답이다. 셋인 답은 견준 적이 없다. 실제 모델이 따르는지는 재지 않았고, 설치하고 두 주 뒤에 센다(`docs/ops.md` 14.5).
- 2027-01-01 #690 — 다섯 항목의 F6 근거를 `파일:줄`에서 파일과 이름으로 바꿨다. 위 2026-12-18 기록의 '그 줄에 적은 이름'을 보던 시험은 이제 그 이름의 정의나 쓰는 자리를 본다. 가리키는 자리와 확정본은 그대로다.
- 2027-01-01 #668 — 답 아래의 '이어서 할 일' 단추는 답변 구성 요소로 올리지 않는다. 답에 저장하지 않고 공유, 내보내기, 다음 질문의 맥락에 들어가지 않는, 그 화면만의 것이기 때문이다(`docs/ops.md` 27.6).
- 2027-01-02 #725 — 상태가 바뀌거나 누르는 카드 여섯을 카탈로그에 올렸다('카드'). 규약 본문은 그대로 두고 규칙 넷(K1~K4)과 시험 두 줄(T7, T8)을 더했다.
  - 목록은 `ANSWER_CARDS`다. `CARDS_AND_MARKS`에서 카드 넷을 옮기고 남은 글 단계 일곱의 이름을 `TEXT_MARKS`로 바꿨다. 카드의 규약을 #267에서 정한다던 글은 이 절이 대신한다.
  - `research` 파트의 종류마다 카드를 정하는 자리(`JOB_CARDS`)를 더했고, 메시지 자체의 비워 둘 수 있는 필드도 목록과 견준다.
  - 카드의 모양과 동작, 저장 형식, 지침은 그대로다.
- 2027-01-02 #725 — 예약 확인, 기억 확인, 영상 만들기 카드에서 누른 일의 답을 읽지 못하면 지금 상태를 다시 읽어 보인다. 셋의 K2가 '맞음'이 됐고, T7에 답을 잃는 시험을, 예약 확인과 기억 확인의 T8에 답을 기다리다 떠났다 돌아오는 시험을 더했다. 지워진 카드는 누른 즉시 닫힌 것으로 보인다. 카드의 모양, 저장 형식, 지침은 그대로다.
- 2027-01-02 #724 — 회의 카드를 카탈로그에 더했다(일곱 번째). 메시지의 파트나 도구 결과가 아니라 메시지 하나가 카드인 첫 경우라, 항목의 메시지 형태에 `message`를 더했다. 규칙은 그대로다.
- 2027-01-02 #238 — 영상 만들기 카드에 첫 장면 그림이 생겼다. 그림은 글 옆에 작게 보이고, 그림이 보인 뒤에만 승인할 수 있으며 승인에 그 그림의 id를 함께 보낸다. T3에 그림을 모르는 화면의 승인을 거절하는 시험을, T1·T5·T6·T7에 그림이 있는 카드의 시험을 더했다. 규칙은 그대로다.
- 2027-01-02 #765 — 차트의 `combo`를 한 축으로도 그리게 하고 공통 지침을 `common@25`로 올렸다(사용자 결정: 막대와 선을 같은 눈금에, 파레토는 막대와 선을 모두 비율로).
  - 새 종류와 새 필드는 없다. 오른쪽 축을 쓰는 계열이 없으면 눈금이 하나이고, 그때 `unit2`와 `y2Label`은 거절한다. 두 축을 쓰는 콤보와 나머지 열한 종류는 그림, 표, CSV가 그대로다(덤벨을 뺀 열한 종류는 고정값 시험, 덤벨은 동작 시험. 덤벨의 고정값은 다음 차트를 더할 때 먼저 넣는다).
  - 지침은 콤보의 축을 적은 두 곳과 숫자의 출처를 고치고, 이름 여섯(파레토, 기울기, 히스토그램, 편차 막대, 계단과 목표선, 나비)을 어느 종류로 그리는지 한 줄을 더했다. 모델이 계산해도 되는 수는 파레토의 비율과 누적 비율뿐이다. 더한 줄을 빼고 고친 말을 되돌린 두 절이 `common@21`의 고정값과 같은지 시험이 본다(늘어난 글은 350자까지).
  - 오른쪽 눈금을 0에서 시작하게 바꾸지 않았다. 저장된 답의 그림이 달라지기 때문이다. 실제 모델이 따르는지는 재지 않았다.
- 2027-01-03 #765 — 차트에 100% 누적 막대(`stacked100`)를 더하고 공통 지침을 `common@26`으로 올렸다(사용자 결정: 100% 누적 막대, 불릿, 깔때기를 하나씩).
  - 모델은 값만 적고, 줄마다의 비중과 합계는 앱이 계산한다. 비중은 소수점 아래 한 자리까지 반올림해 보이고 더해서 100이 되게 고치지 않는다. 막대의 자리는 반올림하기 전의 누적 비중이 정한다.
  - 폭포, 덤벨과 같은 줄 차트의 틀을 쓴다. 누르는 자리만 이 종류에서 줄 전체(이름, 막대, 합계)로 넓혔다. 아주 작은 조각은 키워 그리지 않고, 무늬도 쓰지 않는다.
  - `stacked`에 선택 필드를 더하지 않고 종류를 따로 두었다. 지침에는 예를 넣지 않았다(JSON의 꼴이 `bar`와 같다). 늘어난 글은 260자까지다.
  - 앞의 열두 종류는 그림, 표, CSV가 그대로다. 덤벨의 고정값을 배치를 고치기 전에 잰 값으로 먼저 넣었다.
