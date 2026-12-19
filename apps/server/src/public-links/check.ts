import type { ArtifactKind, PublicLinkCheck } from "@agentlee/shared";
import { domainToASCII } from "node:url";
import { readMarkdown } from "./markdown-links.js";
import { decodeReferences } from "./references.js";
import { knownMasks, type KnownSecrets } from "../secrets/known.js";

const LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
const DOMAIN_CHAR = /[A-Za-z0-9.-]/;
/** RFC 5321 limits: a local part of at most 64 characters, a domain of at most 255. */
const LOCAL_MAX = 64;
/** A top-level domain: letters, or an IDN in its ASCII (punycode) form — `xn--3e0b707e` is `.한국`. */
const TLD = /^(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{1,59})$/i;
const DOMAIN_MAX = 255;

/**
 * How many email addresses (a common, not exhaustive, shape: `local@label.label.tld`) a text holds. A linear scan
 * anchored at each `@` that looks at most `LOCAL_MAX` characters before it and `DOMAIN_MAX` after it — never a
 * regular expression that could rescan the same stretch from every start (review #209: up to 512 KiB, on the event
 * loop). An address is counted once, at its `@`.
 */
export function countEmails(text: string): number {
  let n = 0;
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    let l = at;
    while (l > 0 && at - l < LOCAL_MAX && LOCAL_CHAR.test(text[l - 1]!)) l--;
    if (l === at) continue;
    let r = at + 1;
    while (r < text.length && r - at - 1 < DOMAIN_MAX && DOMAIN_CHAR.test(text[r]!)) r++;
    // Trailing dots or hyphens are punctuation, not the domain.
    let end = r;
    while (end > at + 1 && (text[end - 1] === "." || text[end - 1] === "-")) end--;
    const domain = text.slice(at + 1, end);
    const labels = domain.split(".");
    if (labels.length >= 2 && labels.every((x) => x.length > 0) && TLD.test(labels[labels.length - 1]!)) n++;
  }
  return n;
}
/**
 * Phone numbers (every quantifier bounded, so each start position costs a fixed amount — linear in the text): Korean mobile and area numbers (010-1234-5678, 02 123 4567, 01012345678) and international ones
 * (+82 10-1234-5678). Digits not glued to other digits.
 */
const PHONE =
  /(?<![\d])(?:\+\d{1,3}[ .-]?)?(?:0\d{1,2}|\d{2,3})[ .-]\d{3,4}[ .-]\d{4}(?![\d])|(?<![\d])01[016789]\d{7,8}(?![\d])/g;
/** The longest host name (RFC 1035). */
const HOST_MAX = 253;
/** The span read after `//` for the userinfo and joined candidates (a host alone is ≤ 253). */
const AUTHORITY_MAX = HOST_MAX + 128;
/** A host character: a Unicode letter, digit or mark, `-` or `.` (anything else ends candidate (a)). */
const HOST_CHAR = /^[\p{L}\p{N}\p{M}.\u3002\uff0e\uff61-]$/u;
/** Dots: ASCII and the ideographic / fullwidth / halfwidth ones `domainToASCII` maps to it. */
const TRAILING_DOTS = /[.\u3002\uff0e\uff61-]+$/u;
/** Hosts listed in a check answer at most; the rest are counted (`externalHostsMore`). */
export const HOSTS_LISTED = 100;
/**
 * What ends the span (candidates (b), (c)): whitespace other than tab and newline (those the URL parser removes), the
 * URL's own delimiters `/ ? #` and `\`, quotes, `<` `>` and the backtick.
 */
/* eslint-disable no-control-regex -- control characters end a URL */
const SPAN_END =
  /[/?#\\"'<>`\u0000-\u0008\u000b\u000c\u000e-\u001f\u0020\u007f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
/* eslint-enable no-control-regex */
/** The page's own placeholder base (relative URLs resolve there): never an external host. */
export const PAGE_HOST = "artifact.invalid";

/**
 * The maximal run of host characters at the start of `s` (candidate (a)), read by code point — a character outside
 * the BMP (`𠮷`) is one host character, not two halves that each fail the test.
 */
function hostRun(s: string): string {
  let i = 0;
  while (i < s.length && i < HOST_MAX + 64) {
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    if (!HOST_CHAR.test(ch)) break;
    i += ch.length;
  }
  return s.slice(0, i);
}

/**
 * The readings of one span: (a) its leading host run; (b) the run after its last `@`; (b′) the run after the last
 * `@` before its first `)` or `,` (`url(https://reader@cdn.example.org),url(icon@2x.png)`).
 */
function readings(span: string): string[] {
  const out = [hostRun(span)];
  const last = span.lastIndexOf("@");
  if (last !== -1) out.push(hostRun(span.slice(last + 1)));
  const cut = span.search(/[),]/);
  if (cut !== -1) {
    const before = span.lastIndexOf("@", cut);
    if (before !== -1 && before !== last) out.push(hostRun(span.slice(before + 1)));
  }
  return out;
}

/**
 * A candidate as a host name: trailing dots and hyphens trimmed, a `:port` dropped, `domainToASCII` (a Unicode host
 * and its punycode form are one host), then a name with a dot and a top-level label of letters or punycode — not an
 * IP address, not the page's own `artifact.invalid`.
 */
function asHost(candidate: string): string | undefined {
  const raw = candidate.replace(/:\d*$/, "").replace(TRAILING_DOTS, "");
  if (!raw || raw.length > HOST_MAX + 64) return undefined;
  const ascii = domainToASCII(raw).replace(/\.+$/, "");
  if (!ascii || ascii.length > HOST_MAX || ascii === PAGE_HOST) return undefined;
  const labels = ascii.split(".");
  if (labels.length < 2 || !labels.every((l) => l.length > 0 && l.length <= 63)) return undefined;
  return TLD.test(labels[labels.length - 1]!) ? ascii : undefined;
}

/**
 * External addresses **mentioned** in a text (review #209 round 5 — a deliberate choice): every `https://host`,
 * `http://host` and protocol-relative `//host`, wherever it appears — attributes, CSS, SVG, scripts, plain text or
 * links alike. Over-inclusive on purpose: a host that is only mentioned is listed too, and so is every plausible
 * reading of an address (review #209 round 7: rather than one parse that some input always defeats, the **union** of
 * a few bounded readings). For each `//` (extra `/` and `\` after it skipped):
 * - (a) the run of host characters right after it — it ends at `!`, `&`, `,`, `:`, a newline, …;
 * - (b) the same run after the last `@` within the span (`last,first@docs.example.org`), and (b′) after the last `@`
 *   before the span's first `)` or `,` (a later CSS value's `@` does not hide this URL's host);
 * - (c) all of these again on the span with tabs and newlines removed (a host split by a newline);
 * - (d) each of them also cut before its first `。` `．` `｡` (the dot that ends a CJK sentence).
 * Host characters are read by code point (`𠮷`), ideographic and fullwidth dots (`。` `．` `｡`) count as dots.
 * The span runs to whitespace other than tab and newline, `/ ? # \`, a quote, `<`, `>` or the backtick, at most
 * `AUTHORITY_MAX` characters; the scan resumes after it, so no stretch of the text is read twice. Each candidate goes
 * through `asHost`. Every distinct host, sorted — never cut short (review #209 round 8); the answer lists the first
 * `HOSTS_LISTED` and counts the rest.
 */
export function mentionedHosts(...texts: string[]): string[] {
  const hosts = new Set<string>();
  const add = (c: string) => {
    const h = asHost(c);
    if (h) hosts.add(h);
    // (d) The same reading cut right before its first ideographic / fullwidth dot: in CJK prose `。` usually ends
    // the sentence, not the host (`https://docs.python.org。请选择…`) — both readings are kept (review #209 round 9).
    const cut = c.search(/[\u3002\uff0e\uff61]/u);
    if (cut > 0) {
      const short = asHost(c.slice(0, cut));
      if (short) hosts.add(short);
    }
  };
  for (const text of texts)
    forEachUrlSpan(text, (span) => {
      for (const r of readings(span)) add(r);
      // (c) The span with tabs and newlines removed, read the same ways.
      const joined = span.replace(/[\t\r\n]/g, "");
      if (joined !== span) for (const r of readings(joined)) add(r);
    });
  return [...hosts].sort();
}

/**
 * Every `//` of a text with the span after it (extra `/` and `\\` skipped; up to whitespace other than tab and newline,
 * `/ ? # \\`, a quote, `<`, `>` or the backtick, at most `AUTHORITY_MAX` characters) and where that span ends. The scan
 * resumes after the span, so no stretch of the text is read twice — linear (review #209). `mentionedHosts` and
 * `countMapLinks` both read addresses this one way.
 */
function forEachUrlSpan(text: string, each: (span: string, end: number, at: number) => void): void {
  let from = 0;
  for (;;) {
    const at = text.indexOf("//", from);
    if (at === -1) break;
    let i = at + 2;
    while (i < text.length && (text[i] === "/" || text[i] === "\\")) i++;
    const start = i;
    while (i < text.length && i - start < AUTHORITY_MAX && !SPAN_END.test(text[i]!)) i++;
    each(text.slice(start, i), i, at);
    from = Math.max(i, at + 2);
  }
}

/** The path read after a link's host, at most (enough for `/maps…`). */
const PATH_MAX = 64;
/**
 * Map services' own hosts (#362 Q4 B): a link to one of them is a map link whatever its path. Google's general hosts
 * count only with a `/maps` path (`www.google.com/maps/…`, `goo.gl/maps/…`).
 */
export const MAP_LINK_HOSTS: ReadonlySet<string> = new Set([
  "maps.app.goo.gl",
  "map.naver.com",
  "m.map.naver.com",
  "map.kakao.com",
  "m.map.kakao.com",
  "openstreetmap.org",
  "www.openstreetmap.org",
  "osm.org",
]);
const GOOGLE_HOST = /^(?:www\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/;
const GOOGLE_MAPS_HOST = /^maps\.google\.[a-z]{2,3}(?:\.[a-z]{2})?$/;
/**
 * Where an address ends in a text (#362 rounds 3–4, C11): a version's text that is not a page's markup (code, a table's
 * or chart's data, a title) and the text of a page (`pageMapLinks`). Read from how it is written, not from a fixed set
 * of characters, so that `/maps` counts only when it is the whole first segment of the address a reader gets:
 * - in an attribute's quotes (`href="…"`, `='…'`): at that quote or white space — every other character is the
 *   address's (`href="…/maps)foo"` is the path `/maps)foo`);
 * - a Markdown link's destination `](…)`: at `)` or white space; in angle brackets (`<…>`, `](<…>)`): at `>`;
 * - anywhere else, as a bare address is read by micromark's GFM autolink literal (the server's Markdown renderer): to
 *   white space, `<` or the text's end, and a trail of punctuation there is not part of it (`! " ' ) * , . : ; ? _ ~`,
 *   a `]` before an end, `(` or `[`, and `&name;`). So `**…/maps**` ends at `/maps`; `…/maps*foo` and `…/maps)foo` do
 *   not. Also ending it: a backtick (a code span), the quote it was opened with (`"…"`, `'…'` — prose, or a string in
 *   code) and, after an unquoted `=`, the tag's `>`.
 */
const TRAIL = new Set(["!", '"', "'", ")", "*", ",", ".", ":", ";", "?", "_", "~"]);
const ENTITY = /^&[A-Za-z]+;/;
const SCHEME_CHAR = /^[A-Za-z0-9+.-]$/;

/** How an address is written: what closes it, and whether it is read as a bare address (its trail not its own). */
type Written = { closer: string; bare: boolean };

/** How the address whose `//` is at `at` is written: the characters before it (and its scheme), read back a few. */
function writtenAs(text: string, at: number): Written {
  let start = at;
  if (text[at - 1] === ":") {
    let k = at - 1;
    while (k > 0 && at - k <= 16 && SCHEME_CHAR.test(text[k - 1]!)) k--;
    if (/^[A-Za-z]$/.test(text[k] ?? "")) start = k;
  }
  const b = text[start - 1] ?? "";
  if (b === '"' || b === "'") {
    let k = start - 2;
    while (k >= 0 && start - k <= 10 && (text[k] === " " || text[k] === "\t")) k--;
    // An attribute's value: the quote alone closes it. Otherwise a quoted address (prose, a string in code).
    return { closer: b, bare: text[k] !== "=" };
  }
  if (b === "<") return { closer: ">", bare: false };
  if (b === "(" && text[start - 2] === "]") return { closer: ")", bare: false };
  if (b === "`") return { closer: "`", bare: true };
  if (b === "=") return { closer: ">", bare: true };
  return { closer: "", bare: true };
}

/** A bare address in a Markdown version's text, as micromark's GFM autolink literal reads it: no context. */
const LITERAL: Written = { closer: "", bare: true };

/**
 * Whether the address ends right where `rest` begins — what follows `/maps`, at most `PATH_MAX` characters — or the
 * segment does (`/ ? #`). `literal`: a GFM autolink literal (a backtick is its address's, not an end).
 */
function endsHere(rest: string, w: Written, literal = false): boolean {
  const textEnd = (i: number) => i >= rest.length && rest.length < PATH_MAX;
  if (textEnd(0) || /^[/?#\s]/.test(rest)) return true;
  if (!w.bare) return rest[0] === w.closer;
  for (let i = 0; ;) {
    if (i >= rest.length) return textEnd(i);
    const c = rest[i]!;
    if (/\s/.test(c) || c === "<" || (c === "`" && !literal) || c === w.closer) return true;
    if (TRAIL.has(c)) i++;
    else if (c === "]") {
      const next = rest[i + 1];
      if (next === undefined ? textEnd(i + 1) : next === "(" || next === "[" || /\s/.test(next)) return true;
      i++;
    } else {
      const entity = ENTITY.exec(rest.slice(i, i + 40));
      if (!entity) return false;
      i += entity[0].length;
    }
  }
}

/**
 * Every `www.` address of a text that no `//` leads (#362 round 4: GFM links `www.…` as `http://www.…`): its span (as
 * `forEachUrlSpan` reads one) and where it starts. Linear.
 */
function forEachWww(text: string, each: (span: string, end: number, at: number) => void): void {
  const re = /www\./gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const at = m.index;
    if (at > 0 && /[A-Za-z0-9./@:_+-]/.test(text[at - 1]!)) continue;
    let i = at;
    while (i < text.length && i - at < AUTHORITY_MAX && !SPAN_END.test(text[i]!)) i++;
    each(text.slice(at, i), i, at);
    re.lastIndex = Math.max(i, at + 4);
  }
}

/**
 * Map addresses in a text, each occurrence: the host right after `//` (`mentionedHosts`' reading (a)) or a `www.` —
 * linear. `literal`: bare addresses of a Markdown version's text (GFM autolink literals: no context, `endsHere`).
 */
function textMapLinks(text: string, literal = false): number {
  let n = 0;
  const judge = (span: string, end: number, at: number) => {
    const host = asHost(hostRun(span))?.toLowerCase();
    if (!host) return;
    if (MAP_LINK_HOSTS.has(host) || GOOGLE_MAPS_HOST.test(host)) n++;
    else if ((GOOGLE_HOST.test(host) || host === "goo.gl") && text.startsWith("/maps", end))
      n += endsHere(text.slice(end + 5, end + 5 + PATH_MAX), literal ? LITERAL : writtenAs(text, at), literal)
        ? 1
        : 0;
  };
  forEachUrlSpan(text, judge);
  forEachWww(text, judge);
  return n;
}

/** Whether a link's text is the link's own address (a GFM `www.` link's text lacks the `http://` its address has). */
function isOwnAddress(text: string, href: string): boolean {
  const t = text.trim();
  const h = href.trim();
  return t === h || `http://${t}` === h;
}

/** Punctuation at a bare address's end that is not its own (micromark's GFM autolink literal "trail"). */
const LITERAL_TRAIL = new Set(["!", '"', "'", ")", "*", ",", ".", ":", ";", "?", "_", "~", "]"]);

/**
 * A Markdown version's plain text as its page has it (#362 round 4): each bare address a link of its own, where
 * micromark's GFM autolink literal reads one — from `http://`, `https://` (no ASCII letter before it) or `www.` (at the
 * start, after white space or one of `( * _ [ ] ~`) to white space, `<`, or a `]` before `(`, `[` or white space; its
 * trail of punctuation not its own (a `)` only while unbalanced, and `&name;`). The text between is shown text.
 */
function plainMapLinks(text: string): number {
  let n = 0;
  let from = 0;
  const re = /https?:\/\/|www\./gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const at = m.index;
    const before = at > 0 ? text[at - 1]! : "";
    const www = m[0].length === 4;
    if (www ? before !== "" && !/[\s(*_[\]~]/.test(before) : /[A-Za-z]/.test(before)) continue;
    let end = at + m[0].length;
    while (end < text.length) {
      const c = text[end]!;
      if (/\s/.test(c) || c === "<") break;
      if (c === "]" && (end + 1 >= text.length || /[\s([]/.test(text[end + 1]!))) break;
      end++;
    }
    // The trail: punctuation at the end, a `)` only while there are more `)` than `(`, and `&name;` — read back once.
    const min = at + m[0].length;
    let opens = 0;
    let closes = 0;
    for (let k = at; k < end; k++) {
      if (text[k] === "(") opens++;
      else if (text[k] === ")") closes++;
    }
    while (end > min) {
      const last = text[end - 1]!;
      if (last === ";") {
        let k = end - 2;
        while (k > min && /[A-Za-z]/.test(text[k]!)) k--;
        end = text[k] === "&" && k < end - 2 ? k : end - 1;
      } else if (last === ")") {
        if (closes <= opens) break;
        closes--;
        end--;
      } else if (LITERAL_TRAIL.has(last)) end--;
      else break;
    }
    if (end <= min) continue;
    if (at > from) n += textMapLinks(text.slice(from, at));
    const href = www ? `http://${text.slice(at, end)}` : text.slice(at, end);
    if (isMapAddress(href)) n++;
    from = end;
    re.lastIndex = end;
  }
  if (from < text.length) n += textMapLinks(text.slice(from));
  return n;
}

/** A page's own placeholder origin: a relative address resolves there (never a map). */
const PAGE_BASE = `https://${PAGE_HOST}/`;

/** Whether an address, as the address parser reads it on the public page, is a map's (the rule of `textMapLinks`). */
function isMapAddress(value: string): boolean {
  let u: URL;
  try {
    u = new URL(value, PAGE_BASE);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const host = u.hostname.toLowerCase();
  return (
    MAP_LINK_HOSTS.has(host) ||
    GOOGLE_MAPS_HOST.test(host) ||
    ((GOOGLE_HOST.test(host) || host === "goo.gl") &&
      (u.pathname === "/maps" || u.pathname.startsWith("/maps/")))
  );
}

/** The attributes a page's addresses are in: an element's link, or a resource it loads. */
const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "poster",
  "data",
  "cite",
  "xlink:href",
]);
/** Elements whose content is text up to their end tag, not markup (`RCDATA`: with character references). */
const RAW_TEXT: ReadonlySet<string> = new Set([
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
]);
const RCDATA: ReadonlySet<string> = new Set(["textarea", "title"]);
const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";
const isLetter = (c: string | undefined) => !!c && /^[A-Za-z]$/.test(c);

/**
 * A start tag from `at` (its name's first letter), as the HTML parser's tokenizer reads it: its name, its attributes
 * (the first of a name kept; a value quoted to its quote, unquoted to white space or `>`, none when there is no `=`)
 * and where it ends. Undefined: the input ends inside it — no tag, as at the parser's end of input.
 */
function startTag(
  html: string,
  at: number,
): { name: string; attributes: Map<string, string>; end: number } | undefined {
  let i = at;
  while (i < html.length && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">") i++;
  const name = html.slice(at, i).toLowerCase();
  const attributes = new Map<string, string>();
  for (;;) {
    while (i < html.length && (isSpace(html[i]) || html[i] === "/")) i++;
    if (i >= html.length) return undefined;
    if (html[i] === ">") return { name, attributes, end: i + 1 };
    // An attribute's name: its first character whatever it is (an "=" too), then up to white space, "/", ">" or "=".
    const a = i++;
    while (i < html.length && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">" && html[i] !== "=") i++;
    const attribute = html.slice(a, i).toLowerCase();
    while (i < html.length && isSpace(html[i])) i++;
    let value = "";
    if (html[i] === "=") {
      i++;
      while (i < html.length && isSpace(html[i])) i++;
      const q = html[i];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, i + 1);
        if (close === -1) return undefined;
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        const v = i;
        while (i < html.length && !isSpace(html[i]) && html[i] !== ">") i++;
        value = html.slice(v, i);
      }
    }
    if (!attributes.has(attribute)) attributes.set(attribute, value);
  }
}

/** Where the end tag of a raw-text element `name` starts, from `from` (`</name` and white space, "/" or ">"). */
function endTagAt(html: string, name: string, from: number): number {
  for (let j = html.indexOf("</", from); j !== -1; j = html.indexOf("</", j + 2)) {
    if (html.slice(j + 2, j + 2 + name.length).toLowerCase() !== name) continue;
    const after = html[j + 2 + name.length];
    if (after === undefined || isSpace(after) || after === "/" || after === ">") return j;
  }
  return html.length;
}

/** Just past the `>` that ends the tag starting at `at` (the input's end when none). */
function pastTag(html: string, at: number): number {
  const end = html.indexOf(">", at + 1);
  return end === -1 ? html.length : end + 1;
}

/**
 * Map links of a page's markup (#362 round 4: an HTML or SVG version, and the server's page of a Markdown version), as
 * a browser's HTML parser reads it — one pass: each start tag's URL attributes (`URL_ATTRIBUTES`, the value as the
 * parser gives it, references decoded) read by the address parser (white space around it dropped), and the page's
 * text — a text, a comment, a script's or a style's code — read as a text (`textMapLinks`; a link's text that is its
 * own address is the link, not counted again). A tag the input ends inside is no tag.
 */
function pageMapLinks(html: string): number {
  let n = 0;
  // The address of the link the text is in: its text that is that very address is the link itself, counted with it.
  let link: string | undefined;
  const text = (t: string) => {
    if (!t) return;
    const plain = decodeReferences(t, false);
    if (link === undefined || !isOwnAddress(plain, link)) n += textMapLinks(plain);
  };
  for (let i = 0; i < html.length;) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      text(html.slice(i));
      break;
    }
    text(html.slice(i, lt));
    const c = html[lt + 1];
    if (html.startsWith("<!--", lt)) {
      // A comment: not shown, but in the page's source.
      const end = html.indexOf("-->", lt + 4);
      n += textMapLinks(html.slice(lt + 4, end === -1 ? html.length : end));
      i = end === -1 ? html.length : end + 3;
    } else if (c === "!" || c === "?") i = pastTag(html, lt);
    else if (c === "/" && isLetter(html[lt + 2])) {
      if (startTag(html, lt + 2)?.name === "a") link = undefined;
      i = pastTag(html, lt);
    } else if (!isLetter(c)) {
      // A "<" that starts no tag is text.
      text("<");
      i = lt + 1;
    } else {
      const tag = startTag(html, lt + 1);
      if (!tag) break;
      for (const [name, value] of tag.attributes)
        if (URL_ATTRIBUTES.has(name) && isMapAddress(decodeReferences(value, true))) n++;
      if (tag.name === "a") {
        const href = tag.attributes.get("href");
        link = href === undefined ? undefined : decodeReferences(href, true).trim();
      }
      i = tag.end;
      if (RAW_TEXT.has(tag.name) || RCDATA.has(tag.name)) {
        const close = endTagAt(html, tag.name, i);
        const body = html.slice(i, close);
        n += textMapLinks(RCDATA.has(tag.name) ? decodeReferences(body, false) : body);
        i = close >= html.length ? html.length : pastTag(html, close);
      }
    }
  }
  return n;
}

/**
 * Map links (#362 Q4 B, rounds 3–4): each link to a map — a map service's host, or a Google host whose path's first
 * segment is `maps` — counted as the version's reader gets it: a Markdown version as the server's page of it has it
 * (`readMarkdown`: the renderer's grammar, read in linear time), an HTML or SVG version as a browser's HTML parser reads
 * it (`pageMapLinks`), any other text (code, a table's or chart's data, a title) as a text (`textMapLinks`). Linear.
 */
export function countMapLinks(text: string, as: "text" | "markdown" | "html" = "text"): number {
  if (as === "html") return pageMapLinks(text);
  if (as === "text") return textMapLinks(text);
  let n = 0;
  readMarkdown(text, {
    link: (href) => (n += isMapAddress(href) ? 1 : 0),
    text: (t) => (n += textMapLinks(t)),
    plain: (t) => (n += plainMapLinks(t)),
  });
  return n;
}

/**
 * Korean addresses (#362 Q4 B; best effort, like the emails and phone numbers): a road name (two or more Hangul
 * letters, maybe a number, ending in 로 or 길) and a building number (`합성대로 110`, `예시로35길 10-2`); or a lot
 * (a name ending in 동, 리 or 가) with a hyphenated number or 번지 (`예시동 2-2`, `합성동 123번지`). Every quantifier
 * bounded: linear.
 */
const ADDRESS =
  /(?<![\p{L}\p{N}])\p{Script=Hangul}{2,19}(?:\d{1,3}번?)?(?:로|길)[ \t]?\d{1,5}(?:-\d{1,5})?(?![\p{L}\p{N}-])|(?<![\p{L}\p{N}])\p{Script=Hangul}{1,19}\d{0,2}(?:동|리|가)[ \t]?(?:\d{1,5}-\d{1,5}|\d{1,5}[ \t]?번지)(?![\p{N}-])/gu;
/**
 * Coordinates (#362 Q4 B): a pair of decimal numbers with four or more decimals — a latitude (−90…90) and a longitude
 * (−180…180), in either order — joined by a comma, spaces or `%2C`; or labelled `lat`/`latitude` then `lng`/`lon`/
 * `longitude` close after. Every quantifier bounded: linear.
 */
const DECIMAL = String.raw`-?\d{1,3}\.\d{4,12}`;
const PAIR = new RegExp(
  String.raw`(?<![\d.])(${DECIMAL})(?:[ \t]{0,3},[ \t]{0,3}|[ \t]{1,3}|%2C)(${DECIMAL})(?![\d.])`,
  "gi",
);
const LABELLED = new RegExp(
  String.raw`\blat(?:itude)?["']?[ \t]{0,3}[:=][ \t]{0,3}(${DECIMAL})[^\d\n]{1,24}?\b(?:lng|lon|longitude)["']?[ \t]{0,3}[:=][ \t]{0,3}(${DECIMAL})`,
  "gi",
);
const isLat = (v: number) => v >= -90 && v <= 90;
const isLng = (v: number) => v >= -180 && v <= 180;

export function countCoordinates(...texts: string[]): number {
  let n = 0;
  for (const text of texts) {
    for (const m of text.matchAll(PAIR)) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if ((isLat(a) && isLng(b)) || (isLng(a) && isLat(b))) n++;
    }
    for (const m of text.matchAll(LABELLED)) if (isLat(Number(m[1])) && isLng(Number(m[2]))) n++;
  }
  return n;
}

export const countAddresses = (...texts: string[]) => texts.reduce((n, t) => n + countOf(ADDRESS, t), 0);

const countOf = (re: RegExp, text: string) => text.match(re)?.length ?? 0;

/**
 * What a version holds that the public should not see, or should know about (#204, issue §4):
 * - `secret`: a known secret value (the registry every response is scrubbed with, secrets/known.ts) in its stored
 *   title or content — the link is refused.
 * - `emails`, `phones`: how many email addresses and phone numbers it shows — a warning only.
 * - `externalHosts`: every external address the version names (`mentionedHosts` — over-inclusive by design); the
 *   public page may load from any of them (in fact only allow-listed CDN scripts load; the sandbox CSP blocks the
 *   rest), and a visitor's browser then tells that site it was there.
 * - `addresses`, `coordinates`, `mapLinks` (#362 Q4 B): how many Korean addresses, coordinate pairs and map links it
 *   shows — a warning only, best effort like the emails and phone numbers; its map links as its page has them, by
 *   `kind` (`countMapLinks`, #362 round 4 — a version of no given kind is read as a text). Left out when none (an
 *   answer for a version without them is exactly what it was before).
 */
export function checkVersion(
  v: { version: number; title: string; content: string; kind?: ArtifactKind },
  registry?: KnownSecrets,
): PublicLinkCheck {
  const opts = registry ? { registry } : {};
  const secret = knownMasks(v.title, opts).length > 0 || knownMasks(v.content, opts).length > 0;
  return {
    version: v.version,
    secret,
    // The title is shown too (the page's heading, the download's file name): counted with the content.
    emails: countEmails(v.title) + countEmails(v.content),
    phones: countOf(PHONE, v.title) + countOf(PHONE, v.content),
    ...(() => {
      const all = mentionedHosts(v.title, v.content);
      return {
        externalHosts: all.slice(0, HOSTS_LISTED),
        externalHostsMore: Math.max(0, all.length - HOSTS_LISTED),
      };
    })(),
    ...(() => {
      const found = {
        addresses: countAddresses(v.title, v.content),
        coordinates: countCoordinates(v.title, v.content),
        // The title as a text; the content as its page has it (#362 round 4: by the version's kind).
        mapLinks:
          countMapLinks(v.title) +
          countMapLinks(
            v.content,
            v.kind === "markdown" ? "markdown" : v.kind === "html" || v.kind === "svg" ? "html" : "text",
          ),
      };
      return Object.fromEntries(Object.entries(found).filter(([, n]) => n > 0));
    })(),
  };
}
