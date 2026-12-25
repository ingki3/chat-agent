# 스킬 목록 (#21, PRD §7)

PRD §7의 스킬을 하나씩 살펴 실제 진입점, 입출력, 의존성, 비밀, 허용 인자를 적은 표다. 코드의 기준은 `packages/mcp-tools/src/skills.ts`(`SKILL_SPECS`·`SKILL_CATALOGUE`)다. 실행 방식은 `docs/decisions/isolation.md` "공통 MCP 스킬 실행기 (#21)"에 있다.

- 확인한 곳: `~/.agents/skills/<이름>`(대부분 `~/Dev/skills/<이름>`으로 가는 심볼릭 링크), `~/.claude/skills`. 2026-11-11에 읽기만 했다. 스킬 폴더는 고치지 않았고, 비밀 값은 옮기지 않았다.
- 도구 이름은 `skill_<스킬 이름>`이다(런타임에서는 `mcp__agentlee__skill_<이름>`). 금융 판정(`isFinanceTool`)과 같은 이름을 쓴다.
- **상태**
  - **구현**: 래퍼가 있다. `pnpm skills:install` 뒤 서버가 도구로 제공한다.
  - **예정**: 이 실행기로는 아직 못 돌린다. 이유와 담당 이슈를 적었다.
  - **문서형**: 라이브러리 사용 안내만 있고 실행할 프로그램이 없다. 프로세스로 띄우지 않고 우리 MCP 서버의 **서버 함수**로 만든다.
  - **금융 도구**(#30): 스킬 대신 그 스킬이 읽는 데이터 원천을 우리 MCP 서버의 금융 도구가 읽는다. 사용자별 허용은 스킬 이름으로 한다. 아래 "금융 도구 (#30)".

## 요약

| 스킬 | 금융 | 상태 | 진입점 | 의존성 | 비밀 | 네트워크 |
|---|---|---|---|---|---|---|
| `kr-stock-skill` | 예 | **구현** (네이버 종목·지수, Alpha Vantage 시세) | `scripts/kr_stock.py` | python 표준 라이브러리(래핑한 명령). FinanceDataReader·pykrx 명령은 venv 필요 | `ALPHAVANTAGE_API_KEY`(선택, `alpha-quote`만) | `m.stock.naver.com`, `www.alphavantage.co` |
| `us-stock-skill` | 예 | **금융 도구** #30 (`us_*` 9개) | (스킬 실행 안 함) `scripts/us_stock.py`가 읽는 Yahoo Finance를 서버 함수로 | 없음(스킬은 venv: yfinance) | 없음 | `fc.yahoo.com`, `query1.finance.yahoo.com` |
| `market-disclosure-monitor` | 예 | **금융 도구** #30 (`sec_8k`·`sec_form4`·`sec_13f`) | (스킬 실행 안 함) SEC EDGAR 제출 목록 API | 없음 | `SEC_USER_AGENT`(SEC 연락처) | `www.sec.gov`, `data.sec.gov` |
| `dart-investment-monitor` | 예 | **금융 도구** #30 (`dart_disclosures`) | (스킬 실행 안 함) OpenDART `list.json` | 없음 | `OPENDART_API_KEY` | `opendart.fss.or.kr` |
| `news-search-skill` | 아니오 | 예정 (#50에서 미룸) | `scripts/news_search.py` | 스킬 venv(google-genai, PyYAML) | `GEMINI_API_KEY` | Gemini API |
| `google-news-search-skill` | 아니오 | **구현** (#50: 결과를 출처로 등록, `web_search` 제공자) | `scripts/google_news_search.py` | python 표준 라이브러리 | 없음 | `news.google.com` |
| `search-google` (§7 밖, #171) | 아니오 | **구현** (#171: 결과를 출처로 등록, `web_search` 1순위 제공자 `google`) | `scripts/serper_search.py` | python 표준 라이브러리(urllib) | `SERPER_API_KEY`(`X-API-KEY` 헤더로만) | `google.serper.dev` |
| `map-places-skill` (#362 — PRD §7에 더함) | 아니오 | **구현** (#362: 답변의 장소 목록과 지도 — 서버가 결과를 다시 검사해 답에 붙임) | `scripts/map_places.py` | python 표준 라이브러리(urllib) | `NAVER_CLIENT_ID`·`NAVER_CLIENT_SECRET`(`X-Naver-Client-Id`·`X-Naver-Client-Secret` 헤더로만) | `openapi.naver.com` |
| `realtime-lookup-skill` | 아니오 | 예정 (#50에서 미룸 — 뉴스 경로는 `web_search`+`web_fetch`로 대체) | `realtime_lookup_skill.py` → `simpleclaw.skills.realtime_lookup` | 스킬 폴더 밖 패키지(`simpleclaw`, 설치 안 됨) | 확인 필요 | Google News RSS, 기사 원문, Naver Sports |
| `summarize` | 아니오 | 예정 (#50: URL은 `web_fetch`로 대체, 유튜브는 미룸) | Homebrew `summarize` CLI 0.10.0(node) | 외부 CLI, LLM 제공자 | `OPENAI_API_KEY`·`GEMINI_API_KEY` 등 중 하나, 선택 `FIRECRAWL_API_KEY` | URL·유튜브·LLM API |
| `pdf` | 아니오 | 문서형 #48·#49 | (안내 문서 + 보조 스크립트) | pypdf·pdfplumber 등 | 없음 | 없음 |
| `docx` | 아니오 | 문서형 #48·#49 | (안내 문서 + `scripts/office/*`) | python-docx, LibreOffice(`soffice`) | 없음 | 없음 |
| `xlsx` | 아니오 | 문서형 #48·#49 | (안내 문서 + `recalc.py`) | openpyxl, LibreOffice | 없음 | 없음 |
| `pptx` | 아니오 | 문서형 #48·#49 | (안내 문서 + `scripts/*`) | python-pptx, pptxgenjs, LibreOffice | 없음 | 없음 |
| `python-scratchpad` | 아니오 | **서버 도구** #47 (`python_run`) | (스킬 실행 안 함) 우리 `apps/server/scratchpad/runner.py` | 독립 실행형 CPython 3.12 + 고정 패키지 폴더(numpy·pandas, `pnpm python:install`) | 없음 | 없음(샌드박스가 막음) |
| `audio-transcription` | 아니오 | **서버 도구** #173 (`audio_transcribe`) | (스킬 실행 안 함) 우리 `apps/server/audio/transcribe.py` — 원본 `audio-transcription`·`nemotron-speaker-diarization` 절차와 조정값을 따름 | 독립 실행형 CPython 3.12 + 고정 패키지 폴더(mlx-audio) + 고정 모델(Whisper large-v3 turbo, Nemotron-3-Diarization), `pnpm audio:install`; ffmpeg | 선택 `OPENROUTER_API_KEY`(대체 전사만) | 없음(로컬). 대체를 켜면 `openrouter.ai`만 |
| `youtube-audio-download` (§7 밖, #191) | 아니오 (청소년 기본 꺼짐) | **서버 도구** #191 (`youtube_audio_fetch`) | (스킬 실행 안 함) 우리 `apps/server/youtube/fetch.py` — 원본 `scripts/download_audio.py`(Homebrew yt-dlp·ffmpeg)는 쓰지 않음 | 독립 실행형 CPython 3.12 + 고정 패키지 폴더(yt-dlp 2026.10.26, yt-dlp-ejs 0.8.0, deno 2.9.8 — `pnpm youtube:install`); ffmpeg(§46) | 없음(쿠키·로그인 안 씀) | egress 프록시로 `www.youtube.com`·`m.youtube.com`·`youtube.com`·`youtu.be`·`*.googlevideo.com`만 |
| HWP 추출기(신규) | 아니오 | #23 | 공통 MCP 서버의 파일 도구로 새로 만든다 | — | — | — |

v1 제외(PRD §7): `gmail-skill`, `google-calendar-skill`, `google-contacts-skill`, `google-docs-skill`, `agent-browser`, `computer-use`, `orca-cli`, `implementation-skill`. 정의가 없으므로 설치도, 사용자별 허용도 할 수 없다(`unknown_skill`).

## 구현한 스킬

### `google-news-search-skill` (일반)
- **진입점:** `scripts/google_news_search.py`(이 파일 하나만 서버 스킬 폴더로 복사).
- **입력**(도구 스키마, 정의에 없는 키는 거부):

  | 필드 | 형식 | 인자 |
  |---|---|---|
  | `query` | 1–200자, `SAFE_TEXT`(제어 문자, 셸 메타문자 세미콜론·파이프·앰퍼샌드·달러·백틱·꺾쇠·역슬래시 거부, `-`로 시작 불가) | `--query=<값>` |
  | `lookbackDays` | 정수 1–30 (기본 1) | `--lookback-days=<n>` |
  | `site` | 도메인 형식 | `--site=<값>` |
  | `locale` | `ko-KR` · `en-US` | `--locale=<값>` |
  | `sort` | `published` · `relevance` | `--sort=<값>` |
  | `maxResults` | 정수 1–20 (기본 10) | `--max-results=<n>` |

  항상 `--timeout=15 --format=json`을 붙인다. 원래 스크립트의 `--additional-query`·`--fallback-query`·`--exact`·`--hl/--gl/--ceid`·`--after/--before`는 열지 않았다.
- **출력:** `{ ok, query, url, sort, items: [{ rank, title, link, source, source_url, published_at, age_hours, query }], attempts, … }`. 모든 시도가 실패하면 종료 코드 1과 `{ ok: false, error, … }`(결과로 그대로 넘긴다).
- **네트워크:** `news.google.com:443`만(이 스킬 전용 송신 프록시).
- **확인:** 실제 스킬로 샌드박스 + 프록시 경유 실행 성공(`SKILLS_LIVE=1`, 2026-11-11).
- **출처(#50):** 성공한 결과의 `items`마다 `kind = "search"` 출처를 만들고 항목에 `sourceId`를 넣는다(링크·제목이 없는 항목은 `sourceId` 없음). 정의의 `searchHits`가 항목을 고른다.
- **`web_search` 제공자(#50):** `WEB_SEARCH_PROVIDERS`에 `google-news`가 있으면 `web_search`가 이 스킬을 `{ query, maxResults, lookbackDays: 30, sort: "relevance" }`로 부른다. 링크는 Google 중계 주소라 `web_fetch`로 원문이 열리지 않는다(실측 `web_no_text`). 그래서 기본 순서에서 DuckDuckGo 다음이다. `docs/decisions/isolation.md` "웹 검색·가져오기 (#50)".

### `search-google` (일반, #171)
PRD §7 목록에는 없고 관리자 요청으로 더했다(관리자 스킬 폴더 `~/Dev/skills/search-google`, `~/.claude/skills/search-google`은 그 폴더로 가는 심볼릭 링크 — 설치는 그 링크를 실제 경로로 바꿔 읽는다, `docs/ops.md` §15.2).
- **진입점:** `scripts/serper_search.py`(이 파일 하나만 복사. `SKILL.md`는 복사하지 않는다). python 표준 라이브러리(urllib)만 쓴다. Serper(`https://google.serper.dev/<search|news|videos|images>`)에 POST JSON, 키는 `X-API-KEY` 헤더. 링크에 `google.com/goto?url=`이 남아 있으면 `/resolve`(같은 호스트, 0 크레딧)로 한 번(필요하면 `retryAfter`만큼 기다려 한 번 더) 실제 주소로 바꾼다.
- **입력**(도구 스키마, 정의에 없는 키는 거부):

  | 필드 | 형식 | 인자 |
  |---|---|---|
  | `query` | 1–300자, `SAFE_TEXT` | `--q=<값>` |
  | `type` | `search`(웹, 기본) · `news` · `videos` · `images`(#307) | `--type=<값>` |
  | `gl` | 소문자 두 글자 국가 코드 (기본 `kr`) | `--gl=<값>` |
  | `hl` | 소문자 언어 코드 `xx` 또는 `xx-yy` (기본 `ko`) | `--hl=<값>` |
  | `tbs` | `h` · `d` · `w` · `m` · `y` (지난 1시간·일·주·월·년) | `--tbs=<값>` |
  | `page` | 정수 1–5 | `--page=<n>` |
  | `num` | 정수 1–10 (10 넘으면 크레딧이 더 든다) | `--num=<n>` |

  항상 `--raw`를 붙인다: 스크립트의 기본 출력은 읽기용 요약 **글**이라 JSON이 아니고, `--raw`가 Serper 응답 JSON(해결된 링크)을 그대로 낸다. `--no-resolve`는 열지 않았다(중계 링크가 남는다). 키 없음·HTTP 오류는 종료 코드 1 + `{error, body}`이고 결과로 넘기지 않는다(`skill_failed`).
- **출력:** Serper JSON — `search`는 `organic[]`(`title, link, snippet, position, date?`)과 `knowledgeGraph`·`peopleAlsoAsk`·`relatedSearches`(있을 때), `news`는 `news[]`(`title, link, snippet, date, source`), `videos`는 `videos[]`(`title, link, snippet, duration, source, channel, date`), `images`(#307)는 `images[]`(`title, imageUrl, imageWidth, imageHeight, thumbnailUrl, source, domain, link, position`). `searchParameters`·`credits`도 들어 있다.
- **이미지 결과(#307, `docs/ops.md` §17.4):** 모델에게 이미지 주소를 주지 않는다. 서버가 결과마다 실행기의 원문 판정과 페이지 링크 적격성을 먼저 본다. 통과한 결과만 페이지를 출처로 등록하고(서버 값: 주소, 제목·사이트는 그 호스트), 그림을 그 실행의 후보로 둔다. 모델에게는 `{ imageHandle, position, domain, imageWidth, imageHeight }`만 간다(제목·출처 이름·링크 없음). 그림은 `web_image_attach`로만 답에 들어간다. 원본 스크립트가 `--type=images`를 받아야 한다(받는 원본으로 갱신한 뒤 `pnpm skills:install search-google`).
- **출처:** `organic`·`news`·`videos`의 항목마다(`images`는 위처럼 서버가 따로 등록) `kind = "search"` 출처를 만들고 `sourceId`를 넣는다(최대 30개). **`/resolve` 뒤에도 Google 중계 주소(`google.com/goto?…`, `google.*/url?…`)로 남은 링크는 출처로 만들지 않는다**(`isGoogleRedirect`) — 어디로 가는지 확인되지 않은 주소다. 그 항목에는 `sourceId`가 없다. `date`는 `"5시간 전"` 같은 상대 표현일 수 있어, 날짜로 읽히는 것만 게시일로 저장한다.
- **비밀:** `SERPER_API_KEY` — `.env`에서, 이 스킬 프로세스 환경에만. 송신 승인(`docs/ops.md` §42)이 `google.serper.dev`의 `X-API-KEY` 헤더 한 줄에서만 허용한다. 없으면 `skill_unconfigured`이고 `web_search` 제공자 `google`도 생기지 않는다.
- **네트워크:** `google.serper.dev:443`만(이 스킬 전용 송신 프록시).
- **비용:** 검색 한 번 = 1 크레딧(`/resolve`는 무료). 한 실행(답변 하나)에서 도구·`web_search` 제공자를 합쳐 **5번까지**(`maxCallsPerRun`). 넘으면 도구는 `skill_quota`, 제공자는 건너뛴다. 시간 한도 60초(`/resolve`의 `retryAfter` 대기 포함). 한 호출의 송신은 많아야 9번(CONNECT·머리·본문 × 검색 1 + `/resolve` 2)이고, 송신 승인의 공용 한도 `SKILL_SENDS_MAX`(16) 안이다.
- **`web_search` 제공자 `google`:** 기본 순서의 맨 앞(`google,duckduckgo,google-news`). 스킬이 설치되고 키가 있을 때만 있고, 그 사용자가 이 스킬을 쓸 수 있을 때만(서버 스위치·사용자 목록·예약 선택) 부른다. 아니면 다음 제공자. `docs/ops.md` §17.1.
- **사용자별:** 다른 스킬과 같다. `"all"`이면 켜져 있고(금융 아님 — 청소년 계정도), 목록 방식 사용자는 목록에 `search-google`을 넣어야 한다(§15.4).
- **확인:** 시험은 목 서버와 합성 키만 쓴다(`apps/server/test/search-google.test.ts` — 이 Mac에 원본 스크립트가 있으면 그 사본을 목 서버로 돌린다). 실호출은 키를 넣은 뒤 `SKILLS_LIVE=1`(`docs/ops.md` §15.5).

### `map-places-skill` (일반, #362)
사용자 요청(2026-12-14 사용자 결정 — 앱 전용 스킬, 네이버 지역 검색)으로 #362가 PRD §7 표에 더했다. 답변의 장소 목록과 지도(`docs/ops.md` §58, 결정 기록 `docs/decisions/isolation.md` '지도 프레임 (#362)', 규약 항목 `docs/decisions/answer-components.md`).
- **진입점:** `scripts/map_places.py`(이 파일 하나만 복사). python 표준 라이브러리(urllib)만 쓴다. `GET https://openapi.naver.com/v1/search/local.json` 한 번, 두 키는 `X-Naver-Client-Id`·`X-Naver-Client-Secret` 헤더에만. 실패 응답의 본문은 읽지 않고 상태 숫자만 낸다. 명령은 `search` 하나.
- **입력**(도구 스키마, 정의에 없는 키는 거부):

  | 필드 | 형식 | 인자 |
  |---|---|---|
  | `query` | 검색할 때만(`show`와 함께 쓰지 않음). 공백을 접은 뒤 1–100자, 제어(Cc)·서식(Cf) 문자 거부 — 스킬 자신의 규칙과 같음(`placeQuery`) — 그리고 `SAFE_TEXT`(셸 문자·`-`로 시작 거부). 접기 전 길이의 상한은 따로 없다(MCP 요청 크기 한도 안). 도구 스키마는 아무 글이나 받고 이 규칙은 인자 빌더가 본다 — 어기면 스킬을 띄우기 전에 `skill_bad_input`(MCP의 인자 오류가 아님) | `--query=<값>` |
  | `count` | 정수 1–5 (기본 5) | `--count=<n>` |
  | `sort` | `relevance`(기본) · `reviews` | `--sort=<값>` |
  | `show` | 고르기(#429): 이 답의 검색이 준 번호표 1–5개, 보일 순서. 하나라도 이 답의 후보가 아니거나 `query`와 함께면 `skill_bad_input` | 없음 — 스킬을 띄우지 않고 서버가 답한다 |

  항상 `search`와 `--timeout=10`을 붙인다. 종료 코드 0(0건 포함)·1(실패 문서)을 결과로 읽는다.
- **출력:** JSON 한 문서 — 성공 `{ok:true, provider:"naver_local_search", query, sort, total, count, places[], warnings[]}`, 장소마다 `name`·`category`·`address`·`roadAddress`·`lat`·`lng`·`mapUrl`·`link`(좌표는 네이버 `mapx`·`mapy`(WGS84 × 10^7)를 도로 바꾼 것, 알아볼 수 없거나 한국 밖이면 `null`). 실패 `{ok:false, error, status?}`.
- **서버가 다시 검사한다(`placeListOf`):** 결과는 모든 스킬처럼 먼저 가려진다(자기 비밀 `[redacted]` → 서버가 아는 비밀 `[숨김]`, `maskSkillOutput`). 쓸 장소(이름·주소가 있는 처음 다섯 곳)의 좌표 자리에 가림이 있으면 그 검색의 장소는 하나도 쓰지 않는다(후보 없음, 모델에게 알림 — #429). 글의 가림 표시는 `[숨김]` 하나이고, 링크가 쓰는 글(좌표가 없으면 '이름 주소'의 처음 150자 — 먼저 정한다)에 가림이 있으면 링크를 만들지 않는다(그 뒤의 가림이나 좌표 링크는 그대로 — 가린 글이 들어가지 않는다). 좌표는 유한·한국 범위만, 글은 태그·문자 참조 정리·제어 문자 제거·길이(이름·분류 100자, 주소 200자), 이름·주소가 모두 빈 장소는 뺌, 5곳까지. 공급자의 `mapUrl`·`link`는 버리고 링크는 서버가 새로 만든다(Google 지도 `search?api=1` — 좌표, 없으면 이름·주소). 실패는 고정 코드로 실패가 된다: 401·403 `place_auth`, 429 `place_quota`, 5xx·시간 초과·연결 `place_unavailable`, 형식 `place_bad_response`, 키 없음 `skill_unconfigured`, 그 밖 `skill_failed`(로그 `skill.finished`·관리자 실패 목록). 0건은 서버가 만든 빈 결과.
- **모델에게 가는 것:** 검색은 `{count, places:[{id, name, category, address}], shown}` — `id`는 그 답에서만 쓰는 번호표이고, 좌표·링크 없음. 이 장소들은 아직 보이지 않는 후보다. 고르기는 `{count, places:[{n, id}], shown}` — 고른 곳의 목록 번호. 이미 고른 답이면 고르기는 처음 결과를, 검색은 `chosen`(처음 고른 `{n, id}`)과 '바꿀 수 없음'(`shown`)을 함께 준다. 목록·지도는 서버가 답에 붙이므로 모델은 번호·이름으로 가리킨다. 도구 설명(`MAP_PLACES_DESCRIPTION`)에 언제 쓰고(장소·가게·역) 쓰지 않나(경로·거리·이동 시간), 한 답에 검색 6번, 답을 쓰기 전에 추천할 곳을 한 번에 고름, 찾지 못한 추천은 지도에 없다고 씀, 좌표·링크를 다시 쓰지 않음, 실패하면 짧게 알림.
- **비밀:** `NAVER_CLIENT_ID`·`NAVER_CLIENT_SECRET` — `.env`에서, 이 스킬 프로세스 환경에만. 송신 승인(`docs/ops.md` §42)이 `openapi.naver.com`의 두 헤더 줄에서만 허용한다(한 호스트에 헤더 비밀 둘 — #364). 없으면 `skill_unconfigured`.
- **네트워크:** `openapi.naver.com:443`만(이 스킬 전용 송신 프록시).
- **비용·한도:** 한 실행(답변 하나)에서 검색 **6번까지**(`maxCallsPerRun`, 넘으면 `skill_quota` — 고르기는 세지 않음), 시간 한도 30초. 네이버 검색 API의 하루 한도는 공급자 콘솔에서 확인한다(스킬 문서 기준 25,000회).
- **사용자별:** 다른 일반 스킬과 같다. `"all"`이면 켜져 있고(금융 아님 — 청소년 계정도), 목록 방식 사용자는 목록에 `map-places-skill`을 넣어야 한다. 예약 실행은 그 예약이 고른 경우만.
- **확인:** 시험은 합성 결과만 쓴다(`apps/server/test/places.test.ts`·`places-runs.test.ts`, FakeRuntime의 `/places <장면>`·`/places-pick`·`/places-only` — `apps/server/src/runtime/fake-places.ts`). 실제 네이버를 부르는 시험은 없다.

### `kr-stock-skill` (금융)
- **진입점:** `scripts/kr_stock.py`(이 파일만 복사. 같은 폴더의 `config.json`에는 Alpha Vantage 키가 들어 있어 복사하지 않는다).
- **입력:** `command`(`stock` · `index` · `alpha-quote`), `code`(영숫자·점 1–12자). 명령과 맞지 않는 코드는 거부한다.

  | command | code | 인자 |
  |---|---|---|
  | `stock` | 6자리 숫자 | `naver-stock --code=<코드> --json` |
  | `index` | `KOSPI` · `KOSDAQ` | `naver-index --code=<코드> --json` |
  | `alpha-quote` | 대문자 티커 | `alpha-quote --symbol=<티커> --json` (키는 인자가 아니라 환경 변수로만) |

- **출력:** 네이버 스냅샷 `{ status: "available"|…, source: "Naver m.stock", code, name, market, value, delta, delta_pct, market_status, local_traded_at, delay_time_name, url, total_info, … }`. 조회 실패면 종료 코드 1과 `status`가 `available`이 아닌 JSON. Alpha Vantage는 `{ provider, symbol, raw }`.
- **비밀:** `ALPHAVANTAGE_API_KEY` — `alpha-quote` 호출의 프로세스에만 넣는다. 없으면 `skill_unconfigured`.
- **네트워크:** `m.stock.naver.com`, `www.alphavantage.co`(이 스킬 전용 프록시).
- **래핑하지 않은 명령:** `search`·`quote`·`daily`·`listing`·`fx`·`market-summary`. FinanceDataReader·pykrx가 필요하다(스킬의 venv는 없는 Xcode python 3.9를 가리켜 깨져 있다). 검색·일별 이력·환율은 #30 금융 도구(`kr_search`·`kr_history`·`fx_usdkrw`)가 대신한다. `market-summary`(수급·업종·breadth)는 옮기지 않았다(후속).
- **확인:** 실제 스킬로 삼성전자(005930)·KOSPI 스냅샷 성공(`SKILLS_LIVE=1`, 2026-11-11). `alpha-quote`는 키가 없어 실호출을 건너뛰었다(`skill_unconfigured` 확인).

### `selftest` (내장 검증 스킬)
- 저장소에 들어 있다(`packages/mcp-tools/skills/selftest/main.mjs`, node).
- 연결 테스트(FR-11.5)용이라 모든 활성 사용자가 쓸 수 있다. 사용자별 허용 대상이 아니다.

## 금융 도구 (#30)
`kr-stock-skill`의 `kr_*`·`fx_usdkrw`, `us-stock-skill`의 `us_*`, `dart-investment-monitor`의 `dart_disclosures`, `market-disclosure-monitor`의 `sec_*`. 정의는 `packages/mcp-tools/src/finance.ts`, 실행 방식은 `docs/decisions/isolation.md` "금융 도구 (#30)", 운영은 `docs/ops.md` §19.
- 스킬을 프로세스로 돌리지 않는다. `us-stock-skill`은 venv(yfinance)가 필요하고, 두 공시 스킬은 SQLite·LLM 워커·Telegram을 쓰는 상태 있는 모니터라서 #21 실행기로 못 돌린다. 스킬이 읽는 같은 원천을 샌드박스 작업자가 도구 전용 프록시로 읽는다.
- 모든 숫자에 `{source, asOf, timeZone, delayed, kind}`가 붙고, 답변에는 서버가 출처·기준 시각·면책을 붙인다.
- 청소년 계정은 권한이 `"all"`이어도 네 금융 스킬과 그 도구가 숨겨진다. 이름을 적은 목록으로만 켠다.
- 스킬의 모니터 기능(관심 종목 공시 감시, Telegram 알림, LLM 요약)은 옮기지 않았다. 예약 브리핑은 #33에서 이 도구들로 만든다(#31의 관심 종목은 #187에서 제거).
- `kr-stock-skill`의 #21 python 래퍼(`skill_kr-stock-skill`)는 Alpha Vantage 대체용으로 남겼다. 출처 표시가 없어 출력기가 `tool_meta`로 표시한다.

## 웹 도구 (#50, 스킬이 아님)
`web_search`·`web_fetch`는 스킬이 아니라 우리 MCP 서버의 서버 도구다(`skill_` 접두사 없음, 사용자별 허용 대상 아님, 모든 활성 사용자). 샌드박스 node 작업자가 공개 주소만 허용하는 송신 프록시로 가져온다. 실행 방식·SSRF 시험·제공자 선택은 `docs/decisions/isolation.md` "웹 검색·가져오기 (#50)", 운영은 `docs/ops.md` §17.

## 예정 스킬 — 이유
- **`news-search-skill` (#50에서 미룸):** 진입점이 `google-genai`·`PyYAML`을 import한다(스킬 venv). #21 제약(독립 실행형 python, `-I -S`, 표준 라이브러리, 고정 사본) 안에서는 실행할 수 없다. 하는 일은 Gemini `generateContent` + Google 검색 grounding 한 번이라, 고를 수 있는 길은 둘이다.
  - 고정 버전 venv 실행 단계를 만든 뒤 그대로 돌리기(#30은 venv 없이 서버 함수로 풀었다)
  - REST 한 번을 node 작업자로 다시 쓰기(호스트 `generativelanguage.googleapis.com`만 허용하는 프록시, `GEMINI_API_KEY`는 그 프로세스 환경 변수로만)

  둘 다 **키로 실호출을 확인할 수 없어서**(이 Mac의 `.env`에 `GEMINI_API_KEY`가 없음, 스킬 폴더의 키는 옮기지 않는다) 만들지 않았다. 그동안 출처 있는 조사는 `web_search` → `web_fetch`로 한다. grounding 결과의 링크는 `vertexaisearch.cloud.google.com` 중계 주소라, 만들 때 `web_fetch`로 원문이 열리는지도 함께 확인해야 한다.
- **`realtime-lookup-skill` (#50에서 미룸):** 진입점이 스킬 폴더 밖 `simpleclaw` 패키지를 import한다. 그 패키지는 이 Mac의 python에 설치돼 있지 않고, 스킬 폴더에 없으니 고정 사본으로 만들 수도 없다. 이 스킬의 뉴스 경로(Google News RSS로 후보 → 언론사 원문을 `web_fetch` 정책으로 읽기)는 이제 `web_search`·`skill_google-news-search-skill` → `web_fetch`가 그대로 한다. 남는 것은 구조화 조회(KBO 경기 결과는 Naver Sports 일정 API JSON, 날씨)다. 각각 전용 호스트·입력 스키마를 가진 작은 조회 도구로 따로 만든다(후속 이슈).
- **`summarize` (#50: URL은 대체, 유튜브는 미룸):** 외부 CLI(Homebrew node 앱)이고 자식 프로세스를 쓴다. 샌드박스는 fork를 막으므로 그대로는 못 돌린다.
  - **URL 요약:** 별도 서버 함수를 두지 않는다. 요약은 LLM의 일이고, 대화하는 런타임이 이미 그 LLM이다. `web_fetch`가 본문을 출처로 저장하고 발췌를 주면 런타임이 요약하고, 그 출처로 인용할 수 있다. 두 번째 LLM 키도 필요 없다.
  - **유튜브 요약:** 자막을 가져와야 한다. 공식 Data API는 남의 영상 자막을 내려받지 못하고(소유자 OAuth 필요), 비공식 경로(watch 페이지의 `captionTracks`·innertube)는 자주 바뀌고 동의 페이지·봇 확인이 있다. 믿을 만한 방법을 정할 때까지 미룬다(후속 이슈). 그동안 유튜브 링크는 `web_fetch`로 열어도 자막은 얻지 못한다.

## 계산 도구 `python_run` (#47, 스킬이 아님)
`python-scratchpad`는 스킬 스크립트를 돌리지 않고 우리 MCP 서버의 서버 도구 `python_run {code, files?}`로 만들었다(`skill_` 접두사 없음). 사용자별 허용은 스킬 이름 `python-scratchpad`로 한다(금융 스킬이 아니므로 `"all"`이면 청소년 계정도 쓴다). 정의는 `packages/mcp-tools/src/python.ts`, 실행은 `apps/server/src/python/`, 운영은 `docs/ops.md` §35, 근거는 `docs/decisions/isolation.md` "계산 도구 python_run (#47)".
- 원래 스킬의 `scripts/python_scratchpad.py`(자체 AST 검사)는 쓰지 않는다. 막는 것은 AST 검사가 아니라 샌드박스다(네트워크·자식 프로세스·작업 폴더 밖 읽기/쓰기 금지, 시간·메모리·디스크 한도).
- 호출마다 새 작업 폴더(`<DATA_DIR>/scratch/<사용자>/<대화>/<호출>`). 넘긴 대화 파일을 복사해 넣고, 코드가 쓴 `.csv`·`.txt`·`.md`를 대화 파일로 저장한다(답에 연결 — 내려받기 칩). 호출 사이에 남는 것은 없다.

## 화자별 전사 `audio_transcribe` (#173, 스킬이 아님)
PRD §7에 없던 기능이라 카탈로그에 `audio-transcription`을 더했다(서버 허용 목록·사용자별 허용·청소년 계정 규칙은 다른 스킬과 같다 — 금융 스킬이 아니므로 `"all"`이면 청소년 계정도 쓴다). 우리 MCP 서버의 서버 도구 `audio_transcribe {fileId, language?, diarize?, maxSpeakers?, threshold?}`다. 정의는 `packages/mcp-tools/src/audio.ts`, 실행은 `apps/server/src/audio/`, 운영은 `docs/ops.md` §46, 근거는 `docs/decisions/isolation.md` "음성 전사 (#173)".
- 원본 스킬 두 개(`~/Dev/skills/audio-transcription`, `nemotron-speaker-diarization`)의 스크립트·venv는 쓰지 않는다. 절차(16kHz mono WAV, `threshold≈0.85`·`min_duration 0.3`·`merge_gap 0.5`, 25MB 업로드 한도 → 64kbps 재인코딩·분할, 언어 명시)와 이름 추정 규칙(소개 문구·자기소개·호칭 → 이름, 없으면 역할, 불확실하면 `OO(추정)`)은 도구 설명과 구현에 옮겼다.
- 원본과 달리 **전사도 로컬 우선**이다(사용자 결정 2026-11-17): MLX Whisper가 실패했을 때만, 관리자가 켜 두었고 `OPENROUTER_API_KEY`가 있으면 OpenRouter `openai/whisper-large-v3`로 대체한다. 화자 구분은 항상 로컬이다(Scribe v2 경로는 쓰지 않음 — 원본 문서의 실측대로 화자를 합칠 위험).
- 결과: `segments`(외부 내용 블록 안의 JSON 배열 `{speaker, start, end, text}`, 앞 400개), 화자 수·길이·전사 엔진, 대본 마크다운 파일(대화 파일, 답에 연결). 모델이 이름을 추정해 마크다운 아티팩트로 정리한다.

## 유튜브 음성 받기 `youtube_audio_fetch` (#191, 스킬이 아님)
사용자가 만든 스킬 `youtube-audio-download`(`~/Dev/skills/youtube-audio-download`)를 카탈로그에 더했다(PRD §7 밖). 우리 MCP 서버의 서버 도구 `youtube_audio_fetch {url, start?, end?}`이고, 결과의 `fileId`를 `audio_transcribe`에 넘기면 화자별 대본이 된다. 정의는 `packages/mcp-tools/src/youtube.ts`, 실행은 `apps/server/src/youtube/`, 운영은 `docs/ops.md` §48, 근거는 `docs/decisions/isolation.md` "유튜브 음성 받기 (#191)".
- 원본 스킬과 다른 점(사용자 결정 2026-11-18): **YouTube만**(다른 yt-dlp 지원 사이트 없음), `--cookies-from-browser` 없음, 재생목록·라이브·로그인 필요 영상 거절, 형식은 서버가 정함(M4A — `audio_transcribe`가 받는 형식), PATH·Homebrew의 yt-dlp 대신 고정 설치본. yt-dlp(와 yt-dlp-ejs·deno)만 "배포 3일 이상" 버전 규칙.
- 권한: 서버 허용 목록·사용자별 허용은 다른 스킬과 같고, **청소년 계정은 `"all"`이어도 기본 숨김**(금융 스킬과 같은 방식 — 관리자가 이름으로 켬, 카탈로그의 `youthHidden`).
- 한도: 2시간(넘으면 `start`·`end`로 구간), 음성 300MB, 답변당 3번, 호출 30분.

## 문서형 스킬
`pdf`·`docx`·`xlsx`·`pptx`는 "이 라이브러리를 이렇게 써라"라는 안내다. 보조 스크립트도 런타임이 셸로 실행하라는 전제다. 우리 런타임에는 셸이 없다(PRD NFR 격리). 그래서 공통 MCP 서버의 파일 도구(서버 함수)로 만든다.
- 읽기·추출: #48
- 만들기: #49

LibreOffice가 필요한 기능(재계산·변환)은 자식 프로세스 문제를 그 이슈에서 따로 정한다.

## 스킬 추가 절차
`docs/ops.md` §15를 본다. 요약:
1. `skills.ts`에 정의(`SkillSpec`)를 추가한다. 복사할 파일, 입력 스키마, 인자 빌더, 호스트, 비밀을 적는다.
2. `SKILL_CATALOGUE` 상태를 `implemented`로 바꾼다.
3. 이 문서에 행을 추가한다.
4. 시험을 추가한다: 인자 거부, 금융 판정 일치.
