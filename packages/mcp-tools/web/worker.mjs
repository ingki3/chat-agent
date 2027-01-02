// Web worker (#50): fetches one web page — or one search-results page — and turns it into readable text. It runs
// in the sandbox (#42): no files but its own folder, no child processes, no environment but what the server
// gives, and no network except one loopback port, the server's egress proxy. Every hop (the first request and
// each redirect) is a new CONNECT through that proxy, which resolves the name itself and refuses loopback,
// private, link-local and metadata addresses — so neither a redirect nor DNS rebinding reaches this machine or
// the home network. Nothing of the server's (cookies, keys) exists here to be sent.
//
// stdin: one JSON job. stdout: one JSON result, `{ ok: true, ... }` or `{ ok: false, code }` (fixed codes).
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";
import { LEGACY_REFERENCES, NAMED_REFERENCES } from "./html-entities.mjs";

export const LIMITS = {
  /** Body bytes, before and after decompression. */
  maxBytes: 3 * 1024 * 1024,
  /**
   * Body bytes of a PDF (#234): official documents are often larger than a page. Its bytes go back to the server as
   * they are (base64) — the server's document extractor reads them in its own sandbox (no parser runs here).
   */
  maxPdfBytes: 10 * 1024 * 1024,
  /** Characters of extracted text kept. */
  maxChars: 400_000,
  maxRedirects: 5,
  /** The whole job, every hop included. */
  totalMs: 20_000,
  /** Body bytes of a picture (#307, `fetchImage`), before and after decompression. */
  maxImageBytes: 5 * 1024 * 1024,
};

/** Content types we read as text. PDF is handed back as bytes (`PDF_TYPES`); the rest is refused (`web_unsupported_type`). */
const TYPES = new Map([
  ["text/html", "html"],
  ["application/xhtml+xml", "html"],
  ["text/plain", "text"],
  ["text/markdown", "text"],
  ["application/json", "json"],
]);
/**
 * PDF content types (#234). `application/octet-stream`, or no type at all, counts when `%PDF-` is in the first
 * `PDF_SNIFF_BYTES`. The PDF byte limit (`maxPdfBytes`) applies to the PDF types and `octet-stream`; an answer
 * without a type keeps the page limit (`maxBytes`) — it is read before its kind is known.
 */
const PDF_TYPES = new Set(["application/pdf", "application/x-pdf"]);
const PDF_MAGIC = "%PDF-";
/** Where a PDF's header may start — the server checks the same (`web/pdf.ts` `PDF_SNIFF_BYTES`). */
export const PDF_SNIFF_BYTES = 1024;
/** Whether these response headers may carry a PDF (the larger byte limit applies). */
const mayBePdf = (headers) => {
  const mime = String(headers["content-type"] ?? "")
    .toLowerCase()
    .split(";")[0]
    .trim();
  // An answer without a type keeps the page limit (it is read only if it is plainly HTML, or a small PDF).
  return PDF_TYPES.has(mime) || mime === "application/octet-stream";
};

/** Fixed refusal codes (the server maps them; the model sees them). */
export class WebError extends Error {
  /** @param {string} code */
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const HEADERS = {
  "user-agent": "Mozilla/5.0 (compatible; AgentLee/1.0; family assistant)",
  accept:
    "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,application/pdf;q=0.8,*/*;q=0.1",
  "accept-language": "ko-KR,ko;q=0.9,en;q=0.8",
  "accept-encoding": "gzip, deflate, br",
};

/**
 * Checks one hop's URL. Ports other than 80/443 are refused (the proxy opens no others).
 * @param {URL} u
 */
export function checkHop(u) {
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new WebError("web_bad_url");
  if (u.username || u.password) throw new WebError("web_bad_url");
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (port !== 80 && port !== 443) throw new WebError("web_bad_url");
  if (!u.hostname) throw new WebError("web_bad_url");
  return port;
}

/**
 * The exact request one hop puts on the wire (#113): the URL as parsed, the request target (path and query — a
 * fragment is never sent) and every header, the fixed ones included. `hop` sends exactly this; a raw job in approval
 * mode hands it to the server before sending it.
 * @param {URL | string} url @param {Record<string,string>} [headers]
 */
export function wireRequest(url, headers) {
  const u = url instanceof URL ? url : new URL(url);
  return {
    url: u.href,
    target: `${u.pathname}${u.search}`,
    headers: { ...HEADERS, ...headers, host: u.host },
  };
}

/** JSON with object keys sorted: two requests are the same request when these are equal. */
function canonical(x) {
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (x && typeof x === "object")
    return `{${Object.keys(x)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(x[k])}`)
      .join(",")}}`;
  return JSON.stringify(x);
}

/**
 * A raw TCP stream to host:port through the proxy (CONNECT). The proxy's answer decides: 200 tunnel, 403 refused
 * by policy, anything else unreachable.
 * @param {URL} proxy @param {string} host @param {number} port @param {number} timeoutMs
 * @returns {Promise<import("node:net").Socket>}
 */
function tunnel(proxy, host, port, timeoutMs) {
  const target = `${host.includes(":") ? `[${host}]` : host}:${port}`;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: "CONNECT",
      path: target,
      headers: { host: target },
      agent: false,
      timeout: timeoutMs,
    });
    req.on("connect", (res, socket) => {
      socket.setTimeout(0);
      if (res.statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(new WebError(res.statusCode === 403 ? "web_blocked" : "web_unreachable"));
    });
    req.on("timeout", () => req.destroy(new WebError("web_timeout")));
    req.on("error", (e) => reject(e instanceof WebError ? e : new WebError("web_unreachable")));
    req.end();
  });
}

/**
 * One GET through a fresh tunnel. Resolves with status, headers and the (bounded, decompressed) body.
 * @param {URL} url @param {{ proxy: URL, deadline: number, maxBytes: number, maxBytesFor?: (h: import("node:http").IncomingHttpHeaders) => number, headers?: Record<string,string> }} o
 */
async function hop(url, o) {
  const port = checkHop(url);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const left = () => Math.max(1, o.deadline - Date.now());
  const raw = await tunnel(o.proxy, host, port, left());
  /** @type {import("node:net").Socket} */
  let sock = raw;
  if (url.protocol === "https:") {
    sock = await new Promise((resolve, reject) => {
      const t = tls.connect({
        socket: raw,
        // The certificate is checked against the target (name or address) — not the tunnel's peer, the proxy.
        host,
        // SNI only for names (an IP literal is not a valid server name).
        ...(net.isIP(host) ? {} : { servername: host }),
        ALPNProtocols: ["http/1.1"],
        ...(o.ca ? { ca: o.ca } : {}),
      });
      let settled = false;
      const end = (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (e) {
          t.destroy();
          raw.destroy();
          reject(e);
        } else resolve(t);
      };
      // The handshake is part of the job's time too: a peer that stalls it ends the job at the deadline.
      const timer = setTimeout(() => end(new WebError("web_timeout")), left());
      t.once("secureConnect", () => end());
      t.once("error", () => end(new WebError("web_tls")));
      t.once("close", () => end(new WebError("web_tls")));
    });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy(new WebError("web_timeout"));
    }, left());
    /** @type {import("node:stream").Readable | undefined} */
    let stream;
    let done = false;
    /**
     * A limit that was hit. Recorded before anything is destroyed: destroying the request or socket (or the peer
     * resetting it meanwhile) emits errors of its own, and the reason must not become `web_unreachable`.
     */
    let limit;
    const fail = (e) => {
      if (done) return;
      done = true;
      if (limit) e = limit;
      clearTimeout(timer);
      // Both ends: the response (raw bytes) and the decompressor, so neither keeps reading.
      stream?.destroy();
      req.destroy();
      sock.destroy();
      reject(e instanceof WebError ? e : new WebError("web_unreachable"));
    };
    const wire = wireRequest(url, o.headers);
    const req = http.request(
      {
        method: "GET",
        host,
        port,
        path: wire.target,
        headers: wire.headers,
        createConnection: () => sock,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          clearTimeout(timer);
          res.resume();
          sock.destroy();
          return resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
        }
        // The byte limit of this answer: a page fetch allows more for a PDF (`maxBytesFor`, #234).
        const maxBytes = o.maxBytesFor ? o.maxBytesFor(res.headers) : o.maxBytes;
        const len = Number(res.headers["content-length"]);
        if (Number.isFinite(len) && len > maxBytes) return fail(new WebError("web_too_large"));
        const enc = String(res.headers["content-encoding"] ?? "identity").toLowerCase();
        // Bytes on the wire are counted on their own: the limit holds before decompression as well (a gzip
        // header can carry megabytes that decompress to nothing).
        let wire = 0;
        res.on("data", (c) => {
          wire += c.length;
          if (wire > maxBytes) {
            limit ??= new WebError("web_too_large");
            fail(limit);
          }
        });
        stream = res;
        // Decompressed size is bounded as well (a small gzip can expand to gigabytes).
        const zopts = { maxOutputLength: maxBytes + 1 };
        if (enc === "gzip" || enc === "x-gzip") stream = res.pipe(zlib.createGunzip(zopts));
        else if (enc === "deflate") stream = res.pipe(zlib.createInflate(zopts));
        else if (enc === "br") stream = res.pipe(zlib.createBrotliDecompress(zopts));
        else if (enc !== "identity") return fail(new WebError("web_unsupported_type"));
        const chunks = [];
        let size = 0;
        stream.on("data", (c) => {
          size += c.length;
          if (size > maxBytes) {
            limit ??= new WebError("web_too_large");
            return fail(limit);
          }
          chunks.push(c);
        });
        stream.on("end", () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          sock.destroy();
          resolve({ status, headers: res.headers, body: Buffer.concat(chunks) });
        });
        stream.on("error", (e) =>
          fail(e && e.code === "ERR_BUFFER_TOO_LARGE" ? new WebError("web_too_large") : e),
        );
        res.on("error", fail);
      },
    );
    req.on("error", fail);
    req.end();
  });
}

/**
 * GET with redirects followed by hand: every hop is checked again and goes through a new CONNECT (the proxy
 * re-resolves and re-checks the address).
 * With `manual`, a redirect is not followed: its absolute target comes back as `redirect` (the server checks every
 * hop's URL before it is requested — #113 — and sends the next hop as a job of its own).
 * @param {string} input @param {{ proxy: string, limits?: Partial<typeof LIMITS>, headers?: Record<string,string>, httpsOnly?: boolean, ca?: string, manual?: boolean, pdf?: boolean }} o
 */
export async function get(input, o) {
  const limits = { ...LIMITS, ...o.limits };
  const proxy = new URL(o.proxy);
  const deadline = Date.now() + limits.totalMs;
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new WebError("web_bad_url");
  }
  for (let n = 0; n <= limits.maxRedirects; n++) {
    if (Date.now() >= deadline) throw new WebError("web_timeout");
    // Raw jobs (finance, #30) send a contact header and session cookies: TLS on every hop, the first one and each
    // redirect (`http://allowed-host:443/` would otherwise pass the proxy's host and port check in clear text).
    if (o.httpsOnly && url.protocol !== "https:") throw new WebError("web_blocked");
    const r = await hop(url, {
      proxy,
      deadline,
      maxBytes: limits.maxBytes,
      // A page fetch (#234): a PDF answer may be larger (`maxPdfBytes`); everything else keeps `maxBytes`.
      ...(o.pdf
        ? {
            maxBytesFor: (h) =>
              mayBePdf(h) ? Math.max(limits.maxBytes, limits.maxPdfBytes) : limits.maxBytes,
          }
        : {}),
      ...(o.headers ? { headers: o.headers } : {}),
      // Tests only (in-process): extra trusted roots. The sandboxed process never gets this.
      ...(o.ca ? { ca: o.ca } : {}),
    });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.location;
      if (!loc) throw new WebError("web_http_error");
      try {
        url = new URL(String(loc), url);
      } catch {
        throw new WebError("web_bad_url");
      }
      // The target as the site wrote it goes along (`rawRedirect`): the server checks it with the resolved one.
      if (o.manual) return { url, ...r, redirect: url, rawRedirect: String(loc) };
      continue;
    }
    return { url, ...r };
  }
  throw new WebError("web_too_many_redirects");
}

// ---------------------------------------------------------------------------------------------------------------
// Text extraction — small and dependency-free. Untrusted markup is parsed here, inside the sandbox.

const NAMED = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  middot: "·",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  copy: "©",
  reg: "®",
  trade: "™",
  bull: "•",
  times: "×",
  deg: "°",
};

/** @param {string} s */
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Attribute value of the first tag matching `tagRe` whose attributes contain `has`. */
function metaContent(html, attr, value) {
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const a = new RegExp(`\\b${attr}\\s*=\\s*["']?${value.replace(/[.:]/g, "\\$&")}["'\\s/>]`, "i");
    if (!a.test(tag)) continue;
    const c = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (c) return decodeEntities(c[1] ?? c[2] ?? c[3] ?? "").trim();
  }
  return undefined;
}

const clean = (s) =>
  decodeEntities(s.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

/** An ISO date from a page's date string, or undefined when it is not a date. */
function isoDate(s) {
  if (!s) return undefined;
  const t = Date.parse(s.trim());
  if (!Number.isFinite(t)) return undefined;
  const y = new Date(t).getUTCFullYear();
  return y >= 1990 && y <= 2100 ? new Date(t).toISOString() : undefined;
}

/** The calendar day a date (one `isoDate` takes) is written with, in its own zone: 08:00+09:00 on the 11th is the 11th. */
function writtenDay(s) {
  const iso = /^\s*(\d{4}-\d{2}-\d{2})(?!\d)/.exec(s)?.[1];
  if (iso) return iso;
  // In words: read without what follows its time (the zone) — never further from the time it is than a zone can be.
  const at = Date.parse(s.trim());
  const bare = Date.parse(`${s.trim().replace(/(\d:\d{2}(?::\d{2})?(?:\s*[AP]M)?).*$/is, "$1")} UTC`);
  return new Date(Math.abs(bare - at) <= 14 * 3_600_000 ? bare : at).toISOString().slice(0, 10);
}

const DROP = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "object",
  "canvas",
  "select",
  "button",
];
const CHROME = ["nav", "footer", "aside", "form", "header"];
const BLOCK =
  /<\/?(p|div|br|li|ul|ol|h[1-6]|tr|table|section|article|main|blockquote|pre|dd|dt|dl|figure|figcaption|hr)\b[^>]*>/gi;

/** Removes `<tag …>…</tag>` blocks (non-nested match per opening tag; nested leftovers are stripped later). */
function dropBlocks(html, tags) {
  let out = html;
  for (const t of tags) out = out.replace(new RegExp(`<${t}\\b[^>]*>[\\s\\S]*?<\\/${t}\\s*>`, "gi"), " ");
  return out;
}

/** The inner HTML of the longest `<tag>` element, if any (article / main). */
function longest(html, tag) {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, "gi");
  let best;
  let m;
  while ((m = re.exec(html))) if (!best || m[1].length > best.length) best = m[1];
  return best;
}

/** Readable text of an HTML fragment: block tags become line breaks, everything else goes. */
export function htmlToText(fragment) {
  const t = decodeEntities(
    fragment
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(BLOCK, "\n")
      .replace(/<[^>]*>/g, " "),
  );
  return t
    .split("\n")
    .map((l) => l.replace(/[ \t\f\v\r\u00a0]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

/** Longest address of a page's picture we keep (the server's `MAX_URL`). */
const MAX_IMAGE_URL = 2048;

/** Distinct pictures (requests) of a page's representative picture handed to the server at most (in order). */
export const MAX_PAGE_IMAGES = 6;
/**
 * Spellings of one picture handed over at most (review r12): the server judges each as written, so a dirty first
 * spelling (`/cover.png#[redacted]`) does not hide a clean later one of the same request — without taking a slot.
 */
export const MAX_PICTURE_SPELLINGS = 4;

/** Numeric references in 0x80–0x9F the HTML standard maps as windows-1252 (the "character reference code" table). */
const C1 = new Map([
  [0x80, 0x20ac],
  [0x82, 0x201a],
  [0x83, 0x0192],
  [0x84, 0x201e],
  [0x85, 0x2026],
  [0x86, 0x2020],
  [0x87, 0x2021],
  [0x88, 0x02c6],
  [0x89, 0x2030],
  [0x8a, 0x0160],
  [0x8b, 0x2039],
  [0x8c, 0x0152],
  [0x8e, 0x017d],
  [0x91, 0x2018],
  [0x92, 0x2019],
  [0x93, 0x201c],
  [0x94, 0x201d],
  [0x95, 0x2022],
  [0x96, 0x2013],
  [0x97, 0x2014],
  [0x98, 0x02dc],
  [0x99, 0x2122],
  [0x9a, 0x0161],
  [0x9b, 0x203a],
  [0x9c, 0x0153],
  [0x9e, 0x017e],
  [0x9f, 0x0178],
]);

/**
 * An attribute value with its character references decoded as the HTML standard does in an attribute (#307 review
 * r9): every named reference of the standard (`html-entities.mjs`) with its `;`; a legacy one without it unless the
 * next character is `=` or alphanumeric (then it stays as written); numeric ones with the standard's replacements
 * (0, surrogates, past U+10FFFF → U+FFFD; 0x80–0x9F as windows-1252).
 * @param {string} v
 */
export function decodeAttribute(v) {
  return v.replace(/&(#[xX][0-9a-fA-F]+;?|#[0-9]+;?|[A-Za-z][A-Za-z0-9]*;?)/g, (m, ref, at, all) => {
    if (ref[0] === "#") {
      const hex = ref[1] === "x" || ref[1] === "X";
      const digits = ref.slice(hex ? 2 : 1).replace(/;$/, "");
      let n = parseInt(digits, hex ? 16 : 10);
      if (!Number.isFinite(n) || n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) n = 0xfffd;
      return String.fromCodePoint(C1.get(n) ?? n);
    }
    if (ref.endsWith(";")) {
      const name = ref.slice(0, -1);
      if (Object.hasOwn(NAMED_REFERENCES, name)) return NAMED_REFERENCES[name];
    }
    // Without its ";" (or not a name with one): the longest legacy name it starts with.
    const legacy = LEGACY_REFERENCES.find((n) => ref.startsWith(n));
    if (!legacy) return m;
    // In an attribute value a legacy name followed by "=" or an alphanumeric stays as written.
    const next = all[at + 1 + legacy.length] ?? "";
    if (next === "=" || /[A-Za-z0-9]/.test(next)) return m;
    return NAMED_REFERENCES[legacy] + ref.slice(legacy.length);
  });
}

/** Elements whose content is raw text: only their own end tag ends them (`<!--`, `<meta` inside are text). */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"]);
/** Elements whose content is not part of the live document here: a `<meta>` inside them never counts. */
const INERT = new Set(["template", "noscript"]);
/** Tags read at most (a bound on one page's work). */
const MAX_TAGS = 200_000;

/** HTML's ASCII whitespace (tab, LF, FF, CR, space) — never U+00A0 or other Unicode spaces (review r12). */
const isHtmlSpace = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

/** ASCII lower case, as HTML compares tag and attribute names (no Unicode case mapping: `K` U+212A is not `k`). */
const asciiLower = (v) => v.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** A value without leading and trailing HTML ASCII whitespace. */
const htmlTrim = (v) => v.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");

/**
 * Whether the end tag `</name` (or with `start`, the start tag `<name`) is at `j`: the name in any ASCII case, then
 * HTML ASCII whitespace, `/` or `>` — the boundary of every raw-text element's end tag (review r12).
 */
function tagAt(html, j, name, start = false) {
  const t = start ? `<${name}` : `</${name}`;
  if (asciiLower(html.slice(j, j + t.length)) !== t) return false;
  const c = html[j + t.length];
  return isHtmlSpace(c) || c === "/" || c === ">";
}

/**
 * Where a comment starting at `i` (`<!--`) ends: after the first of `-->` and `--!>`, or the abrupt `<!-->` /
 * `<!--->` — one forward scan, stopping at whichever comes first (review r13: linear in the document).
 */
function commentEnd(html, i) {
  if (html.startsWith(">", i + 4)) return i + 5;
  if (html.startsWith("->", i + 4)) return i + 6;
  for (let j = html.indexOf("--", i + 4); j >= 0; j = html.indexOf("--", j + 1)) {
    if (html[j + 2] === ">") return j + 3;
    if (html[j + 2] === "!" && html[j + 3] === ">") return j + 4;
  }
  return html.length;
}

/** Where the text of a raw-text element `name` starting at `i` ends: its end tag, or the end of the document. */
function rawTextEnd(html, i, name, xhtml) {
  const n = html.length;
  for (let j = html.indexOf("<", i); j >= 0 && j < n; j = html.indexOf("<", j + 1)) {
    // XHTML: a CDATA section or a comment inside is text — an end tag spelled there does not end it (review r10).
    if (xhtml && html.startsWith("<![CDATA[", j)) {
      const e = html.indexOf("]]>", j + 9);
      if (e < 0) return n;
      j = e + 2;
      continue;
    }
    if (xhtml && html.startsWith("<!--", j)) {
      const e = html.indexOf("-->", j + 4);
      if (e < 0) return n;
      j = e + 2;
      continue;
    }
    if (tagAt(html, j, name)) return j;
  }
  return n;
}

/**
 * Where the text of an HTML `<script>` element starting at `i` ends: the index of its end tag, or the end of the
 * document. The HTML tokenizer's script data states (review r11): after `<!--` the text is escaped; there `<script`
 * starts the double-escaped state, where `</script>` only goes back to escaped; `-->` returns to plain script data.
 * Only a `</script` in plain or escaped script data ends the element.
 */
function scriptEnd(html, i) {
  const n = html.length;
  /** 0 script data, 1 escaped, 2 double escaped. */
  let state = 0;
  /** Consecutive "-" just before (escaped states). */
  let dashes = 0;
  let j = i;
  while (j < n) {
    const c = html[j];
    if (state === 0) {
      if (c === "<") {
        if (html.startsWith("<!--", j)) {
          state = 1;
          dashes = 2;
          j += 4;
          continue;
        }
        if (tagAt(html, j, "script")) return j;
      }
      j++;
      continue;
    }
    if (c === "-") {
      dashes++;
      j++;
      continue;
    }
    if (c === ">" && dashes >= 2) {
      state = 0;
      dashes = 0;
      j++;
      continue;
    }
    dashes = 0;
    if (c === "<") {
      if (state === 1 && tagAt(html, j, "script")) return j;
      if (state === 1 && tagAt(html, j, "script", true)) {
        state = 2;
        j += 7;
        continue;
      }
      if (state === 2 && tagAt(html, j, "script")) {
        state = 1;
        j += 8;
        continue;
      }
    }
    j++;
  }
  return n;
}

/** `_s:svg`, `그림:math` — a drawing's name with a prefix that does not start with an ASCII letter. */
const ODD_PREFIX_DRAWING = /[_\u0080-\uffff][^\t\n\f\r <>/:]*:(?:svg|math)(?=[\t\n\f\r />])/iy;
/**
 * Whether a drawing that is not empty starts at `j` by such a name. XML lets no `<` into a tag, quoted or not: what
 * does not end before the next one is no tag — and no part of the page is looked at twice.
 */
function oddDrawingStarts(html, j) {
  ODD_PREFIX_DRAWING.lastIndex = j;
  if (!ODD_PREFIX_DRAWING.test(html)) return false;
  let quote = "";
  for (let k = j; k < html.length && html[k] !== "<"; k++) {
    const c = html[k];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return html[k - 1] !== "/";
  }
  return false;
}

/**
 * The live `<meta>` elements of an HTML page (#307 review r8), each as its attributes (names lower case, exact —
 * `data-property` is not `property`; values with entities decoded), in document order. A small tokenizer, no
 * dependency: comments, doctype and processing instructions are skipped; raw-text elements (`script`, `style`,
 * `textarea`, `title` …) end only at their own end tag, so a `<!--` or a `<meta` inside them is text; `template` and
 * `noscript` count their nesting and nothing inside them is live. Reading ends at the first `svg` or `math` that is
 * not empty (#315): from there on other rules decide what is text, and they turn back to HTML's in places. In XHTML
 * also with a prefix (`s:svg`), whatever it stands for: ending early only leaves candidates out. `whole` reads on as
 * well as it can, and as it did before #315 — for names to hide only, never for a candidate.
 * @param {string} html @returns {Record<string,string>[]}
 */
export function liveMetaTags(html, xhtml = false, whole = false) {
  const out = [];
  const n = html.length;
  let i = 0;
  let inert = 0;
  /** Depth of foreign content (`svg`, `math`): a CDATA section there is text up to its `]]>`. */
  let foreign = 0;
  let tags = 0;
  const isSpace = isHtmlSpace;
  const prefixes = xhtml && !whole;
  while (i < n && tags < MAX_TAGS) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    i = lt;
    if (html.startsWith("<!--", i)) {
      i = commentEnd(html, i);
      continue;
    }
    if ((foreign > 0 || xhtml) && html.startsWith("<![CDATA[", i)) {
      const e = html.indexOf("]]>", i + 9);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const e = html.indexOf(">", i + 2);
      i = e < 0 ? n : e + 1;
      continue;
    }
    const end = html[i + 1] === "/";
    let j = i + (end ? 2 : 1);
    if (!/[A-Za-z]/.test(html[j] ?? "")) {
      // An XML prefix may also start with "_" or a letter that is not ASCII: only a drawing by such a name matters.
      if (prefixes && !end && oddDrawingStarts(html, j)) break;
      i += 1;
      continue;
    }
    tags++;
    let name = "";
    while (j < n && !isSpace(html[j]) && html[j] !== "/" && html[j] !== ">") name += html[j++];
    name = asciiLower(name);
    // Attributes, quoted or not, up to the tag's own `>` (a `>` inside quotes is part of a value).
    const attrs = {};
    let selfClosing = false;
    for (;;) {
      while (j < n && (isSpace(html[j]) || html[j] === "/")) {
        if (html[j] === "/" && html[j + 1] === ">") selfClosing = true;
        j++;
      }
      if (j >= n || html[j] === ">") break;
      let an = "";
      while (j < n && !isSpace(html[j]) && html[j] !== "/" && html[j] !== ">" && html[j] !== "=")
        an += html[j++];
      while (j < n && isSpace(html[j])) j++;
      let av = "";
      if (html[j] === "=") {
        j++;
        while (j < n && isSpace(html[j])) j++;
        const q = html[j];
        if (q === '"' || q === "'") {
          const e = html.indexOf(q, j + 1);
          av = html.slice(j + 1, e < 0 ? n : e);
          j = e < 0 ? n : e + 1;
        } else {
          while (j < n && !isSpace(html[j]) && html[j] !== ">") av += html[j++];
        }
      }
      an = asciiLower(an);
      if (an && !(an in attrs)) attrs[an] = decodeAttribute(av);
    }
    i = j < n ? j + 1 : n;
    if (end) {
      if (INERT.has(name) && inert > 0) inert--;
      if ((name === "svg" || name === "math") && foreign > 0) foreign--;
      continue;
    }
    // Inside SVG/MathML an element is foreign: `title`, `style`, `script` there are no raw-text elements, and a
    // self-closing one (`<title/>`) is empty (review r10).
    const inForeign = foreign > 0;
    const local = prefixes ? name.slice(name.lastIndexOf(":") + 1) : name;
    if ((local === "svg" || local === "math") && !selfClosing) {
      if (!whole) break;
      foreign++;
    }
    // XHTML: `<script …/>` is an empty element — nothing after it is its text.
    if (name === "script" && !inForeign && !xhtml) {
      i = scriptEnd(html, i);
      continue;
    }
    if (RAW_TEXT.has(name) && !inForeign && !(xhtml && selfClosing)) {
      // Only its own end tag (`</name` then HTML whitespace, `/` or `>`) ends it — in XHTML not one inside a CDATA
      // section or a comment, which are text there (review r10·r12).
      i = rawTextEnd(html, i, name, xhtml);
      continue;
    }
    if (INERT.has(name) && !selfClosing) {
      inert++;
      continue;
    }
    if (name === "meta" && inert === 0) out.push(attrs);
  }
  return out;
}

/**
 * The `content` of every live `<meta>` whose attribute `attr` (exactly) is `value` (any case), in document order —
 * all of them (bounded by the tokenizer's tag cap): candidates are counted only once they pass (review r10).
 */
function metaContents(metas, attr, value) {
  const out = [];
  for (const m of metas) {
    if (asciiLower(htmlTrim(m[attr] ?? "")) !== value) continue;
    if (typeof m.content === "string") out.push(htmlTrim(m.content));
  }
  return out;
}

/**
 * The page's representative picture candidates (#307), in priority order — every `og:image:secure_url`, then every
 * `og:image`, then `twitter:image`, `twitter:image:src` (a page may repeat one; the first may be unusable) — each
 * absolute (against the page's final address), http(s), no credentials, at most 2048 characters, with the address as
 * the page wrote it (`raw`: the server checks it too; one longer than 2048 characters is no candidate). No
 * description: the model writes the caption (#307 replan RZ1). At most `MAX_PAGE_IMAGES` distinct requests (the page itself is none), each in at most
 * `MAX_PICTURE_SPELLINGS` spellings (the same spelling once). The
 * server takes the first that passes its own checks; nothing is fetched here. `whole`: see `liveMetaTags`.
 * @param {string} html @param {URL} url
 */
export function pageImages(html, url, xhtml = false, whole = false) {
  const keys = [
    ["property", "og:image:secure_url"],
    ["property", "og:image"],
    ["name", "og:image"],
    ["name", "twitter:image"],
    ["property", "twitter:image"],
    ["name", "twitter:image:src"],
  ];
  // Only live <meta> elements, by their exact attribute names (review r7·r8: `liveMetaTags`).
  const metas = liveMetaTags(html, xhtml, whole);
  const out = [];
  /** Request → its spellings handed over. */
  const spellings = new Map();
  const pageKey = `${url.protocol}//${url.host}${url.pathname}${url.search}`;
  for (const [attr, key] of keys)
    for (const raw of metaContents(metas, attr, key)) {
      // The address as written is judged by the server: one too long to keep whole is not a candidate.
      if (!raw || raw.length > MAX_IMAGE_URL) continue;
      let u;
      try {
        u = new URL(raw, url);
      } catch {
        continue;
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (u.username || u.password) continue;
      const href = u.toString();
      // The request it makes (as the server's `requestKey`: no fragment, no empty "?"): the page itself
      // (`#section`, `?`) is no candidate, and one request is one candidate — before the slots are counted (r11).
      const key = `${u.protocol}//${u.host}${u.pathname}${u.search}`;
      if (href.length > MAX_IMAGE_URL || key === pageKey) continue;
      // Slots count distinct requests; each further spelling of one is handed over too (the server judges each as
      // written — review r12), up to `MAX_PICTURE_SPELLINGS`, the same spelling once.
      const known = spellings.get(key);
      if (!known) {
        if (spellings.size >= MAX_PAGE_IMAGES) continue;
        spellings.set(key, new Set([raw]));
      } else {
        if (known.size >= MAX_PICTURE_SPELLINGS || known.has(raw)) continue;
        known.add(raw);
      }
      out.push({ url: href, raw });
    }
  return out;
}

/** The first usable candidate of `pageImages`, or undefined. */
export const pageImage = (html, url) => pageImages(html, url)[0];

/**
 * Title, site, publication date and readable text of an HTML page.
 * @param {string} html @param {URL} url
 */
export function extractHtml(html, url, xhtml = false) {
  const title =
    metaContent(html, "property", "og:title") ??
    metaContent(html, "name", "twitter:title") ??
    (() => {
      const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
      return m ? clean(m[1]) : undefined;
    })() ??
    (() => {
      const m = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(html);
      return m ? clean(m[1]) : undefined;
    })();
  const site = metaContent(html, "property", "og:site_name") ?? url.hostname.replace(/^www\./, "");
  const ld = /"datePublished"\s*:\s*"([^"]{6,40})"/.exec(html)?.[1];
  const time = /<time\b[^>]*\bdatetime\s*=\s*["']([^"']{6,40})["']/i.exec(html)?.[1];
  const published = [
    metaContent(html, "property", "article:published_time"),
    metaContent(html, "name", "article:published_time"),
    metaContent(html, "property", "og:published_time"),
    metaContent(html, "name", "pubdate"),
    metaContent(html, "name", "date"),
    metaContent(html, "itemprop", "datePublished"),
    ld,
    time,
  ].find(isoDate);
  let body = html.replace(/<!--[\s\S]*?-->/g, " ");
  body = dropBlocks(body, ["head", ...DROP]);
  const main = longest(body, "article") ?? longest(body, "main");
  let text = htmlToText(dropBlocks(main ?? body, CHROME));
  // A page whose chrome-free text is nearly empty (an app shell): fall back to everything visible.
  if (text.length < 200 && main === undefined) text = htmlToText(body);
  const images = pageImages(html, url, xhtml);
  // The addresses read as declarations to the end of the page, candidates or not, within the same limits as the
  // candidates (`MAX_PAGE_IMAGES`, `MAX_PICTURE_SPELLINGS`; #315): the server keeps them out of the title and site.
  const namedImages = pageImages(html, url, xhtml, true);
  return {
    title: title || undefined,
    site,
    publishedAt: isoDate(published),
    ...(published ? { writtenDay: writtenDay(published) } : {}),
    text,
    ...(images.length ? { images } : {}),
    ...(namedImages.length ? { namedImages } : {}),
  };
}

/** Character set from the Content-Type header or a `<meta charset>`; utf-8 when unknown or unsupported. */
function decode(body, contentType) {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType ?? "")?.[1];
  const head = body.subarray(0, 4096).toString("latin1");
  const fromMeta =
    /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1] ??
    /<\?xml[^>]+encoding\s*=\s*["']([\w-]+)/i.exec(head)?.[1];
  for (const label of [fromHeader, fromMeta, "utf-8"]) {
    if (!label) continue;
    try {
      return new TextDecoder(label.toLowerCase(), { fatal: false }).decode(body);
    } catch {
      // unknown label: try the next one
    }
  }
  return body.toString("utf8");
}

/** @param {string} t */
const bounded = (t, max) => {
  if (t.length <= max) return { text: t, truncated: false };
  // Never half a surrogate pair at the cut (#234): the stored text stays well formed.
  const hi = t.charCodeAt(max - 1);
  const end = hi >= 0xd800 && hi <= 0xdbff ? max - 1 : max;
  return { text: t.slice(0, end), truncated: true };
};

/**
 * Fetches a page and extracts it.
 * @param {string} input @param {{ proxy: string, limits?: Partial<typeof LIMITS>, manual?: boolean }} o
 */
export async function fetchPage(input, o) {
  const limits = { ...LIMITS, ...o.limits };
  const r = await get(input, { ...o, pdf: true });
  if (r.redirect) return { redirect: r.redirect.toString(), rawRedirect: r.rawRedirect };
  if (r.status < 200 || r.status >= 300) throw new WebError("web_http_error");
  const ct = String(r.headers["content-type"] ?? "").toLowerCase();
  let mime = ct.split(";")[0].trim();
  // A PDF (#234): its bytes go back as they are — nothing parses it here. The server reads its text with the
  // document extractor (its own sandbox, no network). A PDF type whose body is not a PDF is refused.
  const pdfMagic = r.body.subarray(0, PDF_SNIFF_BYTES).toString("latin1").includes(PDF_MAGIC);
  if (PDF_TYPES.has(mime) || ((mime === "application/octet-stream" || !mime) && pdfMagic)) {
    if (!pdfMagic) throw new WebError("web_bad_content");
    if (r.body.length > Math.max(limits.maxBytes, limits.maxPdfBytes)) throw new WebError("web_too_large");
    return {
      finalUrl: r.url.toString(),
      status: r.status,
      contentType: "application/pdf",
      title: undefined,
      site: r.url.hostname.replace(/^www\./, ""),
      publishedAt: undefined,
      pdf: r.body.toString("base64"),
    };
  }
  if (!mime) {
    // No type: read it only if it is plainly HTML.
    const start = r.body.subarray(0, 512).toString("latin1").trimStart().toLowerCase();
    if (start.startsWith("<!doctype html") || start.startsWith("<html")) mime = "text/html";
  }
  const kind = TYPES.get(mime) ?? (/^application\/[\w.+-]+\+json$/.test(mime) ? "json" : undefined);
  if (!kind) throw new WebError("web_unsupported_type");
  const raw = decode(r.body, ct);
  const finalUrl = r.url.toString();
  if (kind === "html") {
    const page = extractHtml(raw, r.url, mime === "application/xhtml+xml");
    return { finalUrl, status: r.status, contentType: mime, ...page, ...bounded(page.text, limits.maxChars) };
  }
  let text = raw.replace(/\r\n?/g, "\n");
  if (kind === "json") {
    try {
      text = JSON.stringify(JSON.parse(text), null, 1);
    } catch {
      throw new WebError("web_bad_content");
    }
  }
  return {
    finalUrl,
    status: r.status,
    contentType: mime,
    title: undefined,
    site: r.url.hostname.replace(/^www\./, ""),
    publishedAt: undefined,
    ...bounded(text.trim(), limits.maxChars),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Pictures (#307): one picture's bytes, handed back as they are (base64). Nothing decodes it here — the server checks
// its form and decodes it in a sandbox of its own (no network).

/** Picture types taken; `application/octet-stream`, or no type, only when the bytes are one of them. */
const IMAGE_TYPES = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/jpg", "jpg"],
  ["image/pjpeg", "jpg"],
  ["image/webp", "webp"],
]);
const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp;q=0.9,*/*;q=0.1";

/** The picture kind of these bytes by their signature (PNG, JPEG, WebP), or undefined. */
export function imageMagic(b) {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP")
    return "webp";
  return undefined;
}

/**
 * Fetches one picture. A 2xx answer only; its type must be a PNG, JPEG or WebP one (or none / octet-stream) and its
 * bytes must start as that kind does. At most `maxImageBytes`, on the wire and decompressed.
 * @param {string} input @param {{ proxy: string, limits?: Partial<typeof LIMITS>, manual?: boolean, ca?: string }} o
 */
export async function fetchImage(input, o) {
  const limits = { ...LIMITS, ...o.limits };
  const r = await get(input, {
    ...o,
    headers: { accept: IMAGE_ACCEPT },
    limits: { ...o.limits, maxBytes: limits.maxImageBytes },
  });
  if (r.redirect) return { redirect: r.redirect.toString(), rawRedirect: r.rawRedirect };
  if (r.status < 200 || r.status >= 300) throw new WebError("web_http_error");
  const mime = String(r.headers["content-type"] ?? "")
    .toLowerCase()
    .split(";")[0]
    .trim();
  const declared = IMAGE_TYPES.get(mime);
  if (!declared && mime && mime !== "application/octet-stream") throw new WebError("web_unsupported_type");
  const kind = imageMagic(r.body);
  if (!kind || (declared && declared !== kind)) throw new WebError("web_bad_content");
  return { finalUrl: r.url.toString(), status: r.status, kind, image: r.body.toString("base64") };
}

// ---------------------------------------------------------------------------------------------------------------
// Search: DuckDuckGo's HTML page (opt-in provider, see docs/decisions/isolation.md "웹 검색·가져오기 (#50)").

/** `//duckduckgo.com/l/?uddg=<url>` → the target; anything that is not an http(s) URL → undefined. */
function ddgTarget(href) {
  let h = decodeEntities(href);
  if (h.startsWith("//")) h = `https:${h}`;
  let u;
  try {
    u = new URL(h, "https://html.duckduckgo.com/");
  } catch {
    return undefined;
  }
  if (/(^|\.)duckduckgo\.com$/.test(u.hostname) && u.pathname === "/l/") {
    const t = u.searchParams.get("uddg");
    if (!t) return undefined;
    try {
      u = new URL(t);
    } catch {
      return undefined;
    }
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  // Ads go through duckduckgo.com/y.js — not results.
  if (/(^|\.)duckduckgo\.com$/.test(u.hostname)) return undefined;
  return u.toString();
}

/** Results of a DuckDuckGo HTML page; `web_search_blocked` for its bot challenge. */
export function parseDuckDuckGo(html, max) {
  if (/anomaly-modal|anomaly\.js|challenge-form/.test(html)) throw new WebError("web_search_blocked");
  const results = [];
  const re = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*>[\s\S]*?<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && results.length < max) {
    const href = /\bhref="([^"]*)"/i.exec(m[0])?.[1];
    const url = href ? ddgTarget(href) : undefined;
    if (!url) continue;
    const title = clean(m[0]);
    // The snippet follows its title link within the same result block.
    const rest = html.slice(re.lastIndex, re.lastIndex + 4000);
    const next = rest.search(/class="[^"]*\bresult__a\b/);
    const block = next >= 0 ? rest.slice(0, next) : rest;
    const sn =
      /<(?:a|div|td)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i.exec(
        block,
      );
    results.push({ url, title, snippet: sn ? clean(sn[1]) : undefined });
  }
  return results;
}

/**
 * @param {{ query: string, max: number, region?: string }} job @param {{ proxy: string }} o
 */
export async function searchDuckDuckGo(job, o) {
  const u = new URL("https://html.duckduckgo.com/html/");
  u.searchParams.set("q", job.query);
  u.searchParams.set("kl", job.region ?? "kr-kr");
  const r = await get(u.toString(), { ...o, limits: { maxRedirects: 0, maxBytes: 1024 * 1024 } });
  if (r.status !== 200)
    throw new WebError(r.status === 202 || r.status === 403 ? "web_search_blocked" : "web_http_error");
  return { results: parseDuckDuckGo(decode(r.body, String(r.headers["content-type"] ?? "")), job.max) };
}

// ---------------------------------------------------------------------------------------------------------------
// Raw data requests (finance tools, #30): a few GETs of exact URLs the server built, returned as text for the
// server to parse. The egress proxy of the calling tool lets through its own hosts only.

/** Request headers a step may set (anything else is ignored). */
const STEP_HEADERS = new Set(["user-agent", "accept"]);
/** A captured value (Yahoo's crumb) as it may go into a later URL. */
const CAPTURE = /^[A-Za-z0-9._/~+-]{1,64}$/;
export const RAW_LIMITS = { maxSteps: 4, maxBytes: 3 * 1024 * 1024, maxRedirects: 2 };
/** At most this many session values are remembered per job (each one is scrubbed from every later body). */
const MAX_SEEN = 200;

const reEscape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A literal as a pattern in which `%xx` escapes match in either case (`%2F` and `%2f`). */
const encodedPattern = (t) =>
  t
    .split(/(%[0-9A-Fa-f]{2})/)
    .map((part) =>
      /^%[0-9A-Fa-f]{2}$/.test(part)
        ? `%[${part[1].toUpperCase()}${part[1].toLowerCase()}][${part[2].toUpperCase()}${part[2].toLowerCase()}]`
        : reEscape(part),
    )
    .join("");

/**
 * A data body with every session value seen during this job (every cookie value sent or set — also ones a later
 * response replaced — and every captured crumb) taken out: a server that reflects them (an echoing API, a profile
 * text) must not hand them to the model. JSON is rewritten in its canonical form first, so an escaped spelling
 * (`\u0041`, `\/`) cannot hide a value; the JSON-escaped and URL-encoded (`%2F` or `%2f`) spellings are scrubbed
 * too. Whatever its length, a value is replaced only as a whole token (no letter or digit on either side), so a
 * short crumb such as `xyz` does not cut into `xyzzy`. In JSON only string values are scrubbed, never keys; a key,
 * number or literal that is a whole session value (a cookie `1` and a price `1`) refuses the response
 * (`web_bad_content` → `finance_bad_response`): it fails closed rather than handing the value on or changing data. Base64 and partial spellings are out of scope (docs/decisions/isolation.md).
 * @param {string} body @param {Iterable<string>} hidden
 */
export function scrubBody(body, hidden) {
  const values = [...new Set(hidden)].filter((v) => typeof v === "string" && v.length > 0);
  if (!values.length) return body;
  // Longest first: a value inside a longer one goes with it.
  values.sort((a, b) => b.length - a.length);
  const patterns = values.flatMap((v) =>
    [...new Set([v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v)])].map(
      (form) => new RegExp(`(?<![A-Za-z0-9])${encodedPattern(form)}(?![A-Za-z0-9])`, "g"),
    ),
  );
  const scrub = (t) => patterns.reduce((acc, re) => acc.replace(re, "[redacted]"), t);
  const hit = (t) => patterns.some((re) => ((re.lastIndex = 0), re.test(t)));
  // Keys are the data's names, not its text: a short session value that happens to be a field name (`raw`) leaves
  // them alone. A key carrying a long session value (8+ characters — a token, not a name) refuses the response.
  const keyHit = (k) =>
    values.some((v) => v.length >= 8 && new RegExp(`(?<![A-Za-z0-9])${reEscape(v)}(?![A-Za-z0-9])`).test(k));
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return scrub(body); // not JSON: the raw text
  }
  // JSON: only string values are scrubbed — never keys (a crumb `raw` must not rename `{"raw": …}` fields and
  // silently empty the data). A number or literal that is itself a session value is refused (fails closed).
  const walk = (x) => {
    if (typeof x === "string") return scrub(x);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === "object")
      return Object.fromEntries(
        Object.entries(x).map(([k, v]) => {
          if (keyHit(k)) throw new WebError("web_bad_content");
          return [k, walk(v)];
        }),
      );
    if (x !== null && hit(String(x))) throw new WebError("web_bad_content");
    return x;
  };
  return JSON.stringify(walk(data));
}

/**
 * Runs the steps in order with one cookie jar (cookies set by a response go with the later requests of this job
 * only). A step is `{ url, headers?, mode? }`:
 * - `mode: "cookie"`: only its cookies are kept (any status), nothing is returned;
 * - `mode: "capture", capture: <name>`: its body (one short token) replaces `{<name>}` in the later URLs and is
 *   not returned (a session token, never handed back);
 * - otherwise its `{ status, contentType, body }` is returned, in order.
 * Cookie and captured values never reach the model: they leave this process only in a `pause` (manual redirects),
 * back to the server that started the job, which hands them to the job that resumes it.
 * @param {{ steps?: unknown }} job @param {{ proxy: string, ca?: string }} o
 */
export async function fetchRaw(job, o) {
  const steps = job.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > RAW_LIMITS.maxSteps)
    throw new WebError("web_bad_input");
  const manual = job.redirect === "manual";
  // Approval mode (the server, #113 review round 2): no request goes out that the server has not seen in its exact
  // wire form. The job stops before each send and hands the request back (`pause`, reason "send"); the job that
  // resumes it carries that request as `approved` and sends it only if it builds exactly the same one.
  const approve = manual && job.approve === true;
  const resume = manual ? readResume(job.resume) : undefined;
  // What is left of the server's whole-call budget (finance): every send of this job shares it.
  const ms = Number(job.timeoutMs);
  const jobDeadline = Number.isFinite(ms) && ms > 0 ? Date.now() + ms : undefined;
  const jar = new Map(resume?.jar);
  const vars = new Map(resume?.vars);
  /** Every session value of the job, kept after the jar replaced it. */
  const seen = new Set(resume?.seen);
  const responses = [];
  for (const [i, step] of steps.entries()) {
    if (!step || typeof step !== "object" || typeof step.url !== "string")
      throw new WebError("web_bad_input");
    // A resumed redirect target is the site's URL as the server checked it: nothing is substituted into it.
    const literal = i === 0 && resume?.literal === true;
    const url = literal
      ? step.url
      : step.url.replace(/\{(\w{1,20})\}/g, (m, k) => (vars.has(k) ? encodeURIComponent(vars.get(k)) : m));
    const headers = stepHeaders(step, jar);
    const pauseAt = (reason, target, h) => {
      let request;
      try {
        request = wireRequest(target, h);
      } catch {
        throw new WebError("web_bad_url");
      }
      return { reason, step: i, url: target, request, jar: [...jar], vars: [...vars], seen: [...seen] };
    };
    if (approve) {
      const next = pauseAt("send", url, headers);
      const ok =
        i === 0 && resume?.approved !== undefined && canonical(resume.approved) === canonical(next.request);
      if (!ok) return { responses, pause: next };
    }
    const r = await get(url, {
      ...o,
      headers,
      httpsOnly: true,
      limits: {
        maxBytes: RAW_LIMITS.maxBytes,
        maxRedirects: RAW_LIMITS.maxRedirects,
        ...(jobDeadline ? { totalMs: Math.min(LIMITS.totalMs, jobDeadline - Date.now()) } : {}),
      },
      ...(manual ? { manual: true } : {}),
    });
    const set = r.headers["set-cookie"];
    for (const c of Array.isArray(set) ? set : set ? [set] : []) {
      const m = /^([!#$%&'*+.^_`|~0-9A-Za-z-]{1,64})=([^;\s]{0,4096})/.exec(String(c));
      if (!m) continue;
      if (seen.size < MAX_SEEN) seen.add(m[2]);
      if (jar.has(m[1]) || jar.size < 20) jar.set(m[1], m[2]);
    }
    // `redirect: "manual"` (the server, #113): the job stops at a redirect and hands back its target and the
    // session so far; the server checks the target and sends the rest of the steps from there as a new job.
    if (r.redirect)
      return { responses, pause: pauseAt("redirect", r.redirect.toString(), stepHeaders(step, jar)) };
    if (step.mode === "cookie") continue;
    const ct = String(r.headers["content-type"] ?? "").toLowerCase();
    const body = decode(r.body, ct);
    if (step.mode === "capture") {
      const v = body.trim();
      if (r.status !== 200) throw new WebError("web_http_error");
      if (typeof step.capture !== "string" || !CAPTURE.test(v)) throw new WebError("web_bad_content");
      vars.set(step.capture, v);
      seen.add(v);
      continue;
    }
    responses.push({
      status: r.status,
      contentType: ct.split(";")[0].trim(),
      body: scrubBody(body, [...seen, ...jar.values(), ...vars.values()]),
    });
  }
  return { responses };
}

/**
 * The headers a raw step sends (besides the fixed ones): its own allowed ones, an accept, the cookie jar.
 * @param {{ headers?: Record<string, unknown> }} step @param {Map<string,string>} jar
 */
function stepHeaders(step, jar) {
  /** @type {Record<string,string>} */
  const headers = {};
  for (const [k, v] of Object.entries(step.headers ?? {}))
    if (STEP_HEADERS.has(k.toLowerCase()) && typeof v === "string" && /^[\x20-\x7e]{1,200}$/.test(v))
      headers[k.toLowerCase()] = v;
  if (!headers.accept) headers.accept = "application/json,text/plain;q=0.9,*/*;q=0.1";
  if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  return headers;
}

/**
 * The session a resumed raw job starts with (what an earlier job of the same plan handed back at a redirect):
 * cookie jar and captured values as `[name, value]` pairs, the seen values; bounded like a job's own.
 */
function readResume(x) {
  if (!x || typeof x !== "object") return undefined;
  const pairs = (a, max) =>
    Array.isArray(a)
      ? a
          .filter(
            (p) => Array.isArray(p) && p.length === 2 && typeof p[0] === "string" && typeof p[1] === "string",
          )
          .slice(0, max)
      : [];
  const strings = (a, max) => (Array.isArray(a) ? a.filter((v) => typeof v === "string").slice(0, max) : []);
  return {
    jar: pairs(x.jar, 20),
    vars: pairs(x.vars, RAW_LIMITS.maxSteps),
    seen: strings(x.seen, MAX_SEEN),
    literal: x.literal === true,
    ...(x.approved && typeof x.approved === "object" ? { approved: x.approved } : {}),
  };
}

/** Runs one job. Never throws: a fixed code on failure (no message, which could carry page text). */
export async function run(job, o) {
  try {
    if (job.op === "fetch") {
      // `redirect: "manual"` (the server, #113): one hop only, its time bounded by what the job has left.
      const manual = job.redirect === "manual";
      const ms = Number(job.timeoutMs);
      const totalMs = Number.isFinite(ms) && ms > 0 ? Math.min(ms, LIMITS.totalMs) : undefined;
      const limits = { ...o.limits, ...(totalMs ? { totalMs } : {}) };
      return { ok: true, ...(await fetchPage(job.url, { ...o, limits, ...(manual ? { manual } : {}) })) };
    }
    if (job.op === "image") {
      // One hop only (the server follows redirects, #113), its time bounded by what the call has left.
      const ms = Number(job.timeoutMs);
      const totalMs = Number.isFinite(ms) && ms > 0 ? Math.min(ms, LIMITS.totalMs) : undefined;
      const limits = { ...o.limits, ...(totalMs ? { totalMs } : {}) };
      return { ok: true, ...(await fetchImage(job.url, { ...o, limits, manual: true })) };
    }
    if (job.op === "raw") return { ok: true, ...(await fetchRaw(job, o)) };
    if (job.op === "search" && job.provider === "duckduckgo")
      return { ok: true, ...(await searchDuckDuckGo(job, o)) };
    return { ok: false, code: "web_bad_input" };
  } catch (e) {
    return { ok: false, code: e instanceof WebError ? e.code : "web_failed" };
  }
}

// As a process (the sandbox sets AGENTLEE_WEB_WORKER=1): the job on stdin, the proxy from AGENTLEE_PROXY.
if (process.env.AGENTLEE_WEB_WORKER === "1") {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", async () => {
    let job;
    try {
      job = JSON.parse(raw);
    } catch {
      job = {};
    }
    const out = await run(job, { proxy: process.env.AGENTLEE_PROXY ?? "http://127.0.0.1:9" });
    process.stdout.write(JSON.stringify(out), () => process.exit(0));
  });
}
