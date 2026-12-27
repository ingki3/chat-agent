import crypto from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { deckHtml } from "../apps/server/src/artifacts/deck.js";
import { MOM, csrf, newConversation, useAccount } from "./helpers.js";

/**
 * "크게 보기" on the artifact page (#478 C6): the app shows an HTML artifact's own frame alone, and Escape there only ends
 * that. A desktop browser that ends full view by itself keeps that Escape from the page; the browser of these tests
 * hands it to the frame and ends nothing. Both are played here: the first by ending full view from the page's side.
 */

// Route hooks see every request only without the service worker in between.
test.use({ serviceWorkers: "block" });

const button = (page: Page) => page.getByTestId("artifact-full");
const frameEl = (page: Page) => page.getByTestId("artifact-frame");
const deckAt = (page: Page) => frameEl(page).contentFrame().locator("output");
/** The full element's test id, once the browser says so (null: none). */
const full = (page: Page) =>
  page.evaluate(() => document.fullscreenElement?.getAttribute("data-testid") ?? null);
const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
/** The browser ends full view by itself (its own Escape, a phone's back): the page sees no key. */
const browserEnds = (page: Page) => page.evaluate(() => document.exitFullscreen());
/** Full view of a deck that is there: its buttons show once its script runs (a key pressed before is heard by nothing). */
const enter = async (page: Page) => {
  await expect(deckAt(page)).toBeVisible();
  await button(page).click();
  await expect.poll(() => full(page)).toBe("artifact-frame");
  await expect.poll(() => focused(page)).toBe("artifact-frame");
};
/** Long enough for a message of the frame to arrive and a move to begin. */
const settle = (page: Page) => page.waitForTimeout(300);

/** Away and back: a resume round of the artifact page (rounds.ts). */
const comeBack = (page: Page) =>
  page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });
/** The detail's reads wait from here on, until the returned function is called. */
const holdDetail = async (page: Page, id: string) => {
  let go = () => {};
  const held = new Promise<void>((r) => (go = r));
  await page.route(`**/api/artifacts/${id}`, async (route) => {
    await held;
    await route.continue();
  });
  return go;
};

/** An artifact made in a conversation of its own, on its page, opened from the conversation. */
async function open(page: Page, baseURL: string, kind = "html", body?: string) {
  await useAccount(page, MOM);
  const title = `크게 ${crypto.randomUUID().slice(0, 8)}`;
  const c = await newConversation(page.request, baseURL, title);
  const content = body ?? deckHtml(title, ["# 하나", "# 둘", "# 셋"]);
  const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: `/artifact ${kind} ${title}\n${content}` },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  let id = "";
  await expect
    .poll(async () => {
      const list = await page.request.get(`/api/conversations/${c.id}/artifacts`);
      return (id = ((await list.json()) as { items: { id: string }[] }).items[0]?.id ?? "");
    })
    .not.toBe("");
  await page.goto(`/a/${id}`);
  await expect(page.getByTestId("artifact-convert")).toBeVisible();
  return { id, here: new RegExp(`/a/${id}$`), chat: new RegExp(`/c/${c.id}$`) };
}

// Nothing stays full for the next test, whatever this one came to.
test.afterEach(async ({ page }) => {
  await page
    .evaluate(() => (document.fullscreenElement ? document.exitFullscreen() : undefined))
    .catch(() => {});
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("pages by the keys at once; the Escape that ends full view stays on the page, the next one leads back (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  await expect(frameEl(page)).toHaveAttribute("sandbox", "allow-scripts");
  expect(await frameEl(page).getAttribute("allow")).toBeNull();
  await enter(page);
  await page.keyboard.press("ArrowRight");
  await expect(deckAt(page)).toHaveText("2 / 3");
  // The frame hears the Escape: held, it still only ends full view.
  for (let i = 0; i < 4; i++) await page.keyboard.down("Escape");
  await expect.poll(() => full(page)).toBeNull();
  for (let i = 0; i < 4; i++) await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await settle(page);
  await expect(page).toHaveURL(h.here);
  await expect(deckAt(page)).toHaveText("2 / 3");
  // A new one, however soon, is the page's again.
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(h.chat);
});

test("full view ended by the browser itself uses up no later Escape, but a held one leads nowhere (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  await enter(page);
  await browserEnds(page);
  // Its Escape still held: the frame hears only the repeats.
  await frameEl(page)
    .contentFrame()
    .locator("body")
    .evaluate(() => {
      for (let i = 0; i < 3; i++)
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true }));
    });
  await settle(page);
  await expect(page).toHaveURL(h.here);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(h.chat);
});

test("Escape with the focus on the app: in full view it only ends that; held after closing the menu it leads nowhere (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  await enter(page);
  // Back in the window, the document is hidden until the detail is read again: the page has the keys meanwhile.
  const go = await holdDetail(page, h.id);
  await comeBack(page);
  await expect(frameEl(page)).toBeHidden();
  await expect.poll(() => focused(page)).not.toBe("artifact-frame");
  for (let i = 0; i < 3; i++) await page.keyboard.down("Escape");
  await expect.poll(() => full(page)).toBeNull();
  await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await settle(page);
  await expect(page).toHaveURL(h.here);
  go();

  await expect(page.getByTestId("artifact-convert")).toBeVisible();
  await page.getByTestId("artifact-convert").click();
  await expect(page.getByRole("menu")).toBeVisible();
  for (let i = 0; i < 4; i++) await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await settle(page);
  await expect(page).toHaveURL(h.here);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(h.chat);
});

test("pressed after the document itself was used: the first press is heard, and the keys work once it shows again (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  await deckAt(page).click();
  // From the frame to the page is a return to it: the document is hidden until the detail is read again.
  const go = await holdDetail(page, h.id);
  await button(page).click({ delay: 100 });
  await expect.poll(() => full(page)).toBe("artifact-frame");
  await expect(frameEl(page)).toBeHidden();
  go();
  await expect(frameEl(page)).toBeVisible();
  await expect.poll(() => focused(page)).toBe("artifact-frame");
  await page.keyboard.press("ArrowRight");
  await expect(deckAt(page)).toHaveText("2 / 3");
  // No longer allowed to be seen: the frame goes, and full view with it.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route(`**/api/artifacts/${h.id}`, (route) =>
    route.fulfill({ status: 404, json: { error: "not_found", message: "없음" } }),
  );
  await comeBack(page);
  await expect(frameEl(page)).toHaveCount(0);
  await expect.poll(() => full(page)).toBeNull();
});

test("only for HTML, only where the browser can; refused, the page stays as it is; the document cannot by itself (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await open(
    page,
    baseURL!,
    "html",
    `<button id="go">go</button><output></output><script>
const said = document.querySelector("output");
document.getElementById("go").addEventListener("click", () =>
  document.documentElement.requestFullscreen().then(() => (said.textContent = "full"), () => (said.textContent = "refused")));
</script>`,
  );
  await frameEl(page).contentFrame().locator("#go").click();
  await expect(deckAt(page)).toHaveText("refused");
  expect(await full(page)).toBeNull();

  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluate(() => {
    Element.prototype.requestFullscreen = () => Promise.reject(new TypeError("refused"));
  });
  await button(page).click();
  await settle(page);
  expect(await full(page)).toBeNull();
  expect(errors).toEqual([]);
  await expect(page).toHaveURL(h.here);
  await expect(frameEl(page)).toBeVisible();

  await page.addInitScript(() =>
    Object.defineProperty(Document.prototype, "fullscreenEnabled", { get: () => false }),
  );
  await page.reload();
  await expect(page.getByTestId("artifact-convert")).toBeVisible();
  await expect(button(page)).toHaveCount(0);
});

test("not for a table; on a phone's widths the toolbar stays on the screen (T6)", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!, "table", '{"columns":["가"],"rows":[["1"]]}');
  await expect(frameEl(page)).toBeVisible();
  await expect(button(page)).toHaveCount(0);

  await open(page, baseURL!);
  for (const width of [412, 390, 375, 360, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const at = (await button(page).boundingBox())!;
    expect(at.x, `${width} px`).toBeGreaterThanOrEqual(0);
    expect(at.x + at.width, `${width} px`).toBeLessThanOrEqual(width);
    const wide = () =>
      page.evaluate(() => {
        const bar = document.querySelector(".artifact-bar")!;
        return [document.documentElement.scrollWidth - innerWidth, bar.scrollWidth - bar.clientWidth];
      });
    expect(await wide(), `${width} px`).toEqual([0, 0]);
  }
});
