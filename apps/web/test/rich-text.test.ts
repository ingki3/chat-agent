import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * #358: the Markdown renderer's chunk is asked for once per page and shared — by the chat screen before its first
 * display (`loadRenderer`), by any text drawn — and once it is here, text drawn from then on is drawn by it at once:
 * no plain text first, so nothing is replaced under the reader a moment later. A chunk that cannot come settles the
 * wait all the same; it is asked for again only by 다시 시도 (the next try).
 */

/** RichText with a module state of its own (nothing loaded yet). */
const fresh = async () => {
  vi.resetModules();
  return import("../src/chat/RichText.js");
};

afterEach(() => {
  vi.doUnmock("../src/chat/Markdown.js");
});

describe("the renderer chunk (#358)", () => {
  it("before it is here, the text shows as plain text; once it is, text is drawn by it at once", async () => {
    const { RichText, loadRenderer, rendererLoaded } = await fresh();
    expect(rendererLoaded()).toBe(false);
    const before = renderToStaticMarkup(createElement(RichText, { text: "**굵게** 글" }));
    expect(before).toContain('class="md plain"');
    expect(before).toContain("**굵게** 글");
    await loadRenderer();
    expect(rendererLoaded()).toBe(true);
    const after = renderToStaticMarkup(createElement(RichText, { text: "**굵게** 글" }));
    expect(after).not.toContain("md plain");
    expect(after).toContain('<div class="md">');
    expect(after).toContain("<strong>굵게</strong>");
  });

  it("every wait is the same one: they settle together", async () => {
    const { loadRenderer, rendererLoaded } = await fresh();
    const a = loadRenderer();
    const b = loadRenderer();
    await Promise.all([a, b]);
    expect(rendererLoaded()).toBe(true);
    // Already here: settled at once, still here.
    await loadRenderer();
    expect(rendererLoaded()).toBe(true);
  });

  it("a chunk that cannot come settles the wait and loads nothing; only 다시 시도 asks for it again", async () => {
    let asked = 0;
    vi.doMock("../src/chat/Markdown.js", () => {
      asked++;
      throw new Error("chunk failed (synthetic)");
    });
    const { loadRenderer, rendererLoaded, retryRenderer } = await fresh();
    await expect(loadRenderer()).resolves.toBeUndefined();
    expect(rendererLoaded()).toBe(false);
    // Whoever waits next has the same try: settled at once, nothing asked again.
    await expect(loadRenderer()).resolves.toBeUndefined();
    expect(asked).toBe(1);
    vi.doUnmock("../src/chat/Markdown.js");
    retryRenderer();
    await loadRenderer();
    expect(rendererLoaded()).toBe(true);
  });
});
