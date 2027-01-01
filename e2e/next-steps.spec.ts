import crypto from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { SON, csrf, useAccount } from "./helpers.js";

/**
 * 이어서 할 일 (#668) in a real browser: where the buttons come (the thread does not move), their size, and the setting of
 * this browser. On the fake Codex: its one model is its cheap one, and it writes what the question asks for
 * (`(다음: … / …)`). Who is asked, when and about what: the two next-steps.test.ts.
 */
// Route hooks see every request only without the service worker in between.
test.use({ serviceWorkers: "block" });

const THREE = ["이 내용을 표로 정리해줘", "내일 아침 9시에 알림 예약해줘", `${"가나다라 ".repeat(7)}말해줘`];
const box = (page: Page) => page.getByLabel("메시지 입력");
const group = (page: Page) => page.getByRole("group", { name: "이어서 할 일" });

/** A conversation on Codex with one answer, on screen; `asks`: the page's requests for suggestions, `hold` keeps them. */
async function open(page: Page, baseURL: string) {
  await useAccount(page, SON);
  const made = await page.request.post("/api/conversations", {
    data: {
      title: `이어서 ${crypto.randomBytes(4).toString("hex")}`,
      settings: { runtime: "codex", model: "fake-codex" },
    },
    headers: csrf(baseURL),
  });
  const c = (await made.json()) as { id: string };
  const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: "먼저 한 질문" },
    headers: csrf(baseURL),
  });
  expect([made.status(), r.ok()]).toEqual([201, true]);
  const over = async () =>
    ((await (await page.request.get(`/api/conversations/${c.id}/active-run`)).json()) as { run: unknown })
      .run;
  await expect.poll(over).toBe(null);
  const state = { asks: 0, hold: null as Promise<void> | null };
  await page.route(`**/api/conversations/${c.id}/messages/*/next`, async (route) => {
    if (!route.request().postData()?.includes("used")) state.asks++;
    await state.hold;
    await route.continue().catch(() => {});
  });
  await page.goto(`/c/${c.id}`);
  await expect(page.getByTestId("assistant")).toHaveCount(1);
  return { ...c, state };
}
const send = async (page: Page, text: string) => {
  await box(page).fill(text);
  await box(page).press("Enter");
};
/** Where the last answer stands, and how far the thread is scrolled. */
const place = (page: Page) =>
  page.evaluate(() => {
    const at = [...document.querySelectorAll('[data-testid="assistant"]')].at(-1)!.getBoundingClientRect();
    return [at.top, at.left, at.width, document.querySelector(".thread")!.scrollTop].map(Math.round);
  });

for (const width of [390, 1280])
  for (const long of [false, true])
    test(`${width}px, ${long ? "긴" : "짧은"} 답: 아무것도 움직이지 않고 나타나며, 누르면 그 글이 한 번 간다`, async ({
      page,
      baseURL,
    }, info) => {
      test.skip(info.project.name !== "desktop", "it sets the width itself");
      await page.setViewportSize({ width, height: 700 });
      const c = await open(page, baseURL!);
      let go!: () => void;
      c.state.hold = new Promise((r) => (go = r));
      await send(
        page,
        `${long ? `${"길게이어적은말".repeat(3)} `.repeat(24) : ""}(다음: ${THREE.join(" / ")})`,
      );
      await expect.poll(() => c.state.asks).toBe(1);
      await expect(page.getByRole("button", { name: "답변 복사" })).toHaveCount(2);
      const before = await place(page);
      go();
      await expect(group(page).getByRole("button")).toHaveText(THREE);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      expect(await place(page)).toEqual(before);
      // The focus stays where it was; below the answer and its buttons; nothing wider than the screen.
      await expect(box(page)).toBeFocused();
      const size = await page.evaluate(() => {
        const r = (s: string) => [...document.querySelectorAll(s)].map((e) => e.getBoundingClientRect());
        const t = document.querySelector(".thread")!;
        return {
          under: r(".next-steps")[0]!.top - r(".col")[0]!.bottom,
          low: Math.min(...r(".next-steps button").map((b) => b.height)),
          right: Math.max(...r(".next-steps button").map((b) => b.right)),
          wide: t.scrollWidth - t.clientWidth,
        };
      });
      expect(size.under).toBeGreaterThanOrEqual(0);
      expect(size.low).toBeGreaterThanOrEqual(44);
      expect(size.right).toBeLessThanOrEqual(width);
      expect(size.wide).toBe(0);

      await box(page).fill("쓰던 글");
      await expect(group(page)).toHaveCount(0);
      await box(page).fill("");
      await group(page).getByRole("button", { name: THREE[1]! }).dblclick();
      await expect(group(page)).toHaveCount(0);
      await expect(page.getByTestId("assistant")).toHaveCount(3);
      const said = async () =>
        (
          (await (await page.request.get(`/api/conversations/${c.id}/messages`)).json()) as {
            items: { role: string; parts: { text?: string }[] }[];
          }
        ).items.flatMap((m) => (m.role === "user" ? [m.parts[0]!.text] : []));
      expect((await said()).slice(2)).toEqual([THREE[1]]);
    });

test("설정 → 화면에서 끄면 묻지 않고, 새로 고쳐도 꺼져 있다; 저장하지 못하면 그대로 두고 알린다", async ({
  page,
  baseURL,
}) => {
  const c = await open(page, baseURL!);
  const toggle = page.getByLabel("답 아래에 이어서 할 일 추천 보기");
  await page.goto("/settings");
  await expect(toggle).toBeChecked();
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error("full");
    };
  });
  await toggle.click();
  await expect(page.getByText("이 브라우저에 저장하지 못했어요.")).toBeVisible();
  await expect(toggle).toBeChecked();
  await page.reload();
  await toggle.uncheck();
  await page.reload();
  await expect(toggle).not.toBeChecked();

  // Another page of this browser, loaded since.
  await page.goto(`/c/${c.id}`);
  await expect(page.getByTestId("assistant")).toHaveCount(1);
  await send(page, "(다음: 표로 정리해줘)");
  await expect(page.getByTestId("assistant")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "답변 복사" })).toHaveCount(2);
  await page.goto("/settings");
  await toggle.check();
  await page.goto(`/c/${c.id}`);
  await expect(page.getByTestId("assistant")).toHaveCount(2);
  expect(c.state.asks).toBe(0);
  await send(page, "(다음: 더 짧게 줄여줘)");
  await expect(group(page).getByRole("button")).toHaveText(["더 짧게 줄여줘"]);
  expect(c.state.asks).toBe(1);
});

test("새 대화의 첫 답 아래에도 나온다", async ({ page }) => {
  await useAccount(page, SON);
  let asks = 0;
  await page.route("**/api/conversations/*/messages/*/next", (route) => {
    asks++;
    return route.fulfill({ json: { items: ["더 짧게 줄여줘"] } });
  });
  await page.goto("/");
  await send(page, `새로 여는 대화 ${crypto.randomBytes(4).toString("hex")}`);
  await expect(page).toHaveURL(/\/c\//);
  await expect(group(page).getByRole("button")).toHaveText(["더 짧게 줄여줘"]);
  expect(asks).toBe(1);
});
