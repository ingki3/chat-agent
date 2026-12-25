import { SaxesParser } from "saxes";
import { URL_ATTRIBUTES, type HtmlSink } from "./html-links.js";

/**
 * The page of an SVG version (#362 C11, round 5; U5): it is served as XML (`image/svg+xml`, artifacts/serve.ts), so a
 * browser reads it with its XML parser — Chromium with xml-rs 1.4.0 (`xml_document_parser_rs.cc`), whose rules are
 * followed here. Read in one pass, linear:
 * - `saxes` reads the markup (elements and their attributes, text, CDATA, comments, processing instructions); in front
 *   of it one state machine (`Front`) reads the document left to right and hands saxes what the browser's parser
 *   reads: the DOCTYPE and its internal subset are read here (`readDoctype`: general and parameter entities, ATTLIST
 *   defaults), and an entity is expanded where it is used — in a text its replacement text is read again as markup in
 *   place of the reference (a tag, CDATA or comment it opens is closed by what follows), in an attribute it is put in
 *   as it is; comments, CDATA and processing instructions keep their `&` as written.
 * - xml-rs' own limits: at most 10 entities read one inside the other before the document goes on, and none read while
 *   more than 1,000,000 characters wait (`Source.reparse`); a parser error there, as anywhere, ends the page: the
 *   browser shows the document up to its first error, and so does this reader (the text before it in the same node is
 *   not on the page).
 * - ATTLIST defaults (the first for a name; `#FIXED` too) are added to each element of that name written without
 *   them; a namespace a default declares is declared there. At most 8 URL attributes: a constant per element.
 * - Its own limit (a meter, not the browser's): the characters entities put in and the defaults applied (16 each,
 *   `DEFAULT_COST`; `EXPANSION`, in proportion to the version's size) — the browser expands an entity at each reference, which grows faster than the document. Reading
 *   stops there; `readSvg` then answers `true` (the count is the one before that point — a text's characters before a
 *   reference that passed it included, with their link; an element whose attribute it passed is not read).
 */
export function readSvg(svg: string, sink: HtmlSink): boolean {
  // Namespaces are checked here (saxes' own checking grows faster than the nesting: not used).
  const parser = new SaxesParser({ xmlns: false, position: false });
  const stop = new Error("stop");
  parser.on("error", () => {
    throw stop;
  });
  const meter = { left: EXPANSION(svg.length) };
  const dtd: Dtd = { entities: new Map(), defaults: new Map(), named: new Map(), prefixes: new Map() };
  /** The prefixes declared around the current element (each declaration counted), and each open element's own. */
  const bound = new Map<string, number>([["xml", 1]]);
  const declared: string[][] = [];
  // Each open element: the nearest `a` around it, itself included (its `href`) — a text's link (one step each).
  const links: ({ href?: string } | undefined)[] = [];
  const link = () => links.at(-1)?.href;
  const prefixOf = (name: string) => {
    const colon = name.indexOf(":");
    return colon === -1 ? undefined : name.slice(0, colon);
  };
  let capped = false;
  let rooted = false;
  parser.on("opentag", (tag) => {
    rooted = true;
    const attributes = tag.attributes as Record<string, string>;
    const own: string[] = [];
    const bind = (p: string) => {
      bound.set(p, (bound.get(p) ?? 0) + 1);
      own.push(p);
    };
    for (const name of Object.keys(attributes)) if (name.startsWith("xmlns:")) bind(name.slice(6));
    // The DTD's defaults for an element of this name written without them (xml-rs: before the prefixes are checked).
    const defaults = dtd.defaults.get(tag.name);
    const added: Default[] = [];
    if (defaults) {
      meter.left -= DEFAULT_COST * defaults.length;
      if (meter.left < 0) {
        capped = true;
        throw stop;
      }
      // Each default's prefixes were taken when it was declared (the same strings for every element: never sliced or
      // searched again — #362 round 11's sweep).
      // The names written, as a set: a default's name is looked up by its own hash, kept with it (not made a property
      // key again for each element).
      const written = new Set(Object.keys(attributes));
      for (const d of defaults) {
        if (written.has(d.name)) continue;
        if (d.declares !== undefined) bind(d.declares);
        else if (d.name !== "xmlns") added.push(d);
      }
    }
    // A prefix without its namespace: the browser's parser stops there.
    for (const name of [tag.name, ...Object.keys(attributes)]) {
      const p = prefixOf(name);
      if (p !== undefined && p !== "xmlns" && !bound.get(p)) throw stop;
    }
    for (const d of added)
      if (d.prefix !== undefined && d.prefix !== "xmlns" && !bound.get(d.prefix)) throw stop;
    let href: string | undefined;
    for (const [name, value] of [
      ...Object.entries(attributes),
      ...added.map((d) => [d.name, d.value] as const),
    ]) {
      if (URL_ATTRIBUTES.has(name)) sink.attribute(value);
      sink.value?.(value);
      if (name === "href") href = value;
    }
    const local = tag.name.slice(tag.name.indexOf(":") + 1);
    declared.push(own);
    links.push(local === "a" ? (href !== undefined ? { href } : {}) : links.at(-1));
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
  // Comments and processing instructions are on the page inside its root only.
  parser.on("comment", (t) => {
    if (links.length) sink.text(t, undefined);
  });
  parser.on("processinginstruction", (pi) => {
    if (links.length) sink.text(pi.body, undefined);
  });
  try {
    const end = readFront(svg, dtd, meter, parser, () => rooted);
    if (end === "capped" || end === "cappedInText") capped = true;
    // #362 review round 7: stopped by the meter in a text — the browser reads on (its parser has no such meter), so
    // what the text holds so far is on the page, with the link it is in (saxes keeps it until the text ends). An XML
    // error is the browser's own stop: that text is not on the page (above). Round 8: the text goes on past it (the
    // reference's text and more) — handed as cut, so only an address whose end is read there counts.
    if (end === "cappedInText" && links.length) {
      const pending = (parser as unknown as { text: string }).text;
      if (pending) sink.text(pending, link(), true);
    }
    if (end === "done") parser.close();
  } catch (e) {
    if (e !== stop) throw e;
  }
  return capped;
}

/** xml-rs' `DEFAULT_MAX_ENTITY_EXPANSION_DEPTH` and `…_LENGTH` (characters waiting to be read). */
const MAX_DEPTH = 10;
const MAX_WAITING = 1_000_000;
/** What a default applied to an element costs on the meter (a namespace it declares, a prefix checked: 16 characters). */
const DEFAULT_COST = 16;
/** The meter: characters entities may put in a version of `length` (UTF-16 units), and defaults applied. */
export const EXPANSION = (length: number) => 4_000_000 + 8 * length;

type Dtd = {
  /** General entities by name, parameter entities by `%name`: their replacement text. */
  entities: Map<string, string>;
  /** ATTLIST defaults by the element's name as written. */
  defaults: Map<string, Default[]>;
  /** The names `defaults` holds for each element. */
  named: Map<string, Set<string>>;
  /** Each prefix the defaults name, one string for each (a prefix looked up for every element is the same string). */
  prefixes: Map<string, string>;
};
type Meter = { left: number };
/**
 * An ATTLIST default: the attribute's name as written, its value, and — taken once, when it is declared — the prefix it
 * declares (`xmlns:p`) and its own prefix (`p:y`).
 */
type Default = { name: string; value: string; declares?: string; prefix?: string };

/** Code points in `s` (xml-rs counts characters). */
function codePoints(s: string): number {
  let n = s.length;
  for (let k = 0; k < s.length; k++) {
    const c = s.charCodeAt(k);
    if (c >= 0xdc00 && c <= 0xdfff) n--;
  }
  return n;
}

/**
 * The characters the parser reads: the document's (line ends made `\n`), and before them, the replacement texts an
 * entity put back to be read again (xml-rs' `Lexer::reparse`: the last one first). `depth` counts the entities read
 * since a character of the document itself was last read.
 */
class Source {
  private readonly frames: { s: string; i: number }[] = [];
  private waiting = 0;
  private depth = 0;
  private i = 0;
  constructor(private readonly doc: string) {}
  /** The next UTF-16 unit, or -1 at the end. */
  next(): number {
    for (let f = this.frames.at(-1); f; f = this.frames.at(-1)) {
      if (f.i < f.s.length) {
        const c = f.s.charCodeAt(f.i++);
        if (c < 0xdc00 || c > 0xdfff) this.waiting--;
        return c;
      }
      this.frames.pop();
    }
    if (this.i >= this.doc.length) return -1;
    this.depth = 0;
    let c = this.doc.charCodeAt(this.i++);
    if (c === 13) {
      if (this.doc.charCodeAt(this.i) === 10) this.i++;
      c = 10;
    }
    return c;
  }
  /** Reads `text` next (false: xml-rs' "Entity too big"). */
  reparse(text: string): boolean {
    if (!text) return true;
    if (++this.depth > MAX_DEPTH || this.waiting > MAX_WAITING) return false;
    this.frames.push({ s: text, i: 0 });
    this.waiting += codePoints(text);
    return true;
  }
}

const isSpace = (c: number) => c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0d;
/** XML's `NameStartChar` and `NameChar` (a surrogate: a character beyond U+FFFF, all of which are). */
const isNameStart = (c: number) =>
  c === 0x3a ||
  (c >= 0x41 && c <= 0x5a) ||
  c === 0x5f ||
  (c >= 0x61 && c <= 0x7a) ||
  (c >= 0xc0 && c <= 0xd6) ||
  (c >= 0xd8 && c <= 0xf6) ||
  (c >= 0xf8 && c <= 0x2ff) ||
  (c >= 0x370 && c <= 0x37d) ||
  (c >= 0x37f && c <= 0x1fff) ||
  (c >= 0x200c && c <= 0x200d) ||
  (c >= 0x2070 && c <= 0x218f) ||
  (c >= 0x2c00 && c <= 0x2fef) ||
  (c >= 0x3001 && c <= 0xd7ff) ||
  (c >= 0xd800 && c <= 0xdfff) ||
  (c >= 0xf900 && c <= 0xfdcf) ||
  (c >= 0xfdf0 && c <= 0xfffd);
const isName = (c: number) =>
  isNameStart(c) ||
  c === 0x2d ||
  c === 0x2e ||
  (c >= 0x30 && c <= 0x39) ||
  c === 0xb7 ||
  (c >= 0x300 && c <= 0x36f) ||
  (c >= 0x203f && c <= 0x2040);
/** XML 1.0's `Char`. */
const isChar = (c: number) =>
  c === 9 || c === 10 || c === 13 || (c >= 0x20 && c <= 0xfffd && c !== 0xfffe) || c > 0xffff;

/** A numeric reference's character (`#` taken off), or undefined where xml-rs refuses it. */
function numeric(r: string): string | undefined {
  const hex = r.startsWith("x");
  const digits = hex ? r.slice(1) : r;
  if (!(hex ? /^\+?[0-9a-fA-F]+$/ : /^\+?[0-9]+$/).test(digits)) return undefined;
  const plain = digits.replace(/^\+/, "").replace(/^0+(?=.)/, "");
  if (plain.length > 10) return undefined;
  const v = parseInt(plain, hex ? 16 : 10);
  if (v > 0x10ffff || (v >= 0xd800 && v <= 0xdfff) || !isChar(v)) return undefined;
  return String.fromCodePoint(v);
}

const PREDEFINED: Record<string, string> = { lt: "<", gt: ">", amp: "&", apos: "'", quot: '"' };
const escapeAttribute = (v: string) =>
  v.replace(
    /[&<"'\t\n\r]/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        '"': "&quot;",
        "'": "&apos;",
        "\t": "&#9;",
        "\n": "&#10;",
        "\r": "&#13;",
      })[c]!,
  );

const enum St {
  Content,
  Lt,
  Bang,
  Comment,
  Cdata,
  Pi,
  Tag,
  Quoted,
  Ref,
}

/**
 * The front: reads the document as xml-rs' lexer does and writes saxes what it reads — but the DOCTYPE (read into
 * `dtd`) and the references to the DTD's entities (expanded). Answers how it ended: the document read (`done`), the
 * parser's error (`error`, saxes not closed), or the meter (`capped`; `cappedInText` where a text's reference passed
 * it — the text before it is saxes' own, not yet handed out).
 */
function readFront(
  doc: string,
  dtd: Dtd,
  meter: Meter,
  parser: SaxesParser,
  started: () => boolean,
): "done" | "error" | "capped" | "cappedInText" {
  const src = new Source(doc);
  const buf = new Uint16Array(8192);
  let n = 0;
  const flush = () => {
    if (n) parser.write(String.fromCharCode(...buf.subarray(0, n)));
    n = 0;
  };
  const put = (c: number) => {
    if (n === buf.length) flush();
    buf[n++] = c;
  };
  const putAll = (s: string) => {
    for (let k = 0; k < s.length; k++) put(s.charCodeAt(k));
  };
  const end = (how: "done" | "error" | "capped" | "cappedInText") => {
    flush();
    return how;
  };
  let st = St.Content;
  let quote = 0;
  let inAttribute = false; // a reference's place
  let name = "";
  let bang = "";
  let last = 0;
  let before = 0;
  let doctype = false;
  for (let c = src.next(); ; c = src.next()) {
    if (c < 0) return end("done");
    switch (st) {
      case St.Content:
        if (c === 0x3c) st = St.Lt;
        else if (c === 0x26) {
          st = St.Ref;
          inAttribute = false;
          name = "";
        } else put(c);
        break;
      case St.Lt:
        if (c === 0x21) {
          st = St.Bang;
          bang = "<!";
        } else {
          put(0x3c);
          put(c);
          st = c === 0x3f ? St.Pi : St.Tag;
          before = last = 0;
        }
        break;
      case St.Bang: {
        bang += String.fromCharCode(c);
        if (bang === "<!--") {
          putAll(bang);
          st = St.Comment;
          before = last = 0;
        } else if (bang === "<![CDATA[") {
          putAll(bang);
          st = St.Cdata;
          before = last = 0;
        } else if (bang === "<!DOCTYPE") {
          // One DOCTYPE, before the root (xml-rs: an error elsewhere).
          flush();
          if (doctype || started()) return end("error");
          doctype = true;
          const read = readDoctype(src, dtd, meter);
          if (read !== "ok") return end(read);
          st = St.Content;
        } else if (
          !"<!--".startsWith(bang) &&
          !"<![CDATA[".startsWith(bang) &&
          !"<!DOCTYPE".startsWith(bang)
        ) {
          putAll(bang);
          st = St.Content;
        }
        break;
      }
      case St.Comment:
      case St.Cdata:
      case St.Pi:
        put(c);
        if (
          c === 0x3e &&
          (st === St.Comment
            ? before === 0x2d && last === 0x2d
            : st === St.Cdata
              ? before === 0x5d && last === 0x5d
              : last === 0x3f)
        )
          st = St.Content;
        before = last;
        last = c;
        break;
      case St.Tag:
        put(c);
        if (c === 0x3e) st = St.Content;
        else if (c === 0x22 || c === 0x27) {
          st = St.Quoted;
          quote = c;
        }
        break;
      case St.Quoted:
        if (c === 0x26) {
          st = St.Ref;
          inAttribute = true;
          name = "";
        } else {
          put(c);
          if (c === quote) st = St.Tag;
        }
        break;
      case St.Ref: {
        if (c === 0x3b && name) {
          const value =
            name.startsWith("#") || Object.hasOwn(PREDEFINED, name) ? undefined : dtd.entities.get(name);
          if (value === undefined) {
            // A character reference, a predefined entity — or one not declared: saxes reads it (or stops there).
            putAll(`&${name};`);
          } else {
            meter.left -= value.length;
            if (meter.left < 0) return end(inAttribute ? "capped" : "cappedInText");
            if (inAttribute) putAll(escapeAttribute(value));
            else if (!src.reparse(value)) return end("error");
          }
          st = inAttribute ? St.Quoted : St.Content;
        } else if (name ? isName(c) : isNameStart(c) || c === 0x23) {
          name += String.fromCharCode(c);
        } else {
          // Not a reference: saxes stops there.
          putAll(`&${name}`);
          put(c);
          st = inAttribute ? St.Quoted : St.Content;
        }
        break;
      }
    }
  }
}

/**
 * The DOCTYPE after its `<!DOCTYPE`, to its `>`, as xml-rs reads it (`inside_doctype.rs`): its name, an external
 * identifier (not loaded), and its internal subset — general and parameter entities (character references read when
 * declared, other references kept; a parameter entity's text put in where a value uses it, read again where the subset
 * uses it), ATTLIST defaults, the declarations it skips, comments and processing instructions. Its errors end the page.
 */
function readDoctype(src: Source, dtd: Dtd, meter: Meter): "ok" | "error" | "capped" {
  let c = src.next();
  while (isSpace(c)) c = src.next();
  if (!isNameStart(c)) return "error";
  while (isName(c)) c = src.next();
  if (c === 0x3e) return "ok";
  if (!isSpace(c)) return "error";
  for (;;) {
    c = src.next();
    if (isSpace(c)) continue;
    if (c === 0x3e) return "ok";
    if (c === 0x5b) {
      const read = internalSubset(src, dtd, meter);
      if (read !== "ok") return read;
      continue;
    }
    if (c === 0x53 || c === 0x50) {
      // SYSTEM "…" or PUBLIC "…" "…".
      let kw = String.fromCharCode(c);
      while (kw !== "SYSTEM" && kw !== "PUBLIC") {
        c = src.next();
        if (c < 0x41 || c > 0x5a) return "error";
        kw += String.fromCharCode(c);
        if (!"SYSTEM".startsWith(kw) && !"PUBLIC".startsWith(kw)) return "error";
      }
      for (const literal of kw === "PUBLIC" ? ["public", "system"] : ["system"]) {
        c = src.next();
        while (isSpace(c)) c = src.next();
        if (c !== 0x22 && c !== 0x27) return "error";
        const q = c;
        for (c = src.next(); c !== q; c = src.next()) {
          if (c < 0 || c === 0x3c || c === 0x3e || c === 0x26) return "error";
          if (literal === "public" && !/[ \r\na-zA-Z0-9\-'()+,./:=?;!*#@$_%]/.test(String.fromCharCode(c)))
            return "error";
          if (literal === "system" && c === 0x3b) return "error";
        }
      }
      continue;
    }
    return "error";
  }
}

/** The internal subset after its `[`, to its `]`. */
function internalSubset(src: Source, dtd: Dtd, meter: Meter): "ok" | "error" | "capped" {
  for (;;) {
    let c = src.next();
    if (c < 0) return "error";
    if (c === 0x5d) return "ok";
    if (isSpace(c)) continue;
    if (c === 0x22 || c === 0x27) {
      // A string between declarations: skipped.
      const q = c;
      for (c = src.next(); c !== q; c = src.next()) if (c < 0) return "error";
      continue;
    }
    if (c === 0x25) {
      // A parameter entity: its text read here.
      let name = "%";
      for (c = src.next(); c !== 0x3b; c = src.next()) {
        if (!isName(c)) return "error";
        name += String.fromCharCode(c);
      }
      const value = dtd.entities.get(name);
      if (value === undefined) return "error";
      meter.left -= value.length;
      if (meter.left < 0) return "capped";
      if (!src.reparse(value)) return "error";
      continue;
    }
    if (c !== 0x3c) return "error";
    c = src.next();
    if (c === 0x3f) {
      // A processing instruction: its name, then to `?>`.
      let target = "";
      for (c = src.next(); target ? isName(c) : isNameStart(c); c = src.next())
        target += String.fromCharCode(c);
      if (!target || target.toLowerCase() === "xml") return "error";
      if (c !== 0x3f && !isSpace(c)) return "error";
      for (let last = 0; !(last === 0x3f && c === 0x3e); c = src.next()) {
        if (c < 0) return "error";
        last = c;
      }
      continue;
    }
    if (c !== 0x21) return "error";
    c = src.next();
    if (c === 0x2d) {
      if (src.next() !== 0x2d) return "error";
      // A comment: to `-->` (`--` anywhere else is an error).
      for (let before = 0, last = 0; ;) {
        c = src.next();
        if (c < 0) return "error";
        if (before === 0x2d && last === 0x2d) {
          if (c === 0x3e) break;
          return "error";
        }
        before = last;
        last = c;
      }
      continue;
    }
    if (c !== 0x45 && c !== 0x41 && c !== 0x4e) return "error";
    let kw = String.fromCharCode(c);
    for (c = src.next(); c >= 0x41 && c <= 0x5a; c = src.next()) kw += String.fromCharCode(c);
    if (!isSpace(c)) return "error";
    const read =
      kw === "ENTITY"
        ? entityDecl(src, dtd, meter)
        : kw === "ATTLIST"
          ? attlistDecl(src, dtd, meter)
          : kw === "ELEMENT" || kw === "NOTATION"
            ? skipDecl(src)
            : "error";
    if (read !== "ok") return read;
  }
}

/** To a declaration's `>` (a `>` in a string is the string's; `<` is an error). */
function skipDecl(src: Source): "ok" | "error" {
  for (let q = 0; ;) {
    const c = src.next();
    if (c < 0) return "error";
    if (q) {
      if (c === q) q = 0;
    } else if (c === 0x3e) return "ok";
    else if (c === 0x3c) return "error";
    else if (c === 0x22 || c === 0x27) q = c;
  }
}

/** `<!ENTITY` after its keyword: a general or parameter entity (the first declaration of a name is kept). */
function entityDecl(src: Source, dtd: Dtd, meter: Meter): "ok" | "error" | "capped" {
  let c = src.next();
  while (isSpace(c)) c = src.next();
  let name = "";
  if (c === 0x25) {
    name = "%";
    c = src.next();
    while (isSpace(c)) c = src.next();
  }
  if (!isNameStart(c)) return "error";
  for (; isName(c); c = src.next()) name += String.fromCharCode(c);
  if (!isSpace(c)) return "error";
  while (isSpace(c)) c = src.next();
  if (c === 0x53 || c === 0x50) {
    // An external entity: not loaded — its name is known, its text empty.
    if (!dtd.entities.has(name)) dtd.entities.set(name, "");
    return skipDecl(src);
  }
  if (c !== 0x22 && c !== 0x27) return "error";
  const q = c;
  let value = "";
  for (c = src.next(); c !== q; c = src.next()) {
    if (c < 0) return "error";
    if (c === 0x26) {
      c = src.next();
      if (c !== 0x23) {
        // A named reference: kept as written (read where the entity is used).
        if (c === q || c < 0 || !isChar(c)) return "error";
        value += "&" + String.fromCharCode(c);
        continue;
      }
      let r = "";
      for (c = src.next(); c !== 0x3b; c = src.next()) {
        if (c < 0 || c === q || !isChar(c)) return "error";
        r += String.fromCharCode(c);
      }
      const ch = numeric(r);
      if (ch === undefined) return "error";
      value += ch;
    } else if (c === 0x25) {
      let pe = "%";
      for (c = src.next(); c !== 0x3b; c = src.next()) {
        if (!isName(c)) return "error";
        pe += String.fromCharCode(c);
      }
      const text = dtd.entities.get(pe);
      if (text === undefined) return "error";
      meter.left -= text.length;
      if (meter.left < 0) return "capped";
      value += text;
    } else if (!isChar(c)) return "error";
    else value += String.fromCharCode(c);
  }
  if (!dtd.entities.has(name)) dtd.entities.set(name, value);
  return skipDecl(src);
}

/** `<!ATTLIST` after its keyword: an element's attributes, each one's default kept (the first for a name). */
function attlistDecl(src: Source, dtd: Dtd, meter: Meter): "ok" | "error" | "capped" {
  let c = src.next();
  while (isSpace(c)) c = src.next();
  let element = "";
  for (; isName(c); c = src.next()) element += String.fromCharCode(c);
  if (c === 0x3e) return "ok";
  if (!element || !isSpace(c)) return "error";
  for (;;) {
    c = src.next();
    if (isSpace(c)) continue;
    if (c === 0x3e) return "ok";
    if (!isNameStart(c)) return "error";
    let attribute = "";
    for (; isName(c); c = src.next()) attribute += String.fromCharCode(c);
    if (!isSpace(c)) return "error";
    const parts = attribute.split(":");
    if (parts.length > 2 || parts.some((p) => !p)) return "error";
    // Its type (skipped), then a keyword or the default.
    let value: string | undefined;
    for (;;) {
      c = src.next();
      if (c < 0 || c === 0x3c) return "error";
      if (c === 0x3e) return "ok";
      if (c === 0x23) {
        let kw = "#";
        for (c = src.next(); isName(c); c = src.next()) kw += String.fromCharCode(c);
        if (c === 0x3e) return "ok";
        if (!isSpace(c)) return "error";
        if (kw === "#FIXED") continue;
        break;
      }
      if (c === 0x22 || c === 0x27) {
        const q = c;
        value = "";
        for (c = src.next(); c !== q; c = src.next()) {
          if (c < 0) return "error";
          if (c === 0x26) {
            let r = "";
            for (c = src.next(); c !== 0x3b; c = src.next()) {
              if (!(r ? isName(c) : isNameStart(c) || c === 0x23)) return "error";
              r += String.fromCharCode(c);
            }
            if (!r) return "error";
            const text = r.startsWith("#")
              ? numeric(r.slice(1))
              : Object.hasOwn(PREDEFINED, r)
                ? PREDEFINED[r]
                : dtd.entities.get(r);
            if (text === undefined) return "error";
            meter.left -= text.length;
            if (meter.left < 0) return "capped";
            value += text;
          } else if (!isChar(c)) return "error";
          else value += isSpace(c) ? " " : String.fromCharCode(c);
        }
        break;
      }
    }
    if (value !== undefined) {
      let list = dtd.defaults.get(element);
      if (!list) dtd.defaults.set(element, (list = []));
      // The first default for a name is kept (a set of the names: one step each).
      let names = dtd.named.get(element);
      if (!names) dtd.named.set(element, (names = new Set()));
      if (!names.has(attribute)) {
        names.add(attribute);
        const colon = attribute.indexOf(":");
        const one = (p: string) => dtd.prefixes.get(p) ?? (dtd.prefixes.set(p, p), p);
        list.push({
          name: attribute,
          value,
          ...(attribute.startsWith("xmlns:") ? { declares: one(attribute.slice(6)) } : {}),
          ...(colon === -1 ? {} : { prefix: one(attribute.slice(0, colon)) }),
        });
      }
    }
  }
}
