import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  cleanPlaceText,
  hasMask,
  inKorea,
  oneMask,
  PLACE_LIMITS,
  placeQuery,
  WEB_IMAGE_LIMITS,
  type CheckedPlace,
} from "@agentlee/shared";
import type { SkillInfo } from "./index.js";

/**
 * Skill definitions of the common MCP server (#21, PRD §7, D5). A definition is the wrapper around one installed
 * skill: what the model sees (name, description, input schema), which of the skill's files the server copies into
 * its own skill folder, how the validated input becomes the process's arguments, which hosts it may reach and
 * which secrets it gets. How it runs (sandbox, egress proxy, limits) is the host's business (apps/server mcp).
 *
 * Arguments are never free text in flag position: every value is checked by the schema and passed as one
 * `--flag=value` element (no shell is involved, and `--flag=--other` is a value, not a flag).
 */

/** Folder of the bundled skills (same from src/ and dist/). */
export const SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../skills");

/** A secret env variable a skill gets in its own process only — when the call needs it (`when`, default always). */
export type SkillSecret = {
  env: string;
  when?: (input: Record<string, unknown>) => boolean;
  /**
   * Where the skill sends it (#129): the query parameter `param` of a request to `host` (Alpha Vantage `apikey=`),
   * or the request header `header` of a request to `host` (Serper `X-API-KEY`, #171). The host's per-send check
   * allows the value there only (its first exact pair or header line); anywhere else — another parameter, another
   * header, the body, another host — a request carrying it is refused.
   */
  place?: SecretPlace;
};

/** Where a declared secret may go out (`SkillSecret.place`): a query parameter or a request header of one host. */
export type SecretPlace = { host: string; param: string } | { host: string; header: string };

/** One search result a skill returned, to register as a source (#50). Untrusted text: bounded by the host. */
export type SearchHit = { url: string; title: string; site?: string; publishedAt?: string; snippet?: string };

/** How a skill is started: a node script, or a python script run by the configured self-contained python. */
export type SkillKind = "node" | "python";

export type SkillSpec = SkillInfo & {
  /** A finance skill (PRD FR-7) — hidden from users without finance access, and gets the finance instructions. */
  finance: boolean;
  kind: SkillKind;
  /** Files of the skill (relative, `/`-separated) copied into the server's skill folder; the first is the entry. */
  files: readonly string[];
  /** The arguments after the entry script, built from the validated input. `undefined` refuses the input. */
  args(input: Record<string, unknown>): string[] | undefined;
  /**
   * Hosts it may reach over HTTPS (through the egress proxy). Empty: no network at all. A skill with hosts must be
   * python whose requests go through urllib / http.client: the host refuses its redirects and approves every request
   * before it is sent (#129, docs/ops.md §42); a networked node skill is refused.
   */
  hosts: readonly string[];
  secrets: readonly SkillSecret[];
  /** Exit codes whose stdout is a result (default: 0 only). */
  okExitCodes?: readonly number[];
  timeoutMs?: number;
  /**
   * Calls one run may make at most (#171: a paid API — each call costs credits). Counted per run across the skill
   * tool and its web_search provider; beyond it the tool answers `skill_quota` and the provider is skipped.
   */
  maxCallsPerRun?: number;
  /**
   * The search results in a successful output (#50): each becomes a source of the conversation, and the host
   * writes its id into the item as `sourceId` (the item is an object of the parsed output).
   */
  searchHits?(output: unknown): { item: Record<string, unknown>; hit: SearchHit }[];
  /**
   * The picture results in a successful output (#307, search-google `type: "images"`): each item of the parsed output
   * with the picture's address (`imageUrl`) and its page (`link`, also one of `searchHits`). The host keeps the
   * address on the server, takes it out of the item and puts a handle in its place (`imageHandle`).
   */
  imageHits?(output: unknown): ImageHit[];
  /**
   * The description in a run that has `web_image_attach` (#328, C3 f): what to say when a wanted picture could not be
   * added is told only where pictures can be added. The host picks it per run, as it registers that tool. Absent:
   * `description` in every run.
   */
  pictureDescription?: string;
  /**
   * A place search's output (#362, `map-places-skill`) as the server takes it — checked again, whatever the skill
   * printed: `places` (strings cleaned, coordinates finite and inside Korea or none, at least a name or an address, at
   * most `PLACE_LIMITS.perList`), `empty` (none found), or `error` (the skill's own failure as a fixed code — never a
   * success). The host keeps the places as candidates for the answer's list and gives the model only what it may repeat;
   * a call with `show` instead of a search chooses among them (#429) and never reaches the skill.
   */
  placeList?(output: unknown): PlaceListResult;
};

/** What `SkillSpec.placeList` makes of a place search's output (#362). */
/**
 * A place search's output as the server takes it (#362): the checked places, none, a failure's code — or `masked`: a
 * mask (the registry's or the runner's own) sits where a coordinate was, so none of its places can be shown (C15; #429:
 * they are no candidates).
 */
export type PlaceListResult =
  | { kind: "places"; places: CheckedPlace[] }
  | { kind: "empty" }
  | { kind: "masked" }
  | { kind: "error"; code: string };

/**
 * One image search result (#307): its item, its index in the output's `images`, the picture's address and its
 * thumbnail's (normalized, the fragment dropped — what a request asks for) and its independent page.
 */
export type ImageHit = {
  item: Record<string, unknown>;
  index: number;
  imageUrl: string;
  thumbnailUrl?: string;
  pageUrl: string;
};

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** A skill ready to run: its definition plus where its files are. */
export type BundledSkill = SkillSpec & {
  dir: string;
  entry: string;
  /** Re-checks the files just before a run (installed skills: their pinned copy is unchanged). */
  verify?: () => boolean;
};

/**
 * One line of free text for a skill argument: no control characters, no shell metacharacters (no shell is ever
 * used, but nothing legitimate needs them either), and it cannot look like a flag.
 */
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
export const SAFE_TEXT = /^(?!-)[^\0-\x1f\x7f;|&$`<>\\]+$/u;
const text = (max: number) => z.string().min(1).max(max).regex(SAFE_TEXT);

/** The verification skill — confirms the allow-listed, sandboxed skill path works end to end. */
export const SELFTEST_SKILL: BundledSkill = {
  name: "selftest",
  description:
    "Verification skill: returns the character count, SHA-256 and reverse of a short text. Use it only to check that Agent Lee skills work.",
  input: { text: z.string().max(2000) },
  finance: false,
  kind: "node",
  files: ["main.mjs"],
  args: () => [],
  hosts: [],
  secrets: [],
  dir: path.join(SKILLS_DIR, "selftest"),
  entry: path.join(SKILLS_DIR, "selftest", "main.mjs"),
};

/** Skills every active user has (the connection test runs them, FR-11.5); not subject to per-user permissions. */
export const ALWAYS_ON_SKILLS: ReadonlySet<string> = new Set([SELFTEST_SKILL.name]);

/** `google-news-search-skill` — Google News RSS, date-bounded (PRD §7, FR-5.7). Standard library python only. */
export const GOOGLE_NEWS_SKILL: SkillSpec = {
  name: "google-news-search-skill",
  description:
    "Recent news discovery from Google News RSS with a date window. Returns titles, publishers, links and publication times (JSON). Use for recent news context and to find sources; not for prices, scores or weather.",
  input: {
    query: text(200).describe("Search words (Google News operators such as site: or quotes are allowed)."),
    lookbackDays: z.number().int().min(1).max(30).optional().describe("Days back from now (default 1)."),
    site: z
      .string()
      .regex(/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/i)
      .max(100)
      .optional()
      .describe("Only this publisher domain, e.g. yna.co.kr"),
    locale: z.enum(["ko-KR", "en-US"]).optional(),
    sort: z.enum(["published", "relevance"]).optional(),
    maxResults: z.number().int().min(1).max(20).optional(),
  },
  finance: false,
  kind: "python",
  files: ["scripts/google_news_search.py"],
  args: (i) => [
    `--query=${String(i.query)}`,
    `--lookback-days=${Number(i.lookbackDays ?? 1)}`,
    ...(i.site ? [`--site=${String(i.site)}`] : []),
    `--locale=${String(i.locale ?? "ko-KR")}`,
    `--sort=${String(i.sort ?? "published")}`,
    `--max-results=${Number(i.maxResults ?? 10)}`,
    "--timeout=15",
    "--format=json",
  ],
  hosts: ["news.google.com"],
  secrets: [],
  // 1 = every query attempt failed; stdout is still the JSON report ({ ok: false, ... }).
  okExitCodes: [0, 1],
  timeoutMs: 40_000,
  // { items: [{ title, link, source, published_at, ... }] }
  searchHits: (output) => {
    const items = (output as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) return [];
    return items.flatMap((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const o = item as Record<string, unknown>;
      const url = str(o.link);
      const title = str(o.title);
      if (!url || !title) return [];
      const site = str(o.source);
      const publishedAt = str(o.published_at);
      return [
        { item: o, hit: { url, title, ...(site ? { site } : {}), ...(publishedAt ? { publishedAt } : {}) } },
      ];
    });
  },
};

/**
 * `kr-stock-skill` — Korean quotes (PRD §7, FR-7.1). Wrapped commands: Naver mobile snapshots of a stock or of
 * KOSPI/KOSDAQ (standard library only), and the optional Alpha Vantage quote, which needs ALPHAVANTAGE_API_KEY.
 * The FinanceDataReader commands (listing, history, FX, market summary) need the skill's venv: #30.
 */
export const KR_STOCK_SKILL: SkillSpec = {
  name: "kr-stock-skill",
  description:
    "Fallback only — prefer kr_quote / kr_index, whose numbers carry source and as-of time. Korean stock market numbers. command=stock with a 6-digit KRX code (e.g. 005930) or command=index with KOSPI/KOSDAQ: latest Naver m.stock snapshot with price, change, trading time and delay status (JSON). command=alpha-quote with a ticker: Alpha Vantage GLOBAL_QUOTE.",
  input: {
    command: z.enum(["stock", "index", "alpha-quote"]),
    code: z
      .string()
      .regex(/^[A-Za-z0-9.]{1,12}$/)
      .describe("stock: 6-digit code · index: KOSPI or KOSDAQ · alpha-quote: ticker"),
  },
  finance: true,
  kind: "python",
  files: ["scripts/kr_stock.py"],
  args: (i) => {
    const code = String(i.code);
    switch (i.command) {
      case "stock":
        return /^\d{6}$/.test(code) ? ["naver-stock", `--code=${code}`, "--json"] : undefined;
      case "index":
        return code === "KOSPI" || code === "KOSDAQ"
          ? ["naver-index", `--code=${code}`, "--json"]
          : undefined;
      case "alpha-quote":
        return /^[A-Z0-9.]{1,12}$/.test(code) ? ["alpha-quote", `--symbol=${code}`, "--json"] : undefined;
      default:
        return undefined;
    }
  },
  hosts: ["m.stock.naver.com", "www.alphavantage.co"],
  secrets: [
    {
      env: "ALPHAVANTAGE_API_KEY",
      when: (i) => i.command === "alpha-quote",
      place: { host: "www.alphavantage.co", param: "apikey" },
    },
  ],
  // 1 = the snapshot was not available; stdout is still the JSON report ({ status: "unavailable", ... }).
  okExitCodes: [0, 1],
  timeoutMs: 40_000,
};

/** Serper's API host (#171): the search, news, video and image (#307) endpoints and `/resolve`. */
export const SERPER_HOST = "google.serper.dev";

/**
 * A Google redirect link (`https://www.google.com/goto?url=…`, `/url?q=…`) that Serper's `/resolve` did not turn
 * into the real address (#171): never registered as a source — where it leads was never checked. Anything that is
 * not an absolute URL counts as one too (not usable as a source either).
 */
export function isGoogleRedirect(raw: string): boolean {
  if (raw.toLowerCase().includes("google.com/goto?")) return true;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return true;
  }
  const host = u.hostname.toLowerCase();
  return /(^|\.)google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(host) && /^\/(goto|url)\/?$/i.test(u.pathname);
}

/**
 * THE identity of an address (#307 review r7): the request the web worker actually sends for it — scheme, host as
 * the `Host` header carries it (lower case, no default port) and the request target (path and query, worker.mjs
 * `wireRequest`). So a fragment (never sent) and an empty query (`/a?`, the same request as `/a`) make no other
 * address. Undefined for anything that is not an absolute http(s) address. Every identity check of web pictures uses
 * it: a page against its picture, a handle reused, a page against every picture of a search answer.
 */
export function requestKey(v: unknown): string | undefined {
  const s = typeof v === "string" ? v.trim() : v instanceof URL ? v.toString() : "";
  if (!s) return undefined;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return `${u.protocol}//${u.host}${u.pathname}${u.search}`;
  } catch {
    return undefined;
  }
}

/** Whether a raw address is an absolute http(s) one without user information (`user:pass@`). */
function plainAddress(v: unknown): boolean {
  if (typeof v !== "string" || !v.trim()) return false;
  try {
    const u = new URL(v.trim());
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** A picture address as a request asks for it: absolute, or scheme-relative (`//host/path`) read as https. */
function pictureKey(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return requestKey(t) ?? (t.startsWith("//") ? requestKey(`https:${t}`) : undefined);
}

/**
 * A URL-shaped text as the request it names, without its scheme (`host/path?query`): absolute, scheme-relative or
 * scheme-less (`host/path`, read as https). Undefined when it names none. Both sides of the picture comparison are
 * also compared in this form (review r12: `…/풍경.jpg` and `…/%ED%92%8D%EA%B2%BD.jpg` are one request).
 */
function addressKey(v: string): string | undefined {
  const t = v.trim();
  if (!t) return undefined;
  // Spaces inside (a decoded `my photo.jpg`) are encoded by the URL serialization, not a reason to skip (r13).
  const key = pictureKey(t) ?? (/^[a-z][a-z0-9+.-]*:/i.test(t) ? undefined : requestKey(`https://${t}`));
  return key?.replace(/^https?:\/\//i, "");
}

/**
 * The forms of picture addresses a page link must not hold: every raw value as written — whether or not it is a
 * usable address (review r10: a scheme-relative `//host/path` of a result that gets no handle still counts) — plus,
 * when it normalizes, as a request asks for it (with and without its scheme — review r12); each also without its
 * scheme. No length minimum (review r9).
 */
function pictureForms(values: unknown[]): string[] {
  return [
    ...new Set(
      values
        .flatMap((v) => {
          if (typeof v !== "string") return [];
          const key = pictureKey(v);
          const bare = addressKey(v);
          return [v.trim(), ...(key ? [key] : []), ...(bare ? [bare] : [])];
        })
        .flatMap((v) => [v, v.replace(/^(https?:)?\/\//i, "")])
        .filter((v) => v.length > 0),
    ),
  ];
}

/**
 * The pieces of an address read on their own: the whole, its path segments, its query and fragment, every query
 * name and value (split at `&` and `;`, the value after its first `=` — a URL inside stays whole), and every piece
 * between separators.
 */
function addressPieces(f: string): string[] {
  const out = [f, ...f.split(/[/?&=#;]/)];
  const hash = f.indexOf("#");
  const q = f.indexOf("?");
  const body = hash >= 0 ? f.slice(0, hash) : f;
  if (hash >= 0) out.push(f.slice(hash + 1));
  const parts = [
    q >= 0 && (hash < 0 || q < hash) ? body.slice(q + 1) : "",
    hash >= 0 ? f.slice(hash + 1) : "",
  ];
  if (q >= 0 && (hash < 0 || q < hash)) out.push(...body.slice(0, q).split("/"));
  for (const part of parts)
    if (part) {
      out.push(part);
      for (const pair of part.split(/[&;]/)) {
        const eq = pair.indexOf("=");
        out.push(pair);
        if (eq >= 0) out.push(pair.slice(0, eq), pair.slice(eq + 1));
      }
    }
  return out;
}

/**
 * Whether a page link holds one of these picture forms — as written or percent-decoded (twice), any case. The whole
 * address and each of its pieces (`addressPieces`) are decoded on their own (review r11), and a piece that cannot
 * be decoded counts as holding one: such a page is never a source (fail closed). Every URL-shaped form is compared
 * as the request it names too (`addressKey`, review r12) — a percent-encoded and a plain spelling of one picture
 * match.
 */
function holdsPicture(link: string, pageKey: string, pictures: readonly string[]): boolean {
  if (!pictures.length) return false;
  const forms = new Set([link, pageKey]);
  let next = [link, pageKey];
  for (let i = 0; i < 2; i++) {
    const found: string[] = [];
    for (const f of next)
      for (const piece of addressPieces(f)) {
        let d: string;
        let form: string;
        try {
          d = decodeURIComponent(piece);
          // As a form value too (application/x-www-form-urlencoded: `+` is a space — review r13).
          form = decodeURIComponent(piece.replace(/\+/g, " "));
        } catch {
          return true;
        }
        for (const v of [piece, d, form])
          if (!forms.has(v)) {
            forms.add(v);
            found.push(v);
          }
      }
    next = found;
  }
  // Each form as a request, and every address inside it as one too (from each `scheme://` or `//` to the end — an
  // address written unencoded in a path or a value: `/proxy/https://IMG.test:443/a.jpg`).
  for (const f of [...forms])
    for (const m of [{ index: 0 }, ...f.matchAll(/(?:https?:)?\/\//gi)]) {
      const key = addressKey(f.slice(m.index));
      if (key) forms.add(key);
    }
  const low = [...forms].map((f) => f.toLowerCase());
  return pictures.some((v) => low.some((f) => f.includes(v.toLowerCase())));
}

/**
 * An image search result's page and picture (#307): its page (`link`) only when it is an independent page — not a
 * Google redirect, its addresses plain (absolute http(s), no user information — judged on the raw values before any
 * normalizing, review r8), its page not a picture of the answer and not holding one (`pictures`: every picture and
 * thumbnail of the whole answer, as written and as requested — review r7·r8; default: its own). Such a result is
 * neither a source nor shown to the model (the link would hand it a picture's address).
 */
export function imageResultOf(
  x: Record<string, unknown>,
  pictures: readonly string[] = pictureForms([x.imageUrl, x.thumbnailUrl]),
): { pageUrl: string; imageUrl?: string; thumbnailUrl?: string } | undefined {
  // A page address longer than a source keeps is no page — refused before it is parsed or split (review r13); its
  // picture and thumbnail still count in the whole answer's comparison (`pictures` is built by the caller).
  if (typeof x.link !== "string" || x.link.length > SERPER_PAGE_LINK_MAX) return undefined;
  if (!plainAddress(x.link)) return undefined;
  if (x.imageUrl !== undefined && !plainAddress(x.imageUrl)) return undefined;
  if (
    x.thumbnailUrl !== undefined &&
    x.thumbnailUrl !== null &&
    x.thumbnailUrl !== "" &&
    !plainAddress(x.thumbnailUrl)
  )
    return undefined;
  const pageUrl = requestKey(x.link);
  if (!pageUrl || isGoogleRedirect(pageUrl)) return undefined;
  const imageUrl = requestKey(x.imageUrl);
  const thumbnailUrl = requestKey(x.thumbnailUrl);
  if (pageUrl === imageUrl || pageUrl === thumbnailUrl) return undefined;
  // A page whose own address is or holds a picture of the answer (a viewer page `…?u=<picture>`), as written or
  // percent-encoded: showing or storing it would hand the address on — not a page of its own.
  if (holdsPicture(String(x.link), pageUrl, pictures)) return undefined;
  return { pageUrl, ...(imageUrl ? { imageUrl } : {}), ...(thumbnailUrl ? { thumbnailUrl } : {}) };
}

/** Longest page address of an image result (the server's `WEB_IMAGE_LIMITS.pageUrlChars`). */
export const SERPER_PAGE_LINK_MAX = 2048;

/**
 * Image results one search-google answer may hold at all (review r9): more is no answer we take (none of its results
 * is used) — so the comparison of every page with every picture of the answer stays bounded.
 */
export const SERPER_IMAGES_MAX = 100;

/** Results one search-google output registers as sources at most (a page of each kind is ~10). */
const SERPER_HITS_MAX = 30;

/**
 * When to add a web picture to an answer (#328, #657: as `pictures@2`) — the model's call; the server refuses only a turn whose
 * user message says no (`refusesPictures`). One text for both tools that add or find pictures: `web_image_attach`
 * (web.ts) and search-google's images (listed in runs without the picture tool too, where its image search is refused).
 */
export const WEB_IMAGE_WHEN = `Whether to add a picture, in this order: (1) None, and no search for one, when the user said not to add pictures (e.g. "사진 없이", "no pictures": the server refuses them then) or wants text only ("글로만"). (2) When the user wants to see pictures, add them, in an answer that compares things too. (3) When nobody asked, add one, and only when what one single thing looks like is the point of the answer: a place, a building, an artwork, a product, an animal or a plant. None in an answer that compares two or more things, or whose point is a person's face, an opinion, numbers or steps. First use an imageHandle from a page already read in this answer; if none fits or it could not be added, make at most one image search in the answer; if that gives none or you cannot search, answer without a picture. Never read more pages to get one. In every case: no decorative pictures and no two of the same thing, only as many as the explanation needs, at most ${WEB_IMAGE_LIMITS.perAnswer} per answer. You cannot see the pictures: say only what a picture was found for, and state no details of it.`;
/**
 * What to say when a wanted picture could not be added (#328, C3 f) — only in a run that has `web_image_attach`: its
 * description, search-google's `pictureDescription` and the `pictures` instructions.
 */
export const WEB_IMAGE_MISSED =
  "If the user wanted a picture and you could not add one, say so briefly in the answer.";

/** search-google's description; `pictures`: the run has `web_image_attach` (then it also says `WEB_IMAGE_MISSED`). */
const searchGoogleDescription = (pictures: boolean) =>
  `Google web, news, video and image search (Serper API). Returns Serper's JSON: organic (web), news or videos results with title, link, snippet and date when known; each usable web, news or video result gets a sourceId. Type images finds pictures for web_image_attach (refused in a run without that tool) and answers only {images: [{imageHandle, position, domain, imageWidth, imageHeight}]} — no titles, links or addresses; add a picture with web_image_attach. ${WEB_IMAGE_WHEN}${pictures ? ` ${WEB_IMAGE_MISSED}` : ""} Results are leads, not evidence: read a page with web_fetch before stating or citing what it says. Each call costs API credits (at most 5 per answer): prefer one good query.`;

/**
 * `search-google` — Google web, news and video search through the Serper API (#171). `scripts/serper_search.py`
 * (standard library urllib): POST JSON to `google.serper.dev/<search|news|videos>` with the key in the `X-API-KEY`
 * header, then `/resolve` (free, same host) when a link is still a Google redirect. `--raw` prints Serper's JSON
 * response (its default output is a text summary, not JSON). Each search costs a credit: capped per run.
 */
export const SEARCH_GOOGLE_SKILL: SkillSpec = {
  name: "search-google",
  description: searchGoogleDescription(false),
  pictureDescription: searchGoogleDescription(true),
  input: {
    query: text(300).describe("Search words (Google operators such as site: or quotes are allowed)."),
    type: z
      .enum(["search", "news", "videos", "images"])
      .optional()
      .describe("search = web (default), news, videos, images (pictures for web_image_attach, #307)."),
    gl: z
      .string()
      .regex(/^[a-z]{2}$/)
      .optional()
      .describe("Country code (default kr)."),
    hl: z
      .string()
      .regex(/^[a-z]{2}(-[a-z]{2})?$/)
      .optional()
      .describe("Language code (default ko)."),
    tbs: z
      .enum(["h", "d", "w", "m", "y"])
      .optional()
      .describe("Time range: past hour, day, week, month or year."),
    page: z.number().int().min(1).max(5).optional().describe("Result page (default 1)."),
    num: z.number().int().min(1).max(10).optional().describe("Results per page (default ~10)."),
  },
  finance: false,
  kind: "python",
  files: ["scripts/serper_search.py"],
  args: (i) => [
    `--type=${String(i.type ?? "search")}`,
    `--q=${String(i.query)}`,
    `--gl=${String(i.gl ?? "kr")}`,
    `--hl=${String(i.hl ?? "ko")}`,
    ...(i.tbs ? [`--tbs=${String(i.tbs)}`] : []),
    ...(i.page !== undefined ? [`--page=${Number(i.page)}`] : []),
    ...(i.num !== undefined ? [`--num=${Number(i.num)}`] : []),
    "--raw",
  ],
  hosts: [SERPER_HOST],
  secrets: [{ env: "SERPER_API_KEY", place: { host: SERPER_HOST, header: "X-API-KEY" } }],
  // A search right after another can wait for /resolve (the script sleeps up to 35 s once for `retryAfter`).
  timeoutMs: 60_000,
  maxCallsPerRun: 5,
  // { organic | news | videos | images: [{ title, link, snippet, date?, source?, ... }], searchParameters, credits }
  // An image result (#307) is { title, imageUrl, imageWidth, imageHeight, thumbnailUrl, source, domain, link, ... }:
  // its page (`link`) is the source.
  searchHits: (output) => {
    if (!output || typeof output !== "object" || Array.isArray(output)) return [];
    const o = output as Record<string, unknown>;
    // Image results (#307) are not here: the server registers their pages itself, from its own values, once it has
    // judged each one (web/images.ts `searchImage`).
    return (["organic", "news", "videos"] as const)
      .flatMap((k) => {
        const list = o[k];
        if (!Array.isArray(list)) return [];
        return list.flatMap((item: unknown) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return [];
          const x = item as Record<string, unknown>;
          const url = str(x.link);
          const title = str(x.title);
          if (!url || !title || isGoogleRedirect(url)) return [];
          const site = str(x.source) ?? str(x.domain);
          const publishedAt = str(x.date);
          const snippet = str(x.snippet);
          return [
            {
              item: x,
              hit: {
                url,
                title,
                ...(site ? { site } : {}),
                ...(publishedAt ? { publishedAt } : {}),
                ...(snippet ? { snippet } : {}),
              },
            },
          ];
        });
      })
      .slice(0, SERPER_HITS_MAX);
  },
  imageHits: (output) => {
    if (!output || typeof output !== "object" || Array.isArray(output)) return [];
    const list = (output as Record<string, unknown>).images;
    if (!Array.isArray(list) || list.length > SERPER_IMAGES_MAX) return [];
    // Every picture and thumbnail of the whole answer (review r7·r8): a result whose page is or holds any of them —
    // its own or another result's — is no page of its own.
    const all = pictureForms(
      list.flatMap((item: unknown) =>
        item && typeof item === "object"
          ? [(item as Record<string, unknown>).imageUrl, (item as Record<string, unknown>).thumbnailUrl]
          : [],
      ),
    );
    const pictures = new Set(
      list.flatMap((item: unknown) => {
        if (!item || typeof item !== "object") return [];
        const x = item as Record<string, unknown>;
        return [pictureKey(x.imageUrl), pictureKey(x.thumbnailUrl)].filter((k): k is string => !!k);
      }),
    );
    return list
      .flatMap((item: unknown, index): ImageHit[] => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const x = item as Record<string, unknown>;
        const r = imageResultOf(x, all);
        if (!r?.imageUrl || pictures.has(r.pageUrl)) return [];
        return [
          {
            item: x,
            index,
            imageUrl: r.imageUrl,
            ...(r.thumbnailUrl ? { thumbnailUrl: r.thumbnailUrl } : {}),
            pageUrl: r.pageUrl,
          },
        ];
      })
      .slice(0, SERPER_HITS_MAX);
  },
};

/** Naver's Open API host: the local search of `map-places-skill` (#362). */
export const MAP_PLACES_HOST = "openapi.naver.com";

/**
 * When and how to use the place search (#362, guideline rule G2 of docs/decisions/answer-components.md): when, how
 * many, whose values the screen shows, and what to say when it fails — and that a search only finds candidates: the
 * places the answer recommends are chosen once, before it is written (#429).
 */
export const MAP_PLACES_DESCRIPTION = `Find places in Korea with Naver Local Search: up to ${PLACE_LIMITS.perList} places with name, category and address. Use it when the user asks where something is or wants places to go (restaurants, cafés, stations, shops, sights); not for routes, distances or travel times. At most ${PLACE_LIMITS.searches} searches per answer. A search (query) only finds candidates: the user does not see them. When you are done searching and before you write the answer, call this tool once more with only show — the ids of the places you recommend, in the order the answer will mention them (all that fit when the list itself is the answer), at most ${PLACE_LIMITS.perList}. Only those places are shown, as one numbered list with map links and a map, and they cannot be changed afterwards: do not write their coordinates or links, and do not list them again in full — refer to them by number or name. If you recommend a place the searches did not find, say in the answer that it is not on the map. If the search fails or finds nothing, say so briefly.`;

/**
 * The skill's own failures (its `error`) as the codes the model and the log get (#362 plan review). A map, not an
 * object: the skill's `error` never reaches `Object.prototype` (`toString`, `__proto__`).
 */
const PLACE_ERRORS: ReadonlyMap<string, string> = new Map([
  ["missing_credentials", "skill_unconfigured"],
  ["invalid_argument", "skill_bad_input"],
  ["timeout", "place_unavailable"],
  ["network_error", "place_unavailable"],
  ["malformed_response", "place_bad_response"],
]);

function placeError(o: Record<string, unknown>): string {
  if (o.error === "http_error") {
    const status = typeof o.status === "number" ? o.status : 0;
    if (status === 401 || status === 403) return "place_auth";
    if (status === 429) return "place_quota";
    if (status >= 500 && status <= 599) return "place_unavailable";
    return "skill_failed";
  }
  return (typeof o.error === "string" && PLACE_ERRORS.get(o.error)) || "skill_failed";
}

/** `SkillSpec.placeList` of `map-places-skill` (see there). */
export function placeListOf(output: unknown): PlaceListResult {
  if (!output || typeof output !== "object" || Array.isArray(output))
    return { kind: "error", code: "place_bad_response" };
  const o = output as Record<string, unknown>;
  if (o.ok !== true) return { kind: "error", code: placeError(o) };
  if (!Array.isArray(o.places)) return { kind: "error", code: "place_bad_response" };
  // A provider string as the screen shows it: one mask marker (the runner's own is shown as the registry's).
  const plain = (v: unknown, max: number) => cleanPlaceText(typeof v === "string" ? oneMask(v) : v, max);
  // The places that will be shown: those with a name or an address to show and search for (#362 보충 ②), the first
  // five. Only these are looked at further — a place that is not shown changes nothing (round 2).
  const shown = o.places
    .flatMap((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const x = item as Record<string, unknown>;
      const name = plain(x.name, PLACE_LIMITS.name);
      const address = plain(x.address, PLACE_LIMITS.address);
      const roadAddress = plain(x.roadAddress, PLACE_LIMITS.address);
      return name || address || roadAddress ? [{ x, name, address, roadAddress }] : [];
    })
    .slice(0, PLACE_LIMITS.perList);
  // A coordinate the runner masked (a number that was a secret's text) in a shown place: none of the places is used —
  // as storage does with a part a mask would change the shape of (C15).
  const maskedAt = (v: unknown) => typeof v === "string" && hasMask(v);
  if (shown.some(({ x }) => maskedAt(x.lat) || maskedAt(x.lng))) return { kind: "masked" };
  const places = shown.map(({ x, name, address, roadAddress }): CheckedPlace => {
    const at = inKorea(x.lat, x.lng);
    return {
      name,
      category: plain(x.category, PLACE_LIMITS.category),
      address,
      roadAddress,
      lat: at ? (x.lat as number) : null,
      lng: at ? (x.lng as number) : null,
    };
  });
  return places.length ? { kind: "places", places } : { kind: "empty" };
}

/**
 * `map-places-skill` — places for an answer's list and map (#362; the app's own skill, the user's decision 2026-12-14).
 * `scripts/map_places.py` (standard library urllib): one GET of Naver Local Search on `openapi.naver.com`, the two keys
 * in their two headers only (`X-Naver-Client-Id`, `X-Naver-Client-Secret`). It prints one JSON document — places with
 * WGS84 coordinates (Naver's `mapx`/`mapy` are degrees × 10^7; anything else, or outside Korea, is no coordinate) — or
 * an error document with exit code 1. The search words follow the skill's own rule here too (`placeQuery`): no
 * control or format character, spaces folded, 1–100 characters.
 */
export const MAP_PLACES_SKILL: SkillSpec = {
  name: "map-places-skill",
  description: MAP_PLACES_DESCRIPTION,
  input: {
    // Any string here: the rules are `args`' (spaces folded first, then 1–100 characters, no control or format
    // character, `SAFE_TEXT`) — a refusal is then `skill_bad_input` like every other, never the protocol's own
    // invalid-arguments error (#362 C9). No length before folding: the MCP request's own size limit bounds it.
    query: z
      .string()
      .optional()
      .describe(
        `To search: what and where, in the user's words (e.g. 서울역 근처 카페). 1–${PLACE_LIMITS.query} characters. Not together with show.`,
      ),
    // Any strings here too: which ids are a candidate's is the host's to say (`PlaceLists.choose`, #429).
    show: z
      .array(z.string())
      .optional()
      .describe(
        `To show places: 1–${PLACE_LIMITS.perList} ids from this answer's searches, in the order to show them. Once per answer, without query.`,
      ),
    count: z
      .number()
      .int()
      .min(1)
      .max(PLACE_LIMITS.perList)
      .optional()
      .describe(`Places to find, 1–${PLACE_LIMITS.perList} (default ${PLACE_LIMITS.perList}).`),
    sort: z
      .enum(["relevance", "reviews"])
      .optional()
      .describe("relevance (default) or reviews (most reviewed first)."),
  },
  finance: false,
  kind: "python",
  files: ["scripts/map_places.py"],
  args: (i) => {
    const query = placeQuery(i.query);
    if (!query || !SAFE_TEXT.test(query)) return undefined;
    return [
      "search",
      `--query=${query}`,
      `--count=${Number(i.count ?? PLACE_LIMITS.perList)}`,
      `--sort=${String(i.sort ?? "relevance")}`,
      "--timeout=10",
    ];
  },
  hosts: [MAP_PLACES_HOST],
  secrets: [
    { env: "NAVER_CLIENT_ID", place: { host: MAP_PLACES_HOST, header: "X-Naver-Client-Id" } },
    { env: "NAVER_CLIENT_SECRET", place: { host: MAP_PLACES_HOST, header: "X-Naver-Client-Secret" } },
  ],
  // 1 = the skill's own failure, still one JSON document ({ ok: false, error }): `placeList` makes it a failure code.
  okExitCodes: [0, 1],
  timeoutMs: 30_000,
  // Its searches: showing places runs nothing and is not counted (#429).
  maxCallsPerRun: PLACE_LIMITS.searches,
  placeList: placeListOf,
};

/** Skills wrapped so far, installed from the admin's skill folders into the server's own (`pnpm skills:install`). */
export const SKILL_SPECS: readonly SkillSpec[] = [
  GOOGLE_NEWS_SKILL,
  KR_STOCK_SKILL,
  SEARCH_GOOGLE_SKILL,
  MAP_PLACES_SKILL,
];

/** Where each PRD §7 skill stands (docs/skills.md has the details). */
export type CatalogueStatus =
  /** Wrapped here; offered once installed (and python is configured). */
  | "implemented"
  /** Needs more than this runner offers today — the issue that brings it. */
  | "planned"
  /** A library usage guide, not a program: becomes a server function of our MCP server. */
  | "document"
  /**
   * Its lookups are server functions of our MCP server (the finance tools, #30, `@agentlee/mcp-tools/finance`):
   * the skill needs a venv or is a stateful monitor, so its data sources are read directly instead.
   */
  | "tools";

export type CatalogueEntry = {
  name: string;
  finance: boolean;
  status: CatalogueStatus;
  /** Issue that implements it (planned / document). */
  issue?: string;
  /** Secrets it needs (env names), documented for ops. */
  secrets: readonly string[];
  /**
   * Hidden from youth accounts under "all" (FR-1.6): every finance skill (#30), and `youtube-audio-download` (#191,
   * the user's decision). Only an explicit list that names it turns it on for such an account.
   */
  youthHidden: boolean;
};

const entry = (
  name: string,
  status: CatalogueStatus,
  o: { finance?: boolean; issue?: string; secrets?: string[]; youthHidden?: boolean } = {},
): CatalogueEntry => ({
  name,
  finance: o.finance ?? false,
  status,
  ...(o.issue ? { issue: o.issue } : {}),
  secrets: o.secrets ?? [],
  youthHidden: o.youthHidden ?? o.finance ?? false,
});

/** PRD §7, in order. Per-user permissions name these (FR-1.6); unknown names are refused. */
export const SKILL_CATALOGUE: readonly CatalogueEntry[] = [
  entry("kr-stock-skill", "implemented", { finance: true, secrets: ["ALPHAVANTAGE_API_KEY"] }),
  // us_* finance tools (Yahoo Finance, the source yfinance reads).
  entry("us-stock-skill", "tools", { finance: true, issue: "#30" }),
  // sec_* finance tools (SEC EDGAR). SEC asks every client for a User-Agent naming a contact: SEC_USER_AGENT.
  entry("market-disclosure-monitor", "tools", { finance: true, issue: "#30", secrets: ["SEC_USER_AGENT"] }),
  // dart_disclosures (OpenDART list API).
  entry("dart-investment-monitor", "tools", { finance: true, issue: "#30", secrets: ["OPENDART_API_KEY"] }),
  // Needs the skill's venv (google-genai): not runnable with the standard library only. #50 kept it planned.
  entry("news-search-skill", "planned", {
    issue: "#50 후속 (venv 또는 node 재구현 + 키로 실호출 확인)",
    secrets: ["GEMINI_API_KEY"],
  }),
  entry("google-news-search-skill", "implemented"),
  // Not in PRD §7: added on request (#171). Serper API key in `.env`; also the first web_search provider.
  entry("search-google", "implemented", { secrets: ["SERPER_API_KEY"] }),
  // Imports a package outside its folder (simpleclaw, not installed); its news path is web_search + web_fetch now.
  entry("realtime-lookup-skill", "planned", { issue: "#50 후속 (스포츠·날씨 구조화 조회)" }),
  // URL summaries: web_fetch + the runtime's own model. YouTube transcripts: not yet.
  entry("summarize", "planned", { issue: "#50 후속 (유튜브 자막)" }),
  entry("pdf", "document", { issue: "#48, #49" }),
  entry("docx", "document", { issue: "#48, #49" }),
  entry("xlsx", "document", { issue: "#48, #49" }),
  entry("pptx", "document", { issue: "#48, #49" }),
  // python_run (#47): a server tool — the sandboxed interpreter with pinned numpy/pandas in a working folder per call.
  entry("python-scratchpad", "tools", { issue: "#47" }),
  // audio_transcribe (#173): a server tool — local Whisper + Nemotron diarization; OpenRouter only as the fallback.
  entry("audio-transcription", "tools", { issue: "#173", secrets: ["OPENROUTER_API_KEY"] }),
  // Not in PRD §7: the user's skill (#191). youtube_audio_fetch: a server tool — pinned yt-dlp + deno behind an egress
  // proxy for YouTube's hosts only, the audio saved as a conversation file for audio_transcribe. Youth: off by default.
  entry("youtube-audio-download", "tools", { issue: "#191", youthHidden: true }),
  // Added to PRD §7 by #362 (the user's request, 2026-12-14). Naver Developers search keys in `.env`; a general skill
  // (youth: on).
  entry("map-places-skill", "implemented", { secrets: ["NAVER_CLIENT_ID", "NAVER_CLIENT_SECRET"] }),
];

/** Every secret env name any skill may get (the server reads exactly these from its environment). */
export const SKILL_SECRET_NAMES: readonly string[] = [
  ...new Set(SKILL_CATALOGUE.flatMap((e) => e.secrets)),
].sort();
