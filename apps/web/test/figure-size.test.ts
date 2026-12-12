import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyFigureSize,
  getFigureSize,
  parseFigureSize,
  resetFigureSize,
  setFigureSize,
} from "../src/figure-size.js";
import { SettingsPage } from "../src/pages/SettingsPage.js";

/**
 * 답변 그림 최대 크기 (#332, 설정 → 화면): this browser's limits for an answer's pictures — whole numbers within
 * 200–1,600 px, 560 × 480 by default, each side falling back on its own; applied as the page root's CSS variables.
 */

const KEY = "agentlee.figureSize";

/** A browser's storage (or one that throws, as in a private window) and page root, as figure-size.ts uses them. */
function browser(stored?: string, throws = false) {
  const store = new Map<string, string>(stored === undefined ? [] : [[KEY, stored]]);
  const vars = new Map<string, string>();
  const blocked = () => {
    throw new Error("blocked");
  };
  vi.stubGlobal(
    "localStorage",
    throws
      ? { getItem: blocked, setItem: blocked, removeItem: blocked }
      : {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => void store.set(k, v),
          removeItem: (k: string) => void store.delete(k),
        },
  );
  vi.stubGlobal("document", {
    documentElement: { style: { setProperty: (k: string, v: string) => void vars.set(k, v) } },
  });
  return { store, vars: () => Object.fromEntries(vars) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const DEFAULTS = { width: 560, height: 480 };

describe("the stored limits (#332)", () => {
  it("nothing stored, not JSON, not an object, or no storage at all: 560 × 480", () => {
    for (const v of [undefined, "{", "null", "[]", '"560"', "42"]) {
      browser(v);
      expect(getFigureSize(), String(v)).toEqual(DEFAULTS);
    }
    browser(undefined, true);
    expect(getFigureSize()).toEqual(DEFAULTS);
  });

  it("each side on its own: one broken or out of range falls back, the other is kept", () => {
    const cases: [string, { width: number; height: number }][] = [
      ['{"width":400,"height":300}', { width: 400, height: 300 }],
      ['{"width":200,"height":1600}', { width: 200, height: 1600 }],
      ['{"width":800,"height":5000}', { width: 800, height: 480 }],
      ['{"width":199,"height":300}', { width: 560, height: 300 }],
      ['{"width":1601,"height":1600}', { width: 560, height: 1600 }],
      ['{"width":560.5,"height":200}', { width: 560, height: 200 }],
      ['{"width":"300","height":null}', DEFAULTS],
      ['{"height":250}', { width: 560, height: 250 }],
    ];
    for (const [stored, size] of cases) {
      browser(stored);
      expect(getFigureSize(), stored).toEqual(size);
    }
  });

  it("the fields: both whole numbers within 200–1,600, in digits only", () => {
    expect(parseFigureSize("400", "300")).toEqual({ width: 400, height: 300 });
    expect(parseFigureSize("200", "1600")).toEqual({ width: 200, height: 1600 });
    const refused: [string, string][] = [
      ["199", "300"],
      ["400", "1601"],
      ["560.5", "300"],
      ["", "300"],
      ["400", ""],
      ["-300", "300"],
      ["1e3", "300"],
      ["+400", "300"],
      [" 400", "300"],
      ["４００", "300"],
      ["10000", "300"],
    ];
    for (const [w, h] of refused) expect(parseFigureSize(w, h), `${w} · ${h}`).toBeUndefined();
  });

  it("applying keeps them in this browser and sets the page root, width and height each in its place; 기본값으로 removes them", () => {
    const b = browser();
    expect(setFigureSize({ width: 400, height: 300 })).toBe(true);
    expect(JSON.parse(b.store.get(KEY)!)).toEqual({ width: 400, height: 300 });
    expect(b.vars()).toEqual({ "--figure-max-width": "400px", "--figure-max-height": "300px" });
    expect(getFigureSize()).toEqual({ width: 400, height: 300 });
    // Out of range: nothing kept, nothing applied.
    expect(setFigureSize({ width: 199, height: 300 })).toBe(false);
    expect(setFigureSize({ width: 400, height: 300.5 })).toBe(false);
    expect(JSON.parse(b.store.get(KEY)!)).toEqual({ width: 400, height: 300 });
    expect(b.vars()).toEqual({ "--figure-max-width": "400px", "--figure-max-height": "300px" });
    resetFigureSize();
    expect(b.store.has(KEY)).toBe(false);
    expect(b.vars()).toEqual({ "--figure-max-width": "560px", "--figure-max-height": "480px" });
  });

  it("at start: the stored limits, else the defaults, are put on the page root; without storage still applied", () => {
    const b = browser('{"width":200,"height":1600}');
    applyFigureSize();
    expect(b.vars()).toEqual({ "--figure-max-width": "200px", "--figure-max-height": "1600px" });
    const empty = browser();
    applyFigureSize();
    expect(empty.vars()).toEqual({ "--figure-max-width": "560px", "--figure-max-height": "480px" });
    const blocked = browser(undefined, true);
    expect(setFigureSize({ width: 300, height: 400 })).toBe(true);
    expect(blocked.vars()).toEqual({ "--figure-max-width": "300px", "--figure-max-height": "400px" });
  });
});

describe("설정 → 화면 → 답변 그림 최대 크기 (#332)", () => {
  const render = () =>
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(
          MemoryRouter,
          { initialEntries: ["/settings"] },
          createElement(SettingsPage, { onChanged: () => {}, isAdmin: false, viaAccess: false }),
        ),
      ),
    );
  /** The `<input>` with that test id. */
  const input = (html: string, id: string) =>
    new RegExp(`<input\\b[^>]*data-testid="${id}"[^>]*>`).exec(html)?.[0] ?? "";

  it("the stored width and height in their own fields (200–1,600, whole numbers), '적용' and '기본값으로'", () => {
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => (k === KEY ? '{"width":400,"height":300}' : null),
    });
    const html = render();
    expect(html).toContain("답변 그림 최대 크기");
    const w = input(html, "figure-max-width");
    const h = input(html, "figure-max-height");
    for (const tag of [w, h]) {
      expect(tag).toContain('type="number"');
      expect(tag).toContain('min="200"');
      expect(tag).toContain('max="1600"');
      expect(tag).toContain('step="1"');
    }
    expect(w).toContain('value="400"');
    expect(h).toContain('value="300"');
    expect(html).toMatch(/<span>너비\(px\)<\/span><input\b[^>]*data-testid="figure-max-width"/);
    expect(html).toMatch(/<span>높이\(px\)<\/span><input\b[^>]*data-testid="figure-max-height"/);
    expect(html).toMatch(/<button type="submit"[^>]*data-testid="figure-size-apply"[^>]*>적용<\/button>/);
    expect(html).toMatch(
      /<button type="button"[^>]*data-testid="figure-size-reset"[^>]*>기본값으로<\/button>/,
    );
    // Our own message for a value out of range (the browser's own check is off).
    expect(html).toMatch(/<form\b[^>]*novalidate/i);
  });

  it("nothing stored: 560 and 480 in the fields", () => {
    vi.stubGlobal("localStorage", { getItem: () => null });
    const html = render();
    expect(input(html, "figure-max-width")).toContain('value="560"');
    expect(input(html, "figure-max-height")).toContain('value="480"');
  });
});
