import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FILE_KINDS, FILE_LIMITS } from "@agentlee/shared";
import {
  ApiError,
  errorText,
  FILE_SIZE_LIMITS,
  FILE_TOO_LARGE_TEXT,
  TOO_MANY_FILES_TEXT,
  UNSUPPORTED_TYPE_TEXT,
} from "../src/api.js";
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
    // The limits by kind (#376 C2(d)).
    expect(title).toContain("(음성·영상 500MB, 그 밖 50MB)");
    saysBoth(title!);
    expect(attribute(html, "aria-label")).toBe("파일 첨부");
  });
});

describe("C14 · the formats said the same in both places (#361) — zip among them (#372 C12)", () => {
  it("the composer's check and the server's refusal are one text", () => {
    expect(UNSUPPORTED_TYPE_TEXT).toBe(
      "지원하지 않는 형식이에요. PDF·한글·Word·Excel·CSV·PowerPoint·텍스트·PNG·JPG·WebP·음성(M4A·AAC·MP3·WAV)·영상(MP4·MOV)·zip만 올릴 수 있어요.",
    );
    expect(precheck(new File(["<svg/>"], "그림.svg"), 0)).toBe(UNSUPPORTED_TYPE_TEXT);
    expect(precheck(new File(["x"], "묶음.7z"), 0)).toBe(UNSUPPORTED_TYPE_TEXT);
    expect(errorText(new ApiError(415, "file_type_unsupported"))).toBe(UNSUPPORTED_TYPE_TEXT);
    // A zip is taken (the server unpacks it): one place, like a file, until its files are known.
    expect(precheck(new File(["x"], "묶음.ZIP"), 0)).toBeUndefined();
    expect(precheck(new File(["x"], "묶음.zip"), FILE_LIMITS.perConversation)).toBe(TOO_MANY_FILES_TEXT);
  });

  it("the 📎 picker offers zip, and .aac (#702)", () => {
    expect(FILE_ACCEPT.split(",")).toContain(".zip");
    const html = renderToStaticMarkup(createElement(AttachButton, { onPick: () => {} }));
    expect(attribute(html, "accept")?.split(",")).toEqual(expect.arrayContaining([".zip", ".m4a", ".aac"]));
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
      aac: "AAC",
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

describe("#376 C2(d) · the size limits by kind said the same in all three places", () => {
  /** A file of `size` bytes as the browser reports it (nothing that big is made). */
  const sized = (name: string, size: number) => {
    const f = new File(["x"], name);
    Object.defineProperty(f, "size", { value: size });
    return f;
  };

  it("the 📎 button, the server's refusal: audio and video 500MB, every other file 50MB", () => {
    expect(FILE_SIZE_LIMITS).toBe("음성·영상 500MB, 그 밖 50MB");
    const html = renderToStaticMarkup(createElement(AttachButton, { onPick: () => {} }));
    expect(attribute(html, "title")).toContain(FILE_SIZE_LIMITS);
    expect(FILE_TOO_LARGE_TEXT).toBe(
      "파일이 너무 커요. 음성·영상은 500MB, 그 밖의 파일은 50MB까지 올릴 수 있어요.",
    );
    expect(errorText(new ApiError(413, "file_too_large", { error: "file_too_large" }))).toBe(
      FILE_TOO_LARGE_TEXT,
    );
  });

  it("before an upload, by kind: audio and video up to 500MB (MOV and capitals too); documents, images and zip 50MB", () => {
    const over500 = "500MB를 넘어서 올릴 수 없어요.";
    const over50 = "50MB를 넘어서 올릴 수 없어요.";
    for (const name of ["녹음.m4a", "녹음.aac", "노래.MP3", "회의.wav", "영상.mp4", "영상.MOV"]) {
      expect(precheck(sized(name, FILE_LIMITS.bigBytes), 0), name).toBeUndefined();
      expect(precheck(sized(name, FILE_LIMITS.bytes + 1), 0), name).toBeUndefined();
      expect(precheck(sized(name, FILE_LIMITS.bigBytes + 1), 0), name).toBe(over500);
    }
    for (const name of ["문서.pdf", "그림.png", "표.xlsx", "메모.txt", "묶음.zip"]) {
      expect(precheck(sized(name, FILE_LIMITS.bytes), 0), name).toBeUndefined();
      expect(precheck(sized(name, FILE_LIMITS.bytes + 1), 0), name).toBe(over50);
    }
  });
});
