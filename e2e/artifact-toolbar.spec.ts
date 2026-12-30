import crypto from "node:crypto";
import { expect, test, type Page, type Route } from "@playwright/test";
import { TITLE, comeBack, openDocument } from "./deck-style-dialog-helpers.js";
import { SON, csrf, newConversation, newMember, signIn, useAccount } from "./helpers.js";

/**
 * The artifact page's toolbar keeps every button where it is while others come late (#601): what may come later stands
 * after what is there from the start. Places are compared unrounded. Versions, `speech`, hidden versions and "public
 * links off" are put into the answers here; the account it is shared with and the revert are real.
 */

// Route hooks see every request only without the service worker in between.
test.use({ serviceWorkers: "block" });

const phone = () => test.info().project.name === "mobile";
const size = () => (phone() ? { width: 390, height: 844 } : { width: 1280, height: 800 });
const IDS = {
  version: "artifact-version",
  full: "artifact-full",
  download: "artifact-download",
  html: "artifact-download-html",
  png: "artifact-export-png",
  pdf: "artifact-export-pdf",
  convert: "artifact-convert",
  share: "share-open",
  link: "public-link-open",
  revert: "artifact-revert",
};
type Id = keyof typeof IDS;
type Places = Partial<Record<Id, { x: number; y: number; width: number; height: number }>>;
const at = (page: Page, id: Id) => page.getByTestId(IDS[id]);

/** Where each button that is seen is, two frames on: what an answer just changed is drawn. */
const places = (page: Page): Promise<Places> =>
  page.evaluate(async (ids) => {
    for (let i = 0; i < 2; i++) await new Promise((done) => requestAnimationFrame(done));
    return Object.fromEntries(
      Object.entries(ids).flatMap(([id, testid]) => {
        const button = document.querySelector(`.artifact-bar [data-testid="${testid}"]`);
        const box = button?.getBoundingClientRect();
        // One that is there but hidden (or of no size) is not seen, and makes no line.
        return button?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
          box?.width &&
          box.height
          ? [[id, { x: box.x, y: box.y, width: box.width, height: box.height }]]
          : [];
      }),
    );
  }, IDS);
/** Lines of buttons: middles 12 px apart or more. */
const lines = (p: Places) =>
  Object.values(p)
    .map((box) => box.y + box.height / 2)
    .sort((a, b) => a - b)
    .filter((y, i, all) => i === 0 || y - all[i - 1]! > 12).length;
/** Every button of `before` (but `except`) is still there, at the same place and as wide. */
function expectKept(before: Places, after: Places, what: string, except: Id[] = []) {
  const of = (p: Places) =>
    Object.entries(before).flatMap(([id]) => {
      const box = p[id as Id];
      return except.includes(id as Id) ? [] : [[id, box && [box.x, box.y, box.width]]];
    });
  expect(of(after), what).toEqual(of(before));
}

const BODY = {
  html: (t: string) => `<h1>${t}</h1>`,
  markdown: (t: string) => `# ${t}`,
  chart: (t: string) =>
    JSON.stringify({ type: "bar", title: t, labels: ["가", "나"], series: [{ name: "값", values: [1, 2] }] }),
  code: (t: string) => `const a = "${t}";`,
};
type Kind = keyof typeof BODY;

/** An artifact of two versions, and what its page's answers say from here on. `hold` keeps answers until `free`. */
async function make(page: Page, baseURL: string, kind: Kind) {
  await page.setViewportSize(size());
  await useAccount(page, SON);
  const c = await newConversation(
    page.request,
    baseURL,
    `도구 막대 ${crypto.randomBytes(4).toString("hex")}`,
  );
  const run = async (text: string) => {
    const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
      data: { text },
      headers: csrf(baseURL),
    });
    expect(r.status(), await r.text()).toBe(201);
    await expect
      .poll(async () => (await page.request.get(`/api/conversations/${c.id}/active-run`)).json())
      .toEqual({ run: null });
  };
  await run(`/artifact ${kind} 보고서\n${BODY[kind]("첫 버전")}`);
  const list = await (await page.request.get(`/api/conversations/${c.id}/artifacts`)).json();
  const { id } = (list as { items: { id: string }[] }).items[0]!;
  await run(`/artifact-update ${id} ${kind === "chart" ? "chart" : "content"}\n${BODY[kind]("둘째 버전")}`);
  return id;
}

type Held = "access" | "settings" | "file" | "revert";
async function answers(page: Page, id: string) {
  /** `versions`: how many there are (undefined: as the server says); `restored`: the newest was restored from it. */
  const s = {
    versions: undefined as number | undefined,
    restored: undefined as number | undefined,
    hidden: [] as number[],
    speech: false,
    links: true,
  };
  await page.route(`**/api/artifacts/${id}`, async (route) => {
    const response = await route.fetch();
    const d = (await response.json()) as { versions: object[]; latestVersion: number; speech?: boolean };
    if (s.versions !== undefined) {
      const { versions, restored, hidden } = s;
      d.versions = Array.from({ length: versions }, (_, i) => ({
        ...d.versions[0],
        version: i + 1,
        ...(restored && i + 1 === versions && { revertedFrom: restored }),
        ...(hidden.includes(i + 1) && { redacted: true }),
      }));
      d.latestVersion = versions;
    }
    await route.fulfill({ response, json: { ...d, ...(s.speech && { speech: true }) } });
  });
  const hold = new Set<Held>();
  const held: Record<Held, Route[]> = { access: [], settings: [], file: [], revert: [] };
  const go = async (what: Held, route: Route) => {
    if (what === "file") {
      const png = route.request().url().endsWith("/png");
      return route.fulfill({ contentType: png ? "image/png" : "application/pdf", body: "-" });
    }
    if (what === "settings" && !s.links) {
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...((await response.json()) as object), enabled: false } });
    }
    // A made-up version is not the server's: access is asked for the first, which is there.
    if (what === "access")
      return route.continue({
        url: route
          .request()
          .url()
          .replace(/version=\d+/, "version=1"),
      });
    return route.continue();
  };
  const watch = (what: Held, url: string) =>
    page.route(url, (route) => (hold.has(what) ? void held[what].push(route) : go(what, route)));
  await watch("access", `**/api/artifacts/${id}/access**`);
  await watch("settings", "**/api/public-links/settings");
  await watch("revert", `**/api/artifacts/${id}/revert`);
  for (const format of ["png", "pdf"]) await watch("file", `**/a/${id}/v/*/${format}`);
  return {
    s,
    hold: (...what: Held[]) => what.forEach((w) => hold.add(w)),
    asked: (what: Held) => expect.poll(() => held[what].length).toBeGreaterThan(0),
    free: async (what: Held) => {
      hold.delete(what);
      for (const route of held[what].splice(0)) await go(what, route);
    },
  };
}
const settingsRead = (page: Page) =>
  page.waitForResponse("**/api/public-links/settings").then((r) => r.finished());

for (const kind of ["html", "markdown"] as const)
  test(`${kind}: the owner's buttons come late and move none that is there (#601 C1, C4)`, async ({
    page,
    baseURL,
  }) => {
    const id = await make(page, baseURL!, kind);
    const a = await answers(page, id);
    for (const speech of [false, true])
      for (const old of [false, true])
        await test.step(`${speech ? "speech" : "no speech"}, ${old ? "an old version" : "the newest"}`, async () => {
          a.s.speech = speech;
          a.hold("access", "settings");
          await page.goto(`/a/${id}${old ? "?v=1" : ""}`);
          await expect(at(page, "pdf")).toBeVisible();
          await a.asked("access");
          // On a phone the revert alone, on the line under them all, goes down with a line more (C1's one exception).
          const except: Id[] = phone() && old ? ["revert"] : [];
          const before = await places(page);
          expect(Object.keys(before).includes("convert")).toBe(speech);
          expect(before).not.toHaveProperty("share");
          await a.free("access");
          await expect(at(page, "share")).toBeVisible();
          await a.asked("settings");
          const owned = await places(page);
          expect(owned).not.toHaveProperty("link");
          expectKept(before, owned, "after the owner is known", except);
          await a.free("settings");
          await expect(at(page, "link")).toBeVisible();
          expectKept(owned, await places(page), "after the public link's setting", except);
        });
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

test("a PNG or PDF being made moves nothing, as it starts and as it ends (#601 C2)", async ({
  page,
  baseURL,
}) => {
  const id = await make(page, baseURL!, "html");
  const a = await answers(page, id);
  await page.goto(`/a/${id}`);
  await expect(at(page, "link")).toBeVisible();
  const before = await places(page);
  // Side by side, as wide (5.4em + 8px) and as far apart (6px) as one line at 1280 in a wide font takes: half a pixel
  // more or less, whatever the font here.
  const { png, pdf } = before;
  expect(Math.abs(pdf!.y - png!.y), "PNG and PDF on one line").toBeLessThan(1);
  for (const { width } of [png!, pdf!]) expect(Math.abs(width - 83.6), `${width}px wide`).toBeLessThan(0.5);
  const gap = pdf!.x - png!.x - png!.width;
  expect(Math.abs(gap - 6), `${gap}px apart`).toBeLessThan(0.5);
  for (const format of ["png", "pdf"] as const) {
    a.hold("file");
    await at(page, format).click();
    await expect(at(page, format)).toHaveText("만드는 중…");
    await a.asked("file");
    expectKept(before, await places(page), `${format} being made`);
    const saved = page.waitForEvent("download");
    await a.free("file");
    await saved;
    await expect(at(page, format)).toHaveText(format.toUpperCase());
    expectKept(before, await places(page), `${format} made`);
  }
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a new version, followed or not, and a revert move nothing (#601 C3)", async ({ page, baseURL }) => {
  const id = await make(page, baseURL!, "html");
  const a = await answers(page, id);
  const come = async (versions: number, restored: number | undefined, shown: number) => {
    const before = await places(page);
    Object.assign(a.s, { versions, restored });
    // Away and back: the page reads the detail again (rounds.ts).
    await page.evaluate(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });
    await expect(at(page, "version").locator("option")).toHaveCount(versions);
    await expect(at(page, "version")).toHaveValue(String(shown));
    const name = `v${versions}${restored ? ` (v${restored} 복원)` : ""} · 최신`;
    await expect(at(page, "version").locator("option").first()).toHaveText(name);
    expectKept(before, await places(page), `${name} came, v${shown} shown`);
  };
  a.s.versions = 1;
  await page.goto(`/a/${id}`);
  await expect(at(page, "link")).toBeVisible();
  await come(10, undefined, 10);
  await come(11, 10, 11);

  // The one on screen is held to, and is no longer the newest: the revert comes.
  Object.assign(a.s, { versions: 1, restored: undefined });
  await page.goto(`/a/${id}?v=1`);
  await expect(at(page, "link")).toBeVisible();
  await expect(at(page, "revert")).toHaveCount(0);
  await come(2, undefined, 1);
  await expect(at(page, "revert")).toBeVisible();

  // The server's own versions and revert.
  a.s.versions = undefined;
  await page.goto(`/a/${id}?v=1`);
  await expect(at(page, "link")).toBeVisible();
  const before = await places(page);
  a.hold("revert");
  await at(page, "revert").click();
  await a.asked("revert");
  await expect(at(page, "revert")).toBeDisabled();
  expectKept(before, await places(page), "being reverted");
  const answer = page.waitForResponse(`**/api/artifacts/${id}/revert`);
  await a.free("revert");
  expect((await answer).status()).toBe(200);
  await expect(page).toHaveURL(new RegExp(`/a/${id}$`));
  await expect(at(page, "version").locator("option").first()).toHaveText("v3 (v1 복원) · 최신");
  await expect(at(page, "revert")).toHaveCount(0);
  expectKept(before, await places(page), "reverted", ["revert"]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/**
 * What everyone sees of a kind, and the most lines on a phone: the newest version's, an old one's has one more.
 * Counted in a wide font (CI's, as letters 0.06em apart): in a narrower one some take a line less.
 */
const SCREENS: Record<
  Kind,
  { all: Id[]; convert: boolean; phone: { on: number; off: number; shared: number } }
> = {
  html: { all: ["full", "download", "png", "pdf"], convert: true, phone: { on: 3, off: 3, shared: 2 } },
  markdown: { all: ["download", "html", "pdf"], convert: true, phone: { on: 3, off: 2, shared: 2 } },
  chart: { all: ["download", "html", "png", "pdf"], convert: true, phone: { on: 3, off: 3, shared: 2 } },
  code: { all: ["download", "pdf"], convert: false, phone: { on: 2, off: 2, shared: 1 } },
};
for (const kind of Object.keys(SCREENS) as Kind[])
  test(`${kind}: who sees which buttons, and on how many lines (#601 C4, C5)`, async ({
    page,
    baseURL,
    browser,
  }) => {
    const id = await make(page, baseURL!, kind);
    const viewer = await newMember(browser, baseURL!, "toolbar");
    const shared = await page.request.post(`/api/artifacts/${id}/shares`, {
      data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
      headers: csrf(baseURL!),
    });
    expect(shared.ok()).toBe(true);
    const ctx = await browser.newContext({
      baseURL: baseURL!,
      viewport: size(),
      serviceWorkers: "block",
      isMobile: phone(),
      hasTouch: phone(),
    });
    const other = await ctx.newPage();
    await signIn(other, baseURL!, viewer);

    const { all, convert, phone: most } = SCREENS[kind];
    for (const who of ["on", "off", "shared"] as const) {
      const p = who === "shared" ? other : page;
      const a = await answers(p, id);
      a.s.links = who !== "off";
      for (const state of ["newest", "old", "newest hidden", "old hidden"])
        await test.step(`${who === "shared" ? "shared with" : `the owner, public links ${who}`}, ${state}`, async () => {
          const [old, hidden] = [state.startsWith("old"), state.endsWith("hidden")];
          Object.assign(a.s, { versions: 2, hidden: hidden ? [old ? 1 : 2] : [] });
          const access = p.waitForResponse(`**/api/artifacts/${id}/access**`);
          // A hidden version asks for no public link.
          const settings = who === "shared" || hidden ? undefined : settingsRead(p);
          await p.goto(`/a/${id}${old ? "?v=1" : ""}`);
          await expect(at(p, "version")).toBeVisible();
          expect((await access).status()).toBe(200);
          await settings;
          const sees: Id[] = ["version", ...(hidden ? [] : all)];
          if (!hidden && old) sees.push("revert");
          if (who !== "shared") sees.push("share", ...(!hidden && convert ? ["convert" as const] : []));
          if (who === "on" && !hidden) sees.push("link");
          await expect.poll(async () => Object.keys(await places(p)).sort()).toEqual(sees.sort());
          const limit = hidden ? 1 : (phone() ? most[who] : 1) + (old ? 1 : 0);
          expect(lines(await places(p))).toBeLessThanOrEqual(limit);
        });
      await p.unrouteAll({ behavior: "ignoreErrors" });
    }
    await ctx.close();
  });

/** What only the owner has (#646): the two buttons, and the window each opens. */
const OWNERS = [
  ["share-open", "share-dialog"],
  ["public-link-open", "public-link-dialog"],
] as const;
const bothButtons = async (page: Page, n: 0 | 1) => {
  for (const [button] of OWNERS) await expect(page.getByTestId(button)).toHaveCount(n);
};
/** From here on: which of them, or of the way back, were taken out of the page, even for a moment. */
async function watchGone(page: Page) {
  await page.evaluate(
    (ids) => {
      const gone: string[] = [];
      Object.assign(window, { gone });
      new MutationObserver((changes) => {
        for (const node of changes.flatMap((c) => [...c.removedNodes]))
          if (node instanceof Element)
            for (const id of ids) {
              const it = `[data-testid="${id}"]`;
              if (node.matches(it) || node.querySelector(it)) gone.push(id);
            }
      }).observe(document.body, { childList: true, subtree: true });
    },
    [...OWNERS.flat(), "artifact-back"],
  );
  return () => page.evaluate(() => (window as unknown as { gone: string[] }).gone);
}

for (const [button, dialog] of OWNERS) {
  test(`${button}: there only while said to be theirs; its window closes with it and does not come back by itself (#646 C3)`, async ({
    page,
    baseURL,
  }) => {
    const h = await openDocument(page, baseURL!);
    await bothButtons(page, 1);
    let mine = true;
    await page.route(`**/api/artifacts/${h.id}`, async (r) => {
      const d = (await (await r.fetch()).json()) as object;
      await r.fulfill({ json: { ...d, mine: mine || undefined } });
    });
    await page.getByTestId(button).click();
    await expect(page.getByTestId(dialog)).toBeVisible();
    mine = false;
    await comeBack(page);
    await expect(page.getByTestId(dialog)).toHaveCount(0);
    await bothButtons(page, 0);
    mine = true;
    await comeBack(page);
    await bothButtons(page, 1);
    await expect(page.getByTestId(dialog)).toHaveCount(0);
    await h.here();
    expect(h.writes).toEqual([]);
  });

  test(`${button}: it and its window stay while the document is read again and as a new version comes, and go with a failed read (#646 C2)`, async ({
    page,
    baseURL,
  }) => {
    const h = await openDocument(page, baseURL!);
    await bothButtons(page, 1);
    await page.getByTestId(button).click();
    await expect(page.getByTestId(dialog)).toBeVisible();
    const gone = await watchGone(page);
    h.s.holding = true;
    await comeBack(page);
    await expect.poll(() => h.held.length).toBeGreaterThan(0);
    await bothButtons(page, 1);
    await expect(page.getByTestId(dialog)).toBeVisible();
    await h.update(2);
    await h.release();
    await expect(page.getByTestId("artifact-version")).toHaveValue("2");
    await expect(page.getByTestId("artifact-title")).toContainText(TITLE); // the read is confirmed
    await bothButtons(page, 1);
    await expect(page.getByTestId(dialog)).toBeVisible();
    expect(await gone()).toEqual([]);

    h.s.status = 500;
    await comeBack(page);
    await expect(page.getByText("불러오지 못했어요.")).toBeVisible();
    await expect(page.getByTestId(dialog)).toHaveCount(0);
    await bothButtons(page, 0);
    await h.here();
    expect(h.writes).toEqual([]);
  });
}

test("the owner's buttons stay all through a revert (#646 C2)", async ({ page, baseURL }) => {
  const h = await openDocument(page, baseURL!);
  await h.update(2);
  await comeBack(page);
  await expect(page.getByTestId("artifact-version")).toHaveValue("2");
  await page.getByTestId("artifact-version").selectOption("1");
  await expect(page.getByTestId("artifact-revert")).toBeVisible();
  await bothButtons(page, 1);
  const gone = await watchGone(page);
  h.s.holding = true;
  await page.getByTestId("artifact-revert").click();
  await expect(page.getByTestId("artifact-version")).toHaveValue("3");
  await expect.poll(() => h.held.length).toBeGreaterThan(0);
  await bothButtons(page, 1);
  await h.release();
  await expect(page.getByTestId("artifact-title")).toContainText(TITLE);
  await bothButtons(page, 1);
  expect(await gone()).toEqual([]);
});
