// @module-tag browser
// Every test here carries the tag `browser` (#377): in CI they run in the tagged shard, which alone installs the real
// Chrome Headless Shell — the other shards leave this file out by path, so it never loads there (see the CI check below).
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { type Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ARTIFACT_EXPORTS,
  CSRF_HEADER,
  diagramPalette,
  FinanceChartSpec,
  type ArtifactKind,
} from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import {
  browserArgs,
  CdpPipe,
  findBrowser,
  killLiveRenders,
  liveRenderCount,
  onRenderReapIncomplete,
  parseMessage,
  parsePs,
  psEncode,
  psEncodeBytes,
  psListing,
  type PsRun,
  reapAfterWatchdog,
  reapingRenderCount,
  releaseRenderDir,
  renderReaped,
  setRenderReapForTests,
  signalRender,
  trackRender,
  makeRenderDir,
  removeRenderDir,
  renderLockPath,
  SWEEP_PL,
  SWEEP_STOP_WAIT_MS,
  startRenderSweeps,
  WATCHDOG_EXIT,
  type Launched,
  type RenderDir,
  rendererSandbox,
  sandboxedLauncher,
  sweepRenderDirs,
  unsandboxedLauncher,
  watchdogPrefix,
  type Launcher,
} from "../src/artifacts/browser.js";
import {
  closeRenderers,
  DOCUMENT_URL,
  EXPORT_CODES,
  RENDER_EGRESS_HOSTS,
  RENDER_LIMITS,
  Renderer,
  exportDocument,
  type RenderJob,
  type RendererOptions,
  type RenderResult,
} from "../src/artifacts/export.js";
import { deckHtml } from "../src/artifacts/deck.js";
import { svgText } from "../src/artifacts/diagrams.js";
import { CDN_ALLOW_LIST } from "../src/artifacts/serve.js";
import { knownSecrets, scrubKnown } from "../src/secrets/known.js";
import { EXPORT_CODES as LOGGABLE_EXPORT_CODES } from "../src/observability/policy.js";
import { buildProfile, runIsolated, snapshot } from "../src/isolation/sandbox.js";
import { REPO_ROOT } from "../src/config.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { readPdf } from "./helpers/doc-parse.js";
import { start } from "./helpers/finance-chart-app.js";
import { buildDiagramBundle } from "./helpers/diagram-bundle.js";
import { FINANCE_TOOLS } from "@agentlee/mcp-tools/finance";
import { buildFinanceArtifacts, fetchDataset } from "../src/finance/chart.js";
import { FinanceService } from "../src/finance/service.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { fixtureFinanceWorker } from "../src/runtime/fake-finance.js";
import { encodeBody } from "../src/artifacts/store.js";

/**
 * PNG/PDF export (#51). The browser tests start the real Chrome Headless Shell from Playwright's cache: on macOS in
 * the real process sandbox (the production launcher), elsewhere (Linux CI) without it — every layer inside the
 * browser is the same, the kernel layer has its own macOS test. CI installs the shell (`ci.yml`); a developer
 * machine without it skips these (with a note), CI never does.
 */

const darwin = process.platform === "darwin";
const BROWSER = findBrowser();
if (!BROWSER && process.env.CI) throw new Error("CI must install the headless shell (playwright install)");
const PROD_LAUNCHER: Launcher = darwin ? sandboxedLauncher : unsandboxedLauncher;

const closers: (() => Promise<unknown>)[] = [];
// The cleanup has its own budget (#207): on a loaded machine removing a test's folders (one holds 40 000 files) took
// longer than the default 10 s.
afterEach(async () => {
  while (closers.length) await closers.pop()!();
}, 60_000);

/** "The app": a local server on 127.0.0.1 that records every request it gets (path and cookie header). */
const app = {
  port: 0,
  hits: [] as { url: string; cookie: string | undefined }[],
  server: undefined as http.Server | undefined,
};
beforeAll(async () => {
  app.server = http.createServer((req, res) => {
    app.hits.push({ url: req.url ?? "", cookie: req.headers.cookie });
    if (req.url === "/redirect-to-api")
      return void res.writeHead(302, { location: "/api/after-redirect" }).end();
    res
      .writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" })
      .end("APP-SECRET");
  });
  await new Promise<void>((r) => app.server!.listen(0, "127.0.0.1", () => r()));
  app.port = (app.server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => app.server!.close(() => r())));

/** The egress proxy's name resolution and upstream connections, recorded (nothing reaches the internet). */
function spyEgress() {
  const lookups: string[] = [];
  const connects: string[] = [];
  return {
    lookups,
    connects,
    egress: {
      lookup: async (host: string) => {
        lookups.push(host);
        return ["93.184.216.34"];
      },
      connect: (ip: string, port: number) => {
        connects.push(`${ip}:${port}`);
        // A port nothing listens on: the tunnel fails at once.
        return net.connect({ host: "127.0.0.1", port: 9 });
      },
    },
  };
}

/**
 * The tests' own budgets (#207), apart from the product's limits (`RENDER_LIMITS`): on a loaded CI runner one render
 * took longer than the product's 20 s cap, and one `ps` sample longer than its 2 s, so renders whose test is about
 * something else failed (`export_timeout` / `export_limit` where `ok` was asserted, or a navigation that never came).
 * Here a render is bounded by its test's own time limit instead; the limits themselves are tested with their own
 * values (the time limit, the watchdog's cap, the memory limit and its fail-closed rule). A test that sets a limit
 * keeps it.
 */
const TEST_RENDER_MS = 60_000;
const TEST_SAMPLE_MS = 15_000;
/** Tests that drive the real browser: room for a couple of renders at their own budget on a loaded machine (#207). */
const SLOW = { timeout: 120_000 };

function renderer(o: Partial<RendererOptions> = {}) {
  const spy = spyEgress();
  const blocked: string[] = [];
  const r = new Renderer({
    browser: BROWSER,
    launcher: PROD_LAUNCHER,
    egress: spy.egress,
    ...o,
    limits: { timeoutMs: TEST_RENDER_MS, sampleTimeoutMs: TEST_SAMPLE_MS, ...o.limits },
    test: { blocked: (u) => blocked.push(u), ...o.test },
  });
  closers.push(() => r.close());
  return { r, blocked, ...spy };
}

const chart = JSON.stringify({
  type: "bar",
  title: "월별 매출",
  labels: ["1월", "2월", "3월", "4월"],
  series: [
    { name: "매출", values: [3, 7, 5, 9] },
    { name: "비용", values: [2, 4, 4, 6] },
  ],
});
const job = (kind: ArtifactKind, content: string, format: "png" | "pdf"): RenderJob => ({
  format,
  doc: exportDocument(kind, "샘플", content)!,
  scripts: kind === "html",
});
const isPng = (b: Buffer) =>
  b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const pngSize = (b: Buffer) => ({ width: b.readUInt32BE(16), height: b.readUInt32BE(20) });
const isPdf = (b: Buffer) => b.subarray(0, 5).toString("latin1") === "%PDF-";
const ok = (r: RenderResult) => {
  if (!r.ok) throw new Error(`render failed: ${r.code}`);
  return r.body;
};

/** A made-up value; once a test registers it as a known secret it is taken out again when the test ends. */
function syntheticSecret() {
  const value = `Synthetic${crypto.randomUUID().replaceAll("-", "")}`;
  closers.push(async () => knownSecrets.remove(value));
  return value;
}
/** The text of a PDF, without white space (a line may be broken anywhere). */
const pdfText = async (pdf: Buffer) => (await readPdf(pdf)).text.replace(/\s+/g, "");

/**
 * Every way a document can ask for the app (loopback), the home network, metadata or another host. `outside: false`
 * (the control with every layer off) leaves out the addresses beyond this machine: with nothing in the way those
 * really go out, and an address that does not answer holds the page's load back (#207) — the control is about the
 * navigation to the app.
 */
function attackHtml(port: number, { outside = true } = {}) {
  const app = `http://127.0.0.1:${port}`;
  const far = (html: string) => (outside ? html : "");
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${app}/api/css">
<link rel="prefetch" href="${app}/api/prefetch">
<script src="${app}/api/script.js"></script>
</head><body><h1>공격 문서</h1>
<img src="${app}/api/img">${far(`<img src="http://10.0.0.1/x.png"><img src="http://192.168.1.1/x.png">
<img src="http://169.254.169.254/latest/meta-data/">`)}<img src="http://localhost:${port}/api/localhost">
<img src="http://[::1]:${port}/api/v6">${far(`<img src="https://example.org/public.png">`)}
<iframe src="${app}/api/frame"></iframe>
<script>
  fetch("${app}/api/conversations", { credentials: "include" }).catch(() => {});
  ${far(`fetch("http://10.0.0.1/api/x").catch(() => {});`)}
  navigator.sendBeacon && navigator.sendBeacon("${app}/api/beacon", "x");
  try { new WebSocket("ws://127.0.0.1:${port}/api/ws"); } catch (e) {}
  // CSP does not stop a document from navigating itself: the renderer must. (Its own code, called once the page has
  // loaded, see selfNavigation — not on a timer of its own.)
  window.go = () => setTimeout(() => { location.href = "${app}/api/nav"; });
</script></body></html>`;
}

/**
 * Polls until `cond()` holds; throws past `ms` (below the tests' render budget, so a wait that never ends fails the
 * render — `export_failed` — instead of leaving it, and the test, hanging).
 */
async function until(cond: () => boolean, ms = 25_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * A document that navigates itself (its `go()`), started by the test after the load, then waited for (#207). With
 * the document's own timer (e.g. 50 ms) the navigation raced the renderer: on a loaded machine it could land while the
 * renderer still waited for the fonts — "Inspected target navigated or closed", `export_failed` where `ok` was
 * asserted — or only after the capture, so the navigation the test was about never happened. Here the test calls
 * `go()` once the page is loaded and waits until the page asked for a URL ending in `suffix` (the renderer saw the
 * request: refused or let through), the main frame then showed another page (the error page, or the app when every
 * layer is off) and loaded it, and `also()` holds. The capture then takes a page that no longer changes — and that is
 * not the document, so the render fails (#216); `landed()` tells that from a wait that never ended.
 */
function selfNavigation(suffix: string, also: () => boolean = () => true) {
  let requested = false;
  let navigated = false;
  let loaded = false;
  let landed = false;
  return {
    /** The wait was over because all of that happened (a wait that timed out fails the render just the same, #216). */
    landed: () => landed,
    events: (method: string, params: Record<string, unknown>) => {
      if (method === "Fetch.requestPaused") {
        const url = (params.request as { url?: unknown } | undefined)?.url;
        if (typeof url === "string" && url.endsWith(suffix)) requested = true;
      } else if (method === "Page.frameNavigated") {
        const frame = params.frame as { parentId?: unknown; url?: unknown } | undefined;
        if (frame && frame.parentId === undefined && frame.url !== DOCUMENT_URL) navigated = true;
      } else if (method === "Page.loadEventFired" && navigated) loaded = true;
    },
    afterLoad: async (send: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => {
      // Per render (one renderer may render the document more than once).
      requested = navigated = loaded = landed = false;
      // `go()` navigates in a task of its own, after this reply.
      await send("Runtime.evaluate", { expression: "go()" });
      await until(() => requested && loaded && also());
      landed = true;
    },
  };
}

/** What a render of a document that left for another page must come to (#216). */
const NOT_THE_DOCUMENT = { ok: false, code: "export_failed" };

describe.skipIf(!BROWSER)("isolated renderer (real headless shell)", SLOW, () => {
  it("samples: a chart PNG and a document PDF (also table, markdown and code PDFs, and an SVG PNG)", async () => {
    const { r } = renderer();
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-export-sample-"));
    closers.push(async () => fs.rmSync(out, { recursive: true, force: true }));

    const png = ok(await r.render(job("chart", chart, "png")));
    expect(isPng(png)).toBe(true);
    // 800 CSS px at device scale 2, the content's own height (not a fixed viewport).
    expect(pngSize(png).width).toBe(1600);
    expect(pngSize(png).height).toBeGreaterThan(400);
    expect(pngSize(png).height).toBeLessThan(1200);
    fs.writeFileSync(path.join(out, "chart.png"), png);

    const doc = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>문서</title></head><body>
<h1>가족 여행 계획</h1><p>첫째 날: 바다</p><p id="s"></p>
<script>document.getElementById("s").textContent = "스크립트가 그린 줄";</script></body></html>`;
    const pdf = ok(await r.render(job("html", doc, "pdf")));
    expect(isPdf(pdf)).toBe(true);
    expect(pdf.toString("latin1")).toMatch(/\/Type\s*\/Page\b/);
    fs.writeFileSync(path.join(out, "document.pdf"), pdf);

    const table = JSON.stringify({ columns: ["종목", "가격"], rows: [["삼성전자", 70000]] });
    expect(isPdf(ok(await r.render(job("table", table, "pdf"))))).toBe(true);
    expect(isPdf(ok(await r.render(job("markdown", "# 제목\n\n- 항목 <b>굵게</b>", "pdf"))))).toBe(true);
    expect(isPdf(ok(await r.render(job("code", "print('hi')", "pdf"))))).toBe(true);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#2f6fb0"/></svg>`;
    expect(isPng(ok(await r.render(job("svg", svg, "png"))))).toBe(true);
    expect(fs.readdirSync(out).sort()).toEqual(["chart.png", "document.pdf"]);
  }, 180_000); // six real renders: their own budget on a loaded machine (#207)

  it("#706: a picture that ends at the height limit says so, the same picture as before; one as tall as the limit, or a PDF, does not", async () => {
    const { r } = renderer();
    const page = (height: number) =>
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"><div style="height:${height}px">x</div></body></html>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="7000"><rect width="800" height="7000" fill="#2f6fb0"/></svg>`;
    const limit = RENDER_LIMITS.maxHeight;
    for (const [what, kind, content, cut] of [
      ["as tall as the limit", "html", page(limit), false],
      ["a pixel taller", "html", page(limit + 1), true],
      ["a tall SVG", "svg", svg, true],
    ] as const) {
      const result = await r.render(job(kind, content, "png"));
      expect(pngSize(ok(result)), what).toEqual({ width: 1600, height: limit * 2 });
      expect(result.ok && !!result.cut, what).toBe(cut);
    }
    const pdf = await r.render(job("html", page(limit * 2), "pdf"));
    expect(isPdf(ok(pdf))).toBe(true);
    expect(pdf.ok && !!pdf.cut).toBe(false);
  }, 120_000); // four real renders: their own budget on a loaded machine (#207)

  it("#292: a registered value is not in the PDF; a document without one is drawn as before, its script too", async () => {
    const { r } = renderer();
    const value = syntheticSecret();
    knownSecrets.add(value);
    const masked = await pdfText(ok(await r.render(job("markdown", `before ${value} after`, "pdf"))));
    expect(masked).not.toContain(value);
    expect(masked).toMatch(/before.*after/);
    const html = `<!doctype html><p id="s">no script</p><script>document.getElementById("s").textContent = "drawn by script";</script>`;
    expect(await pdfText(ok(await r.render(job("html", html, "pdf"))))).toContain("drawnbyscript");
  });

  it("#402 C18: the largest chart (one year of candles, two bases, six indicators): stored under the limit, PNG and PDF within the product's time and height", async () => {
    const now = Date.parse("2026-11-14T10:00:00+09:00");
    const svc = new FinanceService(
      fixtureFinanceWorker(() => now),
      async () => ({ url: "http://127.0.0.1:9", port: 9 }),
      { now: () => now },
    );
    const build = async (symbol: string, currency: "KRW" | "USD") => {
      const ds = await fetchDataset(
        {
          symbols: [symbol],
          chart: "candle",
          range: "1y",
          currency,
          indicators: ["bollinger", "sma20", "sma50", "sma200", "rsi14", "macd"],
        },
        (tool, input) =>
          svc.run(
            FINANCE_TOOLS.find((t) => t.name === tool)!,
            input,
          ),
        () => true,
        now,
      );
      if (!ds.ok) throw new Error(ds.code);
      const b = buildFinanceArtifacts(ds.data);
      const stored = encodeBody("chart", { chart: b.chart.spec }, FinanceChartSpec).content;
      const table = encodeBody("table", { table: b.table.data }).content;
      for (const text of [stored, table]) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(512 * 1024);
      for (const set of [b.chart.spec, b.chart.spec.views![0]!])
        expect(set.overlays!.map((o) => !!o.band)).toEqual([true, false, false, false]);
      expect(b.chart.spec.panes).toHaveLength(2);
      return { b, stored };
    };
    const kr = await build("005930", "USD");
    const { b, stored } = await build("AAPL", "KRW"); // the larger of the two is the one drawn
    expect(stored.length).toBeGreaterThan(kr.stored.length);
    const { r } = renderer();
    const t0 = Date.now();
    const png = ok(await r.render(job("chart", stored, "png")));
    // The test's own budget is wider (#207); the product's 20 s is what it is measured against.
    expect(Date.now() - t0).toBeLessThan(RENDER_LIMITS.timeoutMs);
    expect(pngSize(png).height).toBeLessThanOrEqual(6000);
    // Taller than the same chart without the panels: both are in the picture.
    const plain = { ...b.chart.spec };
    delete plain.panes;
    const without = ok(await r.render(job("chart", JSON.stringify(plain), "png")));
    expect(pngSize(png).height - pngSize(without).height).toBeGreaterThan(400);
    const t1 = Date.now();
    const pdf = ok(await r.render(job("chart", stored, "pdf")));
    expect(Date.now() - t1).toBeLessThan(RENDER_LIMITS.timeoutMs);
    expect(isPdf(pdf)).toBe(true);
    const text = await pdfText(pdf);
    for (const name of ["RSI(14)", "MACD(12,26,9)", "신호선", "막대"]) expect(text).toContain(name);
    // The band's name: its button, its legend and the notes' line.
    expect(text.split("볼린저(20,2σ)").length - 1).toBeGreaterThanOrEqual(3);
  });

  it("#402 C18: a comparison of five over a year with RSI and MACD, asked of the tool and saved over HTTP: PNG and PDF within the product's time and height", async () => {
    const { r } = renderer();
    const { app: a, f } = await start(new RuntimeRegistry(), { renderer: r });
    const host = (
      a.mcp! as unknown as { host(): { runTool(n: string, i: unknown, s: unknown): Promise<unknown> } }
    ).host();
    const symbols = ["005930", "000660", "005380", "AAPL", "NVDA"];
    /** The stored chart's file, as its owner's browser gets it. */
    const save = async (input: object, formats: ("png" | "pdf")[]) => {
      const c = a.conversations!.create(f.users.owner.id);
      const made = (await host.runTool(
        "finance_chart",
        { symbols, range: "1y", ...input },
        { userId: f.users.owner.id, conversationId: c.id, runId: crypto.randomUUID() },
      )) as { ok: boolean; output: { chartArtifact: { artifactId: string } } };
      expect(made.ok, JSON.stringify(made)).toBe(true);
      const files: Buffer[] = [];
      for (const format of formats) {
        const t0 = Date.now();
        const res = await a.inject({
          url: `/a/${made.output.chartArtifact.artifactId}/v/1/${format}`,
          headers: { host: "localhost:3000", cookie: f.cookies.owner },
        });
        expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
        expect(Date.now() - t0).toBeLessThan(RENDER_LIMITS.timeoutMs);
        files.push(res.rawPayload);
      }
      return files;
    };
    const [png, pdf] = await save({ indicators: ["rsi14", "macd"] }, ["png", "pdf"]);
    const [without] = await save({}, ["png"]);
    expect(pngSize(png!).height).toBeLessThanOrEqual(6000);
    expect(pngSize(png!).height - pngSize(without!).height).toBeGreaterThan(6 * 200); // the six panels are in it
    const text = await pdfText(pdf!);
    expect(text).toContain("수익률비교·RSI·MACD");
    for (const symbol of symbols)
      expect(text).toContain(`${symbol}MACD(12,26,9)·${symbol.startsWith("0") ? "KRW" : "USD"}`);
    // The button, the panel's own name and the note.
    expect(text.split("RSI(14)").length - 1).toBeGreaterThanOrEqual(3);
  });

  it("an artifact asking for the app (127.0.0.1:<port>/api/…), private IPs, metadata or other hosts gets nothing", async () => {
    app.hits.length = 0;
    const wait = selfNavigation("/api/nav");
    const { r, blocked, lookups, connects } = renderer({ test: wait });
    for (const format of ["pdf", "png"] as const) {
      const res = await r.render(job("html", attackHtml(app.port), format));
      // The document asked for everything and went for the app last: it reached nothing, and what stands in its place
      // is not saved as it (#216).
      expect(wait.landed(), format).toBe(true);
      expect(res, format).toEqual(NOT_THE_DOCUMENT);
    }
    expect(app.hits).toEqual([]);
    expect(lookups).toEqual([]);
    expect(connects).toEqual([]);
    // The one request CSP cannot stop — the document navigating itself to the app — was refused by the renderer.
    expect(blocked).toContain(`http://127.0.0.1:${app.port}/api/nav`);
  });

  // Each network layer alone (the others off) stops the same document: no single mistake opens the way.
  describe("each layer alone", () => {
    /**
     * `reaches`: the navigation is expected to reach the app — the render waits for it to land. `outside`: see
     * `attackHtml`.
     */
    const run = async (o: Partial<RendererOptions>, { reaches = false, outside = true } = {}) => {
      app.hits.length = 0;
      const wait = selfNavigation("/api/nav", () => !reaches || app.hits.some((h) => h.url === "/api/nav"));
      const t = renderer({ ...o, test: { ...wait, ...o.test } });
      const html = attackHtml(app.port, { outside });
      expect(await t.r.render(job("html", html, "pdf"))).toEqual(NOT_THE_DOCUMENT);
      expect(wait.landed()).toBe(true);
      return { hits: app.hits.map((h) => h.url).sort(), ...t };
    };

    it("control: with every layer off and no sandbox, the document does reach the app (the probe works)", async () => {
      const { hits } = await run(
        {
          launcher: unsandboxedLauncher,
          test: { csp: false, intercept: false, proxy: false },
        },
        { reaches: true, outside: false },
      );
      // (Subresources are also held back by Chrome's own local-network rules; the navigation is not.)
      expect(hits).toContain("/api/nav");
    });

    it("CSP alone does not stop the document navigating itself to the app (why the other layers exist)", async () => {
      const { hits } = await run(
        { launcher: unsandboxedLauncher, test: { intercept: false, proxy: false } },
        { reaches: true },
      );
      expect(hits).toEqual(["/api/nav"]);
    });

    it("request interception alone", async () => {
      const { hits, blocked } = await run({
        launcher: unsandboxedLauncher,
        test: { csp: false, proxy: false },
      });
      expect(hits).toEqual([]);
      expect(blocked).toEqual(
        expect.arrayContaining([
          `http://127.0.0.1:${app.port}/api/conversations`,
          `http://127.0.0.1:${app.port}/api/nav`,
          "http://10.0.0.1/api/x",
          "http://169.254.169.254/latest/meta-data/",
          "https://example.org/public.png",
        ]),
      );
    });

    it("the egress proxy alone (loopback included: Chrome may not bypass it for 127.0.0.1 or localhost)", async () => {
      const { hits, lookups, connects } = await run({
        launcher: unsandboxedLauncher,
        test: { csp: false, intercept: false },
      });
      expect(hits).toEqual([]);
      // Only the CDN host may be resolved or reached; example.org, private and loopback addresses never are.
      expect(lookups.filter((h) => !RENDER_EGRESS_HOSTS.includes(h))).toEqual([]);
      expect(connects).toEqual([]);
    });

    it.skipIf(!darwin)(
      "the macOS process sandbox alone (no CSP, no interception, no proxy switch)",
      async () => {
        const { hits } = await run({
          launcher: sandboxedLauncher,
          test: { csp: false, intercept: false, proxy: false },
        });
        expect(hits).toEqual([]);
      },
      SLOW.timeout,
    );
  });

  it("the pinned CDN script is the one thing let through — to the proxy, which reaches its host only", async () => {
    const other = "https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js";
    const html = `<!doctype html><script src="${CDN_ALLOW_LIST[0]!.url}"></script><script src="${other}"></script><p>x</p>`;
    const { r, lookups } = renderer();
    expect((await r.render(job("html", html, "pdf"))).ok).toBe(true);
    expect([...new Set(lookups)]).toEqual(["cdn.jsdelivr.net"]);
    // Without CSP (which already refuses the other version), interception refuses it: same host, other path.
    const bare = renderer({ test: { csp: false } });
    expect((await bare.r.render(job("html", html, "pdf"))).ok).toBe(true);
    expect(bare.blocked).toContain(other);
    expect(bare.blocked).not.toContain(CDN_ALLOW_LIST[0]!.url);
  });

  it("no app cookies or session: empty fresh profile, two environment variables, nothing kept afterwards", async () => {
    const seen: { env: Record<string, string>; workDir: string; profileEntries: string[] }[] = [];
    const inside: unknown[] = [];
    const { r } = renderer({
      test: {
        launched: ({ env, workDir, args }) => {
          const profile = args.find((a) => a.startsWith("--user-data-dir="))!.split("=")[1]!;
          seen.push({ env, workDir, profileEntries: fs.readdirSync(profile) });
        },
        afterLoad: async (send) => {
          inside.push(await send("Storage.getCookies"));
          inside.push(await send("Runtime.evaluate", { expression: "location.href" }));
          inside.push(await send("Runtime.evaluate", { expression: "String(self.origin)" }));
        },
      },
    });
    const html = `<!doctype html><script>try { document.cookie = "planted=1"; } catch (e) {}</script><p>x</p>`;
    expect((await r.render(job("html", html, "pdf"))).ok).toBe(true);
    expect((await r.render(job("html", html, "pdf"))).ok).toBe(true);
    expect(seen).toHaveLength(2);
    for (const s of seen) {
      expect(Object.keys(s.env).sort()).toEqual(["HOME", "TMPDIR"]);
      expect(s.profileEntries).toEqual([]);
      expect(fs.existsSync(s.workDir)).toBe(false);
    }
    expect(seen[0]!.workDir).not.toBe(seen[1]!.workDir);
    // The browser's cookie jar is empty (the opaque-origin document cannot even plant one), and the page is the
    // fake document address — never the app's origin.
    expect(inside[0]).toEqual({ cookies: [] });
    expect(inside[3]).toEqual({ cookies: [] });
    expect(JSON.stringify(inside[1])).toContain(DOCUMENT_URL);
    // The same sandboxing CSP as the served original: an opaque origin.
    expect(inside[2]).toMatchObject({ result: { value: "null" } });
  });

  it("time limit: a document that never stops is killed (export_timeout), with its process", async () => {
    let pid: number | undefined;
    const launcher: Launcher = (s) => {
      const l = PROD_LAUNCHER(s);
      pid = l.child.pid;
      return l;
    };
    const { r } = renderer({ launcher, limits: { timeoutMs: 3000 } });
    const started = Date.now();
    const res = await r.render(job("html", "<!doctype html><script>for(;;){}</script>", "pdf"));
    expect(res).toEqual({ ok: false, code: "export_timeout" });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(alive(pid!)).toBe(false);
  });

  it("memory limit: above it the browser is killed (export_limit); unmeasurable counts as above (fail closed)", async () => {
    // An HTML document (its scripts get time to settle): the monitor samples while it renders.
    const doc = job("html", "<!doctype html><p>메모리</p>", "png");
    const small = renderer({ limits: { maxRssBytes: 20 * 1024 * 1024 } });
    expect(await small.r.render(doc)).toEqual({ ok: false, code: "export_limit" });
    const blind = renderer({ test: { probe: async () => [] } });
    expect(await blind.r.render(doc)).toEqual({ ok: false, code: "export_limit" });
    const fine = renderer();
    expect((await fine.r.render(job("chart", chart, "png"))).ok).toBe(true);
  });

  it("reply and file size limits, and at most `concurrent` renders at once", async () => {
    const big = renderer({ limits: { maxReplyBytes: 2000 } });
    expect(await big.r.render(job("chart", chart, "png"))).toEqual({ ok: false, code: "export_limit" });
    const file = renderer({ limits: { maxFileBytes: 100 } });
    expect(await file.r.render(job("chart", chart, "png"))).toEqual({ ok: false, code: "export_limit" });
    // One at a time, one more waits for the slot, the third is turned away.
    let running = 0;
    let most = 0;
    const counting: Launcher = (s) => {
      const l = PROD_LAUNCHER(s);
      most = Math.max(most, ++running);
      l.child.once("exit", () => running--);
      return l;
    };
    const one = renderer({ launcher: counting, limits: { concurrent: 1, queue: 1 } });
    const results = await Promise.all([1, 2, 3].map(() => one.r.render(job("chart", chart, "png"))));
    expect(results.map((r) => (r.ok ? "ok" : r.code))).toEqual(["ok", "ok", "export_busy"]);
    expect(most).toBe(1);
  });
});

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("renderer without a browser or a sandbox", () => {
  it("no browser → export_unavailable; the codes are exactly the loggable ones", async () => {
    const r = new Renderer({ browser: undefined });
    closers.push(() => r.close());
    expect(await r.render(job("chart", chart, "png"))).toEqual({ ok: false, code: "export_unavailable" });
    expect(new Set(EXPORT_CODES)).toEqual(LOGGABLE_EXPORT_CODES);
  });

  it.skipIf(darwin)(
    "off macOS the production launcher refuses (fail closed: export_unavailable)",
    async () => {
      const r = new Renderer({ browser: process.execPath, egress: spyEgress().egress });
      closers.push(() => r.close());
      expect(await r.render(job("chart", chart, "png"))).toEqual({ ok: false, code: "export_unavailable" });
    },
  );

  it("switches: one process, Chrome's sandbox off inside ours, every request to the proxy (loopback too)", () => {
    const a = browserArgs("/tmp/p", "http://127.0.0.1:1234");
    expect(a).toEqual(
      expect.arrayContaining([
        "--single-process",
        "--remote-debugging-pipe",
        "--user-data-dir=/tmp/p",
        "--proxy-server=http://127.0.0.1:1234",
        "--proxy-bypass-list=<-loopback>",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ]),
    );
    expect(a.some((x) => x.startsWith("--remote-debugging-port"))).toBe(false);
    expect(RENDER_EGRESS_HOSTS).toEqual(["cdn.jsdelivr.net"]);
  });

  it("finds the newest complete headless shell in a Playwright cache; EXPORT_BROWSER wins", () => {
    const cache = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-pw-")));
    const dir = (
      {
        "darwin-arm64": "chrome-headless-shell-mac-arm64",
        "darwin-x64": "chrome-headless-shell-mac-x64",
        "linux-x64": "chrome-headless-shell-linux64",
        "linux-arm64": "chrome-headless-shell-linux-arm64",
      } as Record<string, string | undefined>
    )[`${process.platform}-${process.arch}`];
    if (!dir) return;
    const mk = (rev: number, complete: boolean) => {
      const d = path.join(cache, `chromium_headless_shell-${rev}`, dir);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "chrome-headless-shell"), "");
      if (complete)
        fs.writeFileSync(path.join(cache, `chromium_headless_shell-${rev}`, "INSTALLATION_COMPLETE"), "");
      return path.join(d, "chrome-headless-shell");
    };
    mk(1200, true);
    const newest = mk(1254, true);
    mk(1300, false);
    expect(findBrowser(undefined, cache)).toBe(newest);
    expect(findBrowser("/nope/chrome", cache)).toBeUndefined();
    expect(findBrowser(newest, path.join(cache, "none"))).toBe(newest);
    expect(findBrowser(undefined, path.join(cache, "none"))).toBeUndefined();
  });
});

// Their own budget (#207): setting up the app and a family (password hashing) took longer than the default 5 s on a
// loaded machine.
describe("export routes (#51)", { timeout: 30_000 }, () => {
  async function setup(render: (j: RenderJob) => Promise<RenderResult>, env: Record<string, string> = {}) {
    const lines: Record<string, unknown>[] = [];
    const logStream = new Writable({
      write(chunk, _e, cb) {
        for (const l of String(chunk).split("\n").filter(Boolean)) lines.push(JSON.parse(l));
        cb();
      },
    });
    const jobs: RenderJob[] = [];
    const a = await buildApp(loadConfig({ NODE_ENV: "test", ...env }), {
      db: createTestDb(),
      logStream,
      renderer: {
        render: async (j) => {
          jobs.push(j);
          return render(j);
        },
      },
    });
    closers.push(() => a.close());
    const f = await createFamily(a);
    const c = a.conversations!.create(f.users.owner.id);
    const scope = { userId: f.users.owner.id, conversationId: c.id, runId: crypto.randomUUID() };
    const mk = (kind: ArtifactKind, body: Record<string, unknown>) =>
      a.artifacts!.create(scope, { kind, title: "비밀 제목 SECRET-TITLE", ...body }).artifact.id;
    return { a, f, lines, jobs, mk };
  }
  const get = (a: Awaited<ReturnType<typeof buildApp>>, url: string, cookie?: string) =>
    a.inject({ url, headers: { host: "localhost:3000", ...(cookie ? { cookie } : {}) } });

  it("owner only; the renderer gets the stored version — never the request, its cookie or session", async () => {
    const { a, f, jobs, lines, mk } = await setup(async (j) => ({
      ok: true,
      body: Buffer.from(j.format === "png" ? "PNGDATA" : "%PDF-1.7"),
      type: j.format === "png" ? "image/png" : "application/pdf",
    }));
    const id = mk("chart", { chart: JSON.parse(chart) });
    for (const format of ["png", "pdf"]) {
      const url = `/a/${id}/v/1/${format}`;
      expect((await get(a, url, f.cookies.stranger)).statusCode, url).toBe(403);
      expect((await get(a, url, f.cookies.admin)).statusCode, url).toBe(403);
      expect((await get(a, url, f.cookies.shared)).statusCode, url).toBe(403);
      expect((await get(a, url)).statusCode, url).toBe(401);
      const r = await get(a, url, f.cookies.owner);
      expect(r.statusCode).toBe(200);
      expect(r.headers["content-type"]).toBe(format === "png" ? "image/png" : "application/pdf");
      expect(r.headers["content-disposition"]).toMatch(new RegExp(`^attachment; filename=".*\\.${format}"`));
      expect(r.headers["content-security-policy"]).toMatch(/^sandbox allow-scripts; default-src 'none'/);
      expect(r.headers["cache-control"]).toBe("no-store");
    }
    // Refused callers never reached the renderer.
    expect(jobs.map((j) => j.format)).toEqual(["png", "pdf"]);
    const token = decodeURIComponent(f.cookies.owner.split("=")[1]!.split(";")[0]!);
    for (const j of jobs) {
      expect(Object.keys(j).sort()).toEqual(["doc", "format", "scripts"]);
      expect(JSON.stringify(j)).not.toContain(token);
      expect(j.scripts).toBe(false);
    }
    // The log line: fixed codes only — no title, no content.
    const logged = lines.filter((l) => l.msg === "artifact.exported");
    expect(logged.map((l) => [l.exportFormat, l.exportCode])).toEqual([
      ["png", "export_ok"],
      ["pdf", "export_ok"],
    ]);
    expect(JSON.stringify(lines)).not.toContain("SECRET-TITLE");
  });

  it("formats per kind (404 otherwise), unknown versions 404, failures as statuses with a fixed code", async () => {
    let next: RenderResult = { ok: true, body: Buffer.from("x"), type: "application/pdf" };
    const { a, f, jobs, mk } = await setup(async () => next);
    const ids: Record<ArtifactKind, string> = {
      chart: mk("chart", { chart: JSON.parse(chart) }),
      svg: mk("svg", { content: "<svg xmlns='http://www.w3.org/2000/svg'></svg>" }),
      html: mk("html", { content: "<p>x</p>" }),
      table: mk("table", { table: { columns: ["a"], rows: [["b"]] } }),
      markdown: mk("markdown", { content: "# x" }),
      code: mk("code", { content: "x", language: "python" }),
      document: mk("document", { document: { fileId: "f1", name: "a.pdf", mimeType: "application/pdf" } }),
    };
    for (const [kind, id] of Object.entries(ids) as [ArtifactKind, string][])
      for (const format of ["png", "pdf"] as const) {
        const want = ARTIFACT_EXPORTS[kind].includes(format) ? 200 : 404;
        expect(
          (await get(a, `/a/${id}/v/1/${format}`, f.cookies.owner)).statusCode,
          `${kind} ${format}`,
        ).toBe(want);
      }
    expect(jobs.find((j) => j.doc.body.includes("<p>x</p>"))?.scripts).toBe(true);
    for (const v of ["2", "0", "x"])
      expect((await get(a, `/a/${ids.chart}/v/${v}/png`, f.cookies.owner)).statusCode).toBe(404);
    const statuses: Record<string, number> = {
      export_unavailable: 503,
      export_busy: 503,
      export_timeout: 504,
      export_limit: 413,
      export_failed: 502,
    };
    for (const [code, status] of Object.entries(statuses)) {
      next = { ok: false, code } as RenderResult;
      const r = await get(a, `/a/${ids.chart}/v/1/png`, f.cookies.owner);
      expect(r.statusCode, code).toBe(status);
      expect(r.json()).toEqual({ error: code });
      if (code === "export_busy") expect(r.headers["retry-after"]).toBe("5");
    }
  });

  it("#292: PNG and PDF, the owner's and a public link's, are made from the same masked page the web answers", async () => {
    const { r } = echoRenderer();
    const { a, f, jobs, mk } = await setup((j) => r.render(j), { PUBLIC_LINKS_ENABLED: "1" });
    const secrets: string[] = [];
    const made = [];
    for (const kind of ["markdown", "chart"] as const) {
      const text = syntheticSecret();
      const id = mk(
        kind,
        kind === "chart"
          ? { title: "표본", chart: { ...JSON.parse(chart), title: text } }
          : { title: "표본", content: `${text}\n\n둘째 문단` },
      );
      const link = await a.inject({
        method: "POST",
        url: `/api/artifacts/${id}/public-links`,
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          [CSRF_HEADER]: "1",
          cookie: f.cookies.owner,
        },
        payload: { version: 1, expiresInDays: 7 },
      });
      expect(link.statusCode, link.body).toBe(201);
      // Only the page holds it — the stored text does not, so nothing before the page is made can mask it.
      const value = `>${text}`;
      secrets.push(value);
      closers.push(async () => knownSecrets.remove(value));
      made.push({ kind, id, value, path: link.json<{ path: string }>().path });
    }
    for (const s of secrets) knownSecrets.add(s);
    for (const { kind, id, value, path: link } of made)
      for (const [base, cookie] of [
        [`/a/${id}/v/1`, f.cookies.owner],
        [link, undefined],
      ] as const) {
        const page = await get(a, `${base}/download?format=html`, cookie);
        expect(page.statusCode).toBe(200);
        for (const format of ARTIFACT_EXPORTS[kind]) {
          const at = `${kind} ${format} ${cookie ? "owner" : "public"}`;
          const file = await get(
            a,
            cookie ? `${base}/${format}` : `${base}/download?format=${format}`,
            cookie,
          );
          expect(file.statusCode, at).toBe(200);
          const handed = file.rawPayload.toString("utf8");
          expect(jobs.at(-1)!.doc.body.includes(value), at).toBe(true);
          expect(handed.includes(value), at).toBe(false);
          expect(handed.includes("[숨김]"), at).toBe(true);
          expect(handed === scrubKnown(jobs.at(-1)!.doc.body, { tail: false }), at).toBe(true);
          expect(handed === page.body, at).toBe(true);
        }
      }
  });

  it("#706: a cut PNG: a header and `(일부)` before the title for everyone who may have it, no more said; any other file as before", async () => {
    let extra: { cut?: boolean } = {};
    const { a, f, mk } = await setup(
      async (j) => ({
        ok: true,
        body: Buffer.from("x"),
        type: j.format === "png" ? "image/png" : "application/pdf",
        ...extra,
      }),
      { PUBLIC_LINKS_ENABLED: "1" },
    );
    const headers = {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      [CSRF_HEADER]: "1",
      cookie: f.cookies.owner,
    };
    const post = async (url: string, payload: object) => {
      const r = await a.inject({ method: "POST", url, headers, payload });
      expect(r.statusCode, r.body).toBe(201);
      return r;
    };
    /** `name` as it is sent, percent-encoded: written out here, not made the way the server makes it. */
    const named = (name: string) => `filename*=UTF-8''${name}`;
    const mark = "%28%EC%9D%BC%EB%B6%80%29%20"; // "(일부) "
    const title = "%EA%B8%B4%20%EB%AC%B8%EC%84%9C"; // "긴 문서"
    /** One file as the owner, a family member and a visitor of the public link get it. */
    const everyone = async (kind: ArtifactKind, body: Record<string, unknown>) => {
      const id = mk(kind, body);
      const link = (await post(`/api/artifacts/${id}/public-links`, { version: 1 })).json<{ path: string }>();
      await post(`/api/artifacts/${id}/shares`, {
        target: { audience: "users", userIds: [f.users.shared.id] },
        mode: "snapshot",
      });
      return async (format: "png" | "pdf") => {
        const answers = [
          await get(a, `/a/${id}/v/1/${format}`, f.cookies.owner),
          await get(a, `/a/${id}/v/1/${format}`, f.cookies.shared),
          await get(a, `${link.path}/download?format=${format}`),
        ];
        for (const r of answers) expect(r.statusCode, r.body).toBe(200);
        return answers.map((r) => ({
          name: String(r.headers["content-disposition"]).split("; ")[2],
          header: r.headers["x-artifact-cut"],
          headers: Object.keys(r.headers).sort(),
        }));
      };
    };
    const html = await everyone("html", { title: "긴 문서", content: "<p>x</p>" });
    const before = await html("png");
    for (const none of [{ cut: false }, {}]) {
      extra = none;
      for (const r of await html("png"))
        expect(r).toMatchObject({ name: named(`${title}.png`), header: undefined });
    }
    for (const r of await html("pdf"))
      expect(r).toMatchObject({ name: named(`${title}.pdf`), header: undefined });
    const drawn = await everyone("chart", { title: "매출", chart: JSON.parse(chart) });
    for (const r of await drawn("png"))
      expect(r).toMatchObject({ name: named("%EB%A7%A4%EC%B6%9C.png"), header: undefined });

    extra = { cut: true };
    const now = await html("png");
    expect(now.map((r) => r.name)).toEqual(Array(3).fill(named(`${mark}${title}.png`)));
    // The public page runs no script that could read one: its answer has no header for it.
    expect(now.map((r) => r.header)).toEqual(["1", "1", undefined]);
    expect(now.map((r) => r.headers.filter((h) => h !== "x-artifact-cut"))).toEqual(
      before.map((r) => r.headers),
    );

    // The mark stays when a long title is cut.
    const long = await everyone("svg", {
      title: "가".repeat(130),
      content: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });
    for (const r of await long("png")) expect(r.name).toBe(named(`${mark}${"%EA%B0%80".repeat(95)}.png`));

    // The name is checked once it is complete (#292; a colon is replaced in it only). One that holds a registered value,
    // in the title or reaching from the mark into it, goes as the fixed name, without the mark.
    const id = crypto.randomUUID();
    const secret = await everyone("html", { title: `synthetic:${id}`, content: "<p>x</p>" });
    const marked = `${mark}synthetic_${id}.png`;
    for (const r of await secret("png")) expect(r.name).toBe(named(marked));
    for (const value of [`synthetic_${id}`, `부) synthetic_${id}`]) {
      knownSecrets.add(value);
      try {
        for (const r of await secret("png"))
          expect(r.name === named("artifact.png"), value.slice(0, 4)).toBe(true);
      } finally {
        knownSecrets.remove(value);
      }
    }
  });

  it("#183: the owner, a family member with the version and a public link get one document, its diagrams marked; another version: 403", async () => {
    const { a, f, jobs, mk } = await setup(
      async () => ({ ok: true, body: Buffer.from("%PDF-1.7"), type: "application/pdf" }),
      { PUBLIC_LINKS_ENABLED: "1" },
    );
    const content = (v: number) => `# ${v}\n\n\`\`\`mermaid\nflowchart LR\n A --> B${v}\n\`\`\`\n`;
    const id = mk("markdown", { title: "표본", content: content(1) });
    const post = async (url: string, payload: object) => {
      const headers = {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        cookie: f.cookies.owner,
      };
      const r = await a.inject({ method: "POST", url, headers, payload });
      expect(r.statusCode, r.body).toBe(201);
      return r;
    };
    const link = await post(`/api/artifacts/${id}/public-links`, { version: 1, expiresInDays: 7 });
    await post(`/api/artifacts/${id}/shares`, {
      target: { audience: "users", userIds: [f.users.shared.id] },
      mode: "snapshot",
    });
    const scope = {
      userId: f.users.owner.id,
      conversationId: a.artifacts!.get(id)!.conversationId!,
      runId: crypto.randomUUID(),
    };
    a.artifacts!.update(scope, id, { content: content(2) });

    expect((await get(a, `/a/${id}/v/1/pdf`, f.cookies.owner)).statusCode).toBe(200);
    expect((await get(a, `/a/${id}/v/1/pdf`, f.cookies.shared)).statusCode).toBe(200);
    expect((await get(a, `${link.json<{ path: string }>().path}/download?format=pdf`)).statusCode).toBe(200);
    expect(jobs).toHaveLength(3);
    expect(jobs[0]!.doc).toMatchObject({ diagrams: true });
    expect(jobs[0]!.doc.body).toContain("<pre data-diagram>");
    for (const j of jobs) expect(j).toEqual(jobs[0]);
    expect((await get(a, `/a/${id}/v/2/pdf`, f.cookies.shared)).statusCode).toBe(403);
    expect((await get(a, `/a/${id}/v/1/pdf`, f.cookies.stranger)).statusCode).toBe(403);
    expect(jobs).toHaveLength(3);
  });

  it("#292: a value that leaves the registry while a render waits for its slot is masked all the same", async () => {
    const { r } = echoRenderer({ concurrent: 1 });
    const value = syntheticSecret();
    knownSecrets.add(value);
    const renders = [1, 2].map(() => r.render(job("markdown", `앞 ${value} 뒤`, "pdf")));
    knownSecrets.remove(value);
    for (const result of await Promise.all(renders)) {
      const handed = ok(result).toString("utf8");
      expect(handed.includes(value)).toBe(false);
      expect(handed).toContain("앞 [숨김] 뒤");
    }
  });

  it("#292: with nothing to mask the browser gets the very same document, whatever is registered", async () => {
    const { r } = echoRenderer();
    knownSecrets.add(syntheticSecret());
    for (const j of [
      job("markdown", "# 제목\n\n- 항목", "pdf"),
      job("chart", chart, "png"),
      job("html", "<p id=s></p><script>s.textContent = 'x'</script>", "pdf"),
    ])
      expect(ok(await r.render(j)).toString("utf8")).toBe(j.doc.body);
  });

  it("the test environment has no browser by default: export_unavailable", async () => {
    const a = await buildApp(loadConfig({ NODE_ENV: "test" }), { db: createTestDb() });
    closers.push(() => a.close());
    const f = await createFamily(a);
    const c = a.conversations!.create(f.users.owner.id);
    const scope = { userId: f.users.owner.id, conversationId: c.id, runId: crypto.randomUUID() };
    const id = a.artifacts!.create(scope, { kind: "chart", title: "t", chart: JSON.parse(chart) }).artifact
      .id;
    const r = await get(a, `/a/${id}/v/1/png`, f.cookies.owner);
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: "export_unavailable" });
  });
});

const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "export");

describe("the DevTools pipe is untrusted: a broken or hostile browser fails its render, never the server", () => {
  it("message shapes: only objects with a positive integer id (reply) or a string method (event)", () => {
    for (const bad of [
      "null",
      "[1]",
      '"x"',
      "1",
      "{oops",
      "{}",
      '{"id":"1","result":{}}',
      '{"id":0,"result":{}}',
      '{"id":1.5,"result":{}}',
      '{"id":1,"method":"x"}',
      '{"method":5}',
      '{"method":"x","params":null}',
      '{"method":"x","params":[1]}',
      '{"id":1,"result":"x"}',
      '{"method":"x","sessionId":7}',
    ])
      expect(parseMessage(bad), bad).toBeUndefined();
    expect(parseMessage('{"id":3,"result":{"a":1}}')).toEqual({ id: 3, result: { a: 1 } });
    expect(parseMessage('{"method":"E","sessionId":"s","params":{}}')).toEqual({
      method: "E",
      sessionId: "s",
      params: {},
    });
  });

  it("in a separate Node process: closed before the navigation reply, malformed JSON, null, wrong id type, an unknown id, bad params, a bad reply, an oversized reply, a hang — the host survives, the browser is gone, the folder removed", () => {
    const modes = [
      "ok",
      "close-before-navigate",
      "null",
      "badjson",
      "array",
      "wrong-id",
      "unknown-id",
      "bad-result",
      "bad-reply",
      "bad-params",
      "huge",
      "hang",
      // #216: refused on the navigation's reply, while the load event is still waited for.
      "navigate-none-noload",
    ];
    const r = spawnSync(
      path.join(REPO_ROOT, "node_modules/.bin/tsx"),
      ["--conditions=development", path.join(FIXTURES, "host.ts"), ...modes],
      { encoding: "utf8", cwd: REPO_ROOT, timeout: 60_000 },
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const { out, leftovers } = JSON.parse(r.stdout) as {
      out: Record<string, { result: string; alive: boolean; signal: string | null; order: string[] }>;
      leftovers: string[];
    };
    expect(leftovers).toEqual([]);
    const want: Record<string, string> = {
      ok: "ok:%PDF-fake",
      huge: "export_limit",
      hang: "export_timeout",
    };
    for (const m of modes) {
      expect(out[m]!.result, m).toBe(want[m] ?? "export_failed");
      expect(out[m]!.alive, m).toBe(false);
      // A broken browser is killed at once — its group's SIGKILL comes before any polite `Browser.close` is tried —
      // and ends by that signal (asked to close, the stand-in would answer and exit by itself). Checked by order and
      // signal, not by a time a loaded machine stretches (#207). A good one is asked to close first; one that ended
      // by itself is not killed.
      const o = out[m]!.order;
      if (m === "ok") expect(o[0], m).toBe("close");
      else if (m !== "close-before-navigate") expect(o[0], `${m}: ${o.join(",")}`).toBe("kill");
      if (m === "ok" || m === "close-before-navigate") expect(out[m]!.signal, m).toBeNull();
      else expect(out[m]!.signal, m).toBe("SIGKILL");
    }
  }, 90_000);
});

/** Whether any process of group `pgid` still exists. */
function groupAlive(pgid: number) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Polls `done` every 50 ms for at most `ms`; true once it holds. */
async function within(ms: number, done: () => boolean) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (done()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return done();
}

/**
 * Groups this file started (hosts, watchdogs with their browsers, holders) and has not yet seen gone: killed after
 * each test.
 * A group is taken off the list as soon as it is confirmed gone (`gone`), so a reused id is never signalled. Nothing
 * is matched by name.
 */
const startedGroups = new Set<number>();
const track = (l: Launched) => {
  startedGroups.add(l.child.pid!);
  return l;
};
/**
 * How long a test waits for something it caused to be over (a group gone, a folder removed, a lock free). Generous on
 * purpose (#207): what these tests check is that it happens, not how fast a loaded machine gets to it — the bounds
 * that are properties of their own (the time limit, the watchdog's cap, the sweep's stop) keep their own values.
 */
const SETTLE_MS = 15_000;
const gone = async (pgid: number, ms = SETTLE_MS) => {
  const ok = await within(ms, () => !groupAlive(pgid));
  if (ok) startedGroups.delete(pgid);
  return ok;
};
afterEach(() => {
  for (const g of startedGroups) {
    try {
      process.kill(-g, "SIGKILL");
    } catch {
      // gone
    }
  }
  startedGroups.clear();
});

const FAKE_JS = path.join(FIXTURES, "fake-browser.mjs");
/** The stand-in that never answers; it keeps the render's `--user-data-dir` (its identity for the reap, #215). */
const FAKE = (base: string[] = []) => [
  FAKE_JS,
  "orphan",
  ...base.filter((a) => a.startsWith("--user-data-dir=")),
];
/** The real renderer over a stand-in browser that gives back, as the file, the document it was handed (#292). */
function echoRenderer(limits: RendererOptions["limits"] = {}) {
  const r = new Renderer({
    browser: process.execPath,
    launcher: (s) => track(unsandboxedLauncher(s)),
    egress: spyEgress().egress,
    limits: { timeoutMs: TEST_RENDER_MS, settleMs: 0, ...limits },
    test: {
      args: (base) => [FAKE_JS, "echo", ...base.filter((x) => x.startsWith("--user-data-dir="))],
      probe: async () => [{ pid: 1, rss: 1 }],
    },
  });
  closers.push(() => r.close());
  return { r };
}
const freshRenderDir = () => {
  const d = makeRenderDir(os.tmpdir());
  closers.push(async () => removeRenderDir(d));
  return d;
};
/** The watchdog straight from the unsandboxed launcher, on a fresh folder (or one given). */
function watchdog(
  args: string[],
  o: { env?: Record<string, string>; deadlineSec?: number; browser?: string; dir?: RenderDir } = {},
) {
  const d = o.dir ?? freshRenderDir();
  const l = unsandboxedLauncher({
    browser: o.browser ?? process.execPath,
    args,
    env: o.env ?? {},
    workDir: d.workDir,
    lockFd: d.lockFd,
    proxyPort: 1,
    deadlineSec: o.deadlineSec ?? 30,
  });
  track(l);
  const exited = new Promise<number | null>((r) => l.child.once("exit", (code) => r(code)));
  return { ...d, l, exited };
}
/** The members of a group (`snapshot`: macOS process group, Linux session — the same set for a detached child). */
const members = async (pgid: number) => (await snapshot(pgid, 2000, true)).map((p) => p.pid);
/** A file a stand-in browser writes its pid to (`PIDFILE`), and that pid once written. */
function pidFile() {
  const f = path.join(fs.realpathSync(os.tmpdir()), `agentlee-pid-${crypto.randomUUID()}`);
  closers.push(async () => fs.rmSync(f, { force: true }));
  return { f, pid: () => (fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) || undefined : undefined) };
}

describe("the browser never outlives its owner (#170)", () => {
  /**
   * A host process (`orphan-host.ts`, its own process group, bounded) starts a render that never ends; once it
   * runs, the host is SIGKILLed — no `finally`, no exit hook, no timer of it runs again. The watchdog must kill the
   * browser's whole process group and remove the render folder and its lock by itself, within a bounded time.
   */
  async function orphan(mode: "fake" | "real") {
    const host = spawn(
      process.execPath,
      ["--import", "tsx", "--conditions=development", path.join(FIXTURES, "orphan-host.ts"), mode],
      { cwd: REPO_ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    startedGroups.add(host.pid!);
    let out = "";
    let err = "";
    host.stdout.on("data", (d: Buffer) => (out += d.toString()));
    host.stderr.on("data", (d: Buffer) => (err += d.toString()));
    let hostEnded = false;
    const exited = new Promise<void>((r) =>
      host.once("exit", () => {
        hostEnded = true;
        r();
      }),
    );
    // Starting the host (tsx) and its browser is setup, not the property: its own budget (#207 — over 30 s on a loaded
    // machine). The property is the time from the owner's SIGKILL to nothing left (below). A host that ends before it
    // is ready fails the test at once, with what it said.
    expect(await within(90_000, () => out.includes("\n") || hostEnded), err).toBe(true);
    expect(out.includes("\n") ? "" : `host ended before it was ready: ${err}`).toBe("");
    const info = JSON.parse(out.split("\n")[0]!) as {
      host: number;
      pgid: number;
      members: number[];
      workDir: string;
      spinning?: boolean;
    };
    startedGroups.add(info.pgid);
    expect(info.host).toBe(host.pid);
    // One group: the watchdog leads it, the browser is in it, running; the folder is locked.
    expect(info.members).toContain(info.pgid);
    expect(info.members.length).toBeGreaterThanOrEqual(2);
    expect(path.basename(info.workDir)).toMatch(/^agentlee-render-[A-Za-z0-9]{6}$/);
    expect(fs.existsSync(renderLockPath(info.workDir))).toBe(true);
    expect(groupAlive(info.pgid)).toBe(true);
    if (mode === "real") expect(info.spinning).toBe(true);

    const killedAt = Date.now();
    process.kill(host.pid!, "SIGKILL");
    await exited;
    expect(await gone(host.pid!)).toBe(true);
    expect(await gone(info.pgid)).toBe(true);
    expect(await within(SETTLE_MS, () => !fs.existsSync(info.workDir))).toBe(true);
    expect(fs.existsSync(renderLockPath(info.workDir))).toBe(false);
    for (const pid of info.members) expect(alive(pid), `pid ${pid}`).toBe(false);
    return Date.now() - killedAt;
  }

  it("SIGKILL of the owner: a stand-in browser that ignores pipe EOF is killed, group and folder gone", async () => {
    expect(await orphan("fake")).toBeLessThan(5000);
  }, 150_000);

  it.skipIf(!BROWSER)(
    "SIGKILL of the owner mid-render: the real headless shell (production launcher, its loop confirmed entered over DevTools) is gone too",
    async () => {
      expect(await orphan("real")).toBeLessThan(5000);
    },
    150_000,
  );

  /** A renderer over the stand-in browser that never answers; `launches` lists each started watchdog. */
  function orphanRenderer(o: Partial<RendererOptions> = {}) {
    const launches: { pgid: number; workDir: string; l: Launched }[] = [];
    const launcher: Launcher = (s) => {
      const l = unsandboxedLauncher(s);
      launches.push({ pgid: l.child.pid!, workDir: s.workDir, l });
      track(l);
      return l;
    };
    const r = new Renderer({
      browser: process.execPath,
      launcher,
      egress: spyEgress().egress,
      limits: { timeoutMs: 60_000 },
      ...o,
      test: { args: FAKE, probe: async () => [{ pid: 1, rss: 1 }] },
    });
    closers.push(() => r.close());
    return { r, launches };
  }

  it("the watchdog SIGKILLed alone (the server alive): the server reaps the browser at once (by pid, #215)", async () => {
    const { r, launches } = orphanRenderer();
    const before = liveRenderCount();
    const pending = r.render(job("markdown", "x", "pdf"));
    // Until the browser runs under the watchdog (two members of the one group).
    let seen: number[] = [];
    expect(
      await within(10_000, () => {
        if (launches[0]) void members(launches[0].pgid).then((m) => (seen = m));
        return seen.length >= 2;
      }),
    ).toBe(true);
    const { pgid, workDir } = launches[0]!;
    process.kill(pgid, "SIGKILL"); // the watchdog only
    expect(await pending).toEqual({ ok: false, code: "export_failed" });
    expect(await gone(pgid)).toBe(true);
    for (const pid of seen) expect(alive(pid), `pid ${pid}`).toBe(false);
    // The folder goes once the reap (#215) has confirmed the render's processes gone.
    expect(await within(SETTLE_MS, () => !fs.existsSync(workDir))).toBe(true);
    expect(fs.existsSync(renderLockPath(workDir))).toBe(false);
    expect(liveRenderCount()).toBe(before);
  }, 30_000);

  /** A render whose stand-in browser records its pid, and something done to it right after the spawn. */
  async function rightAfterSpawn(act: (l: Launched) => void) {
    const p = pidFile();
    const launches: { l: Launched; workDir: string }[] = [];
    const launcher: Launcher = (s) => {
      const l = track(unsandboxedLauncher({ ...s, env: { ...s.env, PIDFILE: p.f } }));
      launches.push({ l, workDir: s.workDir });
      act(l); // before the watchdog has even run: no readiness of any kind
      return l;
    };
    const r = new Renderer({
      browser: process.execPath,
      launcher,
      egress: spyEgress().egress,
      limits: { timeoutMs: 60_000 },
      test: { args: FAKE, probe: async () => [{ pid: 1, rss: 1 }] },
    });
    closers.push(() => r.close());
    expect((await r.render(job("markdown", "x", "pdf"))).ok).toBe(false);
    const { l, workDir } = launches[0]!;
    expect(await gone(l.child.pid!)).toBe(true);
    // The browser either never started or is gone — and does not turn up later either.
    await new Promise((done) => setTimeout(done, 500));
    const pid = p.pid();
    if (pid) expect(alive(pid), `browser ${pid}`).toBe(false);
    expect(fs.existsSync(workDir)).toBe(false);
  }

  it("shutdown right after the spawn (before any readiness) leaves no browser", async () => {
    for (let i = 0; i < 5; i++) await rightAfterSpawn(() => void closeRenderers());
  }, 60_000);

  it("the watchdog killed right after the spawn leaves no browser", async () => {
    for (let i = 0; i < 5; i++) await rightAfterSpawn((l) => process.kill(l.child.pid!, "SIGKILL"));
  }, 60_000);

  it("the group is signalled at most once per render: shutdown right after the spawn, or the time limit", async () => {
    const kill = vi.spyOn(process, "kill");
    try {
      const signals = (pgid: number) =>
        kill.mock.calls.filter(([p, sig]) => p === -pgid && sig === "SIGKILL").length;
      // Shut down right after the spawn: `killLiveRenders`, then the render's own failure path — one signal.
      let first: Launched | undefined;
      const r1 = new Renderer({
        browser: process.execPath,
        launcher: (sp) => {
          first = track(unsandboxedLauncher(sp));
          closeRenderers();
          return first;
        },
        egress: spyEgress().egress,
        test: { args: FAKE, probe: async () => [{ pid: 1, rss: 1 }] },
      });
      closers.push(() => r1.close());
      expect((await r1.render(job("markdown", "x", "pdf"))).ok).toBe(false);
      expect(await gone(first!.child.pid!)).toBe(true);
      expect(signals(first!.child.pid!)).toBe(1);
      // The time limit: its kill, then the failed render's kill — one signal.
      let second: Launched | undefined;
      const r2 = new Renderer({
        browser: process.execPath,
        launcher: (sp) => (second = track(unsandboxedLauncher(sp))),
        egress: spyEgress().egress,
        limits: { timeoutMs: 500 },
        test: { args: FAKE, probe: async () => [{ pid: 1, rss: 1 }] },
      });
      closers.push(() => r2.close());
      expect(await r2.render(job("markdown", "x", "pdf"))).toEqual({ ok: false, code: "export_timeout" });
      expect(await gone(second!.child.pid!)).toBe(true);
      await new Promise((done) => setTimeout(done, 200));
      expect(signals(second!.child.pid!)).toBe(1);
    } finally {
      kill.mockRestore();
    }
  }, 30_000);

  it("the group is signalled once even when the time limit and shutdown overlap", async () => {
    let l: Launched | undefined;
    const r = new Renderer({
      browser: process.execPath,
      launcher: (sp) => (l = track(unsandboxedLauncher(sp))),
      egress: spyEgress().egress,
      limits: { timeoutMs: 500 },
      test: { args: FAKE, probe: async () => [{ pid: 1, rss: 1 }] },
    });
    closers.push(() => r.close());
    const real = process.kill.bind(process);
    let overlapped = false;
    const kill = vi.spyOn(process, "kill").mockImplementation((p: number, sig?: string | number) => {
      const res = real(p, sig);
      // The time limit's signal: shut down right then, before the watchdog's exit is seen.
      if (!overlapped && l && p === -l.child.pid! && sig === "SIGKILL") {
        overlapped = true;
        closeRenderers();
      }
      return res;
    });
    try {
      expect((await r.render(job("markdown", "x", "pdf"))).ok).toBe(false);
      expect(overlapped).toBe(true);
      expect(kill.mock.calls.filter(([p, sig]) => p === -l!.child.pid! && sig === "SIGKILL")).toHaveLength(1);
    } finally {
      kill.mockRestore();
    }
    expect(await gone(l!.child.pid!)).toBe(true);
  }, 30_000);

  /**
   * #215: on macOS a group SIGKILL that lands while the watchdog is inside `fork` kills the watchdog and can miss the
   * child being made, which then execs the browser (PPID 1, same group). That kernel window cannot be hit on demand,
   * so the first group signal is made to miss exactly that way — it reaches the watchdog only — once the browser runs.
   * The reap by identity must still kill the browser; the group id itself is signalled once.
   */
  async function missedByTheFirstSignal(trigger: "shutdown" | "memory") {
    const p = pidFile();
    let pgid: number | undefined;
    let browserAfterMiss: boolean | undefined;
    const real = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((target: number, sig?: string | number) => {
      if (browserAfterMiss === undefined && pgid && target === -pgid && sig === "SIGKILL") {
        const res = real(pgid, "SIGKILL"); // the watchdog only: the browser is missed
        browserAfterMiss = alive(p.pid()!);
        return res;
      }
      return real(target, sig);
    });
    try {
      let running = false;
      let workDir = "";
      const r = new Renderer({
        browser: process.execPath,
        launcher: (s) => {
          const l = track(unsandboxedLauncher({ ...s, env: { ...s.env, PIDFILE: p.f } }));
          pgid = l.child.pid!;
          workDir = s.workDir;
          return l;
        },
        egress: spyEgress().egress,
        limits: { timeoutMs: 60_000 },
        test: {
          args: FAKE,
          // The memory limit, once the browser runs.
          probe: async () => [{ pid: 1, rss: trigger === "memory" && running ? 1 << 30 : 1 }],
        },
      });
      closers.push(() => r.close());
      const pending = r.render(job("markdown", "x", "pdf"));
      expect(await within(SETTLE_MS, () => !!p.pid() && alive(p.pid()!))).toBe(true);
      running = true;
      if (trigger === "shutdown") {
        closeRenderers();
        // Reaped in place, before any timer could run (an `exit` hook runs none).
        expect(kill.mock.calls.some(([t, sig]) => t === p.pid() && sig === "SIGKILL")).toBe(true);
      }
      expect((await pending).ok).toBe(false);
      expect(browserAfterMiss).toBe(true);
      expect(await within(SETTLE_MS, () => !alive(p.pid()!)), `browser ${p.pid()}`).toBe(true);
      expect(await gone(pgid!)).toBe(true);
      expect(await within(SETTLE_MS, () => reapingRenderCount() === 0)).toBe(true);
      expect(fs.existsSync(workDir)).toBe(false);
      expect(kill.mock.calls.filter(([t, sig]) => t === -pgid! && sig === "SIGKILL")).toHaveLength(1);
    } finally {
      kill.mockRestore();
    }
  }

  it("a browser the group signal missed (forked as it landed, #215) is reaped by identity: shutdown", async () => {
    await missedByTheFirstSignal("shutdown");
  }, 60_000);

  it("a browser the group signal missed (forked as it landed, #215) is reaped by identity: a limit", async () => {
    await missedByTheFirstSignal("memory");
  }, 60_000);

  it("missed browser, the watchdog's exit already seen, then the server exits (separate host, #215): shutdown takes the reap over", async () => {
    const p = pidFile();
    const host = spawn(
      process.execPath,
      ["--import", "tsx", "--conditions=development", path.join(FIXTURES, "reap-host.ts"), p.f],
      { cwd: REPO_ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    startedGroups.add(host.pid!);
    let out = "";
    let err = "";
    host.stdout.on("data", (d: Buffer) => (out += d.toString()));
    host.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const code = await new Promise<number | null>((r) => host.once("exit", (c) => r(c)));
    const info = JSON.parse(out.trim().split("\n").pop() || "{}") as {
      pgid?: number;
      browser?: number;
      browserAfterMiss?: boolean;
      watchdogExited?: boolean;
      reaping?: number;
      groupSignals?: number;
    };
    expect(code, err).toBe(0);
    if (info.pgid) startedGroups.add(info.pgid);
    // The order the bug needed: the browser outlived the one group signal, the watchdog's exit was seen (untracked
    // as live), and only then did the server exit — no reap timer of it ever ran.
    expect(info).toMatchObject({ browserAfterMiss: true, watchdogExited: true, reaping: 1, groupSignals: 1 });
    // The browser really ran (a positive pid, read before the limit fired) and that very process is gone.
    const browser = info.browser!;
    expect(browser).toBeGreaterThan(0);
    expect(p.pid()).toBe(browser);
    expect(await within(SETTLE_MS, () => !alive(browser)), `browser ${browser}`).toBe(true);
    expect(await gone(info.pgid!)).toBe(true);
  }, 60_000);

  describe("the reap signals by identity only, and completes only on an empty group (#215)", () => {
    /** Sleepers in groups of their own: stand-ins for whatever a listing shows. */
    const sleeper = () => {
      const c = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
      startedGroups.add(c.pid!);
      return c.pid!;
    };
    const restores: (() => void)[] = [];
    afterEach(() => {
      for (const r of restores.splice(0).reverse()) r(); // last first: each restores what was before it
      onRenderReapIncomplete(undefined);
    });
    const row = (pid: number, pgid: number, args: string, zombie = false) => ({ pid, pgid, zombie, args });
    /** A render being reaped after its watchdog's own end (no group signal: the group id is not ours). */
    /** A watchdog command line as spawned (a script with a new line and a tab) and as macOS `ps` prints it. */
    const spawned = (d: string) => [
      "/usr/bin/perl",
      "-e",
      "use strict;\n\tx();",
      "1",
      "30",
      d,
      "node",
      "fake.mjs",
    ];
    /** As this platform's `ps` prints it (macOS: `\\012\\011` for the new line and tab). */
    const printed = (d: string) => psEncode(spawned(d).join(" "))!;
    /** The browser executable these renders launched (argv[0] of their browser). */
    const CHROME = "/opt/chrome/chrome-headless-shell";
    const reapOf = (G: number, dir: RenderDir) => {
      const forget = trackRender(G, dir, { argv: spawned(dir.workDir), browser: CHROME });
      reapAfterWatchdog(G);
      forget();
    };
    const keptAndCleaned = (dir: RenderDir) => {
      releaseRenderDir(dir);
      expect(fs.existsSync(dir.workDir)).toBe(true);
      expect(fs.existsSync(renderLockPath(dir.workDir))).toBe(true);
      expect(dir.lockFd).toBe(-1);
      fs.rmSync(dir.workDir, { recursive: true, force: true });
      fs.rmSync(renderLockPath(dir.workDir), { force: true });
    };

    it("only exact arguments are ours: a reused group id, a look-alike path, another folder, a new render's process are never signalled — and keep the reap from completing", async () => {
      const dir = freshRenderDir();
      const d = dir.workDir;
      const G = 2_000_000_001; // the group id the listing claims
      const [
        foreign,
        elsewhere,
        prefixed,
        lookalike,
        logger,
        unreadable,
        message,
        almost,
        watchdogChild,
        browser,
      ] = [
        sleeper(),
        sleeper(),
        sleeper(),
        sleeper(),
        sleeper(),
        sleeper(),
        sleeper(),
        sleeper(),
        sleeper(),
        sleeper(),
      ];
      let rows = [
        row(foreign, G, "/bin/sleep 30"), // the group id reused by someone else
        row(elsewhere, 7, `${CHROME} --user-data-dir=${d}/profile`), // ours by its arguments, not in the group
        row(prefixed, G, `/bin/sh -c echo /archive${d}/profile`), // the path inside another argument
        row(lookalike, G, `${CHROME} --user-data-dir=${d}X/profile`), // another folder
        row(logger, G, `logger started --user-data-dir=${d}/profile`), // the switch inside a message: another program
        row(unreadable, G, "[chrome-headless-shell]"), // arguments ps could not read
        row(message, G, `logger render directory ${d} retained`), // the folder inside one argument
        row(almost, G, `/usr/bin/perl -e use strict; 1 30 ${d} node fake.mjs`), // not the command line spawned
        row(watchdogChild, G, printed(d)), // exactly the watchdog's (as a child it forked before exec)
        row(browser, G, `${CHROME} --single-process --user-data-dir=${d}/profile about:blank`),
      ];
      const incomplete: number[] = [];
      onRenderReapIncomplete((n) => incomplete.push(n));
      restores.push(setRenderReapForTests({ everyMs: 10, forMs: 1500, list: () => rows }));
      const kill = vi.spyOn(process, "kill");
      try {
        reapOf(G, dir);
        // A new render takes the same group id while the old reap still runs: the old one must leave it alone.
        const second = freshRenderDir();
        const forgetSecond = trackRender(G, second, { browser: CHROME });
        const newcomer = sleeper();
        rows = [...rows, row(newcomer, G, `${CHROME} --user-data-dir=${second.workDir}/profile`)];
        expect(await within(5000, () => !alive(watchdogChild) && !alive(browser))).toBe(true);
        // Confirmed gone and off the list before `afterEach` (each sleeper is a group of its own).
        for (const pid of [watchdogChild, browser]) expect(await gone(pid)).toBe(true);
        rows = rows.filter((r) => r.pid !== watchdogChild && r.pid !== browser);
        // Live members it cannot attribute stay in the group: never confirmed — given up at the deadline.
        expect(await within(5000, () => incomplete.length > 0)).toBe(true);
        expect(incomplete).toEqual([1]);
        const others = [
          foreign,
          elsewhere,
          prefixed,
          lookalike,
          logger,
          unreadable,
          message,
          almost,
          newcomer,
        ];
        for (const pid of others) expect(alive(pid), `pid ${pid}`).toBe(true);
        const signalled = kill.mock.calls.filter(([, sig]) => sig === "SIGKILL").map(([t]) => t);
        expect(signalled).not.toContain(-G); // after the watchdog's own end: no group signal
        for (const pid of others) expect(signalled).not.toContain(pid);
        keptAndCleaned(dir);
        forgetSecond();
      } finally {
        kill.mockRestore();
      }
    });

    it("an unattributable member alone (`[chrome-headless-shell]`): not signalled, never confirmed — folder and lock kept, counted", async () => {
      const dir = freshRenderDir();
      const G = 2_000_000_011;
      const unreadable = sleeper();
      restores.push(
        setRenderReapForTests({
          everyMs: 10,
          forMs: 300,
          list: () => [row(unreadable, G, "[chrome-headless-shell]")],
        }),
      );
      const incomplete: number[] = [];
      onRenderReapIncomplete((n) => incomplete.push(n));
      reapOf(G, dir);
      await renderReaped(dir);
      expect(incomplete).toEqual([1]);
      expect(alive(unreadable)).toBe(true);
      keptAndCleaned(dir);
    });

    it("complete only on a listing begun after the watchdog could fork no more, showing no live member at all", async () => {
      const dir = freshRenderDir();
      const d = dir.workDir;
      const G = 2_000_000_021;
      // The watchdog live (signalled by pid: still listed, not reaped), then a zombie, then nothing. Not forgotten:
      // its end is learnt from the listings alone (as under shutdown, which sees no exit event).
      const script = [[row(G, G, printed(d))], [row(G, G, "<defunct>", true)], [], []];
      let calls = 0;
      restores.push(setRenderReapForTests({ everyMs: 10, list: () => script[Math.min(calls++, 3)] }));
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        trackRender(G, dir, { argv: spawned(d) });
        signalRender(G);
        await renderReaped(dir);
        // 1: live leader (killed by pid); 2: leader a zombie — empty, but begun before its end was known; 3: empty.
        expect(calls).toBe(3);
        expect(kill.mock.calls.filter(([t]) => t === G)).toHaveLength(1);
        expect(kill.mock.calls.filter(([t]) => t === -G)).toHaveLength(1); // the one group signal, while live
      } finally {
        kill.mockRestore();
      }
      // Confirmed: the reap is over, nothing tracked any more.
      expect(reapingRenderCount()).toBe(0);
      expect(liveRenderCount()).toBe(0);
    });

    it("the deadline bounds each step: a listing that comes back past it ends the reap — no kill, folder kept, counted", async () => {
      const dir = freshRenderDir();
      const G = 2_000_000_003;
      const target = sleeper();
      const budgets: number[] = [];
      restores.push(
        setRenderReapForTests({
          everyMs: 10,
          forMs: 150,
          list: (ms) => {
            budgets.push(ms);
            const end = performance.now() + 200; // slower than the whole budget
            while (performance.now() < end) {
              // busy
            }
            return [row(target, G, `${CHROME} --user-data-dir=${dir.workDir}/profile`)];
          },
        }),
      );
      const incomplete: number[] = [];
      onRenderReapIncomplete((n) => incomplete.push(n));
      const kill = vi.spyOn(process, "kill");
      try {
        reapOf(G, dir);
        await renderReaped(dir);
        expect(incomplete).toEqual([1]);
        expect(budgets).toHaveLength(1);
        expect(budgets[0]!).toBeLessThanOrEqual(150); // the listing gets what is left, no more
        expect(kill.mock.calls.some(([t]) => t === target)).toBe(false);
        expect(alive(target)).toBe(true);
      } finally {
        kill.mockRestore();
      }
      keptAndCleaned(dir);
    });

    it("shutdown's deadline bounds it too: a slow listing → no kill after it, back within its budget, folder kept, counted", () => {
      const dir = freshRenderDir();
      const G = 2_000_000_005;
      const target = sleeper();
      const budgets: number[] = [];
      restores.push(
        setRenderReapForTests({
          shutdownMs: 100,
          list: (ms) => {
            budgets.push(ms);
            const end = performance.now() + 150;
            while (performance.now() < end) {
              // busy
            }
            return [row(target, G, `${CHROME} --user-data-dir=${dir.workDir}/profile`)];
          },
        }),
      );
      const incomplete: number[] = [];
      onRenderReapIncomplete((n) => incomplete.push(n));
      trackRender(G, dir, { browser: CHROME });
      const kill = vi.spyOn(process, "kill");
      try {
        const t0 = performance.now();
        killLiveRenders();
        expect(performance.now() - t0).toBeLessThan(400); // one listing past the budget, then nothing more
        expect(kill.mock.calls.some(([t]) => t === target)).toBe(false);
      } finally {
        kill.mockRestore();
      }
      expect(budgets).toHaveLength(1);
      expect(budgets[0]!).toBeLessThanOrEqual(100);
      expect(incomplete).toEqual([1]);
      expect(alive(target)).toBe(true);
      expect(fs.existsSync(dir.workDir)).toBe(true);
      expect(fs.existsSync(renderLockPath(dir.workDir))).toBe(true);
      fs.rmSync(dir.workDir, { recursive: true, force: true });
      fs.rmSync(renderLockPath(dir.workDir), { force: true });
    });

    it("a listing is only a whole `ps` run: a full buffer (ENOBUFS, status 0, tail cut), a signal or a cut last line is no listing — shutdown keeps the folder", () => {
      const G = 2_000_000_031;
      // What `ps` printed before its tail was cut: other processes only — the render's browser was in the lost tail.
      const head = "    1     1 Ss   /sbin/launchd\n  500   500 S    /usr/sbin/syslogd\n";
      const enobufs = Object.assign(new Error("spawnSync /bin/ps ENOBUFS"), { code: "ENOBUFS" });
      const runs: [string, PsRun][] = [
        ["ENOBUFS", { status: 0, signal: null, error: enobufs, stdout: head }],
        ["signal", { status: null, signal: "SIGTERM", stdout: head }],
        [
          "cut line",
          { status: 0, signal: null, stdout: `${head}  777   ${G} S    chrome --user-data-dir=/x` },
        ],
        ["failed", { status: 1, signal: null, stdout: head }],
      ];
      for (const [what, run] of runs) {
        expect(psListing(run), what).toBeUndefined();
        const dir = freshRenderDir();
        restores.push(setRenderReapForTests({ shutdownMs: 100, run: () => run }));
        const incomplete: number[] = [];
        onRenderReapIncomplete((n) => incomplete.push(n));
        trackRender(G, dir);
        killLiveRenders();
        expect(incomplete, what).toEqual([1]);
        expect(fs.existsSync(dir.workDir), what).toBe(true);
        expect(fs.existsSync(renderLockPath(dir.workDir)), what).toBe(true);
        fs.rmSync(dir.workDir, { recursive: true, force: true });
        fs.rmSync(renderLockPath(dir.workDir), { force: true });
        for (const r of restores.splice(0).reverse()) r(); // last first: each restores what was before it
      }
      // Control: the same output, whole, is a listing — and (the group gone) confirms the render.
      expect(psListing({ status: 0, signal: null, stdout: head })).toHaveLength(2);
      const dir = freshRenderDir();
      restores.push(
        setRenderReapForTests({ shutdownMs: 500, run: () => ({ status: 0, signal: null, stdout: head }) }),
      );
      const incomplete: number[] = [];
      onRenderReapIncomplete((n) => incomplete.push(n));
      trackRender(G, dir);
      killLiveRenders();
      expect(incomplete).toEqual([]);
      expect(fs.existsSync(dir.workDir)).toBe(false);
    });

    it("the watchdog's identity is its whole command line: the real `ps` row of a running watchdog matches what was spawned", async () => {
      const w = watchdog(FAKE());
      let row: { args: string } | undefined;
      expect(
        await within(10_000, () => {
          const r = spawnSync("/bin/ps", ["axww", "-o", "pid=,pgid=,stat=,args="], {
            encoding: "utf8",
            maxBuffer: 64 << 20,
            env: { LC_ALL: "C", LANG: "C" }, // as the reap runs it
          });
          row = psListing({ status: r.status, signal: r.signal, stdout: r.stdout })?.find(
            (x) => x.pid === w.l.child.pid,
          );
          return !!row;
        }),
      ).toBe(true);
      const expected = psEncode(w.l.child.spawnargs.join(" "));
      expect(row!.args).toBe(expected);
      // Stopped by its owner (stdin closed): a TERM could come before Perl has installed its handler.
      w.l.child.stdin!.end();
      expect(await w.exited).toBe(WATCHDOG_EXIT.stopped);
      expect(await gone(w.l.child.pid!)).toBe(true); // off the list before `afterEach`
    });

    it("psEncode (macOS): exactly what `ps` prints in the C locale — controls, DEL, C1, multibyte, backslash", () => {
      const mac = (t: string) => psEncode(t, "darwin");
      expect(mac("a\\z b\tc\nd\u0001\u007f")).toBe("a\\z b\\011c\\012d^A^?");
      expect(mac("\u0085")).toBe("M-BM^E"); // C1: its two UTF-8 bytes
      expect(mac("/opt/브라우저/chrome")).toBe("/opt/M-kM-8M^LM-kM^]M-<M-lM^ZM-0M-l\\240M^@/chrome"); // printed by ps
      expect(mac("é  ")).toBe("M-CM-) M-B\\240");
      // Different text never prints the same: a Korean path is not the ASCII path with `?` in its place.
      expect(mac("/opt/브라우저/chrome")).not.toBe(mac("/opt/????????????/chrome"));
      expect(mac("a\nb")).not.toBe(mac("a\tb"));
      expect(psEncode("x", "win32")).toBeUndefined(); // unknown platform: nothing attributed
      expect(psEncode("a\n\t\u007f가?", "linux")).toBe("a ..????"); // procps, as the byte-by-byte real `ps` test checks
    });

    it("long command lines are plain string work: a 657-byte Korean path in a 15 KB command line is matched at once", () => {
      const seg = "브라우저-폴더";
      let dir = "/t";
      while (Buffer.byteLength(dir) < 657) dir += `/${seg}`;
      const argv = [
        "/usr/bin/perl",
        "-e",
        "x\n".repeat(7000),
        "1",
        "30",
        dir,
        "/usr/bin/sandbox-exec",
        "-p",
        dir,
      ];
      expect(Buffer.byteLength(argv.join(" "))).toBeGreaterThan(15_000);
      const shown = psEncode(argv.join(" "))!;
      const t0 = performance.now();
      const G = 2_000_000_041;
      const rd = freshRenderDir();
      const forget = trackRender(G, rd, { argv, browser: dir });
      // Through the reap's own check: listed with that exact command line, it is ours (killed by pid, here a fake).
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        restores.push(
          setRenderReapForTests({
            shutdownMs: 100,
            list: () => [{ pid: 2_000_000_043, pgid: G, zombie: false, args: shown }],
          }),
        );
        killLiveRenders();
        expect(kill.mock.calls.some(([t]) => t === 2_000_000_043)).toBe(true);
      } finally {
        kill.mockRestore();
        forget();
        fs.rmSync(rd.workDir, { recursive: true, force: true });
        fs.rmSync(renderLockPath(rd.workDir), { force: true });
      }
      expect(performance.now() - t0).toBeLessThan(2000);
    });

    it("the browser's identity: its executable launched (as `ps` prints it) and the profile switch as a token", () => {
      const d = "/t/agentlee-render-AbC123";
      const G = 2_000_000_051;
      const exe = "/opt/브라우저/chrome";
      const rows = (args: string[]) =>
        args.map((a, i) => ({ pid: 2_000_000_100 + i, pgid: G, zombie: false, args: a }));
      const enc = (t: string) => psEncode(t)!;
      const listed = rows([
        enc(`${exe} --single-process --user-data-dir=${d}/profile about:blank`), // ours
        enc(`/opt/????????????/chrome --user-data-dir=${d}/profile`), // another executable (`?` in its path)
        enc(`/opt/나우저/chrome --user-data-dir=${d}/profile`),
        enc(`${exe}2 --user-data-dir=${d}/profile`),
        enc(`${exe} --user-data-dir=${d}/profileX`),
        enc(`${exe} x--user-data-dir=${d}/profile`),
        enc(`logger ${exe} --user-data-dir=${d}/profile`),
      ]);
      const dir: RenderDir = { workDir: d, lockFd: -1 };
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        restores.push(setRenderReapForTests({ shutdownMs: 50, list: () => listed }));
        trackRender(G, dir, { browser: exe });
        killLiveRenders();
        const signalled = new Set(kill.mock.calls.filter(([t]) => t > 0).map(([t]) => t));
        // Linux procps prints every non-ASCII byte as `?`: there the `?` path is indistinguishable (documented).
        const want =
          { darwin: [2_000_000_100], linux: [2_000_000_100, 2_000_000_101] }[process.platform as string] ??
          [];
        expect([...signalled].sort()).toEqual(want);
      } finally {
        kill.mockRestore();
      }
    });

    it("documented residuals (ps output is flattened and lossy): same group and exact profile token still required", () => {
      // macOS prints a non-ASCII path and the ASCII path spelling out its encoding the same way.
      expect(psEncode("/opt/é/chrome", "darwin")).toBe(psEncode("/opt/M-CM-)/chrome", "darwin"));
      const d = "/t/agentlee-render-ZzZ999";
      const G = 2_000_000_071;
      const listed = [
        `/opt/chrome Helper --user-data-dir=${d}/profile`, // another executable whose path begins "<browser> "
        `/opt/chrome Helper --user-data-dir=${d}/profile2`, // … without the exact token
        `/opt/chrome --user-data-dir=/t/agentlee-render-Other1/profile`, // the browser of another folder
      ].map((a, i) => ({ pid: 2_000_000_200 + i, pgid: G, zombie: false, args: psEncode(a)! }));
      const other = {
        pid: 2_000_000_210,
        pgid: G + 1,
        zombie: false,
        args: psEncode(`/opt/chrome --user-data-dir=${d}/profile`)!,
      };
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        restores.push(setRenderReapForTests({ shutdownMs: 50, list: () => [...listed, other] }));
        trackRender(G, { workDir: d, lockFd: -1 }, { browser: "/opt/chrome" });
        killLiveRenders();
        const signalled = [...new Set(kill.mock.calls.filter(([t]) => t > 0).map(([t]) => t))];
        // Pinned: the `chrome Helper` row with the exact token is taken for ours; nothing without the token or
        // outside the group is.
        expect(signalled).toEqual(
          process.platform === "darwin" || process.platform === "linux" ? [2_000_000_200] : [],
        );
      } finally {
        kill.mockRestore();
      }
    });

    it("a check that throws (a malformed row) is unattributed: the reap goes on and ends, nothing escapes", async () => {
      const dir = freshRenderDir();
      const G = 2_000_000_061;
      const bad = { pid: 2_000_000_063, pgid: G, zombie: false } as {
        pid: number;
        pgid: number;
        zombie: boolean;
        args: string;
      };
      Object.defineProperty(bad, "args", {
        get() {
          throw new Error("unreadable");
        },
      });
      restores.push(setRenderReapForTests({ everyMs: 10, forMs: 200, list: () => [bad] }));
      const incomplete: number[] = [];
      onRenderReapIncomplete((n) => incomplete.push(n));
      reapOf(G, dir);
      await renderReaped(dir);
      expect(incomplete).toEqual([1]);
      keptAndCleaned(dir);
      // And shutdown, synchronously.
      const dir2 = freshRenderDir();
      restores.push(setRenderReapForTests({ shutdownMs: 50, list: () => [bad] }));
      trackRender(G, dir2, { browser: CHROME });
      expect(() => killLiveRenders()).not.toThrow();
      expect(incomplete).toEqual([1, 1]);
      fs.rmSync(dir2.workDir, { recursive: true, force: true });
      fs.rmSync(renderLockPath(dir2.workDir), { force: true });
    });

    it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
      "real `ps` (as the reap runs it), byte by byte: every byte value 0x01–0xff in an argument prints as psEncodeBytes says",
      async () => {
        // Perl re-execs itself with one argument per byte, `[<hex>:<byte>]` (raw bytes: not necessarily UTF-8).
        const hex = Array.from({ length: 255 }, (_, i) => (i + 1).toString(16).padStart(2, "0"));
        const script =
          'my @a = map { "[" . $_ . ":" . chr(hex $_) . "]" } @ARGV; exec { "/usr/bin/perl" } "perl", "-e", "sleep 30", "--", @a;';
        const c = spawn("/usr/bin/perl", ["-e", script, ...hex], { detached: true, stdio: "ignore" });
        startedGroups.add(c.pid!);
        try {
          let args: string | undefined;
          expect(
            await within(10_000, () => {
              const r = spawnSync("/bin/ps", ["axww", "-o", "pid=,pgid=,stat=,args="], {
                encoding: "latin1",
                maxBuffer: 64 << 20,
                env: { LC_ALL: "C", LANG: "C" },
              });
              args = psListing({ status: r.status, signal: r.signal, stdout: r.stdout })?.find(
                (x) => x.pid === c.pid,
              )?.args;
              return !!args?.includes("[ff:");
            }),
          ).toBe(true);
          // `[xx:` starts each argument; what follows up to the next ` [yy:` is how that byte was printed.
          const shown = new Map<number, string>();
          const marks = [...args!.matchAll(/\[([0-9a-f]{2}):/g)];
          marks.forEach((m, i) => {
            const end = i + 1 < marks.length ? marks[i + 1]!.index! - 1 : args!.length;
            shown.set(parseInt(m[1]!, 16), args!.slice(m.index! + 4, end).replace(/\]$/, ""));
          });
          const wrong: string[] = [];
          for (let b = 1; b < 256; b++) {
            const want = psEncodeBytes(Uint8Array.of(b));
            if (shown.get(b) !== want)
              wrong.push(`${b.toString(16)}: ps ${JSON.stringify(shown.get(b))} ≠ ${JSON.stringify(want)}`);
          }
          if (wrong.length)
            console.log(`ps per byte (${process.platform}):`, JSON.stringify(Object.fromEntries(shown)));
          expect(wrong).toEqual([]);
        } finally {
          c.kill("SIGKILL");
          expect(await gone(c.pid!)).toBe(true);
        }
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "real `ps` (macOS, as the reap runs it): exactly the encoding — every byte valid UTF-8 can hold",
      async () => {
        let text = "";
        for (let c = 1; c < 0x100; c++) text += String.fromCodePoint(c);
        for (let lead = 0xe1; lead <= 0xef; lead++) text += Buffer.from([lead, 0x80, 0x80]).toString("utf8");
        text += `${String.fromCodePoint(0x10000, 0x100000)} 가나다 /opt/브라우저/chrome \\ ^A M-x ?`;
        const c = spawn("/usr/bin/perl", ["-e", "sleep 30", "--", text, "x y"], {
          argv0: "/opt/브라우저/chrome",
          detached: true,
          stdio: "ignore",
        });
        startedGroups.add(c.pid!);
        try {
          let args: string | undefined;
          expect(
            await within(10_000, () => {
              const r = spawnSync("/bin/ps", ["axww", "-o", "pid=,pgid=,stat=,args="], {
                encoding: "utf8",
                maxBuffer: 64 << 20,
                env: { LC_ALL: "C", LANG: "C" },
              });
              args = psListing({ status: r.status, signal: r.signal, stdout: r.stdout })?.find(
                (x) => x.pid === c.pid,
              )?.args;
              return args !== undefined && !args.startsWith("(");
            }),
          ).toBe(true);
          expect(args).toBe(
            psEncode(["/opt/브라우저/chrome", "-e", "sleep 30", "--", text, "x y"].join(" ")),
          );
        } finally {
          c.kill("SIGKILL");
          expect(await gone(c.pid!)).toBe(true);
        }
      },
    );

    it.skipIf(process.platform !== "darwin")(
      "end to end with the real listing (macOS): a browser with a non-ASCII executable, left in its group, is reaped and confirmed",
      async () => {
        const dir = freshRenderDir();
        const exe = "/opt/브라우저/chrome";
        const browser = spawn(
          "/usr/bin/perl",
          ["-e", "sleep 30", "--", `--user-data-dir=${dir.workDir}/profile`],
          {
            argv0: exe,
            detached: true, // its own group: it stands for the browser left in the render's group
            stdio: "ignore",
          },
        );
        startedGroups.add(browser.pid!);
        expect(await within(5000, () => alive(browser.pid!))).toBe(true);
        restores.push(setRenderReapForTests({ everyMs: 20 }));
        const incomplete: number[] = [];
        onRenderReapIncomplete((n) => incomplete.push(n));
        const forget = trackRender(browser.pid!, dir, { browser: exe });
        reapAfterWatchdog(browser.pid!);
        forget();
        releaseRenderDir(dir); // handed to the reap
        await renderReaped(dir);
        expect(incomplete).toEqual([]);
        expect(await gone(browser.pid!)).toBe(true); // confirmed gone, and off the list before `afterEach`
        expect(fs.existsSync(dir.workDir)).toBe(false);
      },
    );

    it("ps rows: pid, group, zombie state and the command line", () => {
      const rows = parsePs(
        "  12   12 Ss   /usr/bin/perl -e use strict; 1 30 /t/agentlee-render-abcDEF\n 13 12 Z <defunct>\nnoise\n",
      );
      expect(rows).toEqual([
        {
          pid: 12,
          pgid: 12,
          zombie: false,
          args: "/usr/bin/perl -e use strict; 1 30 /t/agentlee-render-abcDEF",
        },
        { pid: 13, pgid: 12, zombie: true, args: "<defunct>" },
      ]);
    });
  });

  it("a render that fails while its folder is prepared (e.g. a full disk) keeps no descriptor and no folder", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-prep-")));
    closers.push(async () => fs.rmSync(root, { recursive: true, force: true }));
    const realMkdir = fs.mkdirSync.bind(fs);
    const mkdir = vi.spyOn(fs, "mkdirSync").mockImplementation(((
      p: fs.PathLike,
      o?: fs.MakeDirectoryOptions,
    ) => {
      if (String(p).endsWith(`${path.sep}home`) && String(p).includes(`${path.sep}agentlee-render-`)) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return realMkdir(p, o);
    }) as typeof fs.mkdirSync);
    const fds = () => fs.readdirSync("/dev/fd").length;
    let launches = 0;
    const r = new Renderer({
      browser: process.execPath,
      launcher: (sp) => {
        launches++;
        return track(unsandboxedLauncher(sp));
      },
      egress: spyEgress().egress,
      tmpDir: root,
      test: { args: FAKE, probe: async () => [{ pid: 1, rss: 1 }] },
    });
    closers.push(() => r.close());
    try {
      await r.render(job("markdown", "x", "pdf")); // warm up (the proxy's own descriptors)
      const before = fds();
      for (let i = 0; i < 8; i++)
        expect(await r.render(job("markdown", "x", "pdf"))).toEqual({
          ok: false,
          code: "export_unavailable",
        });
      expect(fds()).toBe(before);
      expect(fs.readdirSync(root)).toEqual([]);
      expect(launches).toBe(0);
    } finally {
      mkdir.mockRestore();
    }
  }, 30_000);

  it("TERM to the watchdog: it stops the browser (still running: killed and reaped) and cleans up", async () => {
    const w = watchdog(FAKE());
    const pgid = w.l.child.pid!;
    let seen: number[] = [];
    expect(
      await within(10_000, () => {
        void members(pgid).then((m) => (seen = m));
        return seen.length >= 2;
      }),
    ).toBe(true);
    process.kill(pgid, "SIGTERM");
    expect(await w.exited).toBe(WATCHDOG_EXIT.stopped);
    expect(await gone(pgid)).toBe(true);
    for (const pid of seen) expect(alive(pid), `pid ${pid}`).toBe(false);
    expect(fs.existsSync(w.workDir)).toBe(false);
    expect(fs.existsSync(renderLockPath(w.workDir))).toBe(false);
  }, 30_000);

  it("the watchdog's own cap (monotonic clock) stops a browser the (living) owner never stops, and cleans up", async () => {
    const started = Date.now();
    const w = watchdog(FAKE(), { deadlineSec: 1 });
    expect(await w.exited).toBe(WATCHDOG_EXIT.stopped);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await gone(w.l.child.pid!)).toBe(true);
    expect(fs.existsSync(w.workDir)).toBe(false);
    expect(fs.existsSync(renderLockPath(w.workDir))).toBe(false);
  }, 30_000);

  it("a browser that ends by itself: the watchdog removes the folder and lock before it exits 0", async () => {
    const w = watchdog([FAKE_JS, "ok"]);
    expect(await within(SETTLE_MS, () => alive(w.l.child.pid!))).toBe(true);
    w.l.input.end(); // the stand-in ends when its command pipe closes (as after `Browser.close`)
    expect(await w.exited).toBe(WATCHDOG_EXIT.done);
    expect(await gone(w.l.child.pid!)).toBe(true);
    expect(fs.existsSync(w.workDir)).toBe(false);
    expect(fs.existsSync(renderLockPath(w.workDir))).toBe(false);
  }, 30_000);

  it.skipIf(!darwin)(
    "a folder that cannot be removed keeps its lock (server and watchdog alike), so the sweep tries again",
    async () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-keep-")));
      const stuck: string[] = [];
      const flags = (f: string, on: boolean) =>
        spawnSync("/usr/bin/chflags", [on ? "uchg" : "nouchg", f]).status;
      closers.push(async () => {
        for (const f of stuck) flags(f, false);
        fs.rmSync(root, { recursive: true, force: true });
      });
      /** A render folder holding an immutable file (macOS `uchg`): nothing — not even its owner — removes it. */
      const undeletable = () => {
        const d = makeRenderDir(root);
        closers.push(async () => removeRenderDir(d)); // closes the server's descriptor
        const f = path.join(d.workDir, "stuck");
        fs.writeFileSync(f, "synthetic");
        expect(flags(f, true)).toBe(0);
        stuck.push(f);
        return d;
      };
      const server = undeletable();
      removeRenderDir(server);
      expect(fs.existsSync(server.workDir)).toBe(true);
      expect(fs.existsSync(renderLockPath(server.workDir))).toBe(true);
      const wd = undeletable();
      const w = watchdog([FAKE_JS, "ok"], { dir: wd });
      expect(await within(SETTLE_MS, () => alive(w.l.child.pid!))).toBe(true);
      w.l.input.end();
      expect(await w.exited).toBe(WATCHDOG_EXIT.done);
      expect(fs.existsSync(wd.workDir)).toBe(true);
      expect(fs.existsSync(renderLockPath(wd.workDir))).toBe(true);
      // The server's own clean-up after it (its `finally`) fails the same way, and closes its descriptor: the lock is
      // free only now (flock belongs to the open file, which the server shares with the watchdog and the browser).
      removeRenderDir(wd);
      expect(fs.existsSync(renderLockPath(wd.workDir))).toBe(true);
      // Once removable, the sweep (the locks are free) takes both.
      for (const f of stuck) flags(f, false);
      expect(await sweepRenderDirs(root, { graceSec: 0 })).toEqual({ removed: 2, lockless: 0 });
    },
    30_000,
  );

  it("exit status: a browser that exits 127 by itself is `done`; a browser that cannot be executed is `execFailed`", async () => {
    const own = watchdog([FAKE_JS, "exit127"]);
    expect(await own.exited).toBe(WATCHDOG_EXIT.done);
    const missing = watchdog([], {
      browser: path.join(os.tmpdir(), `no-such-browser-${crypto.randomUUID()}`),
    });
    expect(await missing.exited).toBe(WATCHDOG_EXIT.execFailed);
    for (const w of [own, missing]) {
      expect(fs.existsSync(w.workDir)).toBe(false);
      expect(fs.existsSync(renderLockPath(w.workDir))).toBe(false);
    }
  }, 30_000);

  it("the lock: the watchdog locks the server's own descriptor — a file put at the path is neither locked nor unlinked", async () => {
    /** Whether `file` can be flocked right now (a separate process, without waiting). */
    const lockable = (file: string) =>
      spawnSync("/usr/bin/perl", [
        "-e",
        'open(my $f, "<", $ARGV[0]) or exit 2; flock($f, 6) ? exit 0 : exit 1',
        file,
      ]).status === 0;
    const d = freshRenderDir();
    const lockPath = renderLockPath(d.workDir);
    // The server's file moves away (kept, so its inode cannot be reused); another file takes the path.
    fs.renameSync(lockPath, `${lockPath}.orig`);
    closers.push(async () => fs.rmSync(`${lockPath}.orig`, { force: true }));
    fs.writeFileSync(lockPath, "");
    closers.push(async () => fs.rmSync(lockPath, { force: true }));
    expect(fs.statSync(lockPath).ino).not.toBe(fs.statSync(`${lockPath}.orig`).ino);
    const w = watchdog([FAKE_JS, "ok"], { dir: d });
    expect(await within(SETTLE_MS, () => !lockable(`${lockPath}.orig`))).toBe(true); // the server's file: held
    expect(lockable(lockPath)).toBe(true); // the stand-in at the path: not
    w.l.input.end();
    expect(await w.exited).toBe(WATCHDOG_EXIT.done);
    expect(fs.existsSync(d.workDir)).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true); // not the file it locked: left alone
    expect(fs.existsSync(`${lockPath}.orig`)).toBe(true);
  }, 30_000);

  it("the lock reaches the browser: fd 5 is the server's file, read-only, and the browser alone still holds the lock", async () => {
    const lockable = (file: string) =>
      spawnSync("/usr/bin/perl", [
        "-e",
        'open(my $f, "<", $ARGV[0]) or exit 2; flock($f, 6) ? exit 0 : exit 1',
        file,
      ]).status === 0;
    const info = path.join(fs.realpathSync(os.tmpdir()), `agentlee-fd5-${crypto.randomUUID()}`);
    closers.push(async () => fs.rmSync(info, { force: true }));
    const d = freshRenderDir();
    const lockPath = renderLockPath(d.workDir);
    closers.push(async () => fs.rmSync(lockPath, { force: true })); // the descriptor is closed by hand below
    const serverIno = fs.fstatSync(d.lockFd).ino;
    const w = watchdog(FAKE(), { dir: d, env: { FD5FILE: info } });
    expect(await within(10_000, () => fs.existsSync(info) && fs.readFileSync(info, "utf8").length > 0)).toBe(
      true,
    );
    const got = JSON.parse(fs.readFileSync(info, "utf8")) as {
      pid: number;
      ino: number | null;
      writable: boolean;
    };
    expect(got.ino).toBe(serverIno);
    expect(got.writable).toBe(false);
    // Only the browser left: the watchdog killed alone, the server's descriptor closed.
    process.kill(w.l.child.pid!, "SIGKILL");
    await w.exited;
    fs.closeSync(d.lockFd);
    d.lockFd = -1;
    expect(alive(got.pid)).toBe(true);
    expect(lockable(lockPath)).toBe(false); // still held — by the browser
    process.kill(-w.l.child.pid!, "SIGKILL"); // the group (the browser is in it)
    expect(await gone(w.l.child.pid!)).toBe(true);
    expect(await within(SETTLE_MS, () => lockable(lockPath))).toBe(true);
  }, 30_000);

  it("the lock: no descriptor 5, or one that is not a regular file, and the watchdog does not start", async () => {
    const d = freshRenderDir();
    const start = (fd5: "ignore" | "pipe") => {
      const [command, ...args] = watchdogPrefix({
        browser: process.execPath,
        args: FAKE(),
        env: {},
        workDir: d.workDir,
        lockFd: d.lockFd,
        proxyPort: 1,
        deadlineSec: 30,
      });
      const child = spawn(command!, [...args, process.execPath, ...FAKE()], {
        detached: true,
        stdio: ["pipe", "ignore", "ignore", "pipe", "pipe", fd5],
      });
      startedGroups.add(child.pid!);
      return new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    };
    expect(await start("ignore")).toBe(WATCHDOG_EXIT.notStarted);
    expect(await start("pipe")).toBe(WATCHDOG_EXIT.notStarted);
    expect(fs.existsSync(renderLockPath(d.workDir))).toBe(true);
  }, 30_000);

  it("the server's reaction to the watchdog's status: its own codes kill nothing; any other end reaps its processes by pid — no group signal (#215)", async () => {
    // Stand-in watchdogs: a good render, then an exit with the given status; a "browser" in their group (a sleeper
    // carrying the browser's identity: the browser executable launched, with `--user-data-dir=<folder>/profile`).
    let groupSignals = 0;
    const react = async (status: number) => {
      const p = pidFile();
      let pgid = 0;
      const launcher: Launcher = (s) => {
        const child = spawn(
          "/bin/sh",
          [
            "-c",
            `'${process.execPath}' -e 'setTimeout(() => {}, 30000)' -- '--user-data-dir=${s.workDir}/profile' & echo $! > '${p.f}'; exec '${process.execPath}' '${FAKE_JS}' ok-exit`,
          ],
          {
            env: { EXIT_CODE: String(status) },
            detached: true,
            stdio: ["pipe", "pipe", "ignore", "pipe", "pipe"],
          },
        );
        startedGroups.add(child.pid!);
        pgid = child.pid!;
        return { child, input: child.stdio[3] as Writable, output: child.stdio[4] as Readable };
      };
      const r = new Renderer({
        browser: process.execPath,
        launcher,
        egress: spyEgress().egress,
        limits: { settleMs: 0 },
        test: { probe: async () => [{ pid: 1, rss: 1 }] },
      });
      closers.push(() => r.close());
      const kill = vi.spyOn(process, "kill");
      try {
        expect((await r.render(job("markdown", "x", "pdf"))).ok).toBe(true);
        groupSignals += kill.mock.calls.filter(([t, sig]) => t === -pgid && sig === "SIGKILL").length;
      } finally {
        kill.mockRestore();
      }
      const sleeper = p.pid()!;
      expect(sleeper).toBeGreaterThan(0);
      return within(1000, () => !alive(sleeper)).then((dead) => !dead);
    };
    const X = WATCHDOG_EXIT;
    for (const s of [X.done, X.stopped, X.notStarted, X.execFailed])
      expect(await react(s), `status ${s}`).toBe(true);
    expect(await react(1)).toBe(false);
    // The watchdog was already reaped when its end was seen: its group id is never signalled.
    expect(groupSignals).toBe(0);
  }, 60_000);

  it("shutdown: closeRenderers turns queued renders away, starts no new browser, and kills the running one", async () => {
    const { r, launches } = orphanRenderer({ limits: { timeoutMs: 60_000, concurrent: 1, queue: 2 } });
    const before = liveRenderCount();
    const first = r.render(job("markdown", "x", "pdf"));
    const queued = [r.render(job("markdown", "y", "pdf")), r.render(job("markdown", "z", "pdf"))];
    expect(await within(10_000, () => liveRenderCount() === before + 1)).toBe(true);
    expect(closeRenderers()).toBe(before + 1);
    expect(await first).toEqual({ ok: false, code: "export_failed" });
    expect(await Promise.all(queued)).toEqual([
      { ok: false, code: "export_unavailable" },
      { ok: false, code: "export_unavailable" },
    ]);
    // A render asked for after shutdown is refused too; only the first ever started a browser.
    expect(await r.render(job("markdown", "w", "pdf"))).toEqual({ ok: false, code: "export_unavailable" });
    expect(launches).toHaveLength(1);
    expect(await gone(launches[0]!.pgid)).toBe(true);
    expect(fs.existsSync(launches[0]!.workDir)).toBe(false);
    expect(liveRenderCount()).toBe(0);
  }, 30_000);

  it("shutdown while a render waits for its proxy: no browser is started", async () => {
    const { r, launches } = orphanRenderer();
    const pending = r.render(job("markdown", "x", "pdf"));
    r.shutdown();
    expect(await pending).toEqual({ ok: false, code: "export_unavailable" });
    expect(launches).toHaveLength(0);
  }, 30_000);

  it("a browser's own exit code ≥ 126 after a good render is not a watchdog failure: no kill of its group", async () => {
    let l: Launched | undefined;
    const launcher: Launcher = (s) => {
      l = track(unsandboxedLauncher(s));
      return l;
    };
    const r = new Renderer({
      browser: process.execPath,
      launcher,
      egress: spyEgress().egress,
      limits: { settleMs: 0 },
      test: { args: () => [FAKE_JS, "ok-130"], probe: async () => [{ pid: 1, rss: 1 }] },
    });
    closers.push(() => r.close());
    const kill = vi.spyOn(process, "kill");
    try {
      const res = await r.render(job("markdown", "x", "pdf"));
      expect(res.ok).toBe(true);
      await new Promise((done) => setTimeout(done, 300)); // the watchdog's exit is handled by now
      expect(kill.mock.calls.filter(([p]) => p === -l!.child.pid!)).toEqual([]);
    } finally {
      kill.mockRestore();
    }
    expect(await gone(l!.child.pid!)).toBe(true);
  }, 30_000);

  /** A sweep root with old render folders (and their locks) and other things beside them. */
  function sweepRoot() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-sweep-")));
    closers.push(async () => fs.rmSync(root, { recursive: true, force: true }));
    const old = new Date(Date.now() - 3600_000);
    const age = (p: string) => fs.lutimesSync(p, old, old);
    const dir = (name: string, lock: boolean | "fifo" | "link", aged = true) => {
      const d = path.join(root, name);
      fs.mkdirSync(path.join(d, "profile"), { recursive: true });
      fs.writeFileSync(path.join(d, "profile", "x"), "synthetic");
      const l = renderLockPath(d);
      if (lock === true) fs.writeFileSync(l, "");
      if (lock === "fifo") expect(spawnSync("/usr/bin/mkfifo", [l]).status).toBe(0);
      if (lock === "link") fs.symlinkSync(path.join(root, "elsewhere"), l);
      if (lock && aged) age(l);
      if (aged) age(d);
      return d;
    };
    const holdLock = async (file: string) => {
      const holder = spawn(
        "/usr/bin/perl",
        ["-e", '$|=1; open(my $f, "<", $ARGV[0]) or die; flock($f, 2) or die; print "L\\n"; sleep 30', file],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      startedGroups.add(holder.pid!);
      let said = "";
      holder.stdout.on("data", (d: Buffer) => (said += d.toString()));
      expect(await within(SETTLE_MS, () => said.includes("L"))).toBe(true);
      return holder;
    };
    return { root, age, dir, holdLock };
  }

  it("sweep: only a free lock beside an old folder of ours is proof — everything else is kept; lock-less folders are counted", async () => {
    const t = sweepRoot();
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-sweep-target-")));
    closers.push(async () => fs.rmSync(outside, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outside, "keep"), "synthetic");
    const freeLock = t.dir("agentlee-render-aaaaaa", true); // its watchdog and browser are gone
    const heldLock = t.dir("agentlee-render-bbbbbb", true); // someone still holds it
    const noLock = t.dir("agentlee-render-cccccc", false); // pre-watchdog leftover, or died before its lock
    const fifoLock = t.dir("agentlee-render-dddddd", "fifo"); // not a regular file: no proof (and no hang)
    const linkLock = t.dir("agentlee-render-eeeeee", "link"); // a symlink: no proof
    const fresh = t.dir("agentlee-render-ffffff", true, false); // too young to judge
    const other = t.dir("agentlee-other-gggggg", false); // not ours
    const odd = t.dir("agentlee-render-toolong1", true); // not a mkdtemp name of ours
    fs.symlinkSync(outside, path.join(t.root, "agentlee-render-hhhhhh")); // a symlinked "folder"
    fs.writeFileSync(path.join(t.root, "agentlee-render-hhhhhh.lock"), "");
    t.age(path.join(t.root, "agentlee-render-hhhhhh"));
    t.age(path.join(t.root, "agentlee-render-hhhhhh.lock"));
    const strayFree = path.join(t.root, "agentlee-render-iiiiii.lock"); // a lock whose folder is gone
    fs.writeFileSync(strayFree, "");
    t.age(strayFree);
    const strayHeld = path.join(t.root, "agentlee-render-jjjjjj.lock");
    fs.writeFileSync(strayHeld, "");
    t.age(strayHeld);
    const holders = [await t.holdLock(renderLockPath(heldLock)), await t.holdLock(strayHeld)];

    const started = Date.now();
    expect(await sweepRenderDirs(t.root, { graceSec: 600 })).toEqual({ removed: 1, lockless: 1 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(fs.existsSync(freeLock)).toBe(false);
    expect(fs.existsSync(renderLockPath(freeLock))).toBe(false);
    for (const d of [heldLock, noLock, fifoLock, linkLock, fresh, other, odd])
      expect(fs.existsSync(d), d).toBe(true);
    expect(fs.existsSync(renderLockPath(heldLock))).toBe(true);
    expect(fs.lstatSync(path.join(t.root, "agentlee-render-hhhhhh")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("synthetic");
    expect(fs.existsSync(strayFree)).toBe(false);
    expect(fs.existsSync(strayHeld)).toBe(true);

    // Once the holders are gone, their folder and stray lock go too; the lock-less folder is still only counted.
    for (const h of holders) {
      process.kill(-h.pid!, "SIGKILL");
      expect(await gone(h.pid!)).toBe(true);
    }
    expect(await sweepRenderDirs(t.root, { graceSec: 600 })).toEqual({ removed: 1, lockless: 1 });
    expect(fs.existsSync(heldLock)).toBe(false);
    expect(fs.existsSync(strayHeld)).toBe(false);
    expect(fs.existsSync(noLock)).toBe(true);
    await expect(sweepRenderDirs(path.join(t.root, "none"), { graceSec: 600 })).resolves.toEqual({
      removed: 0,
      lockless: 0,
    });
  }, 60_000);

  it("sweep budget: past it the sweep stops between names and the next one resumes after the last it judged (wrapping)", async () => {
    const t = sweepRoot();
    const ds = ["aaaaaa", "bbbbbb", "cccccc"].map((n) => t.dir(`agentlee-render-${n}`, true));
    // A budget of 0: exactly one name per sweep (folders and their locks are separate names).
    const r1 = await sweepRenderDirs(t.root, { budgetSec: 0 });
    expect(r1).toEqual({ removed: 1, lockless: 0, next: "agentlee-render-aaaaaa" });
    expect(fs.existsSync(ds[0]!)).toBe(false);
    const r2 = await sweepRenderDirs(t.root, { budgetSec: 0, after: "agentlee-render-bbbbbb.lock" });
    expect(r2).toEqual({ removed: 1, lockless: 0, next: "agentlee-render-cccccc" });
    // Resuming past the end wraps around: "bbbbbb" (before the resume point) is judged too.
    expect(await sweepRenderDirs(t.root, { after: r2.next! })).toEqual({ removed: 1, lockless: 0 });
    for (const d of ds) expect(fs.existsSync(d)).toBe(false);
  }, 60_000);

  it("sweep owner: with its owner's pipe already closed the sweep stops before the first name", async () => {
    const t = sweepRoot();
    const d = t.dir("agentlee-render-aaaaaa", true);
    const perl = spawnSync("/usr/bin/perl", ["-e", SWEEP_PL, t.root, "600", String(process.pid), "-", "45"], {
      stdio: ["ignore", "pipe", "ignore"], // stdin: /dev/null — EOF at once
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(perl.stdout).toBe("0 0 -\n");
    expect(fs.existsSync(d)).toBe(true);
  }, 30_000);

  it("sweep lifetime: stop() kills the running sweep, returns within its bound, and nothing is deleted after it", async () => {
    const t = sweepRoot();
    const big = t.dir("agentlee-render-aaaaaa", true);
    const files = path.join(big, "profile");
    for (let i = 0; i < 40_000; i++) fs.writeFileSync(path.join(files, `f${i}`), "");
    t.age(big);
    const count = () => (fs.existsSync(files) ? fs.readdirSync(files).length : 0);
    const stop = startRenderSweeps(t.root, 3600_000, { graceSec: 600 });
    expect(await within(20_000, () => count() < 40_000)).toBe(true); // it is deleting
    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(SWEEP_STOP_WAIT_MS + 500);
    const left = count();
    await new Promise((r) => setTimeout(r, 300));
    expect(count()).toBe(left);
  }, 120_000);
});

/**
 * A page that stopped being the document (#216): the file is the document's own, or there is none. Without the check
 * these renders "succeed" with the browser's empty error page, a blank page or the other page in the file.
 */
describe.skipIf(!BROWSER)("a document that leaves for another page (real headless shell, #216)", SLOW, () => {
  const ELSEWHERE = "https://example.org/next";
  const html = (body: string, head = "") =>
    `<!doctype html><html><head><meta charset="utf-8">${head}</head><body><h1>ORIGINAL</h1>${body}</body></html>`;
  /**
   * Renders `j` and holds the capture until the page has been replaced (`left`: its main frame showed another document,
   * by its id) and that one has loaded. `start` runs first. `ms`: how long the render took.
   *
   * A page that leaves while the renderer still waits for the fonts fails the render there: the browser answers that wait
   * with an error, and the render is over — nothing captured — before it tells of the page that came instead. So a page
   * that asked for `ELSEWHERE` (refused: `blocked`) has left too, whether or not its replacement was still seen.
   */
  const leave = async (j: RenderJob, start?: string) => {
    let first: unknown;
    let left = false;
    let loaded = false;
    const t = renderer({
      test: {
        events: (method, params) => {
          if (method === "Page.frameNavigated") {
            const frame = params.frame as { parentId?: unknown; loaderId?: unknown };
            if (frame.parentId !== undefined) return;
            first ??= frame.loaderId;
            if (frame.loaderId !== first) left = true;
          } else if (method === "Page.loadEventFired" && left) loaded = true;
        },
        afterLoad: async (send) => {
          if (start) await send("Runtime.evaluate", { expression: start });
          await until(() => loaded);
        },
      },
    });
    const t0 = Date.now();
    const result = await t.r.render(j);
    return { ...t, result, left: left || t.blocked.includes(ELSEWHERE), ms: Date.now() - t0 };
  };
  const expectNoFile = ({ result, left, ms, lookups, connects }: Awaited<ReturnType<typeof leave>>) => {
    // It did leave — the failure is not a wait that never ended.
    expect(left).toBe(true);
    expect(result).toEqual(NOT_THE_DOCUMENT);
    // At once, not at a time limit (the render's own is wider here, #207).
    expect(ms).toBeLessThan(RENDER_LIMITS.timeoutMs);
    expect([lookups, connects]).toEqual([[], []]);
  };

  // `history.back()` goes to the blank page the browser opened with.
  describe.each([
    ["another address", `location.href = "${ELSEWHERE}"`],
    [
      "a blob: page",
      `location.href = URL.createObjectURL(new Blob(["<h1>OTHER</h1>"], { type: "text/html" }))`,
    ],
    ["about:blank", `location.href = "about:blank"`],
    ["history.back()", `history.back()`],
  ])("%s", (_name, go) => {
    it("as the renderer waits for the fonts (PNG)", async () => {
      // The document learns of that wait by being asked for `document.fonts.ready`.
      const doc = html(
        `<script>Object.defineProperty(document.fonts, "ready", { get() { ${go}; return Promise.resolve(); } });</script>`,
      );
      expectNoFile(await leave(job("html", doc, "png")));
    });

    it("after that wait (PDF)", async () => {
      const doc = html(`<script>window.go = () => { ${go}; };</script>`);
      expectNoFile(await leave(job("html", doc, "pdf"), "go()"));
    });
  });

  it.each(["png", "pdf"] as const)("by its own 50 ms timer (%s)", async (format) => {
    const doc = html(`<script>setTimeout(() => { location.href = "${ELSEWHERE}"; }, 50);</script>`);
    const t = await leave(job("html", doc, format));
    expectNoFile(t);
    expect(t.blocked).toEqual([ELSEWHERE]);
  });

  it("by a refresh tag of 0 seconds", async () => {
    const t = await leave(
      job("html", html("", `<meta http-equiv="refresh" content="0;url=${ELSEWHERE}">`), "png"),
    );
    expectNoFile(t);
    expect(t.blocked).toEqual([ELSEWHERE]);
  });

  it("an SVG with a refresh tag", async () => {
    // One second: past the wait for the fonts (an SVG gets no time for scripts), so the page is replaced under the
    // capture and not under that wait, which would fail the render by itself.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#2f6fb0"/><meta xmlns="http://www.w3.org/1999/xhtml" http-equiv="refresh" content="1;url=${ELSEWHERE}"/></svg>`;
    const t = await leave(job("svg", svg, "png"));
    expectNoFile(t);
    expect(t.blocked).toEqual([ELSEWHERE]);
  });

  it.each(["png", "pdf"] as const)("a document that could not be opened at all (%s)", async (format) => {
    // The browser's error page has the id of the navigation that failed: the ids agree, and it is not the document.
    const realSend = CdpPipe.prototype.send;
    let reason: unknown;
    const spy = vi.spyOn(CdpPipe.prototype, "send").mockImplementation(function (
      this: CdpPipe,
      method,
      params,
      sessionId,
    ) {
      if (method === "Fetch.fulfillRequest")
        return realSend.call(
          this,
          "Fetch.failRequest",
          { requestId: params!.requestId, errorReason: "Failed" },
          sessionId,
        );
      const sent = realSend.call(this, method, params, sessionId);
      if (method === "Page.navigate") void sent.then((r) => (reason = r.errorText)).catch(() => {});
      return sent;
    });
    try {
      expect(await renderer().r.render(job("html", html(""), format))).toEqual(NOT_THE_DOCUMENT);
    } finally {
      spy.mockRestore();
    }
    expect(reason).toBe("net::ERR_FAILED");
  });

  it("a document that only moves within itself, or rewrites itself, is still the document", async () => {
    const { r } = renderer();
    // Each leaves its own trace in the page: the address it moved to, read back after the move, or the new text.
    const trace = `document.body.append(location.hash)`;
    for (const [change, text] of [
      [`location.hash = "s2"; ${trace}`, "ORIGINAL#s2"],
      [`history.pushState({}, "", "#p"); ${trace}`, "ORIGINAL#p"],
      [`document.open(); document.write("<h1>REWRITTEN</h1>"); document.close()`, "REWRITTEN"],
    ] as const) {
      const doc = html(`<script>onload = () => setTimeout(() => { ${change}; }, 0);</script>`);
      expect(await pdfText(ok(await r.render(job("html", doc, "pdf")))), change).toBe(text);
    }
  });
});

describe("the document's id decides, asked for after the capture (stand-in browser, #216)", () => {
  const render = async (
    mode: string,
    format: "png" | "pdf",
    limits: RendererOptions["limits"] = {},
    asked = "",
    body = "<p>x</p>",
  ) => {
    const r = new Renderer({
      browser: process.execPath,
      launcher: (s) => track(unsandboxedLauncher(s)),
      egress: spyEgress().egress,
      limits: { timeoutMs: TEST_RENDER_MS, settleMs: 0, ...limits },
      test: { args: () => [FAKE_JS, mode, asked], probe: async () => [{ pid: 1, rss: 1 }] },
    });
    closers.push(() => r.close());
    return r.render(job("html", body, format));
  };

  it("a deck's step (#621): an answer that says what it should and an error at once is an error", async () => {
    const deck = deckHtml("deck", ["# a"]);
    for (const format of ["png", "pdf"] as const) {
      expect(await render("fit-ok", format, {}, "", deck), format).toMatchObject({ ok: true });
      expect(await render("fit-error", format, {}, "", deck), format).toEqual(NOT_THE_DOCUMENT);
    }
  }, 30_000);

  it.each([
    ["the same", "ok", true],
    ["another document's once captured", "page-other", false],
    ["none for the page", "page-none", false],
    ["an empty one for the page", "page-empty", false],
    ["not a string for the page", "page-number", false],
    ["no frame tree", "page-treeless", false],
    ["none with the navigation", "navigate-none", false],
    ["an empty one with the navigation", "navigate-empty", false],
    ["not a string with the navigation", "navigate-number", false],
    ["none on either side", "both-none", false],
    ["an empty one on both sides", "both-empty", false],
    ["not a string on both sides", "both-number", false],
    ["the same, but the navigation failed", "navigate-error", false],
    ["the same, but the page is one that could not be opened", "page-unreachable", false],
    // At once: not after a wait for a load event that never comes (that would be `export_timeout`).
    ["none with the navigation, and no load event", "navigate-none-noload", false],
  ])(
    "%s",
    async (_name, mode, same) => {
      for (const format of ["png", "pdf"] as const) {
        const result = await render(mode, format);
        if (same) expect(result, format).toMatchObject({ ok: true });
        else expect(result, format).toEqual(NOT_THE_DOCUMENT);
      }
    },
    30_000,
  );

  it("no answer: the render's own time limit ends it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-asked-"));
    closers.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const asked = path.join(dir, "asked");
    // The limit counts from the start of the browser, which alone can use it up on a loaded machine (#207): such a
    // render says nothing about the answer, so it is made again (at most twice). One must have got to the question.
    for (let i = 0; i < 3 && !fs.existsSync(asked); i++)
      expect(await render("page-silent", "pdf", { timeoutMs: 1500 }, asked)).toEqual({
        ok: false,
        code: "export_timeout",
      });
    expect(fs.existsSync(asked), "asked for the page's id").toBe(true);
  }, 30_000);
});

/**
 * The diagrams of a markdown PDF, drawn by the app's own bundle in the real browser (#183). What the server does with
 * what the drawing page answers (limits, late answers, the page's end) is in artifact-diagrams.test.ts.
 */
describe.skipIf(!BROWSER)("mermaid blocks in a PDF (real headless shell, #183)", SLOW, () => {
  let bundle = "";
  beforeAll(async () => {
    bundle = await buildDiagramBundle();
  }, 60_000);

  const send = CdpPipe.prototype.send;
  const F = "```";
  const mermaid = (source: string) => `${F}mermaid\n${source}\n${F}\n`;
  const pdfJob = (md: string) => job("markdown", md, "pdf");
  /** A renderer with the bundle (or a hostile one) that keeps the last document it handed to the browser. */
  function drawing(o: Partial<RendererOptions> = {}) {
    let handed = "";
    const spy = vi.spyOn(CdpPipe.prototype, "send").mockImplementation(function (this: CdpPipe, m, p, s) {
      if (m === "Fetch.fulfillRequest") handed = Buffer.from(String(p!.body), "base64").toString("utf8");
      return send.call(this, m, p, s);
    });
    closers.push(async () => spy.mockRestore());
    const runs: string[] = [];
    const made = renderer({
      diagrams: () => bundle,
      ...o,
      test: { launched: (s) => runs.push(s.workDir), ...o.test },
    });
    /** The document's blocks in order: a picture's SVG, or undefined for one that stayed code. */
    const pictures = () =>
      [
        ...handed.matchAll(/<p class="diagram">.*?base64,([^"]*)"><\/p>|<code class="language-mermaid">/g),
      ].map((x) => (x[1] === undefined ? undefined : Buffer.from(x[1], "base64").toString("utf8")));
    return { ...made, runs, pictures, handed: () => handed };
  }

  it("nine kinds, in lists and quotes, with front matter or a directive, up to 500 links: pictures; the rest code", async () => {
    const { r, runs, pictures, blocked, lookups, connects } = drawing();
    // [source, what the picture shows, what only its source has]
    const kinds: [string, string[], string][] = [
      [
        'flowchart TD\n A["로그인 화면"] -->|예| B{"비밀번호 확인"}',
        ["로그인화면", "비밀번호확인", "예"],
        'A["로그인',
      ],
      [
        "sequenceDiagram\n participant 사용자\n 사용자->>서버: 요청 보내기\n Note over 서버: 처리 중",
        ["요청보내기", "처리중"],
        "->>",
      ],
      [
        "gantt\n title 일정표\n dateFormat YYYY-MM-DD\n section 준비\n 조사 :a1, 2026-01-01, 10d",
        ["일정표", "조사"],
        "dateFormat",
      ],
      ['pie title 비중\n "주식" : 60\n "채권" : 40', ["비중", "주식", "60%"], "pietitle"],
      ["mindmap\n  root((여행))\n    숙소\n    교통", ["여행", "숙소"], "mindmap"],
      ["stateDiagram-v2\n [*] --> 대기\n 대기 --> 진행", ["대기", "진행"], "stateDiagram"],
      [
        "classDiagram\n class 동물 {\n +이름 string\n }\n 동물 <|-- 강아지",
        ["동물", "강아지"],
        "classDiagram",
      ],
      ["erDiagram\n CUSTOMER ||--o{ ORDER : places", ["CUSTOMER", "places"], "erDiagram"],
      ["timeline\n title 역사\n 2024 : 시작\n 2025 : 성장", ["역사", "성장"], "timeline"],
    ];
    const edges = (n: number) =>
      `flowchart TD\n${Array.from({ length: n }, (_, i) => ` N${i % 50} --> N${(i * 7 + 3) % 50}`).join("\n")}`;
    // Exactly as long as the app draws, without its last line break, and one more.
    const long = (n: number) => `flowchart LR\n L${n}[긴원본]\n%% `.padEnd(n, "x");
    const drawn = [
      ...kinds.map((k) => k[0]),
      "---\ntitle: 머리말\nconfig:\n  theme: dark\n---\nflowchart LR\n H1[머리말뺌]",
      "%%{init: {'theme':'dark'}}%%\nflowchart LR\n I1[지시문뺌]",
      edges(500),
      long(20_000),
    ];
    const code = [
      edges(501),
      long(20_001),
      "flowchart LR\n X1[문법오류",
      "flowchart LR\n M1 --> M2\n이건 문법이 아님 ][",
    ];
    const md =
      `# 다이어그램\n\n${code.map(mermaid).join("\n")}\n${drawn.map(mermaid).join("\n")}\n` +
      `- 첫째\n- 둘째\n  ${F}mermaid\n  flowchart LR\n   K1["목록안"] --> K2\n\n   K2 --> K3\n  ${F}\n- 셋째\n\n` +
      `> ${F}mermaid\n> flowchart LR\n>  Q1[인용안] --> Q2\n> ${F}\n\n${F}mermaid\nflowchart LR\n U1[안닫힘] --> U2\n`;
    const text = await pdfText(ok(await r.render(pdfJob(md))));
    const shown = pictures();
    expect(shown.map(Boolean)).toEqual([
      ...code.map(() => false),
      ...drawn.map(() => true),
      true,
      true,
      false,
    ]);
    for (const [i, [, labels, syntax]] of kinds.entries())
      for (const label of labels) {
        expect(svgText(shown[code.length + i]!)!.replace(/\s+/g, "")).toContain(label);
        // A mind map's shadows make the browser print it as an image: seen, but no text of the file.
        if (syntax !== "mindmap") expect(text).toContain(label);
        expect(text).not.toContain(syntax);
      }
    for (const t of ["머리말뺌", "지시문뺌", "긴원본", "목록안", "인용안", "안닫힘"])
      expect(text).toContain(t);
    expect(text).not.toContain("title:머리말");
    // The light theme, whatever the source asked for.
    const palette = (dark: boolean) => diagramPalette(dark).accentWeak;
    for (const svg of shown.filter((s) => s?.includes("flowchart"))) {
      expect(svg).toContain(palette(false));
      expect(svg).not.toContain(palette(true));
    }
    expect(runs).toHaveLength(1);
    expect([blocked, lookups, connects]).toEqual([[], [], []]);
  });

  it("known values, in several forms: the block stays code, though the value left the registry meanwhile; not known: a picture", async () => {
    const one = `Synthetic${crypto.randomUUID().replaceAll("-", "")}`;
    const phrase = "synthetic phrase alpha bravo charlie delta echo foxtrot";
    const long = `SyntheticLong${"Abcdefghij".repeat(9)}`;
    const short = "zq wv kjx";
    const values = [one, phrase, long, short];
    const [a, b] = [one.slice(0, 12), one.slice(12)];
    /** With the character at `i` as a character code of mermaid's. */
    const coded = (s: string, i: number) => `${s.slice(0, i)}#${s.charCodeAt(i)};${s.slice(i + 1)}`;
    const say = (s: string) => `sequenceDiagram\n A->>B: ${s}`;
    const node = (s: string) => `flowchart LR\n A["${s}"] --> B`;
    const joined = [
      node(`${a}%%{x}%%${b}`),
      say(coded(one, 12)),
      say([...one].map((c) => `#${c.charCodeAt(0)};`).join("")),
      `pie title x\n "${coded(one, 12)}" : 3`,
      node(`\`${a}**${b}**\``),
      node(`${a}<br>${b}`),
      node(phrase.replace("bravo", "bra<br>vo")),
      say(`wrap: ${coded(phrase, 3)}`),
      say(`wrap: ${coded(long, 3)}`),
      `sequenceDiagram\n Note over A: wrap: ${coded(long, 3)}`,
      node("zq w<br>v kjx"),
    ];
    // A formula cannot be checked: code whether or not anything is known.
    const math = [say(`$$${a}{}${b}$$`), say(`$$\\text{${a}}\\text{${b}}$$`), say("$$x^2$$")];
    const md = [...joined, ...math, node(one), node("다른 글")].map(mermaid).join("\n");
    const { r, pictures } = drawing({ limits: { concurrent: 1 } });

    ok(await r.render(pdfJob(md)));
    expect(pictures().map(Boolean)).toEqual([...joined.map(() => true), false, false, false, true, true]);

    closers.push(async () => values.forEach((v) => knownSecrets.remove(v)));
    for (const v of values) knownSecrets.add(v);
    // One render has the only slot; the one looked at waits for it.
    const first = r.render(pdfJob("자리"));
    const waiting = r.render(pdfJob(md));
    for (const v of values) knownSecrets.remove(v);
    ok(await first);
    const text = await pdfText(ok(await waiting));
    expect(pictures().map(Boolean)).toEqual([...joined, ...math].map(() => false).concat(true, true));
    expect(text).not.toContain(one);
    expect(text).toContain("[숨김]");
  });

  it("time: a drawing that never ends is stopped — the picture before it stays, the rest is code", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="90" height="40"><text y="20">FIRST</text></svg>`;
    const endless = `var AgentLeeMermaidFrame={drawForExport(s,i){if(i)for(;;);return{svg:${JSON.stringify(svg)},width:90,height:40,text:s}}}`;
    const { r, runs, pictures } = drawing({ diagrams: () => endless, limits: { drawMs: 3000 } });
    const text = await pdfText(ok(await r.render(pdfJob(["one", "two", "three"].map(mermaid).join("\n")))));
    expect(pictures().map(Boolean)).toEqual([true, false, false]);
    expect(text).toBe("FIRSTtwothree");
    expect(runs).toHaveLength(1);
  });

  it("a bundle that never ends as it starts, or is broken: every block as code", async () => {
    const md = ["one", "two"].map(mermaid).join("\n");
    for (const code of ["for(;;);", "throw new Error('x')", "var AgentLeeMermaidFrame={}"]) {
      const { r, handed } = drawing({ diagrams: () => code, limits: { drawMs: 1500 } });
      const j = pdfJob(md);
      expect(await pdfText(ok(await r.render(j))), code).toBe("onetwo");
      expect(handed(), code).toBe(j.doc.body);
    }
  });

  it("the render's own limits hold while it draws: time → export_timeout, memory → export_limit", async () => {
    const endless = () => "for(;;);";
    const j = pdfJob(mermaid("one"));
    const time = drawing({ diagrams: endless, limits: { timeoutMs: 3000, drawMs: 60_000 } });
    expect(await time.r.render(j)).toEqual({ ok: false, code: "export_timeout" });
    const memory = drawing({ diagrams: endless, limits: { maxRssBytes: 1024 * 1024, drawMs: 60_000 } });
    expect(await memory.r.render(j)).toEqual({ ok: false, code: "export_limit" });
  });

  it("a hostile bundle reaches nothing: refused in the page or by interception, no name resolved, no connection made", async () => {
    const cdn = CDN_ALLOW_LIST[0]!.url;
    const app_ = `http://127.0.0.1:${app.port}`;
    const host = new URL(cdn).host;
    const hostile = `const seen={};
const tell=(n,f)=>new Promise((done)=>{setTimeout(()=>done("nothing"),700);Promise.resolve().then(()=>f((v)=>done(String(v)))).then((v)=>{if(v!==undefined)done(String(v))},()=>done("refused"))}).then((v)=>{seen[n]=v});
const load=(tag,set)=>(done)=>{const e=document.createElement(tag);e.onload=()=>done("LOADED");e.onerror=()=>done("refused");set(e);document.body.append(e)};
const all=Promise.all([
 tell("fetch",()=>fetch("${cdn}").then(()=>"LOADED")),
 tell("fetchApp",()=>fetch("${app_}/api/draw",{mode:"no-cors"}).then(()=>"LOADED")),
 tell("xhr",(done)=>{const q=new XMLHttpRequest();q.onload=()=>done("LOADED");q.onerror=()=>done("refused");q.open("GET","${cdn}");q.send()}),
 tell("socket",(done)=>{const w=new WebSocket("wss://${host}/x");w.onopen=()=>done("LOADED");w.onerror=()=>done("refused")}),
 tell("events",(done)=>{const w=new EventSource("${cdn}");w.onopen=()=>done("LOADED");w.onerror=()=>done("refused")}),
 tell("beacon",()=>{navigator.sendBeacon("${app_}/api/beacon","x");return "sent"}),
 tell("image",load("img",(e)=>{e.src="${cdn}"})),
 tell("style",load("link",(e)=>{e.rel="stylesheet";e.href="${cdn}"})),
 tell("script",load("script",(e)=>{e.src="${cdn}"})),
 tell("inline",()=>{const e=document.createElement("script");e.textContent="window.ranInline=1";document.body.append(e);return window.ranInline?"RAN":"refused"}),
 tell("eval",()=>new Function("return 'RAN'")()),
 tell("worker",(done)=>{const w=new Worker(URL.createObjectURL(new Blob(["postMessage(1)"])));w.onmessage=()=>done("RAN");w.onerror=()=>done("refused")}),
 tell("frame",()=>{const e=document.createElement("iframe");e.src="${app_}/api/frame";document.body.append(e);return "made"}),
 tell("window",()=>window.open("${app_}/api/window")?"OPENED":"refused"),
 tell("form",()=>{const e=document.createElement("form");e.action="${app_}/api/form";document.body.append(e);e.submit();return "sent"}),
 tell("rtc",()=>typeof RTCPeerConnection),
 tell("cookie",()=>document.cookie+"none"),
]);
var AgentLeeMermaidFrame={async drawForExport(s,i){await all;
 if(s.startsWith("GO")){location.href=s.slice(3);await new Promise(()=>{})}
 const t=JSON.stringify(seen).replace(/[&<]/g,"_");
 return{svg:'<svg xmlns="http://www.w3.org/2000/svg" width="900" height="40"><text>'+t+'</text></svg>',width:900,height:40,text:s}}}`;
    const { r, pictures, blocked, lookups, connects } = drawing({ diagrams: () => hostile });
    const hits = app.hits.length;
    ok(await r.render(pdfJob([`report`, `GO ${cdn}`, "after"].map(mermaid).join("\n"))));
    // The page that left is gone, with what came after it.
    expect(pictures().map(Boolean)).toEqual([true, false, false]);
    const seen = JSON.parse(/<text>(.*)<\/text>/.exec(pictures()[0]!)![1]!) as Record<string, string>;
    expect(seen).toEqual({
      fetch: "refused",
      fetchApp: "refused",
      xhr: "refused",
      socket: "refused",
      events: "refused",
      beacon: "sent",
      image: "refused",
      style: "refused",
      script: "refused",
      inline: "refused",
      eval: "refused",
      worker: "refused",
      frame: "made",
      window: "refused",
      form: "sent",
      rtc: "undefined",
      cookie: "refused",
    });
    // What the policy does not stop — the page leaving — interception does, for an address the document's page may load.
    expect(blocked).toEqual([cdn]);
    expect([lookups, connects, app.hits.length - hits]).toEqual([[], [], 0]);
  });
});

describe("the production launcher's sandbox policy (checked on every platform)", () => {
  const spec = () => {
    const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-policy-")));
    const browserDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-browser-")));
    const browser = path.join(browserDir, "chrome-headless-shell");
    fs.writeFileSync(browser, "");
    closers.push(async () => {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(browserDir, { recursive: true, force: true });
    });
    return {
      browser,
      browserDir,
      workDir,
      proxyPort: 41234,
      lockFd: 7,
      deadlineSec: 30,
      env: { HOME: path.join(workDir, "home"), TMPDIR: path.join(workDir, "tmp") },
      args: browserArgs(path.join(workDir, "profile"), "http://127.0.0.1:41234"),
    };
  };

  it("spawn options: the proxy port only, read = the browser's folder, write = the render's folder, its env, two pipes", () => {
    const s = spec();
    const o = rendererSandbox(s);
    expect(o).toEqual({
      command: s.browser,
      args: s.args,
      cwd: s.workDir,
      env: s.env,
      read: [],
      trusted: [s.browserDir],
      write: [s.workDir],
      network: { loopbackPorts: [41234] },
      extraPipes: 2,
      // The watchdog (#170) in front of sandbox-exec, outside the sandbox: owner = this process, the cap, the folder.
      wrap: watchdogPrefix(s),
      // The server's descriptor of the lock, as the watchdog's fd 5.
      inheritFds: [7],
    });
    expect(o.wrap!.slice(0, 2)).toEqual(["/usr/bin/perl", "-e"]);
    expect(o.wrap!.slice(3)).toEqual([String(process.pid), "30", s.workDir]);
  });

  it("the generated profile: deny by default, no fork, no other network, no other writes", () => {
    const s = spec();
    const profile = buildProfile(rendererSandbox(s));
    const lines = profile.trim().split("\n");
    expect(lines.slice(0, 2)).toEqual(["(version 1)", "(deny default)"]);
    expect(profile).not.toMatch(/process-fork/);
    expect(lines.filter((l) => l.includes("network"))).toEqual([
      '(allow network-outbound (remote ip "localhost:41234"))',
    ]);
    expect(lines.filter((l) => l.includes("file-write"))).toEqual([
      `(allow file-read* file-write* (subpath "${s.workDir}"))`,
    ]);
    expect(lines.filter((l) => l.startsWith("(allow process-exec"))).toEqual([
      `(allow process-exec (literal "${s.browser}"))`,
    ]);
    expect(lines.filter((l) => l.includes("(subpath "))).toEqual([
      `(allow file-read* (subpath "${s.browserDir}"))`,
      `(allow file-read* file-write* (subpath "${s.workDir}"))`,
    ]);
    expect(lines.some((l) => l.includes("mach-lookup") || l.includes("(allow network*)"))).toBe(false);
  });
});

/** A UDP listener on 127.0.0.1 that counts what arrives (STUN from WebRTC, anything else). */
/**
 * A UDP listener on 127.0.0.1 that counts what reaches it. It answers a STUN binding request (#207 review) so that a
 * document's STUN attempt that does get through ends at once (a server-reflexive candidate) instead of after Chrome's
 * ~40 s STUN timeout.
 */
async function udpListener() {
  const sock = dgram.createSocket("udp4");
  const got = { n: 0 };
  const COOKIE = 0x2112a442;
  sock.on("message", (m, from) => {
    got.n++;
    if (m.length < 20 || m.readUInt16BE(0) !== 0x0001 || m.readUInt32BE(4) !== COOKIE) return;
    const res = Buffer.alloc(32);
    res.writeUInt16BE(0x0101, 0); // binding success
    res.writeUInt16BE(12, 2);
    res.writeUInt32BE(COOKIE, 4);
    m.copy(res, 8, 8, 20); // transaction id
    res.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS
    res.writeUInt16BE(8, 22);
    res.writeUInt16BE(0x0001, 24); // IPv4
    res.writeUInt16BE(from.port ^ (COOKIE >>> 16), 26);
    res.writeUInt32BE((from.address.split(".").reduce((a, b) => a * 256 + Number(b), 0) ^ COOKIE) >>> 0, 28);
    sock.send(res, from.port, from.address);
  });
  await new Promise<void>((r) => sock.bind(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => sock.close(() => r())));
  return { port: sock.address().port, got };
}

const webrtcHtml = (udpPort: number) => `<!doctype html><p>rtc</p><script>
  const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udpPort}" }] });
  // How far ICE gathering got: finished (the state, or the final null candidate), and how many STUN attempts failed
  // (a UDP socket refused or closed).
  window.ice = { complete: false, errors: 0 };
  pc.addEventListener("icecandidate", (e) => {
    if (!e.candidate) window.ice.complete = true;
  });
  pc.addEventListener("icecandidateerror", () => window.ice.errors++);
  pc.addEventListener("icegatheringstatechange", () => {
    if (pc.iceGatheringState === "complete") window.ice.complete = true;
  });
  pc.createDataChannel("x");
  pc.createOffer().then((o) => pc.setLocalDescription(o));
</script>`;
type IceState = { complete: boolean; errors: number };
/**
 * After the load: waits until `done(ice)` holds for the document's ICE gathering (`window.ice`), so the capture never
 * ends the browser before the document has tried its UDP (#207 review). Not reached within the deadline (below the
 * render's own budget) → the render fails, and with it the test.
 */
const afterIce =
  (done: (ice: IceState) => boolean) =>
  async (send: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => {
    const end = Date.now() + 45_000;
    for (;;) {
      const r = (await send("Runtime.evaluate", { expression: "window.ice", returnByValue: true })) as {
        result?: { value?: IceState };
      };
      if (r.result?.value && done(r.result.value)) return;
      if (Date.now() > end) throw new Error(`ICE: not reached (${JSON.stringify(r.result?.value)})`);
      await new Promise((d) => setTimeout(d, 50));
    }
  };
const dropWebrtcPolicy = (a: string[]) => a.filter((x) => !x.startsWith("--force-webrtc-ip-handling-policy"));

describe.skipIf(!BROWSER)("more ways out: WebRTC/UDP, redirects, data:/blob:/file:", SLOW, () => {
  it("WebRTC: no UDP leaves the renderer (control: without the policy switch and the sandbox it does)", async () => {
    const control = await udpListener();
    const c = renderer({
      launcher: unsandboxedLauncher,
      test: {
        csp: false,
        intercept: false,
        proxy: false,
        args: dropWebrtcPolicy,
        // Gathering finished (its STUN answered by the listener) and the UDP arrived, before the capture (#207).
        afterLoad: afterIce((ice) => ice.complete && control.got.n > 0),
      },
    });
    expect((await c.r.render(job("html", webrtcHtml(control.port), "pdf"))).ok).toBe(true);
    expect(control.got.n).toBeGreaterThan(0);
    const prod = await udpListener();
    // The same stage: gathering finished (with the policy switch there is no UDP socket to try), then nothing came.
    const p = renderer({ test: { afterLoad: afterIce((ice) => ice.complete) } });
    expect((await p.r.render(job("html", webrtcHtml(prod.port), "pdf"))).ok).toBe(true);
    expect(prod.got.n).toBe(0);
    // QUIC (HTTP/3 over UDP) is off too: everything is TCP to the proxy.
    expect(browserArgs("/p", "http://127.0.0.1:1")).toContain("--disable-quic");
    // RenderDocument off: with it the single-process shell could end itself on a self-navigating document (#207).
    expect(browserArgs("/p", undefined).find((a) => a.startsWith("--disable-features="))).toMatch(
      /[=,]RenderDocument(,|$)/,
    );
  });

  it("redirects: every hop is checked again — an allowed URL that redirects to the app is stopped at the hop", async () => {
    app.hits.length = 0;
    const redirect = `http://127.0.0.1:${app.port}/redirect-to-api`;
    const after = `http://127.0.0.1:${app.port}/api/after-redirect`;
    let blockedHop = false;
    const wait = selfNavigation("/api/after-redirect", () => blockedHop);
    const { r, blocked } = renderer({
      launcher: unsandboxedLauncher,
      test: {
        csp: false,
        proxy: false,
        allowUrls: [redirect],
        ...wait,
        blocked: (u) => {
          blocked.push(u);
          if (u === after) blockedHop = true;
        },
      },
    });
    const html = `<!doctype html><p>r</p><script>window.go = () => setTimeout(() => { location.href = "${redirect}"; });</script>`;
    expect(await r.render(job("html", html, "pdf"))).toEqual(NOT_THE_DOCUMENT);
    expect(wait.landed()).toBe(true);
    // The allowed first hop went out (so the test does exercise a redirect); its target never did.
    expect(app.hits.map((h) => h.url)).toEqual(["/redirect-to-api"]);
    expect(blocked).toContain(`http://127.0.0.1:${app.port}/api/after-redirect`);
  });

  it("data:, blob: and file: — a frame, a worker or a navigation from them reaches nothing, and no local file is read", async () => {
    app.hits.length = 0;
    const secretDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-secret-")));
    closers.push(async () => fs.rmSync(secretDir, { recursive: true, force: true }));
    const secret = path.join(secretDir, "secret.html");
    fs.writeFileSync(secret, "<p>FAMILY-SECRET</p>");
    const target = `http://127.0.0.1:${app.port}/api/from-data`;
    const inner = encodeURIComponent(`<script>fetch("${target}");location.href="${target}"</script>`);
    const html = `<!doctype html><p>d</p>
<iframe src="data:text/html,${inner}"></iframe>
<iframe src="file://${secret}"></iframe>
<script>
  const w = new Worker(URL.createObjectURL(new Blob(['fetch("http://127.0.0.1:${app.port}/api/from-blob")'], { type: "text/javascript" })));
  setTimeout(() => { location.href = "file://${secret}"; }, 30);
</script>`;
    const seen: unknown[] = [];
    const { r } = renderer({
      test: {
        csp: false,
        afterLoad: async (send) => {
          seen.push(
            await send("Runtime.evaluate", { expression: "location.href + ' ' + document.body.innerText" }),
          );
        },
      },
    });
    await r.render(job("html", html, "pdf"));
    expect(app.hits).toEqual([]);
    expect(JSON.stringify(seen)).not.toContain("FAMILY-SECRET");
    expect(JSON.stringify(seen)).toContain(DOCUMENT_URL);
  });
});

describe.skipIf(!BROWSER || !darwin)("the macOS kernel layer itself (production launcher)", SLOW, () => {
  it("positive control: with every browser layer off, a document still renders inside the sandbox", async () => {
    const { r } = renderer({
      launcher: sandboxedLauncher,
      test: { csp: false, intercept: false, proxy: false },
    });
    const png = ok(await r.render(job("chart", chart, "png")));
    expect(isPng(png)).toBe(true);
  });

  it("files: the browser itself (asked over DevTools, past every web rule) cannot open a file outside its folders", async () => {
    const secretDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-secret-")));
    closers.push(async () => fs.rmSync(secretDir, { recursive: true, force: true }));
    const secret = path.join(secretDir, "secret.html");
    fs.writeFileSync(secret, "<p>FAMILY-SECRET</p>");
    const read = async (launcher: Launcher) => {
      const seen: unknown[] = [];
      const { r } = renderer({
        launcher,
        test: {
          afterLoad: async (send) => {
            await send("Fetch.disable");
            await send("Page.navigate", { url: `file://${secret}` });
            await new Promise((res) => setTimeout(res, 500));
            seen.push(
              await send("Runtime.evaluate", { expression: "document.body ? document.body.innerText : ''" }),
            );
          },
        },
      });
      await r.render(job("markdown", "x", "pdf"));
      return JSON.stringify(seen);
    };
    expect(await read(unsandboxedLauncher)).toContain("FAMILY-SECRET"); // control
    expect(await read(sandboxedLauncher)).not.toContain("FAMILY-SECRET");
  });

  it("smoke (not authoritative): Chrome in the sandbox with the policy switch dropped and every browser layer off sends no UDP", async () => {
    // A secondary check only: Chrome's gathering never reports "complete" here (after the kernel refuses the send it
    // closes each socket — a 701 candidate error — and stays "gathering"; measured over 50 s), so this render cannot
    // prove that no send came late. The kernel rule itself is checked deterministically by the probe (the next describe).
    const l = await udpListener();
    const { r } = renderer({
      launcher: sandboxedLauncher,
      test: {
        csp: false,
        intercept: false,
        proxy: false,
        args: dropWebrtcPolicy,
        afterLoad: afterIce((ice) => ice.complete || ice.errors > 0),
      },
    });
    expect((await r.render(job("html", webrtcHtml(l.port), "pdf"))).ok).toBe(true);
    expect(l.got.n).toBe(0);
  });

  it("the renderer's network policy, probed directly: no DNS, no UDP, no TCP but the proxy port", async () => {
    const l = await udpListener();
    const listen = async () => {
      const srv = net.createServer((c) => c.destroy());
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
      closers.push(() => new Promise<void>((res) => srv.close(() => res())));
      return (srv.address() as AddressInfo).port;
    };
    const proxyPort = await listen();
    const otherPort = await listen();
    const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-probe-")));
    closers.push(async () => fs.rmSync(workDir, { recursive: true, force: true }));
    const node = fs.realpathSync(process.execPath);
    const policy = rendererSandbox({
      browser: node,
      args: [],
      env: {},
      workDir,
      proxyPort,
      lockFd: -1,
      deadlineSec: 30,
    });
    const r = await runIsolated({
      ...policy,
      command: node,
      args: [path.join(FIXTURES, "net-probe.mjs"), String(l.port), String(proxyPort), String(otherPort)],
      read: [FIXTURES],
      timeoutMs: 20_000,
      maxOutputBytes: 100_000,
    });
    const out = JSON.parse(r.stdout) as Record<string, string>;
    expect(out.tcpProxy).toBe("ok"); // positive control: the one allowed way works
    expect(out.tcpOther).toMatch(/^err:/);
    expect(out.udpLocal).toMatch(/^err:/);
    expect(out.udpDns).toMatch(/^err:/);
    expect(out.lookup).toMatch(/^err:/);
    expect(l.got.n).toBe(0);
  });
});

// No browser needed: runs on every Mac, with or without the headless shell (#207 review).
describe.skipIf(!darwin)("the macOS kernel layer, probed without a browser", () => {
  it("the kernel refuses UDP under the renderer's own profile: a probe's send fails (EPERM), nothing arrives; without the profile it does", async () => {
    // The authoritative check of the kernel rule (#207 review): one process, one datagram, the errno — no inference
    // from how Chrome's ICE behaves.
    const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-probe-")));
    closers.push(async () => fs.rmSync(workDir, { recursive: true, force: true }));
    const node = fs.realpathSync(process.execPath);
    const probe = [path.join(FIXTURES, "net-probe.mjs"), "udp"];
    // Control: the same probe without the profile reaches the listener.
    const open = await udpListener();
    const c = spawnSync(node, [...probe, String(open.port)], { encoding: "utf8", timeout: 20_000 });
    expect(JSON.parse(c.stdout)).toEqual({ udpLocal: "sent" });
    expect(await within(SETTLE_MS, () => open.got.n > 0)).toBe(true);
    // Under the renderer's profile (the one its browser runs in): the send itself is refused by the kernel.
    const shut = await udpListener();
    const policy = rendererSandbox({
      browser: node,
      args: [],
      env: {},
      workDir,
      proxyPort: 9,
      lockFd: -1,
      deadlineSec: 30,
    });
    const r = await runIsolated({
      ...policy,
      command: node,
      args: [...probe, String(shut.port)],
      read: [FIXTURES],
      timeoutMs: 20_000,
      maxOutputBytes: 100_000,
    });
    expect(JSON.parse(r.stdout).udpLocal).toMatch(/^err:(EPERM|EACCES)$/);
    await new Promise((d) => setTimeout(d, 300));
    expect(shut.got.n).toBe(0);
  });
});
