import crypto from "node:crypto";
import { KNOWN_PLACEHOLDER, knownMasks, knownSecrets, type KnownSecrets } from "../secrets/known.js";

/**
 * Known secrets out of a meeting's words across its piece boundaries (#273, PR #274 replan after review r3).
 *
 * The state a boundary needs is kept in the database, without any secret and without the words as Whisper gave
 * them: for each piece, its **open matches** — every registered value whose first `n` characters end that piece's
 * text — as `(secret id, n)`. The id is a keyed hash with a key made at process start (meaningless outside this
 * process; a restart stops every recording, so no piece continues across one). Storing a piece:
 *
 * 1. its text is checked from its start against the open matches of the piece before: a value whose remaining
 *    characters begin this text is masked here (no marker: it started before) and in the piece before (its last `n`
 *    characters, where they are still plain — the marker goes there);
 * 2. the whole text is masked as `scrubKnown` would, a cut-off value at its end included (`tail`);
 * 3. its own open matches are computed and stored.
 *
 * A row already stored only ever gains masks. A value registered later: the rescrub scrubs each meeting's stored
 * words in speech order (`scrubJoined` — the seams between pieces included) and refreshes the last piece's open
 * matches, so the next piece continues the mask.
 *
 * **Supported scope:** exact-string matches, as `knownMasks` (the matcher's own views — percent or escape decoding —
 * are not followed across a boundary); a value crosses at most one boundary (one piece is 30 s of speech); a value
 * Whisper wrote down differently is not found — as for `audio_transcribe`.
 */

export type OpenMatch = { s: string; n: number };

const KEY = crypto.randomBytes(32);
/** A registered value's id in this process (a keyed hash: no secret, no way back to it). */
export const secretId = (v: string) => crypto.createHmac("sha256", KEY).update(v).digest("hex").slice(0, 32);

/** At most this many open matches kept per piece (the longest first). */
const MAX_OPEN = 64;

/** Every registered value whose first `n` characters (1 ≤ n < its length) end `text`. */
export function openMatches(text: string, registry: KnownSecrets = knownSecrets): OpenMatch[] {
  const out: OpenMatch[] = [];
  if (!text) return out;
  for (const v of registry.exact()) {
    const id = secretId(v);
    for (const n of borders(v, text)) out.push({ s: id, n });
  }
  return out.sort((a, b) => b.n - a.n).slice(0, MAX_OPEN);
}

/**
 * Every `n` (1 ≤ n < |v|) with `text` ending in v's first n characters, in linear time: the prefix function of
 * `v`, a separator and the text's last |v|-1 characters, then its chain of borders.
 */
function borders(v: string, text: string): number[] {
  if (v.length < 2) return [];
  const sep = "\u0000";
  if (v.includes(sep)) {
    const out: number[] = [];
    for (let n = Math.min(v.length - 1, text.length); n >= 1; n--)
      if (text.endsWith(v.slice(0, n))) out.push(n);
    return out;
  }
  const s = v + sep + text.slice(-(v.length - 1));
  const pi = new Int32Array(s.length);
  for (let i = 1; i < s.length; i++) {
    let k = pi[i - 1]!;
    while (k > 0 && s.charCodeAt(i) !== s.charCodeAt(k)) k = pi[k - 1]!;
    if (s.charCodeAt(i) === s.charCodeAt(k)) k++;
    pi[i] = k;
  }
  const out: number[] = [];
  for (let n = pi[s.length - 1]!; n > 0; n = pi[n - 1]!) if (n < v.length) out.push(n);
  return out;
}

/** Open matches of two lists together (each `(id, n)` once). */
export function unionOpen(a: readonly OpenMatch[], b: readonly OpenMatch[]): OpenMatch[] {
  const seen = new Set<string>();
  const out: OpenMatch[] = [];
  for (const m of [...a, ...b]) {
    const k = `${m.s}:${m.n}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  return out.sort((x, y) => y.n - x.n).slice(0, MAX_OPEN);
}

/**
 * The open matches of the piece before that `text` continues: how many of its first characters finish the value
 * (`len`), and the value's beginning that ended the piece before (`prefix`, `n` characters — in memory only).
 */
export function continuations(
  text: string,
  open: readonly OpenMatch[],
  registry: KnownSecrets = knownSecrets,
): { len: number; n: number; prefix: string }[] {
  if (!open.length || !text) return [];
  const byId = new Map<string, string>();
  for (const v of registry.exact()) byId.set(secretId(v), v);
  const out: { len: number; n: number; prefix: string }[] = [];
  for (const m of open) {
    const v = byId.get(m.s);
    if (!v || m.n >= v.length) continue;
    const rest = v.slice(m.n);
    if (text.startsWith(rest)) out.push({ len: rest.length, n: m.n, prefix: v.slice(0, m.n) });
  }
  return out;
}

/** A masked range of a joined text; `marker`: the masked value begins here (the placeholder goes at its start). */
export type Range = { a: number; b: number; marker: boolean };

/** Texts read one after another, masked by ranges of their joined text (overlapping ranges merged). */
export function maskTexts(texts: readonly string[], ranges: readonly Range[]): string[] {
  if (!ranges.length) return [...texts];
  const sorted = [...ranges].sort((x, y) => x.a - y.a || y.b - x.b);
  const merged: Range[] = [];
  for (const r of sorted) {
    const last = merged.at(-1);
    if (last && r.a <= last.b) last.b = Math.max(last.b, r.b);
    else merged.push({ ...r });
  }
  const joined = texts.join("");
  const out: string[] = [];
  let o = 0;
  for (const t of texts) {
    const end = o + t.length;
    let piece = "";
    let at = o;
    for (const r of merged) {
      if (r.b <= o || r.a >= end) continue;
      const from = Math.max(r.a, o);
      piece += joined.slice(at, from) + (r.a >= o && r.marker ? KNOWN_PLACEHOLDER : "");
      at = Math.min(r.b, end);
    }
    out.push(piece + joined.slice(at, end));
    o = end;
  }
  return out;
}

/**
 * One unit's words stored (steps 1–3 above): the words masked, the piece before's stored words with the values that
 * ran into this unit masked at their end (only where still plain), and this unit's open matches.
 */
export function redactUnit(
  before: { texts: readonly string[]; open: readonly OpenMatch[] } | undefined,
  raw: readonly string[],
  registry: KnownSecrets = knownSecrets,
): { before: string[] | undefined; texts: string[]; open: OpenMatch[] } {
  const joined = raw.join("");
  const cont = before ? continuations(joined, before.open, registry) : [];
  const ranges: Range[] = knownMasks(joined, { tail: true, registry }).map(([a, b]) => ({
    a,
    b,
    marker: true,
  }));
  for (const c of cont) ranges.push({ a: 0, b: c.len, marker: false });
  let prev: string[] | undefined;
  if (before) {
    const j = before.texts.join("");
    const ends = cont
      .filter((c) => j.endsWith(c.prefix))
      .map((c) => ({ a: j.length - c.n, b: j.length, marker: true }));
    prev = maskTexts(before.texts, ends);
  }
  return { before: prev, texts: maskTexts(raw, ranges), open: openMatches(joined, registry) };
}
