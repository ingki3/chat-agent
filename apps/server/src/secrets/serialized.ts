import { maskTexts } from "../meetings/redact.js";
import {
  KNOWN_PLACEHOLDER,
  knownMasks,
  knownSecrets,
  scrubKnown,
  SETTLE_ROUNDS,
  type KnownSecrets,
  type PartsScrubCache,
} from "./known.js";

export { SETTLE_ROUNDS };

/**
 * #297: known secrets out of the **final serialized string** — what is really stored or sent (a JSON column's text, an
 * HTTP body, an SSE frame, a push payload, a turn the server builds, an MCP result, a JSON-RPC line), not only each
 * value before it is serialized. JSON's escaping (`\\`, `\"`, `\n`, `\u0001`, a lone surrogate's `\udXXX`) can spell a
 * registered value that no value holds, and a mask (`[숨김]`) can complete another registered value with what is
 * around it; both are found only in the string as it is written.
 *
 * The rule (the same as #289's translation turn, `meetings/translate.ts` `safeTranslationTurn`):
 * 1. the final string, checked with the standard masking (`finalHits`: complete values, every occurrence);
 * 2. a value found: every string value masked where its own JSON form holds a known value (`maskSerialized`), the
 *    value serialized again and checked again;
 * 3. still one there (across fields, in an object key or in the structure): the payload is refused (`{ ok: false }`) —
 *    keys and structure are never rewritten; each caller ends it its own way (a fallback checked again, a refused
 *    write, a closed stream, a fixed error).
 *
 * A match wholly inside a JSON number token is not counted here: a number the server made (a time, a size) that
 * happens to read as a numeric secret (#342). Numbers that carry user or model content are masked by value as before
 * (`scrubKnownDeep`).
 */

/** The fixed code of a payload that could not be made safe (logs, the fixed error body). */
export const SECRET_BLOCKED = "secret_blocked";

/** A write refused because a known value could not be taken out of what it would store (`SECRET_BLOCKED`). */
export class SecretBlocked extends Error {
  readonly code = SECRET_BLOCKED;
  constructor() {
    super(SECRET_BLOCKED);
  }
}

/** Known values in a final string: complete values, every occurrence (overlapping ones too). */
export function finalHits(text: string, registry: KnownSecrets = knownSecrets): [number, number][] {
  return knownMasks(text, { all: true, tail: false, registry });
}

/** Spans `[a, b)` of the number tokens of a JSON text (outside its strings). */
function numberSpans(json: string): [number, number][] {
  const out: [number, number][] = [];
  const n = json.length;
  let i = 0;
  while (i < n) {
    const c = json.charCodeAt(i);
    if (c === 34) {
      // A string: to its closing quote (an escape is skipped whole).
      i++;
      while (i < n) {
        const d = json.charCodeAt(i);
        if (d === 92) i += 2;
        else {
          i++;
          if (d === 34) break;
        }
      }
    } else if (c === 45 || (c >= 48 && c <= 57)) {
      const a = i;
      while (i < n && /[-+.eE0-9]/.test(json[i]!)) i++;
      out.push([a, i]);
    } else i++;
  }
  return out;
}

/** The hits of a JSON text that do not lie wholly inside one number token. */
export function contentHits(json: string, hits: [number, number][]): [number, number][] {
  if (!hits.length) return hits;
  const spans = numberSpans(json);
  return hits.filter(([a, b]) => !spans.some(([x, y]) => x <= a && b <= y));
}

/** Whether a JSON text holds a known value (a number token's chance match aside). */
export function jsonHolds(json: string, registry: KnownSecrets = knownSecrets): boolean {
  return contentHits(json, finalHits(json, registry)).length > 0;
}

/**
 * The hits of a text that is not JSON (a turn the server builds): every complete value, except a run of digits only —
 * a number the server wrote (a page, a count) that happens to read as a numeric secret (#342). A user's or a model's
 * digits were masked as text before the turn was made.
 */
export function textHolds(text: string, registry: KnownSecrets = knownSecrets): boolean {
  return finalHits(text, registry).some(([a, b]) => !/^[0-9]+$/.test(text.slice(a, b)));
}

/** One round of `maskSerialized`. */
function maskSerializedOnce(text: string, registry: KnownSecrets): string {
  const rawAt: number[] = [];
  const rawEnd: number[] = [];
  let escaped = "";
  let i = 0;
  for (const ch of text) {
    const e = JSON.stringify(ch).slice(1, -1);
    for (let k = 0; k < e.length; k++) {
      rawAt.push(i);
      rawEnd.push(i + ch.length);
    }
    escaped += e;
    i += ch.length;
  }
  const hits = knownMasks(escaped, { all: true, registry });
  if (!hits.length) return text;
  return maskTexts(
    [text],
    hits.map(([a, b]) => ({ a: rawAt[a]!, b: rawEnd[b - 1]!, marker: true })),
  )[0]!;
}

/**
 * A text masked where its JSON form (the escaped characters between its quotes) holds a known value (#289 r9 P1-1,
 * moved here for #297): the ranges found in the escaped form are mapped back to the characters they came from. Again
 * while that changes it (a mask can make another value, #297 ㉯) — at most `SETTLE_ROUNDS` rounds, then the whole text
 * is the placeholder.
 */
export function maskSerialized(text: string, registry: KnownSecrets = knownSecrets): string {
  let cur = text;
  for (let round = 0; round < SETTLE_ROUNDS; round++) {
    const next = maskSerializedOnce(cur, registry);
    if (next === cur) return cur;
    cur = next;
  }
  return maskSerializedOnce(cur, registry) === cur ? cur : KNOWN_PLACEHOLDER;
}

/** A plain JSON value with every string value (never an object key) mapped. */
function mapStrings(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === "string") return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, mapStrings(x, f)]),
    );
  return v;
}

export type JsonCheck<T> = { ok: true; value: T } | { ok: false };

/** A JSON column's text as it is stored (`scrubForJson`) — or `SecretBlocked`: the write is refused. */
export function jsonForStore(value: unknown, opts: { registry?: KnownSecrets } = {}): string {
  const r = scrubForJson(value, opts);
  if (!r.ok) throw new SecretBlocked();
  return JSON.stringify(r.value);
}

/** A nullable JSON column's text as it is stored — its neutral value (null) when a known value cannot be taken out. */
export function jsonOrNull(value: unknown, opts: { registry?: KnownSecrets } = {}): string | null {
  const r = scrubForJson(value, opts);
  return r.ok ? JSON.stringify(r.value) : null;
}

/**
 * A JSON value made safe to serialize (the rule above): nothing in its JSON text — the value itself (the same object:
 * what is written is byte for byte what it was). Else a copy with every string value masked by `maskSerialized`, then
 * `parse` (the column's schema — a changed value it refuses is not written, D3·D4) and the string checked again; a
 * match still there is `{ ok: false }`.
 */
export function scrubForJson<T>(
  value: T,
  opts: { registry?: KnownSecrets; parse?: (v: unknown) => T } = {},
): JsonCheck<T> {
  const registry = opts.registry ?? knownSecrets;
  if (!registry.matcher()) return { ok: true, value };
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return { ok: false };
  }
  if (json === undefined || !jsonHolds(json, registry)) return { ok: true, value };
  let out: T;
  let again: string | undefined;
  try {
    const masked = mapStrings(JSON.parse(json) as unknown, (s) => maskSerialized(s, registry));
    out = opts.parse ? opts.parse(masked) : (masked as T);
    again = JSON.stringify(out);
  } catch {
    return { ok: false };
  }
  return again === undefined || jsonHolds(again, registry) ? { ok: false } : { ok: true, value: out };
}

/** The items of a JSON array whose serialized text a known value (not a number's chance match) touches. */
export function itemsTouched(items: readonly unknown[], registry: KnownSecrets = knownSecrets): Set<number> {
  const texts = items.map((x) => JSON.stringify(x) ?? "null");
  const json = `[${texts.join(",")}]`;
  const hits = contentHits(json, finalHits(json, registry));
  const out = new Set<number>();
  if (!hits.length) return out;
  let at = 1;
  const spans = texts.map((t): [number, number] => {
    const s: [number, number] = [at, at + t.length];
    at += t.length + 1;
    return s;
  });
  for (const [a, b] of hits) spans.forEach(([x, y], k) => a < y && x < b && out.add(k));
  return out;
}

/**
 * An array column made safe (`scrubForJson`), and when that is refused, each item a match touches replaced by
 * `fallback(item)` — again while that changes something (at most `SETTLE_ROUNDS` rounds), the result checked as it will
 * be written. `{ ok: false }`: not even that is clean (the caller refuses the write, or keeps the row for another pass).
 */
export function scrubArrayForJson<T>(
  items: readonly T[],
  fallback: (item: T) => T,
  opts: { registry?: KnownSecrets; parse?: (v: unknown) => T[] } = {},
): JsonCheck<T[]> {
  const registry = opts.registry ?? knownSecrets;
  const first = scrubForJson(items as T[], { registry, ...(opts.parse ? { parse: opts.parse } : {}) });
  if (first.ok) return first;
  // Each string masked where it can be (the first step), then the items still touched replaced.
  let cur = [...items].map((x) => {
    const one = scrubForJson(x, { registry });
    return one.ok ? one.value : x;
  });
  for (let round = 0; round < SETTLE_ROUNDS; round++) {
    const touched = itemsTouched(cur, registry);
    if (!touched.size) break;
    const next = cur.map((x, k) => (touched.has(k) ? fallback(x) : x));
    if (next.every((x, k) => x === cur[k])) break;
    cur = next;
  }
  let out: T[];
  try {
    out = opts.parse ? opts.parse(cur) : cur;
  } catch {
    return { ok: false };
  }
  const json = JSON.stringify(out);
  return json === undefined || jsonHolds(json, registry) ? { ok: false } : { ok: true, value: out };
}

/**
 * A message's parts as they will be stored (`messages.parts`): `scrubParts` first (the caller), then their JSON text
 * checked whole — with `cache` (a message saved again and again, #155) only from just before where it grew. A value
 * there: masked field by field, a part it still touches replaced by a `[숨김]` text part (`scrubArrayForJson`).
 */
export function finalParts<P>(
  parts: P[],
  opts: { parse: (v: unknown) => P[]; cache?: PartsScrubCache; registry?: KnownSecrets },
): JsonCheck<P[]> {
  const registry = opts.registry ?? knownSecrets;
  if (!registry.matcher()) return { ok: true, value: parts };
  const json = JSON.stringify(parts);
  const masks = opts.cache
    ? opts.cache.grownMasks("parts", json, registry, false)
    : finalHits(json, registry);
  if (!masks.length) return { ok: true, value: parts };
  return scrubArrayForJson(parts, () => ({ type: "text", text: KNOWN_PLACEHOLDER }) as P, {
    registry,
    parse: opts.parse,
  });
}

/**
 * A text column made from masked values (a message's search text, an automatic title): the final text checked as it is
 * stored (`scrubKnown`, which also masks what a mask made) — with `cache`, a text that grows is scanned from just before
 * where it grew.
 */
export function finalText(
  text: string,
  opts: { cache?: PartsScrubCache; name?: string; registry?: KnownSecrets } = {},
): string {
  const registry = opts.registry ?? knownSecrets;
  if (!registry.matcher() || !text) return text;
  const masks = opts.cache
    ? opts.cache.grownMasks(opts.name ?? "text", text, registry, true)
    : knownMasks(text, { registry });
  return masks.length ? scrubKnown(text, { registry }) : text;
}
