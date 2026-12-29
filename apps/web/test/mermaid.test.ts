import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { firstLoadProblems } from "../build/entry-check.js";
import { DiagramFixContext, type DiagramFix } from "../src/chat/diagram-fix.js";
import Markdown from "../src/chat/Markdown.js";
import {
  CONFIG_REFUSED,
  errorText,
  fenceClosed,
  fixRequest,
  FrameHost,
  FRAME_BUNDLE_URL,
  iframeEnv,
  MAX_FIX_ERROR,
  MAX_SOURCE,
  MAX_SVG,
  mermaidConfig,
  prepareSource,
  renderDiagram,
  RENDER_TIMEOUT_MS,
  setFrameHostForTest,
  svgForImage,
  svgWithBackground,
  type FrameEnv,
} from "../src/chat/mermaid.js";
import {
  DIAGRAM_PALETTE,
  diagramPalette,
  seriesColors,
  themeCSS,
  FRAME_BOOT,
  FRAME_CODE,
  FRAME_READY,
  FRAME_RENDER,
  FRAME_RESULT,
} from "../src/chat/mermaid-config.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

/**
 * Mermaid diagrams (#182): source cleaning, fence detection, the SVG → image step, the frame host's protocol and
 * its queue with a fake frame (the real frame needs a browser — e2e/mermaid.spec.ts draws real diagrams in it and
 * checks that nothing of mermaid ever enters the app's document), and what the block renders.
 */

afterEach(() => {
  vi.useRealTimers();
  setFrameHostForTest(null);
});

const SVG = (body = "<g/>") =>
  `<svg id="x" width="100%" xmlns="http://www.w3.org/2000/svg" style="max-width: 120.5px;" viewBox="0 0 120.5 80">${body}</svg>`;

type Draw = (text: string, dark: boolean) => Promise<{ svg: string } | { error: string }>;

/**
 * A fake frame: boots, takes the code, answers renders with `draw` (a never-settling promise hangs it). Records the
 * frames made and removed, what was posted into them, and how many drawings ran at once.
 */
function fakeFrames(
  draw: Draw = async () => ({ svg: SVG() }),
  opts: { code?: (signal: AbortSignal) => Promise<string> } = {},
) {
  const frames: { removed: boolean; posts: unknown[]; running: number }[] = [];
  let maxRunning = 0;
  const texts: { text: string; dark: boolean }[] = [];
  const env: FrameEnv = {
    loadCode: opts.code ?? (async () => "/* bundle */"),
    create(onMessage) {
      const f = { removed: false, posts: [] as unknown[], running: 0 };
      frames.push(f);
      const send = (m: unknown) => queueMicrotask(() => !f.removed && onMessage(m));
      send({ type: FRAME_BOOT });
      return {
        post(m) {
          f.posts.push(m);
          const d = m as { type: string; id: number; text: string; dark: boolean; code: string };
          if (d.type === FRAME_CODE) send({ type: FRAME_READY });
          if (d.type === FRAME_RENDER) {
            texts.push({ text: d.text, dark: d.dark });
            f.running++;
            maxRunning = Math.max(
              maxRunning,
              frames.reduce((n, x) => n + (x.removed ? 0 : x.running), 0),
            );
            void draw(d.text, d.dark).then((r) => {
              f.running--;
              send({ type: FRAME_RESULT, id: d.id, ...r });
            });
          }
        },
        remove() {
          f.removed = true;
          f.running = 0;
        },
      };
    },
  };
  const host = new FrameHost(env, { render: RENDER_TIMEOUT_MS, start: 5000 });
  setFrameHostForTest(host);
  return { host, frames, texts, maxRunning: () => maxRunning };
}
const never = () => new Promise<never>(() => {});

describe("prepareSource", () => {
  it("removes %%{init}%% directives, closed or not, anywhere", () => {
    const src =
      '%%{init: {"securityLevel": "loose", "theme": "forest"}}%%\ngraph TD\n  A-->B %%{ wrap }%%\n%%{init: {"x":1}';
    expect(prepareSource(src)).toEqual({ ok: true, text: "graph TD\n  A-->B" });
  });
  it("removes a directive spanning lines and one formed by joining the pieces left behind", () => {
    expect(prepareSource('%%{\ninit: {"theme":"dark"}\n}%%\ngraph LR\nA-->B')).toEqual({
      ok: true,
      text: "graph LR\nA-->B",
    });
    const joined = prepareSource('%%%%{x}%%{init: {"securityLevel":"loose"}}%%\ngraph TD\nA-->B');
    expect(joined.ok && joined.text).not.toContain("%%{");
    expect(joined.ok && joined.text).not.toContain("securityLevel");
  });
  it("removes leading --- front matter (config, theme) — also after blank lines and with CRLF", () => {
    const src =
      "\n---\ntitle: t\nconfig:\n  securityLevel: loose\n  theme: forest\n---\nflowchart LR\n  A --> B";
    expect(prepareSource(src)).toEqual({ ok: true, text: "flowchart LR\n  A --> B" });
    expect(prepareSource('---\r\nconfig:\r\n  theme: dark\r\n---\r\npie\r\n  "a": 1')).toEqual({
      ok: true,
      text: 'pie\n  "a": 1',
    });
  });
  // Review #189: mermaid takes any whitespace but a line break around the fences (NBSP, \v, \f, U+2003 …) and
  // runs to the last closing fence.
  it.each([
    ["NBSP after the opening", "---\u00a0\nconfig:\n  fontSize: 777\n---\ngraph TD\nA-->B"],
    ["\\v after the opening", "---\v\nconfig:\n  fontSize: 777\n---\ngraph TD\nA-->B"],
    [
      "NBSP and \\f before the opening",
      "\u00a0\f---\nconfig:\n  fontSize: 777\n\u00a0\f---\ngraph TD\nA-->B",
    ],
    ["an em space after the closing", "---\nconfig:\n  fontSize: 777\n---\u2003\ngraph TD\nA-->B"],
    ["indented fences", "  ---\n  config:\n    fontSize: 777\n  ---\ngraph TD\nA-->B"],
  ])("front matter with odd whitespace (%s) is removed", (_n, src) => {
    const r = prepareSource(src);
    expect(r).toEqual({ ok: true, text: "graph TD\nA-->B" });
  });
  it("front matter runs to the last closing fence, as mermaid reads it: nothing of it is left", () => {
    const r = prepareSource("---\ntitle: a\n---\nconfig:\n  fontSize: 777\n---\ngraph TD\nA-->B");
    expect(r).toEqual({ ok: true, text: "graph TD\nA-->B" });
  });
  it("keeps --- inside the diagram (not front matter)", () => {
    expect(prepareSource("graph TD\nA---B")).toEqual({ ok: true, text: "graph TD\nA---B" });
  });
  it("refuses a source over the limit", () => {
    expect(prepareSource("x".repeat(MAX_SOURCE))).toMatchObject({ ok: true });
    expect(prepareSource("x".repeat(MAX_SOURCE + 1))).toEqual({
      ok: false,
      reason: "too-long",
      length: MAX_SOURCE + 1,
    });
  });
});

describe("fenceClosed (with the parser's code value)", () => {
  it.each([
    ["```mermaid\ngraph TD\nA-->B\n```", "graph TD\nA-->B", true],
    ["~~~mermaid\ngraph TD\n~~~", "graph TD", true],
    ["````mermaid\ngraph TD\n```\n````", "graph TD\n```", true],
    ["```mermaid\n```", "", true],
    ["```mermaid\ngraph TD\nA-->B", "graph TD\nA-->B", false],
    ["```mermaid\ngraph TD\nA-->B\n``", "graph TD\nA-->B\n``", false],
    ["````mermaid\ngraph TD\n```", "graph TD\n```", false],
    ["```mermaid", "", false],
    ["> ```mermaid\n> graph TD\n> ```", "graph TD", true],
  ])("%j → %s", (md, value, closed) => expect(fenceClosed(md, value)).toBe(closed));
});

describe("svgWithBackground", () => {
  it("puts a rectangle of the colour under everything, over the whole viewBox", () => {
    const out = svgWithBackground(
      '<svg width="10" viewBox="-4 2.5 120.5 80"><style>rect{fill:red}</style><g/></svg>',
      "#262522",
    );
    expect(out).toBe(
      '<svg width="10" viewBox="-4 2.5 120.5 80"><rect data-background="" x="-4" y="2.5" width="120.5" height="80" style="fill:#262522;stroke:none"/><style>rect{fill:red}</style><g/></svg>',
    );
    expect(svgWithBackground("<svg><g/></svg>", "#fff")).toContain(
      'width="100%" height="100%" style="fill:#fff',
    );
    expect(svgWithBackground("no svg", "#fff")).toBe("no svg");
  });
});

describe("svgForImage", () => {
  it("gives the SVG a fixed size from its viewBox and drops width=100% and the max-width style", () => {
    const r = svgForImage(SVG())!;
    expect(r.width).toBe(121);
    expect(r.height).toBe(80);
    expect(r.svg).toMatch(
      /^<svg width="121" height="80" id="x" xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox=/,
    );
    expect(r.svg).not.toContain("100%");
    expect(r.svg).not.toContain("max-width");
  });
  it("adds the SVG namespace when missing; refuses something that is not a sized SVG", () => {
    expect(svgForImage('<svg viewBox="0 0 10 10"></svg>')!.svg).toContain(
      'xmlns="http://www.w3.org/2000/svg"',
    );
    expect(svgForImage("<div>no</div>")).toBeNull();
    expect(svgForImage('<svg viewBox="0 0 0 0"></svg>')).toBeNull();
  });
});

describe("fix request", () => {
  it("carries the error and the source, asking for a fixed diagram", () => {
    const msg = fixRequest("Parse error on line 2:\nExpecting 'SEMI'", "graph TD\n  A-->");
    expect(msg).toContain("다이어그램이 그려지지 않았어요");
    expect(msg).toContain("고친 다이어그램");
    expect(msg).toContain("```text\nParse error on line 2:\nExpecting 'SEMI'\n```");
    expect(msg).toContain("```mermaid\ngraph TD\n  A-->\n```");
  });
  it("cuts a long error; a fence longer than any backticks in the source", () => {
    const msg = fixRequest("e".repeat(2000), 'graph TD\nA["```"]');
    expect(msg).toContain(`${"e".repeat(MAX_FIX_ERROR)}…`);
    expect(msg).not.toContain("e".repeat(MAX_FIX_ERROR + 1));
    expect(msg).toContain('````mermaid\ngraph TD\nA["```"]\n````');
  });
  it("errorText: Error, jison-style objects, strings — cut to the limit", () => {
    expect(errorText(new Error(" bad "))).toBe("bad");
    expect(errorText({ str: "jison" })).toBe("jison");
    expect(errorText("x".repeat(MAX_FIX_ERROR + 10))).toHaveLength(MAX_FIX_ERROR + 1);
  });
});

describe("mermaidConfig", () => {
  it("strict, no HTML labels (flowchart too), no start on load, no error diagram; theme, look and layout by the app", () => {
    for (const dark of [false, true]) {
      const c = mermaidConfig(dark);
      expect(c).toMatchObject({
        startOnLoad: false,
        securityLevel: "strict",
        htmlLabels: false,
        flowchart: { htmlLabels: false, layout: "dagre", curve: "rounded" },
        suppressErrorRendering: true,
        maxTextSize: MAX_SOURCE,
        theme: "base",
        look: "neo",
        darkMode: dark,
      });
      expect(c.secure).toEqual(
        expect.arrayContaining([
          "secure",
          "securityLevel",
          "startOnLoad",
          "maxTextSize",
          "maxEdges",
          "suppressErrorRendering",
          "htmlLabels",
          "flowchart",
          "theme",
          "themeVariables",
          "themeCSS",
          "look",
          "layout",
          "darkMode",
          "fontFamily",
          "dompurifyConfig",
        ]),
      );
      expect(String(c.fontFamily)).toContain("Apple SD Gothic Neo");
    }
  });

  it("the theme's colours are the app's: nodes, lines, text and background from the palette of each mode", () => {
    for (const dark of [false, true]) {
      const p = diagramPalette(dark);
      const v = mermaidConfig(dark).themeVariables as Record<string, unknown>;
      expect(v).toMatchObject({
        darkMode: dark,
        background: p.panel,
        primaryColor: p.accentWeak,
        primaryBorderColor: p.accent,
        primaryTextColor: p.fg,
        mainBkg: p.accentWeak,
        nodeBorder: p.accent,
        lineColor: p.muted,
        textColor: p.fg,
        edgeLabelBackground: p.panel,
        noteBkgColor: p.warnWeak,
        noteBorderColor: p.warn,
        actorBkg: p.accentWeak,
        actorBorder: p.accent,
      });
      expect(String(v.fontFamily)).toContain("Apple SD Gothic Neo");
      // Every colour of it is a #rrggbb colour (mermaid's base theme computes the rest from them).
      for (let i = 1; i <= 8; i++) expect(v[`pie${i}`]).toMatch(/^#[0-9a-f]{6}$/);
      expect(new Set([1, 2, 3, 4, 5, 6, 7, 8].map((i) => v[`pie${i}`])).size).toBe(8);
    }
    expect(diagramPalette(false)).toBe(DIAGRAM_PALETTE.light);
    expect(diagramPalette(true)).toBe(DIAGRAM_PALETTE.dark);
  });

  // #200 review: what base theme leaves at its own defaults was unreadable on our panels (navy date markers, timeline
  // lines in the panel colour, pie slices 9–12). Lines 3:1 or more, text 4.5:1 or more, against what they sit on.
  it("contrast: lines and text against what they are drawn on, twelve distinct series colours, in both modes", () => {
    const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
    const lum = (h: string) => {
      const [r, g, b] = rgb(h).map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: string, b: string) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return (x! + 0.05) / (y! + 0.05);
    };
    for (const dark of [false, true]) {
      const p = diagramPalette(dark);
      const v = mermaidConfig(dark).themeVariables as Record<string, string>;
      const series = seriesColors(p);
      expect(series).toHaveLength(12);
      expect(new Set(series).size).toBe(12);
      for (let i = 0; i < 12; i++) {
        expect(v[`pie${i + 1}`]).toBe(series[i]);
        expect(v[`cScale${i}`]).toBe(series[i]);
        expect(ratio(v.pieSectionTextColor!, series[i]!), `pie${i + 1} label`).toBeGreaterThanOrEqual(4.5);
        expect(ratio(v[`cScaleLabel${i}`]!, series[i]!), `cScale${i} label`).toBeGreaterThanOrEqual(4.5);
      }
      const lines = [
        "lineColor",
        "arrowheadColor",
        "nodeBorder",
        "primaryBorderColor",
        "actorBorder",
        "actorLineColor",
        "signalColor",
        "transitionColor",
        "relationColor",
        "noteBorderColor",
        "taskBorderColor",
        "critBorderColor",
        "todayLineColor",
        "vertLineColor",
      ];
      for (const k of lines)
        expect(ratio(v[k]!, p.panel), `${dark ? "dark" : "light"} ${k}`).toBeGreaterThanOrEqual(3);
      const texts: [string, string][] = [
        ["textColor", "background"],
        ["titleColor", "background"],
        ["primaryTextColor", "primaryColor"],
        ["nodeTextColor", "mainBkg"],
        ["actorTextColor", "actorBkg"],
        ["signalTextColor", "background"],
        ["labelTextColor", "labelBoxBkgColor"],
        ["loopTextColor", "background"],
        ["noteTextColor", "noteBkgColor"],
        ["classText", "mainBkg"],
        ["stateLabelColor", "stateBkg"],
        ["transitionLabelColor", "labelBackgroundColor"],
        ["relationLabelColor", "relationLabelBackground"],
        ["taskTextColor", "taskBkgColor"],
        ["taskTextOutsideColor", "background"],
        ["taskTextDarkColor", "activeTaskBkgColor"],
        ["taskTextDarkColor", "doneTaskBkgColor"],
        ["pieTitleTextColor", "background"],
        ["pieLegendTextColor", "background"],
        ["errorTextColor", "errorBkgColor"],
        ["vertLineColor", "background"],
        ["cScaleLabel0", "git0"],
      ];
      for (const [t, b] of texts)
        expect(ratio(v[t]!, v[b]!), `${dark ? "dark" : "light"} ${t} on ${b}`).toBeGreaterThanOrEqual(4.5);
      // The colours given by CSS: timeline lines in the muted colour, opaque edge labels, the gantt grid faint.
      const css = themeCSS(dark);
      expect(css).toContain(`.lineWrapper line { stroke: ${p.muted}; }`);
      expect(ratio(p.muted, p.panel)).toBeGreaterThanOrEqual(3);
      expect(css).toContain(".edgeLabel rect { opacity: 1; }");
      expect(css).toContain(".eventWrapper { filter: none; }");
      expect(css).toContain(`.grid .tick line { stroke: ${p.line}; }`);
      expect(mermaidConfig(dark).themeCSS).toBe(css);
    }
  });

  it("the palette is the app's colour tokens: light, the system's dark and the manual dark blocks of styles.css", () => {
    const css = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    /** The declarations of the first rule whose selector is exactly `selector` (after `from`). */
    const block = (selector: string, from = 0) => {
      const at = css.indexOf(`${selector} {`, from);
      expect(at, selector).toBeGreaterThanOrEqual(0);
      const body = css.slice(at + selector.length + 2, css.indexOf("}", at));
      return Object.fromEntries(
        [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2]!.trim()]),
      );
    };
    const media = css.indexOf("@media (prefers-color-scheme: dark)");
    expect(media).toBeGreaterThan(0);
    const blocks = {
      light: block(":root"),
      systemDark: block(':root:not([data-theme="light"])', media),
      manualDark: block(':root[data-theme="dark"]'),
    };
    const token = (key: string) => `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    const check = (palette: Record<string, string>, tokens: Record<string, string>) => {
      for (const [key, value] of Object.entries(palette)) expect(tokens[token(key)], token(key)).toBe(value);
    };
    check(DIAGRAM_PALETTE.light, blocks.light);
    check(DIAGRAM_PALETTE.dark, blocks.systemDark);
    check(DIAGRAM_PALETTE.dark, blocks.manualDark);
    expect(Object.keys(DIAGRAM_PALETTE.light).sort()).toEqual(Object.keys(DIAGRAM_PALETTE.dark).sort());
  });

  // The second layer behind prepareSource (which removes every directive first): mermaid's own config, as the frame
  // initialises it. A directive or front matter that reached mermaid could not change theme, look, layout or colours.
  it("mermaid itself keeps theme, look, layout and colours against a directive or front matter", async () => {
    const mermaid = (await import("mermaid")).default;
    const directive =
      '%%{init: {"theme":"dark","look":"handDrawn","layout":"elk","themeCSS":".node{fill:red}","themeVariables":{"primaryColor":"#ff0000"},"flowchart":{"layout":"elk","curve":"linear"},"state":{"look":"classic","layout":"dagre"},"darkMode":true}}%%\nflowchart LR\nA-->B';
    const front =
      "---\nconfig:\n  theme: forest\n  look: handDrawn\n  layout: elk\n  flowchart:\n    layout: elk\n---\nflowchart LR\nA-->B";
    for (const dark of [false, true]) {
      for (const src of [directive, front]) {
        mermaid.initialize(mermaidConfig(dark));
        const parsed = await mermaid.parse(src);
        // No theme, look, layout or colour is left in what mermaid read (the frame then refuses whatever is left —
        // here an emptied `state: {}` — as a config) …
        const left = JSON.stringify(parsed && parsed.config);
        for (const key of ["theme", "look", "layout", "themeCSS", "themeVariables", "darkMode", "curve"])
          expect(left).not.toContain(`"${key}"`);
        // … and the config in force is the app's.
        const c = mermaid.mermaidAPI.getConfig();
        expect(c.theme).toBe("base");
        expect(c.look).toBe("neo");
        expect(c.layout).not.toBe("dagre"); // the top level: mermaid's own, untouched
        expect(c.flowchart?.layout).toBe("dagre");
        expect(c.flowchart?.curve).toBe("rounded");
        expect(c.themeCSS).toBe(mermaidConfig(dark).themeCSS);
        expect(c.darkMode).toBe(dark);
        expect(c.themeVariables.primaryColor).toBe(diagramPalette(dark).accentWeak);
      }
    }
    // The lock is what holds it: without "look" among the secure keys, the directive's look wins.
    const open = mermaidConfig(false);
    mermaid.initialize({ ...open, secure: (open.secure as string[]).filter((k) => k !== "look") });
    await mermaid.parse(directive);
    expect(mermaid.mermaidAPI.getConfig().look).toBe("handDrawn");
    mermaid.initialize(mermaidConfig(false));
  });
});

describe("FrameHost and the queue", () => {
  it("starts the frame on the first drawing (boot → code → ready), then draws with the prepared text and theme", async () => {
    const f = fakeFrames();
    const r = await renderDiagram("graph TD\nA-->B", true);
    expect(r).toMatchObject({ kind: "ok", width: 121, height: 80 });
    expect(f.frames).toHaveLength(1);
    expect(f.frames[0]!.posts[0]).toEqual({ type: FRAME_CODE, code: "/* bundle */" });
    expect(f.texts).toEqual([{ text: "graph TD\nA-->B", dark: true }]);
    await renderDiagram("graph TD\nC", false);
    expect(f.frames).toHaveLength(1); // the same frame
  });
  it("one drawing at a time, in order; a finished one is not drawn again (cache)", async () => {
    const f = fakeFrames(async () => (await new Promise((r) => setTimeout(r, 5)), { svg: SVG() }));
    const rs = await Promise.all(["a", "b", "c"].map((t) => renderDiagram(`graph TD\n${t}`, false)));
    expect(rs.every((r) => r.kind === "ok")).toBe(true);
    expect(f.maxRunning()).toBe(1);
    expect(f.texts.map((t) => t.text)).toEqual(["graph TD\na", "graph TD\nb", "graph TD\nc"]);
    await renderDiagram("graph TD\na", false);
    expect(f.texts).toHaveLength(3);
    await renderDiagram("graph TD\na", true); // another theme: drawn again
    expect(f.texts).toHaveLength(4);
  });
  it("a syntax error is a result with the frame's message, never a rejection", async () => {
    fakeFrames(async () => ({ error: "Parse error on line 1" }));
    expect(await renderDiagram("graph TD\nA-->", false)).toEqual({
      kind: "error",
      message: "Parse error on line 1",
    });
  });
  it("the frame's refusal of a config it still found is an error the fix button can use", async () => {
    fakeFrames(async () => ({ error: CONFIG_REFUSED }));
    expect(await renderDiagram("graph TD\nA", false)).toEqual({ kind: "error", message: CONFIG_REFUSED });
  });
  it("a too-large SVG is refused; an answer that is not a sized SVG is an error", async () => {
    fakeFrames(async () => ({ svg: SVG("x".repeat(MAX_SVG)) }));
    expect(await renderDiagram("graph TD\nA", false)).toMatchObject({ kind: "too-big" });
    fakeFrames(async () => ({ svg: "<div>no</div>" }));
    expect(await renderDiagram("graph TD\nB", false)).toMatchObject({ kind: "error" });
  });
  it("a drawing that hangs times out: its frame is taken down (the work stops), the next drawing gets a new frame", async () => {
    vi.useFakeTimers();
    let n = 0;
    const f = fakeFrames(() => (n++ === 0 ? never() : Promise.resolve({ svg: SVG() })));
    const first = renderDiagram("graph TD\nslow", false);
    const second = renderDiagram("graph TD\nnext", false);
    await vi.advanceTimersByTimeAsync(RENDER_TIMEOUT_MS + 1);
    expect(await first).toEqual({ kind: "timeout" });
    expect(f.frames[0]!.removed).toBe(true);
    expect(await second).toMatchObject({ kind: "ok" });
    expect(f.frames).toHaveLength(2);
    expect(f.frames[1]!.removed).toBe(false);
    expect(f.maxRunning()).toBe(1); // the hung one never ran alongside the next
  });
  it("aborted while it draws (unmount, theme switch): the frame is taken down, the next drawing works", async () => {
    let n = 0;
    const f = fakeFrames(() => (n++ === 0 ? never() : Promise.resolve({ svg: SVG() })));
    const ac = new AbortController();
    const first = renderDiagram("graph TD\nA", false, ac.signal);
    await vi.waitFor(() => expect(f.texts).toHaveLength(1));
    ac.abort();
    expect(await first).toEqual({ kind: "aborted" });
    expect(f.frames[0]!.removed).toBe(true);
    expect(f.host.alive).toBe(false);
    expect(await renderDiagram("graph TD\nA", true)).toMatchObject({ kind: "ok" });
    expect(f.frames).toHaveLength(2);
  });
  it("skips a drawing aborted before its turn — no frame is even made", async () => {
    const f = fakeFrames();
    const ac = new AbortController();
    ac.abort();
    expect(await renderDiagram("graph TD\nA", false, ac.signal)).toEqual({ kind: "aborted" });
    expect(f.frames).toHaveLength(0);
  });
  it("a bundle that cannot be fetched is a result; the next drawing tries again", async () => {
    let loads = 0;
    const f = fakeFrames(undefined, {
      code: async () => {
        if (loads++ === 0) throw new Error("offline");
        return "/* bundle */";
      },
    });
    expect(await renderDiagram("graph TD\nA", false)).toEqual({ kind: "load-failed" });
    expect(f.frames[0]!.removed).toBe(true);
    expect(await renderDiagram("graph TD\nA", false)).toMatchObject({ kind: "ok" });
  });
  // Review #189 2차: a bundle fetch that hangs is dropped (aborted) with the start it served; the next start
  // fetches afresh, and the stale fetch answering late changes nothing.
  it("a hanging bundle fetch is aborted on the start timeout; the next drawing fetches again; a late answer is ignored", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let releaseStale: (code: string) => void = () => {};
    const f = fakeFrames(undefined, {
      code: (signal) => {
        signals.push(signal);
        if (signals.length === 1) return new Promise<string>((resolve) => (releaseStale = resolve));
        return Promise.resolve("/* fresh */");
      },
    });
    const first = renderDiagram("graph TD\nA", false);
    await vi.advanceTimersByTimeAsync(5001); // the start limit of fakeFrames
    expect(await first).toEqual({ kind: "load-failed" });
    expect(signals[0]!.aborted).toBe(true);
    expect(f.frames[0]!.removed).toBe(true);
    expect(await renderDiagram("graph TD\nB", false)).toMatchObject({ kind: "ok" });
    expect(signals).toHaveLength(2);
    expect(f.frames[1]!.posts[0]).toEqual({ type: FRAME_CODE, code: "/* fresh */" });
    // The stale fetch answers now: the kept bundle stays the fresh one, the live frame is untouched.
    releaseStale("/* stale */");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames[1]!.posts.filter((p) => (p as { type: string }).type === FRAME_CODE)).toHaveLength(1);
    // A later frame (after a timeout took this one down) gets the kept fresh bundle, without fetching again.
    f.host.destroy();
    expect(await renderDiagram("graph TD\nC", false)).toMatchObject({ kind: "ok" });
    expect(f.frames[2]!.posts[0]).toEqual({ type: FRAME_CODE, code: "/* fresh */" });
    expect(signals).toHaveLength(2);
  });
  // Review #189 3차: starting a frame makes exactly one request — the abortable fetch — so nothing that cannot
  // be aborted (a module import of the bundle's address) can hang a later start.
  it("the real bundle loader is one fetch, started at once with the host's signal, and an abort ends it", async () => {
    const calls: { url: string; signal: AbortSignal | undefined }[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      calls.push({ url, signal: init?.signal ?? undefined });
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
      );
    });
    try {
      const ac = new AbortController();
      const load = iframeEnv().loadCode(ac.signal);
      // No await before the request: it is made synchronously when loading starts.
      expect(calls).toEqual([{ url: FRAME_BUNDLE_URL, signal: ac.signal }]);
      ac.abort();
      await expect(load).rejects.toThrow(/aborted/);
      // A second load is a new request (nothing in flight is joined).
      const again = new AbortController();
      void iframeEnv()
        .loadCode(again.signal)
        .catch(() => {});
      expect(calls).toHaveLength(2);
      again.abort();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("a frame that never gets ready ends in load-failed after the start limit, and is taken down", async () => {
    vi.useFakeTimers();
    const frames: { removed: boolean }[] = [];
    const host = new FrameHost(
      {
        loadCode: async () => "",
        create: () => {
          const f = { removed: false };
          frames.push(f);
          return { post: () => {}, remove: () => void (f.removed = true) };
        },
      },
      { render: 1000, start: 2000 },
    );
    setFrameHostForTest(host);
    const r = renderDiagram("graph TD\nA", false);
    await vi.advanceTimersByTimeAsync(2001);
    expect(await r).toEqual({ kind: "load-failed" });
    expect(frames[0]!.removed).toBe(true);
  });
  it("ignores answers for unknown ids and malformed messages", async () => {
    let onMessage: (d: unknown) => void = () => {};
    const host = new FrameHost(
      {
        loadCode: async () => "",
        create: (m) => {
          onMessage = m;
          queueMicrotask(() => m({ type: FRAME_BOOT }));
          return {
            post: (msg) => {
              const d = msg as { type: string; id: number };
              if (d.type === FRAME_CODE) queueMicrotask(() => onMessage({ type: FRAME_READY }));
              if (d.type === FRAME_RENDER)
                queueMicrotask(() => {
                  onMessage(null);
                  onMessage("x");
                  onMessage({ type: FRAME_RESULT, id: d.id + 99, svg: SVG() });
                  onMessage({ type: FRAME_RESULT, id: String(d.id), svg: SVG() });
                  onMessage({ type: FRAME_RESULT, id: d.id, svg: 42 });
                  onMessage({ type: FRAME_RESULT, id: d.id, error: "real" });
                });
            },
            remove: () => {},
          };
        },
      },
      { render: 1000, start: 1000 },
    );
    expect(await host.render("graph TD\nA", false)).toEqual({ kind: "error", message: "real" });
  });
});

describe("Markdown mermaid blocks", () => {
  const render = (text: string, fix?: DiagramFix) =>
    renderToStaticMarkup(
      fix
        ? createElement(DiagramFixContext.Provider, { value: fix }, createElement(Markdown, { text }))
        : createElement(Markdown, { text }),
    );

  it("an unfinished block (still streaming) is a plain code block", () => {
    const html = render("앞\n\n```mermaid\ngraph TD\n  A-->B");
    expect(html).toContain('data-state="source"');
    expect(html).not.toContain("<img");
    expect(html).toContain("graph TD");
  });
  // Review #189: lines that look like a closing fence but are code content to the parser.
  it.each([
    ["indented four spaces", "```mermaid\ngraph TD\n  A-->B\n    ```"],
    ["in a block quote marker at top level", "```mermaid\ngraph TD\n  A-->B\n> ```"],
    ["shorter than the opening", "````mermaid\ngraph TD\n  A-->B\n```"],
    ["unfinished, blank lines after", "```mermaid\ngraph TD\n  A-->B\n\n"],
  ])("a fence-looking last line that is code (%s) keeps it unfinished", (_n, md) => {
    expect(render(md)).toContain('data-state="source"');
  });
  it.each([
    ["at the top", "```mermaid\ngraph TD\n  A-->B\n```"],
    ["indented up to three spaces", "```mermaid\ngraph TD\n  A-->B\n   ```"],
    ["in a block quote", "> ```mermaid\n> graph TD\n> ```"],
    ["in a list item", "- 목록\n\n  ```mermaid\n  graph TD\n  ```"],
    ["with blank lines after", "```mermaid\ngraph TD\n```\n\n"],
  ])("a real closing fence (%s) finishes the block", (_n, md) => {
    expect(render(md)).toContain('data-state="pending"');
  });
  it("a finished block waits for its drawing with the code shown", () => {
    const html = render("```mermaid\ngraph TD\n  A-->B\n```");
    expect(html).toContain('data-testid="mermaid"');
    expect(html).toContain('data-state="pending"');
    expect(html).toContain("그리는 중");
  });
  it("other languages are untouched", () => {
    expect(render("```js\nlet a\n```")).not.toContain('data-testid="mermaid"');
  });

  it.each([
    ["click A call alert()", "graph TD\n  A-->B\n  click A call alert()"],
    ["<img onerror> label", 'graph TD\n  A["<img src=x onerror=alert(1)>"]-->B'],
    ["javascript: link", 'graph TD\n  A-->B\n  click A "javascript:alert(1)"'],
  ])("hostile input (%s): exactly one img of a blob URL, nothing of the SVG in the page", async (_n, src) => {
    // Even if mermaid let it all through, the SVG only ever becomes an image's blob.
    const hostile = SVG(
      `<script>alert(1)</script><a href="javascript:alert(1)"><text>x</text></a><image href="x" onerror="alert(1)"/><foreignObject><img src=x onerror=alert(1)></foreignObject>`,
    );
    fakeFrames(async () => ({ svg: hostile }));
    const prepared = prepareSource(src);
    expect(prepared.ok).toBe(true);
    await renderDiagram(prepared.ok ? prepared.text : "", false);
    const html = render(`\`\`\`mermaid\n${src}\n\`\`\``);
    expect(html).toContain('data-state="diagram"');
    expect(html.match(/<img\b/g)).toHaveLength(1);
    expect(html).toMatch(/<img src="blob:[^"]+" alt="다이어그램"/);
    expect(html).not.toMatch(/<svg|<script|onerror=|<foreignObject/i);
    expect(html).not.toContain('href="javascript:');
  });

  it("a syntax error: the code, the notice and 다이어그램 고치기 (only in a conversation, off while a run goes on)", async () => {
    fakeFrames(async () => ({ error: "Parse error on line 2" }));
    const src = "graph TD\n  A-->";
    await renderDiagram(src, false);
    const md = `\`\`\`mermaid\n${src}\n\`\`\``;
    const free = render(md, { send: () => {} });
    expect(free).toContain('data-state="error"');
    expect(free).toContain("다이어그램을 그릴 수 없습니다");
    expect(free).toContain("Parse error on line 2");
    expect(free).toContain("A--&gt;"); // the code stays
    expect(free).toMatch(/<button type="button" class="small" data-testid="mermaid-fix">다이어그램 고치기/);
    expect(render(md, { send: null })).toMatch(/data-testid="mermaid-fix" disabled=""/);
    expect(render(md)).not.toContain("mermaid-fix"); // the artifact page: no conversation to send to
  });

  it("a source over the limit stays code with a notice, never drawn", () => {
    const html = render(`\`\`\`mermaid\ngraph TD\n${"A-->B\n".repeat(MAX_SOURCE / 6 + 10)}\`\`\``);
    expect(html).toContain('data-state="limit"');
    expect(html).toContain("너무 길어");
    expect(html).not.toContain("<img");
  });

  // Last here: the fake page's globals stay for the rest of the file (helpers/fake-page.ts).
  it("#608: the drawing program that cannot load: the code stays, with a notice and no fix button", async () => {
    const f = fakeFrames(undefined, { code: () => Promise.reject(new Error("offline")) });
    vi.stubGlobal(
      "MutationObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const block = createElement(Markdown, { text: "```mermaid\ngraph TD\n  A-->B\n```" });
    const page = stage(() => createElement(DiagramFixContext.Provider, { value: { send: () => {} } }, block));
    try {
      Object.assign(page.win.document, {
        documentElement: { getAttribute: () => null },
        createTextNode: (s: string) =>
          Object.assign(new FakeElement("span", page.win.document), { nodeType: 3, nodeValue: s }),
      });
      type Node = FakeElement & { kids: Node[]; nodeValue?: string };
      const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
      const said = (n: Node) =>
        all(n)
          .map((x) => x.nodeValue ?? x.textContent)
          .join("");
      const byId = (id: string) =>
        all(page.box as unknown as Node).find((n) => n.attrs.get("data-testid") === id);
      await vi.waitFor(async () => {
        await page.caughtUp();
        expect(byId("mermaid-notice")).toBeDefined();
      });
      expect(f.frames[0]!.removed).toBe(true);
      expect(said(byId("mermaid-notice")!)).toBe(
        "다이어그램 도구를 불러오지 못했어요. 새로 고침 뒤에 다시 시도해 주세요.",
      );
      const shown = byId("mermaid")!;
      expect(shown.attrs.get("data-state")).toBe("limit");
      expect(said(all(shown).find((n) => n.nodeName === "PRE")!)).toContain("graph TD\n  A-->B");
      expect(all(shown).some((n) => n.nodeName === "IMG")).toBe(false);
      expect(byId("mermaid-fix")).toBeUndefined(); // the code is not at fault
    } finally {
      page.unmount();
      vi.unstubAllGlobals();
    }
  });
});

describe("first-load build check", () => {
  const nm = (p: string) => `/repo/node_modules/.pnpm/${p}@1.0.0/node_modules/${p}/dist/x.mjs`;
  it("finds mermaid in the entry or a chunk it imports statically; a lazy chunk is fine", () => {
    const lazyOk = [
      { fileName: "index.js", isEntry: true, imports: ["vendor.js"], moduleIds: ["/repo/src/main.tsx"] },
      { fileName: "vendor.js", isEntry: false, imports: [], moduleIds: [nm("react")] },
      { fileName: "mermaid.core.js", isEntry: false, imports: [], moduleIds: [nm("mermaid")] },
    ];
    expect(firstLoadProblems(lazyOk)).toEqual([]);
    const pulled = lazyOk.map((c) =>
      c.fileName === "vendor.js" ? { ...c, moduleIds: [...c.moduleIds, nm("mermaid")] } : c,
    );
    expect(firstLoadProblems(pulled)).toEqual([`vendor.js: ${nm("mermaid")}`]);
    // A package whose name only starts with "mermaid" is not mermaid.
    expect(
      firstLoadProblems([{ fileName: "i.js", isEntry: true, imports: [], moduleIds: [nm("mermaid-like")] }]),
    ).toEqual([]);
  });
});
