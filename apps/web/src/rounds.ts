import { createContext, useContext, useEffect, useReducer, useRef, useState } from "react";
import { isCancelledError, type QueryClient } from "@tanstack/react-query";

/**
 * Confirmation rounds (#306 replan RX2): what a screen shows from a server read — an answer's finance chart or table,
 * an artifact's page or card — comes from a request **started in a round** that succeeded. Every trigger starts a new
 * round with a fresh request; an answer of an earlier round — one still on its way when the trigger came — never
 * counts. No clock is compared: a success in the same millisecond counts, an old one never does.
 *
 * Two kinds of round (stale-while-revalidate for continuous viewing):
 * - `resume` — the first read, another version, the window focused after a blur, the tab shown after being hidden,
 *   back online, scrolled back into view: the user may not have been looking, so nothing read before shows until this
 *   round's own request succeeded.
 * - `continuous` — the page's periodic and list re-reads (every 60 s, as answers arrive, a live share's 5 s reads):
 *   the user has been looking all along, so the last confirmed content stays on screen until the answer arrives —
 *   then replaced (a new hash or title) or turned into the notice (refused).
 * A resume round always wins: a continuous round started while one runs never shows anything early.
 */
export type RoundKind = "resume" | "continuous";

/**
 * What a round's read is told: its number, whether it is still the current round of a screen still there, and a
 * signal aborted the moment it no longer is (replaced, or the screen gone) — a wait on it is released then, without
 * touching the request itself (another screen may be reading the same query).
 */
export type RoundRead = { n: number; current: () => boolean; signal: AbortSignal };

export type RoundState<T> = {
  /** What `data` holds may be shown: this round's own answer, or (a continuous round on its way) the last one. */
  confirmed: boolean;
  /** The current round's answer, or (while it runs) the last one that succeeded. */
  data: T | undefined;
  /** The current round's request failed. */
  error: unknown;
  round: number;
};

export class Rounds<T> {
  private n = 0;
  private last:
    | { n: number; key: unknown; ok: true; data: T }
    | { n: number; key: unknown; ok: false; error: unknown }
    | undefined;
  private kept: T | undefined;
  /** What the last confirmed content was read for (an artifact and version): it shows only for that. */
  private keptKey: unknown;
  /** The last confirmed content may stay on screen while the current round runs. */
  private showing = false;
  /** The current round's request is on its way. */
  private inflight = false;
  /** A continuous round was asked for while one ran: started right after it settles. */
  private followUp = false;
  private key: unknown;
  /** The screen is gone: no read waits for anything any more, nothing settles, nothing new starts. */
  private disposed = false;
  /** The lifetime the screen's effects run in (a new one each setup — React's StrictMode sets them up twice). */
  private life = 0;
  /** The current round's own abort: released when it is replaced or the screen goes. */
  private abort: AbortController | undefined;
  /** The kind of the current round. */
  private kind: RoundKind = "resume";
  constructor(
    private fetch: (round: RoundRead) => Promise<T>,
    private readonly changed: () => void = () => {},
  ) {}

  /** A new lifetime (the screen's effects set up): answers of an older lifetime stay invalid. */
  open(): void {
    this.life++;
    this.disposed = false;
  }

  /** The screen is gone (or its effects cleaned up): the current round's wait is released, no follow-up starts. */
  dispose(): void {
    this.disposed = true;
    this.followUp = false;
    this.inflight = false;
    this.abort?.abort("round over"); // a plain reason: nothing of the round in it
    this.abort = undefined;
  }

  /** The read of the next rounds (the screen hands in its current one). */
  use(fetch: (round: RoundRead) => Promise<T>): void {
    this.fetch = fetch;
  }

  /**
   * A new round: its own fresh request. A resume round (or another `key`) invalidates whatever an earlier one still
   * brings; a continuous round asked for while another runs is coalesced — that one's answer is applied, then one
   * more continuous request follows (a slow answer is never thrown away by the next list read).
   */
  next(kind: RoundKind = "resume", key: unknown = this.key): void {
    if (this.disposed) return;
    if (key !== this.key) kind = "resume";
    if (kind === "continuous" && this.inflight) {
      this.followUp = true;
      return;
    }
    this.start(kind, key);
  }

  private start(kind: RoundKind, key: unknown): void {
    const n = ++this.n;
    const life = this.life;
    this.key = key;
    this.kind = kind;
    this.inflight = true;
    // The round before is replaced: its wait (if any) is released.
    this.abort?.abort("round over"); // a plain reason: nothing of the round in it
    const abort = new AbortController();
    this.abort = abort;
    // A resume round hides until its own answer; a continuous one keeps what shows (never unhides a resume's wait).
    if (kind === "resume") this.showing = false;
    this.changed();
    let p: Promise<T>;
    try {
      p = this.fetch({
        n,
        current: () => !this.disposed && life === this.life && n === this.n,
        signal: abort.signal,
      });
    } catch (error) {
      p = Promise.reject(error);
    }
    p.then(
      (data) => this.settle(n, life, { ok: true, data }),
      (error: unknown) => this.settle(n, life, { ok: false, error }),
    );
  }

  private settle(n: number, life: number, r: { ok: true; data: T } | { ok: false; error: unknown }) {
    // Superseded (a resume round, another key), or of a lifetime that is over: never settles, never starts a read.
    if (this.disposed || life !== this.life || n !== this.n) return;
    this.last = { n, key: this.key, ...r };
    if (r.ok) {
      this.kept = r.data;
      this.keptKey = this.key;
    }
    this.showing = r.ok;
    this.inflight = false;
    this.changed();
    if (this.followUp) {
      this.followUp = false;
      this.start("continuous", this.key);
    }
  }

  /**
   * The state for `key` (what the screen shows now): nothing read for another key is ever confirmed for it. While a
   * continuous round of the same key runs, the last answer stands — its content, or its refusal (the notice stays
   * until a later read succeeds); while a resume round runs, it is being checked.
   */
  state(key: unknown = this.key): RoundState<T> {
    const cur = this.last?.n === this.n ? this.last : undefined;
    const sameKey = key === this.key;
    // The answer standing now: the current round's, or — a continuous round on its way — the last one of this key.
    const standing = cur ?? (this.kind === "continuous" && this.last?.key === key ? this.last : undefined);
    const confirmed = standing ? standing.ok : this.showing;
    return {
      confirmed: confirmed && sameKey && this.keptKey === key,
      data: standing?.ok ? standing.data : this.kept,
      error: standing && !standing.ok && sameKey && standing.key === key ? standing.error : undefined,
      round: this.n,
    };
  }
}

/**
 * The page's own re-reads (#306 replan RX1): `tick` changes whenever the page **starts** reading its list again — the
 * conversation every 60 s and on focus, its messages (`ChatPage`); a shared view at each of its reads and once a minute
 * (`SharesPage`).
 * Charts and tables in it start a new round then, the same update contract as the answer's other parts. `hold`: such a
 * read is paused (offline) — nothing read before it is shown meanwhile.
 */
export const RecheckTick = createContext<{ tick: unknown; hold: boolean }>({ tick: 0, hold: false });

/**
 * The page's read starts (#306 review): `count` goes up at every actual request its list reads make — each query
 * function calls `bump` as it starts — including React Query's automatic retries (each attempt runs the function
 * again), overlapping reads, and a read cancelled and started again.
 */
export function useReadStarts(): { count: number; bump: () => void } {
  const [count, setCount] = useState(0);
  const [bump] = useState(() => () => setCount((x) => x + 1));
  return { count, bump };
}

/** `fn`, calling `onStart` each time it runs (every request attempt of a query function, retries included). */
export const countingFetch =
  <A extends unknown[], R>(fn: (...a: A) => R, onStart: () => void) =>
  (...a: A): R => {
    onStart();
    return fn(...a);
  };

/**
 * Bumps a frame's generation when what it shows changes as confirmed (#306 review: the version's content hash and its
 * title, compared here in memory — nothing of them goes into the frame's address). 0 while the signature shown is not
 * the confirmed one (before the first confirmation, another version waiting for its check): no frame is made from an
 * unconfirmed (cached) value, and none that the confirmation would replace right away.
 */
export function useGeneration(signature: string, confirmed: boolean): number {
  const [st, setSt] = useState<Generation>({ signature: "", generation: 0 });
  const next = nextGeneration(st, signature, confirmed);
  if (next !== st) setSt(next);
  return next.signature === signature ? next.generation : 0;
}

export type Generation = { signature: string; generation: number };
/** The generation after a render: a new one only for a confirmed signature that differs from the last one. */
export const nextGeneration = (st: Generation, signature: string, confirmed: boolean): Generation =>
  confirmed && signature !== st.signature ? { signature, generation: st.generation + 1 } : st;

/**
 * Viewport entries of one observer callback, in time order (#306 review): whether the element came back into view
 * (an out → in, also both within one batch), and whether it is out now.
 */
export function backIntoView(
  wasOut: boolean,
  entries: readonly { time: number; isIntersecting: boolean }[],
): { out: boolean; back: boolean } {
  let out = wasOut;
  let back = false;
  for (const e of [...entries].sort((a, b) => a.time - b.time)) {
    if (!e.isIntersecting) out = true;
    else if (out) {
      out = false;
      back = true;
    }
  }
  return { out, back };
}

/** Rounds of `fetch`, started by the screen's triggers; `el`: scrolled back into view starts one too. */
export function useRounds<T>(
  fetch: (round: RoundRead) => Promise<T>,
  opts: { enabled?: boolean; el?: React.RefObject<Element | null>; key?: unknown } = {},
): RoundState<T> & { next: (kind?: RoundKind) => void } {
  const on = opts.enabled ?? true;
  const key = opts.key;
  const [, render] = useReducer((x: number) => x + 1, 0);
  const [rounds] = useState(() => new Rounds<T>(fetch, render));
  useEffect(() => {
    rounds.use(fetch);
  });
  // Each setup of the screen's effects is a lifetime of its own (StrictMode runs setup, cleanup, setup).
  useEffect(() => {
    rounds.open();
    return () => rounds.dispose();
  }, [rounds]);
  const { tick, hold } = useContext(RecheckTick);
  // Mount, a new key (another artifact or version): a resume round — and until it is in, nothing read for the key
  // before shows, from the very first render with the new key (`state(key)` compares it).
  useEffect(() => {
    if (on) rounds.next("resume", key);
  }, [on, rounds, key]);
  // The page's re-read: a continuous round.
  const ticked = useRef(tick);
  useEffect(() => {
    if (ticked.current === tick) return;
    ticked.current = tick;
    if (on) rounds.next("continuous", key);
  }, [on, rounds, tick, key]);
  useEffect(() => {
    if (!on) return;
    // Away and back is a resume round — the tab hidden then shown, the window blurred then focused — tracked apart,
    // and from mount (a tab opened in the background, a window without focus). A focus or "visible" without having
    // been away is only a continuous one. Back online is a resume round and never uses up a pending return.
    let hidden = document.visibilityState !== "visible";
    let blurred = typeof document.hasFocus === "function" && !document.hasFocus();
    const blur = () => {
      blurred = true;
    };
    const focus = () => {
      if (document.visibilityState !== "visible") return;
      rounds.next(blurred || hidden ? "resume" : "continuous", key);
      blurred = false;
    };
    const visibility = () => {
      if (document.visibilityState !== "visible") {
        hidden = true;
        return;
      }
      rounds.next(hidden ? "resume" : "continuous", key);
      hidden = false;
    };
    const online = () => rounds.next("resume", key);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [on, rounds, key]);
  const el = opts.el;
  useEffect(() => {
    const target = el?.current;
    if (!on || !target || typeof IntersectionObserver !== "function") return;
    let out = false;
    const io = new IntersectionObserver((es) => {
      // In time order: an out → in within one batch is a return into view too.
      const r = backIntoView(out, es);
      out = r.out;
      if (r.back) rounds.next("resume", key); // back into view: checked again before it shows
    });
    io.observe(target);
    return () => io.disconnect();
  }, [on, rounds, el, key]);
  const st = rounds.state(key);
  return { ...st, confirmed: st.confirmed && !hold, next: (kind?: RoundKind) => rounds.next(kind, key) };
}

/**
 * A round's read of a cached query (#306 review: the artifact page's detail). `join`: the round may take the read the
 * screen itself started as it mounted (one read on a cold cache, not two) — only when no read was on its way before
 * the screen mounted, which could carry what was true before a rescrub. Otherwise the read on its way is cancelled (that
 * query only, `exact`) and a fresh one sent. A read cancelled meanwhile by another refetch of the same query (a run's
 * new version, a share's reset — started in this round too) is replaced by that refetch: the round waits for it, as
 * many times as that happens, while it is still the current round of a screen still there (`current`). Each wait is
 * on the replacing request itself — never a loop of its own.
 */
export async function readFresh<T>(
  qc: QueryClient,
  queryKey: readonly unknown[],
  queryFn: () => Promise<T>,
  join: boolean,
  current: () => boolean = () => true,
  signal?: AbortSignal,
): Promise<T> {
  if (!join) await qc.cancelQueries({ queryKey, exact: true });
  for (;;) {
    if (signal?.aborted || !current()) throw roundOver();
    // A read on its way (the screen's own mount read, or one that replaced ours) is joined through its own promise —
    // one per read, however many rounds wait on it; otherwise a fresh read.
    const query = qc.getQueryCache().find({ queryKey, exact: true });
    const onItsWay =
      query && query.state.fetchStatus !== "idle" ? (query.promise as Promise<T> | undefined) : undefined;
    try {
      return await released(
        onItsWay ?? qc.fetchQuery({ queryKey, queryFn, staleTime: 0, retry: false }),
        signal,
      );
    } catch (e) {
      if (!isCancelledError(e) || !current()) throw e;
    }
  }
}

const roundOver = () => new DOMException("round over", "AbortError");

type Waiter = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
/**
 * The rounds waiting on one read's promise (#306 review): a single completion callback per promise, however many
 * rounds wait — a round whose screen closes (or is replaced) leaves the set at once, so a read paused offline never
 * holds closed screens until the connection is back.
 */
const waiting = new WeakMap<Promise<unknown>, Set<Waiter>>();

/** How many rounds wait on `p` now (tests). */
export const waitersOn = (p: Promise<unknown> | undefined): number => (p ? (waiting.get(p)?.size ?? 0) : 0);

/**
 * The one completion callback of `p` (#306 review): it holds only `p`'s waiter set — never a round's signal or the
 * round itself — so a read paused offline keeps no closed screen alive.
 */
function settleWaiters(p: Promise<unknown>, all: Set<Waiter>): void {
  p.then(
    (v) => {
      const ws = [...all];
      all.clear();
      for (const w of ws) w.resolve(v);
    },
    (e: unknown) => {
      const ws = [...all];
      all.clear();
      for (const w of ws) w.reject(e);
    },
  );
}

/** `p`, or a rejection as soon as `signal` aborts (the wait is released; `p` itself goes on for whoever else waits). */
function released<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(roundOver());
  let all = waiting.get(p);
  if (!all) {
    all = new Set<Waiter>();
    waiting.set(p, all);
    settleWaiters(p, all);
  }
  const set = all;
  return new Promise<T>((resolve, reject) => {
    const off = () => {
      set.delete(w);
      reject(roundOver());
    };
    const w: Waiter = {
      resolve: (v) => {
        signal.removeEventListener("abort", off);
        resolve(v as T);
      },
      reject: (e) => {
        signal.removeEventListener("abort", off);
        reject(e);
      },
    };
    set.add(w);
    signal.addEventListener("abort", off, { once: true });
  });
}
