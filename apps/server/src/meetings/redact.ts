import {
  B64_EDGE,
  KNOWN_PLACEHOLDER,
  knownMasks,
  knownSafeEnd,
  knownSecrets,
  type KnownSecrets,
} from "../secrets/known.js";

/**
 * Known secrets out of a meeting's words across its piece boundaries (#273, PR #274 replan 2, locked after review r5).
 *
 * **The reference (locked):**
 * 1. A value registered before it was said: the meeting's words as Whisper gave them, all joined in speech order,
 *    masked by `knownMasks` with `tail`. Every window here (the held words and a new unit) is masked with
 *    `knownMasks` with `all` — the union of every occurrence, overlapping ones too — so the windows together are
 *    never less masked than the whole text: an occurrence of up to `HOLD` units lies whole inside the first window
 *    it is complete in, where it is found whatever else is found around it.
 * 2. A value registered while or after the meeting was said: the stored words (masked text — what an earlier mask
 *    hides cannot be seen under) and the held words, as the app's rescrub of every other table does. One function
 *    decides it (`maskMeeting`, replan 3): ALL the meeting's stored words in speech order and its held words joined,
 *    `knownMasks` with `all` and `tail` once, the union applied to both — decided first, substituted after. It runs
 *    (a) when a value is registered, synchronously (the database written at once), (b) in the background rescrub,
 *    and (c) on every read of the transcript (if a write failed or is late, nothing shows plain).
 *
 * **Hold-back tail:** the last `HOLD` UTF-16 code units of a meeting's words (never splitting a surrogate pair) are
 * not stored yet; they stay in this process's memory as Whisper gave them (`Held`). Each new unit is joined to them
 * and masked as one text; everything but the new held units is appended to the segments it belongs to (stored text
 * is only ever appended to, or masked further). The ranges known inside the held words are kept with them. The held
 * words are shown at once (`renderHeld`, masked at every read), stored when the meeting ends or stops, lost with a
 * restart (확정 사항 4: at most `HOLD` units). Memory changes only after the database step committed.
 *
 * **Supported scope:** a value of up to 64 code points (`HOLD` = 128 code units) is masked wherever it falls across
 * boundaries; a longer one only when it lies inside one unit and the held words; a value Whisper wrote down
 * differently is not found (as for `audio_transcribe`); a value registered later cannot be found under text another
 * value already masks (as the rescrub of every table). Exact strings, as `knownMasks` matches them.
 */
export const HOLD = 128;

/**
 * Where to split `text` to keep at most its last `HOLD` code units — never inside a surrogate pair: then the whole
 * pair is stored and one unit fewer held (review r6), so a restart never loses more than `HOLD` units.
 */
export function holdSplit(text: string): number {
  let at = Math.max(0, text.length - HOLD);
  if (at > 0 && at < text.length) {
    const c = text.charCodeAt(at);
    if (c >= 0xdc00 && c <= 0xdfff) at++;
  }
  return at;
}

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

/**
 * Consecutive spans `[from, to)` of `joined` (in order, not overlapping) masked by `ranges` (sorted, merged): the
 * placeholder where a range starts inside a span, the rest left out. One walk with a moving index over the ranges —
 * a range is looked at only by the spans it touches (linear in spans + ranges, review r7), never every range for
 * every span.
 */
function renderSpans(joined: string, ranges: readonly Range[], spans: readonly [number, number][]): string[] {
  const out: string[] = [];
  let j = 0;
  for (const [from, to] of spans) {
    while (j < ranges.length && ranges[j]!.b <= from) j++;
    let text = "";
    let at = from;
    for (let k = j; k < ranges.length && ranges[k]!.a < to; k++) {
      const r = ranges[k]!;
      const start = Math.max(r.a, from);
      text += joined.slice(at, start) + (r.a >= from && r.marker ? KNOWN_PLACEHOLDER : "");
      at = Math.min(r.b, to);
    }
    out.push(text + joined.slice(Math.max(at, from), to));
  }
  return out;
}

/** The ranges of `joined`: what `knownMasks` (with `tail`) finds now, and those already known. */
function rangesOf(joined: string, known: readonly Range[], registry: KnownSecrets): Range[] {
  return merge([
    ...knownMasks(joined, { tail: true, all: true, registry }).map(([a, b]) => ({ a, b, marker: true })),
    ...known,
  ]);
}

/**
 * #465: whether words may go in before each of `at` (indexes into a new unit's `texts`; its length: after them all)
 * without parting a value from itself: the held words and the unit, as they are without them, hold no known range
 * across that place, and nothing before it may still become a value with what comes next (`knownSafeEnd` — a first
 * letter is enough). What cannot be told is no.
 */
export function mayInsert(
  held: Held | undefined,
  texts: readonly string[],
  at: readonly number[],
  registry: KnownSecrets = knownSecrets,
): boolean {
  const joined = [...(held?.parts ?? []).map((p) => p.raw), ...texts].join("");
  const ranges = rangesOf(joined, held?.masks ?? [], registry);
  const safe = knownSafeEnd(joined, registry);
  return at.every((i) => {
    const p = joined.length - texts.slice(i).join("").length;
    return p <= safe && !ranges.some((r) => r.a < p && p < r.b);
  });
}

/** What every coded form `secrets/known.ts` reads begins with. What people say ("30%입니다", "2%p") is none. */
const CODED = /\\|%[0-9A-Fa-f]/;

/**
 * #653: whether `words` may go in before `texts[i]`: not when they may bear on how this unit or the next is masked —
 * the unit is then stored as it is today. What cannot be told is no:
 * - none of the held words, the unit's own and `words` is coded text (`CODED`), nor is any made where two of them meet;
 * - where they go in (without them, and with them) and where they end, the known ranges and what comes next
 *   (`knownSafeEnd`, `B64_EDGE`) stay clear of that place;
 * - the ranges known in the words there today are the same with them: none less, none more.
 */
export function mayAdd(
  held: Held | undefined,
  texts: readonly string[],
  i: number,
  words: readonly string[],
  registry: KnownSecrets = knownSecrets,
): boolean {
  const before = [...(held?.parts ?? []).map((p) => p.raw), ...texts.slice(0, i)].join("");
  const upTo = before + words.join("");
  const after = texts.slice(i).join("");
  if (CODED.test(before + after) || CODED.test(upTo + after)) return false;
  const was = rangesOf(before + after, held?.masks ?? [], registry);
  const now = rangesOf(upTo + after, held?.masks ?? [], registry);
  const apart = (text: string, ranges: readonly Range[], p: number) => {
    const safe = knownSafeEnd(text, registry);
    const beside = !!registry.matcher() && B64_EDGE.test(text[p - 1] ?? "") && safe - p < 3;
    return p <= safe && !beside && !ranges.some((r) => r.a < p && p <= r.b);
  };
  const more = upTo.length - before.length;
  const today = now
    .filter((r) => r.a < before.length || r.a >= upTo.length)
    .map((r) => (r.a < before.length ? r : { ...r, a: r.a - more, b: r.b - more }));
  return (
    apart(before + after, was, before.length) &&
    apart(upTo + after, now, before.length) &&
    apart(upTo + after, now, upTo.length) &&
    was.length === today.length &&
    was.every((r, k) => r.a === today[k]!.a && r.b === today[k]!.b && r.marker === today[k]!.marker)
  );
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
  const split = final ? joined.length : holdSplit(joined);
  const stored: { p: Part; span: [number, number] }[] = [];
  const kept: Part[] = [];
  let o = 0;
  for (const p of parts) {
    const end = o + p.raw.length;
    const upTo = Math.min(end, split);
    if (upTo > o) stored.push({ p, span: [o, upTo] });
    if (end > split) kept.push({ ...p, raw: joined.slice(Math.max(o, split), end) });
    o = end;
  }
  const texts = renderSpans(
    joined,
    ranges,
    stored.map((x) => x.span),
  );
  const writes: Write[] = stored.map((x, i) => ({ rowId: x.p.rowId, index: x.p.index, text: texts[i]! }));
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
  let o = 0;
  const spans = held.parts.map((p): [number, number] => [o, (o += p.raw.length)]);
  const texts = renderSpans(joined, ranges, spans);
  return held.parts.map((p, i) => ({ rowId: p.rowId, index: p.index, text: texts[i]! }));
}

/** Texts read one after another, masked by ranges of their joined text (the placeholder where a range starts). */
export function maskTexts(texts: readonly string[], ranges: readonly Range[]): string[] {
  const joined = texts.join("");
  let o = 0;
  const spans = texts.map((t): [number, number] => [o, (o += t.length)]);
  return renderSpans(joined, merge(ranges), spans);
}

/**
 * Reference 2 (replan 3): a meeting's stored words (`stored`, every segment in speech order, as stored) and its held
 * words joined, `knownMasks` with `all` and `tail` once; the union — with the masks already known in the held words —
 * applied to both: the stored texts masked further (never given back) and the held words with every range inside
 * them. Decided over the whole text first, substituted after.
 */
export function maskMeeting(
  stored: readonly string[],
  held: Held | undefined,
  registry: KnownSecrets = knownSecrets,
): { stored: string[]; held: Held | undefined } {
  const before = stored.join("");
  const raw = held?.parts.map((p) => p.raw).join("") ?? "";
  const n = before.length;
  const found = merge([
    ...knownMasks(before + raw, { tail: true, all: true, registry }).map(([a, b]) => ({
      a,
      b,
      marker: true,
    })),
    ...(held?.masks ?? []).map((r) => ({ a: r.a + n, b: r.b + n, marker: r.marker })),
  ]);
  const storedRanges = found.filter((r) => r.a < n).map((r) => ({ ...r, b: Math.min(r.b, n) }));
  const next = held
    ? {
        parts: held.parts,
        masks: found
          .filter((r) => r.b > n)
          .map((r) => ({ a: Math.max(r.a, n) - n, b: r.b - n, marker: r.marker && r.a >= n })),
      }
    : undefined;
  return { stored: storedRanges.length ? maskTexts(stored, storedRanges) : [...stored], held: next };
}

/**
 * The held words and the provisional lines' shown text `shown` — the one string the page draws as it is (`pre-wrap`:
 * nothing folded, nothing joined there — replan 3, RT8) — masked with `knownMasks` (all, tail) on what really exists,
 * never on another form: (a) `shown` itself, as it is seen; (b) the held words' raw text followed by `shown`, as it
 * was said (Q6), with the masks known in the held words. (b)'s ranges split at the held words' end; on `shown`'s side
 * they and (a)'s are applied to it once. The held words are never less masked than they are alone (`renderHeld`).
 */
export function maskHeldAndShown(
  held: Held | undefined,
  shown: string,
  registry: KnownSecrets = knownSecrets,
): { held: Write[]; shown: string } {
  const parts = held?.parts ?? [];
  const raw = parts.map((p) => p.raw).join("");
  const n = raw.length;
  const found = (text: string): Range[] =>
    knownMasks(text, { tail: true, all: true, registry }).map(([a, b]) => ({ a, b, marker: true }));
  const said = merge([...found(raw + shown), ...(held?.masks ?? [])]);
  const heldRanges = merge([
    ...said.filter((r) => r.a < n).map((r) => ({ ...r, b: Math.min(r.b, n) })),
    ...rangesOf(raw, held?.masks ?? [], registry),
  ]);
  const shownRanges = merge([
    ...said
      .filter((r) => r.b > n)
      .map((r) => ({ a: Math.max(r.a, n) - n, b: r.b - n, marker: r.marker && r.a >= n })),
    ...found(shown),
  ]);
  let o = 0;
  const spans = parts.map((p): [number, number] => [o, (o += p.raw.length)]);
  const texts = renderSpans(raw, heldRanges, spans);
  return {
    held: parts.map((p, i) => ({ rowId: p.rowId, index: p.index, text: texts[i]! })),
    shown: shown ? renderSpans(shown, shownRanges, [[0, shown.length]])[0]! : "",
  };
}
