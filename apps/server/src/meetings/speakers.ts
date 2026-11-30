/**
 * Live speaker numbers of a meeting (#273): after each piece the last 180 s are labelled again (Nemotron numbers its
 * speakers per window, from 0), and the window's numbers are matched to the meeting's own (global) numbers through
 * the stretch it shares with what was labelled before — the stage ① prototype, which matched the final pass on the
 * synthetic meeting. Only the new stretch (after what was labelled) is written; earlier labels never change here.
 * Times are milliseconds on the meeting's timeline; matching works on 100 ms frames.
 */
export type Turn = { speaker: number; start: number; end: number };
export type SpeakerState = {
  /** The next global number. */
  next: number;
  /** Labelled up to here. */
  until: number;
  /** Tried up to here (a window that failed is tried, not labelled). */
  tried?: number;
  /** Global turns, recent ones only (`keepMs`). */
  turns: Turn[];
};

export const FRAME_MS = 100;
/** A window number is matched to a global one only on at least this much shared speech. */
const MIN_SHARED_FRAMES = 10;

export const emptySpeakers = (): SpeakerState => ({ next: 0, until: 0, turns: [] });

function frames(turns: readonly Turn[], from: number, to: number): Int32Array {
  const n = Math.max(0, Math.ceil((to - from) / FRAME_MS));
  const a = new Int32Array(n).fill(-1);
  for (const t of turns) {
    const s = Math.max(0, Math.round((t.start - from) / FRAME_MS));
    const e = Math.min(n, Math.round((t.end - from) / FRAME_MS));
    for (let i = s; i < e; i++) a[i] = t.speaker;
  }
  return a;
}

/**
 * Adds one window's turns (`window`: absolute times, the window's own numbers) labelled `[from, to]` to the state.
 * `keepMs`: how much history the state keeps (enough for the next window's overlap).
 */
export function stitchWindow(
  state: SpeakerState,
  window: readonly Turn[],
  from: number,
  to: number,
  keepMs = 600_000,
): SpeakerState {
  const lo = Math.max(from, 0);
  const shared = Math.min(state.until, to);
  const map = new Map<number, number>();
  if (shared > lo) {
    const local = frames(window, lo, shared);
    const global = frames(state.turns, lo, shared);
    const counts = new Map<string, number>();
    for (let i = 0; i < local.length; i++) {
      const l = local[i]!;
      const g = global[i]!;
      if (l < 0 || g < 0) continue;
      const k = `${l}:${g}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    // Greedy one-to-one: the pair sharing the most speech first.
    const pairs = [...counts]
      .map(([k, n]) => ({ l: Number(k.split(":")[0]), g: Number(k.split(":")[1]), n }))
      .sort((a, b) => b.n - a.n || a.l - b.l || a.g - b.g);
    const usedG = new Set<number>();
    for (const p of pairs) {
      if (p.n < MIN_SHARED_FRAMES) break;
      if (map.has(p.l) || usedG.has(p.g)) continue;
      map.set(p.l, p.g);
      usedG.add(p.g);
    }
  }
  const start = Math.max(state.until, lo);
  let next = state.next;
  const added: Turn[] = [];
  for (const t of [...window].sort((a, b) => a.start - b.start || a.speaker - b.speaker)) {
    const s = Math.max(t.start, start);
    const e = Math.min(t.end, to);
    if (e <= s) continue;
    let g = map.get(t.speaker);
    if (g === undefined) {
      g = next++;
      map.set(t.speaker, g);
    }
    added.push({ speaker: g, start: Math.round(s), end: Math.round(e) });
  }
  const until = Math.max(state.until, to);
  return {
    next,
    until,
    turns: [...state.turns, ...added].filter((t) => t.end > until - keepMs),
  };
}

/** The speaker who talks most of `[start, end]`, or null when nobody is labelled there. */
export function speakerOf(turns: readonly Turn[], start: number, end: number): number | null {
  const by = new Map<number, number>();
  for (const t of turns) {
    const o = Math.min(end, t.end) - Math.max(start, t.start);
    if (o > 0) by.set(t.speaker, (by.get(t.speaker) ?? 0) + o);
  }
  let best: number | null = null;
  let most = 0;
  for (const [s, n] of by)
    if (n > most || (n === most && best !== null && s < best)) {
      best = s;
      most = n;
    }
  return best;
}
