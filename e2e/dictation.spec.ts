import http from "node:http";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ADMIN, SON, csrf, newConversation, newMember, signIn, useAccount } from "./helpers.js";

// One after another: the server works on one recording at a time.
test.describe.configure({ mode: "default" });

/**
 * 🎤 음성으로 입력 (#477) in a real browser: its real MediaRecorder on a microphone made in the page — a tone into a
 * stream only, never to the speakers, no real device asked for. Two kinds of tests are here together: some take the
 * server's own answer (FAKE_RUNTIME: its transcriber's words are scripted, no ffmpeg, no model) — those that need its one
 * place for a recording run on the desktop only — and others make the answer up here (`route.fulfill`).
 */
async function voiceMic(page: Page) {
  await page.addInitScript(() => {
    const opened: MediaStreamTrack[] = [];
    Object.assign(window, { openedTracks: opened, loadedOnce: Math.random() });
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const tone = ctx.createOscillator();
      const out = ctx.createMediaStreamDestination();
      tone.connect(out);
      tone.start();
      opened.push(...out.stream.getTracks());
      return out.stream;
    };
  });
}
type Opened = { openedTracks: MediaStreamTrack[]; loadedOnce: number };
const tracks = (page: Page) =>
  page.evaluate(() => (window as unknown as Opened).openedTracks.map((t) => t.readyState));
const loaded = (page: Page) => page.evaluate(() => (window as unknown as Opened).loadedOnce);

const box = (page: Page) => page.getByLabel("메시지 입력");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function open(page: Page, baseURL: string) {
  await useAccount(page, SON);
  await voiceMic(page);
  const c = await newConversation(page.request, baseURL, `말로 쓰기 ${Date.now()}`);
  await page.goto(`/c/${c.id}`);
  await expect(button(page, "음성으로 입력")).toBeVisible();
  return c;
}
async function listen(page: Page) {
  await button(page, "음성으로 입력").click();
  await expect(page.getByTestId("voice")).toContainText("듣는 중");
  expect(await tracks(page)).toEqual(["live"]);
  // Longer than what is taken for a slip (half a second).
  await page.waitForTimeout(600);
}

test("typed, then said: the words come after it, corrected and sent by hand", async ({
  page,
  baseURL,
}, info) => {
  test.skip(info.project.name !== "desktop", "one recording at a time on the server");
  await open(page, baseURL!);
  await box(page).fill("먼저 친 글");
  await listen(page);
  await expect(page.getByTestId("voice")).toContainText("듣는 중 0:01");
  // While it listens nothing is sent, and the text stays as it is.
  await expect(box(page)).toHaveAttribute("readonly", "");
  await box(page).press("Enter");
  await expect(page.getByTestId("voice-held")).toHaveText("받아쓰기가 끝난 뒤에 보낼 수 있어요.");
  await button(page, "끝내기").click();
  await expect(box(page)).toHaveValue(
    /^먼저 친 글 가짜 받아쓰기 \d+의 첫 문장이에요\. 가짜 받아쓰기 \d+의 둘째 문장이에요\.$/,
  );
  await expect(page.getByTestId("voice-note")).toContainText("받아쓴 글을 확인하고 보내 주세요");
  expect(await tracks(page)).toEqual(["ended"]);
  await expect(page.getByTestId("user")).toHaveCount(0);
  await box(page).press("End");
  await box(page).pressSequentially(" 고침");
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect(page.getByText(/먼저 친 글 가짜 받아쓰기 .* 고침/).first()).toBeVisible();
});

test("T14: 취소, a failure, the outer login gone, a request sent on elsewhere, moving away — the microphone closed, the text kept", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!);
  const first = await loaded(page);
  await box(page).fill("쓰던 글");
  await listen(page);
  await button(page, "취소").click();
  await expect(button(page, "음성으로 입력")).toBeVisible();
  expect(await tracks(page)).toEqual(["ended"]);
  await expect(box(page)).toHaveValue("쓰던 글");

  let elsewhere = 0;
  await page.route("**/elsewhere", (route) => {
    elsewhere++;
    return route.fulfill({ json: { text: "다른 곳의 답" } });
  });
  let sent: Buffer | null = null;
  const answers = [
    { status: 500, json: { error: "dictation_failed" } },
    { status: 401, contentType: "text/html", body: "<html>login</html>" },
    { status: 403, json: { error: "access_denied" } },
    { status: 307, headers: { location: "/elsewhere" } },
  ];
  for (const answer of answers) {
    await page.route(
      "**/api/dictation",
      async (route) => {
        sent = route.request().postDataBuffer();
        await route.fulfill(answer);
      },
      { times: 1 },
    );
    await page.evaluate(() => ((window as unknown as Opened).openedTracks.length = 0));
    await listen(page);
    await button(page, "끝내기").click();
    await expect(page.getByTestId("voice-note")).toHaveText("글로 바꾸지 못했어요. 다시 말해 주세요.");
    expect(await tracks(page)).toEqual(["ended"]);
    await expect(box(page)).toHaveValue("쓰던 글");
    // What was recorded: a WebM of its own.
    expect(sent!.subarray(0, 4).toString("hex")).toBe("1a45dfa3");
  }
  expect(elsewhere).toBe(0);
  // Never loaded again.
  expect(await loaded(page)).toBe(first);

  await page.evaluate(() => ((window as unknown as Opened).openedTracks.length = 0));
  await listen(page);
  await page.evaluate(() => {
    history.pushState(null, "", "/");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.getByRole("heading", { name: "무엇을 도와드릴까요?" })).toBeVisible();
  expect(await loaded(page)).toBe(first);
  expect(await tracks(page)).toEqual(["ended"]);
  await expect(page.getByTestId("voice")).toHaveCount(0);
});

test("two at once: the later one is told so; nothing is typed", async ({ page, baseURL }) => {
  await open(page, baseURL!);
  await page.route("**/api/dictation", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, json: { error: "dictation_busy" } })
      : route.continue(),
  );
  await listen(page);
  await button(page, "끝내기").click();
  await expect(page.getByTestId("voice-note")).toHaveText(
    "다른 받아쓰기를 처리하고 있어요. 잠시 뒤 다시 말해 주세요.",
  );
  await expect(box(page)).toHaveValue("");
});

test("🎤 takes no second row under the text on a phone", async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, "the desktop has room");
  await open(page, baseURL!);
  const top = async (name: string) => {
    const b = (await button(page, name).boundingBox())!;
    return b.y + b.height / 2;
  };
  // Fonts differ from phone to phone: 8 px to spare, taken by a wider 📎.
  await page.addStyleTag({ content: '[aria-label="파일 첨부"] { margin-right: 8px }' });
  for (const width of [412, 390, 375, 360]) {
    await page.setViewportSize({ width, height: 800 });
    for (const name of ["파일 첨부", "음성으로 입력", "깊이 조사"])
      expect(Math.abs((await top(name)) - (await top("보내기"))), `${name}, ${width} px`).toBeLessThan(10);
  }
});

/** What this page asked the server to send or to start, from now on. */
function sends(page: Page) {
  const seen: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/(messages|research[^/]*)$/.test(new URL(r.url()).pathname))
      seen.push(r.url());
  });
  return seen;
}
/** The recording is held on its way to the server until `go`: then it goes on as it is. */
async function heldOnItsWay(page: Page) {
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  let came!: () => void;
  const sent = new Promise<void>((r) => (came = r));
  await page.route("**/api/dictation", async (route) => {
    if (route.request().method() === "POST") {
      came();
      await gate;
    }
    await route.continue().catch(() => undefined); // given up on meanwhile
  });
  return { sent, go };
}

for (const stage of ["listening", "writing"] as const)
  test(`C2 ${stage}: Enter, 보내기 and 깊이 조사 pressed in the browser send nothing`, async ({
    page,
    baseURL,
  }) => {
    await open(page, baseURL!);
    const seen = sends(page);
    const held = await heldOnItsWay(page);
    await box(page).fill("아직 보내지 마");
    await listen(page);
    if (stage === "writing") {
      await button(page, "끝내기").click();
      await held.sent;
      await expect(page.getByTestId("voice")).toContainText("글로 바꾸는 중");
    }
    await box(page).press("Enter");
    // Not `disabled` but `aria-disabled`: a press says why.
    await button(page, "보내기").click({ force: true });
    await button(page, "깊이 조사").click({ force: true });
    await expect(page.getByTestId("voice-held")).toBeVisible();
    await page.waitForTimeout(300);
    expect(seen).toEqual([]);
    await expect(box(page)).toHaveValue("아직 보내지 마");
    // Nothing of it was kept for later either; free again, the same Enter sends.
    await button(page, "취소").click();
    held.go();
    await page.waitForTimeout(300);
    expect(seen).toEqual([]);
    await box(page).press("Enter");
    await expect.poll(() => seen.length).toBe(1);
  });

test("C2: Enter held down in the browser while the words come in sends nothing", async ({
  page,
  baseURL,
}, info) => {
  test.skip(info.project.name !== "desktop", "one recording at a time on the server");
  await open(page, baseURL!);
  const seen = sends(page);
  const held = await heldOnItsWay(page);
  await listen(page);
  await button(page, "끝내기").click();
  await held.sent;
  await box(page).focus();
  // The first is a press, every one after it a repeat, as the system sends them.
  await page.keyboard.down("Enter");
  held.go();
  let after = 0;
  await expect
    .poll(
      async () => {
        await page.keyboard.down("Enter");
        return (await box(page).inputValue()) ? ++after : 0;
      },
      { intervals: [10] },
    )
    .toBeGreaterThan(15);
  await page.keyboard.up("Enter");
  await page.waitForTimeout(300);
  expect(seen).toEqual([]);
  await expect(box(page)).toHaveValue(/^가짜 받아쓰기/);
  // The focus was not on a button that changed: it stays.
  await expect(box(page)).toBeFocused();
  // Let go and pressed again: that one sends.
  await box(page).press("Enter");
  await expect.poll(() => seen.length).toBe(1);
});

for (const name of ["보내기", "깊이 조사"] as const)
  test(`C2: Enter held down on ${name} while the words come in sends nothing`, async ({
    page,
    baseURL,
  }, info) => {
    test.skip(info.project.name !== "desktop", "one recording at a time on the server");
    await open(page, baseURL!);
    const seen = await countedSends(page);
    const held = await heldOnItsWay(page);
    await box(page).fill("쓰던 글");
    await listen(page);
    await button(page, "끝내기").click();
    await held.sent;
    await button(page, name).focus();
    await page.keyboard.down("Enter");
    await expect(page.getByTestId("voice-held")).toBeVisible();
    for (let i = 0; i < 10; i++) await page.keyboard.down("Enter");
    expect(seen).toEqual([]);
    held.go();
    let after = 0;
    await expect
      .poll(
        async () => {
          await page.keyboard.down("Enter");
          return (await box(page).inputValue()) === "쓰던 글" ? 0 : ++after;
        },
        { intervals: [10] },
      )
      .toBeGreaterThan(15);
    await page.keyboard.up("Enter");
    await page.waitForTimeout(300);
    expect(seen).toEqual([]);
    await expect(box(page)).toHaveValue(/^쓰던 글 가짜 받아쓰기/);
    // Let go, back to the button by the keyboard and pressed again: that one sends.
    await tabTo(page, name);
    await page.keyboard.press("Enter");
    await expect.poll(() => seen.length).toBe(1);
  });

/** Counted, never let through: no run and no research is started for it. */
async function countedSends(page: Page) {
  const seen = sends(page);
  await page.route(/\/(messages|research[^/]*)$/, (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
  return seen;
}
/**
 * From where the focus is once the pressed button went — the composer itself: a key still held presses and types
 * nothing there — Tab goes to the text, and on to the button.
 */
async function tabTo(page: Page, name: string) {
  await expect(page.getByTestId("composer")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(box(page)).toBeFocused();
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    if (await button(page, name).evaluate((b) => b === document.activeElement)) return;
  }
  throw new Error(`Tab does not get to ${name}`);
}
/** A press on `name`, its two halves: a key with the focus on it, or the mouse or a finger in the middle of it. */
async function press(page: Page, name: string, way: string) {
  if (way === "a space" || way === "Enter") {
    const key = way === "Enter" ? way : "Space";
    return {
      down: async () => {
        await button(page, name).focus();
        await page.keyboard.down(key);
      },
      again: () => page.keyboard.down(key),
      up: () => page.keyboard.up(key),
    };
  }
  const b = (await button(page, name).boundingBox())!;
  const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  const again = async () => undefined;
  if (way === "the mouse")
    return {
      down: async () => {
        await page.mouse.move(at.x, at.y);
        await page.mouse.down();
      },
      again,
      up: () => page.mouse.up(),
    };
  const f = await finger(page);
  return { down: () => f.down(at), again, up: f.up };
}
type At = { x: number; y: number; radiusX?: number; radiusY?: number };
/** Fingers on the screen, as the browser itself takes them (a tap, a long press and a scroll are its own doing). */
async function finger(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  /** `when`: the time it is made at, on the page's own clock (`performance.now()`), whenever it is really sent. */
  const touch = async (type: "touchStart" | "touchMove" | "touchEnd", touchPoints: At[], when?: number) => {
    const timestamp = when && ((await page.evaluate(() => performance.timeOrigin)) + when) / 1000;
    await cdp.send("Input.dispatchTouchEvent", { type, touchPoints, ...(timestamp && { timestamp }) });
  };
  const down = (...at: At[]) => touch("touchStart", at);
  const move = (...at: At[]) => touch("touchMove", at);
  const up = () => touch("touchEnd", []);
  /** `slip`: how far down it moves meanwhile (px) — still a tap to the browser, up to some 15. */
  const tap = async (on: Locator, slip = 0) => {
    const at = await middle(on);
    await down(at);
    if (slip) await move({ ...at, y: at.y + slip });
    await up();
  };
  const tapAt = async (at: At, when: number) => {
    await touch("touchStart", [at], when);
    await touch("touchEnd", [], when + 20);
  };
  return { down, move, up, tap, tapAt };
}
/** Long enough for a send to be seen — and, after a finger's press, for its next one to be taken (0.5 s). */
const past = (page: Page, way = "a finger") => page.waitForTimeout(way.startsWith("a finger") ? 600 : 300);
const PHONE = "a finger's rule is the same on the desktop: once is enough";
async function middle(on: Locator): Promise<At> {
  const b = (await on.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}
/** The server's own answer, here already and given at `go`: a finger held for much longer would be no tap. */
async function heldAnswer(page: Page) {
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  let here = false;
  await page.route("**/api/dictation", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    here = true;
    await gate;
    await route.fulfill({ response });
  });
  return { here: () => here, go };
}
/** An answer made up here, given at `go`: the server's one place is not needed. */
async function madeUpAnswer(page: Page) {
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  await page.route("**/api/dictation", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await gate;
    await route.fulfill({ json: { text: "말한 글" } }).catch(() => undefined); // given up on meanwhile
  });
  return { go };
}
/** The two buttons stay where they are, whatever is said beside them: the same place is the same button all along. */
const pinned = (page: Page) =>
  page.addStyleTag({
    content: `.composer .primary, .composer .research-start { position: fixed; top: 120px; left: 20px; z-index: 9 }
      .composer .primary { left: 160px }`,
  });

test.describe("a press begun while it is held", () => {
  test.use({ hasTouch: true });
  for (const name of ["보내기", "깊이 조사"] as const) {
    for (const way of ["a space", "the mouse", "a finger", "a finger, nothing typed before,"])
      test(`C2: ${way} held on ${name} until the words are in, then let go, sends nothing; a new press does`, async ({
        page,
        baseURL,
      }, info) => {
        test.skip(info.project.name !== "desktop", "one recording at a time on the server");
        await open(page, baseURL!);
        const seen = await countedSends(page);
        const answer = await heldAnswer(page);
        await pinned(page);
        // (Nothing typed: the button is off until the words are in.)
        const typed = way.includes("nothing typed") ? "" : "쓰던 글";
        await box(page).fill(typed);
        await listen(page);
        await button(page, "끝내기").click();
        await expect.poll(answer.here).toBe(true);
        const it = await press(page, name, way);
        await it.down();
        answer.go();
        await page.waitForFunction((was) => document.querySelector("textarea")!.value !== was, typed);
        await expect(button(page, "음성으로 입력")).toBeVisible({ timeout: 300 });
        for (let i = 0; i < 5; i++) await it.again();
        await it.up();
        await past(page, way);
        expect(seen).toEqual([]);
        // The words and nothing after them (no space typed); 🎤 not pressed either.
        await expect(box(page)).toHaveValue(/^(쓰던 글 )?가짜 받아쓰기 \d+의 .*문장이에요\.$/);
        expect((await box(page).inputValue()).startsWith(typed)).toBe(true);
        await expect(button(page, "음성으로 입력")).toBeVisible();
        expect(await tracks(page)).toEqual(["ended"]);
        // Pressed anew: that one sends, once.
        if (way === "a space") await tabTo(page, name);
        const anew = await press(page, name, way);
        await anew.down();
        await anew.up();
        await expect.poll(() => seen.length).toBe(1);
        await page.waitForTimeout(300);
        expect(seen).toHaveLength(1);
      });

    for (const end of ["a failure", "취소"] as const)
      test(`C2: a space held on ${name} until ${end}, then let go, sends nothing`, async ({
        page,
        baseURL,
      }) => {
        await open(page, baseURL!);
        const seen = await countedSends(page);
        let go!: () => void;
        const gate = new Promise<void>((r) => (go = r));
        await page.route("**/api/dictation", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          await gate;
          await route.fulfill({ status: 500, json: { error: "dictation_failed" } }).catch(() => undefined);
        });
        await box(page).fill("쓰던 글");
        await listen(page);
        await button(page, "끝내기").click();
        await expect(page.getByTestId("voice")).toContainText("글로 바꾸는 중");
        const it = await press(page, name, "a space");
        await it.down();
        // (Clicked by the page itself: the focus stays on the pressed button.)
        if (end === "취소") await button(page, "취소").evaluate((b: HTMLElement) => b.click());
        else go();
        await expect(button(page, "음성으로 입력")).toBeVisible();
        for (let i = 0; i < 5; i++) await it.again();
        await it.up();
        await page.waitForTimeout(300);
        expect(seen).toEqual([]);
        await expect(box(page)).toHaveValue("쓰던 글");
        expect(await tracks(page)).toEqual(["ended"]);
        await tabTo(page, name);
        await page.keyboard.press("Space");
        await expect.poll(() => seen.length).toBe(1);
        go();
      });
  }

  // The row is laid out anew, and a button that sends comes under the finger; of these only 취소 itself goes away.
  for (const [from, name] of [
    ["취소", "보내기"],
    ["취소", "깊이 조사"],
    ["파일 첨부", "깊이 조사"],
    ["the runtime chip", "보내기"],
    ["the text", "보내기"],
    ["an empty place", "보내기"],
    ["the screen above the composer", "보내기"],
  ] as const)
    test(`C2: a finger held on ${from}, let go once the words are in and ${name} is there, sends nothing`, async ({
      page,
      baseURL,
      isMobile,
    }) => {
      test.skip(!isMobile, PHONE);
      await open(page, baseURL!);
      const seen = await countedSends(page);
      const answer = await madeUpAnswer(page);
      let picking = 0;
      page.on("filechooser", () => picking++);
      await box(page).fill("쓰던 글");
      await listen(page);
      await button(page, "끝내기").click();
      await expect(page.getByTestId("voice")).toContainText("글로 바꾸는 중");
      // (Far enough from the text for the browser to take the box itself as touched.)
      if (from === "an empty place")
        await page.addStyleTag({ content: ".composer .box { padding-top: 60px }" });
      const edge = (await page.getByTestId("composer").boundingBox())!;
      const at =
        from === "an empty place" || from === "the screen above the composer"
          ? { x: edge.x + edge.width / 2, y: edge.y + (from === "an empty place" ? 20 : -60) }
          : await middle(
              from === "the text"
                ? box(page)
                : from === "the runtime chip"
                  ? page.locator("#runtime-chip")
                  : button(page, from),
            );
      await page.addStyleTag({
        content: `.composer .bar:not(:has(.voice)) ${name === "보내기" ? ".primary" : ".research-start"} {
          position: fixed; left: ${at.x - 30}px; top: ${at.y - 15}px; width: 60px; height: 30px; z-index: 40 }`,
      });
      const f = await finger(page);
      await f.down(at);
      answer.go();
      await expect(box(page)).toHaveValue("쓰던 글 말한 글");
      await f.up();
      await past(page);
      expect(seen).toEqual([]);
      expect(picking).toBe(0);
      await expect(page.getByRole("dialog", { name: "런타임·모델 선택" })).toHaveCount(0);
      // Tapped anew, at the same place: that one sends, once.
      await f.down(at);
      await f.up();
      await expect.poll(() => seen.length).toBe(1);
      await page.waitForTimeout(300);
      expect(seen).toHaveLength(1);
    });

  // The page is kept busy, and hears of the finger only once the words are in — the order a busy phone may have.
  for (const [name, after] of [
    ["보내기", 0],
    ["깊이 조사", 0],
    ["보내기", 700],
  ] as const)
    test(`C2: a finger down before the words, heard of ${after} ms after them, does not press ${name}; one down 0.4 s after them neither, 0.6 s does`, async ({
      page,
      baseURL,
      isMobile,
    }) => {
      test.skip(!isMobile, PHONE);
      await open(page, baseURL!);
      const seen = await countedSends(page);
      // The answer is given within the page, in the very task that keeps it busy: nothing comes between.
      await page.evaluate(() => {
        const real = window.fetch;
        const json = { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }) };
        window.fetch = (...a) =>
          a[0] === "/api/dictation" && a[1]?.method === "POST"
            ? new Promise((r) => {
                const answer = () => r({ ...json, json: async () => ({ text: "말한 글" }) } as Response);
                Object.assign(window, { answer });
              })
            : real(...a);
      });
      await box(page).fill("쓰던 글");
      await listen(page);
      await button(page, "끝내기").click();
      await page.waitForFunction(() => "answer" in window);
      const at = await middle(box(page));
      await page.addStyleTag({
        content: `.composer .bar:not(:has(.voice)) ${name === "보내기" ? ".primary" : ".research-start"} {
          position: fixed; left: ${at.x - 30}px; top: ${at.y - 15}px; width: 60px; height: 30px; z-index: 40 }`,
      });
      const f = await finger(page);
      await page.evaluate((after) => {
        const w = window as unknown as { answer: () => void; downs: object[]; over: number };
        const busy = (ms: number) => {
          for (const until = performance.now() + ms; performance.now() < until;);
        };
        w.downs = [];
        window.addEventListener("pointerdown", (e) =>
          w.downs.push({ made: e.timeStamp, heard: performance.now() }),
        );
        // As soon as the words are in and the buttons are there, before anything else is heard of.
        new MutationObserver((_, o) => {
          if (document.querySelector(".composer .voice")) return;
          o.disconnect();
          w.over = performance.now();
          busy(after);
        }).observe(document.querySelector(".composer")!, { childList: true, subtree: true });
        setTimeout(() => {
          busy(400);
          w.answer();
        }, 50);
      }, after);
      // (Not `page.waitForTimeout`: it may wait for the page.) Two taps: their clicks come after the second is down.
      await new Promise((r) => setTimeout(r, 200));
      await Promise.all([f.down(at), f.up(), f.down(at), f.up()]);
      await expect(box(page)).toHaveValue("쓰던 글 말한 글");
      await page.waitForTimeout(700);
      const { downs, over } = await page.evaluate(() => {
        const w = window as unknown as { downs: { made: number; heard: number }[]; over: number };
        return { downs: w.downs, over: w.over };
      });
      // It was so: down before the words were in, heard of after.
      expect(downs).toHaveLength(2);
      for (const d of downs) {
        expect(d.made).toBeLessThan(over);
        expect(d.heard).toBeGreaterThanOrEqual(over + after);
      }
      expect(seen).toEqual([]);

      await f.tapAt(at, over + 400);
      await page.waitForTimeout(300);
      expect(seen).toEqual([]);
      await f.tapAt(at, over + 600);
      await expect.poll(() => seen.length).toBe(1);
      const made = await page.evaluate(() =>
        (window as unknown as { downs: { made: number }[] }).downs.map((d) => d.made),
      );
      expect(made.slice(2).map((m) => Math.round((m - over) / 20) * 20)).toEqual([400, 600]);
    });

  test("C3: a finger on 취소 as the last of the sound comes in and goes to be written gives it up", async ({
    page,
    baseURL,
  }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { last: () => void };
      const come = new Promise<void>((r) => (w.last = r));
      Object.defineProperty(MediaRecorder.prototype, "onstop", {
        set(this: MediaRecorder, told: (e: Event) => void) {
          this.addEventListener("stop", (e) => void come.then(() => told(e)));
        },
      });
    });
    await open(page, baseURL!);
    const seen = await countedSends(page);
    const held = await heldOnItsWay(page);
    await box(page).fill("쓰던 글");
    await listen(page);
    await button(page, "끝내기").click();
    await expect(page.getByTestId("voice")).toContainText("글로 바꾸는 중");
    const f = await finger(page);
    await f.down(await middle(button(page, "취소")));
    await page.evaluate(() => (window as unknown as { last: () => void }).last());
    await held.sent;
    await f.up();
    await expect(button(page, "음성으로 입력")).toBeVisible();
    held.go();
    await page.waitForTimeout(300);
    await expect(box(page)).toHaveValue("쓰던 글");
    await expect(page.getByTestId("voice-note")).toHaveCount(0);
    expect(await tracks(page)).toEqual(["ended"]);
    expect(seen).toEqual([]);
  });

  // The row as it is really laid out, nothing put anywhere: the browser presses by where the finger came down, and
  // the page hears of where it was lifted — 6 px away, off the button that came. (Each width on one project only: it is
  // set here, and each round takes two seconds.)
  for (const width of [1280, 700, 390])
    test(`C2: ${width} px wide, a finger down where a button that sends will come, moved 6 px or not, sends nothing`, async ({
      page,
      baseURL,
    }, info) => {
      test.skip((info.project.name === "desktop") !== (width === 700), "on the other project");
      await page.setViewportSize({ width, height: 800 });
      await open(page, baseURL!);
      const seen = await countedSends(page);
      const f = await finger(page);
      const writing = async () => {
        await page.unroute("**/api/dictation");
        const answer = await madeUpAnswer(page);
        await page.reload();
        await box(page).fill("쓰던 글");
        await listen(page);
        await button(page, "끝내기").click();
        await expect(page.getByTestId("voice")).toContainText("글로 바꾸는 중");
        return async () => {
          answer.go();
          await expect(page.getByTestId("voice-note")).toBeVisible();
        };
      };
      // Once to see where they come…
      await (
        await writing()
      )();
      const come = await Promise.all(
        ["보내기", "깊이 조사"].map(async (name) => (await button(page, name).boundingBox())!),
      );
      // …and what is there before: one place for each thing the finger can come down on, 📎 and the row's empty places first.
      let done: (() => Promise<void>) | null = await writing();
      const places = await page.evaluate((come) => {
        const on = (r: (typeof come)[number], x: number, y: number) =>
          x > r.x && x < r.x + r.width && y > r.y && y < r.y + r.height;
        const found = new Map<string, { from: string; x: number; y: number; dy: number }>();
        for (const r of come)
          for (const dy of [-6, 6])
            for (let x = r.x + 3; x < r.x + r.width - 2; x += 3)
              for (const y of [2, 4].map((d) => (dy < 0 ? r.y + d : r.y + r.height - d))) {
                const there = document.elementFromPoint(x, y);
                const el = there?.closest("button, label, .bar, .composer");
                if (!el || come.some((o) => on(o, x, y + dy))) continue;
                const from = el.getAttribute("aria-label") ?? (el.id || el.className || el.textContent!);
                const key = `${from} ${come.indexOf(r)} ${dy}`;
                if (!found.has(key)) found.set(key, { from, x, y, dy });
              }
        const first = (p: { from: string }) => ["파일 첨부", "bar"].indexOf(p.from) >>> 0;
        return [...found.values()].sort((a, b) => first(a) - first(b)).slice(0, 3);
      }, come);
      expect(places.length).toBeGreaterThan(0);
      for (const [i, { from, x, y, dy }] of places.entries())
        for (const slip of i ? [dy] : [dy, 0]) {
          done ??= await writing();
          await f.down({ x, y });
          if (slip) await f.move({ x, y: y + slip });
          await done();
          await f.up();
          await page.waitForTimeout(300);
          expect(seen, `${from} at ${x}, ${y}, moved ${slip}`).toEqual([]);
          await expect(box(page)).toHaveValue("쓰던 글 말한 글");
          // The next one presses as ever, moved as far.
          const picking = page.waitForEvent("filechooser");
          await f.tap(button(page, "파일 첨부"), slip);
          await picking;
          done = null;
        }
    });

  test("C2: a finger's press that came to nothing keeps no key, no screen reader and no mouse from pressing", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    test.skip(!isMobile, PHONE);
    await open(page, baseURL!);
    const seen = await countedSends(page);
    await box(page).fill("쓰던 글");
    const f = await finger(page);
    // Held on 보내기 until the words are in, and lifted far away: no click at all.
    const nothing = async () => {
      await page.unroute("**/api/dictation");
      const answer = await madeUpAnswer(page);
      await listen(page);
      await button(page, "끝내기").click();
      await expect(page.getByTestId("voice")).toContainText("글로 바꾸는 중");
      const at = await middle(button(page, "보내기"));
      await f.down(at);
      answer.go();
      await expect(button(page, "음성으로 입력")).toBeVisible();
      await f.move({ x: at.x, y: at.y - 200 });
      await f.up();
      await page.waitForTimeout(300);
    };
    const send = button(page, "보내기");
    // (Sent, the text goes: typed anew.)
    const sent = async (n: number) => {
      await expect.poll(() => seen.length).toBe(n);
      await page.reload();
      await box(page).fill("쓰던 글");
    };
    await nothing();
    expect(seen).toEqual([]);
    await send.focus();
    await page.keyboard.press("Enter");
    await sent(1);
    await nothing();
    // As screen readers press: a click by itself, told as the first of its kind or as none.
    await send.evaluate((b) =>
      b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })),
    );
    await sent(2);
    await nothing();
    await send.evaluate((b: HTMLElement) => b.click());
    await sent(3);
    await nothing();
    await send.click();
    await sent(4);
  });

  test("C2: a finger's press is kept from pressing once, not the click after it", async ({
    page,
    baseURL,
  }) => {
    await open(page, baseURL!);
    const seen = await countedSends(page);
    const answer = await madeUpAnswer(page);
    await pinned(page);
    await box(page).fill("쓰던 글");
    await listen(page);
    await button(page, "끝내기").click();
    const it = await press(page, "보내기", "a finger");
    await it.down();
    answer.go();
    await expect(button(page, "음성으로 입력")).toBeVisible();
    // The mouse's other button, pressed meanwhile, is not the finger's.
    await page.mouse.click(5, 5, { button: "right" });
    // A second finger, put down after that, does not make the first one's press a new one. (Told by the page itself:
    // this browser takes two fingers for no tap at all.)
    await page.evaluate(() =>
      document.body.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", isPrimary: false }),
      ),
    );
    await it.up();
    await page.waitForTimeout(300);
    expect(seen).toEqual([]);
    // As a screen reader may press: a click like a finger's, nothing before it.
    await button(page, "보내기").evaluate((b) =>
      b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })),
    );
    await expect.poll(() => seen.length).toBe(1);
  });

  test("the mouse held on 📎 until the words are in, then let go, picks a file as ever", async ({
    page,
    baseURL,
  }) => {
    await open(page, baseURL!);
    const answer = await madeUpAnswer(page);
    await page.addStyleTag({
      content: '[aria-label="파일 첨부"] { position: fixed; top: 120px; left: 20px; z-index: 9 }',
    });
    await listen(page);
    await button(page, "끝내기").click();
    const it = await press(page, "파일 첨부", "the mouse");
    await it.down();
    answer.go();
    await expect(box(page)).toHaveValue("말한 글");
    const picking = page.waitForEvent("filechooser");
    await it.up();
    await picking;
  });

  for (const name of ["보내기", "깊이 조사"] as const)
    test(`C2: a wide finger just beside ${name} until the words are in, then lifted, sends nothing; a new one does`, async ({
      page,
      baseURL,
      isMobile,
    }) => {
      test.skip(!isMobile, PHONE);
      await open(page, baseURL!);
      const seen = await countedSends(page);
      const answer = await madeUpAnswer(page);
      await box(page).fill("쓰던 글");
      await listen(page);
      await button(page, "끝내기").click();
      await expect(page.getByTestId("voice")).toContainText("글로 바꾸는 중");
      // Its middle on the box's edge, 4 px from the button: the browser takes the button as touched, and presses it.
      // (Measured each time: on a phone the box is of another height once the words are in.)
      const beside = async () => {
        const edge = (await page.getByTestId("composer").boundingBox())!;
        const at = { x: edge.x + edge.width / 2, y: edge.y + 5, radiusX: 15, radiusY: 15 };
        await page.addStyleTag({
          content: `.composer .bar ${name === "보내기" ? ".primary" : ".research-start"} {
            position: fixed; left: ${at.x + 4}px; top: ${at.y - 15}px; width: 60px; height: 30px; z-index: 40 }`,
        });
        return at;
      };
      const f = await finger(page);
      await f.down(await beside());
      answer.go();
      await expect(box(page)).toHaveValue("쓰던 글 말한 글");
      await f.up();
      await past(page);
      expect(seen).toEqual([]);
      await f.down(await beside());
      await f.up();
      await expect.poll(() => seen.length).toBe(1);
      await page.waitForTimeout(300);
      expect(seen).toHaveLength(1);
    });

  // ■ 중지 stands where 보내기 comes once the reply is over: with the words in first, or the reply over first (then the
  // one that only says why is between them), or nothing said at all.
  for (const order of ["the words, then the reply's end", "the reply's end, then the words", "nothing said"])
    for (const way of ["Enter", "a space", "the mouse", "a finger"])
      test(`C2: ${way} held on 중지 (${order}), then let go, sends nothing; a new press does`, async ({
        page,
        baseURL,
      }, info) => {
        test.skip(info.project.name !== "desktop", "one recording at a time on the server");
        const c = await open(page, baseURL!);
        const post = async (text: string, to = c.id) => {
          const r = await page.request.post(`/api/conversations/${to}/messages`, {
            data: { text },
            headers: csrf(baseURL!),
          });
          expect(r.status()).toBe(201);
        };
        const other = await newConversation(page.request, baseURL!, "답을 놓는 대화");
        const gated = `voice-${Date.now()}`;
        await post(`/gate ${gated}`);
        await page.reload();
        await expect(button(page, "■ 중지")).toBeVisible();
        const seen = await countedSends(page);
        // (Enter presses it at once: the reply is to end when this test says so.)
        await page.route("**/interrupt", (route) => route.abort());
        const said = order !== "nothing said";
        const answer = await heldAnswer(page);
        await page.addStyleTag({
          content:
            ".composer .bar > button:last-child { position: fixed; top: 120px; left: 160px; z-index: 9 }",
        });
        await box(page).fill("쓰던 글");
        if (said) {
          await listen(page);
          await button(page, "끝내기").click();
          await expect.poll(answer.here).toBe(true);
        }
        const words = async () => {
          answer.go();
          await expect(box(page)).not.toHaveValue("쓰던 글", { timeout: 2000 });
        };
        const over = async (name: string) => {
          await post(`/release ${gated}`, other.id);
          await expect(page.locator(".composer .bar > button:last-child")).toHaveText(name);
        };
        const it = await press(page, "■ 중지", way);
        await it.down();
        for (let i = 0; i < 3; i++) await it.again();
        if (order.startsWith("the words")) await words();
        await over("보내기");
        if (order.startsWith("the reply")) await words();
        await page.waitForFunction(
          () =>
            !document
              .querySelector(".composer .bar > button:last-child")!
              .matches("[disabled], [aria-disabled]"),
        );
        for (let i = 0; i < 5; i++) await it.again();
        await it.up();
        await past(page, way);
        expect(seen).toEqual([]);
        await expect(box(page)).toHaveValue(said ? /^쓰던 글 가짜 받아쓰기 .*문장이에요\.$/ : "쓰던 글");
        // Pressed anew: that one sends, once.
        if (way === "a space" || way === "Enter") await tabTo(page, "보내기");
        const anew = await press(page, "보내기", way);
        await anew.down();
        await anew.up();
        await expect.poll(() => seen.length).toBe(1);
        await page.waitForTimeout(300);
        expect(seen).toHaveLength(1);
      });
});

/**
 * #550: 보내기 and 깊이 조사 come where ■ 중지 stood as a reply ends (done, failed or stopped). When a press is made is
 * given to the browser with it, on the page's own clock: how fast the test itself runs does not matter.
 */
test.describe("a press as a reply ends", () => {
  test.use({ hasTouch: true });
  type Heard = { by: string; made: number; heard: number; on: string };
  type Watched = { over: number; downs: Heard[]; clicks: Heard[] };

  /**
   * `text` sent and answered (`status`), the read that confirms the end held until `end`: ■ 중지 still stands, and
   * something is typed. The page notes the presses it hears of, and when the buttons that send came — kept busy for
   * `late` ms from then on.
   */
  async function ending(page: Page, baseURL: string, text = "안녕하세요", status = "complete", late = 0) {
    const c = await open(page, baseURL);
    let end!: () => void;
    const gate = new Promise<void>((r) => (end = r));
    await page.route(`**/api/conversations/${c.id}/active-run`, async (route) => {
      await gate;
      await route.continue().catch(() => undefined); // given up on meanwhile
    });
    await box(page).fill(text);
    await box(page).press("Enter");
    await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", status);
    await expect(button(page, "■ 중지")).toBeVisible();
    await box(page).fill("쓰던 글");
    await page.evaluate((late) => {
      const w = Object.assign(window as unknown as Watched, { over: 0, downs: [], clicks: [] });
      const heard = (list: Heard[]) => (e: Event) =>
        list.push({
          by: (e as PointerEvent).pointerType,
          made: e.timeStamp,
          heard: performance.now(),
          on:
            (e.target as Element).closest("button")?.getAttribute("aria-label") ??
            (e.target as Element).textContent!,
        });
      window.addEventListener("pointerdown", heard(w.downs), true);
      window.addEventListener("click", heard(w.clicks), true);
      new MutationObserver((_, o) => {
        if (!document.querySelector("[data-sends]")) return;
        o.disconnect();
        w.over = performance.now();
        while (performance.now() < w.over + late);
      }).observe(document.querySelector(".composer")!, { childList: true, subtree: true });
    }, late);
    return { end, seen: await countedSends(page) };
  }
  const watched = (page: Page) =>
    page.evaluate(() => {
      const { over, downs, clicks } = window as unknown as Watched;
      return { over, downs, clicks };
    });
  const over = async (page: Page) => {
    await page.waitForFunction(() => (window as unknown as Watched).over > 0);
    return (await watched(page)).over;
  };

  /** Pressed at `at`, `after` ms after the end: heard of as such, a click on `name`. */
  async function pressAt(page: Page, at: At, after: number, name: string, by = "touch") {
    const when = (await over(page)) + after;
    const n = (await watched(page)).clicks.length;
    await page.waitForFunction((t) => performance.now() > t, when + 20);
    if (by === "touch") await (await finger(page)).tapAt(at, when);
    else {
      const cdp = await page.context().newCDPSession(page);
      const timestamp = ((await page.evaluate(() => performance.timeOrigin)) + when) / 1000;
      const it = {
        x: at.x,
        y: at.y,
        button: "left",
        clickCount: 1,
        pointerType: by as "mouse" | "pen",
        timestamp,
      } as const;
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...it });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...it });
    }
    await expect.poll(async () => (await watched(page)).clicks.length).toBe(n + 1);
    const { downs, clicks } = await watched(page);
    expect(downs.at(-1)!.by).toBe(by);
    expect(Math.abs(downs.at(-1)!.made - when)).toBeLessThan(20);
    expect(clicks.at(-1)!.on).toBe(name);
  }
  async function sentNothing(page: Page, seen: string[], text = "쓰던 글") {
    await page.waitForTimeout(300);
    expect(seen).toEqual([]);
    await expect(box(page)).toHaveValue(text);
  }
  /** One request, and the one of the button `name`. */
  async function sentOnce(page: Page, seen: string[], name = "보내기") {
    await expect.poll(() => seen.length).toBe(1);
    await page.waitForTimeout(300);
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0]!).pathname).toMatch(name === "보내기" ? /\/messages$/ : /\/research[^/]*$/);
  }

  // The page is held in the very change that takes ■ 중지 away, until the finger has come and gone.
  for (const [name, late] of [
    ["보내기", 700],
    ["깊이 조사", 100],
  ] as const)
    test(`C1–C3: a finger down before the reply's end, heard of ${late} ms after it, does not press ${name}; one down 0.4 s after it neither, 0.6 s does`, async ({
      page,
      baseURL,
      isMobile,
    }) => {
      test.skip(!isMobile, PHONE);
      const { end, seen } = await ending(page, baseURL!, undefined, undefined, late);
      let at = await middle(button(page, "■ 중지"));
      if (name === "깊이 조사") {
        at = { x: 50, y: 135 };
        await page.addStyleTag({
          content: `.composer .research-start {
            position: fixed; left: 20px; top: 120px; width: 60px; height: 30px; z-index: 40 }`,
        });
      }
      const f = await finger(page);
      let tapped: Promise<unknown> | undefined;
      await page.route("**/api/held", async (route) => {
        tapped = Promise.all([f.down(at), f.up()]); // (Answered by the page only once it is free again.)
        await new Promise((r) => setTimeout(r, 100));
        await route.fulfill({ body: "" });
      });
      await page.evaluate(() => {
        const bar = document.querySelector(".composer .bar")!;
        bar.removeChild = <T extends Node>(child: T) => {
          if (child.textContent === "■ 중지") {
            const held = new XMLHttpRequest();
            held.open("GET", "/api/held", false);
            held.send();
          }
          return Node.prototype.removeChild.call(bar, child) as T;
        };
      });
      end();
      await over(page);
      await tapped;
      await expect.poll(async () => (await watched(page)).clicks.length).toBe(1);
      const w = await watched(page);
      // It was so: down before the end, heard of after, and given to the button that came.
      expect(w.downs).toHaveLength(1);
      expect(w.downs[0]!.made).toBeLessThan(w.over);
      expect(w.downs[0]!.heard).toBeGreaterThanOrEqual(w.over + late);
      expect(w.clicks[0]!.on).toBe(name);
      await sentNothing(page, seen);
      await pressAt(page, at, 400, name);
      await sentNothing(page, seen);
      await pressAt(page, at, 600, name);
      await sentOnce(page, seen, name);
    });

  for (const [what, by, ...reply] of [
    ["a finger down 0.4 s after a reply failed", "touch", "/error", "error"],
    ["a pen down 0.4 s after a reply's end", "pen"],
  ] as const)
    test(`C2, C3: ${what} sends nothing, 0.6 s does`, async ({ page, baseURL, isMobile }) => {
      test.skip(isMobile !== (by === "touch"), "on the other project");
      const { end, seen } = await ending(page, baseURL!, ...reply);
      end();
      await over(page);
      const at = await middle(button(page, "보내기"));
      await pressAt(page, at, 400, "보내기", by);
      await sentNothing(page, seen);
      await pressAt(page, at, 600, "보내기", by);
      await sentOnce(page, seen);
    });

  test("C2, C3: 중지 tapped twice, the second on 보내기 come in its place, sends nothing; a tap 0.6 s after does", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    test.skip(!isMobile, PHONE);
    const { end, seen } = await ending(page, baseURL!, `/gate twice-${Date.now()}`, "streaming");
    end();
    const at = await middle(button(page, "■ 중지"));
    const f = await finger(page);
    await f.down(at);
    await f.up();
    await pressAt(page, at, 150, "보내기");
    await sentNothing(page, seen);
    await pressAt(page, at, 600, "보내기");
    await sentOnce(page, seen);
  });

  for (const way of ["the mouse", "Enter in the text"])
    test(`C4: ${way} 0.2 s after a reply's end sends, once`, async ({ page, baseURL, isMobile }) => {
      test.skip(isMobile, "a mouse and keys: on the desktop");
      const { end, seen } = await ending(page, baseURL!);
      end();
      const when = (await over(page)) + 200;
      if (way === "the mouse")
        await pressAt(page, await middle(button(page, "보내기")), 200, "보내기", "mouse");
      else {
        await page.waitForFunction((t) => performance.now() > t, when);
        const cdp = await page.context().newCDPSession(page);
        const timestamp = ((await page.evaluate(() => performance.timeOrigin)) + when) / 1000;
        const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, timestamp };
        await box(page).focus();
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...enter });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
      }
      await sentOnce(page, seen);
    });

  for (const last of ["the words", "the reply's end"])
    test(`C5: said while a reply was on its way, ${last} last: a finger down 0.4 s after that sends nothing, 0.6 s does`, async ({
      page,
      baseURL,
      isMobile,
    }) => {
      test.skip(!isMobile, PHONE);
      const { end, seen } = await ending(page, baseURL!);
      const answer = await madeUpAnswer(page);
      await listen(page);
      await button(page, "끝내기").click();
      await expect(page.getByTestId("voice")).toContainText("글로 바꾸는 중");
      const steps = [
        async () => {
          end();
          await expect(button(page, "■ 중지")).toHaveCount(0);
        },
        async () => {
          answer.go();
          await expect(box(page)).toHaveValue("쓰던 글 말한 글");
        },
      ];
      if (last !== "the words") steps.reverse();
      await steps[0]!();
      expect((await watched(page)).over).toBe(0);
      // Long enough for a finger to be taken again, were the first of the two all there is.
      await page.waitForTimeout(600);
      await steps[1]!();
      await over(page);
      const at = await middle(button(page, "보내기"));
      await pressAt(page, at, 400, "보내기");
      await sentNothing(page, seen, "쓰던 글 말한 글");
      await pressAt(page, at, 600, "보내기");
      await sentOnce(page, seen);
    });
});

test.describe("what a finger does in the composer otherwise", () => {
  test.use({ hasTouch: true });
  const popover = (page: Page) => page.getByRole("dialog", { name: "런타임·모델 선택" });

  for (const slip of [0, 6])
    test(`taps${slip ? `, moved ${slip} px` : ""}: 📎, a file's ✕, the chip and a choice in its window, 🎤, 취소, 끝내기, 보내기`, async ({
      page,
      baseURL,
    }) => {
      await open(page, baseURL!);
      const seen = await countedSends(page);
      const answer = await madeUpAnswer(page);
      answer.go();
      const f = await finger(page);
      const tap = (on: Locator) => f.tap(on, slip);
      const picking = page.waitForEvent("filechooser");
      await tap(button(page, "파일 첨부"));
      await (
        await picking
      ).setFiles({ name: "메모.txt", mimeType: "text/plain", buffer: Buffer.from("메모") });
      await expect(page.getByTestId("attachment")).toHaveAttribute("data-status", "done");
      await tap(button(page, "메모.txt 빼기"));
      await expect(page.getByTestId("attachment")).toHaveCount(0);

      const chip = page.locator("#runtime-chip");
      await tap(chip);
      const other = popover(page).getByRole("radio", { name: "Codex" }).first();
      await expect(other).toBeVisible();
      // On the words beside the radio, then on another radio itself.
      await tap(popover(page).getByText("Codex", { exact: true }));
      await expect(other).toBeChecked();
      const claude = popover(page).getByRole("radio", { name: "Claude Code" }).first();
      await expect(claude).toBeEnabled();
      await tap(claude);
      await expect(claude).toBeChecked();
      await expect(claude).toBeEnabled();
      // Closed by a tap elsewhere in the box (its corner: the window is over the text), and by the chip itself.
      const all = (await page.getByTestId("composer").boundingBox())!;
      await f.down({ x: all.x + 8, y: all.y + all.height - 5 });
      await f.up();
      await expect(popover(page)).toHaveCount(0);
      await tap(chip);
      await expect(popover(page)).toBeVisible();
      await tap(chip);
      await expect(popover(page)).toHaveCount(0);

      await box(page).fill("쓰던 글");
      for (const end of ["취소", "끝내기"]) {
        await tap(button(page, "음성으로 입력"));
        await expect(page.getByTestId("voice")).toContainText("듣는 중 0:01");
        await tap(button(page, end));
        await expect(button(page, "음성으로 입력")).toBeVisible();
        await expect(box(page)).toHaveValue(end === "취소" ? "쓰던 글" : "쓰던 글 말한 글");
      }
      await past(page);
      expect(seen).toEqual([]);
      await tap(button(page, "보내기"));
      await expect.poll(() => seen.length).toBe(1);
    });

  for (const slip of [0, 6])
    test(`■ 중지 tapped${slip ? `, moved ${slip} px,` : ""} stops the reply`, async ({ page, baseURL }) => {
      const c = await open(page, baseURL!);
      const post = (text: string, to: string) =>
        page.request.post(`/api/conversations/${to}/messages`, { data: { text }, headers: csrf(baseURL!) });
      const gated = `finger-${Date.now()}`;
      expect((await post(`/gate ${gated}`, c.id)).status()).toBe(201);
      await page.reload();
      await expect(button(page, "■ 중지")).toBeVisible();
      const f = await finger(page);
      const tap = (on: Locator) => f.tap(on, slip);
      await tap(button(page, "■ 중지"));
      await expect(button(page, "보내기")).toBeVisible();
    });

  test("a finger that slips within one button presses it: 🔬 to its words, the chip's dot to its name", async ({
    page,
    baseURL,
  }) => {
    await open(page, baseURL!);
    const seen = await countedSends(page);
    const f = await finger(page);
    // From one to the other, both of them parts of the button (on a phone 깊이 조사 is its 🔬 alone).
    const slip = async (a: Locator, b: Locator) => {
      const from = (await a.boundingBox())!;
      const to = (await b.boundingBox()) ?? { x: from.x + from.width };
      const y = from.y + from.height / 2;
      await f.down({ x: from.x + from.width - 2, y });
      await f.move({ x: to.x + 4, y });
      await f.up();
    };
    const chip = page.locator("#runtime-chip");
    await slip(chip.locator(".dot"), chip.locator(".rt-name"));
    await expect(popover(page)).toBeVisible();
    await f.tap(chip);
    await expect(popover(page)).toHaveCount(0);
    await box(page).fill("물어볼 것");
    const research = button(page, "깊이 조사");
    await slip(research.locator("span").first(), research.locator(".research-label"));
    await expect.poll(() => seen.length).toBe(1);
  });

  test("the text: a tap puts the cursor there, a long press is the browser's own, a swipe scrolls it", async ({
    page,
    baseURL,
  }) => {
    await open(page, baseURL!);
    const f = await finger(page);
    const text = box(page);
    const cursor = () => text.evaluate((t: HTMLTextAreaElement) => t.selectionStart);
    await text.fill("wonderful wonderful wonderful");
    const b = (await text.boundingBox())!;
    const word = { x: b.x + 30, y: b.y + 14 };
    expect(await cursor()).toBe(29);
    await f.down(word);
    await f.up();
    await expect.poll(cursor).toBeLessThan(10);
    await expect(text).toBeFocused();
    // (No word is selected by a long press here, whatever the page does: what is seen is that nothing keeps it from it.)
    await page.evaluate(() => {
      const ends: boolean[] = [];
      Object.assign(window, { ends });
      window.addEventListener("touchend", (e) => ends.push(e.defaultPrevented));
    });
    await f.down(word);
    await page.waitForTimeout(900);
    await f.move({ x: word.x + 60, y: word.y + 5 });
    await f.up();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { ends: boolean[] }).ends))
      .toEqual([false]);

    await text.fill(Array.from({ length: 30 }, (_, i) => `${i}째 줄`).join("\n"));
    await text.evaluate((t) => (t.scrollTop = 0));
    await f.down({ x: b.x + 60, y: b.y + b.height - 4 });
    for (let i = 1; i <= 8; i++) await f.move({ x: b.x + 60, y: b.y + b.height - 4 - i * 12 });
    await f.up();
    await expect.poll(() => text.evaluate((t) => t.scrollTop)).toBeGreaterThan(20);
  });

  test("two fingers send nothing, and the tap after them does", async ({ page, baseURL }) => {
    await open(page, baseURL!);
    const seen = await countedSends(page);
    const f = await finger(page);
    await box(page).fill("쓰던 글");
    const send = await middle(button(page, "보내기"));
    await f.down(await middle(box(page)), send);
    await f.up();
    await page.waitForTimeout(300);
    expect(seen).toEqual([]);
    await f.tap(button(page, "보내기"));
    await expect.poll(() => seen.length).toBe(1);
  });
});

test("C6: the permission taken away while it listens — said once, 🎤 gone, the text kept", async ({
  page,
  baseURL,
  browser,
}) => {
  const me = await newMember(browser, baseURL!, "voice-revoked");
  await signIn(page, baseURL!, me);
  await voiceMic(page);
  const c = await newConversation(page.request, baseURL!, "권한이 없어지는 대화");
  await page.goto(`/c/${c.id}`);
  await box(page).fill("쓰던 글");
  await listen(page);
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const adminPage = await ctx.newPage();
  await useAccount(adminPage, ADMIN);
  const off = await adminPage.request.put(`/api/admin/users/${me.id}/skills/audio-transcription`, {
    data: { enabled: false },
    headers: csrf(baseURL!),
  });
  expect(off.status()).toBe(200);
  await ctx.close();
  await button(page, "끝내기").click();
  // The server's own refusal.
  await expect(page.getByTestId("voice-note")).toHaveText(
    "이제 이 계정에서는 음성 입력을 쓸 수 없어요. 쓰던 글은 그대로 있어요.",
  );
  await expect(button(page, "음성으로 입력")).toHaveCount(0);
  expect(await tracks(page)).toEqual(["ended"]);
  await expect(box(page)).toHaveValue("쓰던 글");
  // Said once: gone with the next edit, and 🎤 does not come back.
  await box(page).pressSequentially("!");
  await expect(page.getByTestId("voice-note")).toHaveCount(0);
  await expect(button(page, "음성으로 입력")).toHaveCount(0);
});

/** Another device's recording that never ends: it has the server's one slot until `end`. */
async function anotherOne(page: Page, baseURL: string) {
  const url = new URL("/api/dictation", baseURL);
  const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  const headers = { ...csrf(baseURL), cookie, "content-type": "audio/webm" };
  const req = http.request(url, { method: "POST", headers: { ...headers, "content-length": 5000 } });
  req.on("error", () => undefined);
  req.write(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  const taken = async () => {
    const r = await page.request.post("/api/dictation", {
      headers: { ...csrf(baseURL), "content-type": "audio/webm" },
      data: Buffer.from("x"),
    });
    return r.status() === 409;
  };
  await expect.poll(taken).toBe(true);
  return async () => {
    req.destroy();
    await expect.poll(taken).toBe(false);
  };
}

test("C3 with the server's own answers: 끝내기, 취소, a refusal and moving away close the microphone, the text kept", async ({
  page,
  baseURL,
}, info) => {
  test.skip(info.project.name !== "desktop", "one recording at a time on the server");
  await open(page, baseURL!);
  await box(page).fill("쓰던 글");
  const again = () => page.evaluate(() => ((window as unknown as Opened).openedTracks.length = 0));

  await listen(page);
  await button(page, "취소").click();
  expect(await tracks(page)).toEqual(["ended"]);
  await expect(box(page)).toHaveValue("쓰던 글");

  // Refused by the server itself: it is at work on another one.
  const end = await anotherOne(page, baseURL!);
  await again();
  await listen(page);
  await button(page, "끝내기").click();
  await expect(page.getByTestId("voice-note")).toContainText("다른 받아쓰기를 처리하고 있어요");
  expect(await tracks(page)).toEqual(["ended"]);
  await expect(box(page)).toHaveValue("쓰던 글");
  await end();

  await again();
  await listen(page);
  await button(page, "끝내기").click();
  await expect(box(page)).toHaveValue(/^쓰던 글 가짜 받아쓰기 /);
  expect(await tracks(page)).toEqual(["ended"]);

  await again();
  await listen(page);
  await page.evaluate(() => {
    history.pushState(null, "", "/");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.getByRole("heading", { name: "무엇을 도와드릴까요?" })).toBeVisible();
  expect(await tracks(page)).toEqual(["ended"]);
  await expect(box(page)).toHaveValue("");
});

test("the runtime chip's window, beside 🎤, is wholly on a phone's screen", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.skip(!isMobile, "the desktop has room");
  await open(page, baseURL!);
  const chip = page.locator("#runtime-chip");
  const choices = page.getByRole("dialog", { name: "런타임·모델 선택" });
  for (const width of [390, 360, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await chip.click();
    await expect(choices.getByText("Codex", { exact: true })).toBeVisible();
    const b = (await choices.boundingBox())!;
    expect.soft(b.x, `left edge, ${width} px`).toBeGreaterThanOrEqual(0);
    expect.soft(b.x + b.width, `right edge, ${width} px`).toBeLessThanOrEqual(width);
    // Above the buttons, not over them.
    const c = (await chip.boundingBox())!;
    expect.soft(b.y + b.height, `its foot, ${width} px`).toBeLessThanOrEqual(c.y);
    expect.soft(b.y, `its top, ${width} px`).toBeGreaterThanOrEqual(0);
    await chip.click();
    await expect(choices).toHaveCount(0);
  }
});
