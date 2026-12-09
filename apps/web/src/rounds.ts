import { createContext, useContext, useEffect, useReducer, useRef, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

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
  private last: { n: number; ok: true; data: T } | { n: number; ok: false; error: unknown } | undefined;
  private kept: T | undefined;
  /** The last confirmed content may stay on screen while the current round runs. */
  private showing = false;
  constructor(
    private fetch: () => Promise<T>,
    private readonly changed: () => void = () => {},
  ) {}

  /** The read of the next rounds (the screen hands in its current one). */
  use(fetch: () => Promise<T>): void {
    this.fetch = fetch;
  }

  /** A new round: its own fresh request; whatever an earlier one still brings is ignored. */
  next(kind: RoundKind = "resume"): void {
    const n = ++this.n;
    // A resume round hides until its own answer; a continuous one keeps what shows (never unhides a resume's wait).
    if (kind === "resume") this.showing = false;
    this.changed();
    let p: Promise<T>;
    try {
      p = this.fetch();
    } catch (error) {
      p = Promise.reject(error);
    }
    p.then(
      (data) => this.settle(n, { ok: true, data }),
      (error: unknown) => this.settle(n, { ok: false, error }),
    );
  }

  private settle(n: number, r: { ok: true; data: T } | { ok: false; error: unknown }) {
    if (n !== this.n) return; // an earlier round's answer
    this.last = { n, ...r };
    if (r.ok) this.kept = r.data;
    this.showing = r.ok;
    this.changed();
  }

  state(): RoundState<T> {
    const cur = this.last?.n === this.n ? this.last : undefined;
    return {
      confirmed: cur ? cur.ok : this.showing,
      data: cur?.ok ? cur.data : this.kept,
      error: cur && !cur.ok ? cur.error : undefined,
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
 * A counter that goes up at **every** read start of a query `match` picks (#306 review): each fetch the query cache
 * reports — also one that overlaps another query's read, and a read cancelled and started again.
 */
export function useReadStarts(match: (key: readonly unknown[]) => boolean): number {
  const qc = useQueryClient();
  const [n, setN] = useState(0);
  const matchRef = useRef(match);
  useEffect(() => {
    matchRef.current = match;
  });
  useEffect(
    () =>
      onReadStart(
        qc,
        (k) => matchRef.current(k),
        () => setN((x) => x + 1),
      ),
    [qc],
  );
  return n;
}

/** Calls `fn` at every read start of a query `match` picks; returns the unsubscribe. */
export function onReadStart(
  qc: QueryClient,
  match: (key: readonly unknown[]) => boolean,
  fn: () => void,
): () => void {
  return qc.getQueryCache().subscribe((e) => {
    if (e.type === "updated" && e.action.type === "fetch" && match(e.query.queryKey)) fn();
  });
}

/**
 * Bumps a frame's generation when what it shows changes as confirmed (#306 review: the version's content hash and its
 * title, compared here in memory — nothing of them goes into the frame's address). 0 until first confirmed: no frame
 * is made from an unconfirmed (cached) value.
 */
export function useGeneration(signature: string, confirmed: boolean): number {
  const [st, setSt] = useState<Generation>({ signature: "", generation: 0 });
  const next = nextGeneration(st, signature, confirmed);
  if (next !== st) setSt(next);
  return next.generation;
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
  fetch: () => Promise<T>,
  opts: { enabled?: boolean; el?: React.RefObject<Element | null>; key?: unknown } = {},
): RoundState<T> & { next: (kind?: RoundKind) => void } {
  const on = opts.enabled ?? true;
  const [, render] = useReducer((x: number) => x + 1, 0);
  const [rounds] = useState(() => new Rounds<T>(fetch, render));
  useEffect(() => {
    rounds.use(fetch);
  });
  const { tick, hold } = useContext(RecheckTick);
  // Mount, a new key (another version): a resume round. The page's re-read: a continuous one.
  useEffect(() => {
    if (on) rounds.next("resume");
  }, [on, rounds, opts.key]);
  const ticked = useRef(tick);
  useEffect(() => {
    if (ticked.current === tick) return;
    ticked.current = tick;
    if (on) rounds.next("continuous");
  }, [on, rounds, tick]);
  useEffect(() => {
    if (!on) return;
    // Away (a blur, the tab hidden) and back: a resume round; a focus or "visible" without having been away is only
    // a continuous one. Back online: resume.
    let away = false;
    const left = () => {
      away = true;
    };
    const back = () => {
      if (document.visibilityState !== "visible") {
        away = true;
        return;
      }
      rounds.next(away ? "resume" : "continuous");
      away = false;
    };
    const online = () => {
      away = false;
      rounds.next("resume");
    };
    window.addEventListener("blur", left);
    window.addEventListener("focus", back);
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("blur", left);
      window.removeEventListener("focus", back);
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", back);
    };
  }, [on, rounds]);
  const el = opts.el;
  useEffect(() => {
    const target = el?.current;
    if (!on || !target || typeof IntersectionObserver !== "function") return;
    let out = false;
    const io = new IntersectionObserver((es) => {
      // In time order: an out → in within one batch is a return into view too.
      const r = backIntoView(out, es);
      out = r.out;
      if (r.back) rounds.next("resume"); // back into view: checked again before it shows
    });
    io.observe(target);
    return () => io.disconnect();
  }, [on, rounds, el]);
  const st = rounds.state();
  return { ...st, confirmed: st.confirmed && !hold, next: (kind?: RoundKind) => rounds.next(kind) };
}
