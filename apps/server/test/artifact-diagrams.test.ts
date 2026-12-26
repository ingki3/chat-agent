import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { SaxesParser } from "saxes";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactKind } from "@agentlee/shared";
import { CdpPipe, unsandboxedLauncher } from "../src/artifacts/browser.js";
import { diagramBundle, DRAW_CSP, KnownText, svgText } from "../src/artifacts/diagrams.js";
import {
  closeRenderers,
  exportDocument,
  Renderer,
  type RendererOptions,
  type RenderJob,
} from "../src/artifacts/export.js";
import { knownSecrets } from "../src/secrets/known.js";

/**
 * The diagrams of a markdown PDF (#183) over the stand-in browser (`fake-browser.mjs`, modes `draw*`): what the server
 * does with what it is told. The drawing itself, in the real browser: artifact-export.test.ts.
 */

const FAKE_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/export/fake-browser.mjs");
const closers: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

const mermaid = (...sources: string[]) =>
  sources.map((s) => `\`\`\`mermaid\n${s}\n\`\`\``).join("\n\n사이\n\n");
const job = (content: string, kind: ArtifactKind = "markdown", report = false): RenderJob => ({
  format: "pdf",
  doc: exportDocument(kind, "샘플", content, report)!,
  scripts: kind === "html",
});

/** The real renderer over the stand-in; `sent`: every DevTools command, `runs`: how many browsers were started. */
function standIn(mode = "draw", o: Partial<RendererOptions> = {}, env: Record<string, string> = {}) {
  const sent: { method: string; params: Record<string, unknown>; sessionId: string | undefined }[] = [];
  const send = CdpPipe.prototype.send;
  vi.spyOn(CdpPipe.prototype, "send").mockImplementation(function (this: CdpPipe, method, params, sessionId) {
    sent.push({ method, params: params ?? {}, sessionId });
    return send.call(this, method, params, sessionId);
  });
  const count = { runs: 0 };
  const r = new Renderer({
    browser: process.execPath,
    launcher: (s) => {
      count.runs++;
      return unsandboxedLauncher({ ...s, env: { ...s.env, ...env } });
    },
    diagrams: () => "BUNDLE",
    ...o,
    limits: { timeoutMs: 60_000, settleMs: 0, ...o.limits },
    test: {
      args: (base) => [FAKE_JS, mode, ...base.filter((x) => x.startsWith("--user-data-dir="))],
      probe: async () => [{ pid: 1, rss: 1 }],
      ...o.test,
    },
  });
  closers.push(() => r.close());
  const pages = () => sent.filter((c) => c.method === "Target.createTarget").length;
  return { r, sent, count, pages };
}

/** The mermaid blocks of a page in order: a picture (its text) or code (its first line). */
function blocks(html: string) {
  const each =
    /<p class="diagram"><img [^>]*src="data:image\/svg\+xml;base64,([^"]*)"><\/p>|<pre[^>]*><code class="language-mermaid">([^<\n]*)/g;
  return [...html.matchAll(each)].map((m) =>
    m[1] === undefined
      ? `code ${m[2]!}`
      : `picture ${svgText(Buffer.from(m[1], "base64").toString("utf8"))!}`,
  );
}
/** The document the browser printed (the stand-in gives it back as the file). */
async function printed(r: Renderer, j: RenderJob) {
  const result = await r.render(j);
  if (!result.ok) throw new Error(result.code);
  return result.body.toString("utf8");
}
const SVG = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;

describe("the drawing page and the document's page", { timeout: 60_000 }, () => {
  it.each([
    ["its end told after the reply to its closing", "draw"],
    ["its end told before that reply", "draw-early"],
  ])("pictures in place of the blocks, everything else as it was — %s", async (_, mode) => {
    const blocked: string[] = [];
    const { r, sent, count, pages } = standIn(mode, { test: { blocked: (url) => blocked.push(url) } });
    const j = job(`# 제목\n\n${mermaid("하나", "둘")}\n\n끝`);
    const html = await printed(r, j);
    expect(blocks(html)).toEqual(["picture 하나", "picture 둘"]);
    const pictures = /<p class="diagram">.*?<\/p>/g;
    const code = /<pre data-diagram>.*?<\/pre>/gs;
    const style = /<style>\.md :is\(h1.*?<\/style>/;
    expect(html.replace(pictures, "@").replace(style, "")).toBe(j.doc.body.replace(code, "@"));
    expect(html).toContain('alt="다이어그램"');

    expect(blocked).toEqual([]);
    // One browser, two pages: the second only once the first was told to close.
    expect(count.runs).toBe(1);
    expect(pages()).toBe(2);
    const at = (method: string, n = 0) =>
      sent.map((c, i) => (c.method === method ? i : -1)).filter((i) => i >= 0)[n]!;
    expect(at("Target.closeTarget")).toBeGreaterThan(at("Runtime.callFunctionOn", 1));
    expect(at("Target.createTarget", 1)).toBeGreaterThan(at("Target.closeTarget"));
    // The drawing page: its requests are held before it opens anything, the bundle only after that, and its policy.
    expect(at("Fetch.enable")).toBeLessThan(at("Page.navigate"));
    expect(at("Page.navigate")).toBeLessThan(at("Runtime.evaluate"));
    const documents = sent.filter((c) => c.method === "Fetch.fulfillRequest");
    const csp = (c: (typeof sent)[number]) =>
      (c.params.responseHeaders as { name: string; value: string }[])
        .filter((h) => h.name === "Content-Security-Policy")
        .map((h) => h.value);
    expect(documents.map((c) => [c.sessionId, csp(c)])).toEqual([
      ["s1", [DRAW_CSP]],
      ["s2", j.doc.csp],
    ]);
    // The document's page: scripts off, and nothing of the bundle.
    const off = sent.filter((c) => c.method === "Emulation.setScriptExecutionDisabled");
    expect(off.map((c) => [c.sessionId, c.params])).toEqual([["s2", { value: true }]]);
    expect(sent.filter((c) => JSON.stringify(c).includes("BUNDLE")).map((c) => c.sessionId)).toEqual(["s1"]);
  });

  it("a source is handed over as an argument, as it is written", async () => {
    const { r, sent } = standIn();
    const source = `"</script><script>x</script>' \\" \${1} & &amp;\n\n끝 줄`;
    await printed(r, job(mermaid(source)));
    const calls = sent.filter((c) => c.method === "Runtime.callFunctionOn");
    expect(calls.map((c) => c.params.arguments)).toEqual([[{ value: source }, { value: 0 }]]);
    expect(calls[0]!.params.functionDeclaration).toBe(
      "function(source,id){return this.drawForExport(source,id)}",
    );
    // Nowhere else in the drawing page.
    const others = sent.filter((c) => c.sessionId === "s1" && c.method !== "Runtime.callFunctionOn");
    expect(JSON.stringify(others)).not.toContain("끝 줄");
  });

  it.each([
    ["the drawing page: the bundle is run, the block drawn", "https://diagram.invalid/", 1, "picture 하나"],
    ["another page: neither", "https://elsewhere.invalid/", 0, "code 하나"],
  ])("the bundle starts by looking at the address — %s", async (_, href, times, expected) => {
    const { r, sent } = standIn("draw", { diagrams: () => "ran.push(1);var AgentLeeMermaidFrame={}" });
    const ran: number[] = [];
    // What is run in the page is run here, at that address.
    const send = vi.mocked(CdpPipe.prototype.send).getMockImplementation()!;
    vi.mocked(CdpPipe.prototype.send).mockImplementation(async function (this: CdpPipe, method, params, id) {
      const reply = await send.call(this, method, params, id);
      if (method !== "Runtime.evaluate" || id !== "s1") return reply;
      try {
        vm.runInNewContext(String(params!.expression), { location: { href }, self: {}, ran });
        return reply;
      } catch {
        return { ...reply, exceptionDetails: {} };
      }
    });
    expect(blocks(await printed(r, job(mermaid("하나"))))).toEqual([expected]);
    expect(ran).toHaveLength(times);
    expect(sent.filter((c) => c.method === "Runtime.callFunctionOn")).toHaveLength(times);
  });

  it.each([
    ["finding pages is refused", "draw-undiscovered", 1],
    ["finding pages is not answered in time", "draw-discover-silent", 1],
    ["the page itself is refused", "draw-no-page", 2],
  ])("no drawing page — %s: every block as code", async (_, mode, asked) => {
    const { r, count, pages } = standIn(mode, { limits: { drawMs: 500, timeoutMs: 20_000 } });
    const j = job(mermaid("하나", "둘"));
    expect(await printed(r, j)).toBe(j.doc.body);
    // Only the document's page is made (or asked for again).
    expect(pages()).toBe(asked);
    expect(count.runs).toBe(1);
  });

  it("the page never said to be gone (its session's end and another page's do not count): export_timeout, not printed", async () => {
    const { r, sent, count, pages } = standIn("draw-stuck", { limits: { timeoutMs: 2500 } });
    // The limit counts from the browser's start, which alone can use it up on a loaded machine (#207): made again then.
    const asked = () => sent.some((c) => c.method === "Target.closeTarget");
    let tries = 0;
    for (; tries < 3 && !asked(); tries++)
      expect(await r.render(job(mermaid("하나")))).toEqual({ ok: false, code: "export_timeout" });
    expect(asked()).toBe(true);
    expect(count.runs).toBe(tries);
    expect(pages()).toBeLessThanOrEqual(tries);
  });

  it("#216: a printed page that is not the document fails the export, drawn or not — one browser", async () => {
    const { r, count } = standIn("draw-other");
    expect(await r.render(job(mermaid("하나")))).toEqual({ ok: false, code: "export_failed" });
    expect(count.runs).toBe(1);
  });

  it("shutdown while drawing: the render fails, the one waiting never starts", async () => {
    const { r, sent, count } = standIn("draw-late", { limits: { concurrent: 1 } });
    const renders = [1, 2].map(() => r.render(job(mermaid("하나", "둘"))));
    await vi.waitFor(
      () => expect(sent.filter((c) => c.method === "Runtime.callFunctionOn")).toHaveLength(2),
      { timeout: 30_000 },
    );
    closeRenderers();
    expect(await Promise.all(renders)).toEqual([
      { ok: false, code: "export_failed" },
      { ok: false, code: "export_unavailable" },
    ]);
    expect(count.runs).toBe(1);
  });
});

describe(
  "no diagram to draw: the browser gets the very same document, in one page",
  { timeout: 60_000 },
  () => {
    it.each<[string, RenderJob]>([
      ["no block", job("# 제목\n\n- 항목\n\n```js\n1\n```")],
      ["a block never closed", job("앞\n\n```mermaid\nflowchart LR\n A --> B")],
      ["a report", job("# `제목`\n\n> 줄\n\n본문\n\n## 출처\n\n1. 가\n\n## 한계\n\n- 나", "markdown", true)],
      [
        "code that looks like a marked block",
        job('<pre data-diagram><code class="language-mermaid">x\n</code></pre>', "code"),
      ],
      [
        "an HTML page that has one",
        job('<pre data-diagram><code class="language-mermaid">x\n</code></pre>', "html"),
      ],
    ])("%s", async (_, j) => {
      const { r, pages } = standIn();
      expect(await printed(r, j)).toBe(j.doc.body);
      expect(pages()).toBe(1);
    });

    it("no bundle: the code of every block", async () => {
      const { r, pages } = standIn("draw", { diagrams: () => undefined });
      const j = job(mermaid("하나", "둘"));
      expect(await printed(r, j)).toBe(j.doc.body);
      expect(pages()).toBe(1);
    });
  },
);

describe("what is not a picture stays code, and the next block is drawn", { timeout: 60_000 }, () => {
  it.each([
    ["no answer", "NULL"],
    ["not well-formed", `BAD ${SVG("<text>x")}`],
    ["not an SVG", 'BAD <svg xmlns="http://www.w3.org/1999/xhtml"></svg>'],
    ["a document type", `BAD <!DOCTYPE svg [<!ENTITY a "b">]>${SVG("")}`],
    [
      "math",
      `BAD ${SVG('<foreignObject><math xmlns="http://www.w3.org/1998/Math/MathML"/></foreignObject>')}`,
    ],
    ["one character over 2,000,000", "SIZE 2000001"],
  ])("%s", async (_, source) => {
    const { r } = standIn();
    const [first, second] = blocks(await printed(r, job(mermaid(source, "다음"))));
    expect(first).toMatch(/^code (NULL|BAD|SIZE)/);
    expect(second).toBe("picture 다음");
  });

  it("an SVG of exactly 2,000,000 characters is a picture", async () => {
    const { r } = standIn();
    expect(blocks(await printed(r, job(mermaid("SIZE 2000000"))))).toEqual(["picture SIZE 2000000"]);
  });
});

describe(
  "the drawing stops at a limit: the pictures before it stay, the rest is code",
  { timeout: 60_000 },
  () => {
    it.each([
      ["an answer that comes too late is dropped", "draw-late"],
      ["one that never comes is not waited for", "draw-silent"],
    ])("time: %s, and what still runs is stopped", async (_, mode) => {
      const { r, sent, count } = standIn(mode, { limits: { drawMs: 3000 } });
      const html = await printed(r, job(mermaid("하나", "둘", "셋")));
      expect(blocks(html)).toEqual(["picture 하나", "code 둘", "code 셋"]);
      // The third is not even begun.
      expect(sent.filter((c) => c.method === "Runtime.callFunctionOn")).toHaveLength(2);
      expect(sent.filter((c) => c.method === "Runtime.terminateExecution").map((c) => c.sessionId)).toEqual([
        "s1",
      ]);
      expect(count.runs).toBe(1);
    });

    it("time: all of it used up by the page's opening — nothing is run in it", async () => {
      const { r, sent } = standIn("draw-open-late", { limits: { drawMs: 200 } }, { DRAW_LATE_MS: "500" });
      const j = job(mermaid("하나", "둘"));
      expect(await printed(r, j)).toBe(j.doc.body);
      expect(sent.some((c) => JSON.stringify(c).includes("BUNDLE"))).toBe(false);
    });

    it.each([
      ["1 ms before the end", 7999, ["picture 하나", "picture 둘", "picture 셋"]],
      ["to the end", 8000, ["picture 하나", "code 둘", "code 셋"]],
    ])("time: the server's own reading counts — %s", async (_, takes, expected) => {
      let clock = 0;
      let read = 0;
      const close = SaxesParser.prototype.close;
      vi.spyOn(SaxesParser.prototype, "close").mockImplementation(function (this: SaxesParser) {
        if (++read === 2) clock += takes;
        return close.call(this);
      });
      const { r } = standIn("draw", { limits: { drawMs: 8000 }, test: { now: () => clock } });
      const j = job(mermaid("하나", "둘", "셋"));
      const result = await r.render(j);
      vi.mocked(SaxesParser.prototype.close).mockRestore();
      expect(result.ok && blocks(result.body.toString("utf8"))).toEqual(expected);
    });

    it("time: over by the clock as finding pages is answered, its timer not run yet — no drawing page", async () => {
      let clock = 0;
      const { r, pages } = standIn("draw", { limits: { drawMs: 8000 }, test: { now: () => clock } });
      const send = vi.mocked(CdpPipe.prototype.send).getMockImplementation()!;
      vi.mocked(CdpPipe.prototype.send).mockImplementation(async function (
        this: CdpPipe,
        method,
        params,
        id,
      ) {
        const reply = await send.call(this, method, params, id);
        if (method === "Target.setDiscoverTargets") clock = 8000;
        return reply;
      });
      const j = job(mermaid("하나", "둘"));
      expect(await printed(r, j)).toBe(j.doc.body);
      expect(pages()).toBe(1);
    });

    it.each([
      ["math", `BAD ${SVG('<math xmlns="http://www.w3.org/1998/Math/MathML"/>')}`],
      ["a known value", `BAD ${SVG("<text><tspan>SynthLate</tspan><tspan>Value03</tspan></text>")}`],
    ])(
      "time: used up by the reading of a picture that is refused (%s) — the next is not begun",
      async (_, second) => {
        let clock = 0;
        let read = 0;
        const close = SaxesParser.prototype.close;
        vi.spyOn(SaxesParser.prototype, "close").mockImplementation(function (this: SaxesParser) {
          if (++read === 2) clock += 8000;
          return close.call(this);
        });
        closers.push(() => knownSecrets.remove("SynthLateValue03"));
        knownSecrets.add("SynthLateValue03");
        const { r, sent } = standIn("draw", { limits: { drawMs: 8000 }, test: { now: () => clock } });
        const result = await r.render(job(mermaid("하나", second, "셋")));
        vi.mocked(SaxesParser.prototype.close).mockRestore();
        expect(sent.filter((c) => c.method === "Runtime.callFunctionOn")).toHaveLength(2);
        expect(result.ok && blocks(result.body.toString("utf8")).map((b) => b.split(" ")[0])).toEqual([
          "picture",
          "code",
          "code",
        ]);
      },
    );

    it.each([
      ["exactly at it", ["SIZE 400", "SIZE 600"], "pp"],
      ["one over: that one and a small one after it", ["SIZE 400", "SIZE 601", "SIZE 200"], "pcc"],
      ["what is not used does not count", ["SIZE 400", `BAD ${SVG("x".repeat(500))}<`, "SIZE 600"], "pcp"],
    ])("size together: %s", async (_, sources, expected) => {
      const { r } = standIn("draw", { limits: { maxDrawnChars: 1000 } });
      const got = blocks(await printed(r, job(mermaid(...sources))));
      expect(got.map((b) => b[0]).join("")).toBe(expected);
    });
  },
);

describe("known values in a picture", { timeout: 60_000 }, () => {
  /** Registered until the test's end, or until it is taken out. */
  const register = (...values: string[]) => {
    for (const v of values) knownSecrets.add(v);
    const remove = () => values.forEach((v) => knownSecrets.remove(v));
    closers.push(remove);
    return remove;
  };

  it("checked against what was known when the PDF was asked for, however long it waits; without one: a picture", async () => {
    const { r } = standIn("draw", { limits: { concurrent: 1 } });
    const parts = `BAD ${SVG("<text><tspan>SynthWait</tspan><tspan>Value01</tspan></text>")}`;
    const md = mermaid(parts, "SynthWaitValue01", "깨끗함");
    const control = blocks(await printed(r, job(md)));
    expect(control).toEqual(["picture SynthWaitValue01", "picture SynthWaitValue01", "picture 깨끗함"]);
    const remove = register("SynthWaitValue01");
    const renders = [1, 2].map(() => printed(r, job(md)));
    remove();
    for (const html of await Promise.all(renders)) {
      const [first, ...rest] = blocks(html);
      expect(first).toMatch(/^code BAD/);
      // As written it is masked before anything is drawn, as the rest of the document.
      expect(rest).toEqual(["picture [숨김]", "picture 깨끗함"]);
    }
  });

  it("found in several forms; other text is not", () => {
    const known = new KnownText(["SynthTextValue02", "synth words-of three", "ab cd efg", "      \u200b  "]);
    for (const hit of [
      "x SynthTextValue02 y",
      "Synth\nText Va\u00adlue-02",
      "Syn\u200bthText\u00a0Value02",
      "synthwords-\nofthree",
      "ab c d-efg",
    ])
      expect(known.in(hit), hit).toBe(true);
    for (const miss of ["", "SynthTextValue0", "2SynthTextValue0", "synth words", "abcdef", "그냥 글"])
      expect(known.in(miss), miss).toBe(false);
  });

  it("an SVG's text: every label in order, character references read, its styles left out", () => {
    const svg = SVG(
      "<style>.a{fill:red}</style><title>제목</title><g><text>가&#65;<tspan>나</tspan></text></g><text><![CDATA[<다>]]></text>",
    );
    expect(svgText(svg)).toBe("제목가A나<다>");
  });
});

describe("the bundle of the app's build", () => {
  it("read when first asked for; none, or not exactly one: no diagrams", () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-dist-"));
    closers.push(() => fs.rmSync(dist, { recursive: true, force: true }));
    const bundle = diagramBundle(dist);
    expect(bundle()).toBeUndefined();
    const assets = path.join(dist, "assets");
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(assets, "index-0a1b.js"), "app");
    expect(bundle()).toBeUndefined();
    fs.writeFileSync(path.join(assets, "mermaid-frame-0a1b2c3d4e5f.js"), "one");
    fs.writeFileSync(path.join(assets, "mermaid-frame-ffffffffffff.js"), "two");
    expect(bundle()).toBeUndefined();
    fs.renameSync(path.join(assets, "mermaid-frame-ffffffffffff.js"), path.join(assets, "old.js"));
    expect(bundle()).toBe("one");
  });
});
