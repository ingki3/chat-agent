// @module-tag browser
// Every test here carries the tag `browser` (#377): in CI they run in the tagged shard, which installs the Chrome
// Headless Shell (the other shards filter the tag out; loading this file needs no browser).
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countMapLinks } from "../src/public-links/check.js";
import { HTML_LINKS, isGoogleMap, URL_ATTRIBUTES } from "./fixtures/map-link-inputs.js";

/**
 * #362 C11 (round 4): the HTML rows' numbers as a browser's HTML parser reads the markup — each URL attribute's value
 * (character references decoded, as the parser gives it), resolved as an address the way the public page would. The check
 * (`countMapLinks(html, "html")`, public-links-location.test.ts) must give the same numbers. No network: the markup is
 * set as the page's content and nothing it names is loaded.
 */
describe("an HTML version's map links as a browser reads them (#362 C11)", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("every row of the HTML table: the browser's count is the table's — and the check's", async () => {
    const context = await browser.newContext({ javaScriptEnabled: false, offline: true });
    const page = await context.newPage();
    // Nothing is fetched: every request the markup would make is refused before it leaves.
    await page.route("**/*", (route) => route.abort());
    const found: [string, number, number][] = [];
    try {
      for (const [html] of HTML_LINKS) {
        await page.setContent(`<!doctype html><html><body>${html}</body></html>`, { waitUntil: "commit" });
        const values = await page.evaluate((names) => {
          const out: string[] = [];
          for (const el of Array.from(document.querySelectorAll("*")))
            for (const name of names) {
              const v = el.getAttribute(name);
              if (v === null) continue;
              try {
                // Resolved as on the public page (an https page of its own: a relative address stays there).
                out.push(new URL(v, "https://artifact.invalid/").href);
              } catch {
                // not an address
              }
            }
          return out;
        }, URL_ATTRIBUTES);
        found.push([html, values.filter((v) => isGoogleMap(v)).length, countMapLinks(html, "html")]);
      }
      // Every row at once: the browser's count is the table's, and the check's is the browser's.
      expect(found.map(([html, browserCount]) => [html, browserCount])).toEqual(
        HTML_LINKS.map(([h, n]) => [h, n]),
      );
      expect(found.map(([html, , checked]) => [html, checked])).toEqual(HTML_LINKS.map(([h, n]) => [h, n]));
    } finally {
      await context.close();
    }
  });
});
