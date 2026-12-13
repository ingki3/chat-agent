import { ComposeTimeline, FileLocator, MessagePart, ResearchPlan, StreamEvent } from "@agentlee/shared";
import { z } from "zod";
import { maskTexts } from "../meetings/redact.js";
import {
  KNOWN_PLACEHOLDER,
  knownMasks,
  knownSecrets,
  scrubKnown,
  scrubKnownDeep,
  scrubParts,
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
 * 1. the final string, checked with the standard masking (`finalHits`: complete values, every occurrence) — number
 *    tokens too. Only the number fields a payload declares made by the server (`serverNumbers`: a meeting's times,
 *    speaker numbers and counters) are not counted: a numeric secret's chance match there (#342);
 * 2. a value found: every string value masked where its own JSON form holds a known value (`maskSerialized`) — keys,
 *    numbers and the structure are never rewritten, and the result is kept only while it keeps its structure
 *    (`keptStructure`: nothing changed but its column's body text fields — every id, kind, number and reference byte
 *    for byte — and the column's schema still accepts it) — serialized again and checked again;
 * 3. still one there (across fields, in an object key or in the structure): the payload is refused (`{ ok: false }`);
 *    each caller ends it its own way (the column's approved replacement, a refused write, a closed stream, a fixed
 *    error).
 *
 * A structured column is masked value by value before that (`storedJson`, `storedParts`): its keys kept as they are,
 * and the result held to the same structure check — a number masked where the schema wants a number, a fixed key that
 * holds a value: `{ ok: false }` (PR #346 r1 P1-1, D3·D4).
 */

/** The fixed code of a payload that could not be made safe (logs, the fixed error body). */
export const SECRET_BLOCKED = "secret_blocked";

/**
 * #297 (PR #346 r4): the body of an answer refused for a known value — the one maker of it (the HTTP hook's own refusal
 * and a route's, the research start): the fixed `{"error":"secret_blocked"}`, or nothing at all when that very text
 * holds a registered value (never the fixed body masked again).
 */
export function blockedBody(registry: KnownSecrets = knownSecrets): string {
  const body = JSON.stringify({ error: SECRET_BLOCKED });
  return finalHits(body, registry).length ? "" : body;
}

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

/** A number token of a JSON text (outside its strings): `[a, b)`, and the object key it is the value of — for a number
 * in an array, the key of that array. */
type NumberToken = [number, number, string | undefined];

function numberTokens(json: string): NumberToken[] {
  const out: NumberToken[] = [];
  // Per open container: an object (its current key) or an array (the key it is the value of).
  const open: { obj: boolean; key: string | undefined }[] = [];
  let keyNext = false;
  const n = json.length;
  let i = 0;
  while (i < n) {
    const c = json.charCodeAt(i);
    const top = open[open.length - 1];
    if (c === 34) {
      // A string: to its closing quote (an escape is skipped whole) — an object's key where one is due.
      const a = i++;
      while (i < n) {
        const d = json.charCodeAt(i);
        if (d === 92) i += 2;
        else {
          i++;
          if (d === 34) break;
        }
      }
      if (top?.obj && keyNext) {
        keyNext = false;
        try {
          top.key = JSON.parse(json.slice(a, i)) as string;
        } catch {
          top.key = undefined;
        }
      }
    } else if (c === 123) {
      open.push({ obj: true, key: undefined });
      keyNext = true;
      i++;
    } else if (c === 91) {
      open.push({ obj: false, key: top?.key });
      i++;
    } else if (c === 125 || c === 93) {
      open.pop();
      i++;
    } else if (c === 44) {
      if (top?.obj) keyNext = true;
      i++;
    } else if (c === 45 || (c >= 48 && c <= 57)) {
      const a = i;
      while (i < n && /[-+.eE0-9]/.test(json[i]!)) i++;
      out.push([a, i, top?.key]);
    } else i++;
  }
  return out;
}

/**
 * The hits of a JSON text that count: all of them, except one wholly inside a number token of a field `serverNumbers`
 * names — a number the server made (a time, a counter) that happens to read as a numeric secret.
 */
export function contentHits(
  json: string,
  hits: [number, number][],
  serverNumbers?: ReadonlySet<string>,
): [number, number][] {
  if (!hits.length || !serverNumbers?.size) return hits;
  const spans = numberTokens(json).filter(([, , k]) => k !== undefined && serverNumbers.has(k));
  if (!spans.length) return hits;
  return hits.filter(([a, b]) => !spans.some(([x, y]) => x <= a && b <= y));
}

/** Whether a JSON text holds a known value (a chance match in a server-made number field aside: `contentHits`). */
export function jsonHolds(
  json: string,
  registry: KnownSecrets = knownSecrets,
  serverNumbers?: ReadonlySet<string>,
): boolean {
  return contentHits(json, finalHits(json, registry), serverNumbers).length > 0;
}

/**
 * Whether a text that is not JSON (a turn the server builds) holds a known value — any, digits only included: a turn
 * carries user and model text, and a value registered after its parts were masked is caught here, right before it
 * goes (PR #346 r1 P1-6).
 */
export function textHolds(text: string, registry: KnownSecrets = knownSecrets): boolean {
  return finalHits(text, registry).length > 0;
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

/** A schema's check (zod's `safeParse`): whether it accepts a value. Never a transform — what is checked is stored. */
export type Accepts = (v: unknown) => boolean;
const accepts =
  (schema: z.ZodType): Accepts =>
  (v) =>
    schema.safeParse(v).success;
const arrayOf =
  (item: Accepts): Accepts =>
  (v) =>
    Array.isArray(v) && v.every((x) => item(x));

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** The same keys and array lengths everywhere; `strict`: and nothing but string values changed. */
function sameShape(a: unknown, b: unknown, strict: boolean, depth: number): boolean {
  if (a === b) return true;
  if (depth > 128) return false;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((x, i) => sameShape(x, b[i], strict, depth + 1));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && sameShape(a[k], b[k], strict, depth + 1))
    );
  }
  if (typeof a === "string" && typeof b === "string") return true;
  return !strict;
}

/**
 * Where a structured value's body text is — what a masking may change (PR #346 r2: a string schema cannot keep a
 * reference as it was). `"text"`: this string; `"any"`: everything under it (free content: a tool's input or output, a
 * table's cells); `[item]`: each item of an array; `{ key: … }`: those fields of an object (of an array: those
 * positions); a function: chosen by the value (a union by its `type`). Every value it does not name — an id, a kind,
 * a number, a reference, a hash — must stay byte for byte as it was.
 */
export type Free =
  "text" | "any" | readonly [Free] | { readonly [key: string]: Free } | ((v: unknown) => Free | undefined);

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether `after` differs from `before` only where `free` names body text. */
function onlyFree(before: unknown, after: unknown, free: Free | undefined, depth: number): boolean {
  if (before === after) return true;
  if (depth > 128) return false;
  if (typeof free === "function") return onlyFree(before, after, free(before), depth);
  if (free === undefined) return sameJson(before, after);
  if (free === "any") return true;
  if (free === "text") return typeof before === "string" && typeof after === "string";
  if (Array.isArray(free)) {
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return false;
    return before.every((x, i) => onlyFree(x, after[i], (free as readonly [Free])[0], depth + 1));
  }
  const field = (k: string): Free | undefined =>
    Object.hasOwn(free, k) ? (free as Record<string, Free>)[k] : undefined;
  if (Array.isArray(before)) {
    if (!Array.isArray(after) || before.length !== after.length) return false;
    return before.every((x, i) => onlyFree(x, after[i], field(String(i)), depth + 1));
  }
  if (!isRecord(before) || !isRecord(after)) return false;
  const keys = Object.keys(before);
  return (
    keys.length === Object.keys(after).length &&
    keys.every((k) => Object.hasOwn(after, k) && onlyFree(before[k], after[k], field(k), depth + 1))
  );
}

/** What a structured column's masked value is held to: its schema and its body text fields. */
export type ColumnSpec = { schema?: Accepts; free?: Free };

/**
 * #297 (PR #346 r1 P1-1, r2): whether `after` — `before` with values masked — kept `before`'s structure: the same keys
 * and array lengths; with `free`, nothing changed but its body text fields (every id, kind, number and reference byte
 * for byte as it was); and the column's schema accepts it whenever it accepted `before`. Without `free` (a column with
 * no body text named, an older row's shape): nothing but string values may have changed.
 */
export function keptStructure(before: unknown, after: unknown, spec: ColumnSpec = {}): boolean {
  if (before === after) return true;
  if (spec.free !== undefined && !onlyFree(before, after, spec.free, 0)) return false;
  const decided = spec.schema !== undefined && spec.schema(before);
  return (
    sameShape(before, after, !decided && spec.free === undefined, 0) && (!decided || spec.schema!(after))
  );
}

/** A citation's locator as `citations.locator` keeps it (files/text.ts `CitedLocator`). */
const CitedLocator = FileLocator.extend({
  sheetNo: z.number().int().optional(),
  textHash: z.string().optional(),
});
/** A unit's locator as `file_segments.locator` keeps it (files/text.ts `StoredLoc`). */
export const UnitLocator = FileLocator.omit({ fileId: true, fileRevision: true }).extend({
  sheetNo: z.number().int().optional(),
  split: z.boolean().optional(),
});
const PART = accepts(MessagePart);

/** A file locator's body text: the sheet's name (file text). Its file, revision, kind and places are references. */
const LOCATOR_FREE: Free = { sheet: "text" };

/** A message part's body text, by its type (`MessagePart`). Ids, kinds, versions, positions and figures' sizes stay. */
const PART_FREE = (p: unknown): Free | undefined => {
  switch ((p as { type?: unknown } | null)?.type) {
    case "text":
    case "reasoning":
      return { text: "text" };
    case "tool_call":
      return { input: "any" };
    case "tool_result":
      return { output: "any" };
    case "citation_ref":
      return { label: "text" };
    case "file_ref":
      return { name: "text", figure: { caption: "text", site: "text", pageUrl: "text" } };
    case "table":
      return { columns: [{ label: "text", unit: "text" }], rows: ["any"], source: "text", asOf: "text" };
    case "divider":
      return { label: "text" };
    case "finance_note":
      return { sources: [{ source: "text", label: "text" }], disclaimer: "text" };
    case "citation_note":
      return {
        citations: [
          {
            title: "text",
            site: "text",
            url: "text",
            publishedAt: "text",
            quote: "text",
            locator: LOCATOR_FREE,
          },
        ],
      };
    default:
      // artifact_ref, research and anything unknown: references only.
      return undefined;
  }
};

/** A run event's body text, by its type (`StreamEvent`). */
const EVENT_FREE = (e: unknown): Free | undefined => {
  switch ((e as { type?: unknown } | null)?.type) {
    case "delta":
      return { text: "text" };
    case "tool_start":
      return { input: "any" };
    case "tool_end":
      return { output: "any" };
    case "part_update":
      return { part: PART_FREE };
    case "notice":
    case "error":
      return { message: "text" };
    default:
      return undefined;
  }
};

/** A meeting's stored segment (`meeting_pieces.segments` item): its words; times, speaker and language stay. */
const SEGMENT_FREE: Free = { text: "text" };
const SEGMENT = accepts(
  z.object({
    start: z.number(),
    end: z.number(),
    text: z.string(),
    speaker: z.number().nullable(),
    lang: z.string().optional(),
  }),
);

/** A research checkpoint's body text (`JobState`): questions, notes' claims, quotes, titles and places, the outline. */
const STATE_FREE: Free = {
  questions: [
    {
      question: "text",
      found: [{ claim: "text", quote: "text", title: "text", place: "text" }],
      unverified: [(v: unknown) => (typeof v === "string" ? "text" : { claim: "text" })],
    },
  ],
  outline: [{ 0: "text", 1: "text", 2: "text" }],
};

/**
 * Each structured column (FINAL_JSON_COLUMNS): its schema and its body text — what a masked value of it must still be.
 * `finance_results.evidence` (not written since #185, no reader) names none: only its string values may change.
 */
const COLUMN: Readonly<Record<string, ColumnSpec>> = {
  "messages.parts": { schema: arrayOf(PART), free: [PART_FREE] },
  "run_events.data": { schema: accepts(StreamEvent), free: EVENT_FREE },
  "research_jobs.plan": {
    schema: accepts(ResearchPlan),
    free: { title: "text", subQuestions: [{ question: "text" }] },
  },
  "research_jobs.state": { free: STATE_FREE },
  "compose_jobs.timeline_json": { schema: accepts(ComposeTimeline), free: { subtitles: [{ text: "text" }] } },
  "citations.locator": { schema: accepts(CitedLocator), free: LOCATOR_FREE },
  "file_segments.locator": { schema: accepts(UnitLocator), free: LOCATOR_FREE },
  "meeting_pieces.segments": { schema: arrayOf(SEGMENT), free: [SEGMENT_FREE] },
};

/** What a column's masked values are held to (empty: only string values may change). */
export function columnSpec(column: string): ColumnSpec {
  return Object.hasOwn(COLUMN, column) ? COLUMN[column]! : {};
}

/** A message part's own spec (one item of `messages.parts`). */
export const PART_SPEC: ColumnSpec = { schema: PART, free: PART_FREE };
/** A meeting segment's own spec (one item of `meeting_pieces.segments`). */
export const SEGMENT_SPEC: ColumnSpec = { schema: SEGMENT, free: SEGMENT_FREE };

/**
 * The number fields of a meeting's stored segments the server made (the times, the speaker number): a numeric secret's
 * chance match in one is not counted (`contentHits`).
 */
export const SEGMENT_NUMBERS: ReadonlySet<string> = new Set(["start", "end", "speaker"]);

/**
 * The number fields of a meeting's live snapshot (`MeetingStreamEvent`, the meeting stream's frames) — every one made
 * by the server: times, lengths, counters, versions, piece and line numbers, speaker numbers.
 */
export const MEETING_STREAM_NUMBERS: ReadonlySet<string> = new Set([
  "startedAt",
  "endedAt",
  "recordingEndedAt",
  "recordedSeconds",
  "expectedLastSeq",
  "received",
  "done",
  "failed",
  "missing",
  "pending",
  "waiting",
  "transcribedUntilMs",
  "version",
  "attempt",
  "seq",
  "index",
  "startMs",
  "endMs",
  "speaker",
]);

export type JsonCheck<T> = { ok: true; value: T } | { ok: false };

type CheckOptions = {
  registry?: KnownSecrets;
  /** What the value must still be (`keptStructure`): its schema and body text fields. */
  spec?: ColumnSpec;
  /** Its number fields made by the server (`contentHits`). */
  serverNumbers?: ReadonlySet<string>;
};

/**
 * A JSON value made safe to serialize (the rule above): nothing in its JSON text — the value itself (the same object:
 * what is written is byte for byte what it was). Else a copy with every string value masked by `maskSerialized`, kept
 * only with its structure (`keptStructure`), and its text checked again; a match still there is `{ ok: false }`.
 */
export function scrubForJson<T>(value: T, opts: CheckOptions = {}): JsonCheck<T> {
  const registry = opts.registry ?? knownSecrets;
  if (!registry.matcher()) return { ok: true, value };
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return { ok: false };
  }
  if (json === undefined || !jsonHolds(json, registry, opts.serverNumbers)) return { ok: true, value };
  let out: unknown;
  let again: string | undefined;
  try {
    const plain = JSON.parse(json) as unknown;
    out = mapStrings(plain, (s) => maskSerialized(s, registry));
    if (!keptStructure(plain, out, opts.spec)) return { ok: false };
    again = JSON.stringify(out);
  } catch {
    return { ok: false };
  }
  return again === undefined || jsonHolds(again, registry, opts.serverNumbers)
    ? { ok: false }
    : { ok: true, value: out as T };
}

/**
 * #297 (PR #346 r1 P1-1, r2): a structured column's value as it is stored — masked value by value (`scrubKnownDeep`
 * with its keys kept), the result held to the column's structure (`keptStructure`, `columnSpec`: only its body text may
 * have changed, its schema still accepts it), then its JSON text checked (`scrubForJson`). `{ ok: false }`: the caller
 * writes the column's approved replacement, or refuses the write.
 */
export function storedJson<T>(
  value: T,
  opts: CheckOptions & { column?: string; tail?: boolean } = {},
): JsonCheck<T> {
  const registry = opts.registry ?? knownSecrets;
  if (!registry.matcher()) return { ok: true, value };
  const spec = opts.spec ?? (opts.column === undefined ? {} : columnSpec(opts.column));
  const check = {
    registry,
    spec,
    ...(opts.serverNumbers ? { serverNumbers: opts.serverNumbers } : {}),
  };
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return { ok: false };
  }
  if (json === undefined) return { ok: true, value };
  // The value as it will be read back (its JSON form): what is masked, compared and checked.
  const plain = JSON.parse(json) as unknown;
  const masked = scrubKnownDeep(plain, {
    registry,
    keys: false,
    ...(opts.tail === undefined ? {} : { tail: opts.tail }),
  });
  if (masked === plain) return scrubForJson(value, check);
  if (!keptStructure(plain, masked, spec)) return { ok: false };
  return scrubForJson(masked as T, check);
}

/** A JSON column's text as it is stored (`storedJson`) — or `SecretBlocked`: the write is refused. */
export function jsonForStore(
  value: unknown,
  opts: CheckOptions & { column?: string; tail?: boolean } = {},
): string {
  const r = storedJson(value, opts);
  if (!r.ok) throw new SecretBlocked();
  return JSON.stringify(r.value);
}

/** A nullable JSON column's text as it is stored (`storedJson`) — its neutral value (null) when it cannot be made safe. */
export function jsonOrNull(
  value: unknown,
  opts: CheckOptions & { column?: string; tail?: boolean } = {},
): string | null {
  const r = storedJson(value, opts);
  return r.ok ? JSON.stringify(r.value) : null;
}

/** The items of a JSON array whose serialized text a known value (not a server number's chance match) touches. */
export function itemsTouched(
  items: readonly unknown[],
  registry: KnownSecrets = knownSecrets,
  serverNumbers?: ReadonlySet<string>,
): Set<number> {
  const texts = items.map((x) => JSON.stringify(x) ?? "null");
  const json = `[${texts.join(",")}]`;
  const hits = contentHits(json, finalHits(json, registry), serverNumbers);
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
 * An array column made safe (`scrubForJson`), and when that is refused, each item masked on its own (with `spec`, the
 * spec of one item) and each item a match still touches replaced by `fallback(item)` — the column's approved
 * replacement — again while that changes something (at most `SETTLE_ROUNDS` rounds), the result checked as it will be
 * written. `{ ok: false }`: not even that is clean (the caller refuses the write, or keeps the row for another pass).
 */
export function scrubArrayForJson<T>(
  items: readonly T[],
  fallback: (item: T) => T,
  opts: CheckOptions = {},
): JsonCheck<T[]> {
  const registry = opts.registry ?? knownSecrets;
  const numbers = opts.serverNumbers ? { serverNumbers: opts.serverNumbers } : {};
  const item = opts.spec ?? {};
  const whole = scrubForJson(items as T[], {
    registry,
    ...numbers,
    spec: {
      ...(item.schema ? { schema: arrayOf(item.schema) } : {}),
      ...(item.free !== undefined ? { free: [item.free] as const } : {}),
    },
  });
  if (whole.ok) return whole;
  // Each item masked where it can be (keeping its structure), then the items still touched replaced.
  let cur = items.map((x) => {
    const one = scrubForJson(x, { registry, ...numbers, spec: item });
    return one.ok ? one.value : x;
  });
  for (let round = 0; round < SETTLE_ROUNDS; round++) {
    const touched = itemsTouched(cur, registry, opts.serverNumbers);
    if (!touched.size) break;
    const next = cur.map((x, k) => (touched.has(k) ? fallback(x) : x));
    if (next.every((x, k) => x === cur[k])) break;
    cur = next;
  }
  const json = JSON.stringify(cur);
  return json === undefined || jsonHolds(json, registry, opts.serverNumbers)
    ? { ok: false }
    : { ok: true, value: cur };
}

/**
 * An MCP tool result's value as the model gets it (#297, C3 — success, error, hint and `echo_time` alike): masked
 * value by value, then checked as the JSON text it becomes. Undefined: it cannot be sent (the package sends the fixed
 * error instead, `McpHost.finalize`).
 */
export function toolResultFinal(value: unknown, registry: KnownSecrets = knownSecrets): unknown {
  const checked = scrubForJson(scrubKnownDeep(value, { tail: false, registry }), { registry });
  return checked.ok ? checked.value : undefined;
}

/** A message's parts' approved replacement for one part (#297 user decision): one masked text part. */
const placeholderPart = (): MessagePart => ({ type: "text", text: KNOWN_PLACEHOLDER });

/**
 * A message's parts as they will be stored (`messages.parts`): masked value by value (`scrubParts`, keys kept — with
 * `cache` only what changed since the last save, #155), a part whose masking changed more than its body text or broke
 * its schema (`keptStructure` with `PART_SPEC`) replaced by a `[숨김]` text part, then their JSON text checked whole — with `cache` only from just
 * before where it grew. A value there: masked field by field, a part it still touches replaced the same way
 * (`scrubArrayForJson`). `{ ok: false }`: not even that is clean.
 */
export function storedParts(
  parts: MessagePart[],
  opts: { cache?: PartsScrubCache; registry?: KnownSecrets } = {},
): JsonCheck<MessagePart[]> {
  const registry = opts.registry ?? knownSecrets;
  if (!registry.matcher()) return { ok: true, value: parts };
  const masked = scrubParts(parts, { registry, keys: false, ...(opts.cache ? { cache: opts.cache } : {}) });
  const kept =
    masked === parts
      ? parts
      : masked.map((p, k) =>
          p === parts[k] || keptStructure(parts[k], p, PART_SPEC) ? p : placeholderPart(),
        );
  const json = JSON.stringify(kept);
  const masks = opts.cache
    ? opts.cache.grownMasks("parts", json, registry, false)
    : finalHits(json, registry);
  if (!masks.length) return { ok: true, value: kept };
  return scrubArrayForJson(kept, placeholderPart, { registry, spec: PART_SPEC });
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
