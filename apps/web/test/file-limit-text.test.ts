import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FILE_LIMITS } from "@agentlee/shared";
import { ApiError, errorText, TOO_MANY_FILES_TEXT } from "../src/api.js";
import { AttachButton, precheck } from "../src/chat/Attachments.js";

/** Both notes of #340: files the agent made take places too, and what to do when they are all taken. */
function saysBoth(text: string) {
  expect(text).toContain(`${FILE_LIMITS.perConversation}개`);
  expect(text).toContain("에이전트가 만든 파일");
  expect(text).toContain("새 대화에서 이어서");
}

/** A tag's attribute as the browser reads it (the markup escapes quotes and ampersands only). */
const attribute = (html: string, name: string) =>
  new RegExp(`${name}="([^"]*)"`)
    .exec(html)?.[1]
    ?.replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");

describe("C7 · the conversation's file limit says the same in all three places (#340)", () => {
  it("before an upload: the composer's check of a full conversation", () => {
    const full = precheck(new File(["x"], "메모.txt"), FILE_LIMITS.perConversation);
    expect(full).toBe(TOO_MANY_FILES_TEXT);
    saysBoth(full!);
    // One place left: no refusal.
    expect(precheck(new File(["x"], "메모.txt"), FILE_LIMITS.perConversation - 1)).toBeUndefined();
  });

  it("the server's refusal (409 too_many_files)", () => {
    const text = errorText(new ApiError(409, "too_many_files"));
    expect(text).toBe(TOO_MANY_FILES_TEXT);
    saysBoth(text);
  });

  it("the 📎 button's title (its name for assistive technology stays 파일 첨부)", () => {
    const html = renderToStaticMarkup(createElement(AttachButton, { onPick: () => {} }));
    const title = attribute(html, "title");
    expect(title).toBeDefined();
    expect(title).toContain("파일당 50MB");
    saysBoth(title!);
    expect(attribute(html, "aria-label")).toBe("파일 첨부");
  });
});
