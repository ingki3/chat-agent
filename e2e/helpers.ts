import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { PRODUCTION_SETTINGS } from "../apps/server/test/setup/production-settings.js";

export const ADMIN = {
  email: PRODUCTION_SETTINGS.ADMIN_EMAIL,
  password: "e2e-admin-password",
  name: "관리자",
};
export const MOM = { email: "mom@example.com", password: "e2e-mom-password", name: "엄마" };
export const SON = { email: "son@example.com", password: "e2e-son-password", name: "아들" };

export const csrf = (baseURL: string) => ({ origin: baseURL, "x-agent-lee": "1" });

export async function newConversation(request: APIRequestContext, baseURL: string, title: string) {
  const r = await request.post("/api/conversations", { data: { title }, headers: csrf(baseURL) });
  return (await r.json()) as { id: string; title: string };
}

/** An artifact made by a reply, in a new conversation called `from`: in its maker's list. */
export async function newArtifact(
  request: APIRequestContext,
  baseURL: string,
  title: string,
  from = "만든 대화",
) {
  const conv = await newConversation(request, baseURL, from);
  const sent = await request.post(`/api/conversations/${conv.id}/messages`, {
    data: { text: `/artifact markdown ${title}\n# 본문` },
    headers: csrf(baseURL),
  });
  expect(sent.status()).toBe(201);
  const made = async () =>
    (
      (await (await request.get("/api/artifacts")).json()) as {
        items: { title: string; conversationId: string }[];
      }
    ).items;
  await expect
    .poll(async () => (await made()).some((a) => a.conversationId === conv.id && a.title === title))
    .toBe(true);
  return conv;
}

/** Saved sessions (written by first-run.setup.ts) — tests reuse them instead of logging in again and again. */
export const AUTH_DIR = path.join(".e2e", "auth");
export const authFile = (who: { email: string }) => path.join(AUTH_DIR, `${who.email}.json`);

/** Puts a saved session of `who` into this page's browser context. */
export async function useAccount(page: Page, who: { email: string }) {
  const state = JSON.parse(fs.readFileSync(authFile(who), "utf8")) as {
    cookies: Parameters<ReturnType<Page["context"]>["addCookies"]>[0];
  };
  await page.context().addCookies(state.cookies);
}

/** A fresh family account made by the admin (its own permissions and defaults, so parallel runs never collide). */
export async function newMember(browser: Browser, baseURL: string, label: string, youth = false) {
  const ctx = await browser.newContext({ baseURL });
  const adminPage = await ctx.newPage();
  await useAccount(adminPage, ADMIN);
  const email = `${label}-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`;
  // Unique and of a fixed length (#103): a 4-digit random suffix collided between the parallel projects (two
  // "narrow-viewer3767" in one picker), and a shorter number was a prefix of a longer one for a non-exact label match.
  const name = `${label}-${crypto.randomBytes(4).toString("hex")}`;
  const created = await adminPage.request.post("/api/admin/users", {
    data: { name, email, youth },
    headers: csrf(baseURL),
  });
  expect(created.status()).toBe(201);
  const { user, temporaryPassword } = (await created.json()) as {
    user: { id: string };
    temporaryPassword: string;
  };
  await ctx.close();
  return { id: user.id, name, email, temporaryPassword };
}

export async function signIn(page: Page, baseURL: string, who: { email: string; temporaryPassword: string }) {
  await page.request.post("/api/auth/login", {
    data: { email: who.email, password: who.temporaryPassword },
    headers: csrf(baseURL),
  });
  await page.request.post("/api/auth/password", {
    data: { currentPassword: who.temporaryPassword, newPassword: "admin-e2e-password-1" },
    headers: csrf(baseURL),
  });
}

/**
 * Signs `page` in as a fresh account of its own: for a test that opens a conversation from the sidebar, which shows the
 * ten most recent only (#712) — in an account several tests share, the others' new ones push it off.
 */
export async function ownAccount(page: Page, baseURL: string, label: string) {
  const me = await newMember(page.context().browser()!, baseURL, label);
  await signIn(page, baseURL, me);
  return me;
}

/**
 * Unfolds an answer's source list (#150: folded behind its summary by default — only unverified rows show; #400:
 * the data sources fold with it). A list with nothing to fold (citations alone, every one failed) has no toggle
 * and is left as it is.
 */
export async function openSources(reply: Locator) {
  const toggle = reply.getByTestId("citation-toggle");
  if ((await toggle.count()) && (await toggle.getAttribute("aria-expanded")) === "false") {
    // By keyboard: a mouse click leaves a mouse pointer on the page, which mixes with a later tap on mobile.
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
  }
}

/** The `data-status` of each source row of an answer, unfolded first. */
export async function sourceStatuses(reply: Locator) {
  await openSources(reply);
  return reply
    .getByTestId("citation-source")
    .evaluateAll((rows) => rows.map((r) => r.getAttribute("data-status")));
}

/** Whether the page shows an artifact page (`/a/:id`, #172). */
const onArtifactPage = (page: Page) => /^\/a\/[^/]+$/.test(new URL(page.url()).pathname);

/**
 * Sends a message from the composer. A reply that makes an artifact moves the page to the artifact page by itself
 * (#172) — possibly before the emptied composer is seen — so either counts as sent.
 */
export async function sendMessage(page: Page, text: string) {
  const box = page.getByLabel("메시지 입력");
  await box.fill(text);
  // Right after the previous reply's `done` the composer may still be busy: the Enter is queued and sent once the
  // run is read as ended (#141), so the box empties either way.
  await box.press("Enter");
  await expect
    .poll(
      async () => onArtifactPage(page) || (await box.inputValue({ timeout: 500 }).catch(() => null)) === "",
    )
    .toBe(true);
}

/** On the artifact page a reply moved to (#172): back to the conversation with its "대화로 돌아가기" link. */
export async function backToChat(page: Page) {
  await expect(page).toHaveURL(/\/a\/[^/?]+(\?v=\d+)?$/);
  await page.getByTestId("artifact-back").click();
  await expect(page).toHaveURL(/\/c\/[^/?]+$/);
}
