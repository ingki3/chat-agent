import crypto from "node:crypto";
import { expect, type Page, type Route } from "@playwright/test";
import { SON, csrf, newConversation, sendMessage, useAccount } from "./helpers.js";

/** The window that picks a deck's style (#591 ②), for deck-style-dialog.spec.ts and deck-style-scrollbar.spec.ts. */
export const composer = (page: Page) => page.getByLabel("메시지 입력");
export const menu = (page: Page) => page.getByTestId("artifact-convert");
export const dialog = (page: Page) => page.getByTestId("deck-styles");
export const put = (page: Page) => page.getByTestId("deck-style-put");
/** Named by its style's name, then the description. */
export const radio = (
  page: Page,
  name: "기본형" | "결론 먼저 보고서형" | "주장과 그림 하나형" | "큰 글자 한마디형",
) => dialog(page).getByRole("radio", { name });
export const slidesRequest = (id: string, v: number, style: string) =>
  `아티팩트 /a/${id}?v=${v} (버전 ${v})을 화면에서 넘겨 보는 HTML 발표 자료로 만들어 줘. 10장 안팎으로. 스타일: ${style}.\n추가 지시: `;

/** Away and back: the document is read again. */
export const comeBack = (page: Page) =>
  page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });

export const TITLE = "합성 보고서 살구나무";
export const BODY = "지어낸 내용 느티나무";

/** A document's page. `s.holding` keeps the next reads of its detail until `release()`, `s.status` fails them. */
export async function openDocument(page: Page, baseURL: string) {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL, `스타일 ${crypto.randomBytes(4).toString("hex")}`);
  await page.goto(`/c/${c.id}`);
  await sendMessage(page, `/artifact markdown ${TITLE}\n# ${TITLE}\n\n${BODY}`);
  await expect(page).toHaveURL(/\/a\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/").pop()!;
  const idle = () =>
    expect
      .poll(async () => (await page.request.get(`/api/conversations/${c.id}/active-run`)).json())
      .toEqual({ run: null });
  await idle();
  /** A newer version, made where this page does not hear of it. */
  const update = async (n: number) => {
    const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
      data: { text: `/artifact-update ${id} content\n# 버전 ${n}` },
      headers: csrf(baseURL),
    });
    expect(r.status(), await r.text()).toBe(201);
    await idle();
  };
  const s = { holding: false, status: 0 };
  const held: Route[] = [];
  const answer = (r: Route) =>
    s.status ? r.fulfill({ status: s.status, json: { error: "synthetic" } }) : r.continue();
  await page.route(`**/api/artifacts/${id}`, (r) => (s.holding ? void held.push(r) : answer(r)));
  /** What the page asked for from here on: every write, and everything from another place. */
  const writes: string[] = [];
  const outside: string[] = [];
  const errors: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (r.method() !== "GET") writes.push(`${r.method()} ${u.pathname}`);
    if (!["data:", "blob:"].includes(u.protocol) && u.origin !== new URL(baseURL).origin)
      outside.push(u.host);
  });
  page.on("console", (m) => {
    // Playwright's own recorder (the trace) puts a script into every frame: a sample's runs none.
    if (m.type() === "error" && !m.text().includes("about:srcdoc")) errors.push(m.text());
  });
  await page.goto(`/a/${id}`);
  await expect(menu(page)).toBeVisible();
  return {
    c,
    id,
    s,
    held,
    writes,
    outside,
    errors,
    update,
    release: async () => {
      s.holding = false;
      for (const r of held.splice(0)) await answer(r);
    },
    /** The document's page, nothing gone from it. */
    here: () => expect(page).toHaveURL(new RegExp(`/a/${id}$`)),
  };
}

/** "다른 형식으로" → "발표 자료": the window, with `styles` in it. */
export async function openDialog(page: Page, styles = 4) {
  if ((await menu(page).getAttribute("aria-expanded")) === "false") await menu(page).click();
  await page.getByTestId("artifact-slides").click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByRole("radio")).toHaveCount(styles);
}

type Styles = { styles: { id: string; name: string; description: string }[]; broken: string[] };
export const realStyles = async (page: Page) =>
  (await (await page.request.get("/api/deck-styles")).json()) as Styles;

/** The list with the longest name and description a style's file may give, nothing to break them at. */
export async function longest(page: Page) {
  const real = await realStyles(page);
  const styles = real.styles.map((s) => ({ ...s, name: "W".repeat(20), description: "W".repeat(80) }));
  await page.route("**/api/deck-styles", (r) => r.fulfill({ json: { styles, broken: [] } }));
}

/** What does not fit in the window: something wider than its place, out of its card, or a sample not whole. */
export const misfits = (page: Page) =>
  page.evaluate(() => {
    const d = document.querySelector("dialog[open]")!;
    const bad: string[] = [];
    const box = d.getBoundingClientRect();
    if (document.documentElement.scrollWidth > innerWidth) bad.push("the page");
    if (box.left < 0 || box.right > innerWidth) bad.push("the window");
    const parts = ".share-body, .deck-cards, .deck-cards label, .row, strong, label > .muted";
    for (const e of [d, ...d.querySelectorAll(parts)])
      if (getComputedStyle(e).display !== "inline" && e.scrollWidth > e.clientWidth)
        bad.push(`${e.className || e.tagName} ${e.scrollWidth}>${e.clientWidth}`);
    for (const card of d.querySelectorAll(".deck-cards label")) {
      const inner = card.getBoundingClientRect().right - parseFloat(getComputedStyle(card).paddingRight);
      for (const e of card.querySelectorAll("strong, .muted, .deck-shot, iframe"))
        if (e.getBoundingClientRect().right > inner + 0.5) bad.push(`${e.className || e.tagName} of a card`);
    }
    for (const f of d.querySelectorAll("iframe")) {
      const [a, b] = [f.getBoundingClientRect(), f.parentElement!.getBoundingClientRect()];
      if (a.width < 200 || a.right > b.right + 0.5 || a.bottom > b.bottom + 0.5) bad.push("a sample cut");
    }
    return bad;
  });
