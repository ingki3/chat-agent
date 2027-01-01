import fs from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { DISCUSSION_FIXTURE, fixtureText } from "../apps/server/src/runtime/fake-discussion.js";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";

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
const textsOf = (card: Locator, status = "done") =>
  card.locator(`[data-testid="discussion-turn"][data-status="${status}"]`);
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

  // 고치기: another kind, a name, one person fewer.
  await card.getByTestId("discussion-edit").click();
  await card.getByRole("button", { name: "창작" }).click();
  await card.getByRole("textbox", { name: "1번째 사람의 이름" }).fill("살림하는 사람");
  await card.getByRole("button", { name: "2번째 사람 빼기" }).click();
  await expect(card.getByRole("button", { name: "3번째 사람 빼기" })).toBeDisabled(); // (the one who objects)
  await expect(card).toContainText("예상 4분");
  const approved = page.waitForRequest((r) => r.method() === "POST" && /\/approve$/.test(r.url()));
  await pressAtEnd(page, card.getByRole("button", { name: "고친 계획으로 승인" }));
  expect((await approved).postDataJSON()).toEqual({
    mode: "create",
    people: [
      { ...DISCUSSION_FIXTURE.people[0], name: "살림하는 사람" },
      DISCUSSION_FIXTURE.people[2],
      DISCUSSION_FIXTURE.people[3],
    ],
  });

  // Written one by one, each whole as it comes; what is being written is said.
  await expect(textsOf(card, "running").first()).toContainText("쓰는 중…");
  await expect(textsOf(card).first()).toContainText(fixtureText("살림하는 사람", 1));
  await expect(card.getByTestId("discussion-stage")).toContainText("/ 15분");
  await expect(card.getByTestId("discussion-round")).toHaveCount(2);

  // Its end folds nothing (C12); the closing and the record come under the card, as an answer's.
  await at(card, "done", 20_000);
  await expect(textsOf(card)).toHaveCount(9);
  await expect(card.locator('[data-testid="discussion-turn"][data-open="true"]')).toHaveCount(9);
  const reply = page.getByTestId("assistant").last();
  await expect(reply.getByRole("heading", { name: "갈린 곳" })).toBeVisible();
  const record = reply.getByTestId("artifact-card");
  await expect(record).toHaveCount(1);
  await expect(record).toContainText(`토론 기록 — ${DISCUSSION_FIXTURE.title}`);
  await expect(record).not.toContainText("보고서");

  // The record (C14): opened, and its original downloaded — every text in it.
  await record.click();
  await expect(page.getByTestId("artifact-text")).toContainText(fixtureText("살림하는 사람", 3));
  const download = page.waitForEvent("download");
  await page.getByTestId("artifact-download").click();
  const source = fs.readFileSync(await (await download).path(), "utf8");
  for (const name of ["살림하는 사람", NAMES[2]!, NAMES[3]!])
    for (const round of [1, 2, 3] as const) expect(source).toContain(fixtureText(name, round));
});

test("read again once over: folded in its order, opened one by one, all at once, and round by round", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "disc-read");
  const card = await start(page, "작은 부엌을 넓게 쓰려면?");
  await card.getByTestId("discussion-approve").click();
  await at(card, "done");
  await page.reload();
  await expect(textsOf(card)).toHaveCount(12);
  const open0 = card.locator('[data-testid="discussion-turn"][data-open="true"]');
  await expect(open0).toHaveCount(0);

  // Whose text of which round, and whether it is folded, is what a screen reader is told (C20).
  const first = card.getByRole("button", { name: `${NAMES[0]!} ① 따로 쓰기` });
  await expect(first).toHaveAttribute("aria-expanded", "false");
  await expect(textsOf(card).first()).toContainText(`${NAMES[0]!}의 1번째 한 줄`);
  await expect(textsOf(card).first()).not.toContainText(fixtureText(NAMES[0]!, 1));
  await first.click();
  await expect(first).toHaveAttribute("aria-expanded", "true");
  await expect(textsOf(card).first()).toContainText(fixtureText(NAMES[0]!, 1));
  await expect(open0).toHaveCount(1);

  // ③, folded: what changed and what stays; the one who wrote neither is said to have (C10).
  const last = card.getByTestId("discussion-round").last();
  await expect(last.getByTestId("discussion-objection").first()).toHaveText("적지 않았어요");
  await expect(last.getByTestId("discussion-changed").nth(1)).not.toHaveText("적지 않았어요");

  await card.getByTestId("discussion-all").click();
  await expect(open0).toHaveCount(12);
  const steps = card.getByRole("navigation", { name: "차례로 건너뛰기" });
  await steps.getByRole("button", { name: "② 서로 따져 보기" }).click();
  const second = card.getByRole("heading", { name: "② 서로 따져 보기 (4/4)" });
  await expect(second).toBeInViewport();
  await expect(second).toBeFocused();
  await steps.getByRole("button", { name: "④ 정리" }).click();
  await expect(page.getByRole("heading", { name: "모인 곳" })).toBeInViewport();
  await card.getByTestId("discussion-all").click();
  await expect(open0).toHaveCount(0);
});

test("left while it goes on and come back to once over: folded, though it was last seen going", async ({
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
  await expect(textsOf(card)).toHaveCount(12);
  await expect(card.locator('[data-testid="discussion-turn"][data-open="true"]')).toHaveCount(0);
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
  for (const bad of [NAMES[1]!, ` ${NAMES[1]!.replace(" ", "  ")}`, "", "가".repeat(21)]) {
    await name(1).fill(bad);
    await expect(rule).toBeVisible();
    await expect(approve).toBeDisabled();
  }
  await name(1).fill("가".repeat(20));
  await expect(rule).toHaveCount(0);
  await card.getByRole("button", { name: "+ 사람 추가" }).click();
  await expect(card.getByRole("button", { name: "+ 사람 추가" })).toHaveCount(0);
  await expect(approve).toBeDisabled();
  await name(5).fill("새 사람");
  await card.getByRole("textbox", { name: "5번째 사람이 중요하게 보는 것" }).fill("빛");
  await expect(approve).toBeEnabled();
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
  await pressAtEnd(page, card.getByTestId("discussion-approve"));
  await at(card, "done");
  await expect(card).toContainText("다시 적은 이름");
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
    await expect(textsOf(card).first()).toContainText("첫 생각이에요", { timeout: 10_000 });
    const folded = card.locator('[data-testid="discussion-turn"][data-open="false"]');
    await card.getByTestId("discussion-all").click();
    const before = await folded.count();
    expect(before).toBeGreaterThan(0);
    const opened = card.locator('[data-testid="discussion-turn"][data-open="true"]');
    await expect(opened.first()).toContainText(/첫 생각이에요|따지는 글이에요/, { timeout: 10_000 });
    await card.getByTestId("discussion-stop").click();
    await at(card, "stopped");
    await expect(folded).toHaveCount(before);
    await expect(card.getByTestId("discussion-ended")).toHaveText("중지했어요.");
    await expect(textsOf(card).first()).toContainText(`${NAMES[0]!} ① 따로 쓰기`);
    await expect(page.getByTestId("artifact-card")).toHaveCount(0);
  });

test("토론 카드는 화면에 돌아올 때마다 서버를 다시 읽는다", async ({ page, baseURL, isMobile }) => {
  const c = await open(page, baseURL!, "disc-back");
  const card = await start(page, "작은 부엌");
  await card.getByTestId("discussion-approve").click();
  await at(card, "done");
  await expect(textsOf(card)).toHaveCount(12);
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
  await expect(textsOf(card)).toHaveCount(12);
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
  await page.route(/\/api\/research\/[^/]+$/, async (route) => {
    const response = await route.fetch();
    const job = (await response.json()) as { turns: { person: string }[] };
    const turns = job.turns.map((t) =>
      t.person === "p2" ? { ...t, status: "missing", line: "", body: "" } : t,
    );
    await route.fulfill({ response, json: { ...job, turns, document: false } });
  });
  await page.reload();
  await expect(card.getByTestId("discussion-no-document")).toBeVisible();
  await expect(textsOf(card, "missing")).toHaveCount(3);
  await expect(textsOf(card, "missing").first()).toContainText(NAMES[1]!);
  await expect(textsOf(card, "missing").first()).toContainText("쓰지 못했어요");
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
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("시험 글") }]);
  await expect(page.getByTestId("research-start")).toBeEnabled({ timeout: 15_000 });
  await refused(page, "토론은 파일 없이 글로만 시작해요. 붙인 파일을 빼 주세요.");
  await expect(page.locator(".chip.attach")).toHaveCount(1);
  expect(await messagesOf(page, c.id)).toHaveLength(0);

  const made = await page.request.post("/api/conversations", {
    data: { title: "코덱스", settings: { runtime: "codex" } },
    headers: csrf(baseURL!),
  });
  await page.goto(`/c/${((await made.json()) as { id: string }).id}`);
  await box(page).fill("주제");
  await refused(page, "토론은 Claude 대화에서만 쓸 수 있어요.");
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
  await pressAtEnd(page, card.getByTestId("discussion-approve"));
  await expect(textsOf(card, "running").first()).toBeVisible();
  await look("4-going");
  await at(card, "done", 20_000);
  await page.reload();
  await expect(textsOf(card)).toHaveCount(12);
  await look("5-done");
});

test("설정 → 알림 names both (C19)", async ({ page, baseURL }) => {
  await signIn(page, baseURL!, await newMember(page.context().browser()!, baseURL!, "disc-set"));
  await page.goto("/settings");
  const kinds = page.getByTestId("research-notifications");
  await expect(kinds).toContainText("깊이 조사나 토론이 끝났을 때");
  await expect(kinds).toContainText("깊이 조사나 토론이 실패하거나 중지됐을 때");
});
