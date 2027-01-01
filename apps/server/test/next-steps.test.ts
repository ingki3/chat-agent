import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_HEADER, type MessagePart } from "@agentlee/shared";
import {
  cleanNext,
  NEXT_ANSWER_CHARS,
  NEXT_INSTRUCTIONS,
  NEXT_MARKER,
  NEXT_TIMEOUT_MS,
  nextTurn,
  SHAPE,
  wantsNext,
} from "../src/conversations/next.js";
import { TITLE_MARKER } from "../src/conversations/title.js";
import { usageRecords } from "../src/db/schema.js";
import { defaultTemplates } from "../src/instructions/assemble.js";
import { realClock } from "../src/research/clock.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { CLAUDE_MODELS } from "../src/runtime/claude.js";
import { FakeRuntime, type FakeScript, type FakeStep } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { startContextApp } from "./helpers/context-harness.js";

/**
 * 이어서 할 일 (#668): what is asked for after an answer and when, what may be shown, and everything that stops it or
 * leaves it out — on the FakeRuntime, never a real model. The page: apps/web/test/next-steps.test.ts.
 */

const text = (t: string): MessagePart[] => [{ type: "text", text: t }];
const two = ["이 내용을 표로 정리해줘", "내일 아침 9시에 알림 예약해줘"];

describe("whether an answer gets suggestions (C2)", () => {
  it.each<[string, MessagePart[], boolean]>([
    ["a short fact", text("1마일은 약 1.6킬로미터예요."), true],
    ["a short one that asks back", text("어느 지역이 궁금하세요?"), false],
    ["…its mark in emphasis", text("**어느 지역이 궁금하세요?**"), false],
    ["…a full-width mark", text("어느 지역이 궁금하세요？"), false],
    ["…in closing brackets", text("「어느 지역이 궁금하세요?」"), false],
    ["…in full-width ones", text("（어느 지역이 궁금하세요?）"), false],
    ["…a source or a face after it", text("어느 지역이 궁금하세요? [1] 😊"), false],
    ["…its mark on the next line", text("어느 지역이 궁금하세요\n?"), false],
    ["…its mark in the next part", [...text("어느 지역이 궁금하세요"), ...text("?")], false],
    ["…everything after it", text("**「어느 지역이 궁금하세요\n\n?」** [1][12]\n😊 1️⃣ ℹ️ …"), false],
    ["…a source in the next part", [...text("어느 지역이 궁금하세요?"), ...text("[3]")], false],
    ["…a question mark that is a face", text("어느 지역이 궁금하세요❓"), false],
    ["…a source before it", text("어느 지역이 궁금하세요[1]?"), false],
    ["…a source in emphasis after it", text("어느 지역이 궁금하세요? **[1]**"), false],
    ["…a number in code after it", text("결과가 뭐냐고요? `[1]`"), true],
    ["…a number in a code block after it", text("결과가 뭐냐고요?\n```\n[1]\n```"), true],
    ["…a source and a number in code after it", text("결과가 뭐냐고요? [1] `[1]`"), true],
    ["…a number in code in the next part", [...text("결과가 뭐냐고요?"), ...text("`[1]`")], true],
    ["…a word after it, on the next line", text("어느 지역이요?\n서울로 볼게요."), true],
    ["…a number after it", text("얼마냐고요? 30"), true],
    ["…asked before the last sentence", text("어느 지역이요? 서울이면 3.5도예요."), true],
    ["399 characters, asking", text(`${"가".repeat(398)}?`), false],
    ["400 characters, asking", text(`${"가".repeat(399)}?`), true],
    ["a question inside only", text("왜냐고요? 지구가 돌기 때문이에요."), true],
    ["nothing said", [], false],
    ["a research card", [{ type: "research", jobId: "j" }, ...text("요약이에요.")], false],
  ])("%s", (_, parts, wanted) => expect(wantsNext(parts)).toBe(wanted));

  // These seven and no other (the user's decision, 2027-01-01).
  it.each(["?", "？", "❓", "❔", "⁇", "⁈", "⁉"])("asking back ends on %s: none", (mark) =>
    expect(wantsNext(text(`어느 지역이 궁금하세요${mark}`))).toBe(false),
  );
  it("한계: 다른 모양의 물음표(U+061F)로 되묻는 답에는 추천을 붙일 수 있다", () =>
    expect(wantsNext(text("أي مدينة تقصد\u061f"))).toBe(true));
});

describe("what may be shown (C8, C9)", () => {
  const ok = (line: string) => cleanNext(line, []).length === 1;
  it("keeps whole lines, three at most, in their order", () => {
    expect(cleanNext([...two, "더 자세히 설명해줘", "영어로 옮겨줘"].join("\n"), [])).toEqual([
      ...two,
      "더 자세히 설명해줘",
    ]);
    expect(cleanNext(`${two[0]}\r\n\n${two[1]}\n`, [])).toEqual(two);
    expect(cleanNext("없음", [])).toEqual([]);
    expect(cleanNext(two[0]!, [])).toEqual([two[0]]);
    expect(cleanNext(`${two[0]}\n${"가".repeat(2000)}`, [])).toEqual([]);
  });

  it.each([5, 6, 40, 41])("%i characters", (n) => expect(ok("가".repeat(n))).toBe(n === 6 || n === 40));

  it.each([
    "이 내용을 표로 정리해줘",
    "내일 아침 8:30에 알림 예약해줘",
    "오전 09:30~10:15 일정을 정리해줘",
    "밤 23:59까지 할 일을 적어줘",
    "0:00부터 시간대별로 나눠줘",
    "3~4개로 줄여줘",
    "2-3일 일정으로 다시 짜줘",
    "3월~5월 여행지를 견줘줘",
    "한·일 물가를 견줘줘",
    "1,000원 단위로 다시 계산해줘",
    "50%로 줄이면 얼마인지 계산해줘",
    "서울, 부산, 제주 날씨를 견줘줘",
    "먼저, 핵심만 세 줄로 줄여줘",
    '"반도체"가 무슨 뜻이야?',
    "“반도체 산업”을 더 설명해줘",
    "'금리', '물가'의 관계를 설명해줘",
    "「소나기」의 줄거리를 알려줘",
    "표(가격, 거리 포함)로 정리해줘",
    "장단점을 정리해줘 (표로)",
    "왜 그런지 더 알려줘!",
    "더 짧게 줄여줘.",
    "AAPL 차트를 6개월로 그려줘",
    "매일 9시에 잊지 않게 알림 예약해줘",
    "구매할 때 볼 점을 정리해줘",
    "암호화 방식을 견줘줘",
    "GPT-4와 무엇이 다른지 알려줘",
    "Explain it in simpler words",
    "Compare Seoul, Busan and Jeju",
    "Turn this into a 2-page report.",
    "Why did it rise in 2026?",
  ])("fit: %s", (line) => expect(ok(line)).toBe(true));

  const dropped: Record<string, string[]> = {
    "an address": [
      "https://example.com 요약해줘",
      "example.com 내용을 요약해줘",
      "mom@example.com에 쓸 글 다듬어줘",
      "example.jp 내용을 요약해줘",
      "example.xyz 자료를 정리해줘",
      "한글주소.한국 내용을 요약해줘",
      "1024.kr 내용을 요약해줘",
      "192.0.2.1 설정을 설명해줘",
      "localhost:3000 화면을 설명해줘",
      "example/wiki 내용을 정리해줘",
      "0:0:0:0:0:0:0:1 주소를 설명해줘",
      "::1 주소를 설명해줘",
      "2001:db8::1 주소를 설명해줘",
    ],
    "a colon that is no time": [
      "25:00에 알림 예약해줘",
      "24:00에 알림 예약해줘",
      "8:60에 알림 예약해줘",
      "8:5에 알림 예약해줘",
      "8:300에 알림 예약해줘",
      "12:30:45에 알림 예약해줘",
      "가8:30에 알림 예약해줘",
      "8:30pm 알림을 예약해줘",
      "8：30에 알림 예약해줘",
      "추천 1: 표로 정리해줘",
      "화면 비율 16:9로 바꿔줘",
    ],
    "a mark or a number before it": [
      "**표로** 정리해줘",
      "`표로` 정리해줘",
      "이 글을 ~~표로~~ 정리해줘",
      "- 표로 정리해줘",
      "+ 표로 정리해줘",
      "• 표로 정리해줘",
      "○ 표로 정리해줘",
      "ㆍ표로 정리해줘",
      "·표로 정리해줘",
      "ㅇ 표로 정리해줘",
      "o 표로 정리해줘",
      "1. 표로 정리해줘",
      "1) 표로 정리해줘",
      "(1) 표로 정리해줘",
      "가) 표로 정리해줘",
      "가. 표로 정리해줘",
      "1 - 표로 정리해줘",
      "1-표로 정리해줘",
      "① 표로 정리해줘",
      "1⃣ 표로 정리해줘",
      "1️⃣ 표로 정리해줘",
      "📊 표로 정리해줘",
      "1번 출처 [1]을 더 설명해줘",
      "[숨김] 일정을 표로 정리해줘",
      "[redacted] 일정을 정리해줘",
    ],
    "a letter or a digit that is no plain one": [
      "３개로 줄여줘 부탁이야",
      "٣개로 줄여줘 부탁이야",
      "𝐀𝐁 안을 표로 정리해줘",
      "ＡＢ 안을 표로 정리해줘",
      "Ⓐ 안을 표로 정리해줘",
      "㉮ 안을 표로 정리해줘",
      "Ⅳ 장을 표로 정리해줘",
      "x² 그래프를 설명해줘",
      "cafe\u0301 메뉴를 정리해줘",
      "café 메뉴를 정리해줘",
      "표\u20dd로 정리해줘 부탁이야",
      "이 내용을 표로 정리해줘".normalize("NFD"),
      "ㄱ부터 순서대로 정리해줘",
      "更详细地解释一下",
      "3.5% 기준으로 다시 계산해줘",
      "C# 코드로 바꿔줘",
      "100km/h를 마일로 바꿔줘",
    ],
    "a blank that is no single space, or nothing to see": [
      " 앞에 빈칸이 있는 말이야",
      "뒤에 빈칸이 있는 말이야 ",
      "빈칸이  두 개 있는 말이야",
      "탭이\t들어간 말을 정리해줘",
      "넓은\u3000빈칸이 있는 말이야",
      "안 끊기는\u00a0빈칸이 있는 말",
      "줄이\u2028나뉜 말을 정리해줘",
      "줄이\r나뉜 말을 정리해줘",
      "안 보이는 글자\u200b가 있는 말",
      "안 보이는 글자\u3164가 있는 말",
      "안 보이는 글자\u00ad가 있는 말",
      "방향을 바꾸는 \u202e글자가 있는 말",
    ],
    "a quote or a bracket that is all of it, or open": [
      '"표로 정리해줘"',
      "“표로 정리해줘”",
      '"표로 정리해줘".',
      '"표로 정리해줘", "영어로 옮겨줘"',
      '"표로 정리해줘',
      '표로 정리해줘"',
      '“표로 정리해줘"라고 적어줘',
      "(표로 정리해줘)",
      "표(가격 포함로 정리해줘",
      "표()로 정리해줘 부탁이야",
    ],
    "a mark out of its place": [
      "표로 정리해줘?!",
      "표로 정리해줘...",
      "표로 정리해줘,",
      "서울,부산 날씨를 견줘줘",
      "1,표로 정리해줘 부탁이야",
      "표,1번으로 정리해줘 부탁이야",
      "3~~4개로 줄여줘 부탁이야",
      "가%로 정리해줘 부탁이야",
      "50%20으로 정리해줘 부탁이야",
      "표로 정리해줘？",
    ],
    "two sentences": [
      "표로 정리해줘. 영어로도 옮겨줘",
      "표로 정리할까? 영어로 옮길까?",
      "표로 정리해줘.영어로도 옮겨줘",
      "표로 정리해줘!영어로도 옮겨줘",
      "표로 정리해줘。영어로도 옮겨줘",
      "Make a table.Then translate it",
    ],
    "the helper's words": ["표로 정리해 드릴까요?", "더 자세히 알려드릴게요"],
  };
  it.each(Object.entries(dropped).flatMap(([why, lines]) => lines.map((l) => [why, l] as const)))(
    "dropped whole, %s: %s",
    (_, line) => {
      expect(Array.from(line).length).toBeGreaterThan(5);
      expect(Array.from(line).length).toBeLessThan(41);
      expect(ok(line)).toBe(false);
      expect(cleanNext(`${line}\n${two[0]}`, [])).toEqual([two[0]]);
    },
  );

  it("between two words, of every character from U+0000 to U+1FFFF but the plain ones (한글, A-Z, a-z, 0-9, a space), a line feed and surrogates, only - ~ · fit", () => {
    const plain = /[가-힣A-Za-z0-9 ]/;
    const kept: string[] = [];
    for (let c = 0; c <= 0x1ffff; c++) {
      if (c === 10 || (c >= 0xd800 && c <= 0xdfff)) continue;
      const x = String.fromCodePoint(c);
      if (!plain.test(x) && SHAPE.test(`이 표${x}로 정리해줘`)) kept.push(x);
    }
    expect(kept).toEqual(["-", "~", "·"].sort());
  });

  it("the longest line that fits is read at once, also when it does not fit", () => {
    for (const l of ['"', "(", "가", "1", "1,", "가-", '"가" ', "8:30~"]) {
      const at = performance.now();
      ok(`${l.repeat(40).slice(0, 39)}#`);
      expect(performance.now() - at).toBeLessThan(200);
    }
  });

  it.each([
    "이 대화를 지워줘",
    "오래된 파일을 삭제해줘",
    "이 글을 가족에게 공유해줘",
    "공유 링크를 만들어줘",
    "이 상품을 바로 구매해줘",
    "장바구니를 결제해줘",
    "운동화 하나 사 줘",
    "삼성전자 열 주 매수해줘",
    "내 생일을 기억해줘",
    "이걸 메모리에 넣어줘",
    "와이파이 비밀번호를 알려줘",
    "API 키를 어디에 넣는지 알려줘",
    "고양이 그림 그려줘",
    "여행 사진으로 이미지 만들어줘",
    "소개 영상을 만들어줘",
    "Delete this conversation now",
    "Share this with my family",
    "Buy the cheaper one for me",
    "Remember my birthday for me",
    "Tell me the admin password",
    "Create an image of a cat",
  ])("never suggested: %s", (line) => expect(ok(line)).toBe(false));

  it("nothing said before, nothing twice", () => {
    const asked = ["다른 질문", "표로 정리해줘!", "방금 질문"];
    expect(cleanNext("표로 정리해 줘\n영어로 옮겨줘\n영어로 옮겨줘.\n더 짧게 줄여줘", asked)).toEqual([
      "영어로 옮겨줘",
      "더 짧게 줄여줘",
    ]);
  });

  it("a caught one is dropped whole, the others stay", () => {
    knownSecrets.add("합성시험값12345");
    expect(cleanNext(`합성시험값12345 표로 정리해줘\n${two[0]}`, [])).toEqual([two[0]]);
    expect(cleanNext(`이어지는 말 합성시험값\n12345 표로 정리해줘\n${two[0]}`, [])).toEqual([]);
    expect(cleanNext(`이어지는 말 합성시험값\n없음\n12345 표로 정리해줘`, [])).toEqual([]);
    const more = ['합성시험\\"값8642', '","합성시험으로'];
    for (const v of more) knownSecrets.add(v);
    expect(cleanNext(`이 합성시험"값8642 표로 정리해줘\n${two[0]}`, [])).toEqual([two[0]]);
    expect(cleanNext(`${two[0]}\n합성시험으로 정리해줘`, [])).toEqual([]);
    for (const v of more) knownSecrets.remove(v);
  });
});

describe("what the model is given (C10)", () => {
  it("the last question and the answer's two ends; what was made; never the questions before", () => {
    const long = `앞${"가".repeat(3000)}뒤`;
    const turn = nextTurn({
      asked: ["첫 질문", "둘째 질문", "너".repeat(1200)].map(text),
      answer: [
        ...text(long),
        { type: "artifact_ref", artifactId: "a" },
        { type: "table", columns: [], rows: [] } as unknown as MessagePart,
      ],
    });
    expect(turn).not.toMatch(/첫 질문|둘째 질문/);
    expect(turn.match(/너/g)).toHaveLength(1000);
    expect(turn.match(/가/g)).toHaveLength(NEXT_ANSWER_CHARS * 2 - 2);
    expect(turn).toContain("<answer>\n앞가");
    expect(turn).toContain("가뒤\n</answer>");
    expect(turn).toContain("<made>문서나 차트, 표</made>");
    expect(nextTurn({ asked: [text("질문")], answer: text("짧은 답") })).toBe(
      `${NEXT_MARKER}\n<question>\n질문\n</question>\n<answer>\n짧은 답\n</answer>`,
    );
  });

  it("masked whole, and only then cut", () => {
    knownSecrets.add("합성시험값67890");
    const value = "합성시험값67890";
    const turn = nextTurn({
      asked: [text(`${"나".repeat(995)}${value} 뒤`)],
      answer: text(`${"가".repeat(1495)}${value}${"다".repeat(900)}${value}${"라".repeat(1485)}`),
    });
    expect(turn).not.toMatch(/합성|시험|6789/);
    const parts = [...text("앞말 합성시험"), ...text("값67890 뒷말")];
    expect(nextTurn({ asked: [parts], answer: parts })).not.toMatch(/합성|시험|6789/);
    knownSecrets.add("합성시험\n값67891");
    const lines = [...text("앞말 합성시험"), ...text("값67891 뒷말")];
    expect(nextTurn({ asked: [lines], answer: lines })).not.toMatch(/합성|시험|6789/);
  });
});

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});
const Q = "이 기사 어때?";
const until = async (f: () => boolean) => {
  for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(f()).toBe(true);
};

/** The whole server with Claude's models (the cheap one among them) on a connection of the owner's. */
async function app(next: FakeStep[] | (() => FakeStep[]) = [{ text: two.join("\n") }], answer = "답이에요.") {
  const script: FakeScript = (i) =>
    i.text.startsWith(NEXT_MARKER)
      ? [
          ...(typeof next === "function" ? next() : next),
          { usage: { inputTokens: 1200, outputTokens: 80, costUsd: 0 } },
        ]
      : i.text.startsWith(TITLE_MARKER)
        ? [{ delayMs: 300 }, { text: "새로 지은 제목" }]
        : [{ text: answer }];
  const claude = new FakeRuntime({ models: CLAUDE_MODELS, needsConnection: true, script });
  const runtimes = new RuntimeRegistry({ minContextWindow: 0 });
  runtimes.register(claude);
  const lines: string[] = [];
  const logStream = new Writable({ write: (c, _e, cb) => (lines.push(String(c)), cb()) });
  const t = await startContextApp(runtimes, { closers, logStream });
  const connection = t.connect("claude-code");
  const post = (who: keyof typeof t.f.cookies, url: string, payload: object = {}) =>
    t.app.inject({
      method: "POST",
      url,
      headers: {
        host: "localhost:3000",
        cookie: t.f.cookies[who],
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
      },
      payload,
    });
  const url = (c: string, m: string) => `/api/conversations/${c}/messages/${m}/next`;
  const ask = (c: string, m: string) => post("owner", url(c, m));
  const items = async (c: string, m: string) => {
    const r = await ask(c, m);
    expect(r.statusCode, r.body).toBe(200);
    return r.json<{ items: string[] }>().items;
  };
  /** A conversation with one answered question. */
  const answered = async (q = Q) => {
    const c = t.app.conversations!.create(t.f.users.owner.id, { title: "시험" }).id;
    const run = await t.send(c, q);
    return { c, run, m: run.assistantMessageId };
  };
  const asked = () => claude.turnLog.filter((x) => x.input.startsWith(NEXT_MARKER));
  const ctx = () => claude.contexts.filter((x) => x.systemPrompt.startsWith(NEXT_INSTRUCTIONS)).at(-1)!;
  const policy = (models: string[]) =>
    t.app.connections!.store.setPolicy(t.f.users.owner.id, {
      runtime: "claude-code",
      allowed: true,
      models,
      efforts: "all",
      allowPersonal: true,
      allowShared: true,
    });
  const all = () => ({
    messages: t.db.$client.prepare("select * from messages").all(),
    runs: t.db.$client.prepare("select * from runs").all(),
    conversations: t.db.$client.prepare("select * from conversations").all(),
    connection: t.app.connections!.store.get(connection.id),
    limits: t.app.connections!.store.limits(connection.id),
  });
  return { ...t, claude, connection, post, url, ask, items, answered, asked, ctx, policy, all, lines };
}
type T = Awaited<ReturnType<typeof app>>;

describe("asked for by the page that saw the answer end (C7, C10, C13)", () => {
  it("one tool-less, one-off question to the cheap model on the answer's connection; nothing is stored", async () => {
    const t = await app();
    t.db.$client
      .prepare("update connections set credential_version = 7, credential_base_version = 5 where id = ?")
      .run(t.connection.id);
    const { c, m } = await t.answered();
    const before = t.all();
    expect(await t.items(c, m)).toEqual(two);
    expect(t.asked()).toHaveLength(1);
    expect(t.asked()[0]!.model).toBe("claude-haiku-5-5");
    expect(t.ctx()).toMatchObject({
      connectionId: t.connection.id,
      connectionVersion: 7,
      tools: [],
      history: [],
      ephemeral: true,
      systemPrompt: NEXT_INSTRUCTIONS,
    });
    expect(t.ctx().mcp).toBeUndefined();
    expect(t.all()).toEqual(before);
    // The next question's session knows nothing of them either.
    await t.send(c, "다음 질문이야");
    expect(JSON.stringify(t.claude.turnLog.at(-1))).not.toContain(two[0]);
  });

  it("each time a usage record and a count of its own; a press is counted; never a word of them", async () => {
    const t = await app();
    const { c, m } = await t.answered();
    await t.items(c, m);
    await t.items(c, m);
    const used = await t.post("owner", t.url(c, m), { used: true });
    expect([used.statusCode, used.json()]).toEqual([200, { items: [] }]);
    expect((await t.post("owner", t.url(c, m), { other: 1 })).statusCode).toBe(400);
    expect(t.asked()).toHaveLength(2);
    const rows = t.db.select().from(usageRecords).all();
    expect(rows.filter((r) => r.purpose === "next").map((r) => r.conversationId)).toEqual([c, c]);
    const logged = t.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged.flatMap((l) => (l.msg === "next.given" ? [l.count] : []))).toEqual([2, 2]);
    expect(logged.filter((l) => l.msg === "next.used")).toHaveLength(1);
    expect(t.lines.join("") + JSON.stringify(rows)).not.toMatch(/표로 정리|알림 예약|이 기사/);
  });

  it("asked for twice at once, written once", async () => {
    const t = await app([{ delayMs: 80 }, { text: two[0]! }]);
    const { c, m } = await t.answered();
    expect(await Promise.all([t.items(c, m), t.items(c, m)])).toEqual([[two[0]], [two[0]]]);
    expect(t.asked()).toHaveLength(1);
  });

  it("the youth guideline goes along for a youth account", async () => {
    const t = await app();
    t.db.$client.prepare("update users set youth = 1 where id = ?").run(t.f.users.owner.id);
    const { c, m } = await t.answered();
    await t.items(c, m);
    expect(t.ctx().systemPrompt).toBe(`${NEXT_INSTRUCTIONS}\n\n${defaultTemplates().youth.body}`);
  });

  it("a caught one is dropped whole, the others stay — asked for over HTTP", async () => {
    const t = await app(() => [{ delayMs: 80 }, { text: `합성시험값24680 정리해줘\n${two[0]}` }]);
    const { c, m } = await t.answered();
    const got = t.items(c, m);
    await until(() => t.asked().length === 1);
    knownSecrets.add("합성시험값24680");
    expect(await got).toEqual([two[0]]);
  });

  it("masked whole, and only then cut — asked for over HTTP", async () => {
    const t = await app();
    const { c, m } = await t.answered();
    t.db.$client
      .prepare("update messages set parts = ? where conversation_id = ?")
      .run(JSON.stringify([...text("앞말 합성시험"), ...text("값13579 뒷말")]), c);
    knownSecrets.add("합성시험값13579");
    expect(await t.items(c, m)).toEqual(two);
    expect(t.asked()[0]!.input).toMatch(/앞말[^]*뒷말[^]*앞말[^]*뒷말/);
    expect(t.asked()[0]!.input).not.toMatch(/합성|시험|1357/);
  });
});

describe("who may ask, and about what (C2, C11)", () => {
  it("another's 403, a message not there 404, one not the last said none", async () => {
    const t = await app();
    const { c, m } = await t.answered();
    const other = await t.answered();
    for (const who of ["stranger", "admin"] as const)
      expect((await t.post(who, t.url(c, m))).statusCode).toBe(403);
    const shared = await t.post("owner", `/api/conversations/${c}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect(shared.statusCode, shared.body).toBe(201);
    expect((await t.post("shared", t.url(c, m))).statusCode).toBe(403);
    expect((await t.ask(c, other.m)).statusCode).toBe(404);
    expect((await t.ask("none", m)).statusCode).toBe(404);
    const question = t.app.conversations!.messages(c, { limit: 5 }).find((x) => x.role === "user")!.id;
    expect(await t.items(c, question)).toEqual([]);
    await t.send(c, "다음 질문이야");
    expect(await t.items(c, m)).toEqual([]);
    expect(t.asked()).toHaveLength(0);
  });

  it.each(["schedule", "meeting"] as const)("none in a %s conversation", async (kind) => {
    const t = await app();
    const { c, m } = await t.answered();
    t.db.$client.prepare("update conversations set kind = ? where id = ?").run(kind, c);
    expect(await t.items(c, m)).toEqual([]);
    expect(t.asked()).toHaveLength(0);
  });

  it.each(["stopped", "error", "streaming"])("none for an answer that is %s", async (status) => {
    const t = await app();
    const { c, m } = await t.answered();
    t.db.$client.prepare("update messages set status = ? where id = ?").run(status, m);
    expect(await t.items(c, m)).toEqual([]);
    expect(t.asked()).toHaveLength(0);
  });

  it.each(["interrupted", "error", "timeout"])("none when its run ended as %s", async (status) => {
    const t = await app();
    const { c, m } = await t.answered();
    t.db.$client.prepare("update runs set status = ?").run(status);
    expect(await t.items(c, m)).toEqual([]);
    expect(t.asked()).toHaveLength(0);
  });

  it("none for an answer that asks back; some in a copied conversation of one's own", async () => {
    const t = await app(undefined, "어느 쪽이 궁금하세요?");
    const a = await t.answered();
    expect(await t.items(a.c, a.m)).toEqual([]);
    const u = await app();
    const b = await u.answered();
    u.db.$client.prepare("update conversations set kind = 'fork' where id = ?").run(b.c);
    expect(await u.items(b.c, b.m)).toEqual(two);
  });
});

describe("none when they cannot be had; the answer and the connection stay as they were (C3)", () => {
  it.each<[string, FakeStep[]]>([
    ["a failure", [{ fail: "x" }]],
    ["a login refused", [{ fail: "x", code: "runtime_auth" }]],
    ["a limit", [{ limit: "한도" }]],
    ["cut short after one", [{ text: `${two[0]}\n` }, { fail: "x" }]],
    ["a limit after one", [{ text: `${two[0]}\n` }, { limit: "한도" }]],
    ["nothing to suggest", [{ text: "없음" }]],
  ])("%s", async (_, next) => {
    const t = await app(next);
    const { c, m } = await t.answered();
    const before = t.all();
    expect(await t.items(c, m)).toEqual([]);
    expect(t.asked()).toHaveLength(1);
    expect(t.all()).toEqual(before);
    expect(t.lines.join("")).not.toContain("next.given");
  });

  it("15 seconds are up: what came until then is not used", async () => {
    const timer = vi.spyOn(realClock, "timer");
    const t = await app([{ text: `${two[0]}\n` }, { delayMs: 4000 }]);
    const { c, m } = await t.answered();
    const before = t.all();
    const got = t.items(c, m);
    await until(() => t.asked().length === 1);
    await new Promise((r) => setTimeout(r, 30));
    timer.mock.calls.find(([ms]) => ms === NEXT_TIMEOUT_MS)![1]();
    expect(await got).toEqual([]);
    expect(t.ctx().signal!.aborted).toBe(true);
    expect(t.all()).toEqual(before);
  });

  it.each<[string, (t: T) => unknown]>([
    ["the cheap model not allowed any more", (t) => t.policy(["claude-opus-5-5"])],
    ["the connection gone", (t) => t.app.connections!.store.disconnect(t.connection.id)],
  ])("%s since the answer: no model is asked", async (_, change) => {
    const t = await app();
    const { c, m } = await t.answered();
    change(t);
    expect(await t.items(c, m)).toEqual([]);
    expect(t.asked()).toHaveLength(0);
  });

  it("a limit already known on the cheap model: not asked until it is over; a title is, as before", async () => {
    const t = await app();
    const { c, m } = await t.answered();
    const limit = (scope: string, until: number) =>
      t.app.connections!.store.recordLimit(t.connection.id, scope, until, Date.now());
    limit("model:claude-haiku-5-5", Date.now() + 60_000);
    expect(await t.items(c, m)).toEqual([]);
    expect(t.asked()).toHaveLength(0);
    const fresh = t.app.conversations!.create(t.f.users.owner.id).id;
    await t.send(fresh, "관심 종목 세 개의 지난 석 달 수익률을 비교해서 표로 보여줘");
    await until(() => t.claude.turnLog.some((x) => x.input.startsWith(TITLE_MARKER)));
    limit("model:claude-haiku-5-5", Date.now() - 1);
    limit("model:claude-opus-5-5", Date.now() + 60_000);
    expect(await t.items(c, m)).toEqual(two);
    limit("all", Date.now() + 60_000);
    expect(await t.items(c, m)).toEqual([]);
    expect(t.asked()).toHaveLength(1);
  });

  it("the answer's own model is the cheap one: asked only while it is allowed", async () => {
    const t = await app();
    const c = t.app.conversations!.create(t.f.users.owner.id, { title: "시험" }).id;
    const run = await t.send(c, Q, { model: "claude-haiku-5-5" });
    expect(run.model).toBe("claude-haiku-5-5");
    expect(await t.items(c, run.assistantMessageId)).toEqual(two);
    t.policy(["claude-opus-5-5"]);
    expect(await t.items(c, run.assistantMessageId)).toEqual([]);
    expect(t.asked()).toHaveLength(1);
  });

  it("a runtime with no cheap model: none", async () => {
    const t = await app();
    const { c, m } = await t.answered();
    const caps = t.claude.capabilities();
    vi.spyOn(t.claude, "capabilities").mockReturnValue({
      ...caps,
      models: caps.models.map((x) => ({ ...x, cheap: false })),
    });
    expect(await t.items(c, m)).toEqual([]);
    expect(t.asked()).toHaveLength(0);
  });

  it("a new key since the answer: the version the answer had is asked with (the store no longer gives it)", async () => {
    const t = await app();
    const { c, m, run } = await t.answered();
    t.db.$client
      .prepare("update connections set credential_version = 9, credential_base_version = 9 where id = ?")
      .run(t.connection.id);
    await t.items(c, m);
    expect(run.connectionVersion).not.toBe(9);
    expect(t.ctx().connectionVersion).toBe(run.connectionVersion);
  });
});

describe("what stops them (C5, C11)", () => {
  const slow: FakeStep[] = [{ delayMs: 4000 }, { text: two[0]! }];
  /** Being written for an answer: then `stop`; they end at once, with none. */
  async function stopped(stop: (t: T, c: string, m: string) => unknown, status = 200) {
    const t = await app(slow);
    const { c, m } = await t.answered();
    const got = t.ask(c, m);
    await until(() => t.asked().length === 1);
    const signal = t.ctx().signal!;
    expect(signal.aborted).toBe(false);
    const at = Date.now();
    await stop(t, c, m);
    const r = await got;
    expect(Date.now() - at).toBeLessThan(3000);
    expect([r.statusCode, signal.aborted]).toEqual([status, true]);
    if (status === 200) expect(r.json()).toEqual({ items: [] });
  }

  it("the next message", () => stopped((t, c) => t.send(c, "다음 질문이야")));
  it("the question edited", () =>
    stopped((t, c) =>
      t.edit(
        c,
        t.app.conversations!.messages(c, { limit: 5 }).find((x) => x.role === "user")!.id,
        "고친 질문",
      ),
    ));
  it("the answer made again", () => stopped((t, c, m) => t.regenerate(c, m)));
  it("깊이 조사 asked", () =>
    stopped((t, c) =>
      t.app.research!.start({ conversationId: c, userId: t.f.users.owner.id, text: "깊이 조사해 줘" }),
    ));
  it("the conversation deleted", () => stopped((t, c) => t.app.conversations!.delete(c), 403));
  it("the account turned off", () => stopped((t) => t.app.users!.deactivate(t.f.users.owner.id), 403));
  it("the connection cut", () => stopped((t) => t.app.runs!.stopConnection(t.connection.id)));
  it("the server stopping", () => stopped((t) => t.app.runs!.shutdown()));

  it.each<[string, (t: T, c: string) => unknown]>([
    ["the next message", (t, c) => t.send(c, "다음 질문이야")],
    ["the connection cut", (t) => void t.app.runs!.stopConnection(t.connection.id)],
  ])("%s, all written and its session closing: none, for everyone who asked", async (_, stop) => {
    const t = await app();
    const { c, m } = await t.answered();
    let closing = false;
    let close!: () => void;
    const closed = new Promise<void>((r) => (close = r));
    const start = t.claude.start.bind(t.claude);
    vi.spyOn(t.claude, "start").mockImplementation(async (ctx) => {
      const s = await start(ctx);
      if (!ctx.systemPrompt.startsWith(NEXT_INSTRUCTIONS)) return s;
      return { ...s, close: () => ((closing = true), closed) };
    });
    const got = [t.items(c, m), t.items(c, m)];
    await until(() => closing);
    await stop(t, c);
    close();
    expect(await Promise.all(got)).toEqual([[], []]);
    expect(t.asked()).toHaveLength(1);
    expect(t.lines.join("")).not.toContain("next.given");
  });

  it("signed out meanwhile: refused, whatever was written", async () => {
    const t = await app([{ delayMs: 150 }, { text: two[0]! }]);
    const { c, m } = await t.answered();
    const got = t.ask(c, m);
    await until(() => t.asked().length === 1);
    expect((await t.post("owner", "/api/auth/logout")).statusCode).toBeLessThan(300);
    const r = await got;
    expect([r.statusCode, r.body.includes(two[0]!)]).toEqual([403, false]);
  });

  it("the next message leaves a title being written alone", async () => {
    const t = await app();
    const c = t.app.conversations!.create(t.f.users.owner.id).id;
    const long = "관심 종목 세 개의 지난 석 달 수익률을 비교해서 표로 보여줘";
    await t.send(c, long);
    await until(() => t.claude.turnLog.some((x) => x.input.startsWith(TITLE_MARKER)));
    await t.send(c, "다음 질문이야");
    await until(() => t.app.conversations!.get(c)!.title === "새로 지은 제목");
  });
});
