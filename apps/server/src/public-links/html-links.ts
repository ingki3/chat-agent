import { decodeReferences } from "./references.js";

/**
 * The page of an HTML version as a browser's parser reads it (#362 C11, rounds 3–5) — the served original runs its
 * scripts, so the parser's scripting flag is on. Read in one pass, linear:
 * - the tokenizer as the HTML standard has it: tags and their attributes (a name's first value kept; a tag cut off by
 *   the end is none), character references (`decodeReferences`), comments of every form (`<!-->`, `--!>`, bogus ones),
 *   and the states the parser puts it in — RCDATA (`title`, `textarea`), raw text (`style`, `xmp`, `iframe`,
 *   `noembed`, `noframes`, `noscript`), script data with its escapes, PLAINTEXT;
 * - what the tree construction decides for these: SVG and MathML content (no raw text there, `<![CDATA[…]]>` is text,
 *   an element may close itself; HTML again at their integration points and after a breakout tag), a template's
 *   content (counted with the page), the tags it leaves out (a `form` inside a form, a `frame` outside a frameset,
 *   all but frames in a frameset document), and the end tags it ignores (the text on both sides is then one node).
 * It hands out each URL attribute's value (`link`, read) and each text node (`text`: text, CDATA, a comment's text)
 * with the address of the link it is in. Not followed: a misnested `a` the parser repeats (adoption agency — counted
 * once, as written), text the parser moves before a table (counted where it is written).
 */
export type HtmlSink = {
  /** A URL attribute's value, its references read. */
  attribute: (value: string) => void;
  /** A text node, with the `href` of the `a` it is in. */
  text: (t: string, link: string | undefined) => void;
};

/** The attributes a page's addresses are in (an element's link or the resource it loads). */
export const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "poster",
  "data",
  "cite",
  "xlink:href",
]);

const RCDATA: ReadonlySet<string> = new Set(["title", "textarea"]);
const RAW_TEXT: ReadonlySet<string> = new Set(["style", "xmp", "iframe", "noembed", "noframes", "noscript"]);
const VOID: ReadonlySet<string> = new Set([
  "area",
  "base",
  "basefont",
  "bgsound",
  "br",
  "col",
  "embed",
  "frame",
  "hr",
  "image",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
/** Start tags that end SVG or MathML content (and `font` with a colour, a face or a size). */
const BREAKOUT: ReadonlySet<string> = new Set(
  (
    "b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta " +
    "nobr ol p pre ruby s small span strong strike sub sup table tt u ul var"
  ).split(" "),
);
/**
 * SVG and MathML elements an HTML end tag does not reach past (they are special and bound every scope, so the parser
 * ignores the end tag there — #362 round 5).
 */
const END_STOPS: ReadonlySet<string> = new Set(
  ["math mi", "math mo", "math mn", "math ms", "math mtext", "math annotation-xml"].concat([
    "svg foreignobject",
    "svg desc",
    "svg title",
  ]),
);
/** Where the list of active formatting elements has a marker: an `a` before one is not the open `a` (below). */
const MARKERS: ReadonlySet<string> = new Set([
  "applet",
  "caption",
  "marquee",
  "object",
  "td",
  "template",
  "th",
]);
/** Elements of the head: before any of the body's content they keep a frameset document possible. */
const HEAD: ReadonlySet<string> = new Set([
  "html",
  "head",
  "base",
  "basefont",
  "bgsound",
  "link",
  "meta",
  "noframes",
  "script",
  "style",
  "template",
  "title",
  "noscript",
]);
/** Start tags after which the parser no longer makes a frameset document (`frameset-ok` off). */
const NOT_FRAMESET = new Set(
  "pre listing li dd dt button applet marquee object table area br embed img keygen wbr input hr textarea xmp iframe select".split(
    " ",
  ),
);

type Ns = "html" | "svg" | "math";
type Open = { name: string; ns: Ns; href?: string };

const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";
const isAlpha = (c: string | undefined) => !!c && /^[A-Za-z]$/.test(c);

/** A tag from `at` (just past its `<` or `</`): its name, attributes and end — undefined when the text ends first. */
function readTag(
  html: string,
  at: number,
): { name: string; attributes: Map<string, string>; selfClosing: boolean; end: number } | undefined {
  let i = at;
  while (i < html.length && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">") i++;
  const name = html.slice(at, i).toLowerCase();
  const attributes = new Map<string, string>();
  let selfClosing = false;
  for (;;) {
    while (isSpace(html[i]) || (html[i] === "/" && html[i + 1] !== ">")) i++;
    if (i >= html.length) return undefined;
    if (html[i] === ">") return { name, attributes, selfClosing, end: i + 1 };
    if (html[i] === "/" && html[i + 1] === ">") {
      selfClosing = true;
      return { name, attributes, selfClosing, end: i + 2 };
    }
    // An attribute's name: an `=` first is part of it.
    const from = i;
    i++;
    while (i < html.length && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">" && html[i] !== "=") i++;
    const attr = html.slice(from, i).toLowerCase();
    let j = i;
    while (isSpace(html[j])) j++;
    let value = "";
    if (html[j] === "=") {
      j++;
      while (isSpace(html[j])) j++;
      const q = html[j];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, j + 1);
        if (close === -1) return undefined;
        value = html.slice(j + 1, close);
        i = close + 1;
      } else if (q === ">") i = j;
      else {
        let k = j;
        while (k < html.length && !isSpace(html[k]) && html[k] !== ">") k++;
        value = html.slice(j, k);
        i = k;
      }
    } else i = j;
    if (!attributes.has(attr)) attributes.set(attr, decodeReferences(value, true));
  }
}

/**
 * Where raw text or RCDATA that `name` opened ends: its end tag (`</name` and white space, `/` or `>`). `low`: the page
 * in lower case (made once).
 */
function endTagAt(html: string, low: string, name: string, from: number): number {
  for (let at = low.indexOf(`</${name}`, from); at !== -1; at = low.indexOf(`</${name}`, at + 1)) {
    const c = html[at + 2 + name.length];
    if (c === undefined || isSpace(c) || c === "/" || c === ">") return at;
  }
  return html.length;
}

/**
 * Where a script's data ends (the standard's script data states): its `</script`, but not while an escape (`<!--`)
 * holds a `<script` (double escaped) — there `</script` only ends the double escape.
 */
function scriptEndAt(html: string, low: string, from: number): number {
  let i = from;
  // The next place of each mark from `i` on, looked for again only once `i` is past it (each search goes forward).
  const marks = ["-->", "<script", "</script"];
  const nextAt = [-2, -2, -2];
  const find = (k: number) => {
    if (nextAt[k] !== -1 && nextAt[k]! < i) nextAt[k] = low.indexOf(marks[k]!, i);
    return nextAt[k] === -1 ? html.length : nextAt[k]!;
  };
  let escaped = false;
  let double = false;
  const tagEnd = (at: number, name: string) => {
    const c = html[at + name.length];
    return c === undefined || isSpace(c) || c === "/" || c === ">";
  };
  while (i < html.length) {
    if (!escaped) {
      const lt = low.indexOf("<", i);
      // (Not escaped: each `<` looked at once.)
      if (lt === -1) return html.length;
      if (low.startsWith("</script", lt) && tagEnd(lt, "</script")) return lt;
      if (low.startsWith("<!--", lt)) {
        escaped = true;
        // `<!--` then `-->` at once (`<!-->`, `<!--->`) closes it again.
        i = lt + 4;
        if (low.startsWith(">", i)) escaped = false;
        else if (low.startsWith("->", i)) {
          escaped = false;
          i += 2;
        }
        continue;
      }
      i = lt + 1;
      continue;
    }
    // Escaped: `-->` ends it; `</script` ends the data (not double escaped) or the double escape; `<script` doubles.
    const next = Math.min(find(0), find(1), find(2));
    if (next >= html.length) return html.length;
    if (low.startsWith("-->", next)) {
      escaped = false;
      double = false;
      i = next + 3;
    } else if (low.startsWith("</script", next)) {
      if (!tagEnd(next, "</script")) i = next + 1;
      else if (double) {
        double = false;
        i = next + 8;
      } else return next;
    } else {
      if (tagEnd(next, "<script")) double = true;
      i = next + 7;
    }
  }
  return html.length;
}

/** A comment from `at` (its `<!--`): its text and where it ends (`-->`, `--!>`, the abrupt `<!-->` and `<!--->`). */
function commentAt(html: string, at: number): { text: string; end: number } {
  const from = at + 4;
  if (html[from] === ">") return { text: "", end: from + 1 };
  if (html.startsWith("->", from)) return { text: "", end: from + 2 };
  for (let k = html.indexOf("--", from); k !== -1; k = html.indexOf("--", k + 1)) {
    if (html[k + 2] === ">") return { text: html.slice(from, k), end: k + 3 };
    if (html[k + 2] === "!" && html[k + 3] === ">") return { text: html.slice(from, k), end: k + 4 };
  }
  return { text: html.slice(from), end: html.length };
}

/** An HTML page's links and text nodes (above), handed to `sink`. */
export function readHtml(html: string, sink: HtmlSink): void {
  const low = html.toLowerCase();
  const stack: Open[] = [];
  /** The text of the node being written — one node until an element starts or ends there. */
  let node = "";
  let nodeLink: string | undefined;
  // The link a text is in: the nearest `a` — not past a template (its content is a document of its own).
  const link = () => {
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k]!.name === "a") return stack[k]!.href;
      if (stack[k]!.name === "template" && stack[k]!.ns === "html") return undefined;
    }
    return undefined;
  };
  const addText = (t: string) => {
    if (!t) return;
    if (!node) nodeLink = link();
    node += t;
  };
  let formOpen = 0;
  let template = 0;
  let body = false;
  let framesetOk = true;
  let frameset = false;
  // What is found is handed out at the end: a frameset document replaces the body read so far (`bodyFrom` on).
  const found: (() => void)[] = [];
  let bodyFrom = -1;
  const out = {
    attribute: (v: string) => found.push(() => sink.attribute(v)),
    text: (t: string, l: string | undefined) => found.push(() => sink.text(t, l)),
  };
  const emitAttribute = (v: string) => out.attribute(v);
  const flushNode = () => {
    if (node) out.text(node, nodeLink);
    node = "";
  };
  const inForeign = () => {
    const top = stack.at(-1);
    return !!top && top.ns !== "html";
  };
  /** Whether a token at this point is read as HTML (the current node HTML, or an integration point). */
  const htmlHere = (startTag?: string) => {
    const top = stack.at(-1);
    if (!top || top.ns === "html") return true;
    if (top.ns === "svg" && (top.name === "foreignobject" || top.name === "desc" || top.name === "title"))
      return true;
    if (top.ns === "math" && ["mi", "mo", "mn", "ms", "mtext"].includes(top.name))
      return startTag === undefined || (startTag !== "mglyph" && startTag !== "malignmark");
    if (top.ns === "math" && top.name === "annotation-xml" && startTag === "svg") return true;
    return false;
  };
  const enterBody = (name?: string) => {
    if (!body && (name === undefined || !HEAD.has(name))) {
      body = true;
      flushNode();
      bodyFrom = found.length;
    }
  };

  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    const textEnd = lt === -1 ? n : lt;
    if (textEnd > i) {
      const t = decodeReferences(html.slice(i, textEnd), false);
      if (frameset) {
        // A frameset document keeps no text but white space.
      } else {
        if (/\S/.test(t)) {
          enterBody();
          framesetOk = false;
        }
        addText(t);
      }
    }
    if (lt === -1) break;
    i = lt;
    const c = html[i + 1];
    if (html.startsWith("<!--", i)) {
      const cm = commentAt(html, i);
      flushNode();
      if (!frameset) out.text(cm.text, undefined);
      i = cm.end;
      continue;
    }
    if (c === "!") {
      // CDATA where the current node is SVG's or MathML's (an integration point too: the tokenizer looks at the node).
      if (html.startsWith("<![CDATA[", i) && inForeign()) {
        const end = html.indexOf("]]>", i + 9);
        addText(html.slice(i + 9, end === -1 ? n : end));
        i = end === -1 ? n : end + 3;
        continue;
      }
      const end = html.indexOf(">", i + 2);
      const data = html.slice(i + 2, end === -1 ? n : end);
      i = end === -1 ? n : end + 1;
      // A DOCTYPE is no node; anything else after `<!` is a (bogus) comment.
      if (/^doctype/i.test(data)) continue;
      flushNode();
      if (!frameset) out.text(data, undefined);
      continue;
    }
    if (c === "?") {
      const end = html.indexOf(">", i + 2);
      flushNode();
      if (!frameset) out.text(html.slice(i + 1, end === -1 ? n : end), undefined);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (c === "/") {
      if (html[i + 2] === ">") {
        i += 3;
        continue;
      }
      if (!isAlpha(html[i + 2])) {
        if (i + 2 >= n) {
          addText("</");
          i = n;
          continue;
        }
        const end = html.indexOf(">", i + 2);
        flushNode();
        if (!frameset) out.text(html.slice(i + 2, end === -1 ? n : end), undefined);
        i = end === -1 ? n : end + 1;
        continue;
      }
      const tag = readTag(html, i + 2);
      if (!tag) break;
      i = tag.end;
      endTag(tag.name);
      continue;
    }
    if (!isAlpha(c)) {
      addText("<");
      i += 1;
      continue;
    }
    const tag = readTag(html, i + 1);
    if (!tag) break;
    i = tag.end;
    i = startTag(tag, i);
  }
  flushNode();
  for (const f of found) f();

  function endTag(name: string): void {
    if (frameset) {
      if (name === "frameset") {
        const k = stack.map((o) => o.name).lastIndexOf("frameset");
        if (k !== -1) stack.length = k;
      }
      return;
    }
    // In SVG or MathML: the nearest element of that name, unless an HTML one comes first. `br` and `p` leave the
    // SVG or MathML (not past an integration point) and are read as HTML there (#362 round 5: no reading them again).
    if (inForeign()) {
      if (name === "br" || name === "p") breakout();
      else
        for (let k = stack.length - 1; k >= 0; k--) {
          const o = stack[k]!;
          if (o.ns === "html") break;
          if (o.name === name) {
            flushNode();
            stack.length = k;
            return;
          }
        }
    }
    if (name === "br") {
      flushNode();
      return;
    }
    if (name === "form" && !template) formOpen = 0;
    let k = -1;
    for (let j = stack.length - 1; j >= 0; j--) {
      const o = stack[j]!;
      if (o.ns === "html" && o.name === name) {
        k = j;
        break;
      }
      if (name !== "template" && END_STOPS.has(`${o.ns} ${o.name}`)) break; // a template's end tag closes it anywhere
    }
    if (k === -1) {
      if (name === "p") flushNode(); // no paragraph in scope: an empty one is made, a node between
      return; // ignored: the text on both sides is one node
    }
    flushNode();
    if (name === "template") template = Math.max(0, template - 1);
    stack.length = k;
  }

  function breakout(): void {
    while (stack.length && !htmlHere()) stack.pop();
  }

  function startTag(tag: NonNullable<ReturnType<typeof readTag>>, at: number): number {
    let name = tag.name;
    if (frameset) {
      if (name === "frame") for (const [a, v] of tag.attributes) if (URL_ATTRIBUTES.has(a)) emitAttribute(v);
      if (name === "frameset") stack.push({ name, ns: "html" });
      if (name === "noframes") {
        const close = endTagAt(html, low, name, at);
        out.text(html.slice(at, close), undefined);
        return close >= n ? n : (readTag(html, close + 2)?.end ?? n);
      }
      return at;
    }
    if (!htmlHere(name) && inForeign()) {
      if (
        BREAKOUT.has(name) ||
        (name === "font" && ["color", "face", "size"].some((a) => tag.attributes.has(a)))
      ) {
        breakout();
        return startTag(tag, at);
      }
      // A foreign element: its attributes, no raw text; one that closes itself has no content.
      flushNode();
      for (const [a, v] of tag.attributes) if (URL_ATTRIBUTES.has(a)) emitAttribute(v);
      const href = tag.attributes.get("href");
      if (!tag.selfClosing)
        stack.push({ name, ns: stack.at(-1)!.ns, ...(href !== undefined ? { href } : {}) });
      return at;
    }
    // HTML.
    if (name === "image") name = "img";
    if (name === "html" || name === "body" || name === "head") {
      for (const [a, v] of tag.attributes) if (URL_ATTRIBUTES.has(a)) emitAttribute(v);
      if (name === "body") enterBody(name);
      return at;
    }
    if (name === "frameset") {
      if (framesetOk && !template) {
        // A frameset document: the body so far is gone.
        if (bodyFrom >= 0) found.length = bodyFrom;
        node = "";
        frameset = true;
        stack.length = 0;
        stack.push({ name, ns: "html" });
      }
      return at;
    }
    if (name === "frame") return at; // outside a frameset: left out
    if (name === "form" && formOpen && !template) return at; // a form in a form: left out
    enterBody(name);
    if (NOT_FRAMESET.has(name)) framesetOk = false;
    flushNode();
    for (const [a, v] of tag.attributes) if (URL_ATTRIBUTES.has(a)) emitAttribute(v);
    if (name === "form" && !template) formOpen = 1;
    if (name === "svg" || name === "math") {
      if (!tag.selfClosing) stack.push({ name, ns: name as Ns });
      return at;
    }
    if (VOID.has(name)) return at;
    if (name === "template") template++;
    if (name === "a")
      // An `a` while one is open (since the last marker): the parser takes the open one out first (the adoption
      // agency), so what follows is not in it. The copies the adoption agency makes are not counted (the limit above).
      for (let k = stack.length - 1; k >= 0; k--) {
        const o = stack[k]!;
        if (o.ns === "html" && MARKERS.has(o.name)) break;
        if (o.ns === "html" && o.name === "a") {
          stack.splice(k, 1);
          break;
        }
      }
    const href = name === "a" ? tag.attributes.get("href") : undefined;
    if (name === "plaintext") {
      stack.push({ name, ns: "html" });
      addText(html.slice(at));
      return n;
    }
    if (name === "script" || RAW_TEXT.has(name) || RCDATA.has(name)) {
      const close = name === "script" ? scriptEndAt(html, low, at) : endTagAt(html, low, name, at);
      const body = html.slice(at, close);
      stack.push({ name, ns: "html" });
      addText(RCDATA.has(name) ? decodeReferences(body, false) : body);
      if (close >= n) return n;
      const end = readTag(html, close + 2);
      flushNode();
      stack.pop();
      return end ? end.end : n;
    }
    stack.push({ name, ns: "html", ...(href !== undefined ? { href } : {}) });
    return at;
  }
}
