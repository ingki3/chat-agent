import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  CitationNotePart,
  CITATION_LIMITS,
  CITATION_STATUS_TEXT,
  citationMarkers,
  citationUnits,
  citationVerified,
  FINANCE_DISCLAIMER,
  sentenceEndMarkers,
  uncitedUnits,
  type CitationEntry,
  type MessagePart,
} from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { CITE_TOOL } from "@agentlee/mcp-tools/web";
import { FILE_CITE_TOOL } from "@agentlee/mcp-tools/files";
import { z } from "zod";
import { UserStore } from "../src/auth/users.js";
import { AppEvents } from "../src/events.js";
import { citationNote, type CitationCarry, type OwnArtifact } from "../src/citations/checker.js";
import { CitationStore, CiteRefused, snippetKey } from "../src/citations/store.js";
import { findSnippet, normalizeSnippet, normalizeWithMap, verifyStats } from "../src/citations/verify.js";
import { ConversationStore } from "../src/conversations/store.js";
import { createTestDb, type Db } from "../src/db/client.js";
import { citations, sources } from "../src/db/schema.js";
import { McpTokens } from "../src/isolation/tokens.js";
import { KnownSecrets, knownSecrets } from "../src/secrets/known.js";
import { StoredRescrub } from "../src/secrets/rescrub.js";
import { FETCH_CITE_HINT, McpService } from "../src/mcp/service.js";
import { sanitizeRecord } from "../src/logging.js";
import { FIXTURE_HOST, FIXTURE_PAGES, fixtureWebWorker } from "../src/runtime/fake-citations.js";
import { SourceStore } from "../src/web/sources.js";
import { expectSameWithBom } from "./fixtures/bom-contrast.js";
import { callOurTool } from "./helpers/live-mcp.js";

/**
 * The citation check (#25, PRD FR-5.2, 수용 기준 3): the snippet must really be in the stored page text, the scope
 * comes from the run token only, and the end-of-run note never lets a failed or missing citation pass as normal.
 */

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const BODY =
  "산업통상자원부는 10일 10월 반도체 수출이 전년 같은 달보다 32% 늘어난 142억 달러로 집계됐다고 밝혔다.\n" +
  'He said "Semiconductor exports rose 132% in October" — a record. 성장률은 3.5%였다. ＡＢＣ전자는 "최대 실적"이라고 했다.';

describe("snippet check: normalisation without fuzzy matches", () => {
  const found = (s: string, body = BODY) => findSnippet(body, s).found;

  it("whitespace, quote styles, fullwidth, invisible characters and decomposed Hangul are normalised", () => {
    // A line break and double spaces in either text.
    expect(found("달러로 집계됐다고 밝혔다. He said")).toBe(true);
    expect(found("32%  늘어난   142억 달러")).toBe(false); // round 22: mid-clause / glued
    // Curly vs straight quotes, any style.
    expect(found("He said “Semiconductor exports rose 132% in October”")).toBe(true);
    expect(found("He said 'Semiconductor exports rose 132% in October'")).toBe(true);
    expect(found("ABC전자는 「최대 실적」이라고 했다")).toBe(true);
    // Fullwidth letters fold to ASCII; case is kept (round 10).
    expect(found('ABC전자는 "최대 실적"')).toBe(true);
    expect(found('abc전자는 "최대 실적"')).toBe(false);
    expect(found("SEMICONDUCTOR EXPORTS ROSE 132%")).toBe(false);
    // The dash style.
    expect(found('October" - a record')).toBe(true);
    // A zero-width space and a soft hyphen inside the snippet; Hangul written decomposed (NFD).
    expect(found("반도\u200B체 수\u00AD출이 전년")).toBe(true);
    expect(found("반도체 수출이 전년 같은 달보다".normalize("NFD"))).toBe(true);
    expect(found("반도체 수출이 전년 같은 달보다", BODY.normalize("NFD"))).toBe(true);
    // Spaces of every width (round 3: an explicit fold instead of NFKC).
    expect(found("반도체 수출이 전년 같은 달보다", "반도체\u00A0수출이\u3000전년\u2009같은 달보다")).toBe(
      true,
    );
    // Quote marks and ellipses the model put around the passage.
    expect(found("“…반도체 수출이 전년 같은 달보다...”")).toBe(true);
  });

  it("the quote is the passage as it stands in the page", () => {
    expect(findSnippet(BODY, "ABC전자는 「최대 실적」")).toEqual({
      found: true,
      quote: 'ＡＢＣ전자는 "최대 실적',
    });
    const m = findSnippet(BODY, "달러로 집계됐다고 밝혔다. He said");
    expect(m).toEqual({ found: true, quote: "달러로 집계됐다고 밝혔다. He said" });
  });

  it("no partial, fuzzy, joined or reordered matches", () => {
    // One character different, a paraphrase, a reordering.
    expect(found("반도체 수출이 전년 같은 달보다 33% 늘어난")).toBe(false);
    expect(found("반도체 수출이 작년보다 32% 늘었다")).toBe(false);
    expect(found("32% 늘어난 반도체 수출이 전년 같은 달보다")).toBe(false);
    // Two real passages joined with an ellipsis.
    expect(found("반도체 수출이 전년 … 142억 달러로 집계됐다고")).toBe(false);
    expect(found("반도체 수출이 전년...142억 달러로")).toBe(false);
    // Starts like the page and then goes on with something it does not say.
    expect(found("142억 달러로 집계됐다고 밝혔다. 역대 최대다")).toBe(false);
    // Inside a number or a word: "32%" is not in "132%", "3" is not "3.5", no word cut in half.
    expect(found("exports rose 32% in October")).toBe(false);
    expect(found("Semiconductor exports rose 13")).toBe(false);
    expect(found("성장률은 3였다")).toBe(false);
    expect(found("다. 성장률은 3")).toBe(false);
    expect(found("emiconductor exports rose")).toBe(false);
    expect(found("Semiconductor export")).toBe(false);
    expect(found("도체 수출이 전년 같은")).toBe(false);
    // A Korean particle after the end is fine.
    expect(found("10월 반도체 수출")).toBe(false); // round 22: mid-clause / glued
  });

  it("case is kept: units and formulas that differ only in case are different text (round 10)", () => {
    expect(found("발전소의 설비 용량은 500mW", "발전소의 설비 용량은 500MW이다.")).toBe(false);
    expect(found("회선의 최대 속도는 100MBps", "회선의 최대 속도는 100Mbps이다.")).toBe(false);
    expect(found("검출된 기체는 Co였다고 한다", "검출된 기체는 CO였다고 한다.")).toBe(false);
    expect(found("Exports rose sharply in October", "exports rose sharply in October.")).toBe(false);
    // The exact case verifies.
    expect(found("발전소의 설비 용량은 500MW", "발전소의 설비 용량은 500MW이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("회선의 최대 속도는 100Mbps", "회선의 최대 속도는 100Mbps이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("검출된 기체는 CO였다고 한다", "검출된 기체는 CO였다고 한다.")).toBe(true);
    // The duplicate key keeps them apart too.
    expect(normalizeSnippet("회선 속도 100Mbps")).not.toBe(normalizeSnippet("회선 속도 100MBps"));
  });

  it("a quote mark right after a digit is a unit and is kept as itself (round 12)", () => {
    expect(found('제품의 전체 길이는 12"이다.', "제품의 전체 길이는 12'이다.")).toBe(false);
    expect(found("이 망원경의 시야각은 30”이다.", "이 망원경의 시야각은 30’이다.")).toBe(false);
    expect(found("제품의 전체 길이는 12'이다.", "제품의 전체 길이는 12'이다.")).toBe(true);
    expect(found("제품의 전체 길이는 12&quot;이다", "제품의 전체 길이는 12'이다.")).toBe(false);
    expect(found('제품의 전체 길이는 12"이다.', "제품의 전체 길이는 12&quot;이다.")).toBe(true);
    expect(found('제품의 전체 길이는 12"이다.', "제품의 전체 길이는 12&rdquo;이다.")).toBe(false); // entity too
    expect(normalizeSnippet("전체 길이는 12'이다")).not.toBe(normalizeSnippet('전체 길이는 12"이다'));
    // Elsewhere quotes still fold: the opening quote of a quoted number may differ; the closing one, right after
    // the digit, must match exactly (accepted limitation (d), ops §22).
    expect(found("그는 “100”이라고 말했다", "그는 “100”이라고 말했다.")).toBe(true);
    expect(found('그는 "100”이라고 말했다', "그는 “100”이라고 말했다.")).toBe(true);
    expect(found('그는 “100"이라고 말했다', "그는 “100”이라고 말했다.")).toBe(false);
    expect(found("그는 “좋다”고 말했다", '그는 "좋다"고 말했다.')).toBe(true);
  });

  it("round 15: one backward walk at the start, whole Korean multiplier tokens", () => {
    // 1. Leaving the currency sign out does not hide the sign; nor does an HTML space after it.
    expect(
      found("100 million in operating profit", "The company reported -$100 million in operating profit."),
    ).toBe(false);
    expect(found("5 million in total", "Net income: -€5 million in total.")).toBe(false);
    expect(found("100 million in profit", "It reported -$ 100 million in profit.")).toBe(false);
    expect(found("$ 100 million in profit", "It reported -$ 100 million in profit.")).toBe(false);
    expect(found("100 million in profit", "It reported - $100 million in profit.")).toBe(false);
    expect(found("100 million in profit", "It reported 1/$100 million in profit.")).toBe(false);
    // Round 20: the currency sign is part of the number token — leaving it out is refused too.
    expect(found("100 million in profit", "It reported $100 million in profit.")).toBe(false);
    expect(found("$100 million in profit", "It reported $100 million in profit.")).toBe(false); // round 22: mid-clause / glued
    expect(found("$ 100 million in profit", "It reported $ 100 million in profit.")).toBe(false); // round 22: mid-clause / glued
    // 2. (Round 16: back to the first-character rule.) After a number, a word that starts with a numeral unit is a
    // multiplier — ordinary words too: accepted limitation (e). Quoting through the word verifies.
    expect(found("객실 요금: $100", "객실 요금: $100 조식 포함")).toBe(false);
    expect(found("여행 총액: $500", "여행 총액: $500 조기 예약 할인")).toBe(false);
    expect(found("버스 요금: ¥100", "버스 요금: ¥100 경로에 따라 추가 요금")).toBe(false);
    expect(found("상품권 가격: $50", "상품권 가격: $50 백화점에서 사용")).toBe(false);
    expect(found("객실 요금: $100 조식 포함", "객실 요금: $100 조식 포함")).toBe(true);
    expect(found("버스 요금: ¥100 경로에 따라", "버스 요금: ¥100 경로에 따라 추가 요금")).toBe(true);
    expect(found("상품권 가격: $50 백화점에서", "상품권 가격: $50 백화점에서 사용")).toBe(false); // round 22: mid-clause / glued
    // Round 16, Codex: quantity expressions the whole-token rule missed.
    expect(found("올해 예상 피해액은 1", "올해 예상 피해액은 1 억원대에 달했다.")).toBe(false);
    expect(found("숙박 요금은 10", "숙박 요금은 10 만원대로 안내됐다.")).toBe(false);
    expect(found("누적 방문자는 1", "누적 방문자는 1 만여 명에 이른다.")).toBe(false);
    expect(found("올해 참가 인원은 3", "올해 참가 인원은 3 만명으로 집계됐다.")).toBe(false);
    expect(found("숙박 요금은 10", "숙박 요금은 10만원대로 안내됐다.")).toBe(false); // <strong>10</strong>만원대로, attached
    expect(found("숙박 요금은 10 만원대로", "숙박 요금은 10 만원대로 안내됐다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("예상 피해액은 1", "예상 피해액은 1 억원입니다.")).toBe(false);
    expect(found("총 투자 금액은 10", "총 투자 금액은 10 만 달러입니다.")).toBe(false);
    expect(found("총 투자 금액은 3", "총 투자 금액은 3 천만 원이다.")).toBe(false);
    expect(found("올해 매출 총액은 5", "올해 매출 총액은 5 조 원이었다.")).toBe(false);
    expect(found("총 투자 금액은 10", "총 투자 금액은 10 만에 그쳤다.")).toBe(false);
  });

  it("a range with units is cut at neither side: token-based range boundary (round 17)", () => {
    expect(found("올해 예상 수익률은 3%", "올해 예상 수익률은 3%~5%이다.")).toBe(false);
    expect(found("객실의 하루 요금은 10만원", "객실의 하루 요금은 10만원~20만원이다.")).toBe(false);
    expect(found("내일 예상 기온은 10°C", "내일 예상 기온은 10°C~20°C이다.")).toBe(false);
    expect(found("5%라고 안내했다.", "올해 예상 수익률은 3%~5%라고 안내했다.")).toBe(false);
    expect(found("올해 예상 수익률은 3%", "올해 예상 수익률은 3% ~ 5%이다.")).toBe(false);
    expect(found("5%라고 안내했다.", "올해 예상 수익률은 3% ~ 5%라고 안내했다.")).toBe(false);
    expect(found("20만원이라고 안내했다", "요금은 10만원~20만원이라고 안내했다.")).toBe(false);
    expect(found("올해 예상 수익률은 3%", "올해 예상 수익률은 3%/5%이다.")).toBe(false);
    // Controls: the whole range; prose with numbers on both sides of a comma; a separator not followed by a digit.
    expect(found("올해 예상 수익률은 3%~5%", "올해 예상 수익률은 3%~5%이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("매출은 3% 증가, 5% 감소했다", "매출은 3% 증가, 5% 감소했다.")).toBe(true);
    expect(found("매출은 3% 증가", "매출은 3% 증가, 5% 감소했다.")).toBe(true);
    expect(found("5% 감소했다고 밝혔다", "매출은 3% 증가, 5% 감소했다고 밝혔다.")).toBe(true);
    expect(found("주차는 A-1 구역에서 한다", "주차는 A-1 구역에서 한다.")).toBe(true);
    expect(found("주차 위치는 B동 A", "주차 위치는 B동 A-1 구역이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("올해 예상 수익률은 3%", "올해 예상 수익률은 3%~이다.")).toBe(false); // round 22: mid-clause / glued
    // Only the token at the edge counts: a digit elsewhere in the match does not make a range.
    expect(found("3층 주차장은 B동 A", "3층 주차장은 B동 A-1 구역이다.")).toBe(false); // round 22: mid-clause / glued
    // Round 18: a digit within 3 tokens on both sides of the mark is a range (accepted limitation (f)).
    expect(found("최대 20명이라고 했다", "인원은 10~최대 20명이라고 했다.")).toBe(false);
    expect(found("그 뒤 최대 인원은 20명이라고 했다", "인원은 10~그 뒤 최대 인원은 20명이라고 했다.")).toBe(
      false,
    ); // round 22: mid-clause / glued
    // A sign or a decimal mark only matters before a number.
    expect(found("A등급이었다고 밝혔다", "결과는 -A등급이었다고 밝혔다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("A형이었다고 밝혔다", "결과는 3,A형이었다고 밝혔다.")).toBe(true);
    expect(found("A1등급이었다고 밝혔다", "결과는 -A1등급이었다고 밝혔다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("A1형이었다고 밝혔다", "결과는 3,A1형이었다고 밝혔다.")).toBe(true);
  });

  it("round 25: clause, sign and number checks see an entity as the character it stands for", () => {
    const cases: [page: string, cut: string][] = [
      ["올해 수익률은 &minus; 5%로 집계됐다.", "5%로 집계됐다."],
      // The sign walk crosses a line break (the line break alone starts a clause).
      ["올해 수익률은 &minus;\n5%로 집계됐다.", "5%로 집계됐다."],
      ["올해 수익률은 &#x2212;\n$5로 집계됐다.", "$5로 집계됐다."],
      ["올해 수익률은 &minus;5%로 집계됐다.", "5%로 집계됐다."],
      ["올해 수익률은 &#8722;5%로 집계됐다.", "5%로 집계됐다."],
      ["올해 수익률은 &#x2212; 5%로 집계됐다.", "5%로 집계됐다."],
      ["대출 한도는 1&thinsp;234만원이다.", "234만원이다."],
      ["대출 한도는 1,&thinsp;234만원이다.", "234만원이다."],
      ["대출 한도는 1,&nbsp;234만원이다.", "234만원이다."],
      ["대출 한도는 1&thinsp;234만원이다.", "대출 한도는 1"],
      ["대출 금리는 1.&thinsp;5%로 안내됐다.", "5%로 안내됐다."],
      ["대출 금리는 1.&nbsp;5%로 안내됐다.", "5%로 안내됐다."],
      ["대출 금리는 1.&nbsp;5%로 안내됐다.", "대출 금리는 1."],
      ["행사 일시는 2026.&nbsp;11.&nbsp;12.&nbsp;15:30이다.", "행사 일시는 2026. 11. 12."],
    ];
    for (const [page, cut] of cases) expect(found(cut, page), `${cut} | ${page}`).toBe(false);
    const whole: [page: string, quote: string][] = [
      ["올해 수익률은 &minus; 5%로 집계됐다.", "올해 수익률은 − 5%로 집계됐다."],
      ["올해 수익률은 &minus;5%로 집계됐다.", "올해 수익률은 −5%로 집계됐다."],
      ["대출 한도는 1&thinsp;234만원이다.", "대출 한도는 1 234만원이다."],
      ["대출 한도는 1,&nbsp;234만원이다.", "대출 한도는 1, 234만원이다."],
      ["대출 금리는 1.&thinsp;5%로 안내됐다.", "대출 금리는 1. 5%로 안내됐다."],
      ["앞 문장이다.&nbsp;대출 금리는 1.5%로 안내됐다.&nbsp;뒤 문장이다.", "대출 금리는 1.5%로 안내됐다."],
      ["결과는 &ldquo;10%&rdquo; 증가였다", "결과는 “10%”"],
    ];
    for (const [page, quote] of whole) expect(found(quote, page), `${quote} | ${page}`).toBe(true);
    // An unknown entity stays as it is written: its `;` is a real `;`.
    expect(found("5%로 집계됐다.", "올해 수익률은 &zzz;5%로 집계됐다.")).toBe(true);
  });

  it("round 23: a decimal without its leading zero, spaced separators and dates are inside the number", () => {
    const cases: [page: string, cut: string][] = [
      ["The loan charges .5% annual interest.", "5% annual interest."],
      ["The dose is .25 mg per day.", "25 mg per day."],
      ["신청 마감일은 2026. 11. 12.이다.", "신청 마감일은 2026."],
      ["신청 마감일은 2026. 11. 12.이다.", "11. 12.이다."],
      ["행사 일시는 2026. 11. 12. 15:30이다.", "행사 일시는 2026. 11."],
      ["행사 일시는 2026. 11. 12. 15:30이다.", "행사 일시는 2026. 11. 12."],
      ["행사 일시는 2026. 11. 12. 15:30이다.", "15:30이다."],
      ["올해 매출은 1, 234 억 원이다.", "올해 매출은 1"],
      ["올해 매출은 1, 234 억 원이다.", "234 억 원이다."],
      ["이 약의 용량은 1. 5 mg이다.", "이 약의 용량은 1"],
      ["이 약의 용량은 1. 5 mg이다.", "5 mg이다."],
      ["이 약의 용량은 1 .5 mg이다.", "5 mg이다."],
    ];
    for (const [page, cut] of cases) expect(found(cut, page), `${cut} | ${page}`).toBe(false);
    // The whole quote verifies; the `.` after the date's last number has no digit after it and ends the quote.
    const whole: [page: string, quote: string][] = [
      ["The loan charges .5% annual interest.", "The loan charges .5% annual interest."],
      ["The dose is .25 mg per day.", "The dose is .25 mg per day."],
      ["신청 마감일은 2026. 11. 12.이다.", "신청 마감일은 2026. 11. 12."],
      ["신청 마감일은 2026. 11. 12. 다음 줄", "신청 마감일은 2026. 11. 12."],
      ["행사 일시는 2026. 11. 12. 15:30이다.", "행사 일시는 2026. 11. 12. 15:30이다."],
      ["올해 매출은 1, 234 억 원이다.", "올해 매출은 1, 234 억 원이다."],
      ["이 약의 용량은 1. 5 mg이다.", "이 약의 용량은 1. 5 mg이다."],
      ["앞 문장이다. 이 약의 용량은 1. 5 mg이다. 뒤 문장이다.", "이 약의 용량은 1. 5 mg이다."],
    ];
    for (const [page, quote] of whole) expect(found(quote, page), `${quote} | ${page}`).toBe(true);
    // Prose punctuation without a digit on the other side stays a clause edge.
    expect(found("올해 성장률은 무려 3,", "올해 성장률은 무려 3, 내년은 4였다.")).toBe(true);
    expect(found("5. 다음 항목", "목록 끝은 4.\n5. 다음 항목")).toBe(true);
    // A number starting a sentence after a real full stop verifies; the cost is limitation (i): a decimal whose
    // point and digits extraction split with a space (`. 5%`) is read as a sentence end (round 24).
    expect(found("3명이 다쳤다.", "차량이 충돌했다. 3명이 다쳤다.")).toBe(true);
    expect(found("5% annual interest.", "The loan charges . 5% annual interest.")).toBe(true);
    expect(found("5명은 여성이었다.", "응답자 중 남자는 없었고,5명은 여성이었다.")).toBe(true);
  });

  it("round 22: every Codex numeric case of rounds 6–22 is refused; a number's whole clause verifies", () => {
    // A numeric edge (a digit in the first / last two tokens, or a sign / currency sign first) must be a clause
    // edge: punctuation, a line break or the text's start / end — accepted limitation (h).
    for (const [quote, page] of [
      ["총 투자 금액은 10", "총 투자 금액은 10만 달러입니다."],
      ["지난달 신규 가입자는 32", "지난달 신규 가입자는 32만 명이다."],
      ["해당 제품의 가격은 3", "해당 제품의 가격은 3만 원이다."],
      ["총 투자 금액은 천", "총 투자 금액은 천만 달러입니다."],
      ["지난달 신규 가입자는 십", "지난달 신규 가입자는 십만 명이다."],
      ["해당 제품의 가격은 삼", "해당 제품의 가격은 삼만 원이다."],
      ["예상 피해액은 수천", "예상 피해액은 수천만 원입니다."],
      ["매년 방문객은 수십", "매년 방문객은 수십만 명이다."],
      ["해당 영상은 수백", "해당 영상은 수백만 회 재생됐다."],
      ["총 참석 인원은 백", "총 참석 인원은 백이 명이었다."],
      ["이번 투표 결과는 십", "이번 투표 결과는 십이 대 칠이었다."],
      ["그날 기온은 십", "그날 기온은 십이 도였다."],
      ["이번 계약의 지분은 1", "이번 계약의 지분은 1/2이다."],
      ["해당 사건의 발생 확률은 1", "해당 사건의 발생 확률은 1/100이다."],
      ["100원으로 산정됐다고 밝혔다", "금액은 1/100원으로 산정됐다고 밝혔다."],
      ["발전소의 설비 용량은 500mW", "발전소의 설비 용량은 500MW이다."],
      ["회선의 최대 속도는 100MBps", "회선의 최대 속도는 100Mbps이다."],
      ["검출된 기체는 Co였다고 한다", "검출된 기체는 CO였다고 한다."],
      ["제품의 전체 길이는 12″이다.", "제품의 전체 길이는 12′이다."],
      ["예상 기온은 10", "예상 기온은 10 ~ 20도이다."],
      ["20도라고 예보했다", "기온은 10∼20도라고 예보했다."],
      ["5%라고 안내했다", "올해 예상 수익률은 3 ~ 5%라고 안내했다."],
      ["실험에서 측정한 확률은 1", "실험에서 측정한 확률은 1 / 2이다."],
      ['제품의 전체 길이는 12"이다.', "제품의 전체 길이는 12'이다."],
      ["5% 감소했다고 밝혔다", "매출은 - 5% 감소했다고 밝혔다."],
      ["5도까지 떨어졌다고 한다", "기온은 − 5도까지 떨어졌다고 한다."],
      ["5 ~ 5도라고 예보했다", "기온은 - 5 ~ 5도라고 예보했다."],
      ['제품의 전체 길이는 12"', "제품의 전체 길이는 12'이다."],
      ['이 망원경의 시야각은 30"', "이 망원경의 시야각은 30’이다."],
      ["$100 million in operating profit", "The company reported -$100 million in operating profit."],
      ["$5 million.", "Net income: - $5 million."],
      ["총 투자 금액은 10", "총 투자 금액은 10 만 달러입니다."],
      ["예상 피해액은 1", "예상 피해액은 1 억원입니다."],
      ["100 million in operating profit", "The company reported -$100 million in operating profit."],
      ["5 million in total", "Net income: -€5 million in total."],
      ["올해 예상 피해액은 1", "올해 예상 피해액은 1 억원대에 달했다."],
      ["숙박 요금은 10", "숙박 요금은 10 만원대로 안내됐다."],
      ["누적 방문자는 1", "누적 방문자는 1 만여 명에 이른다."],
      ["올해 참가 인원은 3", "올해 참가 인원은 3 만명으로 집계됐다."],
      ["객실의 하루 요금은 $100", "객실의 하루 요금은 $100-$200이다."],
      ["객실의 하루 요금은 €100", "객실의 하루 요금은 €100 ~ €200이다."],
      ["Admission prices are $10", "Admission prices are $10–$20 per person."],
      ["올해 예상 수익률은 3%", "올해 예상 수익률은 3%~5%이다."],
      ["객실의 하루 요금은 10만원", "객실의 하루 요금은 10만원~20만원이다."],
      ["내일 예상 기온은 10°C", "내일 예상 기온은 10°C~20°C이다."],
      ["5%라고 안내했다.", "올해 예상 수익률은 3%~5%라고 안내했다."],
      ["객실의 하루 요금은 10만 원", "객실의 하루 요금은 10만 원~20만 원이다."],
      ["20만 원이라고 안내했다.", "객실의 하루 요금은 10만 원~20만 원이라고 안내했다."],
      ["총 투자 금액은 1억 원", "총 투자 금액은 1억 원 ~ 2억 원이다."],
      ["$20 million in total.", "The cost is $10 million ~ $20 million in total."],
      ["내일 예상 기온은 -10", "내일 예상 기온은 -10~-5도이다."],
      ["내일 예상 기온은 -10°C", "내일 예상 기온은 -10°C~-5°C이다."],
      ["올해 예상 수익률은 -5%", "올해 예상 수익률은 -5%~+5%이다."],
      ["진공에서 빛의 속력은 약 3", "진공에서 빛의 속력은 약 3×10⁸ m/s이다."],
      ["10⁸ m/s라고 설명했다.", "진공에서 빛의 속력은 약 3×10⁸ m/s라고 설명했다."],
      ["전파의 주파수는 10", "전파의 주파수는 10^9 Hz이다."],
      ["올해 예상 수익률은 3", "올해 예상 수익률은 3%~5%이다."],
      ["올해 예상 수익률은 3", "올해 예상 수익률은 3%이다."],
      ["총 투자 금액은 1억", "총 투자 금액은 1억 2,000만원이다."],
      ["2,000만원이라고 밝혔다.", "총 투자 금액은 1억 2,000만원이라고 밝혔다."],
      ["1/2컵이라고 안내했다.", "필요한 밀가루는 1 1/2컵이라고 안내했다."],
      ["예약된 열차는 오후 3시", "예약된 열차는 오후 3시 30분에 출발한다."],
      ["이 구간의 제한속도는 100km", "이 구간의 제한속도는 100km/h이다."],
      ["주차요금은 3,000원", "주차요금은 3,000원/시간이다."],
      ["자동차의 연비는 15km", "자동차의 연비는 15km/L이다."],
      ["The flight takes 2 hours", "The flight takes 2 hours 30 minutes."],
      ["30 minutes.", "The flight takes 2 hours 30 minutes."],
      ["기준금리는 0.25%", "기준금리는 0.25% 포인트 인상됐다."],
      ["올해 예상 수익률은 3", "올해 예상 수익률은 3 %이다."],
      ["이 구간의 제한속도는 100 km", "이 구간의 제한속도는 100 km/h이다."],
      ["자동차의 연비는 15 km", "자동차의 연비는 15 km/L이다."],
      ["기준금리를 0.25%", "기준금리를 0.25% 포인트씩 인상했다."],
      ["물가 상승률은 0.5%", "물가 상승률은 0.5% 포인트나 떨어졌다."],
      ["비행시간은 2시간", "비행시간은 2시간 반이다."],
      ["도보로 약 1시간", "도보로 약 1시간 반이 걸린다."],
    ])
      expect(found(quote!, page!), `${quote} | ${page}`).toBe(false);
    for (const clause of [
      "올해 예상 수익률은 3%~5%이다.",
      "비행시간은 2시간 반이다.",
      "도보로 약 1시간 반이 걸린다.",
      "이 구간의 제한속도는 100 km/h이다.",
      "기준금리를 0.25% 포인트씩 인상했다.",
      "총 투자 금액은 1억 2,000만원이다.",
      "The flight takes 2 hours 30 minutes.",
      "진공에서 빛의 속력은 약 3×10⁸ m/s이다.",
      "객실의 하루 요금은 $100-$200이다.",
      "내일 예상 기온은 -10~-5도이다.",
      "제품의 전체 길이는 12'이다.",
      "The company reported -$100 million in operating profit.",
      "총 참석 인원은 백이 명이었다.",
      "이번 계약의 지분은 1/2이다.",
    ])
      expect(found(clause, `앞 문장이다. ${clause} 뒤 문장이다.`), clause).toBe(true);
    // At a line break, too (a list or a table cell), and after an opening bracket or quote.
    expect(found("비행시간은 2시간 반", "표\n비행시간은 2시간 반\n도보는 1시간")).toBe(true);
    expect(found("비행시간은 2시간 반", "(비행시간은 2시간 반)")).toBe(true);
    expect(found("비행시간은 2시간 반", "그는 “비행시간은 2시간 반”이라고 했다.")).toBe(true);
    expect(found("“비행시간은 2시간 반”", "그는 “비행시간은 2시간 반”이라고 했다.")).toBe(true);
    // Spaces before the closing punctuation (`<b>10</b> )` in HTML).
    expect(found("결과는 무려 10", "(결과는 무려 10 ) 이었다.")).toBe(true);
    // A comma between two figures inside a number is not a clause edge; between clauses it is.
    expect(found("총 판매량은 1", "총 판매량은 1,234대였다.")).toBe(false);
    expect(found("올해 성장률은 무려 3,", "올해 성장률은 무려 3, 4명이 참석했다.")).toBe(false); // round 23: a spaced separator between digits is in the number
    expect(found("이번 경기의 점수는 3", "이번 경기의 점수는 3 : 1이었다.")).toBe(false);
    // Non-numeric quotes behave as before: a listed particle after the end is fine.
    expect(found("이 회사의 주력 제품은 반도체", "이 회사의 주력 제품은 반도체였다.")).toBe(true);
    expect(found("주요 수출품은 이제 반도체", "주요 수출품은 이제 반도체로 바뀌었다.")).toBe(true);
    expect(found("사용한 언어는 파이썬", "사용한 언어는 파이썬이며 무료다.")).toBe(true);
    expect(found("기온은 10~20도라고 예보했다.", "기온은 10〜20도라고 예보했다.")).toBe(true);
    // The sign walk crosses line breaks, for every sign.
    expect(found("5도까지 떨어졌다.", "기온은\n−\n5도까지 떨어졌다.")).toBe(false);
    expect(found("5도까지 떨어졌다.", "기온은\n+\n5도까지 떨어졌다.")).toBe(false);
    expect(found("10월 반도체 수출", "10월 반도체 수출이 늘었다.")).toBe(true); // numeric start at the text start; the end is not numeric
  });

  it("compound units, spaced unit symbols, two-step adjacency and percentage points (round 21)", () => {
    // 1. `/` and letters after a number token belong to the unit.
    expect(found("이 구간의 제한속도는 100km", "이 구간의 제한속도는 100km/h이다.")).toBe(false);
    expect(found("주차요금은 무려 3,000원", "주차요금은 무려 3,000원/시간이다.")).toBe(false);
    expect(found("자동차의 연비는 15km", "자동차의 연비는 15km/L이다.")).toBe(false);
    expect(found("h라고 안내했다고 한다", "제한속도는 100km/h라고 안내했다고 한다.")).toBe(false); // start: token rule
    expect(found("이 구간의 제한속도는 100km/h", "이 구간의 제한속도는 100km/h이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("주차요금은 무려 3,000원/시간", "주차요금은 무려 3,000원/시간이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("현재 공정은 A/B 시험 중이다", "현재 공정은 A/B 시험 중이다.")).toBe(true);
    expect(found("B 시험 중이다", "현재 공정은 A/B 시험 중이다.")).toBe(false); // `A/` holds no number (round 22: now refused)
    expect(found("값은 무려 100점", "값은 무려 100점/ 이후 생략.")).toBe(false); // `/` without letters (round 22: now refused)
    // 2a. A unit symbol across one space.
    expect(found("올해 예상 수익률은 3", "올해 예상 수익률은 3 %이다.")).toBe(false);
    expect(found("내일 최고 기온은 20", "내일 최고 기온은 20 ℃이다.")).toBe(false);
    expect(found("올해 예상 수익률은 3 %", "올해 예상 수익률은 3 %이다.")).toBe(false); // round 22: mid-clause / glued
    // 2b. Two steps: a number token, one word, a number token.
    expect(found("The flight takes 2 hours", "The flight takes 2 hours 30 minutes.")).toBe(false);
    expect(found("30 minutes.", "The flight takes 2 hours 30 minutes.")).toBe(false);
    expect(found("hours 30 minutes in total", "The flight takes 2 hours 30 minutes in total.")).toBe(false);
    expect(found("The flight takes 2", "The flight takes 2 hours 30 minutes.")).toBe(false);
    expect(found("The flight takes 2 hours 30 minutes.", "The flight takes 2 hours 30 minutes.")).toBe(true);
    // …accepted limitation (g), widened: also without a comma between two figures.
    expect(found("매출은 3% 증가", "매출은 3% 증가 5% 감소했다.")).toBe(false);
    expect(found("매출은 3% 증가,", "매출은 3% 증가, 5% 감소했다.")).toBe(true);
    expect(found("매출은 3% 증가", "매출은 3% 증가 그 뒤 5% 감소했다.")).toBe(false); // two words between (round 22: now refused)
    expect(found("매출은 무려 3%", "매출은 무려 3% 증가, 5% 감소했다.")).toBe(false); // the comma sets them apart (round 22: now refused)
    expect(found("매출은 무려 3%", "매출은 무려 3% 증가 이후 5% 감소했다.")).toBe(false); // two words between (round 22: now refused)
    // 2c. Percentage points.
    expect(found("기준금리는 0.25%", "기준금리는 0.25% 포인트 인상됐다.")).toBe(false);
    expect(found("기준금리는 0.25%", "기준금리는 0.25%p 인상됐다.")).toBe(false);
    expect(found("Rates rose by 0.25%", "Rates rose by 0.25% pp in May.")).toBe(false);
    expect(found("Spreads widened by 0.25%", "Spreads widened by 0.25% bps today.")).toBe(false);
    expect(found("Spreads widened by 25", "Spreads widened by 25 bp today.")).toBe(false); // bp only after a % (round 22: now refused)
    expect(found("기준금리는 0.25% 포인트", "기준금리는 0.25% 포인트 인상됐다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("기준금리는 0.25%", "기준금리는 0.25% 인상됐다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("연 이율은 무려 0.25%", "연 이율은 무려 0.25% pa 수준이다.")).toBe(false); // `pa` is not `p` (round 22: now refused)
  });

  it("unit symbols belong to the number, and a number token next to another number token is not cut (round 20)", () => {
    // 1. Unit and currency symbols are token characters at the edge.
    expect(found("올해 예상 수익률은 3", "올해 예상 수익률은 3%~5%이다.")).toBe(false);
    expect(found("올해 예상 수익률은 3", "올해 예상 수익률은 3%이다.")).toBe(false);
    expect(found("올해 예상 수익률은 3", "올해 예상 수익률은 3‰이다.")).toBe(false);
    expect(found("내일 낮 최고 기온은 20", "내일 낮 최고 기온은 20℃이다.")).toBe(false);
    expect(found("내일 낮 최고 기온은 20", "내일 낮 최고 기온은 20°C이다.")).toBe(false);
    expect(found("올해 예상 수익률은 3%", "올해 예상 수익률은 3%이다.")).toBe(false); // round 22: mid-clause / glued
    // 2. Compound quantities across a space (Codex).
    expect(found("총 투자 금액은 1억", "총 투자 금액은 1억 2,000만원이다.")).toBe(false);
    expect(found("2,000만원이라고 밝혔다.", "총 투자 금액은 1억 2,000만원이라고 밝혔다.")).toBe(false);
    expect(found("1/2컵이라고 안내했다.", "필요한 밀가루는 1 1/2컵이라고 안내했다.")).toBe(false);
    expect(found("예약된 열차는 오후 3시", "예약된 열차는 오후 3시 30분에 출발한다.")).toBe(false);
    expect(found("30분에 출발한다고 했다", "열차는 오후 3시 30분에 출발한다고 했다.")).toBe(false);
    // Whole compound quantities verify.
    expect(found("총 투자 금액은 1억 2,000만원", "총 투자 금액은 1억 2,000만원이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("필요한 밀가루는 1 1/2컵", "필요한 밀가루는 1 1/2컵이라고 안내했다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("예약된 열차는 오후 3시 30분", "예약된 열차는 오후 3시 30분에 출발한다.")).toBe(false); // round 22: mid-clause / glued
    // Accepted limitation (g): any two number tokens side by side.
    expect(found("10월 반도체 수출이 늘었다", "지난 10일 10월 반도체 수출이 늘었다.")).toBe(false);
    expect(found("지난 2024년", "지난 2024년 3월에 발표했다.")).toBe(false);
    expect(found("지난 10일 10월 반도체 수출이 늘었다", "지난 10일 10월 반도체 수출이 늘었다.")).toBe(true);
    // Only the edge tokens count: a number deeper in the match is fine.
    expect(found("정부는 3월에 발표했다고 한다", "지난 2024년 우리 정부는 3월에 발표했다고 한다.")).toBe(
      false,
    ); // round 22: mid-clause / glued
    // Punctuation sets tokens apart: a comma or a full stop between them is prose.
    expect(found("4명이 참석했다고 밝혔다", "인원은 3, 4명이 참석했다고 밝혔다.")).toBe(false); // round 23: a spaced separator between digits is in the number
    expect(found("4였다고 덧붙였다", "올해는 3. 4였다고 덧붙였다.")).toBe(false); // round 23: a spaced separator between digits is in the number
    expect(found("매출은 3% 증가,", "매출은 3% 증가, 5% 감소했다.")).toBe(true);
    expect(found("5% 감소했다고 밝혔다", "매출은 3% 증가, 5% 감소했다고 밝혔다.")).toBe(true);
    expect(found("올해 성장률은 무려 3,", "올해 성장률은 무려 3, 4명이 참석했다.")).toBe(false); // round 23: a spaced separator between digits is in the number
    // 3. The fraction slash folds to `/`.
    expect(found("필요한 밀가루는 1⁄2컵", "필요한 밀가루는 1/2컵이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("이번 계약의 지분은 1", "이번 계약의 지분은 1⁄2이다.")).toBe(false);
  });

  it("scientific notation and powers are one number (round 19)", () => {
    expect(found("진공에서 빛의 속력은 약 3", "진공에서 빛의 속력은 약 3×10⁸ m/s이다.")).toBe(false);
    expect(found("10⁸ m/s라고 설명했다.", "진공에서 빛의 속력은 약 3×10⁸ m/s라고 설명했다.")).toBe(false);
    expect(found("전파의 주파수는 10", "전파의 주파수는 10^9 Hz이다.")).toBe(false);
    expect(found("진공에서 빛의 속력은 약 3", "진공에서 빛의 속력은 약 3*10^8 m/s이다.")).toBe(false);
    expect(found("10^8 m/s라고 설명했다", "빛의 속력은 약 3*10^8 m/s라고 설명했다.")).toBe(false);
    expect(found("진공에서 빛의 속력은 약 3", "진공에서 빛의 속력은 약 3 × 10⁸ m/s이다.")).toBe(false);
    expect(found("진공에서 빛의 속력은 약 3", "진공에서 빛의 속력은 약 3·10⁸ m/s이다.")).toBe(false);
    expect(found("9 Hz라고 했다고 한다", "전파의 주파수는 10^9 Hz라고 했다고 한다.")).toBe(false);
    expect(found("10⁸ m/s라고 설명했다.", "빛의 속력은 약 3·10⁸ m/s라고 설명했다.")).toBe(false);
    // A superscript digit after a digit is part of the number (the end token rule).
    expect(found("빛의 속력은 약 3×10", "빛의 속력은 약 3×10⁸ m/s이다.")).toBe(false);
    // `e` notation: the letter is part of the token; the exponent's sign continues it.
    expect(found("측정값은 무려 1", "측정값은 무려 1e9 회였다.")).toBe(false);
    expect(found("측정값은 무려 1", "측정값은 무려 1E9 회였다.")).toBe(false);
    expect(found("측정된 농도는 1.5", "측정된 농도는 1.5e-3 mol이다.")).toBe(false);
    expect(found("측정된 농도는 1.5e", "측정된 농도는 1.5e-3 mol이다.")).toBe(false);
    expect(found("3 mol이라고 했다", "측정된 농도는 1.5e-3 mol이라고 했다.")).toBe(false);
    // Controls: the whole notation, and a whole equation.
    expect(found("진공에서 빛의 속력은 약 3×10⁸ m/s", "진공에서 빛의 속력은 약 3×10⁸ m/s이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("측정된 농도는 1.5e-3 mol", "측정된 농도는 1.5e-3 mol이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("간단한 계산은 3 × 4 = 12", "간단한 계산은 3 × 4 = 12이다.")).toBe(false); // round 22: mid-clause / glued
  });

  it("a range check looks 3 tokens either side and allows the second value's sign (round 18)", () => {
    expect(found("객실의 하루 요금은 10만 원", "객실의 하루 요금은 10만 원~20만 원이다.")).toBe(false);
    expect(found("20만 원이라고 안내했다.", "객실의 하루 요금은 10만 원~20만 원이라고 안내했다.")).toBe(
      false,
    );
    expect(found("총 투자 금액은 1억 원", "총 투자 금액은 1억 원 ~ 2억 원이다.")).toBe(false);
    expect(found("$20 million in total.", "The cost is $10 million ~ $20 million in total.")).toBe(false);
    expect(found("내일 예상 기온은 -10", "내일 예상 기온은 -10~-5도이다.")).toBe(false);
    expect(found("내일 예상 기온은 -10°C", "내일 예상 기온은 -10°C~-5°C이다.")).toBe(false);
    expect(found("올해 예상 수익률은 -5%", "올해 예상 수익률은 -5%~+5%이다.")).toBe(false);
    expect(found("+5%라고 안내했다", "수익률은 -5%~+5%라고 안내했다.")).toBe(false);
    expect(found("The cost is $10 million", "The cost is $10 million ~ $20 million in total.")).toBe(false);
    // The window really is 3 tokens: the digit three tokens back still counts, on both sides.
    expect(found("요금은 무려 10 만 원", "요금은 무려 10 만 원~20만 원이다.")).toBe(false);
    expect(found("20만 원이라고 안내했다", "요금은 10 만 원~20만 원이라고 안내했다.")).toBe(false);
    expect(found("20만 원이라고 안내했다", "요금은 10 만 원 ~ 20만 원이라고 안내했다.")).toBe(false);
    expect(found("만 원 이상 20만 원이라고 했다", "요금은 10~만 원 이상 20만 원이라고 했다.")).toBe(false); // 4th token: outside (round 22: now refused)
    expect(found("구간은 약 5도이다", "구간은 10~-구간은 약 5도이다.")).toBe(false);
    // Controls: whole ranges; a comma is no range mark; `A-1` without a digit before the mark.
    expect(found("객실의 하루 요금은 10만 원~20만 원", "객실의 하루 요금은 10만 원~20만 원이다.")).toBe(
      false,
    ); // round 22: mid-clause / glued
    expect(found("내일 예상 기온은 -10~-5도", "내일 예상 기온은 -10~-5도이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("매출은 3% 증가", "매출은 3% 증가, 5% 감소했다.")).toBe(true);
    expect(found("주차는 A-1 구역에서 한다", "주차는 A-1 구역에서 한다.")).toBe(true);
    // Accepted limitation (f): a dash between two figures within 3 tokens reads as a range.
    expect(found("매출은 3% 증가", "매출은 3% 증가 - 5% 감소했다.")).toBe(false);
  });

  it("a range that repeats the currency sign is one range (round 16)", () => {
    expect(found("객실의 하루 요금은 $100", "객실의 하루 요금은 $100-$200이다.")).toBe(false);
    expect(found("객실의 하루 요금은 €100", "객실의 하루 요금은 €100 ~ €200이다.")).toBe(false);
    expect(found("Admission prices are $10", "Admission prices are $10–$20 per person.")).toBe(false);
    expect(found("Admission prices are $10", "Admission prices are $10 – $ 20 per person.")).toBe(false);
    // Whole ranges verify; a currency sign after a range mark without a number is no range.
    expect(found("객실의 하루 요금은 $100-$200", "객실의 하루 요금은 $100-$200이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("객실의 하루 요금은 €100 ~ €200", "객실의 하루 요금은 €100 ~ €200이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("Admission prices are $10", "Admission prices are $10 - $ is the sign.")).toBe(false); // round 22: mid-clause / glued
  });

  it("round 14: a sign before a currency sign, multipliers across a space, wrapped quotes kept", () => {
    // 1. The sign before `$100`, also across a space and as HTML puts it.
    expect(
      found("$100 million in operating profit", "The company reported -$100 million in operating profit."),
    ).toBe(false);
    expect(found("$5 million.", "Net income: - $5 million.")).toBe(false);
    expect(found("$5 million in total", "Net income: −$5 million in total.")).toBe(false);
    expect(found("$5 million in total", "Net income: -\n$5 million in total.")).toBe(false); // <span>-</span>$5
    expect(found("₩5,000 감소했다고 밝혔다", "매출은 -₩5,000 감소했다고 밝혔다.")).toBe(false);
    expect(
      found("$100 million in operating profit", "The company reported 1-$100 million in operating profit."),
    ).toBe(false);
    expect(
      found("$100 million in operating profit", "The company reported $100 million in operating profit."),
    ).toBe(false); // round 22: mid-clause / glued
    expect(
      found("-$100 million in operating profit", "The company reported -$100 million in operating profit."),
    ).toBe(false); // round 22: mid-clause
    // A currency sign without a number after it is no number.
    expect(found("€ 기호는 유로를 뜻한다", "표의 -€ 기호는 유로를 뜻한다.")).toBe(false); // round 22: glued to `-`
    // 2. A multiplier across a space after the number.
    expect(found("총 투자 금액은 10", "총 투자 금액은 10 만 달러입니다.")).toBe(false);
    expect(found("예상 피해액은 1", "예상 피해액은 1 억원입니다.")).toBe(false);
    expect(found("총 투자 금액은 3", "총 투자 금액은 3 천만 원이다.")).toBe(false);
    expect(found("The company reported $100", "The company reported $100 million.")).toBe(false);
    expect(found("The company reported 5", "The company reported 5 billion dollars.")).toBe(false);
    expect(found("The company reported 5", "The company reported 5 bn dollars.")).toBe(false);
    expect(found("The company reported 5", "The company reported 5M dollars.")).toBe(false);
    expect(found("The company reported 5", "The company reported 5 K users.")).toBe(false);
    // Controls: other words after the number, a whole quote, case kept (Million is not on the list).
    expect(found("The company reported $100", "The company reported $100 in fees.")).toBe(false); // round 22: mid-clause
    expect(found("The company reported 5", "The company reported 5 MBps links.")).toBe(false); // round 22: mid-clause
    expect(found("The company reported 5", "The company reported 5 Million users.")).toBe(false); // round 22: mid-clause
    expect(found("총 투자 금액은 10 만", "총 투자 금액은 10 만 달러입니다.")).toBe(false); // round 22: mid-clause
    // 3. A snippet sent with the page's own quotes around a number verifies as sent.
    expect(found("“올해 매출 목표는 100”", "대표는 “올해 매출 목표는 100”이라고 말했다.")).toBe(false); // round 22: mid-clause
    expect(found("“1,000,000”", "표에 적힌 값은 “1,000,000”이다.")).toBe(false); // round 22: mid-clause
    expect(found("“1,000,000원”", "표에 적힌 값은 “1,000,000원”이다.")).toBe(true);
    expect(found('"내년 성장률 목표는 3.5"', '그는 "내년 성장률 목표는 3.5"라고 했다.')).toBe(false); // round 22: mid-clause
    // …the opening quote folds as usual; the closing one after the digit must be the same mark.
    expect(found('"올해 매출 목표는 100”', "대표는 “올해 매출 목표는 100”이라고 말했다.")).toBe(false); // round 22: mid-clause
    expect(found('“올해 매출 목표는 100"', "대표는 “올해 매출 목표는 100”이라고 말했다.")).toBe(false);
    // The unit rejections stay.
    expect(found('제품의 전체 길이는 12"', "제품의 전체 길이는 12'이다.")).toBe(false);
    expect(found('"제품의 전체 길이는 12"', "제품의 전체 길이는 12'이다.")).toBe(false);
    // P3: a zero-width character between the number and the unit quote.
    expect(found('제품의 전체 길이는 12"', "제품의 전체 길이는 12\u200B'이다.")).toBe(false);
    expect(found("제품의 전체 길이는 12'", "제품의 전체 길이는 12\u200B'이다.")).toBe(false); // round 22: mid-clause
    // Whole clauses verify (round 22).
    expect(
      found("대표가 밝힌 목표: “올해 매출 목표는 100”.", "대표가 밝힌 목표: “올해 매출 목표는 100”."),
    ).toBe(true);
    expect(found("제품의 전체 길이는 12'이다.", "제품의 전체 길이는 12\u200B'이다.")).toBe(true);
    expect(found("The company reported $100 in fees.", "The company reported $100 in fees.")).toBe(true);
  });

  it("a unit quote is never trimmed off the snippet, and spaces before it still make it a unit (round 13)", () => {
    // Codex: the trailing `"` after a digit is a unit, not a wrapping quote.
    expect(found('제품의 전체 길이는 12"', "제품의 전체 길이는 12'이다.")).toBe(false);
    expect(found('이 망원경의 시야각은 30"', "이 망원경의 시야각은 30’이다.")).toBe(false);
    expect(found('제품의 전체 길이는 12"', '제품의 전체 길이는 12"이다.')).toBe(false); // round 22: mid-clause / glued
    expect(normalizeSnippet('제품의 전체 길이는 12"')).not.toBe(normalizeSnippet("제품의 전체 길이는 12"));
    expect(normalizeSnippet('"12" 크기의 제품이다')).not.toBe(normalizeSnippet("12 크기의 제품이다"));
    // An unpaired quote next to a digit is kept at the start too (it is not known to wrap the snippet).
    expect(normalizeSnippet('"12 크기의 제품이다')).toBe('"12 크기의 제품이다');
    // A quote wrapping the whole snippet is still dropped — and the number then may not stop before a unit quote.
    expect(normalizeSnippet('"제품의 전체 길이는 12"')).toBe("제품의 전체 길이는 12");
    expect(found('"제품의 전체 길이는 12"', "제품의 전체 길이는 12'이다.")).toBe(false);
    expect(found("제품의 전체 길이는 12", "제품의 전체 길이는 12'이다.")).toBe(false);
    expect(found('"제품의 전체 길이는 12"', "제품의 전체 길이는 12이다.")).toBe(false); // round 22: mid-clause / glued
    // HTML extraction: `<span>12</span>'` reads as `12 '` — still a unit, in the page and in the snippet.
    expect(found('제품의 전체 길이는 12 "이다', "제품의 전체 길이는 12 '이다.")).toBe(false);
    expect(found("제품의 전체 길이는 12 '이다", "제품의 전체 길이는 12 '이다.")).toBe(true);
    expect(found("제품의 전체 길이는 12", "제품의 전체 길이는 12 '이다.")).toBe(false);
    expect(normalizeSnippet("전체 길이는 12 '이다")).not.toBe(normalizeSnippet('전체 길이는 12 "이다'));
    // Controls: quoted numbers and ordinary quoted words.
    expect(found("그는 “100”이라고 말했다", "그는 “100”이라고 말했다.")).toBe(true);
    expect(found("“그는 좋다고 말했다”", "그는 좋다고 말했다.")).toBe(true);
    expect(found("그는 “좋다”고 말했다", '그는 "좋다"고 말했다.')).toBe(true);
    expect(normalizeSnippet("“그는 좋다고 말했다”")).toBe("그는 좋다고 말했다");
  });

  it("a sign across a space belongs to the number (round 12)", () => {
    expect(found("5% 감소했다고 밝혔다", "매출은 - 5% 감소했다고 밝혔다.")).toBe(false);
    expect(found("5도까지 떨어졌다고 한다", "기온은 − 5도까지 떨어졌다고 한다.")).toBe(false);
    expect(found("5 ~ 5도라고 예보했다", "기온은 - 5 ~ 5도라고 예보했다.")).toBe(false);
    expect(found("5% 감소했다고 밝혔다", "매출은 + 5% 감소했다고 밝혔다.")).toBe(false);
    // HTML extraction: `<span>-</span>5%` reads as `-` and `5%` with a break between.
    expect(found("5% 감소했다고 밝혔다", "매출은 -\n5% 감소했다고 밝혔다.")).toBe(false);
    // The sign quoted with the number verifies; a word before is no sign.
    expect(found("- 5% 감소했다고 밝혔다", "매출은 - 5% 감소했다고 밝혔다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("5% 감소했다고 밝혔다", "매출은 약 5% 감소했다고 밝혔다.")).toBe(false); // round 22: mid-clause / glued
  });

  it("primes, accents and backticks are not quote marks (round 11)", () => {
    expect(found("제품의 전체 길이는 12″이다.", "제품의 전체 길이는 12′이다.")).toBe(false);
    expect(found("이 망원경의 시야각은 30″이다.", "이 망원경의 시야각은 30′이다.")).toBe(false);
    expect(found("이 함수의 도함수는 f″(x)=2x이다.", "이 함수의 도함수는 f′(x)=2x이다.")).toBe(false);
    expect(found("제품의 전체 길이는 12′이다.", "제품의 전체 길이는 12′이다.")).toBe(true);
    expect(found('제품의 전체 길이는 12"이다.', "제품의 전체 길이는 12′이다.")).toBe(false);
    expect(found("명령어는 `ls -la`이다.", "명령어는 'ls -la'이다.")).toBe(false);
    expect(found("명령어는 ´ls -la´이다.", "명령어는 'ls -la'이다.")).toBe(false);
    // Typographic quotes and dashes still fold.
    expect(found("그는 “좋다”고 말했다 — 정말로", '그는 "좋다"고 말했다 - 정말로.')).toBe(true);
    // The duplicate key keeps primes apart too.
    expect(normalizeSnippet("전체 길이는 12′이다")).not.toBe(normalizeSnippet("전체 길이는 12″이다"));
  });

  it("range and fraction marks with spaces, and every tilde, continue a number (round 11)", () => {
    expect(found("예상 기온은 10", "예상 기온은 10 ~ 20도이다.")).toBe(false);
    expect(found("20도라고 예보했다", "기온은 10∼20도라고 예보했다.")).toBe(false);
    expect(found("20도라고 예보했다", "기온은 10〜20도라고 예보했다.")).toBe(false);
    expect(found("20도라고 예보했다", "기온은 10～20도라고 예보했다.")).toBe(false);
    expect(found("5%라고 안내했다", "올해 예상 수익률은 3 ~ 5%라고 안내했다.")).toBe(false);
    expect(found("실험에서 측정한 확률은 1", "실험에서 측정한 확률은 1 / 2이다.")).toBe(false);
    expect(found("이번 경기의 점수는 3", "이번 경기의 점수는 3 : 1이었다.")).toBe(false);
    expect(found("예상 기온은 10", "예상 기온은 10 - 20도이다.")).toBe(false);
    expect(found("예상 기온은 10", "예상 기온은 10 − 20도이다.")).toBe(false); // the minus sign as a range mark
    expect(found("20도라고 예보했다", "기온은 10 - 20도라고 예보했다.")).toBe(false);
    expect(found("20도이다고 했다", "예상 기온은 10 − 20도이다고 했다.")).toBe(false);
    // `.` and `,` stay adjacent-only: prose lists are not numbers.
    expect(found("올해 성장률은 무려 3", "올해 성장률은 무려 3, 4명이 참석했다.")).toBe(false); // round 23: a spaced separator between digits is in the number
    expect(found("4명이 참석했다고 밝혔다", "인원은 3, 4명이 참석했다고 밝혔다.")).toBe(false); // round 23: a spaced separator between digits is in the number
    expect(found("올해 성장률은 무려 3", "올해 성장률은 무려 3, 내년은 4였다.")).toBe(true);
    // Whole ranges verify; a tilde folds to `~` for the quote too.
    expect(found("예상 기온은 10 ~ 20도", "예상 기온은 10 ~ 20도이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("기온은 10~20도라고 예보했다", "기온은 10∼20도라고 예보했다.")).toBe(true);
  });

  it("a match never cuts a number in half: separators and Korean compound numerals (round 9)", () => {
    // Codex: fractions, at the end and at the start.
    expect(found("이번 계약의 지분은 1", "이번 계약의 지분은 1/2이다.")).toBe(false);
    expect(found("해당 사건의 발생 확률은 1", "해당 사건의 발생 확률은 1/100이다.")).toBe(false);
    expect(found("100원으로 산정됐다고 밝혔다", "금액은 1/100원으로 산정됐다고 밝혔다.")).toBe(false);
    // Ratios and ranges (every separator), both ends.
    for (const sep of [".", ",", "/", ":", "-", "–", "~"]) {
      expect(found("이번 경기의 점수는 3", `이번 경기의 점수는 3${sep}1이었다.`), sep).toBe(false);
      expect(found("1이었다고 발표했다", `점수는 3${sep}1이었다고 발표했다.`), sep).toBe(false);
    }
    expect(found("예상 기온은 10", "예상 기온은 10-20도이다.")).toBe(false);
    expect(found("예상 기온은 10", "예상 기온은 10~20도이다.")).toBe(false);
    expect(found("20도라고 예보했다", "기온은 10~20도라고 예보했다.")).toBe(false);
    // Whole numbers still verify, and a separator followed by a non-digit is no number.
    expect(found("이번 계약의 지분은 1/2", "이번 계약의 지분은 1/2이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("예상 기온은 10~20도", "예상 기온은 10~20도이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("올해 성장률은 무려 3", "올해 성장률은 무려 3, 내년은 4였다.")).toBe(true);
    expect(found("4였다고 덧붙였다", "올해는 3. 4였다고 덧붙였다.")).toBe(false); // round 23: a spaced separator between digits is in the number
    expect(found("3명이 참석했다고 밝혔다", "결과:3명이 참석했다고 밝혔다.")).toBe(true); // `:` after a word
    // Codex: Korean compound numerals.
    expect(found("총 참석 인원은 백", "총 참석 인원은 백이 명이었다.")).toBe(false);
    expect(found("이번 투표 결과는 십", "이번 투표 결과는 십이 대 칠이었다.")).toBe(false);
    expect(found("그날 기온은 십", "그날 기온은 십이 도였다.")).toBe(false);
    expect(found("이 명이었다고 밝혔다", "총 인원은 백이 명이었다고 밝혔다.")).toBe(false); // start: token rule
    expect(found("총 참석 인원은 백이 명", "총 참석 인원은 백이 명이었다.")).toBe(true);
    // The known over-rejection: a word ending in 백/천/조 followed by the particle 이.
    expect(found("문서 끝의 공백", "문서 끝의 공백이 남았다.")).toBe(false);
    expect(found("문서 끝의 공백이", "문서 끝의 공백이 남았다.")).toBe(true);
  });

  it("not inside a decimal, a thousands group or after a sign (review #97)", () => {
    expect(found("32% increased this year", "Sales: 1.32% increased this year.")).toBe(false);
    expect(found("1.32% increased this year", "Sales: 1.32% increased this year.")).toBe(true);
    expect(found("234 units sold worldwide", "In total 1,234 units sold worldwide.")).toBe(false);
    expect(found("1,234 units sold worldwide", "In total 1,234 units sold worldwide.")).toBe(false); // round 22: mid-clause / glued
    expect(found("32% 감소했다고 밝혔다", "매출은 -32% 감소했다고 밝혔다.")).toBe(false);
    expect(found("32% 감소했다고 밝혔다", "매출은 −32% 감소했다고 밝혔다.")).toBe(false);
    expect(found("32% 감소했다고 밝혔다", "매출은 32% 감소했다고 밝혔다.")).toBe(false); // round 22: mid-clause / glued
    // A sentence end before a number is not a decimal point.
    expect(found("32% 늘었다고 밝혔다", "끝났다. 32% 늘었다고 밝혔다.")).toBe(true);
  });

  it("HTML entities, line-end hyphens (not joined) and inline footnote numbers in the page (review #97)", () => {
    const page =
      "기온은 &minus;5도로 떨어졌다 &amp; 눈이 왔다. 수치는 &#8722;3&nbsp;% 였다. 값은 &#x2212;7이다.";
    expect(found("기온은 −5도로 떨어졌다 & 눈이 왔다", page)).toBe(true);
    // Round 11: the minus sign is not a dash — it is kept as itself (only dash punctuation folds to `-`).
    expect(found("기온은 -5도로 떨어졌다", page)).toBe(false);
    expect(found("수치는 −3 % 였다", page)).toBe(true);
    expect(found("수치는 -3 % 였다", page)).toBe(false);
    expect(found("값은 −7이다.", page)).toBe(true);
    expect(
      findSnippet(page, "기온은 −5도로 떨어졌다 & 눈이 왔다.").found &&
        findSnippet(page, "기온은 −5도로 떨어졌다 & 눈이 왔다."),
    ).toEqual({
      found: true,
      quote: "기온은 &minus;5도로 떨어졌다 &amp; 눈이 왔다.",
    });
    // An unknown or broken entity stays as written.
    expect(found("a &bogus; b c d e", "x a &bogus; b c d e")).toBe(true);
    // Round 3: a hyphen at a line end is never joined — it stays a hyphen and a space (x−y is not xy, re-sign is
    // not resign). A wrapped word then shows as not found (⚠️), which is acceptable.
    const wrapped =
      "Semicon-\nductor exports rose sharply. They re-\nsign the deal. Then x\u2212\ny was used.";
    expect(found("Semiconductor exports rose sharply", wrapped)).toBe(false);
    expect(found("Semicon- ductor exports rose sharply", wrapped)).toBe(true);
    expect(found("They resign the deal", wrapped)).toBe(false);
    expect(found("Then xy was used", wrapped)).toBe(false);
    expect(found("Then x\u2212 y was used", wrapped)).toBe(true);
    expect(found("Semiconductor exports rose", "Semicon-\r\nductor exports rose.")).toBe(false);
    // Round 4: footnote marks are never removed — the page is compared as written. A quote that leaves one out is
    // not found (⚠️); one that keeps it is.
    const notes = "수출이 크게 늘었다[3]. 업계는 반겼다²³. 정부는 지원을 약속했다[12][13].";
    expect(found("수출이 크게 늘었다. 업계는 반겼다.", notes)).toBe(false);
    expect(found("정부는 지원을 약속했다.", notes)).toBe(false);
    expect(found("수출이 크게 늘었다[3]. 업계는", notes)).toBe(false); // round 22: mid-clause
    expect(found("업계는 반겼다²³. 정부는", notes)).toBe(false); // round 22: mid-clause
    expect(found("수출이 크게 늘었다[3].", notes)).toBe(true);
    expect(found("업계는 반겼다²³.", notes)).toBe(true);
    expect(found("said so. Then they left", "They said so.¹ Then they left.")).toBe(false);
    // Different array elements are different text.
    expect(found("the value of arr[2] is used", "the value of arr[1] is used here.")).toBe(false);
    expect(found("the value of arr is used", "the value of arr[1] is used here.")).toBe(false);
    expect(found("the value of arr[1] is used", "the value of arr[1] is used here.")).toBe(true);
    // Superscripts after a digit or a unit are exponents (and no NFKC: ² is not 2).
    expect(found("참가자는 10만 명이었다", "참가자는 10²만 명이었다.")).toBe(false);
    expect(found("참가자는 102만 명이었다", "참가자는 10²만 명이었다.")).toBe(false);
    expect(found("참가자는 10²만 명이었다", "참가자는 10²만 명이었다.")).toBe(true);
    expect(found("넓이는 (10) 제곱미터였다", "넓이는 (10)² 제곱미터였다.")).toBe(false);
    expect(found("넓이는 (10)2 제곱미터였다", "넓이는 (10)² 제곱미터였다.")).toBe(false);
    expect(found("물 분자는 H2O 이다", "물 분자는 H₂O 이다.")).toBe(false);
    expect(found("첫째는 1 항목이다", "첫째는 ① 항목이다.")).toBe(false);
    expect(found("넓이는 10 제곱미터였다", "넓이는 10² 제곱미터였다.")).toBe(false);
    expect(found("업계는 반겼다정부는 지원했다", "업계는 반겼다²정부는 지원했다.")).toBe(false);
    expect(found("면적은 32m³ 이었다", "면적은 32m² 이었다.")).toBe(false);
    expect(found("면적은 32m 이었다", "면적은 32m² 이었다.")).toBe(false);
    expect(found("면적은 32m² 이었다", "면적은 32m² 이었다.")).toBe(true);
    expect(found("값은 1234원이었다", "값은 12[3]34원이었다.")).toBe(false);
    expect(found("값은 12원이었다", "값은 12[3]원이었다.")).toBe(false);
    expect(found("값은 34원이었다고", "값은 [3]34원이었다고 했다.")).toBe(false);
  });

  it("the end may stop only before a Korean particle from the closed list, then a boundary (round 5)", () => {
    // The review's positive controls: a particle after a figure, a unit, a product name.
    expect(found("수출 증가율은 32%", "수출 증가율은 32%로 집계됐다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("공장 건물의 면적은 32m²", "공장 건물의 면적은 32m²로 집계됐다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("사용한 모델은 GPT-4o", "사용한 모델은 GPT-4o이며 공개형이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("해당 런타임은 Node.js", "해당 런타임은 Node.js입니다.")).toBe(true);
    expect(found("10월 반도체 수출", "10월 반도체 수출에서는 감소했다.")).toBe(true);
    expect(found("10월 반도체 수출", "10월 반도체 수출으로는 부족했다.")).toBe(true);
    expect(found("10월 반도체 수출", "10월 반도체 수출이")).toBe(true); // the end of the text is a boundary
    // Round 6: past-tense copula forms.
    expect(found("이 회사의 주력 제품은 반도체", "이 회사의 주력 제품은 반도체였다.")).toBe(true);
    expect(found("해당 사업의 유일한 목적은 수출", "해당 사업의 유일한 목적은 수출이었다.")).toBe(true);
    expect(found("해당 서비스의 운영 주체는 정부", "해당 서비스의 운영 주체는 정부였습니다.")).toBe(true);
    expect(found("지난해 수출 증가율은 32%", "지난해 수출 증가율은 32%였다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("해당 런타임은 Node.js", "해당 런타임은 Node.js였습니다.")).toBe(true);
    expect(found("이 회사의 주력 제품은 반도체", "이 회사의 주력 제품은 반도체였던 시절.")).toBe(true);
    expect(found("이 회사의 주력 제품은 반도체", "이 회사의 주력 제품은 반도체인데 지금은 아니다.")).toBe(
      true,
    );
    expect(found("이 회사의 주력 제품은 반도체", "이 회사의 주력 제품은 반도체였었다.")).toBe(false); // still closed
    // Rounds 6–8: a quote can never stop right before 만 (not a particle — it is also a numeral unit), and no
    // numeral unit (십 백 천 만 억 조 경) is a particle, so no number is cut before its unit. Quoting through 만 works.
    for (const [quote, page] of [
      ["총 투자 금액은 10", "총 투자 금액은 10만 달러입니다."],
      ["지난달 신규 가입자는 32", "지난달 신규 가입자는 32만 명이다."],
      ["해당 제품의 가격은 3", "해당 제품의 가격은 3만 원이다."],
      ["총 투자 금액은 1.5", "총 투자 금액은 1.5억 달러였다."],
      ["총 투자 금액은 천", "총 투자 금액은 천만 달러입니다."],
      ["지난달 신규 가입자는 십", "지난달 신규 가입자는 십만 명이다."],
      ["해당 제품의 가격은 삼", "해당 제품의 가격은 삼만 원이다."],
      ["지난달 신규 가입자는 이십", "지난달 신규 가입자는 이십만 명이다."],
      ["예상 피해액은 수천", "예상 피해액은 수천만 원입니다."],
      ["매년 방문객은 수십", "매년 방문객은 수십만 명이다."],
      ["해당 영상은 수백", "해당 영상은 수백만 회 재생됐다."],
      ["올해 매출은 무려 2", "올해 매출은 무려 2조 원이었다."],
      // The accepted limitation: also before 만 meaning "only".
      ["이번 작업은 전기 공사", "이번 작업은 전기 공사만 포함한다."],
      ["직원들은 오늘도 일", "직원들은 오늘도 일만 했다."],
      ["이번 주에는 이사", "이번 주에는 이사만 진행한다."],
      ["운영 환경에서는 Python 3.12", "운영 환경에서는 Python 3.12만 지원합니다."],
      ["이번 배포에서는 HTTP/2", "이번 배포에서는 HTTP/2만 허용합니다."],
      ["방화벽에서는 포트 443", "방화벽에서는 포트 443만 허용합니다."],
      ["이 계획은 자금", "이 계획은 자금만 있으면 된다."],
      ["올해 수출은 미국까지", "올해 수출은 미국까지만 늘었다."],
      ["올해 수출은 미국", "올해 수출은 미국까지만 늘었다."], // no 까지+만 either
    ])
      expect(found(quote!, page!), quote).toBe(false);
    for (const [quote, page] of [
      ["이번 작업은 전기 공사만", "이번 작업은 전기 공사만 포함한다."],
      // (Round 22: a number's whole clause.)
      ["총 투자 금액은 10만 달러입니다.", "총 투자 금액은 10만 달러입니다."],
      ["총 투자 금액은 천만", "총 투자 금액은 천만 달러입니다."], // 천만 has no digit: not numeric
      ["예상 피해액은 수천만", "예상 피해액은 수천만 원입니다."],
      ["운영 환경에서는 Python 3.12만 지원합니다.", "운영 환경에서는 Python 3.12만 지원합니다."],
      ["올해 수출은 미국까지만", "올해 수출은 미국까지만 늘었다."],
      ["올해 수출은 미국까지", "올해 수출은 미국까지도 늘었다."],
      ["올해 수출은 미국", "올해 수출은 미국까지도 늘었다."], // 까지+도
      ["올해 수출은 미국", "올해 수출은 미국에서는 늘었다."], // 에서+는
      ["수출 증가율은 무려 32로 집계됐다.", "수출 증가율은 무려 32로 집계됐다."],
      ["10월 반도체 수출이 늘었다.", "10월 반도체 수출이 늘었다."],
    ])
      expect(found(quote!, page!), quote).toBe(true);
    expect(found("지난달 신규 가입자는 3", "지난달 신규 가입자는 3명이었다.")).toBe(false); // 명 is not a particle
    expect(found("올해의 기준은 10", "올해의 기준은 10월이다.")).toBe(false); // 월 is not a particle
    // Not a particle, or a particle that runs on into more of the word.
    expect(found("이 설정은 유효", "이 설정은 유효하지 않습니다.")).toBe(false);
    // Only listed particles: a syllable outside the list fails even right before a boundary.
    expect(found("이 설정은 유효", "이 설정은 유효하, 그리고 끝.")).toBe(false);
    expect(found("이 기능은 사용", "이 기능은 사용불가 상태다.")).toBe(false);
    expect(found("10월 반도체 수", "10월 반도체 수출이 늘었다.")).toBe(false);
    expect(found("수출 증가율은 32%", "수출 증가율은 32%로써 확정됐다.")).toBe(false);
    expect(found("사용한 모델은 GPT-4", "사용한 모델은 GPT-4o이며 공개형이다.")).toBe(false);
    expect(found("공장 건물의 면적은 32m", "공장 건물의 면적은 32m²로 집계됐다.")).toBe(false);
    expect(found("10월 반도체 수출", "10월 반도체 수출이다1")).toBe(false);
  });

  it("a match neither starts nor ends inside a token (round 4)", () => {
    // The three review cases: the quote stops right before a superscript or subscript.
    expect(found("면적은 정확히 32m", "면적은 정확히 32m² 이었다.")).toBe(false);
    expect(found("넓이는 정확히 (10)", "넓이는 정확히 (10)² 이었다.")).toBe(false);
    expect(found("이 물질의 화학식은 H", "이 물질의 화학식은 H₂O 이다.")).toBe(false);
    // Modifier letters and marks count too; the start mirrors the end.
    expect(found("value was abcdefgh", "the value was abcdefghʰ ok")).toBe(false);
    // A combining mark that does not compose (x + U+0333) is part of the token.
    expect(found("value was abcdefgx", "the value was abcdefgx\u0333 ok")).toBe(false);
    expect(found("value was abcdefgx\u0333", "the value was abcdefgx\u0333 ok")).toBe(true);
    expect(found("conductor exports rose", "Semiconductor exports rose.")).toBe(false);
    expect(found("도체 수출이 전년 같은", "반도체 수출이 전년 같은 달.")).toBe(false);
    expect(found("% 늘었다고 밝혔다", "매출은 132% 늘었다고 밝혔다.")).toBe(false);
    expect(found("₂O 분자가 있었다", "그 안에 H₂O 분자가 있었다.")).toBe(false);
    // Positive controls: whole tokens, a Korean particle, a quote that ends its sentence.
    expect(found("면적은 정확히 32m²", "면적은 정확히 32m² 이었다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("이 물질의 화학식은 H₂O", "이 물질의 화학식은 H₂O 이다.")).toBe(false); // round 22: mid-clause / glued
    expect(found("10월 반도체 수출", "10월 반도체 수출이 늘었다.")).toBe(true);
    expect(found("수출이 크게 늘었다.", "수출이 크게 늘었다.[3] 업계는")).toBe(true);
    // Round 5: one closed rule at the end — no exception for a quote that ends a sentence.
    expect(found("Exports rose sharply.", "Exports rose sharply.²")).toBe(false);
    expect(found("Exports rose sharply.", "Exports rose sharply. Then")).toBe(true);
    // …but a full stop is not a sentence end inside a decimal.
    expect(found("성장률은 무려 3.", "성장률은 무려 3.5%였다.")).toBe(false);
    expect(found("성장률은 무려 3", "성장률은 무려 3.5%였다.")).toBe(false);
    expect(found("총 판매량은 무려 1", "총 판매량은 무려 1,234대였다.")).toBe(false);
  });

  it("at the stored body cap one check stays well inside one event-loop turn, and repeats hit the cache", () => {
    const base =
      "산업통상자원부는 10일 10월 반도체 수출이 전년 같은 달보다 32% 늘어난 142억 달러로 집계됐다. Exports “rose”. ";
    const body = base.repeat(Math.ceil(400_000 / base.length)).slice(0, 400_000);
    normalizeWithMap(base); // warm the character caches the first page would warm
    let t = performance.now();
    expect(findSnippet(body, "없는 구절이에요 정말로", "perf-key").found).toBe(false);
    const first = performance.now() - t;
    const normalized = verifyStats.normalized;
    t = performance.now();
    expect(findSnippet(body, "없는 다른 구절이에요", "perf-key").found).toBe(false);
    const again = performance.now() - t;
    expect(verifyStats.normalized).toBe(normalized + 1); // the snippet only: the page came from the cache
    // Measured 25–35 ms here (400k characters). Shared CI runners are several times slower (as in redact.test.ts):
    // there the caps only catch gross regressions.
    const slow = process.env.CI ? 4 : 1;
    expect(first).toBeLessThan(250 * slow);
    expect(again).toBeLessThan(25 * slow);
    // A changed body under the same key is normalised again, not served from the cache.
    expect(findSnippet(`${body} 끝에 붙인 새 문장입니다`, "끝에 붙인 새 문장입니다", "perf-key").found).toBe(
      true,
    );
  });

  it("composed and decomposed accents are the same text (round 2)", () => {
    const nfc = "Le café prices rose sharply in Paris.";
    expect(found("café prices rose sharply", nfc.normalize("NFD"))).toBe(true);
    expect(found("café prices rose sharply".normalize("NFD"), nfc)).toBe(true);
    expect(found("cafe prices rose sharply", nfc)).toBe(false);
  });

  it("a snippet must say something: fewer than 8 normalised characters prove nothing", () => {
    expect(findSnippet(BODY, "  “32%”  ")).toEqual({ found: false, reason: "too_short" });
    expect(findSnippet(BODY, "반도체 수출이")).toEqual({ found: false, reason: "too_short" });
    expect(normalizeSnippet("  “Hello  World” ")).toBe("Hello World");
  });
});

// ---- the store: scope from the token only ----------------------------------------------------------------------

function family(db: Db = createTestDb()) {
  const users = new UserStore(db, new AppEvents());
  const mom = users.create({ email: "mom@example.com", name: "엄마", role: "member", passwordHash: "x" });
  const dad = users.create({ email: "dad@example.com", name: "아빠", role: "admin", passwordHash: "x" });
  const conversations = new ConversationStore(db);
  const c = conversations.create(mom.id);
  const other = conversations.create(mom.id);
  const dads = conversations.create(dad.id);
  const store = new SourceStore(db);
  const page = (scope: { userId: string; conversationId: string; runId: string }, i = 0) => {
    const p = FIXTURE_PAGES[i]!;
    return store.addPage(scope, {
      url: p.url,
      finalUrl: p.url,
      title: p.title,
      site: p.site,
      publishedAt: p.publishedAt,
      contentType: "text/html",
      body: p.text,
      truncated: false,
    })!;
  };
  const run = (conversationId: string, userId = mom.id) => ({
    userId,
    conversationId,
    runId: crypto.randomUUID(),
  });
  return { db, users, mom, dad, c, other, dads, sources: store, page, run, cites: new CitationStore(db) };
}

// A number in the snippet: its whole clause (round 22, accepted limitation (h)).
const SNIP =
  "산업통상자원부는 10일 10월 반도체 수출이 전년 같은 달보다 32% 늘어난 142억 달러로 집계됐다고 밝혔다.";

describe("CitationStore (#25)", () => {
  it("verifies, numbers per run, and keeps the first number for the same snippet", () => {
    const f = family();
    const scope = f.run(f.c.id);
    const src = f.page(scope);
    const a = f.cites.cite(scope, { sourceId: src.id, snippet: SNIP });
    expect(a).toEqual({ n: 1, marker: "[1]", status: "verified", sourceId: src.id });
    // The same passage written differently: still one citation.
    expect(f.cites.cite(scope, { sourceId: src.id, snippet: `“${SNIP}”` }).n).toBe(1);
    const b = f.cites.cite(scope, { sourceId: src.id, snippet: "메모리 가격 회복이 증가를 이끌었다" });
    expect(b).toMatchObject({ n: 2, status: "verified" });
    const c = f.cites.cite(scope, { sourceId: src.id, snippet: "메모리 가격 하락이 감소를 불렀다" });
    expect(c).toMatchObject({ n: 3, status: "snippet_not_found" });
    // Another run of the same conversation numbers from 1 again.
    expect(f.cites.cite(f.run(f.c.id), { sourceId: src.id, snippet: SNIP }).n).toBe(1);
    const rows = f.cites.forRun(scope.runId);
    expect(rows.map((r) => [r.n, r.status, r.quote])).toEqual([
      [1, "verified", SNIP],
      [2, "verified", "메모리 가격 회복이 증가를 이끌었다"],
      [3, "snippet_not_found", null],
    ]);
    expect(rows[0]!.source?.id).toBe(src.id);
  });

  it("a retry of a citation that did not verify is checked again and keeps its number (round 15)", () => {
    const f = family();
    const scope = f.run(f.c.id);
    const body = (t: string) =>
      f.sources.addPage(scope, {
        url: `https://e.example/${encodeURIComponent(t)}`,
        finalUrl: `https://e.example/${encodeURIComponent(t)}`,
        title: "t",
        site: "e.example",
        contentType: "text/html",
        body: t,
        truncated: false,
      })!;
    for (const [page, bare, exact] of [
      // (Round 22: the exact form must reach the clause end, so these pages end the clause after the quote.)
      ["대표가 밝힌 목표: “올해 매출 목표는 100”.", "올해 매출 목표는 100", "“올해 매출 목표는 100”"],
      ["표에 적힌 값: “1,000,000”.", "1,000,000", "“1,000,000”"],
      ['그가 말한 목표: "내년 성장률 목표는 3.5".', "내년 성장률 목표는 3.5", '"내년 성장률 목표는 3.5"'],
    ]) {
      const src = body(page!);
      const first = f.cites.cite(scope, { sourceId: src.id, snippet: bare! });
      expect(first.status, bare).toBe("snippet_not_found");
      const retry = f.cites.cite(scope, { sourceId: src.id, snippet: exact! });
      expect(retry, exact).toEqual({ ...first, status: "verified" });
      // A verified entry is not checked again (and a later failing variant cannot downgrade it).
      expect(f.cites.cite(scope, { sourceId: src.id, snippet: bare! })).toEqual(retry);
      const row = f.cites.forRun(scope.runId).find((r) => r.n === first.n)!;
      expect(row.status).toBe("verified");
      expect(row.quote).not.toBeNull();
    }
    // A retry that still fails keeps the entry as it was.
    const src = body("다른 본문입니다 정말로.");
    const a = f.cites.cite(scope, { sourceId: src.id, snippet: "없는 구절입니다 정말" });
    expect(f.cites.cite(scope, { sourceId: src.id, snippet: "“없는 구절입니다 정말”" })).toEqual(a);
  });

  it("the duplicate key is case-sensitive: 100Mbps and 100MBps are two citations (round 10)", () => {
    const f = family();
    const scope = f.run(f.c.id);
    const src = f.page(scope);
    const a = f.cites.cite(scope, { sourceId: src.id, snippet: "회선의 최대 속도는 100Mbps" });
    const b = f.cites.cite(scope, { sourceId: src.id, snippet: "회선의 최대 속도는 100MBps" });
    expect([a.n, b.n]).toEqual([1, 2]);
    expect(f.cites.cite(scope, { sourceId: src.id, snippet: "“회선의 최대 속도는 100Mbps”" }).n).toBe(1);
  });

  it("a search result (no page text) is fetch_failed", () => {
    const f = family();
    const scope = f.run(f.c.id);
    const hit = f.sources.addSearchResult(scope, {
      provider: "test",
      url: "https://news.example/a",
      title: "제목",
      site: "news.example",
      snippet: SNIP,
    })!;
    expect(f.cites.cite(scope, { sourceId: hit.id, snippet: SNIP })).toMatchObject({
      status: "fetch_failed",
    });
  });

  it("another conversation's or another user's source is unknown_source, and its id is not kept", () => {
    const f = family();
    const mine = f.page(f.run(f.other.id));
    const dads = f.page(f.run(f.dads.id, f.dad.id));
    const scope = f.run(f.c.id);
    for (const id of [mine.id, dads.id, "made-up", crypto.randomUUID()]) {
      const r = f.cites.cite(scope, { sourceId: id, snippet: SNIP });
      expect(r, id).toMatchObject({ status: "unknown_source", sourceId: null });
    }
    expect(
      f.db
        .select()
        .from(citations)
        .all()
        .map((r) => r.sourceId),
    ).toEqual([null]);
    // A row of this conversation that is somehow another user's (the owner check is the second line).
    f.db.update(sources).set({ conversationId: f.c.id }).where(eq(sources.id, dads.id)).run();
    expect(f.cites.cite(f.run(f.c.id), { sourceId: dads.id, snippet: SNIP }).status).toBe("unknown_source");
  });

  it("a token whose user does not own the conversation registers nothing", () => {
    const f = family();
    const src = f.page(f.run(f.c.id));
    expect(() => f.cites.cite(f.run(f.c.id, f.dad.id), { sourceId: src.id, snippet: SNIP })).toThrow(
      CiteRefused,
    );
    expect(f.db.select().from(citations).all()).toEqual([]);
  });

  it("an earlier answer's source is cited again and checked again against the stored text", () => {
    const f = family();
    const src = f.page(f.run(f.c.id));
    expect(f.cites.cite(f.run(f.c.id), { sourceId: src.id, snippet: SNIP }).status).toBe("verified");
    // The stored text is what counts — not the earlier result.
    f.db.update(sources).set({ body: "다른 글" }).where(eq(sources.id, src.id)).run();
    expect(f.cites.cite(f.run(f.c.id), { sourceId: src.id, snippet: SNIP }).status).toBe("snippet_not_found");
    f.db.update(sources).set({ body: null }).where(eq(sources.id, src.id)).run();
    expect(f.cites.cite(f.run(f.c.id), { sourceId: src.id, snippet: SNIP }).status).toBe("fetch_failed");
  });

  it("refuses too short a snippet and more than the per-run limit", () => {
    const f = family();
    const scope = f.run(f.c.id);
    const src = f.page(scope);
    expect(() => f.cites.cite(scope, { sourceId: src.id, snippet: "32%" })).toThrow("cite_snippet_too_short");
    for (let i = 0; i < CITATION_LIMITS.perRun; i++)
      f.cites.cite(scope, { sourceId: src.id, snippet: `없는 구절 번호 ${i}입니다` });
    expect(() => f.cites.cite(scope, { sourceId: src.id, snippet: SNIP })).toThrow("cite_limit");
  });
});

// ---- the tools on our MCP server ---------------------------------------------------------------------------

describe("cite and sources_list on our MCP server (#25)", () => {
  function service(f: ReturnType<typeof family>) {
    const tokens = new McpTokens();
    const logs: Record<string, unknown>[] = [];
    const log = {
      info: (o: Record<string, unknown>, msg: string) => logs.push({ ...o, msg }),
      warn: (o: Record<string, unknown>, msg: string) => logs.push({ ...o, msg }),
      error: (o: Record<string, unknown>, msg: string) => logs.push({ ...o, msg }),
    };
    const svc = new McpService(tokens, f.users, {
      skills: [SELFTEST_SKILL],
      log: log as never,
      web: {
        sources: f.sources,
        citations: f.cites,
        worker: fixtureWebWorker(),
        fetchProxy: {
          endpoint: async () => ({ url: "http://127.0.0.1:9", port: 9 }) as never,
          close: async () => {},
        },
        searchProviders: [],
      },
    });
    closers.push(() => svc.close());
    const call = async (
      scope: { userId: string; conversationId: string; runId: string },
      tool: string,
      args: unknown,
      /** The token's tool limit (a 깊이 조사 step's, #273). */
      limits?: { tools: readonly string[] },
    ) => {
      const { url } = await svc.endpoint();
      const r = await callOurTool(url, tokens.issue(scope, undefined, limits), tool, args);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(r.content[0]!.text!) as Record<string, unknown>;
      } catch {
        body = { text: r.content[0]?.text }; // the MCP SDK's own input validation answers in words
      }
      return { isError: r.isError, body };
    };
    return { svc, call, logs };
  }

  it("fetch → cite in the token's conversation; other conversations' ids are unknown_source; logs hold codes only", async () => {
    const f = family();
    const { svc, call, logs } = service(f);
    expect(svc.toolNamesFor(f.mom.id)).toEqual([
      "echo_time",
      "web_fetch",
      "web_find",
      "sources_list",
      "cite",
      "skill_selftest",
    ]);
    const scope = f.run(f.c.id);
    const page = await call(scope, "web_fetch", { url: FIXTURE_PAGES[0]!.url });
    const sourceId = page.body.sourceId as string;
    const ok = await call(scope, "cite", { sourceId, snippet: SNIP });
    expect(ok).toMatchObject({
      isError: false,
      body: {
        n: 1,
        marker: "[1]",
        status: "verified",
        sourceId,
        site: "가나다 신문",
        url: FIXTURE_PAGES[0]!.url,
      },
    });
    // The same id through a token of another conversation (same user) and of another user.
    const elsewhere = await call(f.run(f.other.id), "cite", { sourceId, snippet: SNIP });
    expect(elsewhere.body).toMatchObject({ status: "unknown_source", sourceId: null });
    expect(elsewhere.body).not.toHaveProperty("url");
    const dad = await call(f.run(f.dads.id, f.dad.id), "cite", { sourceId, snippet: SNIP });
    expect(dad.body).toMatchObject({ status: "unknown_source", sourceId: null });
    // Strict input: no scope fields can be smuggled in.
    const smuggled = await call(f.run(f.other.id), "cite", {
      sourceId,
      snippet: SNIP,
      conversationId: f.c.id,
    });
    expect(smuggled.isError).toBe(true);
    const short = await call(scope, "cite", { sourceId, snippet: "32%" });
    expect(short).toEqual({ isError: true, body: { error: "cite_snippet_too_short" } });
    // A token for a conversation the user does not own.
    const notMine = await call(f.run(f.c.id, f.dad.id), "cite", { sourceId, snippet: SNIP });
    expect(notMine).toEqual({ isError: true, body: { error: "cite_not_allowed" } });

    const cites = logs.filter((l) => l.msg === "citation.finished").map((l) => sanitizeRecord(l));
    expect(cites.map((l) => l.citeCode)).toEqual([
      "verified",
      "unknown_source",
      "unknown_source",
      "cite_snippet_too_short",
      "cite_not_allowed",
    ]);
    const text = JSON.stringify(logs.map((l) => sanitizeRecord(l)));
    for (const secret of [sourceId, "반도체", "32%", FIXTURE_PAGES[0]!.url, "가나다"])
      expect(text).not.toContain(secret);
  });

  it("sources_list: this conversation's own sources, titles framed as external content", async () => {
    const f = family();
    const { call } = service(f);
    const scope = f.run(f.c.id);
    await call(scope, "web_fetch", { url: FIXTURE_PAGES[0]!.url });
    await call(f.run(f.other.id), "web_fetch", { url: FIXTURE_PAGES[1]!.url });
    const r = await call(f.run(f.c.id), "sources_list", {});
    const items = r.body.items as { sourceId: string; url: string; hasText: boolean }[];
    expect(items.map((i) => [i.url, i.hasText])).toEqual([[FIXTURE_PAGES[0]!.url, true]]);
    expect(r.body.content).toMatch(
      /^<external_content source="sources">\n\[1\] 10월 반도체 수출 32% 증가\n<\/external_content>$/,
    );
    expect(JSON.stringify(r.body.items)).not.toContain("반도체 수출 32% 증가"); // titles only inside the block
    const dad = await call(f.run(f.c.id, f.dad.id), "sources_list", {});
    expect(dad).toEqual({ isError: true, body: { error: "cite_not_allowed" } });
  });

  it("#383 C9: a page read in a run that may cite says how — fixed words beside the page, never the page's", async () => {
    const f = family();
    const { call } = service(f);
    const p = FIXTURE_PAGES[0]!;
    // (a) A chat run (its token limits no tool): one hint, beside the page's external-content block.
    const page = await call(f.run(f.c.id), "web_fetch", { url: p.url });
    expect(page.isError).toBe(false);
    const hint = page.body.hint as string;
    expect(hint).toBe(FETCH_CITE_HINT);
    expect(hint.length).toBeLessThanOrEqual(200);
    expect(Object.keys(page.body).filter((k) => k === "hint")).toHaveLength(1);
    expect(page.body.content as string).toContain("<external_content");
    expect(page.body.content as string).not.toContain(hint);
    // What it says: register with cite, write only the marker it returns, a number without a citation shows ⚠️.
    expect(hint).toContain("call cite");
    expect(hint).toContain("only the marker cite returns");
    expect(hint).toContain("no citation shows the user ⚠️");
    // Nothing of the page: no title, address, host, id or words of it.
    for (const v of [p.title, p.url, FIXTURE_HOST, page.body.sourceId as string, p.site, p.text.slice(0, 20)])
      expect(hint).not.toContain(v);
    // (b) A fetch that failed: its error as today, no hint.
    const failed = await call(f.run(f.c.id), "web_fetch", { url: `https://${FIXTURE_HOST}/none.html` });
    expect(failed.isError).toBe(true);
    expect(failed.body).not.toHaveProperty("hint");
    expect(Object.keys(failed.body)).toEqual(["error"]);
    // (c) A 깊이 조사 step's token (web_search, web_fetch and web_find only — no cite): the page, no hint.
    const step = await call(
      f.run(f.c.id),
      "web_fetch",
      { url: p.url },
      { tools: ["web_search", "web_fetch", "web_find"] },
    );
    expect(step.isError).toBe(false);
    expect(step.body.sourceId).toEqual(expect.any(String));
    expect(step.body).not.toHaveProperty("hint");
  });
});

// ---- the answer text: paragraphs, markers, the note -------------------------------------------------------

const kinds = (t: string) => citationUnits(t).map((u) => [u.kind, t.slice(u.start, u.end)]);

describe("paragraphs that need a citation", () => {
  it("headings, list lead-ins, disclaimers, rules and code are not checked; paragraphs, items and tables are", () => {
    const t = [
      "## 제목",
      "",
      "**굵은 제목**",
      "",
      "첫 문단이에요[1].",
      "",
      "주요 내용:",
      "- 첫째 항목[2]",
      "  이어지는 줄",
      "- 둘째 항목",
      "",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "---",
      "",
      "```",
      "x = [3]",
      "```",
      "",
      "※ 공개 자료를 바탕으로 했어요.",
      "",
      FINANCE_DISCLAIMER,
      "",
      "출처가 충분하지 않아요.",
    ].join("\n");
    expect(kinds(t)).toEqual([
      ["heading", "## 제목"],
      ["heading", "**굵은 제목**"],
      ["body", "첫 문단이에요[1]."],
      ["lead_in", "주요 내용:"],
      ["body", "- 첫째 항목[2]\n  이어지는 줄"],
      ["body", "- 둘째 항목"],
      ["body", "| a | b |\n|---|---|\n| 1 | 2 |"],
      ["rule", "---"],
      ["code", "```\nx = [3]\n```"],
      ["disclaimer", "※ 공개 자료를 바탕으로 했어요."],
      ["disclaimer", FINANCE_DISCLAIMER],
      ["disclaimer", "출처가 충분하지 않아요."],
    ]);
    // The code block's [3] is not a marker.
    expect(citationMarkers(t).map((m) => m.n)).toEqual([1, 2]);
    expect(uncitedUnits(t).map((r) => t.slice(r.start, r.end))).toEqual([
      "- 둘째 항목",
      "| a | b |\n|---|---|\n| 1 | 2 |",
    ]);
  });

  it("a disclaimer is only a pure disclaimer: mixed or factual short paragraphs are checked (review #97)", () => {
    for (const t of [
      "※ 반도체 수출은 32% 증가했다.",
      "※ 반도체 수출은 크게 늘었다.",
      "출처가 부족하지만 양산은 확정됐다.",
      "출처가 충분하지 않은데 양산은 확정됐다.",
      "출처가 충분하지 않아요. 양산은 2027년이에요.",
      "출처가 충분하지 않아요. 양산은 확정됐어요.",
      "※ 이 답변은 공개 보도를 바탕으로 했어요. 수출은 늘었어요.",
      `${FINANCE_DISCLAIMER} 삼성전자는 오를 거예요.`,
      "※ 이 답변은 수출이 32% 늘었다는 보도를 바탕으로 했어요.",
      "출처가 부족해요. 2개 기사뿐이에요.",
      // Round 2: prefixes of a notice that go on to state something.
      "출처가 부족합니다만 양산은 확정됐습니다.",
      "※ 최신 정보는 양산이 확정됐다는 소식입니다.",
      "출처가 충분하지 않은데요 양산은 확정됐어요.",
      "출처가 부족하지만요, 양산은 확정이에요.",
      "자료가 부족합니다만, 확인해 보세요.",
      "※ 참고용이지만 양산은 확정됐어요.",
      "공식 발표를 확인해 보니 양산은 확정이에요.",
    ])
      expect(kinds(t)[0]![0], t).toBe("body");
    for (const t of [
      "※ 이 답변은 공개 보도를 바탕으로 했어요.",
      "※ 참고용이에요.",
      "출처가 충분하지 않아요.",
      "출처가 충분하지 않아요. 공식 발표를 확인해 보세요.",
      "자료가 부족해요.",
      "출처가 충분하지 않습니다.",
      "공식 발표를 확인해 보세요.",
      `※ ${FINANCE_DISCLAIMER}`,
    ])
      expect(kinds(t)[0]![0], t).toBe("disclaimer");
  });

  it("sentence-end markers (answers without web tools)", () => {
    const ns = (t: string) => sentenceEndMarkers(t).map((m) => m.n);
    expect(ns("최신 수출은 32% 증가했다[1].")).toEqual([1]);
    expect(ns("늘었다.[2] 그리고")).toEqual([2]);
    expect(ns("늘었다[1][2]. 끝")).toEqual([1, 2]);
    expect(ns("늘었다[3]\n다음")).toEqual([3]);
    expect(ns("늘었다[3]  \n다음")).toEqual([3]);
    expect(ns("늘었다[3]\t")).toEqual([3]);
    // Round 3: prose after ASCII words at a line end is a marker; only expressions are indexing.
    expect(ns("Exports increased this year[1]  \n")).toEqual([1]);
    expect(ns("신제품 이름은 Galaxy Ultra[1]  \n다음")).toEqual([1]);
    // Round 4: a comma, a hyphen or `&` before the name is prose, not an expression.
    expect(ns("지원 운영체제는 Windows, Linux[1]\n")).toEqual([1]);
    expect(ns("사용한 모델은 GPT-4o[1]\n")).toEqual([1]);
    expect(ns("기준 지수는 S&P500[1]\n")).toEqual([1]);
    // Round 5: a dot is not an expression context (obj.items[1] at a prose line end is a marker too).
    expect(ns("해당 런타임은 Node.js[1]\n")).toEqual([1]);
    expect(ns("권장 버전은 Python 3.12[1]\n")).toEqual([1]);
    expect(ns("공식 사이트는 example.com[1]\n")).toEqual([1]);
    expect(ns("설정값은 obj.items[1]\n")).toEqual([1]);
    expect(ns("모델은 X1[2]")).toEqual([2]);
    expect(ns("Exports rose[4].")).toEqual([4]);
    for (const t of [
      "배열 a[1] 은 두 번째",
      "a[1].length",
      "x = a[1]\n",
      "`b[2]`.",
      "[1](http://x).",
      "m[1][2] = 3",
      // Round 3: expressions only.
      "y = foo(a[1]\n",
      "f(a[1]\n",
      "m[0][1]\n",
      "total += arr[2]  \n",
      "arr[idx[1]\n",
    ])
      expect(ns(t), t).toEqual([]);
  });

  it("the exclusions are narrow: a colon not before a list, a long 'not enough' paragraph and a long ※ text are body", () => {
    expect(kinds("결론은 이렇습니다:\n\n다음 문단")).toEqual([
      ["body", "결론은 이렇습니다:"],
      ["body", "다음 문단"],
    ]);
    const long = `출처가 충분하지 않지만 ${"반도체 수출은 크게 늘었다. ".repeat(6)}`;
    expect(kinds(long)[0]![0]).toBe("body");
    expect(kinds(`※ ${"가".repeat(300)}`)[0]![0]).toBe("body");
    expect(kinds("※ 참고용이에요. ".repeat(30))[0]![0]).toBe("body");
    // A lead-in of two lines is a paragraph.
    expect(kinds("첫 줄\n둘째 줄:\n- 항목")[0]![0]).toBe("body");
  });

  it("markers: [n] only — not a markdown link, a footnote or inline code", () => {
    expect(citationMarkers("a[1] b[12] c[1](http://x) d[^2] e[0] f[ 3 ]").map((m) => m.n)).toEqual([1, 12]);
    expect(citationMarkers("코드 `x[1]` 와 늘었다[2].").map((m) => m.n)).toEqual([2]);
  });
});

describe("citationNote", () => {
  const f = family();
  const scope = f.run(f.c.id);
  const src = f.page(scope);
  f.cites.cite(scope, { sourceId: src.id, snippet: SNIP });
  f.cites.cite(scope, { sourceId: src.id, snippet: "없는 구절을 인용했어요" });
  f.cites.cite(scope, { sourceId: "made-up", snippet: "아무 구절이나 적었어요" });
  const text = (t: string): MessagePart[] => [{ type: "text", text: t }];

  it("each marker with its server status; a marker no cite produced is unknown_source", () => {
    const note = citationNote(scope.runId, text("가[1]. 나[2]. 다[3]. 라[4]."), f.cites)!;
    expect(note.citations).toEqual([
      {
        n: 1,
        status: "verified",
        sourceId: src.id,
        title: FIXTURE_PAGES[0]!.title,
        site: "가나다 신문",
        url: FIXTURE_PAGES[0]!.url,
        publishedAt: FIXTURE_PAGES[0]!.publishedAt,
        quote: SNIP,
        // The citation row it stands for (#186 review 2차): the whole passage stays there, server-side.
        citationId: f.cites.forRun(scope.runId)[0]!.id,
      },
      expect.objectContaining({
        n: 2,
        status: "snippet_not_found",
        sourceId: src.id,
        quote: "없는 구절을 인용했어요",
      }),
      {
        n: 3,
        status: "unknown_source",
        sourceId: null,
        title: null,
        site: null,
        url: null,
        publishedAt: null,
        quote: null,
      },
      {
        n: 4,
        status: "unknown_source",
        sourceId: null,
        title: null,
        site: null,
        url: null,
        publishedAt: null,
        quote: null,
      },
    ]);
    expect(note.missing).toEqual([]);
    // Only verified reads as normal.
    expect(note.citations.map((c) => citationVerified(c.status))).toEqual([true, false, false, false]);
    expect(CITATION_STATUS_TEXT.verified).not.toContain("⚠️");
    for (const s of ["snippet_not_found", "fetch_failed", "unknown_source"] as const)
      expect(CITATION_STATUS_TEXT[s].startsWith("⚠️ ")).toBe(true);
  });

  it("#383 C3 (a): a note mixing every status — numbers come in registration order, unregistered ones are unknown", () => {
    const g = family();
    const run = g.run(g.c.id);
    const a = g.page(run, 0);
    const b = g.page(run, 1);
    const result = g.sources.addSearchResult(run, {
      provider: "duckduckgo",
      url: "https://example.com/result",
      title: "검색 결과",
      site: "example.com",
      snippet: "검색 결과의 요약이에요",
    })!;
    // Five rows: two verified, one not in its page, one made-up id (U2), one search result without page text.
    g.cites.cite(run, { sourceId: a.id, snippet: SNIP });
    g.cites.cite(run, { sourceId: b.id, snippet: "이는 선적 기준과 통관 기준의 차이 때문이다." });
    g.cites.cite(run, { sourceId: a.id, snippet: "없는 구절을 인용했어요" });
    g.cites.cite(run, { sourceId: "made-up", snippet: "아무 구절이나 적었어요" });
    g.cites.cite(run, { sourceId: result.id, snippet: "검색 결과의 요약이에요" });
    // `[6]` and `[9]` were never registered (U1).
    const note = citationNote(run.runId, text("가[1]. 나[2]. 다[3]. 라[4]. 마[5]. 바[6]. 사[9]."), g.cites)!;
    expect(note.citations.map((c) => [c.n, c.status])).toEqual([
      [1, "verified"],
      [2, "verified"],
      [3, "snippet_not_found"],
      [4, "unknown_source"],
      [5, "fetch_failed"],
      [6, "unknown_source"],
      [9, "unknown_source"],
    ]);
    // A made-up id and an unregistered number are stored alike: nothing tells them apart (spec, U1–U4).
    expect({ ...note.citations[3], n: 0 }).toEqual({ ...note.citations[5], n: 0 });
    expect(note.unbacked).toBeUndefined();
  });

  it("carry-over (#150): only for a run without citations of its own, checked again, never a file or another scope", () => {
    const later = f.run(f.c.id);
    const earlier = citationNote(scope.runId, text("가[1]. 나[2]. 다[3]."), f.cites)!.citations;
    const fileEntry = {
      n: 5,
      status: "verified" as const,
      sourceId: null,
      title: "보고서.pdf",
      site: "12쪽",
      url: null,
      publishedAt: null,
      quote: "파일의 구절이에요 열두 쪽",
    };
    const carry = {
      conversationId: f.c.id,
      userId: later.userId,
      previous: () => [...earlier, fileEntry],
    };
    const note = citationNote(later.runId, text("가[1]. 나[2]. 다[3]. 라[5]. 마[6]."), f.cites, carry)!;
    expect(note.citations.map((c) => [c.n, c.status, c.sourceId])).toEqual([
      [1, "verified", src.id],
      [2, "snippet_not_found", src.id],
      [3, "unknown_source", null],
      [5, "unknown_source", null],
      [6, "unknown_source", null],
    ]);
    expect(note.citations[0]).toEqual(earlier[0]);
    expect(CitationNotePart.parse(note)).toEqual(note);
    // The valid carry-over is a note with sources (not `unbacked`).
    expect(note.unbacked).toBeUndefined();
    // Another user's scope (the run's token user, not the conversation's owner): the carry-over fails — no source,
    // so no source note, only the marker flagged (`unbacked`, #185, review #190 1차).
    const stranger = { ...carry, userId: crypto.randomUUID() };
    expect(citationNote(later.runId, text("가[1]."), f.cites, stranger)).toEqual({
      type: "citation_note",
      citations: [expect.objectContaining({ n: 1, status: "unknown_source", sourceId: null, title: null })],
      missing: [],
      markers: [{ n: 1, start: 1, end: 4 }],
      unbacked: true,
    });
    // A run that cited something itself: its numbers are its own.
    const own = f.run(f.c.id);
    f.cites.cite(own, { sourceId: src.id, snippet: "메모리 가격 회복이 증가를 이끌었다" });
    expect(
      citationNote(own.runId, text("가[1]. 나[2]."), f.cites, carry)!.citations.map((c) => c.status),
    ).toEqual(["verified", "unknown_source"]);
    // One that searched or fetched (a tool that brings sources of its own), even without citing.
    const fetched: MessagePart[] = [
      { type: "tool_call", id: "t1", name: "mcp__agentlee__web_fetch", input: {} },
      ...text("가[1]."),
    ];
    expect(citationNote(f.run(f.c.id).runId, fetched, f.cites, carry)!.citations[0]!.status).toBe(
      "unknown_source",
    );
  });

  it("review #153 1: a run whose cite was refused (nothing registered) carries nothing over", () => {
    const earlier = citationNote(scope.runId, text("가[1]."), f.cites)!.citations;
    const carry = { conversationId: f.c.id, userId: scope.userId, previous: () => earlier };
    const refused = f.run(f.c.id);
    // `cite_snippet_too_short`: a call that registered no row.
    expect(() => f.cites.cite(refused, { sourceId: src.id, snippet: "짧다" })).toThrow(CiteRefused);
    expect(f.cites.forRun(refused.runId)).toEqual([]);
    for (const name of ["mcp__agentlee__cite", "cite", "mcp__agentlee__file_cite", "file_cite"]) {
      const parts: MessagePart[] = [
        { type: "tool_call", id: "t1", name, input: { sourceId: src.id, snippet: "짧다" } },
        { type: "tool_result", callId: "t1", output: { error: "cite_snippet_too_short" }, isError: true },
        ...text("가[1]."),
      ];
      expect(citationNote(refused.runId, parts, f.cites, carry)!.citations[0]!.status, name).toBe(
        "unknown_source",
      );
    }
    // The same answer without the call: carried over.
    expect(citationNote(refused.runId, text("가[1]."), f.cites, carry)!.citations[0]!.status).toBe(
      "verified",
    );
  });

  it("review #153 2: an answer with carried numbers is checked for paragraphs without one", () => {
    const earlier = citationNote(scope.runId, text("가[1]."), f.cites)!.citations;
    const carry = { conversationId: f.c.id, userId: scope.userId, previous: () => earlier };
    const t = "요약하면 수출이 늘었어요[1].\n\n반도체 가격도 두 배가 됐어요.";
    const note = citationNote(f.run(f.c.id).runId, text(t), f.cites, carry)!;
    expect(note.citations.map((c) => c.status)).toEqual(["verified"]);
    expect(note.missing.map((r) => t.slice(r.start, r.end))).toEqual(["반도체 가격도 두 배가 됐어요."]);
    // Nothing carried (no earlier note) and no source tool: the marker is flagged, no paragraph check, no sources.
    const none = { ...carry, previous: () => [] };
    expect(citationNote(f.run(f.c.id).runId, text(t), f.cites, none)).toMatchObject({
      citations: [expect.objectContaining({ n: 1, status: "unknown_source" })],
      missing: [],
      unbacked: true,
    });
  });

  it("recheck (#150): the source of this conversation and user only, its stored text looked at now", () => {
    const owner = { conversationId: f.c.id, userId: scope.userId };
    expect(f.cites.recheck(owner, { sourceId: src.id, snippet: SNIP })).toMatchObject({
      status: "verified",
      quote: SNIP,
      source: { id: src.id },
    });
    expect(f.cites.recheck(owner, { sourceId: src.id, snippet: "없는 구절을 인용했어요" })?.status).toBe(
      "snippet_not_found",
    );
    expect(f.cites.recheck(owner, { sourceId: src.id, snippet: "짧다" })?.status).toBe("snippet_not_found");
    expect(f.cites.recheck(owner, { sourceId: "made-up", snippet: SNIP })).toBeUndefined();
    expect(
      f.cites.recheck({ ...owner, userId: crypto.randomUUID() }, { sourceId: src.id, snippet: SNIP }),
    ).toBe(undefined);
    expect(
      f.cites.recheck({ ...owner, conversationId: crypto.randomUUID() }, { sourceId: src.id, snippet: SNIP }),
    ).toBe(undefined);
  });

  it("carry-over of a file citation (#186): by the earlier entry's citation row, checked again now — never by the text", () => {
    const rev = "b".repeat(64);
    const loc = { fileId: "file-1", fileRevision: rev, kind: "page" as const, page: 12 };
    const first = f.run(f.c.id);
    const A = "파일의 구절이에요 열두 쪽";
    const B = "모델이 보낸 구절이에요";
    f.cites.citeFile(first, { fileId: "file-1", snippet: A }, () => ({
      status: "verified",
      quote: A,
      locator: loc,
      unitHash: "unit-hash-1",
    }));
    f.cites.citeFile(first, { fileId: "file-1", snippet: B }, () => ({
      status: "snippet_not_found",
      quote: null,
      locator: null,
    }));
    const forRun = (runId: string) =>
      f.cites.forRun(runId).map((r) => ({ ...r, file: { id: "file-1", name: "보고서.pdf" } }));
    const store = { forRun, recheck: f.cites.recheck.bind(f.cites), rowFor: f.cites.rowFor.bind(f.cites) };
    const earlier = citationNote(first.runId, text("가[1]. 나[2]."), store)!.citations;
    expect(earlier.map((c) => [c.n, c.status, c.fileId, typeof c.citationId])).toEqual([
      [1, "verified", "file-1", "string"],
      [2, "snippet_not_found", "file-1", "string"],
    ]);
    expect(JSON.stringify(earlier)).not.toContain('"snippet"');
    const asked: { fileId: string; snippet: string; locator?: unknown }[] = [];
    let now: "verified" | "snippet_not_found" | "fetch_failed" | "gone" = "verified";
    const recheckFile: NonNullable<CitationCarry["recheckFile"]> = (sc, input) => {
      expect(sc).toMatchObject({ conversationId: f.c.id, userId: scope.userId });
      asked.push(input);
      if (now === "gone") return undefined;
      return now === "verified"
        ? { status: "verified", quote: input.snippet, locator: loc, file: { name: "보고서.pdf" } }
        : { status: now, quote: null, locator: null, file: { name: "보고서.pdf" } };
    };
    // An entry no row stands for (made up, or stored before ids without a run to look in): not carried.
    const orphan: CitationEntry = { ...earlier[0]!, n: 3, citationId: undefined };
    const previous = () => [...earlier, orphan];
    const carry = { conversationId: f.c.id, userId: scope.userId, previous, recheckFile };
    const t = "요약하면 쓰레기를 치웠어요[1]. 학교도 함께했어요[2]. 다른 말이에요[3].";
    const note = citationNote(f.run(f.c.id).runId, text(t), store, carry)!;
    expect(CitationNotePart.parse(note)).toEqual(note);
    expect(note.unbacked).toBeUndefined();
    expect(note.citations.map((c) => [c.n, c.status, c.fileId, c.site, c.locator?.page])).toEqual([
      [1, "verified", "file-1", "12쪽", 12],
      [2, "verified", "file-1", "12쪽", 12],
      [3, "unknown_source", undefined, null, undefined],
    ]);
    // Carried entries name the row they were carried from (a later answer carries them on).
    expect(note.citations.slice(0, 2).map((c) => c.citationId)).toEqual(earlier.map((c) => c.citationId));
    // The passage checked is the row's own (never a guess from the sentence), the earlier place first.
    expect(asked).toEqual([
      // With the unit's hash of a verified row (#186 review 4차: what the file recheck compares).
      { fileId: "file-1", snippet: A, locator: loc, unitHash: "unit-hash-1" },
      { fileId: "file-1", snippet: B, locator: undefined, unitHash: null },
    ]);
    // The file's text changed / being extracted again: carried, with ⚠️ — no place claimed, the quote kept.
    for (const status of ["snippet_not_found", "fetch_failed"] as const) {
      now = status;
      const c = citationNote(f.run(f.c.id).runId, text("가[1]."), store, carry)!.citations[0]!;
      expect([c.status, c.fileId, c.site, c.locator, c.quote]).toEqual([
        status,
        "file-1",
        null,
        undefined,
        A,
      ]);
      expect(citationVerified(c.status)).toBe(false);
    }
    // The file is gone (or not this conversation's/user's any more): not carried — no sources, the marker flagged.
    now = "gone";
    expect(citationNote(f.run(f.c.id).runId, text("가[1]."), store, carry)).toMatchObject({
      citations: [{ n: 1, status: "unknown_source", sourceId: null }],
      unbacked: true,
    });
    now = "verified";
    // Another user's scope: the row is not theirs — not carried.
    expect(
      citationNote(f.run(f.c.id).runId, text("가[1]."), store, { ...carry, userId: crypto.randomUUID() })!
        .citations[0]!.status,
    ).toBe("unknown_source");
    // #202 review 3차: a part that ends with a closed math block does not take in the next part (the screen renders
    // each part on its own) — the next part's [1] is a marker and is carried, checked again once.
    const askedBefore = asked.length;
    const twoParts: MessagePart[] = [
      { type: "text", text: "$$\na=b\n$$" },
      { type: "text", text: "신청은 마감됐어요[1].\n\n다른 사실이에요." },
    ];
    // #370 C8: the same parts with a raw U+FEFF at each one's start read the same (review 10).
    expectSameWithBom(twoParts);
    const split = citationNote(f.run(f.c.id).runId, twoParts, store, carry)!;
    expect(split.citations.map((c) => [c.n, c.status])).toEqual([[1, "verified"]]);
    expect(asked.length).toBe(askedBefore + 1);
    expect(split.missing).toHaveLength(1);
    // Review 6차: in a carried answer only its markers count — `x = a[2]` (no marker) covers no table.
    const tbl = "| a |\n|---|\n| 1 |";
    for (const t of [
      `결론이에요[1].\n\nx = a[2]\n\n${tbl}`,
      `결론이에요[1].\n\n## 표\n\n${tbl}\n\n출처: x = a[2]`,
    ]) {
      const n = citationNote(f.run(f.c.id).runId, text(t), store, carry)!;
      expect(n.citations.map((c) => c.n)).toEqual([1]);
      expect(
        n.missing.map((r) => t.slice(r.start, r.end)),
        t,
      ).toContain(tbl);
    }
    // Without a recheck the file citation is not carried.
    const { recheckFile: _r, ...bare } = carry;
    void _r;
    expect(citationNote(f.run(f.c.id).runId, text("가[1]."), store, bare)!.citations[0]!.status).toBe(
      "unknown_source",
    );
    // An entry stored before ids (review 3차): never carried, whatever rows its answer had.
    const legacy = earlier.map(({ citationId: _id, ...e }) => (void _id, e));
    expect(
      citationNote(f.run(f.c.id).runId, text("가[1]."), store, { ...carry, previous: () => legacy })!
        .citations[0]!.status,
    ).toBe("unknown_source");
    // A run that read, searched, listed or cited (its own numbers): no carry.
    for (const name of ["mcp__agentlee__file_search", "file_read", "file_list", "mcp__agentlee__file_cite"]) {
      const parts: MessagePart[] = [{ type: "tool_call", id: "t1", name, input: {} }, ...text("가[1].")];
      asked.length = 0;
      const c = citationNote(f.run(f.c.id).runId, parts, store, carry)!.citations[0]!;
      expect([c.status, c.fileId], name).toEqual(["unknown_source", undefined]);
      expect(asked, name).toEqual([]);
    }
  });

  it("review #186 2차: a passage that cannot be kept whole is refused before it is compared; a row that may be cut is never carried", () => {
    const run = f.run(f.c.id);
    // 481 code points, 511 UTF-16 units (zod's max counts code points): refused, never cut and compared.
    const long = `${"😀".repeat(30)}${"가".repeat(451)}`;
    expect(long.length).toBeGreaterThan(CITATION_LIMITS.snippet);
    expect(() => f.cites.cite(run, { sourceId: src.id, snippet: long })).toThrow("cite_snippet_too_long");
    expect(() =>
      f.cites.citeFile(run, { fileId: "file-1", snippet: long }, () => {
        throw new Error("never compared");
      }),
    ).toThrow("cite_snippet_too_long");
    expect(f.cites.forRun(run.runId)).toEqual([]);
    // The tool schemas count the same units.
    // The tool schemas count the same units: 500 passes, 501 does not (one id per tool — the schemas are strict).
    const ok = "가".repeat(CITATION_LIMITS.snippet);
    for (const [tool, input] of [
      [CITE_TOOL, { sourceId: "s" }],
      [FILE_CITE_TOOL, { fileId: "f" }],
    ] as const) {
      const schema = z.strictObject(tool.input);
      expect(schema.safeParse({ ...input, snippet: ok }).success, tool.name).toBe(true);
      expect(schema.safeParse({ ...input, snippet: `${ok}😀` }).success, tool.name).toBe(false);
      expect(schema.safeParse({ ...input, snippet: long }).success, tool.name).toBe(false);
      expect(tool.description, tool.name).toContain("at most 500 UTF-16 units");
    }
    // A row stored before (review 3차: not marked complete — its snippet may have been cut, then masked to any
    // length): never carried, whatever its length.
    const old = f.run(f.c.id);
    f.cites.cite(old, { sourceId: src.id, snippet: SNIP });
    const row = f.cites.forRun(old.runId)[0]!;
    expect(row.complete).toBe(true);
    const scopeOf = { conversationId: f.c.id, userId: old.userId };
    expect(f.cites.rowFor(scopeOf, row.id)?.id).toBe(row.id);
    f.db.update(citations).set({ complete: false }).where(eq(citations.id, row.id)).run();
    expect(f.cites.rowFor(scopeOf, row.id)).toBeUndefined();
    const earlier = citationNote(old.runId, text("가[1]."), f.cites)!.citations;
    const carry = { conversationId: f.c.id, userId: old.userId, previous: () => earlier };
    expect(citationNote(f.run(f.c.id).runId, text("가[1]."), f.cites, carry)).toMatchObject({
      citations: [{ status: "unknown_source" }],
      unbacked: true,
    });
  });

  it("review #186 1차: a run that called file_list or sources_list carries nothing — list item [1] is not the earlier [1]", () => {
    const earlier = citationNote(scope.runId, text("가[1]."), f.cites)!.citations;
    const carry = { conversationId: f.c.id, userId: scope.userId, previous: () => earlier };
    expect(citationNote(f.run(f.c.id).runId, text("가[1]."), f.cites, carry)!.citations[0]!.status).toBe(
      "verified",
    );
    for (const name of [
      "mcp__agentlee__file_list",
      "file_list",
      "mcp__agentlee__sources_list",
      "sources_list",
    ]) {
      const parts: MessagePart[] = [{ type: "tool_call", id: "t1", name, input: {} }, ...text("가[1].")];
      expect(citationNote(f.run(f.c.id).runId, parts, f.cites, carry)!.citations[0]!.status, name).toBe(
        "unknown_source",
      );
    }
  });

  it("fits the shared schema even with long titles and quotes of characters outside the BMP", () => {
    const s2 = f.run(f.c.id);
    const emoji = "😀".repeat(400);
    const row = f.sources.addPage(s2, {
      url: "https://e.example/x",
      finalUrl: "https://e.example/x",
      title: emoji,
      site: emoji,
      contentType: "text/html",
      body: `${"😀".repeat(250)} 끝`,
      truncated: false,
    })!;
    f.cites.cite(s2, { sourceId: row.id, snippet: "😀".repeat(250) });
    const note = citationNote(s2.runId, text("가[1]."), f.cites)!;
    expect(note.citations[0]!.status).toBe("verified");
    expect(CitationNotePart.parse(note)).toEqual(note);
    expect(note.citations[0]!.quote).toBe("😀".repeat(250));
  });

  it("marks the body paragraphs without a marker", () => {
    const t = "## 요약\n\n가[1].\n\n나는 출처가 없어요.\n\n※ 참고용이에요.";
    const note = citationNote(scope.runId, text(t), f.cites)!;
    expect(note.missing.map((r) => t.slice(r.start, r.end))).toEqual(["나는 출처가 없어요."]);
  });

  it("a progress note is the short, figure-free text right before a tool call (#202: by position)", () => {
    const call: MessagePart[] = [
      { type: "tool_call", id: "t", name: "web_fetch", input: {} },
      { type: "tool_result", callId: "t", output: {}, isError: false },
    ];
    const missingOf = (parts: MessagePart[]) => {
      // #370 C8: the same answer with a raw U+FEFF at each text part's start reads the same (review 9).
      expectSameWithBom(parts);
      const t = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
      return citationNote(scope.runId, parts, f.cites)!.missing.map((r) => t.slice(r.start, r.end));
    };
    // By position (#202, user decision 2026-11-19): the text right before a tool call, short, no figure — whatever
    // it says (a fact too: the accepted residual risk).
    for (const note of [
      "자료를 찾아 비교해 볼게요.",
      "Let me search for that.",
      "반도체 수출은 늘었어요.",
      "수출이 늘었어요. 더 찾아볼게요.",
    ])
      expect(missingOf([...text(`${note}\n\n`), ...call, ...text("가[1].")]), note).toEqual([]);
    // A figure, a marker-like `[n]`, over 160 characters, or not right before the call: checked.
    expect(missingOf([...text("2026년 자료를 찾아볼게요.\n\n"), ...call, ...text("가[1].")])).toHaveLength(1);
    expect(
      missingOf([...text(`${"자료를 찾아 볼게요. ".repeat(20)}\n\n`), ...call, ...text("가[1].")]),
    ).toHaveLength(1);
    expect(
      missingOf([...text("반도체 수출은 늘었어요.\n\n자료를 찾아 볼게요.\n\n"), ...call, ...text("가[1].")]),
    ).toEqual(["반도체 수출은 늘었어요."]);
    expect(missingOf([...call, ...text("가[1].\n\n더 찾아볼게요.")])).toEqual(["더 찾아볼게요."]);
  });

  describe("#202: the production shape — an attachment answer with a table, a list, progress notes, opinions, an offer", () => {
    const read = (id: string): MessagePart[] => [
      { type: "tool_call", id, name: "mcp__agentlee__file_read", input: { fileId: "f1" } },
      { type: "tool_result", callId: id, output: {}, isError: false },
    ];
    const ANSWER = [
      "## 이용 안내 요약",
      "",
      "2025년 간선 평균 배차 간격은 12.3분이었어요[1].",
      "",
      "아래는 노선별 요금이에요[2]:",
      "",
      "| 노선 | 구간 | 요금 |",
      "|---|---|---|",
      "| 간선 | 시내 | 1500 |",
      "| 지선 | 시내 | 1200 |",
      "",
      "- **간선:** 배차 간격이 길어요[3]",
      "- **지선:** 환승 할인이 있어요",
      "",
      "| 구분 | 2025 | 2026 |",
      "| --- | --- | --- |",
      "| 운행 대수 | 30 | 28 |",
      "",
      "출처: 2026 시행계획[4]",
      "",
      "심야버스 운행 대수는 2026년에 5대 줄었어요.",
      "",
      "노선별 배차 간격은 다음과 같아요.",
      "",
      "노선 | 간격",
      "--- | ---",
      "간선 | 10",
      "",
      "제 판단으로는 간선이 가장 현실적인 선택이에요. 요금이 2.0배여도 감당할 만하다는 게 제 추정이에요.",
      "",
      "- **추천:** 제 생각에는 간선 위주로 이용하시는 게 좋아요.",
      "",
      "간선을 이용하는 게 좋아요.",
      "",
      "원하시면 노선별로 더 자세히 비교해 드릴게요. 어느 노선이 더 궁금하세요?",
    ].join("\n");
    const parts: MessagePart[] = [
      ...text("첨부하신 요금 파일을 읽어 볼게요.\n\n"),
      ...read("r1"),
      ...text("엑셀 두 개를 다 읽었어요. 이제 노선별 요금 시트를 확인하고 있어요.\n\n"),
      ...read("r2"),
      ...text(ANSWER),
    ];
    const missingOf = (ps: MessagePart[]) => {
      // #370 C8: the same answer with a raw U+FEFF at each text part's start reads the same (review 9).
      expectSameWithBom(ps);
      const t = ps.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
      return citationNote(crypto.randomUUID(), ps, f.cites)!.missing.map((r) => t.slice(r.start, r.end));
    };

    it("only the factual paragraphs without a marker are flagged; a table is one unit", () => {
      expect(missingOf(parts)).toEqual([
        "- **지선:** 환승 할인이 있어요",
        "심야버스 운행 대수는 2026년에 5대 줄었어요.",
        "노선별 배차 간격은 다음과 같아요.",
        // A table no marker covers: flagged once, as a whole (rows without a leading `|` too).
        "노선 | 간격\n--- | ---\n간선 | 10",
        // Advice that does not say it is an opinion is still checked (the instructions ask to say so).
        "간선을 이용하는 게 좋아요.",
      ]);
    });

    it("conservative: anything stating something is still flagged", () => {
      // Right before a tool call, a figure makes it a statement to check.
      expect(
        missingOf([...read("a"), ...text("시트 2개를 다 읽었어요.\n\n"), ...read("b"), ...text("가[1].")]),
      ).toEqual(["시트 2개를 다 읽었어요."]);
      // The same note after the last tool call is the answer: checked.
      expect(missingOf([...read("a"), ...text("가[1].\n\n엑셀을 다 읽었어요.")])).toEqual([
        "엑셀을 다 읽었어요.",
      ]);
      // An opinion paragraph with a sentence that does not say so, or framing in other words: checked.
      for (const p of [
        "제 판단으로는 간선이 나아요. 지선 요금은 환승 할인이 있어요.",
        "간선이 유리해요. 제 추정이에요.",
        "간선이 유리하다고 봐요.",
      ])
        expect(missingOf([...read("a"), ...text(`가[1].\n\n${p}`)]), p).toEqual([p]);
      // An offer that is not the end, or one that states something.
      expect(
        missingOf([...read("a"), ...text("원하시면 더 비교해 드릴게요.\n\n심야 노선은 없어요.\n\n가[1].")]),
      ).toEqual(["원하시면 더 비교해 드릴게요.", "심야 노선은 없어요."]);
      for (const p of [
        "A노선은 심야 운행이 없는데 괜찮으세요?",
        "배차 간격이 열두 분이에요. 더 볼까요?",
        "2대 더 늘려요, 이용해 볼까요?",
      ])
        expect(missingOf([...read("a"), ...text(`가[1].\n\n${p}`)]), p).toEqual([p]);
      // A table: a marker elsewhere in the paragraph before, or a short cited sentence after that is no caption.
      const table = "| a | b |\n|---|---|\n| 1 | 2 |";
      expect(
        missingOf([...read("a"), ...text(`자료는 시행계획이에요[1]. 아래 표를 보세요.\n\n${table}`)]),
      ).toEqual([table]);
      expect(missingOf([...read("a"), ...text(`${table}\n\n그래서 간선이 유리해요[1].`)])).toEqual([table]);
    });

    it("review 1차: facts in progress-like, opinion-like and offer-like shapes stay flagged", () => {
      // A sentence without the framing, bold or glued to the one before; a lone mark.
      for (const p of [
        "제 판단으로는 간선이 유리해요. **올해 신청은 끝났습니다.**",
        "제 판단으로는 간선이 유리해요.올해 신청은 끝났습니다.",
        "**제 판단으로는 간선이 유리해요.** 올해 신청은 끝났습니다.",
        "- **올해 신청은 끝났습니다.** 제 판단으로는 간선이 유리해요.",
      ])
        expect(missingOf([...read("a"), ...text(`가[1].\n\n${p}`)]), p).toEqual([p]);
      // Framed in every sentence, a numbered item or a labelled one: an opinion.
      for (const p of [
        "1. 제 생각에는 간선이 나아요.",
        "- **추천:** 제 생각에는 간선이 나아요.",
        "제 판단으로는 간선이 유리해요.지선은 불편하다는 게 제 추정이에요.",
      ])
        expect(missingOf([...read("a"), ...text(`가[1].\n\n${p}`)]), p).toEqual([]);
      // An offer glued to a statement.
      expect(missingOf([...read("a"), ...text("가[1].\n\n올해 신청이 마감되었습니다.더 볼까요?")])).toEqual([
        "올해 신청이 마감되었습니다.더 볼까요?",
      ]);
    });

    it("review 1차: a GFM table is one unit (rows without an outer `|` too); a table before is not a sentence before", () => {
      const mixed = "노선 | 대수\n|---|---|\n간선 | 30\n지선 | 20";
      expect(missingOf([...read("a"), ...text(`운행 대수는 아래와 같아요[1].\n\n${mixed}`)])).toEqual([]);
      expect(missingOf([...read("a"), ...text(`${mixed}\n\n가[1].`)])).toEqual([mixed]);
      // Two tables in a row: the first one's last cell does not cover the second.
      const price = "| 품목 | 가격 |\n|---|---|\n| 사과 | 1000[1] |";
      const buses = "| 노선 | 대수 |\n|---|---|\n| 간선 | 2 |";
      expect(missingOf([...read("a"), ...text(`${price}\n\n${buses}`)])).toEqual([buses]);
      // The sentence right before: glued sentences are two — only the last one counts.
      const table = "| a | b |\n|---|---|\n| 1 | 2 |";
      expect(
        missingOf([...read("a"), ...text(`자료는 시행계획이에요[1].아래 표를 보세요.\n\n${table}`)]),
      ).toEqual([table]);
    });

    it("review 2차: one sentence boundary everywhere", () => {
      // A sentence glued after punctuation is a sentence, a digit or a letter next.
      for (const p of [
        "제 판단으로는 간선이 유리해요.2027년 신청은 끝났습니다.",
        "제 판단으로는 간선이 유리해요!30명이 탑승했습니다.",
        "제 판단으로는 간선이 유리해요.KTX도 같아요.",
      ])
        expect(missingOf([...read("a"), ...text(`가[1].\n\n${p}`)]), p).toEqual([p]);
      // Not a boundary: a period inside a word or a number.
      for (const p of ["제 생각에는 Node.js가 적합해요.", "제 판단으로는 3.5시간이면 충분해요."])
        expect(missingOf([...read("a"), ...text(`가[1].\n\n${p}`)]), p).toEqual([]);
      // The sentence right before a table: the last one, glued to a digit; closing emphasis belongs to it.
      const table = "| a | b |\n|---|---|\n| 1 | 2 |";
      expect(
        missingOf([...read("a"), ...text(`이용자가 늘었어요[1].2027년 기준은 다음과 같아요.\n\n${table}`)]),
      ).toEqual([table]);
      expect(missingOf([...read("a"), ...text(`**요금은 다음과 같아요[1].**\n\n${table}`)])).toEqual([]);
    });

    it("review 2차: the blocks are the renderer's — table shapes, CRLF, HTML after a table", () => {
      const lead = "요금은 아래와 같아요[1].\n\n";
      for (const t of [
        "| a | b |\n|-|-|\n| 1 | 2 |",
        "a | b\n-|-\n1 | 2",
        "| a | b |\r\n|---|---|\r\n| 1 | 2 |",
        "운행 대수\n|---|\n30대",
      ])
        expect(missingOf([...read("a"), ...text(lead + t)]), JSON.stringify(t)).toEqual([]);
      // CRLF: ranges are offsets of the text as stored.
      const crlf = "가[1].\r\n\r\n나는 출처가 없어요.\r\n";
      expect(missingOf([...read("a"), ...text(crlf)])).toEqual(["나는 출처가 없어요."]);
      // Raw HTML right after a cited table is its own block (shown as text outside the table): checked.
      expect(
        missingOf([...read("a"), ...text(`${lead}| a |\n|---|\n| 1 |\n<div>추가 운행은 없습니다.</div>`)]),
      ).toEqual(["<div>추가 운행은 없습니다.</div>"]);
    });

    it("review 3차: each text part is parsed on its own, as the screen renders it — in every branch", () => {
      const math = "가[1].\n\n$$\na=b\n$$";
      const after = "신청은 마감됐어요[1].\n\n다른 사실이에요.";
      const fetch: MessagePart[] = [
        { type: "tool_call", id: "w", name: "mcp__agentlee__web_fetch", input: {} },
        { type: "tool_result", callId: "w", output: {}, isError: false },
      ];
      const offsetOfSecond = math.length + after.indexOf("[1]");
      // No tool (#185): the second part's [1] is a marker — an unbacked note flags it.
      // #370 C8: every answer here, with a raw U+FEFF at each part's start, reads the same (review 10).
      expectSameWithBom([...text(math), ...text(after)]);
      const none = citationNote(crypto.randomUUID(), [...text(math), ...text(after)], f.cites)!;
      expect(none.unbacked).toBe(true);
      expect(none.markers.map((m) => m.start)).toContain(offsetOfSecond);
      // A file read and a web fetch between the parts: the marker found, the next paragraph flagged.
      for (const tool of [read("r"), fetch]) {
        const ps = [...text(math), ...tool, ...text(after)];
        expectSameWithBom(ps);
        const t = math + after;
        const note = citationNote(crypto.randomUUID(), ps, f.cites)!;
        expect(note.markers.map((m) => m.start)).toContain(offsetOfSecond);
        expect(note.missing.map((r) => t.slice(r.start, r.end))).toEqual(["다른 사실이에요."]);
      }
      // A table that ends a part does not take in the next part's paragraph.
      expect(missingOf([...text("| a |\n|---|\n| 1[1] |"), ...read("r"), ...text("새 사실이에요.")])).toEqual(
        ["새 사실이에요."],
      );
      // A paragraph a tool call cuts mid-sentence stays one unit (as before): its marker after the call covers it.
      expect(missingOf([...text("앞 문장이고 "), ...read("r"), ...text("뒤 문장이에요[1].")])).toEqual([]);
      // A part that ends a sentence before the call is its own paragraph (as the screen shows it): right before the
      // call, short and figure-free, it is a progress note; with a figure it is checked.
      expect(missingOf([...text("앞 문장이에요.\n"), ...read("r"), ...text("뒤 문장이에요[1].")])).toEqual(
        [],
      );
      expect(
        missingOf([...text("좌석은 30석이에요.\n"), ...read("r"), ...text("뒤 문장이에요[1].")]),
      ).toEqual(["좌석은 30석이에요."]);
    });

    it("review 3차: full-width stop, footnotes", () => {
      // `．` (U+FF0E) ends a sentence: an opinion with a fact after it, and the sentence right before a table.
      const p = "제 판단으로는 간선이 유리해요．2027년 신청은 끝났습니다.";
      expect(missingOf([...read("a"), ...text(`가[1].\n\n${p}`)])).toEqual([p]);
      const table = "| a | b |\n|---|---|\n| 1 | 2 |";
      expect(
        missingOf([...read("a"), ...text(`이용자가 늘었어요[1]．기준은 다음과 같아요.\n\n${table}`)]),
      ).toEqual([table]);
      // A footnote nothing refers to is not shown: no unit, and its [1] covers no table after it.
      const hidden = "[^unused]: 다른 자료라고 합니다[1].";
      const shown = "| 노선 | 대수 |\n|---|---|\n| 일반 | 30대 |";
      expect(missingOf([...read("a"), ...text(`## 운행\n\n${hidden}\n\n${shown}`)])).toEqual([shown]);
      expect(missingOf([...read("a"), ...text(`가[2].\n\n[^unused]: 출처 없는 각주예요.`)])).toEqual([]);
      // A shown footnote is checked, but its text does not cover a body table (nor the reverse).
      const withRef = `가[2].[^1]\n\n[^1]: 각주의 사실이에요[1].\n\n${shown}`;
      expect(missingOf([...read("a"), ...text(withRef)])).toEqual([shown]);
      expect(missingOf([...read("a"), ...text(`가[2].[^1]\n\n[^1]: 각주의 사실이에요.`)])).toEqual([
        "각주의 사실이에요.",
      ]);
    });

    it("review 4차 / user decision: the issue's own progress note passes; tables by the screen's order; inline math; footnotes", () => {
      const between = (note: string) =>
        missingOf([...read("a"), ...text(`${note}\n\n`), ...read("b"), ...text("가[1].")]);
      for (const note of [
        "엑셀 두 개를 다 읽었어요. 이제 노선별 요금 시트를 확인하고 있어요.",
        "엑셀 두 개를 다 읽었어요.",
        "이제 노선별 요금 시트를 확인하고 있어요.",
        // The accepted residual risk (user decision 2026-11-19): a short, figure-free fact right before a tool call.
        "구청 역시 요금표를 다시 검토하고 있어요.",
      ])
        expect(between(note), note).toEqual([]);
      // The same sentence anywhere else is checked: the last paragraph, or followed by more text before the call.
      const fact = "구청 역시 요금표를 다시 검토하고 있어요.";
      expect(missingOf([...read("a"), ...text(`가[1].\n\n${fact}`)])).toEqual([fact]);
      expect(
        missingOf([
          ...read("a"),
          ...text(`${fact}\n\n자료를 더 볼게요.\n\n`),
          ...read("b"),
          ...text("가[1]."),
        ]),
      ).toEqual([fact]);
      // With a figure: checked even right before the call.
      expect(
        missingOf([
          ...read("a"),
          ...text("구청은 2027년 요금표를 검토하고 있어요.\n\n"),
          ...read("b"),
          ...text("가[1]."),
        ]),
      ).toEqual(["구청은 2027년 요금표를 검토하고 있어요."]);
      const table = "| 노선 | 대수 |\n|---|---|\n| 일반 | 30대 |";
      // A tool row between the sentence and the table: the sentence is not the one right before it on the screen.
      expect(
        missingOf([...read("a"), ...text("작년 운행 대수예요[1].\n\n"), ...read("b"), ...text(table)]),
      ).toEqual([table]);
      // A footnote definition between them is not shown there: the body sentence is still right before the table.
      expect(
        missingOf([
          ...read("a"),
          ...text(`본문이에요[^1] 표는 다음과 같아요[1].\n\n[^1]: 각주예요[2].\n\n${table}`),
        ]),
      ).toEqual([]);
      // Inline math (and code) is never a marker: `$a[1]$` covers nothing.
      expect(missingOf([...read("a"), ...text(`값은 $a[1]$입니다.\n\n${table}`)])).toEqual([
        "값은 $a[1]$입니다.",
        table,
      ]);
      // Footnotes: only those reached from the body, the first definition of an id.
      const hiddenChain = "가[1].\n\n[^a]: 숨은 각주예요[^b].\n\n[^b]: 숨은 사실이에요.";
      expect(missingOf([...read("a"), ...text(hiddenChain)])).toEqual([]);
      const duplicate = "가[1].[^a]\n\n[^a]: 첫 정의예요[1].\n\n[^a]: 둘째 정의는 보이지 않아요.";
      expect(missingOf([...read("a"), ...text(duplicate)])).toEqual([]);
      const chain = "가[1].[^a]\n\n[^a]: 보이는 각주예요[1][^b].\n\n[^b]: 이어서 보이는 사실이에요.";
      expect(missingOf([...read("a"), ...text(chain)])).toEqual(["이어서 보이는 사실이에요."]);
    });

    it("review 5차: a table's neighbours are its own part's fragments and its own footnote; nested definitions", () => {
      const table = "| 노선 | 대수 |\n|---|---|\n| 일반 | 30대 |";
      // Table → caption without a marker → tool row → a cited sentence joined to the caption: the table is not
      // covered (the marker is in the next part).
      expect(
        missingOf([
          ...read("a"),
          ...text(`${table}\n\n출처: 전년도 자료.`),
          ...read("b"),
          ...text("올해 기준은 별도예요[1]."),
        ]),
      ).toEqual([table]);
      // The reverse: the cited sentence is in the table's part, right before it — covered, though the paragraph
      // it ends was cut by the tool call.
      expect(
        missingOf([
          ...read("a"),
          ...text("앞 문단이고"),
          ...read("b"),
          ...text(` 기준은 다음과 같아요[1].\n\n${table}`),
        ]),
      ).toEqual([]);
      // A footnote's table takes cover only from its own footnote: [^b][^a] shows b's table before a's sentence.
      const notes =
        "가[1].[^b][^a]\n\n[^a]: 인용 문장이에요[1].\n\n[^b]: | x | y |\n    |---|---|\n    | 1 | 2 |";
      expect(missingOf([...read("a"), ...text(notes)])).toEqual(["| x | y |\n    |---|---|\n    | 1 | 2 |"]);
      // A definition nested in a definition nobody refers to, referred to by the body: shown, so checked once.
      const nested = "가[1].[^b]\n\n[^a]: 바깥이에요.\n\n    [^b]: 독립적으로 참조한 사실이에요.";
      expect(missingOf([...read("a"), ...text(nested)])).toEqual(["독립적으로 참조한 사실이에요."]);
    });

    it("review 6차: neighbours from each part's own blocks; parts as stored; any digit; one sentence end", () => {
      const table = "| 노선 | 대수 |\n|---|---|\n| 일반 | 30대 |";
      // Three parts: the caption below the table is the table's part's own block, whatever is joined to it after.
      expect(
        missingOf([
          ...read("a"),
          ...text(`${table}\n\n출처: 작년`),
          ...read("b"),
          ...text(" 자료[1]이며"),
          ...read("c"),
          ...text(" 올해 기준은 별도입니다."),
        ]),
      ).toEqual([table]);
      // A blank part between: the cited sentence right before the table in the last part covers it.
      expect(
        missingOf([
          ...read("a"),
          ...text("앞 문장이고"),
          ...read("b"),
          ...text(" "),
          ...read("c"),
          ...text(` 기준은 다음과 같아요[1].\n\n${table}`),
        ]),
      ).toEqual([]);
      // A card shown between the text and the tool call: the text is not right before the call.
      const card: MessagePart = { type: "artifact_ref", artifactId: "a1" };
      expect(
        missingOf([
          ...read("a"),
          ...text("반도체 수출은 늘었어요.\n\n"),
          card,
          ...read("b"),
          ...text("가[1]."),
        ]),
      ).toEqual(["반도체 수출은 늘었어요."]);
      // Full-width digits are digits.
      expect(
        missingOf([...read("a"), ...text("좌석은 ３０석입니다.\n\n"), ...read("b"), ...text("가[1].")]),
      ).toEqual(["좌석은 ３０석입니다."]);
      // A part that ends a sentence inside closing brackets is its own paragraph; `3.` then `5%` is one number.
      expect(
        missingOf([
          ...read("a"),
          ...text("공고에는 「좌석은 30석입니다.」"),
          ...read("b"),
          ...text("후속이에요[1]."),
        ]),
      ).toEqual(["공고에는 「좌석은 30석입니다.」"]);
      expect(missingOf([...read("a"), ...text("금리는 3."), ...read("b"), ...text("5%예요[1].")])).toEqual(
        [],
      );
    });

    it("review 7차: blank text after a card, parts ending in … or :, a lead-in cut mid-sentence", () => {
      const card: MessagePart = { type: "artifact_ref", artifactId: "a1" };
      expect(
        missingOf([
          ...read("a"),
          ...text("반도체 수출은 늘었어요."),
          card,
          ...text("\n"),
          ...read("b"),
          ...text("가[1]."),
        ]),
      ).toEqual(["반도체 수출은 늘었어요."]);
      // A part that stops at … or : is its own paragraph: the earlier marker does not cover the next part's fact.
      for (const head of ["지난해는 30명이었습니다[1]…", "출처 자료[1]:", "출처 자료[1]："])
        expect(
          missingOf([...read("a"), ...text(head), ...read("b"), ...text("올해는 50명입니다.")]),
          head,
        ).toEqual(["올해는 50명입니다."]);
      // A lead-in cut mid-sentence joins the paragraph before it; a list or table after it is still its list.
      const table = "| a | b |\n|---|---|\n| 1 | 2 |";
      for (const after of [table, "- 간선이에요[1]"])
        expect(
          missingOf([
            ...read("a"),
            ...text("2027년도 운행 "),
            ...read("b"),
            ...text(`차량 대수[1]:\n\n${after}`),
          ]),
          after,
        ).toEqual([]);
    });

    it("review 8차: never joined across a shown card; a colon between digits is a time", () => {
      const card: MessagePart = { type: "artifact_ref", artifactId: "a1" };
      expect(
        missingOf([
          ...read("a"),
          ...text("올해 좌석은 30석"),
          card,
          ...text("주요 노선은 다음과 같아요[1]:\n\n- 간선 위주예요"),
        ]),
      ).toEqual(["올해 좌석은 30석", "- 간선 위주예요"]);
      // Across a tool row only, the same text is one paragraph cut mid-sentence (and its marker covers it).
      expect(
        missingOf([...read("a"), ...text("올해 좌석은 30석"), ...read("b"), ...text("이에요[1].")]),
      ).toEqual([]);
      // `09:` then `30…` across a tool call: a time, one paragraph. A colon after a letter stops the part.
      expect(
        missingOf([...read("a"), ...text("회의는 09:"), ...read("b"), ...text("30에 시작해요[1].")]),
      ).toEqual([]);
      expect(
        missingOf([...read("a"), ...text("회의 시간은 9시:"), ...read("b"), ...text("오전 30분이에요.")]),
      ).toEqual(["회의 시간은 9시:", "오전 30분이에요."]);
    });

    it("review 9차: a card stays between parts across blank parts and tool rows; only H:MM is a time", () => {
      const card: MessagePart = { type: "artifact_ref", artifactId: "a1" };
      expect(
        missingOf([
          ...read("a"),
          ...text("올해 좌석은 30석"),
          card,
          ...text(" "),
          ...read("b"),
          ...text("주요 노선은 다음과 같아요[1]:\n\n- 간선 위주예요"),
        ]),
      ).toEqual(["올해 좌석은 30석", "- 간선 위주예요"]);
      // `변경안 2:` then `2027년…`: not a time — a stop.
      expect(
        missingOf([...read("a"), ...text("변경안 2:"), ...read("b"), ...text("2027년부터 적용돼요[1].")]),
      ).toEqual(["변경안 2:"]);
      // H:MM and HH:MM are times: one paragraph.
      for (const [a, b] of [
        ["회의는 9:", "30에 시작해요[1]."],
        ["회의는 09:", "30에 시작해요[1]."],
      ] as const)
        expect(missingOf([...read("a"), ...text(a), ...read("b"), ...text(b)]), a).toEqual([]);
    });

    it("review 10차: full-width colon and digits are a time; the hour is read within the paragraph", () => {
      for (const a of ["회의는 ０９：", "회의는 09：", "회의는 ９:"])
        expect(missingOf([...read("a"), ...text(a), ...read("b"), ...text("30에 시작해요[1].")]), a).toEqual(
          [],
        );
      expect(
        missingOf([...read("a"), ...text("회의는 ０９："), ...read("b"), ...text("３０에 시작해요[1].")]),
      ).toEqual([]);
      // A heading's digits before a card are not the hour: `## 11` → card → `2:` → tool → `30…` is 2:30.
      const card: MessagePart = { type: "artifact_ref", artifactId: "a1" };
      expect(
        missingOf([
          ...read("a"),
          ...text("## 11"),
          card,
          ...text("2:"),
          ...read("b"),
          ...text("30에 시작해요[1]."),
        ]),
      ).toEqual([]);
    });

    it("a table is covered by a marker in it, its caption or the sentence right before it", () => {
      const table = "| a | b |\n|---|---|\n| 1 | 2 |";
      for (const t of [
        "| a | b |\n|---|---|\n| 1[1] | 2 |",
        `요금은 아래 표와 같아요[1].\n\n${table}`,
        `### 2025 요금[1]\n\n${table}`,
        `${table}\n\n*표 1. 2025 요금[1]*`,
        `${table}\n\n표 1 노선별 요금[1]`,
        `${table}\n\n표 2: 노선별 요금[1]`,
        `${table}\n\n(자료: 2026 시행계획[1])`,
      ])
        expect(missingOf([...read("a"), ...text(t)]), t).toEqual([]);
    });
  });

  it("applies when the run used a web or file source tool, cited, or carried numbers — never by the text (#185)", () => {
    const fresh = crypto.randomUUID();
    // No source tool, no citation, nothing carried, no [n] where a citation stands: no note.
    for (const t of [
      "그냥 답이에요.",
      "배열 a[1] 은 두 번째 값",
      "a[1].length 는 3",
      "x = a[1]\n",
      "`b[2]`.",
      "[1](http://x).",
    ])
      expect(citationNote(fresh, text(t), f.cites), t).toBeUndefined();
    // Sentence-end [n] in such an answer cite nothing (made up, or the #186 attachment answer): no sources and no
    // paragraph check, but every marker flagged unverified (`unbacked`, review #190 1차).
    const made = citationNote(fresh, text("최신 수출은 32% 증가했다[1].\n\n출처 없는 다른 문단."), f.cites)!;
    expect(made).toEqual({
      type: "citation_note",
      citations: [expect.objectContaining({ n: 1, status: "unknown_source", sourceId: null })],
      missing: [],
      markers: [{ n: 1, start: 15, end: 18 }],
      unbacked: true,
    });
    expect(CitationNotePart.parse(made)).toEqual(made);
    const many = citationNote(
      fresh,
      text("회의는 두 시간이었어요[1][3]. 참석자는 세 명이에요[7]."),
      f.cites,
    )!;
    expect(many.citations.map((c) => [c.n, c.status])).toEqual([
      [1, "unknown_source"],
      [3, "unknown_source"],
      [7, "unknown_source"],
    ]);
    expect(many.unbacked).toBe(true);
    // A finance tool is a source of another kind: it does not make this a citation answer.
    const finance: MessagePart[] = [
      { type: "tool_call", id: "q", name: "mcp__agentlee__us_quote", input: {} },
      { type: "tool_result", callId: "q", output: {}, isError: false },
      ...text("AAPL은 349.8달러예요.\n\n다른 문단."),
    ];
    expect(citationNote(fresh, finance, f.cites)).toBeUndefined();
    // A file source tool is (#48).
    const read: MessagePart[] = [
      { type: "tool_call", id: "r", name: "mcp__agentlee__file_read", input: {} },
      { type: "tool_result", callId: "r", output: {}, isError: false },
      ...text("파일에 따르면 그래요."),
    ];
    expect(citationNote(fresh, read, f.cites)!.missing).toHaveLength(1);
    const withFetch: MessagePart[] = [
      { type: "tool_call", id: "t", name: "mcp__agentlee__web_fetch", input: {} },
      { type: "tool_result", callId: "t", output: { error: "web_blocked" }, isError: true },
      ...text("가져오지 못했지만 이렇다고 해요."),
    ];
    const note = citationNote(fresh, withFetch, f.cites)!;
    expect(note.citations).toEqual([]);
    expect(note.missing).toHaveLength(1);
    // Codex reports tool names without the prefix.
    expect(
      citationNote(fresh, [{ ...withFetch[0]!, name: "web_search" } as MessagePart, ...text("x")], f.cites),
    ).toBeDefined();
    // Nothing written: nothing to note.
    expect(citationNote(scope.runId, [], f.cites)).toBeUndefined();
  });
});

/**
 * #391: the units an answer that used sources writes around its facts — a line with only the link to an artifact of
 * this conversation (②), a `[!NOTE]` or `[!TIP]` box (③), a closing offer (④) — each next to the shape of the same unit
 * that states something (the spec's 판정표, C2–C5). Each answer comes after one `file_read`; what is flagged is listed.
 */
describe("#391: guide units next to the facts — link lines, boxes, closing offers (C2–C5)", () => {
  const f = family();
  const text = (t: string): MessagePart[] => [{ type: "text", text: t }];
  const read = (id: string): MessagePart[] => [
    { type: "tool_call", id, name: "mcp__agentlee__file_read", input: { fileId: "f1" } },
    { type: "tool_result", callId: id, output: {}, isError: false },
  ];
  /** Whose an artifact is, as the run manager asks the artifact store: only `own-artifact` is this conversation's. */
  const ours: OwnArtifact = (id) => id === "own-artifact";
  /** The flagged units of an answer's parts (`null`: asked without a lookup). */
  const flaggedIn = (parts: MessagePart[], own: OwnArtifact | null = ours) => {
    const t = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
    const note = citationNote(crypto.randomUUID(), parts, f.cites, undefined, own ?? undefined);
    expect(note).toBeDefined();
    return note!.missing.map((r) => t.slice(r.start, r.end));
  };
  /** A cited fact, then `rest`, after one read. */
  const FACT = "반도체 수출이 늘었어요[1].";
  const flagged = (rest: string, own?: OwnArtifact | null) =>
    flaggedIn([...read("r"), ...text(`${FACT}\n\n${rest}`)], own);
  const OWN = "/a/own-artifact";
  const OTHER = "/a/other-artifact";

  it("C2 ② a line with only a link — this conversation's artifact, another's, an outside address, words beside it", () => {
    // (a) The artifact of this conversation, at its own address: a guide.
    expect(flagged(`[보고서 열기](${OWN})`)).toEqual([]);
    expect(flagged(`[보고서 열기](${OWN})\n\n> [!NOTE]\n> 보고서는 목록에서도 열 수 있어요.`)).toEqual([]);
    // (b) another conversation's, (c) an outside address, (d) words beside the link.
    expect(flagged(`[보고서 열기](${OTHER})`)).toEqual([`[보고서 열기](${OTHER})`]);
    expect(flagged("[원문 보기](https://example.com/report)")).toEqual([
      "[원문 보기](https://example.com/report)",
    ]);
    expect(flagged(`보고서를 만들었어요. [보고서 열기](${OWN})`)).toEqual([
      `보고서를 만들었어요. [보고서 열기](${OWN})`,
    ]);
    // Not exactly the artifact's own address, or not a paragraph of its own (a list item, emphasis): flagged (D3).
    for (const t of [
      `[보고서 열기](${OWN}/v/1/raw)`,
      `[보고서 열기](${OWN}?v=1)`,
      `[보고서 열기](https://agentlee.example${OWN})`,
      `- [보고서 열기](${OWN})`,
      `*[보고서 열기](${OWN})*`,
    ])
      expect(flagged(t), t).toEqual([t]);
    // (e) Not known whose it is — no lookup, or a lookup that fails: flagged; the note is still there, the rest as ever.
    const failing: OwnArtifact = () => {
      throw new Error("artifact store unavailable");
    };
    const both = `[보고서 열기](${OWN})\n\n신청은 금요일에 마감돼요.`;
    expect(flagged(both, failing)).toEqual([`[보고서 열기](${OWN})`, "신청은 금요일에 마감돼요."]);
    expect(flagged(both, null)).toEqual([`[보고서 열기](${OWN})`, "신청은 금요일에 마감돼요."]);
    // (f) a tool call that cuts a paragraph joins the link to a fact: one unit, either way round — flagged.
    const forward = [
      ...read("r"),
      ...text(`${FACT}\n\n[보고서 열기](${OWN})`),
      ...read("s"),
      ...text("신청은 금요일에 마감돼요."),
    ];
    expect(flaggedIn(forward)).toEqual([`[보고서 열기](${OWN})신청은 금요일에 마감돼요.`]);
    const back = [
      ...read("r"),
      ...text(`${FACT}\n\n신청은 금요일에 마감되고`),
      ...read("s"),
      ...text(`[보고서 열기](${OWN})`),
    ];
    expect(flaggedIn(back)).toEqual([`신청은 금요일에 마감되고[보고서 열기](${OWN})`]);
  });

  it("C3 ③ a box — note and tip, digits, other kinds, length, a fact, a list, nested boxes, a table and a card", () => {
    const box = (type: string, ...lines: string[]) =>
      [`> [!${type}]`, ...lines.map((l) => `> ${l}`)].join("\n");
    const own = (type: string, ...lines: string[]) => box(type, ...lines).slice(2);
    const GUIDE = "보고서는 이 대화의 아티팩트 목록에서도 다시 열 수 있어요.";
    // (a)·(b) a note or a tip, short, no digit: a guide.
    for (const type of ["NOTE", "TIP", "note"]) expect(flagged(box(type, GUIDE)), type).toEqual([]);
    expect(flagged(`> [!TIP]\n>\n> ${GUIDE}`)).toEqual([]);
    // (c) a digit, ASCII or full-width.
    for (const t of ["보고서는 3쪽이에요.", "보고서는 ３쪽이에요."])
      expect(flagged(box("NOTE", t)), t).toEqual([own("NOTE", t)]);
    // (d) the other kinds.
    for (const type of ["IMPORTANT", "WARNING", "CAUTION"])
      expect(flagged(box(type, GUIDE)), type).toEqual([own(type, GUIDE)]);
    // (e) 161 characters of its sentences: flagged; (h) exactly 160, on two lines each with its `> `: not.
    const l1 = "안내".repeat(40);
    const l160 = "문장".repeat(39) + "요.";
    const l161 = "문장".repeat(39) + "이요.";
    expect(l1.length + l160.length).toBe(160);
    expect(flagged(box("NOTE", l1, l160))).toEqual([]);
    expect(flagged(box("NOTE", l1, l161))).toEqual([own("NOTE", l1, l161)]);
    // (f) a short fact without a digit: not flagged — the accepted residual risk (Q2 (a)), fixed here as it is.
    expect(flagged(box("NOTE", "신청은 금요일에 마감돼요."))).toEqual([]);
    // (g) two list items, each counted without its marker; an ordered item too.
    expect(flagged(box("NOTE", "- 표와 그래프를 넣었어요", "- 인쇄하기 좋게 꾸몄어요"))).toEqual([]);
    expect(flagged(box("TIP", "1. 표와 그래프를 넣었어요"))).toEqual([]);
    const longItem = `- ${"항목".repeat(80)}이에요`;
    expect(flagged(box("NOTE", longItem))).toEqual([longItem]);
    // A list item's later line beginning with `2.` is its words, not a marker: the digit flags it.
    const wrapped = "- 표와 그래프를 넣었어요\n>   2. 장에 있어요";
    expect(flagged(box("NOTE", wrapped))).toEqual([wrapped]);
    // (i) nested: a note around a warning, a warning around a note, a note around a tip, a note around a plain quote.
    const nested = (outer: string, inner: string | null, t: string) =>
      [`> [!${outer}]`, ...(inner ? [`> > [!${inner}]`] : []), `> > ${t}`].join("\n");
    expect(flagged(nested("NOTE", "WARNING", "마감은 금요일이에요."))).toEqual([
      "[!WARNING]\n> > 마감은 금요일이에요.",
    ]);
    expect(flagged(nested("WARNING", "NOTE", "보고서를 만들었어요."))).toEqual([
      "[!NOTE]\n> > 보고서를 만들었어요.",
    ]);
    expect(flagged(nested("NOTE", "TIP", "보고서를 만들었어요."))).toEqual([]);
    expect(flagged(nested("NOTE", null, "그냥 인용 안의 안내예요."))).toEqual(["그냥 인용 안의 안내예요."]);
    // (j) a table and a drawn card in a note box: the table and visual rule — no figure, no marker — comes first.
    const table = "| 항목 | 내용 |\n> |---|---|\n> | 표 | 그래프 |";
    expect(flagged(`> [!NOTE]\n>\n> ${table}`)).toEqual([table]);
    const steps = '```steps\n> {"steps":[{"title":"앱 받기"},{"title":"로그인"}]}\n> ```';
    expect(flagged(`> [!NOTE]\n>\n> ${steps}`)).toEqual([steps]);
  });

  it("C4 ④ a closing offer — the new ending, `PDF나 Word`, not at the end, digits, a fact beside it, joined clauses", () => {
    // (a)·(b) at the end: an offer.
    for (const t of [
      "PDF나 Word 파일로도 뽑아 드릴 수 있어요.",
      "PDF나 Word로도 뽑아 드릴 수 있습니다.",
      "요약본으로도 만들어 드릴 수 있어요.",
    ])
      expect(flagged(t), t).toEqual([]);
    // (c) not the end: a cited fact after it.
    expect(flagged("PDF나 Word 파일로도 뽑아 드릴 수 있어요.\n\n이 수치는 확정치예요[1].")).toEqual([
      "PDF나 Word 파일로도 뽑아 드릴 수 있어요.",
    ]);
    // (d) a digit, ASCII or full-width — the old rule's offer with a full-width digit too (정정 ④).
    for (const t of [
      "3쪽짜리로 줄여 드릴 수 있어요.",
      "３쪽짜리로 줄여 드릴 수 있어요.",
      "원하시면 ３쪽으로 줄여 드릴게요.",
    ])
      expect(flagged(t), t).toEqual([t]);
    // (e) an offer as before.
    expect(flagged("원하시면 PDF로도 뽑아 드릴게요.")).toEqual([]);
    // (f) a fact beside it; (g) clauses joined by -나 / -으나; (h) `나` after a Korean word.
    for (const t of [
      "원하시면 정리해 드릴게요. 신청은 금요일에 마감돼요.",
      "신청은 마감됐으나 다시 열어 드릴 수 있어요.",
      "신청은 가능하나 다시 확인해 드릴 수 있어요.",
      "표나 그래프로 정리해 드릴 수 있어요.",
    ])
      expect(flagged(t), t).toEqual([t]);
  });

  it("C5 facts stay flagged: a paragraph with or without a figure, a plain quote, what the run did, its features", () => {
    for (const t of [
      "반도체 수출은 32% 늘었어요.",
      "반도체 수출이 늘었어요.",
      "HTML 보고서를 새로 만들었어요.",
    ])
      expect(flagged(t), t).toEqual([t]);
    expect(flagged("> 그냥 인용 속 사실이에요.")).toEqual(["그냥 인용 속 사실이에요."]);
    expect(flagged("- 표와 그래프를 함께 넣었어요\n- 인쇄하기 좋게 꾸몄어요")).toEqual([
      "- 표와 그래프를 함께 넣었어요",
      "- 인쇄하기 좋게 꾸몄어요",
    ]);
  });

  // Review 1 (PR #408): the boundary inputs the first review reproduced, each next to the form that already held.
  const box = (type: string, ...lines: string[]) =>
    [`> [!${type}]`, ...lines.map((l) => `> ${l}`)].join("\n");
  const own = (type: string, ...lines: string[]) => box(type, ...lines).slice(2);

  it("review 1 ③: in a box, a number on its first line is a fact — a list's own marker is where the parser says", () => {
    // Right after the marker line, `2026.` and `3)` cannot begin a list (only `1.` interrupts a paragraph): the
    // paragraph's words, and a number there is a fact.
    for (const t of ["2026. 상반기 매출은 늘었어요.", "3) 표와 그래프를 넣었어요"])
      expect(flagged(box("NOTE", t)), t).toEqual([own("NOTE", t)]);
    // A real item with its number alone on the first line and its words on the next: the number is its marker.
    expect(flagged(box("NOTE", "1. 첫 항목", "2.", "   다음 항목"))).toEqual([]);
    expect(flagged(box("TIP", "- [ ] 표와 그래프를 넣었어요"))).toEqual([]);
    // The same item with a number in its words: a fact, flagged as the screen draws it, from its marker.
    expect(flagged(box("NOTE", "1. 첫 항목", "2.", "   3쪽으로 줄였어요"))).toEqual([
      "2.\n>    3쪽으로 줄였어요",
    ]);
    // After a blank line `2026.` does begin a list: the screen numbers the item with it — its marker, not its words.
    expect(flagged(box("NOTE", "", "2026. 상반기 매출은 늘었어요."))).toEqual([]);
  });

  it("review 1 ③: a box's 160 characters are code points — one outside the BMP is one; ranges stay UTF-16", () => {
    const l1 = "안내".repeat(40);
    const l160 = "문장".repeat(39) + "요📄";
    const l161 = "문장".repeat(39) + "이요📄";
    expect([...(l1 + l160)].length).toBe(160);
    expect((l1 + l160).length).toBe(161);
    expect(flagged(box("NOTE", l1, l160))).toEqual([]);
    // Over the limit, flagged: the range is the unit's own UTF-16 offsets, and so is the next one's after it.
    const after = "신청은 금요일에 마감돼요.";
    expect(flagged(`${box("NOTE", l1, l161)}\n\n${after}`)).toEqual([own("NOTE", l1, l161), after]);
  });

  it("review 1 ④: a clause joined under emphasis is joined; a word with an emphasis mark is no word of an offer", () => {
    for (const t of [
      "신청은 *가능하나* 다시 확인해 드릴 수 있어요.",
      "*표나* 그래프로 정리해 드릴 수 있어요.",
      "신청은 _마감됐으나_ 다시 열어 드릴 수 있어요.",
      "신청은 ~~마감됐지만~~ 다시 열어 드릴 수 있어요.",
      "신청이 *마감됐다는* 점도 알려 드릴게요.",
      "신청이 마*감됐다*는 점도 알려 드릴 수 있어요.",
      // A mark left in a word (`*`, `_`, `~` — bold is read off): no word of the shapes (review 2), flagged — `*PDF*나`
      // as before, and since review 2 also an offer with no clause (the accepted cost, decision A).
      "*PDF*나 Word로 드릴 수 있어요.",
      "원하시면 *요약본*으로도 만들어 드릴게요.",
      // Any other mark where the ending's word ends: the ending all the same (unsure — flagged).
      "신청은 가능하나… 다시 확인해 드릴 수 있어요.",
      "신청은 마감됐으나—다시 열어 드릴 수 있어요.",
      '신청이 "마감됐다는" 점도 알려 드릴 수 있어요.',
    ])
      expect(flagged(t), t).toEqual([t]);
    // As before: `나` right after a Latin word, bold or not.
    for (const t of ["PDF나 Word로 드릴 수 있어요.", "**PDF**나 Word로 드릴 수 있어요."])
      expect(flagged(t), t).toEqual([]);
  });

  it("review 1 ②: a link by reference is the link the screen draws — its definition's address, checked as any", () => {
    const doc = (address: string) => `[보고서 열기][doc]\n\n[doc]: ${address}`;
    // This conversation's artifact, by a full, a collapsed or a shortcut reference: a guide, after the one lookup.
    const asked: string[] = [];
    const counted: OwnArtifact = (id) => (asked.push(id), ours(id));
    expect(flagged(doc(OWN), counted)).toEqual([]);
    expect(asked).toEqual(["own-artifact"]);
    expect(flagged(`[doc][]\n\n[doc]: ${OWN}`)).toEqual([]);
    expect(flagged(`[Doc]\n\n[DOC]: <${OWN}> "보고서"`)).toEqual([]);
    // Another conversation's, an address that is not exactly the artifact's, a failing lookup: flagged.
    for (const address of [OTHER, `${OWN}/v/1/raw`, "https://example.com/report"])
      expect(flagged(doc(address)), address).toEqual(["[보고서 열기][doc]"]);
    const failing: OwnArtifact = () => {
      throw new Error("artifact store unavailable");
    };
    expect(flagged(doc(OWN), failing)).toEqual(["[보고서 열기][doc]"]);
    // The first definition of a label is the one the screen follows.
    expect(flagged(`${doc(OTHER)}\n[doc]: ${OWN}`)).toEqual(["[보고서 열기][doc]"]);
    expect(flagged(`${doc(OWN)}\n[doc]: ${OTHER}`)).toEqual([]);
    // No definition: no link on the screen, only its words — flagged.
    expect(flagged("[보고서 열기][nowhere]")).toEqual(["[보고서 열기][nowhere]"]);
  });

  // Review 2 (PR #408, decision A 2026-12-20): a closing offer is one of a few whole shapes — an allowlist (the spec's
  // 판정표 ④), not a sentence with an offer's ending less the clauses a list of endings knows. Anything else is flagged.
  it("review 2 ④: the round's reproductions — a fact joined by `-기에` or `-어도`, a fact before `…`", () => {
    const cases: [string, number][] = [
      ["신청은 마감됐기에 대기 명단에 올려 드릴 수 있어요.", 1],
      ["신청은 마감됐어도 다시 열어 드릴 수 있어요.", 1],
      ["신청은 마감됐어요… 다른 방법을 알려 드릴 수 있어요.", 1],
      ["신청은 마감됐어요. 다른 방법을 알려 드릴 수 있어요.", 1],
      ["신청은 마감됐으나 다시 열어 드릴 수 있어요.", 1],
      ["요약본으로도 만들어 드릴 수 있어요.", 0],
    ];
    for (const [t, n] of cases) expect(flagged(t), t).toEqual(n ? [t] : []);
  });

  it("review 2 ④: a fact joined to an offer by any connective is flagged — whatever the ending, subject or not", () => {
    const joined = [
      "마감됐기에|마감됐어도|마감돼도|마감돼서|마감되어|마감됐으니까|마감됐으니|마감됐는데|마감됐지만|마감됐고",
      "마감됐으며|마감되면서|마감됐으므로|마감되자|마감됐더니|마감됐거든|마감됐다가|마감됐거나|마감됐든지",
      "마감됐다면|마감됐길래|마감됐기 때문에|마감된 김에|가능하나|가능해|가능해서|가능하므로|가능한데",
      "가능하기에|가능하더라도|충분해|남아",
    ]
      .join("|")
      .split("|");
    expect(joined).toHaveLength(32);
    for (const c of joined)
      for (const t of [
        `신청은 ${c} 다시 열어 드릴 수 있어요.`,
        `${c} 다시 열어 드릴게요.`,
        `원하시면 ${c} 바로 알려 드릴까요?`,
        // Right before the predicate, where the offer's own verb goes: a connective is no verb of the list.
        `${c} 드릴 수 있어요.`,
        `${c} 어느 노선이 더 궁금하세요?`,
      ])
        expect(flagged(t), t).toEqual([t]);
  });

  it("review 2 ④: a fact and an offer joined by `…` or another mark that ends no sentence — flagged, either way", () => {
    for (const mark of ["…", "⋯", "~", " —", ";", ":", ",", "..."])
      for (const t of [
        `신청은 마감됐어요${mark} 다른 방법을 알려 드릴 수 있어요.`,
        `마감됐어요${mark} 원하시면 더 정리해 드릴게요.`,
        `마감이에요${mark} 어느 노선이 더 궁금하세요?`,
        `원하시면 더 정리해 드릴게요${mark} 신청은 마감됐어요.`,
      ])
        expect(flagged(t), t).toEqual([t]);
  });

  it("review 2 ④: the allowed shapes slot by slot — and normal offers outside them flagged (the accepted cost)", () => {
    for (const t of [
      // The spec's offers (C1, C4 (a)·(b)·(e)) and #202's.
      "PDF나 Word 파일로도 뽑아 드릴 수 있어요.",
      "요약본으로도 만들어 드릴 수 있어요.",
      "원하시면 PDF로도 뽑아 드릴게요.",
      "원하시면 노선별로 더 자세히 비교해 드릴게요. 어느 노선이 더 궁금하세요?",
      "원하시면 품목별로 더 자세히 정리해 드릴게요.",
      "원하시면 더 정리해 드릴게요.",
      // One of each slot: an opening with its comma, a determiner, a Latin name before its noun, a Latin word with `-와`,
      // `드리겠습니다`, `볼까요`, `…할까요`, a request, a question to the user, bold read off.
      "필요하시면, 다른 형식으로도 바꿔 드릴까요?",
      "HTML 보고서로도 만들어 드리겠습니다.",
      "PDF와 Word로 보내 드릴까요?",
      "노선별로 비교해 볼까요?",
      "더 정리할까요?",
      "더 궁금한 점이 있으면 언제든 말씀해 주세요.",
      "어떤 형식이 필요하세요?",
      "**PDF**나 Word로 드릴 수 있어요.",
    ])
      expect(flagged(t), t).toEqual([]);
    for (const t of [
      // A Hangul word ending in `-로`, `-를`, `-도`, `-에` (spelt as `-므로`, `-음을`, `-어도`, `-기에` end a clause).
      "표로 정리해 드릴까요?",
      "보고서를 PDF로 바꿔 드릴게요.",
      "다른 자료도 찾아 드릴게요.",
      "대기 명단에 올려 드릴게요.",
      // A verb outside the list, `-서`, a subject without its determiner, a Hangul word with `나`, a bare Hangul word.
      "원하시면 다듬어 드릴게요.",
      "원하시면 정리해서 드릴게요.",
      "노선이 더 궁금하세요?",
      "표나 그래프로 정리해 드릴 수 있어요.",
      "원하시면 요약 보고서로도 만들어 드릴게요.",
      // A list item, three sentences, five words before the verb, an English clause before the name.
      "- 원하시면 더 정리해 드릴게요.",
      "원하시면 더 정리해 드릴게요. 어느 노선이 궁금하세요? 더 볼까요?",
      "원하시면 다른 PDF나 Word 파일로도 더 자세히 정리해 드릴게요.",
      "Applications closed PDF로도 뽑아 드릴게요.",
    ])
      expect(flagged(t), t).toEqual([t]);
    // At most 100 characters: two allowed sentences of 100 are an offer, of 101 not.
    const two = (name: string) =>
      `원하시면 Presentations나 ${name} 파일로도 정리해 드릴 수 있어요. 필요하시면 Spreadsheets나 Documents 파일로도 바꿔 드릴게요.`;
    expect([two("OpenDocumentTexts").length, two("OpenDocumentFormat").length]).toEqual([100, 101]);
    expect(flagged(two("OpenDocumentTexts"))).toEqual([]);
    expect(flagged(two("OpenDocumentFormat"))).toEqual([two("OpenDocumentFormat")]);
  });

  // Review 3 (PR #408, decision A 2026-12-20): only the last paragraph — the last unit with nothing but the answer's
  // pictures after it — is checked as a closing offer, once; an offer paragraph with another paragraph after it, even
  // another offer, is flagged. One paragraph of two sentences is still one offer. Same on the file and the web path.
  it("review 3 ④: only the very last paragraph is an offer — one paragraph of two sentences, not two paragraphs", () => {
    const A = "PDF나 Word 파일로도 뽑아 드릴 수 있어요.";
    const B = "어떤 형식이 필요하세요?";
    const C = "원하시면 더 정리해 드릴게요.";
    const fetch = (id: string): MessagePart[] => [
      {
        type: "tool_call",
        id,
        name: "mcp__agentlee__web_fetch",
        input: { url: "https://example.com/report" },
      },
      { type: "tool_result", callId: id, output: {}, isError: false },
    ];
    const picture: MessagePart = {
      type: "file_ref",
      fileId: "f",
      figure: { n: 1, caption: "c", site: "s", pageUrl: "https://s/" },
    };
    const cases: [string, string[], MessagePart[]][] = [
      // The review's four rows: A and B in one paragraph, apart, three offer paragraphs, A before a cited fact.
      [`${A} ${B}`, [], []],
      [`${A}\n\n${B}`, [A], []],
      [`${C}\n\n${A}\n\n${B}`, [C, A], []],
      [`${A}\n\n이 수치는 확정치예요[1].`, [A], []],
      // The pictures-only tail is still the end; it does not make the paragraph before the last one the last.
      [`${A}\n\n[그림 1]`, [], [picture]],
      [`${A}\n\n${B}\n\n[그림 1]`, [A], [picture]],
    ];
    for (const source of [read, fetch])
      for (const [rest, expected, after] of cases)
        expect(flaggedIn([...source("r"), ...text(`${FACT}\n\n${rest}`), ...after]), rest).toEqual(expected);
  });
});

describe("citations and known secrets (#78)", () => {
  it("a snippet holding a known secret is stored scrubbed, and the rescrub cleans a late one with its key", async () => {
    const f = family();
    const scope = f.run(f.c.id);
    const src = f.page(scope);
    const early = `early-${crypto.randomBytes(12).toString("base64url")}`;
    knownSecrets.add(early);
    f.cites.cite(scope, { sourceId: src.id, snippet: `메모리 가격 하락 ${early} 이 감소를 불렀다` });
    const late = `late-${crypto.randomBytes(12).toString("base64url")}`;
    f.cites.cite(scope, { sourceId: src.id, snippet: `메모리 가격 하락 ${late} 이 감소를 불렀다` });
    const all = () => JSON.stringify(f.db.select().from(citations).all());
    expect(all()).not.toContain(early);
    expect(all()).toContain(late);
    const reg = new KnownSecrets();
    const r = new StoredRescrub(f.db, { registry: reg, delayMs: 1 });
    reg.add(late);
    await new Promise((res) => setTimeout(res, 20));
    await r.idle();
    r.close();
    expect(all()).not.toContain(late);
    const rows = f.db.select().from(citations).all();
    for (const row of rows) expect(row.snippetKey).toBe(snippetKey(row.snippet));
  });

  it("a fullwidth secret leaves no plaintext in any column, registered before or after (round 23)", async () => {
    const full = (t: string) => t.replace(/[!-~]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0));
    const all = (f: ReturnType<typeof family>) =>
      JSON.stringify(f.db.$client.prepare("select * from citations").all());
    // Registered first.
    const f = family();
    const scope = f.run(f.c.id);
    const src = f.page(scope);
    const early = `review23-${crypto.randomBytes(9).toString("hex")}-key`;
    knownSecrets.add(early);
    f.cites.cite(scope, { sourceId: src.id, snippet: `메모리 가격 하락 ${full(early)} 이 감소를 불렀다` });
    f.cites.cite(scope, { sourceId: "no-such-source", snippet: `없는 출처 ${full(early)} 의 구절이다` });
    expect(all(f)).not.toContain(early);
    // Registered later, then the rescrub.
    const g = family();
    const s2 = g.run(g.c.id);
    const late = `review23-${crypto.randomBytes(9).toString("hex")}-key`;
    g.cites.cite(s2, { sourceId: g.page(s2).id, snippet: `메모리 가격 하락 ${full(late)} 이 감소를 불렀다` });
    g.cites.cite(s2, { sourceId: "no-such-source", snippet: `없는 출처 ${full(late)} 의 구절이다` });
    expect(all(g)).not.toContain(late);
    const reg = new KnownSecrets();
    const r = new StoredRescrub(g.db, { registry: reg, delayMs: 1 });
    reg.add(late);
    await new Promise((res) => setTimeout(res, 20));
    await r.idle();
    r.close();
    expect(all(g)).not.toContain(late);
    for (const row of g.db.select().from(citations).all()) {
      expect(row.snippetKey).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(row.snippetKey).toBe(snippetKey(row.snippet));
    }
  });

  it("an old plaintext key that itself starts with sha256: is still hashed at startup (round 24)", () => {
    for (const prefix of ["sha256:", "SHA256:"]) {
      const f = family();
      const scope = f.run(f.c.id);
      const src = f.page(scope);
      const secret = `review24-${crypto.randomBytes(9).toString("hex")}-key`;
      const snippet = `${prefix}${secret} 메모리 가격 하락이 감소를 불렀다`;
      const first = f.cites.cite(scope, { sourceId: src.id, snippet });
      f.db.$client.prepare("update citations set snippet_key = ?").run(normalizeSnippet(snippet));
      const again = new CitationStore(f.db);
      const row = f.db.select().from(citations).get()!;
      expect(row.snippetKey).toBe(snippetKey(snippet));
      expect(row.snippetKey).not.toContain(secret);
      expect(again.cite(scope, { sourceId: src.id, snippet }).n).toBe(first.n);
      expect(again.forRun(scope.runId)).toHaveLength(1);
    }
  });

  it("keys stored before they were hashed are hashed once at startup and still find the same citation", () => {
    const f = family();
    const scope = f.run(f.c.id);
    const src = f.page(scope);
    const first = f.cites.cite(scope, { sourceId: src.id, snippet: SNIP });
    f.db.$client.prepare("update citations set snippet_key = ?").run(normalizeSnippet(SNIP));
    const again = new CitationStore(f.db);
    expect(f.db.select().from(citations).get()!.snippetKey).toBe(snippetKey(SNIP));
    expect(again.cite(scope, { sourceId: src.id, snippet: `“${SNIP}”` }).n).toBe(first.n);
    expect(again.forRun(scope.runId)).toHaveLength(1);
  });
});
