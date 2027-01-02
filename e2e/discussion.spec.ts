import fs from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { DiscussionJob } from "../packages/shared/src/discussion.js";
import { KITCHEN_PAGES } from "../apps/server/src/runtime/fake-citations.js";
import { DISCUSSION_FIXTURE, fixtureText } from "../apps/server/src/runtime/fake-discussion.js";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";
import { still } from "./thread-follow-helpers.js";

/**
 * 토론 (#665, PRD FR-18) on the screen: its button in the composer, the plan card, everyone's texts as they are written,
 * the closing and the record document. The server has it turned on (`playwright.config.ts`); the FakeRuntime answers
 * each step (`fake-discussion.ts`). Turned off is seen by changing what the server answers. Each test has an account of
 * its own (one job at a time per account).
 */
const OFF = "토론은 지금 새로 시작할 수 없어요. 저장된 토론은 그대로 읽을 수 있어요.";
const NAMES = DISCUSSION_FIXTURE.people.map((p) => p.name);

const box = (page: Page) => page.getByLabel("메시지 입력");
const startButton = (page: Page) => page.getByTestId("discussion-start");
const cardOf = (page: Page) => page.getByTestId("discussion-card");
/** The texts that are open: everyone's of every stage, or of one. */
const textsOf = (card: Locator, stage?: string) =>
  card.locator(`[data-testid="discussion-turn"]${stage ? `[data-stage-of="${stage}"]` : ""}`);
const STAGES = ["first", "ask", "answer", "revise"] as const;
/** As the server tells of the job from now on: what it holds, changed by `as` (null: as it is). */
async function toldAs(page: Page) {
  let as: ((job: DiscussionJob) => object) | null = null;
  await page.route(/\/api\/research\/[^/]+$/, async (route) => {
    const response = await route.fetch();
    const job = (await response.json()) as DiscussionJob;
    await route.fulfill({ response, json: as ? { ...job, ...as(job) } : job });
  });
  return (next: typeof as) => void (as = next);
}
/** … still going, `over` of everyone's texts finished (`stage-person`, in any order); the rest of that stage being written, the later ones not begun. */
const going =
  (version: number, over: (key: string) => boolean) =>
  (job: DiscussionJob): object => {
    const at = STAGES.findIndex((s) => job.plan!.people.some((p) => !over(`${s}-${p.id}`)));
    const cut =
      <T extends { person: string }>(stage: (typeof STAGES)[number], empty: object) =>
      (t: T) =>
        STAGES.indexOf(stage) > at
          ? { ...t, ...empty, status: "waiting" }
          : over(`${stage}-${t.person}`)
            ? t
            : { ...t, ...empty, status: "running" };
    const none = { line: "", body: "", changed: "", objection: "" };
    return {
      version,
      status: "researching",
      endedAt: null,
      document: false,
      closing: false,
      turns: job.turns.map((t) => cut<typeof t>(t.round === 1 ? "first" : "revise", none)(t)),
      asks: job.asks!.map(cut("ask", { parts: [] })),
      answers: job.answers!.map((a) =>
        a.parts.length || at < 2 ? cut<typeof a>("answer", { parts: [] })(a) : a,
      ),
    };
  };
/** How far under the thread's top an element is, for one that must not move. */
const topOf = (l: Locator) => l.evaluate((e) => Math.round(e.getBoundingClientRect().top));
/** Waits for the card's state. */
const at = (card: Locator, status: string, timeout = 15_000) =>
  expect(card).toHaveAttribute("data-status", status, { timeout });

async function open(page: Page, baseURL: string, label: string) {
  await signIn(page, baseURL, await newMember(page.context().browser()!, baseURL, label));
  const c = await newConversation(page.request, baseURL, "토론할 대화");
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  return c;
}
async function start(page: Page, topic: string, status = "awaiting_approval") {
  await box(page).fill(topic);
  await startButton(page).click();
  const card = cardOf(page).last();
  await at(card, status);
  return card;
}
/**
 * Presses a button at the end of the card, with the thread read to its end first. Playwright scrolls one just into view,
 * where "↓ 맨 아래로" comes over it a moment after: a press then is down on the one and up on the other, no click.
 */
async function pressAtEnd(page: Page, button: Locator) {
  await page.locator(".thread").evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(page.getByRole("button", { name: "맨 아래로" })).toHaveCount(0);
  await button.click();
}
/**
 * Reads up from the thread's end by the reader's own hand: it follows no more (FR-3.1). After a scroll made by code it
 * would: it goes back to its end with the next text.
 */
async function readUp(page: Page, px: number) {
  await page.locator(".thread").hover();
  await page.mouse.wheel(0, -px);
  await expect(page.getByRole("button", { name: "맨 아래로" })).toBeVisible();
  await still(page);
}
/** The composer's buttons, its 보내기 (or 말하기) too, on one row. */
const oneRow = async (page: Page) => {
  const mid = async (b: Locator) => {
    const r = (await b.boundingBox())!;
    return r.y + r.height / 2;
  };
  const last = page.locator(".composer .bar > button").last();
  expect(Math.abs((await mid(startButton(page))) - (await mid(last)))).toBeLessThan(2);
  expect(Math.abs((await mid(startButton(page))) - (await mid(page.locator("#runtime-chip"))))).toBeLessThan(
    2,
  );
};
/** Nothing wider than the screen, nor the card's parts than the card. */
const sideways = (page: Page) =>
  page.evaluate(() => {
    const over = [document.documentElement, ...document.querySelectorAll('[data-testid="discussion-card"] *')]
      .filter((e) => !e.classList.contains("sr-only") && getComputedStyle(e).display !== "inline")
      .filter((e) => e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0 && e.tagName !== "INPUT");
    return over.map((e) => `${e.tagName}.${e.className} ${e.scrollWidth}>${e.clientWidth}`);
  });

test("from the topic to the record: the plan edited and approved, each text as it is written, folded by nobody but the reader", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-all");
  const card = await start(page, "느린 토론: 작은 부엌을 넓게 쓰려면?");
  // The topic is the user's message, and only it left the composer.
  await expect(page.getByTestId("user-message").last()).toContainText("느린 토론: 작은 부엌을 넓게 쓰려면?");
  await expect(box(page)).toHaveValue("");
  await expect(card.getByTestId("discussion-title")).toHaveText(DISCUSSION_FIXTURE.title);
  await expect(card.getByTestId("discussion-person")).toHaveCount(4);
  await expect(card).toContainText("예상 5분 · 최대 15분");
  await expect(card).toContainText("승인하면 모델을 많아야 18번 불러요.");

  // 고치기: another kind, a name, one person fewer.
  await card.getByTestId("discussion-edit").click();
  await card.getByRole("button", { name: "창작" }).click();
  await card.getByRole("textbox", { name: "1번째 사람의 이름" }).fill("살림하는 사람");
  await card.getByRole("button", { name: "2번째 사람 빼기" }).click();
  await expect(card.getByRole("button", { name: "3번째 사람 빼기" })).toBeDisabled(); // (the one who objects)
  await expect(card).toContainText("승인하면 모델을 많아야 14번 불러요.");
  const approved = page.waitForRequest((r) => r.method() === "POST" && /\/approve$/.test(r.url()));
  await pressAtEnd(page, card.getByRole("button", { name: "고친 계획으로 승인" }));
  expect((await approved).postDataJSON()).toEqual({
    mode: "create",
    people: [
      { ...DISCUSSION_FIXTURE.people[0], name: "살림하는 사람", count: 1 },
      { ...DISCUSSION_FIXTURE.people[2], count: 1 },
      { ...DISCUSSION_FIXTURE.people[3], count: 1 },
    ],
    gather: DISCUSSION_FIXTURE.gather.join("\n"),
  });

  // Written one under the other, each whole as it comes; who is writing is said once, under them.
  await expect(card.getByTestId("discussion-writing")).toContainText("쓰고 있어요");
  await expect(textsOf(card).first()).toContainText(fixtureText("살림하는 사람", "first"));
  await expect(card.getByTestId("discussion-stage")).toContainText("/ 15분");

  // Its end folds nothing (#721 C9); the closing and the record come under the card, as an answer's.
  await at(card, "done", 20_000);
  await expect(card.getByTestId("discussion-writing")).toHaveCount(0);
  for (const stage of [...STAGES, "changed"]) await expect(textsOf(card, stage)).toHaveCount(3);
  // `@이름` is marked, in a question as in an answer's.
  await expect(textsOf(card, "ask").first().locator(".discussion-at")).toHaveText(`@${NAMES[2]!}`);
  const reply = page.getByTestId("assistant").last();
  await expect(reply.getByRole("heading", { name: "남은 갈림" })).toBeVisible();
  const record = reply.getByTestId("artifact-card");
  await expect(record).toHaveCount(1);
  await expect(record).toContainText(`토론 기록 — ${DISCUSSION_FIXTURE.title}`);
  await expect(record).not.toContainText("보고서");

  // The record (C14): opened, and its original downloaded — every text in it.
  await record.click();
  await expect(page.getByTestId("artifact-text")).toContainText(fixtureText("살림하는 사람", "revise"));
  const download = page.waitForEvent("download");
  await page.getByTestId("artifact-download").click();
  const source = fs.readFileSync(await (await download).path(), "utf8");
  for (const name of ["살림하는 사람", NAMES[2]!, NAMES[3]!])
    for (const stage of ["first", "revise"] as const) expect(source).toContain(fixtureText(name, stage));
  for (const s of ["질문이에요", "답이에요"]) expect(source).toContain(s);
});

test("자료를 먼저 모으기: what is looked for edited, what is found under its number, and gone to from a text that names it (#721 C14–C18)", async ({
  page,
  browser,
  baseURL,
}) => {
  const c = await open(page, baseURL!, "disc-gather");
  const card = await start(page, "느린 토론: 작은 부엌");
  await expect(card.getByRole("button", { name: "자료를 먼저 모으기" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(card).toContainText("모델을 한 번 더 부르고, 그 안에서 검색 도구를 최대 12번 써요.");
  const sought = card.getByRole("textbox", { name: "웹에서 찾을 것" });
  await expect(sought).toHaveValue(DISCUSSION_FIXTURE.gather.join("\n"));
  await sought.fill("줄\n".repeat(6));
  await expect(card.getByTestId("discussion-gather-rule")).toContainText("찾을 것은 5줄까지");
  await expect(card.getByTestId("discussion-approve")).toBeDisabled();
  await sought.fill("덮인 조리대의 비율\n벽 선반의 값\n옆집의 사례");
  const approved = page.waitForRequest((r) => r.method() === "POST" && /\/approve$/.test(r.url()));
  await pressAtEnd(page, card.getByTestId("discussion-approve"));
  expect((await approved).postDataJSON()).toEqual({
    gather: "덮인 조리대의 비율\n벽 선반의 값\n옆집의 사례",
  });

  // Nobody writes until it is there; then it stands first, and the texts come under it.
  await expect(card.getByTestId("discussion-gathering")).toBeVisible();
  await expect(card.getByTestId("discussion-stage")).toContainText("자료 모으기");
  await expect(textsOf(card)).toHaveCount(0);
  const found = card.getByTestId("discussion-material");
  await expect(found).toHaveCount(2);
  for (const s of ["부엌 선반 값 비교", "가나다 신문", "날짜 없음", KITCHEN_PAGES[1]!.url])
    await expect(found.nth(1).getByText(s, { exact: true })).toBeVisible();
  await expect(found.nth(0).getByText("2026-10-02", { exact: true })).toBeVisible();
  const when = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} KST$/;
  await expect(card.getByTestId("discussion-gathered").getByText(when)).toBeVisible();
  await expect(found.nth(0).getByRole("link")).toHaveAttribute("href", KITCHEN_PAGES[0]!.url);
  await expect(card.getByTestId("discussion-lacking").getByRole("listitem")).toHaveText(["옆집의 사례"]);
  await expect(textsOf(card, "first").first()).toContainText("값은 달라요 [자료 2]. 길이도요 [없는 자료].");
  await at(card, "done", 20_000);

  // `[자료 2]`: open it is gone to as it stands, folded it is opened first.
  const pressed = async (ref: Locator) => {
    await ref.click();
    await expect(found.nth(1)).toBeInViewport();
    await expect(found.nth(1)).toBeFocused();
  };
  await pressed(textsOf(card, "revise").last().getByRole("button", { name: "[자료 2]" }));
  await page.reload();
  await expect(card.getByRole("button", { name: "자료 2개" })).toHaveAttribute("aria-expanded", "false");
  await expect(found).toHaveCount(0);
  await card.getByRole("button", { name: "고쳐 쓴 의견 4개" }).click();
  await pressed(textsOf(card, "revise").last().getByRole("button", { name: "[자료 2]" }));
  await card.getByTestId("discussion-all").click();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await sideways(page), `at ${width}`).toEqual([]);
  }

  // Who it is shared with reads the same, and goes to it the same way.
  const viewer = await newMember(browser, baseURL!, "disc-viewer");
  const share = await page.request.post(`/api/conversations/${c.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const theirs = await ctx.newPage();
  await signIn(theirs, baseURL!, viewer);
  await theirs.goto(`/shared/${((await share.json()) as { id: string }).id}`);
  const seen = cardOf(theirs);
  await seen.getByRole("button", { name: "고쳐 쓴 의견 4개" }).click();
  await textsOf(seen, "revise").first().getByRole("button", { name: "[자료 2]" }).click();
  await expect(seen.getByTestId("discussion-material").nth(1)).toBeFocused();
  await expect(seen.getByTestId("discussion-gathered").getByText(when)).toBeVisible();
  await expect(seen.getByTestId("discussion-address").nth(1)).toHaveText(KITCHEN_PAGES[1]!.url);
  await expect(seen.getByTestId("discussion-material").nth(0).getByRole("link")).toHaveAttribute(
    "href",
    KITCHEN_PAGES[0]!.url,
  );
  await ctx.close();
});

test("nothing found: ended before anyone writes, and said so; 주어진 것만으로 then goes as ever (#721 C14, C17)", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-none");
  const none = await start(page, "자료 없이 작은 부엌");
  await pressAtEnd(page, none.getByTestId("discussion-approve"));
  await at(none, "failed");
  await expect(none.getByTestId("discussion-ended")).toHaveText("쓸 만한 자료를 찾지 못했어요.");
  await expect(textsOf(none)).toHaveCount(0);

  const card = await start(page, "자료 없이 작은 부엌");
  await pressAtEnd(page, card.getByRole("button", { name: "주어진 것만으로" }));
  await expect(card.getByRole("textbox")).toHaveCount(0);
  for (const s of ["예상 2분 · 최대 15분", "웹이나 파일은 찾지 않아요", "많아야 17번"])
    await expect(card).toContainText(s);
  const approved = page.waitForRequest((r) => r.method() === "POST" && /\/approve$/.test(r.url()));
  await pressAtEnd(page, card.getByTestId("discussion-approve"));
  expect((await approved).postDataJSON()).toEqual({});
  await at(card, "done");
  await expect(card.getByRole("navigation")).not.toContainText("자료");
  await expect(card.getByTestId("discussion-ended")).toContainText("네 사람 · 질문 4개");
});

test("read again once over: what changed alone; the rest opened stage by stage, all at once, and gone to (#721 C6, C9)", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-read");
  const card = await start(page, "작은 부엌을 넓게 쓰려면?");
  await card.getByTestId("discussion-approve").click();
  await at(card, "done");
  await page.reload();
  await expect(textsOf(card, "changed")).toHaveCount(4);
  await expect(textsOf(card)).toHaveCount(4);

  // Of each the first line beside the one now, and whether it changed: as its writer says, or not said at all.
  const changed = (i: number) => textsOf(card, "changed").nth(i);
  await expect(card.getByRole("button", { name: /^달라진 점 · 넷 가운데 둘이 달라졌어요/ })).toBeVisible();
  for (const [i, name] of NAMES.entries()) {
    await expect(changed(i).getByTestId("discussion-then")).toHaveText(`${name}의 처음 한 줄`);
    await expect(changed(i).getByTestId("discussion-since")).toHaveText(`${name}의 지금 한 줄`);
  }
  await expect(changed(0).getByTestId("discussion-changed")).toHaveText("적지 않았어요");
  await expect(changed(0).getByTestId("discussion-objection")).toHaveText("적지 않았어요");
  await expect(changed(0).getByTestId("discussion-moved")).toHaveCount(0);
  await expect(changed(1).getByTestId("discussion-moved")).toHaveText("달라졌어요");
  await expect(changed(3).getByTestId("discussion-moved")).toHaveText("그대로예요");

  // A stage, by its name and how many there are; whose text it is, is what a screen reader is told (C20).
  const ask = card.getByRole("button", { name: "질문 4개" });
  await expect(ask).toHaveAttribute("aria-expanded", "false");
  await ask.click();
  await expect(card.getByRole("button", { name: "묻기", exact: true }).last()).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(textsOf(card, "ask")).toHaveCount(4);
  await expect(textsOf(card, "ask").first()).toContainText(`${NAMES[0]!} 묻기`);
  await expect(textsOf(card, "ask").nth(2)).toContainText("아무에게도 묻지 않았어요");
  await expect(textsOf(card, "first")).toHaveCount(0);

  await card.getByTestId("discussion-all").click();
  await expect(textsOf(card)).toHaveCount(20);
  await expect(textsOf(card, "answer").first()).toContainText(`질문 2${NAMES[3]!}`);
  await expect(textsOf(card, "answer").last()).toHaveText(`${NAMES[3]!}받은 질문이 없었어요`);
  const steps = card.getByRole("navigation", { name: "차례로 건너뛰기" });
  await steps.getByRole("button", { name: "답하기" }).click();
  const answers = card.getByRole("heading", { name: "답하기" });
  await expect(answers).toBeInViewport();
  await expect(answers).toBeFocused();
  await steps.getByRole("button", { name: "정리" }).click();
  await expect(page.getByRole("heading", { name: "의견이 어떻게 움직였나" })).toBeInViewport();
  await card.getByTestId("discussion-all").click();
  await expect(textsOf(card)).toHaveCount(0);
});

test("still going: whoever ends first, each text comes under the ones there, and what is read does not move (#721 C8, C9)", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-order");
  const card = await start(page, "작은 부엌");
  await card.getByTestId("discussion-approve").click();
  await at(card, "done");
  // What the server holds, told again as of a time it was going; read every 3 seconds with its stream cut off.
  await page.route(/\/api\/research\/[^/]+\/events$/, (r) => r.abort());
  const told = await toldAs(page);
  const firsts = (k: string) => k.startsWith("first-");
  const shown = () =>
    textsOf(card).evaluateAll((li) =>
      li.map((e) => `${(e as HTMLElement).dataset.stageOf} ${e.querySelector("strong")?.textContent}`),
    );
  const all = (stage: string, n = 4) => NAMES.slice(0, n).map((w) => `${stage} ${w}`);
  const writing = card.getByTestId("discussion-writing");

  // The second and the third are over before the first: none of theirs yet.
  told(going(101, (k) => firsts(k) || k === "ask-p2" || k === "ask-p3"));
  await page.reload();
  await expect(writing).toHaveText(`${NAMES[0]!}쓰고 있어요 (뒤에 3명)`);
  // The name by itself: what is said of it is no part of the same line of text.
  expect(await writing.evaluate((e) => (e as HTMLElement).innerText.split("\n").filter(Boolean))).toEqual([
    NAMES[0]!,
    "쓰고 있어요 (뒤에 3명)",
  ]);
  expect(await shown()).toEqual(all("first"));
  await expect(card.getByTestId("discussion-stage")).toContainText("묻기 (0/4)");
  await readUp(page, 300);
  const reading = textsOf(card, "first").nth(2);
  const before = await topOf(reading);

  // The first ends: three at once.
  told(going(102, (k) => firsts(k) || /^ask-p[123]/.test(k)));
  await expect(writing).toHaveText(`${NAMES[3]!}쓰고 있어요`, { timeout: 10_000 });
  expect(await shown()).toEqual([...all("first"), ...all("ask", 3)]);
  expect(await topOf(reading)).toBe(before);

  // Folded now: what comes after it is open, of this stage and the next.
  await card.getByRole("button", { name: "묻기", exact: true }).last().click();
  await expect(textsOf(card, "ask")).toHaveCount(0);
  const now = await topOf(reading);
  told(going(103, (k) => firsts(k) || k.startsWith("ask-") || k === "answer-p1"));
  await expect(textsOf(card, "answer")).toHaveCount(1, { timeout: 10_000 });
  expect(await shown()).toEqual([...all("first"), `ask ${NAMES[3]!}`, `answer ${NAMES[0]!}`]);
  expect(await topOf(reading)).toBe(now);

  // Its end moves and folds nothing.
  told((job) => ({ ...job, version: 104 }));
  await at(card, "done");
  await expect(textsOf(card, "changed")).toHaveCount(4);
  await expect(textsOf(card, "ask")).toHaveCount(1);
  await expect(textsOf(card, "first")).toHaveCount(4);
  expect(await topOf(reading)).toBe(now);
});

test("one from before people asked each other: read as it was, and one that was going then, as failed (#721 C10)", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-old");
  const card = await start(page, "작은 부엌");
  await card.getByTestId("discussion-approve").click();
  await at(card, "done");
  const told = await toldAs(page);
  const old = (job: DiscussionJob) => ({
    asks: null,
    answers: null,
    turns: [1, 2, 3].flatMap((round) =>
      job.turns
        .filter((t) => t.round === (round === 1 ? 1 : 3))
        .map((t) => ({
          ...t,
          round,
          ...(round === 2 ? { body: "따지는 글", changed: "", objection: "" } : {}),
        })),
    ),
  });
  told(old);
  await page.reload();
  await expect(textsOf(card)).toHaveCount(4);
  await expect(textsOf(card, "changed").nth(1)).toContainText("바꾼 것");
  await card.getByRole("button", { name: "서로 따진 것 4개" }).click();
  await expect(textsOf(card, "argue")).toHaveCount(4);
  // … its line with it, which stands nowhere else.
  await expect(textsOf(card, "argue").first()).toContainText(`${NAMES[0]!}의 지금 한 줄따지는 글`);
  await expect(card).not.toContainText("질문");

  told((job) => {
    const { turns, ...rest } = old(job);
    const none = { line: "", body: "", changed: "", objection: "" };
    return {
      ...rest,
      turns: turns.map((t) => (t.round === 1 ? t : { ...t, ...none, status: "waiting" })),
      status: "failed",
      errorCode: "server_restart",
      document: false,
      closing: false,
    };
  });
  await page.reload();
  await expect(card.getByTestId("discussion-ended")).toContainText("서버 재시작으로 중단됐어요");
  await card.getByRole("button", { name: "첫 의견 4개" }).click();
  await expect(textsOf(card, "first")).toHaveCount(4);
  // The line saved with each first opinion can still be read.
  await expect(textsOf(card)).toHaveCount(8);
  for (const [i, name] of NAMES.entries())
    await expect(textsOf(card, "changed").nth(i)).toContainText(`${name}의 처음 한 줄`);
});

test("left while it goes on and come back to once over: what changed alone, though it was last seen going", async ({
  page,
  baseURL,
  isMobile,
}) => {
  const c = await open(page, baseURL!, "disc-left");
  const card = await start(page, "느린 토론: 작은 부엌");
  await card.getByTestId("discussion-approve").click();
  await expect(textsOf(card).first()).toBeVisible();
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.getByRole("link", { name: "✏️ 새 대화" }).click();
  await expect(card).toHaveCount(0);
  const job = (await messagesOf(page, c.id))
    .flatMap((m) => m.parts)
    .find((p) => p.type === "research")!.jobId;
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/api/research/${job}`)).json()) as { status: string }).status,
      { timeout: 20_000 },
    )
    .toBe("done");
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.locator(`[data-testid="conv"][href="/c/${c.id}"]`).click();
  await at(card, "done");
  await expect(textsOf(card, "changed")).toHaveCount(4);
  await expect(textsOf(card)).toHaveCount(4);
});

test("asked back once, the answer makes a new plan; an edit undone; people who cannot be are not approved; 취소", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-plan");
  const card = await start(page, "모호한 주제", "clarifying");
  await expect(card).toContainText("몇 사람이 쓰는 부엌인가요?");
  await card.getByRole("textbox", { name: "확인 질문에 답하기" }).fill("네 사람");
  await card.getByRole("button", { name: "답하기" }).click();
  await at(card, "awaiting_approval");

  const name = (i: number) => card.getByRole("textbox", { name: `${i}번째 사람의 이름` });
  await card.getByTestId("discussion-edit").click();
  await name(1).fill("다른 이름");
  await card.getByRole("button", { name: "되돌리기" }).click();
  await expect(card.getByTestId("discussion-person").first()).toContainText(NAMES[0]!);

  await card.getByTestId("discussion-edit").click();
  const approve = card.getByTestId("discussion-approve");
  const rule = card.getByTestId("discussion-rule");
  await expect(approve).toBeEnabled();
  for (const bad of [
    "값@자리",
    "값: 자리",
    NAMES[1]!,
    ` ${NAMES[1]!.replace(" ", "  ")}`,
    "",
    "가".repeat(21),
  ]) {
    await name(1).fill(bad);
    await expect(rule).toBeVisible();
    await expect(approve).toBeDisabled();
  }
  await name(1).fill("가".repeat(20));
  await expect(rule).toHaveCount(0);
  await card.getByRole("button", { name: "+ 사람 추가" }).click();
  await expect(approve).toBeDisabled();
  await name(5).fill("새 사람");
  await card.getByRole("textbox", { name: "5번째 사람이 중요하게 보는 것" }).fill("빛");
  await expect(approve).toBeEnabled();
  // As many of one as ten in all (#721 C11); what its number makes of a name is said (C12).
  const more = card.getByRole("button", { name: "1번째 사람 늘리기" });
  for (let n = 6; n <= 10; n++) {
    await more.click();
    await expect(card.getByTestId("discussion-headcount")).toHaveText(
      `함께 이야기할 사람 · ${n}명 (10명까지)`,
    );
  }
  await expect(more).toBeDisabled();
  await expect(card.getByRole("button", { name: "+ 사람 추가" })).toHaveCount(0);
  await expect(rule).toContainText("이름을 18자까지로 줄여 주세요");
  await name(1).fill("새 사람 1");
  await name(5).fill("새 사람 1 2");
  await expect(rule).toHaveText('이름이 겹쳐요: "새 사람 1 2". 한쪽을 다른 이름으로 적어 주세요.');
  await expect(approve).toBeDisabled();
  await name(5).fill("새 사람 2");
  await expect(rule).toHaveCount(0);
  await pressAtEnd(page, card.getByTestId("discussion-cancel"));
  await at(card, "cancelled");
  await expect(card.getByTestId("discussion-ended")).toHaveText("취소했어요.");
});

test("approved as it is and refused (400): the card stays, asks for the people again, and they can be written", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-400");
  const card = await start(page, "작은 부엌");
  await page.route(/\/approve$/, (r) => r.fulfill({ status: 400, json: { error: "invalid_request" } }), {
    times: 1,
  });
  await card.getByTestId("discussion-approve").click();
  await expect(card.getByRole("alert")).toHaveText(
    "이대로는 시작할 수 없어요. 사람들의 이름과 중요하게 보는 것을 다시 적고 승인해 주세요.",
  );
  await at(card, "awaiting_approval");
  const first = card.getByRole("textbox", { name: "1번째 사람의 이름" });
  await expect(first).toHaveValue(NAMES[0]!);
  await first.fill("다시 적은 이름");
  // … and one of them several, ten in all (#721 C11–C13).
  for (let n = 1; n < 7; n++) await card.getByRole("button", { name: "1번째 사람 늘리기" }).click();
  await expect(card).toContainText("승인하면 모델을 많아야 42번 불러요.");
  await pressAtEnd(page, card.getByTestId("discussion-approve"));
  await at(card, "done");
  await expect(textsOf(card, "first")).toHaveCount(10);
  for (let n = 1; n <= 7; n++)
    await expect(textsOf(card, "first").nth(n - 1)).toContainText(
      fixtureText(`다시 적은 이름 ${n}`, "first"),
    );
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await sideways(page), `ten at ${width}`).toEqual([]);
  }
});

test("중지 while it is read: every stage and text there stands where it stood, and the first lines come under them (#721 C6, C8)", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-halt");
  const card = await start(page, "느린 토론: 작은 부엌");
  await card.getByTestId("discussion-approve").click();
  await expect(card.locator('[data-stage="ask"]')).toBeVisible({ timeout: 15_000 });
  await readUp(page, 20_000);
  // Nobody has answered yet; the heading is there.
  await expect(card.locator('[data-stage="answer"]')).toBeVisible({ timeout: 15_000 });
  const stages = () =>
    card.locator("[data-stage]").evaluateAll((h) => h.map((e) => (e as HTMLElement).dataset.stage!));
  const said = () => textsOf(card).evaluateAll((li) => li.map((e) => e.textContent!));
  const reading = textsOf(card, "first").nth(1);
  const [were, texts, top] = [await stages(), await said(), await topOf(reading)];
  // (Pressed where it is: brought into view it would move what is read.)
  await card.getByTestId("discussion-stop").dispatchEvent("click");
  await at(card, "stopped");
  const now = await stages();
  expect(now.slice(0, were.length)).toEqual(were);
  expect(now.at(-1)).toBe("changed");
  expect((await said()).slice(0, texts.length)).toEqual(texts);
  await still(page);
  expect(await topOf(reading)).toBe(top);
  for (const [i, name] of NAMES.entries()) {
    await expect(textsOf(card, "changed").nth(i).getByTestId("discussion-then")).toHaveText(
      `${name}의 처음 한 줄`,
    );
    await expect(textsOf(card, "changed").nth(i).getByTestId("discussion-since")).toHaveText(
      "고쳐 쓰지 못했어요",
    );
  }
});

for (const how of ["cut off", "not there at all"])
  test(`중지, its live stream ${how}: the texts come with the next read — open, after 모두 접기 too — and what was written stays`, async ({
    page,
    baseURL,
  }) => {
    if (how === "cut off") await page.route(/\/api\/research\/[^/]+\/events$/, (r) => r.abort());
    else await page.addInitScript(() => delete (window as { EventSource?: unknown }).EventSource);
    await open(page, baseURL!, "disc-stop");
    const card = await start(page, "느린 토론: 작은 부엌");
    await card.getByTestId("discussion-approve").click();
    await expect(textsOf(card).first()).toContainText("첫 의견이에요", { timeout: 10_000 });
    await card.getByTestId("discussion-all").click();
    await expect(textsOf(card)).toHaveCount(0);
    const folded = card.getByRole("button", { name: /^첫 의견 [1-4]개/ });
    const before = (await folded.textContent())!;
    await expect(textsOf(card).first()).toContainText(/첫 의견이에요|질문이에요|물을 것이/, {
      timeout: 10_000,
    });
    await card.getByTestId("discussion-stop").click();
    await at(card, "stopped");
    await expect(folded).toHaveText(before);
    await expect(card.getByTestId("discussion-ended")).toHaveText("중지했어요.");
    await expect(page.getByTestId("artifact-card")).toHaveCount(0);
  });

test("토론 카드는 화면에 돌아올 때마다 서버를 다시 읽는다", async ({ page, baseURL, isMobile }) => {
  const c = await open(page, baseURL!, "disc-back");
  const card = await start(page, "작은 부엌");
  await card.getByTestId("discussion-approve").click();
  await at(card, "done");
  await expect(textsOf(card, "changed")).toHaveCount(4);
  let reads = 0;
  let status = 200;
  let held: Promise<void> | undefined;
  await page.route(/\/api\/research\/[^/]+$/, async (r) => {
    reads++;
    const refused = status !== 200;
    await held;
    // (The page may be gone by now.)
    await (refused ? r.fulfill({ status, json: { error: "forbidden" } }) : r.continue()).catch(() => {});
  });
  const menu = async () => {
    if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  };
  const awayAndBack = async () => {
    await menu();
    await page.getByRole("link", { name: "✏️ 새 대화" }).click();
    await expect(card).toHaveCount(0);
    await menu();
    await page.locator(`[data-testid="conv"][href="/c/${c.id}"]`).click();
  };
  await awayAndBack();
  await expect(textsOf(card, "changed")).toHaveCount(4);
  await expect.poll(() => reads).toBe(1);
  let answer = () => {};
  held = new Promise<void>((r) => (answer = r));
  await awayAndBack();
  await expect.poll(() => reads).toBe(2);
  held = undefined;
  status = 403;
  await awayAndBack();
  await expect(card).toContainText("토론을 불러오지 못했어요.");
  answer();
  await expect(textsOf(card)).toHaveCount(0);
  expect(reads).toBe(3);
});

test("without a closing, a person without a first thought, no document: each is said", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-short");
  const card = await start(page, "정리 없이 작은 부엌");
  await card.getByTestId("discussion-approve").click();
  await at(card, "done");
  await expect(page.getByTestId("assistant").last()).toContainText("정리를 쓰지 못했어요.");
  // As the server tells of them (its own tests have both happen).
  const gone = <T extends { person: string }>(list: T[], empty: object) =>
    list.map((t) => (t.person === "p2" ? { ...t, ...empty, status: "missing" } : t));
  (await toldAs(page))((job) => ({
    turns: gone(job.turns, { line: "", body: "", changed: "", objection: "" }),
    asks: gone(job.asks!, { parts: [] }),
    answers: gone(job.answers!, { parts: [] }),
    document: false,
  }));
  await page.reload();
  await expect(card.getByTestId("discussion-no-document")).toBeVisible();
  await card.getByTestId("discussion-all").click();
  await expect(textsOf(card, "first").nth(1)).toContainText("쓰지 못했어요");
  await expect(textsOf(card, "first").nth(1)).toContainText(NAMES[1]!);
  for (const stage of ["ask", "answer", "revise", "changed"])
    await expect(textsOf(card, stage).nth(1)).toContainText("첫 의견을 쓰지 못해 빠졌어요");
});

type Parts = { type: string; jobId: string }[];
const messagesOf = async (page: Page, id: string) =>
  (
    (await (await page.request.get(`/api/conversations/${id}/messages`)).json()) as {
      items: { parts: Parts }[];
    }
  ).items;
/** Presses 토론, off for a reason of its own (`aria-disabled`): nothing is asked, the reason is said, the text stays. */
async function refused(page: Page, why: string) {
  const text = await box(page).inputValue();
  let asked = 0;
  const count = (r: { url(): string; method(): string }) =>
    void (r.method() === "POST" && /\/research$/.test(r.url()) && asked++);
  page.on("request", count);
  await expect(startButton(page)).toBeDisabled();
  await expect(startButton(page)).toHaveAttribute("title", why);
  await startButton(page).click({ force: true });
  await expect(page.locator(".composer [role=alert]")).toHaveText(why);
  await expect(box(page)).toHaveValue(text);
  page.off("request", count);
  expect(asked).toBe(0);
}

test("what cannot be a topic, or not here: the button says why and nothing goes", async ({
  page,
  baseURL,
}) => {
  const c = await open(page, baseURL!, "disc-why");
  await expect(startButton(page)).toBeDisabled(); // (nothing typed)
  await box(page).fill("가".repeat(2001));
  await refused(page, "토론 주제는 2,000자까지 쓸 수 있어요.");
  await box(page).fill("짧은 주제");
  await expect(startButton(page)).toBeEnabled();
  expect(await messagesOf(page, c.id)).toHaveLength(0);

  const made = await page.request.post("/api/conversations", {
    data: { title: "코덱스", settings: { runtime: "codex" } },
    headers: csrf(baseURL!),
  });
  await page.goto(`/c/${((await made.json()) as { id: string }).id}`);
  await box(page).fill("주제");
  await refused(page, "토론은 Claude 대화에서만 쓸 수 있어요.");
});

test("with files (#721 C19, C20): refused, both stay in the composer; started, the card says how many, never which", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-files");
  await page.getByTestId("file-input").setInputFiles([
    { name: "수납 메모.txt", mimeType: "text/plain", buffer: Buffer.from("수납장은 두 칸이다") },
    {
      name: "긴 견적.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(`${"견적은 업체마다 다르다. ".repeat(8)}\n`.repeat(200)),
    },
  ]);
  const chips = page.locator(".chip.attach");
  await expect(chips).toHaveCount(2);
  await box(page).fill("작은 부엌을 넓게 쓰려면?");
  await expect(startButton(page)).toBeEnabled({ timeout: 15_000 });
  await page.route(/\/research$/, (r) => r.fulfill({ status: 409, json: { error: "research_busy" } }), {
    times: 1,
  });
  await startButton(page).click();
  await expect(page.locator(".composer [role=alert]")).toContainText("진행 중인 토론이나 깊이 조사가 있어요");
  await expect(box(page)).toHaveValue("작은 부엌을 넓게 쓰려면?");
  await expect(chips).toHaveCount(2);

  await startButton(page).click();
  const card = cardOf(page);
  await at(card, "awaiting_approval");
  await expect(chips).toHaveCount(0);
  await expect(page.getByTestId("user-message").last()).toContainText("수납 메모.txt");
  const files = card.getByTestId("discussion-files");
  // A production-mode server takes the text out in the macOS sandbox alone (as in file-citations.spec.ts). Elsewhere no
  // file can be read: that is said, and they talk without them.
  const reads = process.platform === "darwin";
  const said = reads
    ? ["붙인 파일 2개 · 모두가 같은 글을 봐요.", /2만 자까지만 봐요\. 2번째 파일은 끝까지 보지 못했어요\.$/]
    : ["붙인 파일 2개를 읽지 못해서 파일 없이 이야기해요."];
  await expect(files.locator("p")).toHaveText(
    reads ? said : ["붙인 파일 2개를 지금은 읽지 못했어요. 다음 글을 쓸 때 다시 읽어 봐요."],
  );
  await expect(card).toContainText("주제에 적은 글과 붙인 파일, 모은 자료, 모델이 아는 것으로 써요.");
  expect(await sideways(page)).toEqual([]);
  await card.getByRole("button", { name: "주어진 것만으로" }).click();
  await pressAtEnd(page, card.getByTestId("discussion-approve"));
  await at(card, "done", 30_000);
  await expect(files.locator("p")).toHaveText(said);
  await expect(card).not.toContainText(/메모\.txt|견적\.txt/);
  expect(await sideways(page)).toEqual([]);
});

test("turned off, no Claude to use, or not known: the button stays off, in a new chat too (C21)", async ({
  page,
  baseURL,
}) => {
  const c = await open(page, baseURL!, "disc-off");
  type Option = { runtime: string; discussion?: boolean };
  let answer: (items: Option[]) => Option[] | null = (items) => items;
  await page.route("**/api/runtimes/usable", async (route) => {
    const response = await route.fetch();
    const items = answer(((await response.json()) as { items: Option[] }).items);
    await (items ? route.fulfill({ response, json: { items } }) : route.fulfill({ status: 503, body: "" }));
  });
  const cases: [typeof answer, string][] = [
    [(items) => items.map((o) => (o.runtime === "claude-code" ? { ...o, discussion: false } : o)), OFF],
    [(items) => items.filter((o) => o.runtime !== "claude-code"), OFF],
    [() => null, "토론을 쓸 수 있는지 확인하지 못했어요. 잠시 뒤 다시 해 주세요."],
  ];
  for (const [as, why] of cases) {
    answer = as;
    await page.goto(`/c/${c.id}`);
    await box(page).fill("주제");
    await refused(page, why);
  }
  answer = cases[0]![0];
  await page.goto("/");
  await box(page).fill("주제");
  await refused(page, OFF);
});

test("turned off since this page was loaded: refused with the text kept; a card that waits keeps its edits and can be cancelled (C21)", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-off-late");
  const off = { status: 409, json: { error: "discussion_off" } };
  await page.route(/\/research$/, (r) => r.fulfill(off), { times: 1 });
  await box(page).fill("작은 부엌");
  await startButton(page).click();
  await expect(page.locator(".composer [role=alert]")).toHaveText(OFF);
  await expect(box(page)).toHaveValue("작은 부엌");

  await startButton(page).click();
  const card = cardOf(page);
  await at(card, "awaiting_approval");
  await card.getByTestId("discussion-edit").click();
  await card.getByRole("textbox", { name: "1번째 사람의 이름" }).fill("고친 이름");
  // As the server answers once it was started again with it off.
  await page.route(/\/approve$/, (r) => r.fulfill(off));
  await page.route(/\/api\/research\/[^/]+$/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...((await response.json()) as object), open: false } });
  });
  await pressAtEnd(page, card.getByTestId("discussion-approve"));
  await expect(card).toContainText(OFF);
  // What was written is there, and nothing but 취소 to press.
  await expect(card.getByTestId("discussion-person").first()).toContainText("고친 이름");
  await expect(card.getByRole("textbox")).toHaveCount(0);
  await expect(card.getByRole("button")).toHaveCount(1);
  // Known to be on again (the page looked back at): gone on with from there.
  await page.unroute(/\/api\/research\/[^/]+$/);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
  await expect(card.getByRole("textbox", { name: "1번째 사람의 이름" })).toHaveValue("고친 이름");
  await expect(card).not.toContainText(OFF);
  await expect(card.getByTestId("discussion-approve")).toBeEnabled();
  await pressAtEnd(page, card.getByTestId("discussion-cancel"));
  await at(card, "cancelled");
});

test("its answer lost: said so, the text stays and does not go again by itself; the card is there once read", async ({
  page,
  baseURL,
}) => {
  const c = await open(page, baseURL!, "disc-lost");
  let asked = 0;
  await page.route(`**/api/conversations/${c.id}/research`, async (route) => {
    asked++;
    await route.fetch();
    await route.abort("connectionreset");
  });
  await box(page).fill("답을 잃을 주제");
  await startButton(page).click();
  await expect(page.getByTestId("research-maybe-asked")).toContainText(
    "토론 주제로 보냈는지 확인하지 못했어요",
  );
  await expect(box(page)).toHaveValue("답을 잃을 주제");
  await box(page).press("Enter");
  await startButton(page).click();
  await page.getByTestId("research-start").click();
  expect(asked).toBe(1);
  await page.reload();
  await expect(cardOf(page)).toHaveCount(1);
  expect(await messagesOf(page, c.id)).toHaveLength(2);
});

test("its answer lost after the composer was written in: said of that 토론, and what is there now may go (C1)", async ({
  page,
  baseURL,
}) => {
  const c = await open(page, baseURL!, "disc-lost-edit");
  let lose = () => {};
  const held = new Promise<void>((r) => (lose = r));
  await page.route(
    `**/api/conversations/${c.id}/research`,
    async (route) => {
      await held;
      await route.abort("connectionreset");
    },
    { times: 1 },
  );
  const topic = "합성값-Zq7 이 든 주제";
  await box(page).fill(topic);
  await startButton(page).click();
  await box(page).fill("그 사이에 적은 글");
  const notice = page.getByTestId("research-maybe-asked");
  await expect(notice).toHaveCount(0);
  lose();
  // 안내에 보낸 글을 다시 적지 않는다.
  await expect(notice).toHaveText("토론 주제로 보냈는지 확인하지 못했어요. 복사 버리기");
  // The same words again are still not sent; 버리기 leaves what was written since.
  await box(page).fill(topic);
  await expect(notice).toContainText("그대로는 다시 보내지 않아요");
  await startButton(page).click();
  await box(page).fill("그 사이에 적은 글");
  await expect(cardOf(page)).toHaveCount(0);
  await expect(startButton(page)).toBeEnabled();
  await notice.getByRole("button", { name: "버리기" }).click();
  await expect(notice).toHaveCount(0);
  await expect(box(page)).toHaveValue("그 사이에 적은 글");
  await startButton(page).click();
  await at(cardOf(page), "awaiting_approval");
  expect((await messagesOf(page, c.id)).length).toBe(2);
});

test("a new chat starts with a 토론; 390 and 1280 px wide, nothing is wider than the screen (C20)", async ({
  page,
  baseURL,
}) => {
  await signIn(page, baseURL!, await newMember(page.context().browser()!, baseURL!, "disc-wide"));
  await page.goto("/");
  const SIZES = [
    { width: 390, height: 844 },
    { width: 1280, height: 800 },
  ];
  const look = async (name: string) => {
    for (const size of SIZES) {
      await page.setViewportSize(size);
      expect(await sideways(page), `${name} at ${size.width}`).toEqual([]);
    }
    await page.setViewportSize(SIZES[0]!);
  };
  await box(page).fill("느린 토론: 작은 부엌을 넓게 쓰려면?");
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.locator("#runtime-chip")).toContainText("Claude Code");
    await oneRow(page);
  }
  await look("1-start");
  await startButton(page).click();
  await page.waitForURL(/\/c\/[^/]+$/);
  const card = cardOf(page);
  await at(card, "awaiting_approval");
  await look("2-plan");
  await card.getByTestId("discussion-edit").click();
  // As long as they may be, with no place to break.
  await card.getByRole("textbox", { name: "1번째 사람의 이름" }).fill("W".repeat(20));
  await card.getByRole("textbox", { name: "1번째 사람이 중요하게 보는 것" }).fill("W".repeat(200));
  await look("3-edit");
  // Five of them.
  await card.getByRole("button", { name: "+ 사람 추가" }).click();
  await card.getByRole("textbox", { name: "5번째 사람의 이름" }).fill("빛을 보는 사람");
  await card.getByRole("textbox", { name: "5번째 사람이 중요하게 보는 것" }).fill("빛");
  await pressAtEnd(page, card.getByTestId("discussion-approve"));
  await expect(card.getByTestId("discussion-writing")).toBeVisible();
  await look("4-going");
  await at(card, "done", 20_000);
  await page.reload();
  await expect(textsOf(card, "changed")).toHaveCount(5);
  await expect(textsOf(card)).toHaveCount(5);
  await look("5-done");
  await card.getByTestId("discussion-all").click();
  await expect(textsOf(card)).toHaveCount(25);
  await look("6-open");
});

test("설정 → 알림 names both (C19)", async ({ page, baseURL }) => {
  await signIn(page, baseURL!, await newMember(page.context().browser()!, baseURL!, "disc-set"));
  await page.goto("/settings");
  const kinds = page.getByTestId("research-notifications");
  await expect(kinds).toContainText("깊이 조사나 토론이 끝났을 때");
  await expect(kinds).toContainText("깊이 조사나 토론이 실패하거나 중지됐을 때");
});
