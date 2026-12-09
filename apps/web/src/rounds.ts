import { createContext, useContext, useEffect, useReducer, useState } from "react";

/**
 * Confirmation rounds (#306 replan RX2): what a screen shows from a server read — an answer's finance chart or table,
 * an artifact's page — is shown only once a request **started in the current round** has succeeded. Every trigger
 * (mount, window focus, the tab shown again, back online, the conversation read again, scrolled back into view)
 * starts a new round with a fresh request; an answer of an earlier round — one still on its way when the trigger came
 * — never counts. No clock is compared: a success in the same millisecond counts, an old one never does.
 */
export type RoundState<T> = {
  /** The current round's own request succeeded: what it read may be shown. */
  confirmed: boolean;
  /** The current round's answer, or (while it runs) the last one that succeeded — for layout only, kept hidden. */
  data: T | undefined;
  /** The current round's request failed. */
  error: unknown;
  round: number;
};

export class Rounds<T> {
  private n = 0;
  private last: { n: number; ok: true; data: T } | { n: number; ok: false; error: unknown } | undefined;
  private kept: T | undefined;
  constructor(
    private fetch: () => Promise<T>,
    private readonly changed: () => void = () => {},
  ) {}

  /** The read of the next rounds (the screen hands in its current one). */
  use(fetch: () => Promise<T>): void {
    this.fetch = fetch;
  }

  /** A new round: its own fresh request; whatever an earlier one still brings is ignored. */
  next(): void {
    const n = ++this.n;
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
    this.changed();
  }

  state(): RoundState<T> {
    const cur = this.last?.n === this.n ? this.last : undefined;
    return {
      confirmed: cur?.ok === true,
      data: cur?.ok ? cur.data : this.kept,
      error: cur && !cur.ok ? cur.error : undefined,
      round: this.n,
    };
  }
}

/**
 * The page's own re-reads (#306 replan RX1): `tick` changes whenever the page **starts** reading its list again — the
 * conversation every 60 s and on focus, its messages (`ChatPage`); a shared view once a minute (`SharesPage`).
 * Charts and tables in it start a new round then, the same update contract as the answer's other parts. `hold`: such a
 * read is paused (offline) — nothing read before it is shown meanwhile.
 */
export const RecheckTick = createContext<{ tick: unknown; hold: boolean }>({ tick: 0, hold: false });

/** A counter that goes up each time `busy` turns on (a read starting). */
export function useStartCount(busy: boolean): number {
  const [n, setN] = useState(0);
  const [was, setWas] = useState(busy);
  if (busy !== was) {
    setWas(busy);
    if (busy) setN(n + 1);
  }
  return n;
}

/** Rounds of `fetch`, started by the screen's triggers; `el`: scrolled back into view starts one too. */
export function useRounds<T>(
  fetch: () => Promise<T>,
  opts: { enabled?: boolean; el?: React.RefObject<Element | null>; key?: unknown } = {},
): RoundState<T> & { next: () => void } {
  const on = opts.enabled ?? true;
  const [, render] = useReducer((x: number) => x + 1, 0);
  const [rounds] = useState(() => new Rounds<T>(fetch, render));
  useEffect(() => {
    rounds.use(fetch);
  });
  const { tick, hold } = useContext(RecheckTick);
  // Mount, a new key (another version), the page's re-read: a new round each.
  useEffect(() => {
    if (on) rounds.next();
  }, [on, rounds, tick, opts.key]);
  useEffect(() => {
    if (!on) return;
    const again = () => {
      if (document.visibilityState === "visible") rounds.next();
    };
    window.addEventListener("focus", again);
    window.addEventListener("online", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      window.removeEventListener("online", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [on, rounds]);
  const el = opts.el;
  useEffect(() => {
    const target = el?.current;
    if (!on || !target || typeof IntersectionObserver !== "function") return;
    let out = false;
    const io = new IntersectionObserver((es) => {
      const inView = es.some((e) => e.isIntersecting);
      if (!inView) out = true;
      else if (out) {
        out = false;
        rounds.next(); // back into view: checked again before it shows
      }
    });
    io.observe(target);
    return () => io.disconnect();
  }, [on, rounds, el]);
  const st = rounds.state();
  return { ...st, confirmed: st.confirmed && !hold, next: () => rounds.next() };
}
