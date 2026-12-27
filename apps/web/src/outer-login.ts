import { useEffect, useEffectEvent } from "react";

/**
 * The login in front of the app (Cloudflare Access) ran out while something typed is not sent or saved (#499): the page
 * is not loaded again by itself — it says so (`OuterLoginNotice`). Only the sign-in read again, asked after that, ends
 * it (`outerConfirmed`, App.tsx `AuthGate`).
 */
const holders = new Set<() => boolean>();
/** `holds`: whether a screen has, now, what loading the page again would lose. Returns its end. */
export function holdReload(holds: () => boolean): () => void {
  holders.add(holds);
  return () => void holders.delete(holds);
}
/** …while a box holds an edit (#570): let go once it is saved, taken back or gone. */
export function useHoldReload(typed: boolean): void {
  const now = useEffectEvent(() => typed);
  useEffect(() => holdReload(() => now()), []);
}

let expired = false;
/** Counted at every change of `expired`: what a request was asked in, so that a late answer is told apart. */
let era = 0;
const listeners = new Set<() => void>();
const set = (v: boolean) => {
  expired = v;
  era++;
  for (const fn of [...listeners]) fn();
};
export const isOuterExpired = () => expired;
export const outerEra = () => era;
export function subscribeOuter(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** A request asked in `since` finds that login over: whether the page is to be loaded again. */
export function outerExpired(since: number): boolean {
  // Asked before the login was last renewed — over again since then or not: it says nothing of now.
  if (since < (expired ? era - 1 : era)) return false;
  if (![...holders].some((holds) => holds())) return true;
  if (!expired) set(true);
  return false;
}
/** The sign-in was read, asked in `since`, and what it says is on the screen. */
export function outerConfirmed(since: number): void {
  if (expired && since === era) set(false);
}
