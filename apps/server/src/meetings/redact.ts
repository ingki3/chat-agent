import { KNOWN_PLACEHOLDER, knownMasks } from "../secrets/known.js";

/**
 * Known secrets out of a meeting's words, a unit at a time (#273, review r1 P1-1). Whisper's words of the unit
 * before are kept (in memory only) with the ranges already masked in them; the new unit is scrubbed joined to them,
 * so a secret said across a cut is found whole — and every range masked before stays masked (the joined scan may
 * not find a secret whose first half lies further back: what was masked then is never given back).
 *
 * A range is local to its text; `starts`: the masked value begins in this text (the marker goes there; a range
 * continuing from the text before leaves no marker), as `scrubJoined` does.
 */
export type Mask = { a: number; b: number; starts: boolean };
export type Masked = { raw: string; masks: Mask[] };

export function render(m: Masked): string {
  let out = "";
  let at = 0;
  for (const r of m.masks) {
    out += m.raw.slice(at, r.a) + (r.starts ? KNOWN_PLACEHOLDER : "");
    at = r.b;
  }
  return out + m.raw.slice(at);
}

/**
 * The texts scrubbed joined: their earlier masks kept, the masks the joined text needs now added — with a cut-off
 * secret at the very end masked too (`tail`, the default: a unit's last words may be the first half of a secret).
 */
export function redactJoined(items: readonly Masked[], o: { tail?: boolean } = {}): Masked[] {
  const joined = items.map((i) => i.raw).join("");
  const ranges: [number, number][] = [];
  let off = 0;
  for (const it of items) {
    // A continued range starts half a character before its text: merged with the one it continues, never a marker.
    for (const r of it.masks) ranges.push([r.starts ? off + r.a : off - 0.5, off + r.b]);
    off += it.raw.length;
  }
  for (const [a, b] of knownMasks(joined, { tail: o.tail ?? true })) ranges.push([a, b]);
  ranges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const out: Masked[] = [];
  off = 0;
  for (const it of items) {
    const end = off + it.raw.length;
    const masks: Mask[] = [];
    for (const [a, b] of merged) {
      if (b <= off || a >= end) continue;
      const la = Math.max(Math.ceil(a), off) - off;
      const lb = Math.min(b, end) - off;
      if (lb > la || a >= off) masks.push({ a: la, b: Math.max(la, lb), starts: a >= off });
    }
    out.push({ raw: it.raw, masks });
    off = end;
  }
  return out;
}
