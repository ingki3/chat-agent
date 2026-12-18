import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FILE_KINDS, FILE_LIMITS } from "@agentlee/shared";
import { ApiError, errorText, TOO_MANY_FILES_TEXT, UNSUPPORTED_TYPE_TEXT } from "../src/api.js";
import { FILE_ACCEPT } from "@agentlee/shared";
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

describe("C14 · the formats said the same in both places (#361) — zip among them (#372 C12)", () => {
  it("the composer's check and the server's refusal are one text", () => {
    expect(UNSUPPORTED_TYPE_TEXT).toBe(
      "지원하지 않는 형식이에요. PDF·한글·Word·Excel·CSV·PowerPoint·텍스트·PNG·JPG·WebP·음성(M4A·MP3·WAV)·영상(MP4·MOV)·zip만 올릴 수 있어요.",
    );
    expect(precheck(new File(["<svg/>"], "그림.svg"), 0)).toBe(UNSUPPORTED_TYPE_TEXT);
    expect(precheck(new File(["x"], "묶음.7z"), 0)).toBe(UNSUPPORTED_TYPE_TEXT);
    expect(errorText(new ApiError(415, "file_type_unsupported"))).toBe(UNSUPPORTED_TYPE_TEXT);
    // A zip is taken (the server unpacks it): one place, like a file, until its files are known.
    expect(precheck(new File(["x"], "묶음.ZIP"), 0)).toBeUndefined();
    expect(precheck(new File(["x"], "묶음.zip"), FILE_LIMITS.perConversation)).toBe(TOO_MANY_FILES_TEXT);
  });

  it("the 📎 picker offers zip", () => {
    expect(FILE_ACCEPT.split(",")).toContain(".zip");
    const html = renderToStaticMarkup(createElement(AttachButton, { onPick: () => {} }));
    expect(attribute(html, "accept")?.split(",")).toContain(".zip");
  });

  it("every kind the app takes is named — by a representative name where several share one — and zip too", () => {
    // Representative names: 한글 = HWP·HWPX, 텍스트 = TXT·MD (the video kind's MOV is in the text too). A kind added to
    // FILE_KINDS without a name here fails to compile (the record needs every key) and fails the key check below.
    const named: Record<keyof typeof FILE_KINDS, string> = {
      pdf: "PDF",
      hwp: "한글",
      hwpx: "한글",
      docx: "Word",
      xlsx: "Excel",
      pptx: "PowerPoint",
      csv: "CSV",
      txt: "텍스트",
      md: "텍스트",
      png: "PNG",
      jpg: "JPG",
      webp: "WebP",
      m4a: "M4A",
      mp3: "MP3",
      wav: "WAV",
      mp4: "MP4",
    };
    expect(Object.keys(named).sort()).toEqual(Object.keys(FILE_KINDS).sort());
    for (const [kind, name] of Object.entries(named)) expect(UNSUPPORTED_TYPE_TEXT, kind).toContain(name);
    expect(FILE_KINDS.mp4.exts).toContain("mov");
    expect(UNSUPPORTED_TYPE_TEXT).toContain("MOV");
    expect(UNSUPPORTED_TYPE_TEXT).toContain("·zip만");
  });
});
