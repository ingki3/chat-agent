import { SaxesParser } from "saxes";
import { URL_ATTRIBUTES, type HtmlSink } from "./html-links.js";

/**
 * The page of an SVG version (#362 C11, round 5): it is served as XML (`image/svg+xml`, artifacts/serve.ts), so a
 * browser reads it with its XML parser — read here with one (`saxes`, linear): elements and their attributes (XML's
 * references; an element may close itself anywhere), text, CDATA and comments as text, the general entities of the
 * internal DTD expanded, a prefix used without its namespace an error. A browser shows the document up to its first
 * error: so does this reader (it stops there).
 */
export function readSvg(svg: string, sink: HtmlSink): void {
  // Namespaces are checked here (saxes' own checking grows faster than the nesting: not used).
  const parser = new SaxesParser({ xmlns: false, position: false });
  const stop = new Error("stop");
  parser.on("error", () => {
    throw stop;
  });
  /** The prefixes declared around the current element (each declaration counted), and each open element's own. */
  const bound = new Map<string, number>([["xml", 1]]);
  const declared: string[][] = [];
  // Each open element: whether it is a link (`a`) and its `href` — a text's link is the nearest `a` around it.
  const links: { a: boolean; href?: string }[] = [];
  const link = () => {
    for (let k = links.length - 1; k >= 0; k--) if (links[k]!.a) return links[k]!.href;
    return undefined;
  };
  const prefixOf = (name: string) => {
    const colon = name.indexOf(":");
    return colon === -1 ? undefined : name.slice(0, colon);
  };
  parser.on("doctype", (doctype) => {
    // The internal subset's general entities (not parameter ones): their values, character references read.
    for (const m of doctype.matchAll(/<!ENTITY\s+([A-Za-z_:][\w.:-]*)\s+(?:"([^"]*)"|'([^']*)')\s*>/g)) {
      const value = (m[2] ?? m[3]!).replace(
        /&#(?:x([0-9a-fA-F]+)|([0-9]+));/g,
        (_, hex: string, dec: string) => String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)),
      );
      if (!(m[1]! in parser.ENTITIES)) parser.ENTITIES[m[1]!] = value;
    }
  });
  parser.on("opentag", (tag) => {
    const attributes = tag.attributes as Record<string, string>;
    const own: string[] = [];
    for (const name of Object.keys(attributes))
      if (name.startsWith("xmlns:")) {
        const p = name.slice(6);
        bound.set(p, (bound.get(p) ?? 0) + 1);
        own.push(p);
      }
    // A prefix without its namespace: the browser's parser stops there.
    for (const name of [tag.name, ...Object.keys(attributes)]) {
      const p = prefixOf(name);
      if (p !== undefined && p !== "xmlns" && !bound.get(p)) throw stop;
    }
    let href: string | undefined;
    for (const [name, value] of Object.entries(attributes)) {
      if (URL_ATTRIBUTES.has(name)) sink.attribute(value);
      if (name === "href") href = value;
    }
    const local = tag.name.slice(tag.name.indexOf(":") + 1);
    declared.push(own);
    links.push({ a: local === "a", ...(href !== undefined ? { href } : {}) });
    if (tag.isSelfClosing) close();
  });
  const close = () => {
    for (const p of declared.pop() ?? []) bound.set(p, bound.get(p)! - 1);
    links.pop();
  };
  parser.on("closetag", (tag) => {
    if (!tag.isSelfClosing) close();
  });
  parser.on("text", (t) => sink.text(t, link()));
  parser.on("cdata", (t) => sink.text(t, link()));
  parser.on("comment", (t) => sink.text(t, undefined));
  try {
    parser.write(svg);
    parser.close();
  } catch (e) {
    if (e !== stop) throw e;
  }
}
