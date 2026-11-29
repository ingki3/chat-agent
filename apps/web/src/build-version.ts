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
 * covered by asking `/api/health` (same origin, no redirect followed: an outer login page is not this server):
 * when a stream opens or reconnects, and when the tab is shown again. One request at a time, at most one per
 * `minIntervalMs`; a failure says nothing (a restart in progress is not a new version) and is ignored.
 */
let inFlight: Promise<void> | null = null;
let lastCheck = Number.NEGATIVE_INFINITY;
export const SSE_CHECK_INTERVAL_MS = 5_000;
export const VISIBLE_CHECK_INTERVAL_MS = 60_000;

export function checkBuildNow(minIntervalMs = SSE_CHECK_INTERVAL_MS, now = Date.now()): Promise<void> {
  if (inFlight) return inFlight;
  if (now - lastCheck < minIntervalMs) return Promise.resolve();
  lastCheck = now;
  inFlight = (async () => {
    try {
      const res = await fetch("/api/health", { redirect: "manual", credentials: "same-origin" });
      noteResponseBuild(res);
    } catch {
      // offline / restarting: no verdict
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** On an EventSource's `open` (also every reconnect). */
export const onStreamOpen = () => void checkBuildNow(SSE_CHECK_INTERVAL_MS);

/** The tab shown again: the release may have happened while it was hidden. Returns the cleanup. */
export function watchVisibleBuild(): () => void {
  const onChange = () => {
    if (document.visibilityState === "visible") void checkBuildNow(VISIBLE_CHECK_INTERVAL_MS);
  };
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** Tests only: a page build of their choosing, and the tab's state back to the start. */
export function resetBuildWatchForTests(page: string | undefined): void {
  pageBuildValue = page;
  stale = false;
  inFlight = null;
  lastCheck = Number.NEGATIVE_INFINITY;
  listeners.clear();
}
