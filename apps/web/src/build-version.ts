import { APP_BUILD_HEADER, buildIdFromSrc } from "@agentlee/shared";

/**
 * 새 버전 안내 (#262). A tab keeps running the build it was loaded with; after a release the server answers for the
 * new one. Every `/api` answer names the server's build (`X-App-Build`); this page compares it with its own entry
 * script. A different one turns the banner on for this tab, for good (until the user reloads) — never a reload of
 * its own (a draft or a reply being written would be lost).
 *
 * What one answer says about the build: `match`, `mismatch`, or `unknown` (no header — development, a proxy's own
 * answer — or a page without a built entry script). Error texts use the verdict of the failing answer itself, not
 * the tab's banner state (api.ts `errorText`).
 */
export type BuildVerdict = "match" | "mismatch" | "unknown";

export function judgeBuild(server: string | null | undefined, page: string | undefined): BuildVerdict {
  if (!server || !page) return "unknown";
  return server === page ? "match" : "mismatch";
}

/** This page's build: its entry module script's file name. Development (Vite's `/src/main.tsx`) has none. */
function readPageBuild(): string | undefined {
  if (import.meta.env.DEV || typeof document === "undefined") return undefined;
  for (const s of document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    const id = buildIdFromSrc(s.getAttribute("src"));
    if (id) return id;
  }
  return undefined;
}

let pageBuildValue: string | undefined | null = null;
const pageBuild = () => (pageBuildValue === null ? (pageBuildValue = readPageBuild()) : pageBuildValue);

let stale = false;
const listeners = new Set<() => void>();

/** Compares one answer's header with this page's build; a mismatch turns the banner on. Returns the verdict. */
export function noteServerBuild(header: string | null | undefined): BuildVerdict {
  const verdict = judgeBuild(header, pageBuild());
  if (verdict === "mismatch" && !stale) {
    stale = true;
    for (const fn of listeners) fn();
  }
  return verdict;
}

/** The answer's own verdict (headers of a `fetch` answer). An opaque redirect has none: `unknown`. */
export const noteResponseBuild = (res: Response): BuildVerdict =>
  noteServerBuild(res.headers.get(APP_BUILD_HEADER));

export const isStaleBuild = () => stale;
export function subscribeStaleBuild(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Answers the page cannot read the headers of — EventSource streams, images and videos the page shows — are
 * covered by asking `/api/health` (same origin, no redirect followed: an outer login page is not this server), on two
 * triggers, each with its minimum gap from the last check's start:
 * - `stream` — an EventSource opened or reconnected (5 s). Inside the gap it is put off to the gap's end, never
 *   dropped: a stream that reconnected to a new server right after a check still finds out.
 * - `visible` — the tab shown again (60 s). Inside the gap it is dropped (once a minute is enough).
 * One request at a time. A trigger arriving while one is under way is remembered; when it ends, exactly one
 * follow-up runs, by that trigger's own gap (a due `visible` runs at once and covers a `stream` too). A failure says
 * nothing (a restart in progress is not a new version). A page without a build of its own (development) has nothing
 * to compare, so it never asks.
 */
export type BuildCheckTrigger = "stream" | "visible";
export const SSE_CHECK_INTERVAL_MS = 5_000;
export const VISIBLE_CHECK_INTERVAL_MS = 60_000;
const GAP: Record<BuildCheckTrigger, number> = {
  stream: SSE_CHECK_INTERVAL_MS,
  visible: VISIBLE_CHECK_INTERVAL_MS,
};

let inFlight: Promise<void> | null = null;
let lastStart = Number.NEGATIVE_INFINITY;
let trailingTimer: ReturnType<typeof setTimeout> | null = null;
const pending = new Set<BuildCheckTrigger>();

export function checkBuildNow(trigger: BuildCheckTrigger, now = Date.now()): Promise<void> {
  if (pageBuild() === undefined) return Promise.resolve();
  if (inFlight) {
    pending.add(trigger);
    return inFlight;
  }
  const wait = lastStart + GAP[trigger] - now;
  if (wait > 0) {
    if (trigger === "stream" && !trailingTimer)
      trailingTimer = setTimeout(() => {
        trailingTimer = null;
        void checkBuildNow("stream");
      }, wait);
    return Promise.resolve();
  }
  if (trailingTimer) {
    clearTimeout(trailingTimer);
    trailingTimer = null;
  }
  lastStart = now;
  inFlight = (async () => {
    try {
      const res = await fetch("/api/health", { redirect: "manual", credentials: "same-origin" });
      noteResponseBuild(res);
    } catch {
      // offline / restarting: no verdict
    } finally {
      inFlight = null;
      const came = new Set(pending);
      pending.clear();
      if (came.has("visible") && Date.now() - lastStart >= GAP.visible) void checkBuildNow("visible");
      else if (came.has("stream")) void checkBuildNow("stream");
    }
  })();
  return inFlight;
}

/** On an EventSource's `open` (also every reconnect). */
export const onStreamOpen = () => void checkBuildNow("stream");

/** The tab shown again: the release may have happened while it was hidden. Returns the cleanup. */
export function watchVisibleBuild(): () => void {
  const onChange = () => {
    if (document.visibilityState === "visible") void checkBuildNow("visible");
  };
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** Tests only: a page build of their choosing, and the tab's state back to the start. */
export function resetBuildWatchForTests(page: string | undefined): void {
  pageBuildValue = page;
  stale = false;
  inFlight = null;
  lastStart = Number.NEGATIVE_INFINITY;
  if (trailingTimer) clearTimeout(trailingTimer);
  trailingTimer = null;
  pending.clear();
  listeners.clear();
}
