// @module-tag browser
// Every test here carries the tag `browser` (#377): in CI they run in the tagged shard, which installs the Chrome
// Headless Shell (the other shards filter the tag out; loading this file needs no browser).
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countMapLinks } from "../src/public-links/check.js";
import {
  HTML_LINKS,
  HTML_PENDING,
  HTML_REPAIRS,
  HTML_TEXT,
  htmlDocuments,
  SVG_PENDING,
  SVG_ROWS,
  svgDocuments,
  URL_ATTRIBUTES,
} from "./fixtures/map-link-inputs.js";

/**
 * #362 C11 (rounds 4–5): an HTML or SVG version's map links as a browser reads it — the page a visitor gets. An HTML
 * version is parsed as its page is (scripting on: the served original runs its scripts, so a `noscript` is text); an
 * SVG version as the XML it is served as (`image/svg+xml`), up to its first error. What the browser has:
 * - every URL attribute of every element (a template's content too), resolved as an address on the page;
 * - every text, CDATA, comment and processing instruction node, counted as the check counts a text (`countMapLinks(text)`) — except a text
 *   inside a link that is that link's own address (one link, as the check counts it).
 * The check (`countMapLinks(…, "html" | "svg")`) must give the same number for the pinned rows and for generated
 * documents. No network: the markup is written into the page and nothing it names is loaded.
 */
const BROWSER_COUNT = `(names) => {
  function isMap(v) {
    try {
      const u = new URL(v, "https://artifact.invalid/");
      return u.host === "www.google.com" && (u.pathname === "/maps" || u.pathname.startsWith("/maps/"));
    } catch (e) {
      return false;
    }
  }
  function own(t, a) {
    if (!a) return false;
    const h = a.getAttribute("href");
    if (h === null) return false;
    const x = t.trim(), y = h.trim();
    return x === y || "http://" + x === y;
  }
  return (root) => {
    let attrs = 0;
    const texts = [];
    const walk = (node) => {
      const w = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_CDATA_SECTION | NodeFilter.SHOW_PROCESSING_INSTRUCTION);
      // An element as the root (an SVG document's) is looked at too.
      for (let n = node.nodeType === 1 ? w.currentNode : w.nextNode(); n; n = w.nextNode()) {
        if (n.nodeType === 1) {
          for (const name of names) {
            const v = n.getAttribute(name);
            if (v !== null && isMap(v)) attrs++;
          }
          if (n.content && n.localName === "template") walk(n.content);
        } else if (n.nodeType === 8 || n.nodeType === 7 || !own(n.data, n.parentElement && n.parentElement.closest("a"))) texts.push(n.data);
      }
    };
    walk(root);
    return { attrs, texts };
  };
}`;

describe("an HTML or SVG version's map links as a browser reads them (#362 C11)", () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch();
    const context = await browser.newContext({ javaScriptEnabled: true, offline: true });
    page = await context.newPage();
    // Nothing is fetched: every request the markup would make is refused before it leaves (a data: page is no request).
    await page.route("**/*", (route) =>
      route.request().url().startsWith("data:") ? route.continue() : route.abort(),
    );
  });
  afterAll(async () => {
    await browser?.close();
  });

  /** Each HTML document parsed as a page is (a document written with scripting on): what the browser has. */
  const htmlCounts = async (docs: readonly string[]) => {
    await page.setContent("<!doctype html><title>t</title>", { waitUntil: "commit" });
    const found = (await page.evaluate(`(() => {
      const count = (${BROWSER_COUNT})(${JSON.stringify(URL_ATTRIBUTES)});
      const docs = ${JSON.stringify(docs)};
      const out = [];
      for (const html of docs) {
        document.open();
        document.write(html);
        document.close();
        out.push(count(document));
      }
      return out;
    })()`)) as { attrs: number; texts: string[] }[];
    return found.map((f) => f.attrs + f.texts.reduce((n, t) => n + countMapLinks(t), 0));
  };

  /** Each SVG document opened as a page is (`image/svg+xml`): what the browser shows, up to its first error. */
  const svgCounts = async (docs: readonly string[]) => {
    const out: number[] = [];
    for (const svg of docs) {
      await page.goto(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      const f = (await page.evaluate(`(() => {
        const count = (${BROWSER_COUNT})(${JSON.stringify(URL_ATTRIBUTES)});
        // After an error the browser shows its message, then the document up to the error: that document only.
        const root = document.getElementsByTagNameNS("http://www.w3.org/2000/svg", "svg")[0];
        return root ? count(root) : { attrs: 0, texts: [] };
      })()`)) as { attrs: number; texts: string[] };
      out.push(f.attrs + f.texts.reduce((n, t) => n + countMapLinks(t), 0));
    }
    return out;
  };

  it("every row of the HTML tables: the browser's count is the table's — and the check's", async () => {
    const rows = [...HTML_LINKS, ...HTML_TEXT];
    const browserCounts = await htmlCounts(rows.map(([h]) => h));
    expect(rows.map(([h], k) => [h, browserCounts[k]])).toEqual(rows.map(([h, n]) => [h, n]));
    expect(rows.map(([h]) => [h, countMapLinks(h, "html")])).toEqual(rows.map(([h, n]) => [h, n]));
  });

  it("the documented limit: a link the parser repeats in misnested markup — the browser counts each, the check once", async () => {
    expect(await htmlCounts(HTML_REPAIRS.map(([h]) => h))).toEqual(
      HTML_REPAIRS.map(([, browser]) => browser),
    );
    expect(HTML_REPAIRS.map(([h]) => countMapLinks(h, "html"))).toEqual(
      HTML_REPAIRS.map(([, , check]) => check),
    );
  });

  it("1,500 generated HTML documents (raw text, foreign content, CDATA, comments, references): the check's count is the browser's", async () => {
    const docs = htmlDocuments(1500, 362);
    expect(new Set(docs).size).toBeGreaterThan(1485);
    const browserCounts = await htmlCounts(docs);
    const differ = docs
      .map((html, k) => ({ html, browser: browserCounts[k], check: countMapLinks(html, "html") }))
      .filter((d) => d.browser !== d.check);
    expect(differ).toEqual([]);
  });

  it("every SVG row and 200 generated SVG documents, opened as served: the check's count is the browser's", async () => {
    expect(await svgCounts(SVG_ROWS.map(([s]) => s))).toEqual(SVG_ROWS.map(([, n]) => n));
    const docs = svgDocuments(200, 362);
    const browserCounts = await svgCounts(docs);
    const differ = docs
      .map((svg, k) => ({ svg, browser: browserCounts[k], check: countMapLinks(svg, "svg") }))
      .filter((d) => d.browser !== d.check);
    expect(differ).toEqual([]);
  });

  it("#362 part 1: the rows the check does not count so yet — the browser's count is the one pinned for them", async () => {
    // After the SVG rows the page is an XML document: an HTML one again first (the HTML rows write into it).
    await page.goto("about:blank");
    expect(await htmlCounts(HTML_PENDING.map(([h]) => h))).toEqual(HTML_PENDING.map(([, n]) => n));
    expect(await svgCounts(SVG_PENDING.map(([s]) => s))).toEqual(SVG_PENDING.map(([, n]) => n));
  });
});
