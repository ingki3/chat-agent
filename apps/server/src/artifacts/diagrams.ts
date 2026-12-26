import fs from "node:fs";
import path from "node:path";
import { SaxesParser } from "saxes";
import { z } from "zod";
import { knownSecrets, KnownSecrets, MIN_KNOWN_LENGTH, scrubKnown } from "../secrets/known.js";
import type { CdpPipe } from "./browser.js";
import type { Served } from "./serve.js";

/**
 * The mermaid blocks of a markdown document as pictures in its PDF (#183; docs/decisions/isolation.md "PDF의 다이어그램").
 *
 * Before the document is printed, the export's own browser opens a **drawing page**: an empty document with the
 * diagram frame's policy and no script of its own, every request but that document refused (the CDN too). The server
 * runs the app's diagram bundle in it over DevTools and hands it each block's source as an argument, never as code.
 * What comes back is untrusted: it is used only if it has the right shape and size, is a well-formed SVG, and shows
 * none of the secrets known when the PDF was asked for (`KnownText`). It goes into the document as an `<img>`; the
 * document's own page keeps its policy and has no script. A block that is not drawn stays code.
 *
 * The drawing ends at one deadline (from before the page is opened to the last check of a picture) or at the picture
 * that would take the pictures together over their limit: those confirmed before stay, everything after is code. The
 * print starts only once the browser says that the drawing page is gone.
 */

const PAGE_URL = "https://diagram.invalid/";
const PAGE =
  '<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body><div id="host"></div></body></html>';
/** The diagram frame's policy (`mermaid-frame.ts`) without its scripts: the bundle is run over DevTools. */
export const DRAW_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; " +
  "font-src 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; " +
  "base-uri 'none'; frame-ancestors 'none'; webrtc 'block'";
/** First of all: only in the drawing page itself, and no WebRTC (`connect-src` does not cover it). */
const BOOT =
  `if(location.href!=="${PAGE_URL}")throw 0;` +
  "Object.getOwnPropertyNames(self).forEach(function(n){if(/^(webkit|moz)?RTC/.test(n))" +
  "Object.defineProperty(self,n,{value:undefined,writable:false,configurable:false})});";

/** Largest SVG used (characters): the app's `MAX_SVG`. */
const MAX_SVG = 2_000_000;

/** A finished mermaid block of an exported page (`visualHtmlExtension`): its code, without the last line break. */
export const diagramBlock = (code: string) =>
  `<pre data-diagram><code class="language-mermaid">${code}\n</code></pre>`;
const BLOCK = /<pre data-diagram><code class="language-mermaid">([^<]*)\n<\/code><\/pre>/g;
export const hasDiagram = (body: string) => body.includes("<pre data-diagram>");
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
const plain = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => NAMED[e]!);

/** The sources of a page's marked blocks, as they are handed to the drawing page. */
export const diagramSources = (body: string) => [...body.matchAll(BLOCK)].map((m) => plain(m[1]!));

/** Only in a document with a picture: each on one page, with the heading above it. */
const STYLE =
  "<style>.md :is(h1,h2,h3){break-after:avoid}.diagram{break-inside:avoid;margin:0 0 12px}" +
  ".diagram img{max-width:100%;max-height:10.4in;width:auto;height:auto}</style></head>";

/** Without what a line break in a label adds or takes: white space, invisible marks, the hyphen of a cut word. */
const compact = (s: string) => s.replace(/[\s\p{Cf}-]+/gu, "");

/** The secrets known when it is made: looked for in a text as they are, and with line breaks taken out of both. */
export class KnownText {
  private readonly whole = new KnownSecrets();
  private readonly tight = new KnownSecrets();
  /** Too short for the registry once compacted: looked for as they are. */
  private readonly short: string[] = [];

  constructor(values: readonly string[] = knownSecrets.list()) {
    for (const v of values) {
      this.whole.add(v, { fresh: true });
      const c = compact(v);
      this.tight.add(c, { fresh: true });
      if (c && c.length < MIN_KNOWN_LENGTH) this.short.push(c);
    }
  }

  in(text: string): boolean {
    const hit = (t: string, registry: KnownSecrets) => scrubKnown(t, { tail: false, registry }) !== t;
    const c = compact(text);
    return hit(text, this.whole) || hit(c, this.tight) || this.short.some((s) => c.includes(s));
  }
}

/**
 * All text of an SVG but its styles, in document order; undefined if it is not a well-formed SVG, or has math: what a
 * formula shows is not always its text in that order (seen with a sequence diagram's `$$…$$`), so it cannot be checked.
 */
export function svgText(svg: string): string | undefined {
  const parser = new SaxesParser({ xmlns: true });
  let ok = true;
  let root: string | undefined;
  let style = 0;
  let text = "";
  parser.on("error", () => void (ok = false));
  parser.on("doctype", () => void (ok = false));
  parser.on("opentag", (t) => {
    root ??= `${t.uri} ${t.local}`;
    if (t.local === "style") style++;
    if (t.local === "math") ok = false;
  });
  parser.on("closetag", (t) => {
    if (t.local === "style") style--;
  });
  const add = (t: string) => {
    if (!style) text += t;
  };
  parser.on("text", add);
  parser.on("cdata", add);
  parser.write(svg).close();
  return ok && root === "http://www.w3.org/2000/svg svg" ? text : undefined;
}

const Created = z.object({ targetId: z.string().min(1).max(200) });
const Attached = z.object({ sessionId: z.string().min(1).max(200) });
const Paused = z.object({
  requestId: z.string().min(1).max(200),
  request: z.object({ url: z.string().max(1_000_000) }),
  resourceType: z.string().max(100).optional(),
});
const Side = z.number().int().positive().max(1_000_000);
/** What `drawForExport` (apps/web/src/mermaid-frame/main.ts) gives: `text` is the source as it was drawn. */
const Drawn = z.object({
  svg: z.string().max(MAX_SVG),
  width: Side,
  height: Side,
  text: z.string().max(20_000),
});

export type DrawOptions = {
  bundle: string;
  known: KnownText;
  /** The whole drawing's time, and the characters of its pictures together. */
  drawMs: number;
  maxDrawnChars: number;
  /** Tests: the clock, and the requests refused. */
  now?: (() => number) | undefined;
  blocked?: ((url: string) => void) | undefined;
};

/** The document with its diagrams drawn. Throws when the browser is gone or breaks the protocol. */
export async function drawDiagrams(cdp: CdpPipe, doc: Served, o: DrawOptions): Promise<Served> {
  const sources = diagramSources(doc.body);
  if (!sources.length) return doc;
  const now = o.now ?? (() => performance.now());
  const deadline = now() + o.drawMs;
  let session: string | undefined;
  let over = false;
  let expire = () => {};
  const expired = new Promise<undefined>((resolve) => (expire = () => resolve(undefined)));
  const timer = setTimeout(() => {
    over = true;
    expire();
    // What still runs in the page is stopped: it would hold back the page's own end.
    if (session) void cdp.send("Runtime.terminateExecution", {}, session);
  }, o.drawMs);
  /** One command's result; undefined when it was refused. */
  const tell = (method: string, params: Record<string, unknown>, sessionId?: string) =>
    cdp.send(method, params, sessionId).catch((e: unknown) => {
      if (cdp.error) throw e;
      return undefined;
    });
  /** The time is over — by the clock too: an answer may be read before a timer that is already due. */
  const late = () => over || now() >= deadline;
  /** The same, undefined too once the time is over (nothing more is sent, a late answer dropped). */
  const ask = async (method: string, params: Record<string, unknown> = {}, sessionId = session) =>
    late() ? undefined : Promise.race([expired, tell(method, params, sessionId)]);
  const pictures: string[] = [];

  /** Draws into `pictures`, up to a limit. */
  const draw = async (targetId: string) => {
    const attached = await ask("Target.attachToTarget", { targetId, flatten: true });
    if (!attached) return;
    const { sessionId } = Attached.parse(attached);
    session = sessionId;
    let delivered = false;
    cdp.on((m) => {
      if (m.method !== "Fetch.requestPaused" || m.sessionId !== sessionId) return;
      const { requestId, request, resourceType } = Paused.parse(m.params);
      if (request.url === PAGE_URL && resourceType === "Document" && !delivered) {
        delivered = true;
        const responseHeaders = [
          { name: "Content-Type", value: "text/html; charset=utf-8" },
          { name: "Content-Security-Policy", value: DRAW_CSP },
          { name: "X-DNS-Prefetch-Control", value: "off" },
        ];
        const body = Buffer.from(PAGE, "utf8").toString("base64");
        void cdp.send(
          "Fetch.fulfillRequest",
          { requestId, responseCode: 200, responseHeaders, body },
          sessionId,
        );
      } else {
        o.blocked?.(request.url);
        void cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId);
      }
    });
    if (!(await ask("Fetch.enable", { patterns: [{ urlPattern: "*" }] }))) return;
    if (!(await ask("Page.enable"))) return;
    // The size of the app's diagram frame: some diagrams are as wide as their page.
    const size = { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false };
    if (!(await ask("Emulation.setDeviceMetricsOverride", size))) return;
    const loaded = cdp.wait("Page.loadEventFired", sessionId);
    if (!(await ask("Page.navigate", { url: PAGE_URL }))) return;
    if (!(await Promise.race([expired, loaded]))) return;
    const expression = `${BOOT}\n${o.bundle}\n;AgentLeeMermaidFrame`;
    const run = await ask("Runtime.evaluate", { expression, allowUnsafeEvalBlockedByCSP: false });
    const objectId = (run?.result as { objectId?: unknown } | undefined)?.objectId;
    if (run?.exceptionDetails || typeof objectId !== "string") return;

    let total = 0;
    for (const [i, source] of sources.entries()) {
      // Here for every way the block before it ended: a picture, or one of the refusals.
      if (late()) return;
      const answer = await ask("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function(source,id){return this.drawForExport(source,id)}",
        arguments: [{ value: source }, { value: i }],
        awaitPromise: true,
        returnByValue: true,
      });
      const drawn = Drawn.safeParse((answer?.result as { value?: unknown } | undefined)?.value);
      if (!drawn.success) continue;
      const { svg, width, height, text } = drawn.data;
      const shown = svgText(svg);
      if (shown === undefined || [source, text, shown].some((t) => o.known.in(t))) continue;
      const picture =
        `<p class="diagram"><img alt="다이어그램" width="${width}" height="${height}" ` +
        `src="data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}"></p>`;
      total += svg.length;
      if (late() || total > o.maxDrawnChars) return;
      pictures[i] = picture;
    }
  };

  try {
    // The page is made only once its end will be told. Its making is waited for past the deadline too: it must be closed.
    if (!(await ask("Target.setDiscoverTargets", { discover: true })) || late()) return doc;
    const created = await tell("Target.createTarget", { url: "about:blank" });
    if (!created) return doc;
    const { targetId } = Created.parse(created);
    // Asked for before the page is told to close: its end may be told before that command's reply.
    const gone = new Promise<void>((resolve) => {
      cdp.on((m) => {
        if (m.method === "Target.targetDestroyed" && !m.sessionId && m.params?.targetId === targetId)
          resolve();
      });
      cdp.onClose(() => resolve());
    });
    await draw(targetId);
    void cdp.send("Target.closeTarget", { targetId });
    await gone;
    if (cdp.error) throw cdp.error;
  } finally {
    clearTimeout(timer);
  }
  if (!pictures.length) return doc;
  let i = 0;
  const body = doc.body.replace(BLOCK, (code) => pictures[i++] ?? code).replace("</head>", () => STYLE);
  return { ...doc, body };
}

/** The diagram bundle of the app's build (`frameBundle`, apps/web/vite.config.ts), read when first asked for. */
export function diagramBundle(webDist: string): () => string | undefined {
  let bundle: string | undefined;
  return () => {
    try {
      if (bundle === undefined) {
        const dir = path.join(webDist, "assets");
        const files = fs.readdirSync(dir).filter((f) => /^mermaid-frame-[0-9a-f]+\.js$/.test(f));
        // Exactly one, or it is not known which is the build's.
        if (files.length === 1) bundle = fs.readFileSync(path.join(dir, files[0]!), "utf8");
      }
    } catch {
      // no build here: diagrams stay code
    }
    return bundle;
  };
}
