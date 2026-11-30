import { KNOWN_PLACEHOLDER, knownMasks, knownSecrets, type KnownSecrets } from "../secrets/known.js";

/**
 * Known secrets out of a meeting's words across its piece boundaries (#273, PR #274 replan 2 after review r4).
 *
 * **The reference:** the meeting's words as Whisper gave them, all of them joined in speech order, masked by
 * `knownMasks` with `tail` (a cut-off value at the very end masked too). What is stored is always at least as masked
 * as that. No matching of its own — only `knownMasks`, always over one continuous text.
 *
 * **Hold-back tail:** the last `HOLD` characters of a meeting's words are not stored yet; they stay in this process's
 * memory as Whisper gave them (`Held`). Each new unit is joined to them and masked as one text; everything but the
 * new last `HOLD` characters is stored — each part in the segment (and row) it belongs to, only ever appended — with
 * the masks of that whole joined text, so a value that crosses the split is masked on both sides. The ranges already
 * known inside the held characters are kept with them (a value that began in stored text and runs into them). The
 * held characters are shown at once (`renderHeld`: masked at every read), stored when the meeting ends or stops, and
 * lost with a restart (확정 사항 4: at most `HOLD` characters). A value registered while recording: the held
 * characters are judged together with the stored words before them (`markHeld`) in the registration's own
 * synchronous step; the rescrub then fixes the stored words in speech order, the held words joined at the end.
 *
 * **Supported scope:** a value up to `HOLD` characters is masked wherever it falls across boundaries; a longer one
 * only when it lies inside one unit plus the held characters; a value Whisper wrote down differently is not found
 * (as for `audio_transcribe`). Exact strings, as `knownMasks` matches them.
 */
export const HOLD = 64;

/** A part of one segment's words: the segment `index` of piece `rowId`, as Whisper gave them. */
export type Part = { rowId: string; index: number; raw: string };
/** A masked range of a joined text; `marker`: the masked value begins here (the placeholder goes at its start). */
export type Range = { a: number; b: number; marker: boolean };
/** The held characters (in speech order) and the ranges known inside them (offsets in their joined text). */
export type Held = { parts: Part[]; masks: Range[] };

/** Overlapping ranges merged; of a merged range the earliest one decides its marker (a continuation keeps none). */
function merge(ranges: readonly Range[]): Range[] {
  const sorted = [...ranges].sort((x, y) => x.a - y.a || Number(x.marker) - Number(y.marker) || y.b - x.b);
  const out: Range[] = [];
  for (const r of sorted) {
    const last = out.at(-1);
    if (last && r.a <= last.b) last.b = Math.max(last.b, r.b);
    else out.push({ ...r });
  }
  return out;
}

/** `[from, to)` of `joined` masked: the placeholder where a range starts (inside this span), the rest left out. */
function render(joined: string, ranges: readonly Range[], from: number, to: number): string {
  let out = "";
  let at = from;
  for (const r of ranges) {
    if (r.b <= from || r.a >= to) continue;
    const start = Math.max(r.a, from);
    out += joined.slice(at, start) + (r.a >= from && r.marker ? KNOWN_PLACEHOLDER : "");
    at = Math.min(r.b, to);
  }
  return out + joined.slice(Math.max(at, from), to);
}

/** The ranges of `joined`: what `knownMasks` (with `tail`) finds now, and those already known. */
function rangesOf(joined: string, known: readonly Range[], registry: KnownSecrets): Range[] {
  return merge([
    ...knownMasks(joined, { tail: true, registry }).map(([a, b]) => ({ a, b, marker: true })),
    ...known,
  ]);
}

/** Masked words to append to one segment. */
export type Write = { rowId: string; index: number; text: string };

/**
 * A new unit's parts joined to the held characters and masked as one text: the masked text to append to each
 * segment now (in order) and the characters held back (`final`: none — the meeting ends or stops).
 */
export function maskStream(
  held: Held | undefined,
  fresh: readonly Part[],
  final: boolean,
  registry: KnownSecrets = knownSecrets,
): { writes: Write[]; held: Held } {
  const parts = [...(held?.parts ?? []), ...fresh];
  const joined = parts.map((p) => p.raw).join("");
  const ranges = rangesOf(joined, held?.masks ?? [], registry);
  const split = final ? joined.length : Math.max(0, joined.length - HOLD);
  const writes: Write[] = [];
  const kept: Part[] = [];
  let o = 0;
  for (const p of parts) {
    const end = o + p.raw.length;
    const upTo = Math.min(end, split);
    if (upTo > o) writes.push({ rowId: p.rowId, index: p.index, text: render(joined, ranges, o, upTo) });
    if (end > split) kept.push({ ...p, raw: joined.slice(Math.max(o, split), end) });
    o = end;
  }
  const masks = ranges
    .filter((r) => r.b > split)
    .map((r) => ({ a: Math.max(r.a, split) - split, b: r.b - split, marker: r.marker && r.a >= split }));
  return { writes, held: { parts: kept, masks } };
}

/** The held characters as they may be shown now (masked with every value known at this read). */
export function renderHeld(held: Held | undefined, registry: KnownSecrets = knownSecrets): Write[] {
  if (!held?.parts.length) return [];
  const joined = held.parts.map((p) => p.raw).join("");
  const ranges = rangesOf(joined, held.masks, registry);
  const out: Write[] = [];
  let o = 0;
  for (const p of held.parts) {
    out.push({ rowId: p.rowId, index: p.index, text: render(joined, ranges, o, o + p.raw.length) });
    o += p.raw.length;
  }
  return out;
}

/**
 * A value registered while recording: the held characters judged together with the stored words before them
 * (`before`, as stored), and every range found inside the held ones kept with them.
 */
export function markHeld(held: Held, before: string, registry: KnownSecrets = knownSecrets): Held {
  const raw = held.parts.map((p) => p.raw).join("");
  const found = knownMasks(before + raw, { tail: true, registry })
    .filter(([, b]) => b > before.length)
    .map(([a, b]) => ({
      a: Math.max(a, before.length) - before.length,
      b: b - before.length,
      marker: a >= before.length,
    }));
  return { parts: held.parts, masks: merge([...held.masks, ...found]) };
}
