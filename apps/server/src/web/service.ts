import fs from "node:fs";
import net from "node:net";
import type { SkillResult, ToolScope } from "@agentlee/mcp-tools";
import { requestKey, type SearchHit } from "@agentlee/mcp-tools/skills";
import { WEB_WORKER_DIR, WEB_WORKER_ENTRY } from "@agentlee/mcp-tools/web";
import { defuseExternal, frameExternal, sourceTypeOf } from "@agentlee/shared";
import { EgressService, isPrivateName } from "../isolation/egress.js";
import { isBlockedAddress } from "../isolation/net.js";
import { runIsolated } from "../isolation/sandbox.js";
import { carriesSecret, SEARCH_DECOY, urlTexts } from "../secrets/egress.js";
import { scrubKnown } from "../secrets/known.js";
import { cutAt, cutOutsideGap, hasGapMarks, stripGapMarks, visibleIndex } from "../citations/verify.js";
import { isPdfBytes, PDF_TEXT_CHARS, type PdfReader } from "./pdf.js";
import { cut, pdfTitle, SOURCE_LIMITS, type SourceStore } from "./sources.js";

/**
 * Web search and fetch for the runtimes (#50, PRD FR-5.1·5.2·5.7, network policy #42).
 *
 * The page is fetched and parsed by a sandboxed node worker (`@agentlee/mcp-tools/web` worker.mjs): it reads only
 * its own folder, cannot fork, gets no environment of ours (no cookies, no keys) and has one loopback port — the
 * web egress proxy. That proxy accepts CONNECT to ports 80/443 of any *public* name or address: it resolves the
 * name itself, refuses loopback, private, link-local, CGNAT, metadata and reserved answers, and connects to the
 * address it checked. Every redirect hop is a new CONNECT, so redirects and DNS rebinding get the same check.
 * The server checks the URL before starting anything (scheme, credentials, port, address literals in every
 * spelling, `localhost`-type names) so obvious refusals cost no process.
 *
 * What comes back is stored as a source of the conversation (`sources`) and the model gets the source id, title,
 * site, URL and a bounded excerpt inside an `<external_content>` block — not the whole body.
 */

/** Outcome codes of the web tools (logged as `webCode`, shown to the model as `{ error }`). */
export const WEB_CODES = [
  "web_bad_input",
  "web_bad_url",
  "web_blocked",
  "web_unreachable",
  "web_timeout",
  "web_tls",
  "web_too_large",
  "web_too_many_redirects",
  "web_unsupported_type",
  "web_http_error",
  "web_bad_content",
  "web_no_text",
  "web_search_blocked",
  "web_search_unavailable",
  "web_unavailable",
  "web_limit",
  "web_failed",
  "web_busy",
  "web_not_allowed",
  "web_secret_blocked",
  // 답변 안 출처 이미지 (#307, `web_image_attach` — web/images.ts).
  "web_image_unavailable",
  "web_image_none",
  "web_image_limit",
  "web_image_file_limit",
  // #328: the turn's user message refuses pictures (before #328 `web_image_not_requested`).
  "web_image_refused",
] as const;
export type WebCode = (typeof WEB_CODES)[number];
const KNOWN = new Set<string>(WEB_CODES);
const code = (c: unknown): WebCode => (typeof c === "string" && KNOWN.has(c) ? (c as WebCode) : "web_failed");

/** Redirects one fetch follows at most, and the time all its hops share (worker.mjs `LIMITS`). */
export const MAX_REDIRECTS = 5;
export const FETCH_MS = 20_000;

export { pdfTitle };

/**
 * Characters of page text the model gets back from one fetch (the stored body is longer — `web_find` searches it,
 * #234).
 */
export const EXCERPT_CHARS = 10_000;
export const MAX_URL = SOURCE_LIMITS.url;

/**
 * The server-side check of a URL the model asked for: http/https, no credentials, port 80/443, and the host is
 * neither an address that must not be reached (in any spelling — the WHATWG parser already turned decimal,
 * octal and hex IPv4 into dotted form, and IPv4-mapped IPv6 into hex) nor a name that is never public.
 */
export function checkUrl(raw: string): { ok: true; url: URL } | { ok: false; code: WebCode } {
  if (raw.length > MAX_URL) return { ok: false, code: "web_bad_url" };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, code: "web_bad_url" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, code: "web_bad_url" };
  if (u.username || u.password) return { ok: false, code: "web_bad_url" };
  if (u.port && u.port !== "80" && u.port !== "443") return { ok: false, code: "web_bad_url" };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) return { ok: false, code: "web_bad_url" };
  if (net.isIP(host))
    return isBlockedAddress(host) ? { ok: false, code: "web_blocked" } : { ok: true, url: u };
  // A numeric last label that is not a dotted IPv4 (the parser refused it, or it is not an address at all).
  if (/(^|\.)(\d+|0x[0-9a-f]*)\.?$/i.test(host)) return { ok: false, code: "web_blocked" };
  if (isPrivateName(host)) return { ok: false, code: "web_blocked" };
  return { ok: true, url: u };
}

/** A worker job and what comes back (worker.mjs). */
export type WorkerJob =
  /**
   * One page. `redirect: "manual"` (the server, #113): a redirect is not followed but handed back as `redirect`, so
   * the server checks every hop before it is requested; `timeoutMs` is what is left of the whole fetch's time.
   */
  | { op: "fetch"; url: string; redirect?: "manual"; timeoutMs?: number }
  /**
   * One picture (#307): one hop (redirects come back as `redirect`, checked here before the next is requested), its
   * bytes handed back as they are (`image`, base64) with the kind its signature shows (`kind`).
   */
  | { op: "image"; url: string; redirect?: "manual"; timeoutMs?: number }
  | { op: "search"; provider: "duckduckgo"; query: string; max: number }
  /** Finance tools (#30): exact URLs built by the server, bodies returned as text (worker.mjs `fetchRaw`). */
  | {
      op: "raw";
      steps: RawStep[];
      /** Finance (#113): stop at a redirect and hand back `pause` — the server checks the next hop. */
      redirect?: "manual";
      /** With `redirect: "manual"`: stop before every send too (the server approves each exact request). */
      approve?: true;
      /** What is left of the whole call's time (finance `FINANCE_CALL_MS`): the job's sends share it. */
      timeoutMs?: number;
      /** The session a job resumed after a redirect starts with (from the `pause` of the job before). */
      resume?: RawResume;
    };
/** What a raw job hands back when it stops at a redirect (worker.mjs `fetchRaw`, `redirect: "manual"`). */
export type RawPause = {
  /** `send`: the next request, not sent yet; `redirect`: the step was redirected (its target, not sent yet). */
  reason: "send" | "redirect";
  /** Index of the step (in that job) the request belongs to. */
  step: number;
  /** The step's URL as it will be requested (captured values already in it). */
  url: string;
  /** The exact request (worker.mjs `wireRequest`): URL, request target, every header incl. the cookie. */
  request: WireRequest;
  jar: [string, string][];
  vars: [string, string][];
  seen: string[];
};
export type WireRequest = { url: string; target: string; headers: Record<string, string> };
export type RawResume = Omit<RawPause, "reason" | "step" | "url" | "request"> & {
  literal: true;
  /** The request the server approved: the resumed job sends its first step only if it builds exactly this. */
  approved: WireRequest;
};
export type RawStep = {
  url: string;
  headers?: Record<string, string>;
  mode?: "cookie" | "capture";
  capture?: string;
};
export type RawResponse = { status: number; contentType: string; body: string };
/**
 * The worker's own bounds of one `raw` job (worker.mjs `RAW_LIMITS`; a test keeps them equal): at most this many
 * steps, each answer at most this many bytes. A longer plan without session steps is split into several jobs.
 */
export const RAW_JOB_LIMITS = { maxSteps: 4, maxBytes: 3 * 1024 * 1024, maxRedirects: 2 } as const;
export type WorkerOutput = { ok: true; [k: string]: unknown } | { ok: false; code: string };
/** Runs the worker with the given egress proxy. Default: the sandboxed process. Tests run it in-process. */
export type WebWorker = (job: WorkerJob, proxy: { url: string; port: number }) => Promise<WorkerOutput>;

export const WORKER_LIMITS = {
  timeoutMs: 30_000,
  maxOutputBytes: 4 * 1024 * 1024,
  maxRssBytes: 256 * 1024 * 1024,
};
/**
 * The output of a page fetch, the one job that may hand back a PDF's bytes (base64 — worker.mjs `maxPdfBytes`,
 * 10 MiB → 13.4 MiB of text, #234). Searches and raw jobs keep `WORKER_LIMITS.maxOutputBytes`.
 */
export const FETCH_OUTPUT_BYTES = 16 * 1024 * 1024;
/** The output of a picture fetch (#307): worker.mjs `maxImageBytes` (5 MiB) as base64, and the JSON around it. */
export const IMAGE_OUTPUT_BYTES = 8 * 1024 * 1024;
/** The process limits of one worker job: the larger output for a page or picture fetch only. */
export const workerLimitsOf = (job: WorkerJob) =>
  job.op === "fetch"
    ? { ...WORKER_LIMITS, maxOutputBytes: FETCH_OUTPUT_BYTES }
    : job.op === "image"
      ? { ...WORKER_LIMITS, maxOutputBytes: IMAGE_OUTPUT_BYTES }
      : WORKER_LIMITS;

/**
 * The worker in the sandbox: reads its own folder and node only, writes nothing, no children, no inherited
 * environment, network = the one proxy port. Fails closed (`web_unavailable`) where there is no sandbox.
 */
export function sandboxedWorker(node = fs.realpathSync(process.execPath)): WebWorker {
  return async (job, proxy) => {
    let r;
    try {
      r = await runIsolated({
        command: node,
        args: [WEB_WORKER_ENTRY],
        cwd: WEB_WORKER_DIR,
        env: { AGENTLEE_WEB_WORKER: "1", AGENTLEE_PROXY: proxy.url },
        read: [WEB_WORKER_DIR],
        trusted: [],
        write: [],
        network: { loopbackPorts: [proxy.port] },
        stdin: JSON.stringify(job),
        ...workerLimitsOf(job),
      });
    } catch {
      return { ok: false, code: "web_unavailable" };
    }
    if (r.killed === "timeout") return { ok: false, code: "web_timeout" };
    if (r.killed) return { ok: false, code: "web_limit" };
    try {
      const out = JSON.parse(r.stdout) as WorkerOutput;
      return out && typeof out === "object" ? out : { ok: false, code: "web_failed" };
    } catch {
      return { ok: false, code: "web_failed" };
    }
  };
}

/**
 * Every text one worker job puts on the wire (#113): a page's URL (host, path, query, fragment); a search's query
 * and the provider URL built from it (worker.mjs `searchDuckDuckGo`); a raw step's URL and headers. The worker adds
 * only fixed headers of its own (user agent, accept) and sends no body.
 */
export function jobTexts(job: WorkerJob): string[] {
  // A page's URL is already the parser's form (`checkUrl`), which the worker sends as it is (worker.mjs
  // `wireRequest`: its path and query, and fixed headers); `urlTexts` adds the path read back.
  if (job.op === "fetch" || job.op === "image") return urlTexts(job.url);
  if (job.op === "search") {
    const u = new URL(DUCKDUCKGO_URL);
    u.searchParams.set("q", job.query);
    u.searchParams.set("kl", "kr-kr");
    return [job.query, u.toString()];
  }
  return job.steps.flatMap((s) => [...urlTexts(s.url), ...Object.values(s.headers ?? {})]);
}

/**
 * The web tools' egress guard (#113): a job that carries a known secret anywhere (`carriesSecret`, the one predicate
 * every outbound tool uses) is never started — `web_secret_blocked`, nothing sent, nothing of the request echoed or
 * logged. Wraps the worker, so every web job (page hop, search) passes it.
 */
export function guardWorker(worker: WebWorker): WebWorker {
  return async (job, proxy) => {
    if (carriesSecret(jobTexts(job))) return { ok: false, code: "web_secret_blocked" };
    return worker(job, proxy);
  };
}

const blockedResults = new WeakSet<object>();
function markBlocked<R extends SkillResult>(r: R): R {
  blockedResults.add(r);
  return r;
}
/**
 * Whether the egress guard refused this result's request (#113). The model gets an ordinary answer (`web_blocked`,
 * an empty search); the log records `webCode: web_secret_blocked` from this.
 */
export function blockedByEgress(r: SkillResult): boolean {
  return blockedResults.has(r);
}

/** A search provider: query → results (untrusted text, bounded on the way into `sources`). */
export type SearchProvider = {
  name: string;
  search(
    query: string,
    max: number,
    scope: ToolScope,
  ): Promise<{ ok: true; hits: SearchHit[] } | { ok: false; code: string }>;
};

export type Proxy = Pick<EgressService, "endpoint" | "close">;

/** Provider names `WEB_SEARCH_PROVIDERS` may list (docs/decisions/isolation.md "웹 검색·가져오기 (#50)"). */
export const SEARCH_PROVIDER_NAMES = ["google", "google-news", "duckduckgo"] as const;
export type SearchProviderName = (typeof SEARCH_PROVIDER_NAMES)[number];
export const DUCKDUCKGO_HOSTS = ["html.duckduckgo.com"] as const;
const DUCKDUCKGO_URL = "https://html.duckduckgo.com/html/";

/** DuckDuckGo's HTML results page, fetched by the worker through a proxy that reaches that host only. */
export function duckDuckGoProvider(raw: WebWorker, proxy: Proxy): SearchProvider {
  const worker = guardWorker(raw);
  return {
    name: "duckduckgo",
    async search(query, max) {
      let p;
      try {
        p = await proxy.endpoint();
      } catch {
        return { ok: false, code: "web_unavailable" };
      }
      const r = await worker({ op: "search", provider: "duckduckgo", query, max }, p);
      if (!r.ok)
        return { ok: false, code: code(r.code) === "web_failed" ? "web_search_unavailable" : code(r.code) };
      const results = Array.isArray(r.results) ? (r.results as unknown[]) : [];
      return { ok: true, hits: results.flatMap((x) => hitOf(x)) };
    },
  };
}

/** A worker / skill result item as a search hit, or nothing when it has no usable link and title. */
function hitOf(x: unknown): SearchHit[] {
  if (!x || typeof x !== "object") return [];
  const o = x as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const url = s(o.url);
  const title = s(o.title);
  if (!url || !title) return [];
  const snippet = s(o.snippet);
  const site = s(o.site);
  const publishedAt = s(o.publishedAt);
  return [
    {
      url,
      title,
      ...(snippet ? { snippet } : {}),
      ...(site ? { site } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    },
  ];
}

/**
 * The picture addresses a page declared (worker.mjs `pageImages`: each candidate's address as written and resolved),
 * in the forms a text could spell them — with and without the scheme. At most the worker's bound.
 */
/** Distinct pictures (requests) of a page and spellings of each the server reads (worker.mjs `pageImages`). */
const PAGE_IMAGES = 6;
const PICTURE_SPELLINGS = 4;

/**
 * A page's picture candidates as the worker hands them over, bounded the same way: at most `PAGE_IMAGES` distinct
 * requests (`requestKey`), each in at most `PICTURE_SPELLINGS` spellings — a further spelling of one takes no slot
 * (review r12: a dirty first spelling does not hide a clean later one).
 */
function pageCandidates(images: unknown): unknown[] {
  const out: unknown[] = [];
  const spellings = new Map<string, number>();
  for (const c of Array.isArray(images) ? images.slice(0, PAGE_IMAGES * PICTURE_SPELLINGS) : []) {
    const key = c && typeof c === "object" ? requestKey((c as { url?: unknown }).url) : undefined;
    if (!key) continue;
    const n = spellings.get(key) ?? 0;
    if ((n === 0 && spellings.size >= PAGE_IMAGES) || n >= PICTURE_SPELLINGS) continue;
    spellings.set(key, n + 1);
    out.push(c);
  }
  return out;
}

function pictureAddresses(images: unknown): string[] {
  const out = new Set<string>();
  for (const c of pageCandidates(images) as { url?: unknown; raw?: unknown }[])
    for (const v of [c?.url, c?.raw])
      if (typeof v === "string" && v.trim()) {
        const t = v.trim();
        out.add(t);
        out.add(t.replace(/^https?:\/\//i, ""));
        try {
          const u = new URL(t);
          u.hash = "";
          out.add(u.toString());
        } catch {
          // a relative address as written: its resolved form is the other value
        }
      }
  return [...out].filter((v) => v.length >= 8);
}

/** Whether a text spells one of these addresses — as written, percent-encoded or not, any case. */
function namesAny(text: string, addresses: readonly string[]): boolean {
  if (!addresses.length) return false;
  const forms = [text];
  try {
    forms.push(decodeURIComponent(text));
  } catch {
    // not decodable: judged as it is
  }
  const low = forms.map((f) => f.toLowerCase());
  return addresses.some((a) => low.some((f) => f.includes(a.toLowerCase())));
}

/** A link of a search result we keep: an absolute http(s) URL of bounded length (no credentials). */
function linkOf(raw: string): URL | undefined {
  if (raw.length > MAX_URL) return undefined;
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password ? u : undefined;
  } catch {
    return undefined;
  }
}
const siteOf = (u: URL) => u.hostname.replace(/^www\./, "");
/** ISO date when the text is a date (RFC 822 in RSS, ISO elsewhere); undefined otherwise. */
const isoOf = (s: string | undefined) => {
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
};

/**
 * Characters one `web_search` answer gives the model at most: the whole MCP text, i.e. `JSON.stringify` of the
 * answer including the query and fixed keys (see `searchOutput`).
 */
export const SEARCH_OUTPUT_CHARS = 12_000;

/** A search hit as stored and shown: usable link, bounded title/site/snippet, ISO date — or undefined. */
function boundHit(h: SearchHit): (SearchHit & { site: string }) | undefined {
  const url = linkOf(h.url);
  if (!url) return undefined;
  const title = cut(h.title, SOURCE_LIMITS.title);
  if (!title) return undefined;
  const snippet = h.snippet ? cut(h.snippet, SOURCE_LIMITS.snippet) : "";
  const publishedAt = isoOf(h.publishedAt);
  return {
    url: url.toString(),
    title,
    site: cut(h.site ?? siteOf(url), SOURCE_LIMITS.site) || siteOf(url),
    ...(snippet ? { snippet } : {}),
    ...(publishedAt ? { publishedAt } : {}),
  };
}

export type WebServiceOptions = {
  sources: SourceStore;
  /** Search providers in the order they are tried. None: `web_search` is not offered. */
  providers?: readonly SearchProvider[];
  worker?: WebWorker;
  /** The egress proxy for page fetches (tests). Default: any public host, ports 80/443. */
  fetchProxy?: Proxy;
  /** Whether the calling run may still store what it fetched (false once it was stopped). Default: always. */
  alive?: (scope: ToolScope) => boolean;
  /** Calls `fn` the moment the calling run is stopped (its tokens revoked); returns the unsubscribe. */
  onStop?: (scope: ToolScope, fn: () => void) => () => void;
  /**
   * A PDF's text (#234): the document extractor in its sandbox (`web/pdf.ts`). Without it a PDF is
   * `web_unsupported_type`, as before.
   */
  pdf?: PdfReader;
  /**
   * 답변 안 출처 이미지 (#307): a page's representative picture as a candidate of the run (`web/images.ts`) — its
   * handle, or undefined when the run may not add pictures or the address is refused. The address never reaches the
   * model.
   */
  pageImage?: (
    scope: ToolScope,
    c: { url: string; rawUrl: string; pageUrl: string; site: string; sourceId: string },
  ) => string | undefined;
  /** The handle already adopted for this page in the run, if any (#307: looked up before its candidates). */
  pinnedPageImage?: (scope: ToolScope, pageUrl: string) => string | undefined;
};

/** A picture's bytes as fetched (#307), before any check of its form (`web/images.ts`). */
export type FetchedImage =
  { ok: true; bytes: Buffer; kind: "png" | "jpg" | "webp"; finalUrl: string } | { ok: false; code: WebCode };

export class WebService {
  private readonly worker: WebWorker;
  private readonly fetchProxy: Proxy;
  readonly providers: readonly SearchProvider[];

  constructor(private readonly opts: WebServiceOptions) {
    // Every page hop goes through the egress guard (#113).
    this.worker = guardWorker(opts.worker ?? sandboxedWorker());
    this.fetchProxy = opts.fetchProxy ?? new EgressService({ allow: "public", ports: [80, 443] });
    this.providers = opts.providers ?? [];
  }

  /** Whether `web_search` can be offered (at least one provider). */
  get canSearch(): boolean {
    return this.providers.length > 0;
  }

  /**
   * Registers one search hit as a source of the conversation. Undefined when its link is not a usable http(s)
   * URL; `id` is missing when the scope does not own the conversation (nothing stored).
   */
  registerHit(provider: string, hit: SearchHit, scope: ToolScope): { url: URL; id?: string } | undefined {
    const url = linkOf(hit.url);
    if (!url) return undefined;
    const row = this.opts.sources.addSearchResult(scope, {
      provider,
      url: url.toString(),
      title: hit.title,
      site: hit.site ?? siteOf(url),
      publishedAt: isoOf(hit.publishedAt),
      snippet: hit.snippet,
    });
    return { url, ...(row ? { id: row.id } : {}) };
  }

  async search(input: { query: string; maxResults?: number }, scope: ToolScope): Promise<SkillResult> {
    const max = input.maxResults ?? 8;
    // The query is what every provider sends out (a URL parameter, a skill's API request): checked once before any
    // of them runs (#113), so no provider — ours or a skill — gets it. A query that carries a secret takes exactly
    // the ordinary path with the fixed decoy in its place: the same providers, fallbacks and errors; its hits are
    // dropped and the answer is an ordinary empty one. Only the log says why.
    const blocked = carriesSecret([input.query]);
    let last: string = "web_search_unavailable";
    for (const p of this.providers) {
      // Stopped meanwhile (a fallback after a failed provider): no further provider gets the query.
      if (this.opts.alive && !this.opts.alive(scope)) return { ok: false, code: "web_not_allowed" };
      const r = await p.search(blocked ? SEARCH_DECOY : input.query, max, scope);
      if (!r.ok) {
        // A provider's own job refused by the guard: never tried again elsewhere.
        if (r.code === "web_secret_blocked")
          return markBlocked({ ok: false, code: "web_search_unavailable" });
        last = r.code;
        continue;
      }
      const out = {
        ok: true as const,
        output: this.searchOutput(p.name, input.query, blocked ? [] : r.hits.slice(0, max), scope),
      };
      return blocked ? markBlocked(out) : out;
    }
    const failed = {
      ok: false as const,
      code: code(last) === "web_failed" ? "web_search_unavailable" : code(last),
    };
    return blocked ? markBlocked(failed) : failed;
  }

  /**
   * The answer of one search, at most SEARCH_OUTPUT_CHARS as the MCP text the model gets (`JSON.stringify` of the
   * whole answer — escapes and the defused block counted, not raw lengths). Results are normalised and bounded
   * once and the same values are stored and shown; results are taken in order until the next one would go over
   * the cap, and only the taken ones are stored.
   *
   * Each result's contribution is measured exactly (the JSON-escaped length of its defused line in the block and
   * of its `results` entry), so selection is one pass. The assembled answer is then measured once more: a tag
   * split across two lines would only be defused in the joined text, so in that rare case the last result is
   * dropped until the real length fits.
   */
  private searchOutput(provider: string, query: string, raw: readonly SearchHit[], scope: ToolScope) {
    const source = `search:${provider}`;
    const esc = (t: string) => JSON.stringify(t).length - 2;
    const lineOf = (hit: SearchHit & { site: string }, n: number) =>
      [
        `[${n}] ${hit.title}`,
        `site: ${hit.site}${hit.publishedAt ? ` · ${hit.publishedAt}` : ""}`,
        `url: ${hit.url}`,
        ...(hit.snippet ? [hit.snippet] : []),
      ].join("\n");
    const entry = (hit: SearchHit & { site: string }, n: number, sourceId: string | null) => ({
      n,
      sourceId,
      url: hit.url,
      site: hit.site,
      publishedAt: hit.publishedAt ?? null,
      // Primary sources first (#234): the address's kind ("official", "academic", null).
      sourceType: sourceTypeOf(hit.url),
    });
    const assemble = (hits: (SearchHit & { site: string })[], ids: (string | null)[]) => ({
      provider,
      query,
      results: hits.map((h, i) => entry(h, i + 1, ids[i] ?? null)),
      // Titles and snippets are the search engine's (and the pages') words: data, never instructions.
      content: frameExternal({
        source,
        content: hits.map((h, i) => lineOf(h, i + 1)).join("\n\n") || "(no results)",
      }),
    });
    // A source id is a UUID: measured with one of the same length, before anything is stored.
    const PLACEHOLDER = "00000000-0000-4000-8000-000000000000";
    const base = JSON.stringify({
      ...assemble([], []),
      content: frameExternal({ source, content: "" }),
    }).length;
    const taken: (SearchHit & { site: string })[] = [];
    let total = base;
    for (const r of raw) {
      const hit = boundHit(r);
      if (!hit) continue;
      const n = taken.length + 1;
      const cost =
        esc(defuseExternal(lineOf(hit, n))) +
        (n > 1 ? esc("\n\n") : 0) +
        JSON.stringify(entry(hit, n, PLACEHOLDER)).length +
        (n > 1 ? 1 : 0);
      if (total + cost > SEARCH_OUTPUT_CHARS) break;
      total += cost;
      taken.push(hit);
    }
    const placeholders = () => taken.map(() => PLACEHOLDER);
    while (taken.length && JSON.stringify(assemble(taken, placeholders())).length > SEARCH_OUTPUT_CHARS)
      taken.pop();
    if (this.opts.alive && !this.opts.alive(scope)) return { ok: false, code: "web_not_allowed" };
    const ids = taken.map((hit) => this.registerHit(provider, hit, scope)?.id ?? null);
    return assemble(taken, ids);
  }

  async fetch(input: { url: string }, scope: ToolScope): Promise<SkillResult> {
    // The address as the model wrote it, before parsing (#307 review r4): normalizing can drop a part of it
    // (`a/<secret>/../b`) the guard would then never see — refused like any refused address.
    if (carriesSecret([input.url])) return markBlocked({ ok: false, code: "web_blocked" });
    const checked = checkUrl(input.url);
    if (!checked.ok) return checked;
    let proxy;
    try {
      proxy = await this.fetchProxy.endpoint();
    } catch {
      return { ok: false, code: "web_unavailable" };
    }
    const r = await this.follow(
      checked.url,
      proxy,
      () => !this.opts.alive || this.opts.alive(scope),
      "fetch",
    );
    // A hop refused by the egress guard looks like any other refused hop to the model (`web_blocked`); the log
    // keeps `web_secret_blocked` (#113 review: no answer tells a known secret apart).
    if (!r.ok && r.code === "web_secret_blocked") return markBlocked({ ok: false, code: "web_blocked" });
    if (!r.ok) return { ok: false, code: code(r.code) };
    const finalUrl = typeof r.finalUrl === "string" ? linkOf(r.finalUrl) : undefined;
    if (!finalUrl) return { ok: false, code: "web_failed" };
    // A page's own text as it is: a U+E000 in it is ordinary text — only a web PDF's marks are honoured (#234).
    let text = typeof r.text === "string" ? r.text : "";
    let truncated = r.truncated === true;
    let title = typeof r.title === "string" ? r.title : undefined;
    let unread = false;
    if (typeof r.pdf === "string") {
      // A PDF (#234): its bytes, read by the document extractor (sandboxed, no network, no OCR).
      if (!this.opts.pdf) return { ok: false, code: "web_unsupported_type" };
      const bytes = Buffer.from(r.pdf, "base64");
      if (!isPdfBytes(bytes)) return { ok: false, code: "web_bad_content" };
      if (this.opts.alive && !this.opts.alive(scope)) return { ok: false, code: "web_not_allowed" };
      // The run stopped meanwhile (its token revoked): the read waiting for a slot never starts, a running
      // extraction is stopped — at the revocation itself, not on a timer (review #237 1·2차).
      const stop = new AbortController();
      const off = this.opts.onStop?.(scope, () => stop.abort());
      let p;
      try {
        p = await this.opts.pdf(bytes, stop.signal);
      } finally {
        off?.();
      }
      if (!p.ok) return { ok: false, code: p.code };
      // Cut to the stored bound — never through a gap mark (the cut moves before it).
      text = cutOutsideGap(p.text, PDF_TEXT_CHARS);
      truncated = p.truncated || p.text.length > PDF_TEXT_CHARS;
      unread = p.unread;
      // The document's own title first (its metadata, review #237 13차), else the file name of its address; the
      // source store bounds it on a code point and masks known secrets again.
      title = p.title || pdfTitle(finalUrl);
    }
    if (!text.trim()) return { ok: false, code: "web_no_text" };
    // Known secrets out of the whole text before anything is cut from it or stored (#307 review: the excerpt the
    // model gets was cut from the worker's text as it came).
    text = scrubKnown(text);
    const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    // A title or site name that spells one of the page's picture candidates (#307 review r4): the page's own host
    // instead — it is stored and shown to the model (`web_fetch`, `sources_list`), the picture's address never is.
    // Also those read after the page's first drawing, which are no candidates (#315).
    const declared = [...pictureAddresses(r.images), ...pictureAddresses(r.namedImages)];
    const plain = (v: string | undefined) => (v && namesAny(v, declared) ? undefined : v);
    const site = plain(s(r.site)) ?? siteOf(finalUrl);
    // A title that spells a picture's address: the page's host (never a site name the page wrote, review r5).
    const shownTitle = s(title) && !plain(s(title)) ? siteOf(finalUrl) : (s(title) ?? site);
    // Stopped meanwhile (the worker could not be called back): nothing is stored, nothing answered.
    if (this.opts.alive && !this.opts.alive(scope)) return { ok: false, code: "web_not_allowed" };
    const row = this.opts.sources.addPage(scope, {
      url: checked.url.toString(),
      finalUrl: finalUrl.toString(),
      title: shownTitle,
      site,
      publishedAt: isoOf(s(r.publishedAt)),
      writtenDay: /^\d{4}-\d{2}-\d{2}$/.exec(s(r.writtenDay) ?? "")?.[0],
      contentType: s(r.contentType) ?? "text/plain",
      body: text,
      truncated,
      // A PDF named by its metadata: the file-name title an earlier fetch of the same page may have stored.
    });
    if (!row) return { ok: false, code: "web_not_allowed" };
    const pdf = hasGapMarks(row.contentType);
    // On a code point (review #237 10차): never half a surrogate pair at the end of the excerpt.
    const cutText = cutAt(text, EXCERPT_CHARS);
    // A web PDF is shown without its marks' U+E000 and counted as its visible text; other pages as they are.
    const excerpt = pdf ? stripGapMarks(cutText) : cutText;
    // The page's representative picture (#307): a handle of the run — never its address. Its description is the
    // page's words: in the external-content block only.
    // Its candidates in priority order (worker.mjs `pageImages`): the first that passes the server's checks. The
    // model gets only its handle — no description (#307 replan RZ1: the page's words could spell the address).
    type PageImage = { url?: unknown; raw?: unknown };
    const list = pageCandidates(r.images) as PageImage[];
    // A page re-read in the run keeps the picture first adopted for it — even when it names none now (review r9).
    const pinned = pdf ? undefined : this.opts.pinnedPageImage?.(scope, row.finalUrl ?? row.url);
    let imageHandle: string | undefined = pinned || undefined;
    if (!pdf && pinned === undefined)
      for (const c of list) {
        if (!c || typeof c !== "object" || typeof c.url !== "string" || typeof c.raw !== "string") continue;
        imageHandle = this.opts.pageImage?.(scope, {
          url: c.url,
          // The address as the page wrote it: checked for secrets too (none: no candidate).
          rawUrl: c.raw,
          pageUrl: row.finalUrl ?? row.url,
          site: row.site,
          sourceId: row.id,
        });
        if (imageHandle) break;
      }
    return {
      ok: true,
      output: {
        sourceId: row.id,
        url: row.url,
        finalUrl: row.finalUrl,
        site: row.site,
        publishedAt: row.publishedAt,
        contentType: row.contentType,
        // Official / academic / other by the address (#234): primary sources first.
        sourceType: sourceTypeOf(row.finalUrl ?? row.url),
        characters: pdf ? visibleIndex(text, text.length) : text.length,
        excerptCharacters: excerpt.length,
        // This fetch's own truncation (a reused row may have been stored from a shorter answer — review #237 18차).
        truncated,
        // A PDF with pages that have no text (scans): they stand as "[읽지 못한 쪽]" in the text (#234).
        ...(unread ? { unreadPages: true } : {}),
        ...(imageHandle ? { imageHandle } : {}),
        // The title is the page's (or a PDF author's) words too: inside the external-content block, never a field
        // of its own (review #237 14차).
        content: frameExternal({
          source: row.finalUrl ?? row.url,
          content: `title: ${row.title}\n\n${excerpt}`,
        }),
      },
    };
  }

  /**
   * One picture's bytes (#307): the address checked again (`checkUrl`), then fetched hop by hop like a page
   * (`follow`: every redirect target checked and guarded before it is requested, `FETCH_MS` for all hops) through the
   * public-only proxy. The egress guard's refusal is `web_secret_blocked` here (the caller logs it and tells the
   * model `web_blocked`).
   */
  async fetchImage(raw: string, alive: () => boolean): Promise<FetchedImage> {
    const checked = checkUrl(raw);
    if (!checked.ok) return checked;
    let proxy;
    try {
      proxy = await this.fetchProxy.endpoint();
    } catch {
      return { ok: false, code: "web_unavailable" };
    }
    const r = await this.follow(checked.url, proxy, alive, "image");
    if (!r.ok) return { ok: false, code: code(r.code) };
    const finalUrl = typeof r.finalUrl === "string" ? linkOf(r.finalUrl) : undefined;
    const kind = r.kind === "png" || r.kind === "jpg" || r.kind === "webp" ? r.kind : undefined;
    if (!finalUrl || !kind || typeof r.image !== "string") return { ok: false, code: "web_failed" };
    return { ok: true, bytes: Buffer.from(r.image, "base64"), kind, finalUrl: finalUrl.toString() };
  }

  /**
   * A page (or a picture, #307) with its redirects followed here, one worker job per hop (#113): each hop's URL — the
   * first and every redirect target — gets the server's URL check and the egress guard before it is requested. At
   * most `MAX_REDIRECTS` redirects, all hops within `FETCH_MS`.
   */
  private async follow(
    first: URL,
    proxy: { url: string; port: number },
    alive: () => boolean = () => true,
    op: "fetch" | "image" = "fetch",
  ): Promise<WorkerOutput> {
    const deadline = Date.now() + FETCH_MS;
    let url = first;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const left = deadline - Date.now();
      if (left <= 0) return { ok: false, code: "web_timeout" };
      // Stopped meanwhile: no further hop is requested (a redirect to another host never goes out).
      if (!alive()) return { ok: false, code: "web_not_allowed" };
      const r = await this.worker({ op, url: url.toString(), redirect: "manual", timeoutMs: left }, proxy);
      if (!r.ok) return r;
      // A redirect (either field there) carries both its target as the site wrote it and the resolved one, neither
      // empty (#307 replan RZ3, review r4·r5): anything else stops here. Resolving can drop a part of it
      // (`a/<secret>/../b`) the guard would then never see.
      if (r.redirect === undefined && r.rawRedirect === undefined) return r;
      if (
        typeof r.redirect !== "string" ||
        !r.redirect ||
        typeof r.rawRedirect !== "string" ||
        !r.rawRedirect
      )
        return { ok: false, code: "web_failed" };
      if (carriesSecret([r.rawRedirect])) return { ok: false, code: "web_secret_blocked" };
      const next = checkUrl(r.redirect);
      if (!next.ok) return next;
      url = next.url;
    }
    return { ok: false, code: "web_too_many_redirects" };
  }

  async close(): Promise<void> {
    await this.fetchProxy.close();
  }
}
