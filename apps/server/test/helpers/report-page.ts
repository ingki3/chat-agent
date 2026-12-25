import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { expect } from "vitest";
import { serveVersion } from "../../src/artifacts/serve.js";

/** A 깊이 조사 report's page (#386) as an HTML parser reads it — the pages are the server's own markup. */

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
export const isElement = (n: Node): n is Element => "tagName" in n;
const elements = (n: Node): Element[] => [
  ...(isElement(n) ? [n] : []),
  ...("childNodes" in n ? n.childNodes.flatMap(elements) : []),
];
export const text = (n: Node): string =>
  "value" in n ? n.value : "childNodes" in n ? n.childNodes.map(text).join("") : "";
const attr = (e: Element, name: string) => e.attrs.find((a) => a.name === name)?.value;
export const read = (html: string) => elements(parse(html));
export const linksOf = (html: string) =>
  read(html)
    .filter((e) => e.tagName === "a")
    .map((a) => attr(a, "href"));
/** The texts shown as code: outside text as it was written. */
export const codesOf = (html: string) =>
  read(html)
    .filter((e) => e.tagName === "code")
    .map(text);

/** Text from outside that would be markup, an address or a mark of Markdown (#386 C6). */
export const HOSTILE = [
  "<script>window.pwned=1</script>",
  '"><img src=x onerror=window.pwned=1>',
  '</a><a href="javascript:window.pwned=1">x',
  "<style>body{display:none}</style>",
  "<!-- 주석",
  "&lt;b&gt; &amp; &#x41;",
  "a `` b ``` c `",
  "줄\n바꿈\u2028끝",
] as const;

/**
 * `body` — a report's page as the server sends it — has no element, attribute or script of the text's own, and the
 * elements and links of the same page without the frame. `escapeBridge`: the app's own original, with its one script.
 */
export function expectInert(
  body: string,
  o: { title: string; content: string; escapeBridge: boolean; at: string },
): void {
  const { at, escapeBridge } = o;
  const all = read(body);
  expect(all.filter((e) => e.tagName === "script").length, at).toBe(escapeBridge ? 1 : 0);
  expect(
    all.filter((e) => ["img", "iframe", "object", "form"].includes(e.tagName)),
    at,
  ).toEqual([]);
  // The page's own two style elements, none from the text.
  expect(all.filter((e) => e.tagName === "style").length, at).toBe(2);
  expect(all.filter((e) => e.tagName === "title").map(text), at).toEqual([o.title]);
  for (const e of all)
    for (const a of e.attrs) {
      expect(a.name, at).not.toMatch(/^on/i);
      if (a.name === "href") expect(a.value, at).toMatch(/^(https?:|#)/);
    }
  const plain = serveVersion("markdown", o.title, o.content, { escapeBridge })!.body;
  expect(
    all.map((e) => e.tagName),
    at,
  ).toEqual(read(plain).map((e) => e.tagName));
  expect(linksOf(body), at).toEqual(linksOf(plain));
}
