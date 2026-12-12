import crypto from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";

/**
 * 답변 안 출처 이미지 (#307): the FakeRuntime's `image` scenario reads a fixture page with a representative picture, adds
 * it with `web_image_attach` — the server fetches it (in-process fixture: no network), checks it, re-encodes it (the
 * e2e server's scripted decoder) and stores it — and places it with `[그림 1]`. The browser loads only the server's
 * copy (`/api/files/<id>/content?inline=1`, same origin): no request leaves the app's origin while the answer is shown.
 * #328: a plain question with no picture word and no command gets the picture (`IMAGE_QUESTION`, fake-citations.ts).
 */

const PAGE_URL = "https://fixture.agentlee.test/travel/seongsan.html";
/** fake-citations.ts `IMAGE_QUESTION`: no picture word (사진·이미지·그림·짤, image·picture·photo·pic), no command. */
const QUESTION = "성산일출봉은 어떻게 생겼어?";

/** Every request of the page that leaves its origin (http/https only), and every image request. */
function watch(page: Page, baseURL: string) {
  const origin = new URL(baseURL).origin;
  const outside: string[] = [];
  const images: string[] = [];
  page.on("request", (r) => {
    const u = r.url();
    if (!/^https?:/.test(u)) return;
    if (new URL(u).origin !== origin) outside.push(u);
    if (r.resourceType() === "image") images.push(u);
  });
  return { outside, images, origin };
}

async function sayAndWait(request: APIRequestContext, baseURL: string, conversationId: string, text: string) {
  const r = await request.post(`/api/conversations/${conversationId}/messages`, {
    data: { text },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  const { run } = (await r.json()) as { run: { id: string } };
  await expect
    .poll(
      async () => ((await (await request.get(`/api/runs/${run.id}`)).json()) as { endedAt: unknown }).endedAt,
      {
        timeout: 20_000,
      },
    )
    .not.toBeNull();
}

test("a question with no picture word: the answer shows its web picture from the server's own copy, with caption and source; nothing external is requested", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "webimg-owner");
  await signIn(page, baseURL!, owner);
  const w = watch(page, baseURL!);
  const conv = await newConversation(page.request, baseURL!, `성산 ${crypto.randomUUID().slice(0, 6)}`);
  expect(QUESTION).not.toMatch(/사진|이미지|그림|짤|image|picture|photo|pic|^\//i);
  await sayAndWait(page.request, baseURL!, conv.id, QUESTION);
  await page.goto(`/c/${conv.id}`);
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  const figure = reply.getByTestId("web-figure");
  await expect(figure).toHaveCount(1);
  await figure.scrollIntoViewIfNeeded();
  const img = figure.getByTestId("web-figure-image");
  await expect(img).toBeVisible();
  // The stored copy, same origin — and really loaded.
  const src = await img.getAttribute("src");
  expect(src).toMatch(/^\/api\/files\/[0-9a-f-]{36}\/content\?inline=1$/);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(320);
  expect(w.images.some((u) => u === `${w.origin}${src}`)).toBe(true);
  // The caption as text, the source page as a link (its domain shown).
  await expect(figure).toContainText("그림 1");
  await expect(figure).toContainText("성산일출봉 전경");
  await expect(figure.getByTestId("web-figure-source")).toHaveAttribute("href", PAGE_URL);
  await expect(figure.getByTestId("web-figure-source")).toHaveText("fixture.agentlee.test");
  // The answer's text (not the tool details): the marker itself is not shown, the picture stands in its place —
  // between the paragraph before and the one after.
  const body = reply.locator(".md").filter({ has: page.getByTestId("web-figure") });
  await expect(body).not.toContainText("[그림 1]");
  const text = await body.innerText();
  expect(text.indexOf("오름이에요")).toBeLessThan(text.indexOf("성산일출봉 전경"));
  expect(text.indexOf("성산일출봉 전경")).toBeLessThan(text.indexOf("사진처럼"));
  // Not drawn a second time under the answer.
  await expect(reply.getByTestId("file-ref-image")).toHaveCount(0);
  // Zero requests outside the app's origin, image or other.
  expect(w.outside).toEqual([]);
  expect(w.images.every((u) => u.startsWith(`${w.origin}/`))).toBe(true);
});

test("a youth viewer of a shared answer sees the caption and the source link, never the picture", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "webimg-share-owner");
  const youth = await newMember(browser, baseURL!, "webimg-youth", true);
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `그림 공유 ${crypto.randomUUID().slice(0, 6)}`);
  await sayAndWait(page.request, baseURL!, conv.id, "/cite image 사진 보여줘");
  const r = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [youth.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  const shareId = ((await r.json()) as { id: string }).id;
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, youth);
  const w = watch(vpage, baseURL!);
  await vpage.goto(`/shared/${shareId}`);
  const figure = vpage.getByTestId("shared-view").getByTestId("web-figure");
  await expect(figure).toHaveCount(1, { timeout: 15_000 });
  await expect(figure.getByTestId("web-figure-withheld")).toBeVisible();
  await expect(figure.getByTestId("web-figure-image")).toHaveCount(0);
  await expect(figure.getByTestId("web-figure-source")).toHaveAttribute("href", PAGE_URL);
  // Placed where its marker stands (the marker itself is not shown).
  await expect(vpage.locator(".md").filter({ has: vpage.getByTestId("web-figure") })).not.toContainText(
    "[그림 1]",
  );
  expect(w.images.filter((u) => u.includes("/api/files/"))).toEqual([]);
  expect(w.outside).toEqual([]);
  await ctx.close();
});
