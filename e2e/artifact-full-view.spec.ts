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
/** The document itself is on the screen, checked (hidden until then): what the toolbar shows says nothing of it. */
const shown = async (page: Page) => {
  await expect(frameEl(page)).toBeVisible();
  await expect(frameEl(page).contentFrame().locator("body")).toBeVisible();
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
  await shown(page);
  return { id, chatId: c.id, title, here: new RegExp(`/a/${id}$`), chat: new RegExp(`/c/${c.id}$`) };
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

async function endedByBrowser(page: Page, baseURL: string, body?: string) {
  const h = await open(page, baseURL, "html", body);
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
}
test("full view ended by the browser itself uses up no later Escape, but a held one leads nowhere (T6)", async ({
  page,
  baseURL,
}) => endedByBrowser(page, baseURL!));
for (const style of ["conclusion", "evidence", "bigword"] as const)
  test(`the same with a deck of the style ${style} (#591 C5)`, async ({ page, baseURL }) =>
    endedByBrowser(page, baseURL!, deckHtml("크게", ["# 하나", "# 둘", "# 셋"], style)));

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

  await shown(page);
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

/** A deck of two versions, the newest on its page. */
async function openTwo(page: Page, baseURL: string) {
  const h = await open(page, baseURL);
  const r = await page.request.post(`/api/conversations/${h.chatId}/messages`, {
    data: { text: `/artifact-update ${h.id} content\n${deckHtml(h.title, ["# 가", "# 나"])}` },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  await expect
    .poll(async () => {
      const d = await page.request.get(`/api/artifacts/${h.id}`);
      return ((await d.json()) as { latestVersion: number }).latestVersion;
    })
    .toBe(2);
  await page.reload();
  await expect(deckAt(page)).toHaveText("1 / 2");
  return h;
}
/** Another version picked, its check held: no document of it is there yet. */
const pickHeld = async (page: Page, id: string) => {
  const go = await holdDetail(page, id);
  await page.getByTestId("artifact-version").selectOption("1");
  await expect(frameEl(page)).toHaveCount(0);
  return go;
};

/** The same with the focus on the button all along (as when a reply makes a new version). */
const pickFocused = async (page: Page, id: string, version: string) => {
  await button(page).focus();
  const go = await holdDetail(page, id);
  await page.getByTestId("artifact-version").evaluate((el, v) => {
    (el as HTMLSelectElement).value = v;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, version);
  await expect(frameEl(page)).toHaveCount(0);
  await expect.poll(() => focused(page)).toBe("artifact-full");
  return go;
};

test("another version: until its document is there the button waits in its place, then the first press is heard (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await openTwo(page, baseURL!);
  const go = await pickHeld(page, h.id);
  // Pressed as soon as it can be: one press, and the document is full.
  const pressed = button(page).click();
  await settle(page);
  go();
  await pressed;
  await expect.poll(() => full(page)).toBe("artifact-frame");
  await expect(deckAt(page)).toHaveText("1 / 3");
  await expect.poll(() => focused(page)).toBe("artifact-frame");
  await page.keyboard.press("ArrowRight");
  await expect(deckAt(page)).toHaveText("2 / 3");
});

test("pressed while no document is there: nothing then nor later; held until it is there, it is heard (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await openTwo(page, baseURL!);
  const go = await pickHeld(page, h.id);
  await expect(button(page)).toBeDisabled();
  const at = (await button(page).boundingBox())!;
  const [x, y] = [at.x + at.width / 2, at.y + at.height / 2];
  await page.mouse.click(x, y);
  await page.mouse.move(x, y);
  await page.mouse.down();
  go();
  await shown(page);
  await expect(button(page)).toBeEnabled();
  expect(await button(page).boundingBox()).toEqual(at);
  await settle(page);
  expect(await full(page)).toBeNull();
  await page.mouse.up();
  await expect.poll(() => full(page)).toBe("artifact-frame");
});

test("the focus on the button stays there while no document is: its keys do nothing, then work (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await openTwo(page, baseURL!);
  for (const [version, key] of [
    ["1", "Enter"],
    ["2", "Space"],
  ] as const) {
    const go = await pickFocused(page, h.id, version);
    await page.keyboard.press(key);
    go();
    await shown(page);
    await settle(page);
    expect(await full(page)).toBeNull();
    expect(await focused(page)).toBe("artifact-full");
    await page.keyboard.press(key);
    await expect.poll(() => full(page)).toBe("artifact-frame");
    await browserEnds(page);
    await expect.poll(() => full(page)).toBeNull();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("a key held while the document comes: Space counts when let go, Enter only by its repeats, and once (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await openTwo(page, baseURL!);
  /** Down before the document is there, still down after: nothing yet. */
  const hold = async (key: string, version: string) => {
    const go = await pickFocused(page, h.id, version);
    await page.keyboard.down(key);
    go();
    await shown(page);
    await settle(page);
    expect(await full(page)).toBeNull();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  };
  await hold("Space", "1");
  await page.keyboard.down("Space");
  await settle(page);
  expect(await full(page)).toBeNull();
  await page.keyboard.up("Space");
  await expect.poll(() => full(page)).toBe("artifact-frame");
  await browserEnds(page);
  await expect.poll(() => full(page)).toBeNull();

  await hold("Enter", "2");
  await page.keyboard.up("Enter");
  await settle(page);
  expect(await full(page)).toBeNull();

  await hold("Enter", "1");
  const changes = await page.evaluateHandle(() => {
    const seen = { times: 0 };
    document.addEventListener("fullscreenchange", () => seen.times++);
    return seen;
  });
  await page.keyboard.down("Enter");
  await expect.poll(() => full(page)).toBe("artifact-frame");
  for (let i = 0; i < 6; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await settle(page);
  expect(await full(page)).toBe("artifact-frame");
  expect(await changes.evaluate((c) => c.times)).toBe(1);
});

test("back from a redacted version, no frame is made before the detail is read again, and the button waits (T6)", async ({
  page,
  baseURL,
}) => {
  const h = await openTwo(page, baseURL!);
  await page.route(`**/api/artifacts/${h.id}`, async (route) => {
    const res = await route.fetch();
    const d = (await res.json()) as { versions: { version: number; redacted?: true }[] };
    for (const v of d.versions) if (v.version === 1) v.redacted = true;
    await route.fulfill({ response: res, json: d });
  });
  await comeBack(page);
  await expect(page.locator("option", { hasText: "가림" })).toHaveCount(1);
  await shown(page);
  const go = await holdDetail(page, h.id);
  await page.getByTestId("artifact-version").selectOption("1");
  await expect(page.getByTestId("artifact-redacted")).toBeVisible();
  await expect(button(page)).toHaveCount(0);
  await page.getByTestId("artifact-version").selectOption("2");
  await expect(button(page)).toBeDisabled();
  await expect(frameEl(page)).toHaveCount(0);
  go();
  await shown(page);
  await expect(button(page)).toBeEnabled();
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
  await shown(page);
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
