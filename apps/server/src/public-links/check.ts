import type { PublicLinkCheck } from "@agentlee/shared";
import { domainToASCII } from "node:url";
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
function forEachUrlSpan(text: string, each: (span: string, end: number) => void): void {
  let from = 0;
  for (;;) {
    const at = text.indexOf("//", from);
    if (at === -1) break;
    let i = at + 2;
    while (i < text.length && (text[i] === "/" || text[i] === "\\")) i++;
    const start = i;
    while (i < text.length && i - start < AUTHORITY_MAX && !SPAN_END.test(text[i]!)) i++;
    each(text.slice(start, i), i);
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
 * The path segment `maps` right after a Google host, and only that segment (#362 rounds 1–2): after it comes what
 * ends a segment — `/`, `?`, `#` — or what ends the address in its text: the text's end, white space, a quote or
 * angle bracket of markup, a backtick, a closing bracket of Markdown, or a sentence's punctuation (`.` `,` `;` `:` `!`)
 * followed by white space or the end. Anything else continues the segment (`/maps+news`, `/maps한글`, `/maps=x`,
 * `/maps.json`, `/maps-old`): another path, not the map.
 */
const GOOGLE_MAPS_PATH = /^\/maps(?:$|[/?#\s"'<>`)\]]|[.,;:!](?:$|\s))/;

/**
 * Map links in a text (#362 Q4 B): every link — each occurrence on its own — whose host is a map service's, or a
 * Google host with a `/maps` path. Read with the same scan as `mentionedHosts` (reading (a): the host right after
 * `//`), so it stays linear.
 */
export function countMapLinks(...texts: string[]): number {
  let n = 0;
  for (const text of texts)
    forEachUrlSpan(text, (span, end) => {
      const host = asHost(hostRun(span))?.toLowerCase();
      if (!host) return;
      if (MAP_LINK_HOSTS.has(host) || GOOGLE_MAPS_HOST.test(host)) n++;
      else if (GOOGLE_HOST.test(host) || host === "goo.gl")
        n += GOOGLE_MAPS_PATH.test(text.slice(end, end + PATH_MAX)) ? 1 : 0;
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
 *   shows — a warning only, best effort like the emails and phone numbers. Left out when none (an answer for a
 *   version without them is exactly what it was before).
 */
export function checkVersion(
  v: { version: number; title: string; content: string },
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
        mapLinks: countMapLinks(v.title, v.content),
      };
      return Object.fromEntries(Object.entries(found).filter(([, n]) => n > 0));
    })(),
  };
}
