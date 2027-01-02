import {
  ComposeTimeline,
  FileLocator,
  INTERNAL_PART_TYPES,
  MessagePart,
  DiscussionPlan,
  ResearchPlan,
  StreamEvent,
} from "@agentlee/shared";
import { z } from "zod";
import { maskTexts } from "../meetings/redact.js";
import {
  KNOWN_PLACEHOLDER,
  knownMasks,
  knownSafeEnd,
  knownSecrets,
  MAX_KNOWN_LENGTH,
  mergeRanges,
  scrubKnown,
  scrubKnownDeep,
  scrubParts,
  SETTLE_ROUNDS,
  type KnownSecrets,
  type PartsScrubCache,
  wellFormed,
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
 * #297 (PR #346 r4, r5): the one rule of a fixed body — one the server makes of its own constants only (a refusal, a
 * fixed error answer): never masked (a masked fixed code is no fixed code), only its text checked as it goes; holding a
 * registered value, its empty form — nothing at all.
 */
export function fixedText(text: string, registry: KnownSecrets = knownSecrets): string {
  return finalHits(text, registry).length ? "" : text;
}

/**
 * #297 (PR #346 r4): the body of an answer refused for a known value — the one maker of it (the HTTP hook's own refusal
 * and a route's, the research start): the fixed `{"error":"secret_blocked"}`, or nothing at all (`fixedText`).
 */
export function blockedBody(registry: KnownSecrets = knownSecrets): string {
  return fixedText(JSON.stringify({ error: SECRET_BLOCKED }), registry);
}

/**
 * #297 (PR #346 r5): the same refusal as an MCP tool result (sent with `isError`) — the fixed `{ error: "secret_blocked" }`,
 * or its empty form `{}` when that text holds a registered value: `blockedBody`'s text, never masked again.
 */
export function blockedResult(registry: KnownSecrets = knownSecrets): Record<string, string> {
  const body = blockedBody(registry);
  return body ? (JSON.parse(body) as Record<string, string>) : {};
}

/** A write refused because a known value could not be taken out of what it would store (`SECRET_BLOCKED`). */
export class SecretBlocked extends Error {
  readonly code = SECRET_BLOCKED;
  constructor() {
    super(SECRET_BLOCKED);
  }
}

/**
 * Known values in a final string: complete values, every occurrence (overlapping ones too) — in the form it is written
 * in too (PR #346 r6: a lone surrogate goes as U+FFFD into SQLite and every UTF-8 output, `wellFormed`).
 */
export function finalHits(text: string, registry: KnownSecrets = knownSecrets): [number, number][] {
  const hits = knownMasks(text, { all: true, tail: false, registry });
  const wf = wellFormed(text);
  return wf === text ? hits : mergeRanges([...hits, ...knownMasks(wf, { all: true, tail: false, registry })]);
}

/**
 * #297 (PR #346 r6): one output stream as its bytes really leave the process — an SSE response, app-server's stdin,
 * the log. Each unit is checked with what was written right before it that could still be part of a known value
 * (`knownSafeEnd`), in the form it is written in (`finalHits`): a value across two units is found too, not only one
 * inside a unit.
 */
export class OutputGate {
  private tail = "";
  constructor(private readonly registry: KnownSecrets = knownSecrets) {}

  /** The known values `unit`, written now, would hold or complete: their ranges in `unit`. None: it may go. */
  hits(unit: string): [number, number][] {
    if (!this.registry.matcher()) return [];
    const at = this.tail.length;
    return finalHits(this.tail + unit, this.registry)
      .filter(([, b]) => b > at)
      .map(([a, b]): [number, number] => [Math.max(a, at) - at, b - at]);
  }

  /** `unit` was written. */
  wrote(unit: string): void {
    const text = this.tail + unit;
    const keep = this.registry.matcher() ? knownSafeEnd(text, this.registry) : text.length;
    this.tail = text.slice(Math.max(keep, text.length - 4 * MAX_KNOWN_LENGTH));
  }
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
      // A place list's links (#362) are body text too: a masked one is no link any more (the screen shows only the
      // server's Google Maps form). Its coordinates are numbers — masking one is a change of structure (`[숨김]`).
      return {
        columns: [{ label: "text", unit: "text" }],
        rows: ["any"],
        source: "text",
        asOf: "text",
        map: { places: [{ url: "text" }] },
      };
    case "divider":
      return { label: "text" };
    case "finance_note":
      return {
        sources: [{ source: "text", label: "text" }],
        more: [{ source: "text", label: "text" }],
        disclaimer: "text",
      };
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

/**
 * A research checkpoint's body text (`JobState`): questions, notes' claims, quotes, titles and places, the outline. A
 * 토론's (`DiscussionState`, #665): each text's four fields, and the words alone of what was asked, answered and
 * gathered (#721).
 */
const STATE_FREE: Free = {
  turns: [{ line: "text", body: "text", changed: "text", objection: "text" }],
  asks: [{ parts: [{ text: "text" }] }],
  answers: [{ parts: [{ text: "text" }] }],
  material: {
    items: [{ claim: "text", quote: "text", title: "text", site: "text", url: "text", publishedAt: "text" }],
  },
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
    schema: accepts(z.union([ResearchPlan, DiscussionPlan])),
    free: {
      title: "text",
      subQuestions: [{ question: "text" }],
      people: [{ name: "text", care: "text" }],
      gather: ["text"],
    },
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

/** An error answer — an HTTP error body, an MCP error result: an object whose `error` is a code (a string). */
export const isErrorAnswer = (v: unknown): v is { error: string } =>
  isRecord(v) && typeof v.error === "string";

/**
 * #297 (PR #346 r5): what an error answer's masking may change — everything in it but its `error`, the server's fixed
 * code (a hint, a detail, a job's view are its body text). A code a value would change is never masked: the answer is
 * refused instead, and the refusal is a fixed body of its own (`blockedBody`, `blockedResult`).
 */
export const ERROR_ANSWER: ColumnSpec = {
  free: (v) =>
    isRecord(v)
      ? Object.fromEntries(Object.keys(v).flatMap((k) => (k === "error" ? [] : [[k, "any" as const]])))
      : undefined,
};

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
 * with its keys kept; `after`: the writer's own masked form of it, a file unit's locator with its sheet name capped
 * too), the result held to the column's structure (`keptStructure`, `columnSpec`: only its body text may have changed,
 * its schema still accepts it), then its JSON text checked (`scrubForJson`). `{ ok: false }`: the caller writes the
 * column's approved replacement (`storedOrReplaced`), refuses the write, or leaves the event out.
 */
export function storedJson<T>(
  value: T,
  opts: CheckOptions & { column?: string; tail?: boolean; after?: T } = {},
): JsonCheck<T> {
  const registry = opts.registry ?? knownSecrets;
  if (!registry.matcher()) return { ok: true, value: opts.after ?? value };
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
  const masked =
    opts.after !== undefined
      ? (JSON.parse(JSON.stringify(opts.after)) as unknown)
      : scrubKnownDeep(plain, {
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

/** A message part's approved replacement (spec v5 table, the user's decision): one masked text part, for that part. */
export const replacementPart = (): MessagePart => ({ type: "text", text: KNOWN_PLACEHOLDER });

/** A meeting segment's approved replacement (spec v5 table): its words masked — its times, speaker and language kept. */
export const replacementSegment = <S extends { text?: unknown }>(s: S): S =>
  s.text === KNOWN_PLACEHOLDER ? s : { ...s, text: KNOWN_PLACEHOLDER };

/**
 * #297 (spec v5 table — the user's decision; PR #346 r5): each structured column's approved replacement as stored — what
 * a value that cannot be masked in place becomes. The one table a new write and the re-mask (secrets/rescrub.ts) both
 * take it from, so the two never differ. A message's parts and a piece's segments first replace only the part or
 * segment a value touches (`replacementPart`, `replacementSegment`): this is their whole value when not even that is
 * clean. A run event has none — it is left out (`storedJson` with its column), new or stored. A new write that would
 * keep nothing of what it was — a research plan or checkpoint, a composition's timeline, a message's parts past their
 * parts' replacement — is refused instead (`jsonForStore`, `SecretBlocked`: spec C6); a row already stored gets it.
 */
const REPLACEMENT = {
  "messages.parts": JSON.stringify([replacementPart()]),
  "meeting_pieces.segments": "[]",
  "citations.locator": null,
  "file_segments.locator": "{}",
  "research_jobs.plan": null,
  "research_jobs.state": "{}",
  "compose_jobs.timeline_json": "{}",
  "finance_results.evidence": "{}",
} as const satisfies Record<string, string | null>;

/** A structured column with an approved replacement (every JSON column but `run_events.data`). */
export type ReplacedColumn = keyof typeof REPLACEMENT;
export const REPLACED_COLUMNS = Object.keys(REPLACEMENT) as readonly ReplacedColumn[];

/** A column's approved replacement as stored (`REPLACEMENT`). */
export function replacementOf(column: ReplacedColumn): string | null {
  return REPLACEMENT[column];
}

/**
 * #297 (PR #346 r5): a structured column's text as stored — masked in place with its structure kept (`storedJson`;
 * `after`: the writer's own masked form), else the column's approved replacement (`replacementOf`). The one function a
 * new write of a column that takes its replacement (a citation's locator, an extracted unit's locator) and the re-mask
 * of every such column store through. `text`: the value's stored text, given back as it is when nothing changed.
 */
export function storedOrReplaced(
  column: ReplacedColumn,
  value: unknown,
  opts: { after?: unknown; registry?: KnownSecrets; tail?: boolean; text?: string } = {},
): string | null {
  const { text, ...rest } = opts;
  const r = storedJson(value, { ...rest, column });
  if (!r.ok) return replacementOf(column);
  return text !== undefined && r.value === value ? text : JSON.stringify(r.value);
}

/**
 * #297 (PR #346 r5): a piece's segments as stored (`meeting_pieces.segments`) — every write of them and the re-mask
 * alike: their JSON text checked whole; a value only that text holds masked in the words it came from; a segment it
 * still touches replaced (`replacementSegment`); not clean even so, the column's replacement: no segments. Never refused.
 * A chance match of a numeric secret in a segment's times or speaker number (the server's) is not counted.
 * `replaced` (PR #346 r7): the segments the replacement took whole — known from the replacement itself, never from their
 * text (a speaker's own words may well begin with the mask's text).
 */
export function storedSegments<S extends { text?: unknown }>(
  segs: readonly S[],
  registry: KnownSecrets = knownSecrets,
): { segments: S[]; replaced: ReadonlySet<number> } {
  const made = new Set<S>();
  const r = scrubArrayForJson(
    segs,
    (x) => {
      const y = replacementSegment(x);
      made.add(y);
      return y;
    },
    { registry, serverNumbers: SEGMENT_NUMBERS, spec: SEGMENT_SPEC },
  );
  if (!r.ok)
    return { segments: JSON.parse(replacementOf("meeting_pieces.segments")!) as S[], replaced: new Set() };
  return { segments: r.value, replaced: new Set(r.value.flatMap((x, k) => (made.has(x) ? [k] : []))) };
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

/** The items a fallback left out (`undefined`) taken out: the array as it is stored (`scrubArrayForJson`). */
const leftOut = <T>(xs: T[]): T[] =>
  xs.some((x) => x === undefined) ? xs.filter((x) => x !== undefined) : xs;

/**
 * An array column made safe (`scrubForJson`), and when that is refused, each item masked on its own (with `spec`, the
 * spec of one item) and each item a match still touches replaced by `fallback(item)` — the column's approved
 * replacement — again while that changes something (at most `SETTLE_ROUNDS` rounds), the result checked as it will be
 * written. `{ ok: false }`: not even that is clean (the caller refuses the write, or keeps the row for another pass).
 *
 * `first` (#362 C15, design v5 2.0 — a message's place lists): items that are never masked in part, only kept or
 * replaced, and replaced before anything else — a round whose matches touch one replaces only those (a list a mask
 * changes, too), and checks again; only a round that touches none of them replaces the other items it touches. An
 * array with no such item: as without it.
 *
 * A `fallback` that gives `undefined` leaves the item out (#362 review round 8 — a message's internal part): the array
 * each later round checks, and the one given back, are without it — never a `null` in its place, a seam no stored text
 * has.
 */
export function scrubArrayForJson<T>(
  items: readonly T[],
  fallback: (item: T) => T,
  opts: CheckOptions & { first?: (item: T) => boolean } = {},
): JsonCheck<T[]> {
  const registry = opts.registry ?? knownSecrets;
  const numbers = opts.serverNumbers ? { serverNumbers: opts.serverNumbers } : {};
  const item = opts.spec ?? {};
  const wholeCheck: CheckOptions = {
    registry,
    ...numbers,
    spec: {
      ...(item.schema ? { schema: arrayOf(item.schema) } : {}),
      ...(item.free !== undefined ? { free: [item.free] as const } : {}),
    },
  };
  const eachOne = (x: T) => {
    const one = scrubForJson(x, { registry, ...numbers, spec: item });
    return one.ok ? one.value : x;
  };
  if (opts.first && items.some(opts.first))
    return firstReplaced(items, fallback, opts.first, wholeCheck, eachOne, registry, opts.serverNumbers);
  const whole = scrubForJson(items as T[], wholeCheck);
  if (whole.ok) return whole;
  // Each item masked where it can be (keeping its structure), then the items still touched replaced.
  let cur = items.map(eachOne);
  for (let round = 0; round < SETTLE_ROUNDS; round++) {
    const touched = itemsTouched(cur, registry, opts.serverNumbers);
    if (!touched.size) break;
    const next = leftOut(cur.map((x, k) => (touched.has(k) ? fallback(x) : x)));
    if (next.length === cur.length && next.every((x, k) => x === cur[k])) break;
    cur = next;
  }
  const json = JSON.stringify(cur);
  return json === undefined || jsonHolds(json, registry, opts.serverNumbers)
    ? { ok: false }
    : { ok: true, value: cur };
}

/**
 * `scrubArrayForJson` with `first` items in the array: each round masks the array as it does, but a `first` item it
 * would change (masked as a whole array, on its own, or touched by a match left) is replaced instead — and only those
 * that round; the other items a match touches are replaced only in a round that touches no `first` item. Each round
 * replaces at least one item (none is brought back), so it ends.
 */
function firstReplaced<T>(
  items: readonly T[],
  fallback: (item: T) => T,
  first: (item: T) => boolean,
  wholeCheck: CheckOptions,
  eachOne: (x: T) => T,
  registry: KnownSecrets,
  serverNumbers: ReadonlySet<string> | undefined,
): JsonCheck<T[]> {
  let cur = [...items];
  const replaced = (at: readonly number[]) => leftOut(cur.map((x, k) => (at.includes(k) ? fallback(x) : x)));
  for (let round = 0; round < SETTLE_ROUNDS + items.length; round++) {
    const whole = scrubForJson(cur, wholeCheck);
    if (whole.ok) {
      const changed = cur.flatMap((x, k) =>
        first(x) && JSON.stringify(whole.value[k]) !== JSON.stringify(x) ? [k] : [],
      );
      if (!changed.length) return whole;
      cur = replaced(changed);
      continue;
    }
    const each = cur.map(eachOne);
    const changed = cur.flatMap((x, k) => (first(x) && each[k] !== x ? [k] : []));
    if (changed.length) {
      cur = replaced(changed);
      continue;
    }
    cur = each;
    const touched = [...itemsTouched(cur, registry, serverNumbers)];
    if (!touched.length) break;
    const lists = touched.filter((k) => first(cur[k]!));
    cur = replaced(lists.length ? lists : touched);
  }
  const json = JSON.stringify(cur);
  return json === undefined || jsonHolds(json, registry, serverNumbers)
    ? { ok: false }
    : { ok: true, value: cur };
}

/**
 * An MCP tool result's value as the model gets it (#297, C3 — success, error, hint and `echo_time` alike): masked
 * value by value, then checked as the JSON text it becomes; an error result's code is never masked (PR #346 r5,
 * `ERROR_ANSWER`). Undefined: it cannot be sent (the package sends the host's refusal instead, `blockedResult`).
 */
export function toolResultFinal(
  value: unknown,
  opts: { isError?: boolean; registry?: KnownSecrets } = {},
): unknown {
  const registry = opts.registry ?? knownSecrets;
  if (opts.isError && isErrorAnswer(value)) {
    const r = storedJson(value, { spec: ERROR_ANSWER, tail: false, registry });
    return r.ok ? r.value : undefined;
  }
  const checked = scrubForJson(scrubKnownDeep(value, { tail: false, registry }), { registry });
  return checked.ok ? checked.value : undefined;
}

/**
 * A message's parts as they will be stored (`messages.parts`): masked value by value (`scrubParts`, keys kept — with
 * `cache` only what changed since the last save, #155), a part whose masking changed more than its body text or broke
 * its schema (`keptStructure` with `PART_SPEC`) replaced by a `[숨김]` text part, then their JSON text checked whole — with `cache` only from just
 * before where it grew. A value there: masked field by field, a part it still touches replaced the same way
 * (`scrubArrayForJson`). `{ ok: false }`: not even that is clean.
 *
 * An internal part (reasoning, never sent) is never replaced by that public part: one that cannot be kept is left out
 * (#362 review round 7). So storage never adds nor takes away a public part, and each public part's index — the one
 * the answer was streamed with — is the stored message's: one public index for every reader.
 */
export function storedParts(
  parts: MessagePart[],
  opts: { cache?: PartsScrubCache; registry?: KnownSecrets } = {},
): JsonCheck<MessagePart[]> {
  const registry = opts.registry ?? knownSecrets;
  if (!registry.matcher()) return { ok: true, value: parts };
  const once = storedOnce(parts, { ...opts, registry });
  // #362 C15 (design v5 2.0): what is stored is what storing it again gives — a result that changed is checked once
  // more (without the cache: its state follows the text that grows, not this one), until it changes nothing. Parts
  // that changed nothing are given back as they are: no round more.
  if (!once.ok || once.value === parts) return once;
  let cur = once.value;
  for (let round = 0; round < SETTLE_ROUNDS; round++) {
    const again = storedOnce(cur, { registry });
    if (!again.ok) return again;
    if (again.value === cur || JSON.stringify(again.value) === JSON.stringify(cur))
      return { ok: true, value: cur };
    cur = again.value;
  }
  return { ok: false };
}

/**
 * A message's parts masked value by value as `storedParts` masks them (design v5 2.0, A): `scrubParts` with keys
 * kept (with `cache` only what changed since the last save), a part whose masking changed more than its body text or
 * broke its schema replaced by the `[숨김]` text part. What the parts' JSON text is then checked as.
 */
export function storedValues(
  parts: MessagePart[],
  opts: { cache?: PartsScrubCache; registry?: KnownSecrets } = {},
): (MessagePart | undefined)[] {
  const registry = opts.registry ?? knownSecrets;
  const masked = scrubParts(parts, { registry, keys: false, ...(opts.cache ? { cache: opts.cache } : {}) });
  return masked === parts
    ? parts
    : masked.map((p, k) =>
        p === parts[k] || keptStructure(parts[k], p, PART_SPEC) ? p : partReplaced(parts[k]),
      );
}

/** Whether a part is internal (never sent: `publicParts` leaves it out). */
const isInternal = (p: unknown): boolean =>
  !!p && typeof p === "object" && INTERNAL_PART_TYPES.has((p as MessagePart).type);

/**
 * What a part a value touches becomes as stored (#362 review round 7): a public part the `[숨김]` text part, in its
 * place; an internal one nothing — left out (undefined here: `storedOnce` takes it out), never a public part.
 */
const partReplaced = (p: MessagePart | undefined): MessagePart | undefined =>
  p === undefined || isInternal(p) ? undefined : replacementPart();

/** The parts there are (`storedValues` and `partReplaced` leave an internal part they cannot keep undefined). */
const present = (parts: readonly (MessagePart | undefined)[]): MessagePart[] =>
  parts.every((p) => p !== undefined) ? (parts as MessagePart[]) : parts.filter((p) => p !== undefined);

/**
 * One pass of `storedParts`: `storedValues`, then their JSON text checked whole (B) — a place list replaced first, an
 * internal part left out (each round checks the array without it, #362 review round 8). A part left out changes what is
 * next to what: `storedParts` checks the result again.
 */
function storedOnce(
  parts: MessagePart[],
  opts: { cache?: PartsScrubCache; registry: KnownSecrets },
): JsonCheck<MessagePart[]> {
  const { registry } = opts;
  const kept = present(storedValues(parts, opts));
  const json = JSON.stringify(kept);
  const masks = opts.cache
    ? opts.cache.grownMasks("parts", json, registry, false)
    : finalHits(json, registry);
  if (!masks.length) return { ok: true, value: kept };
  const fin = scrubArrayForJson<MessagePart | undefined>(kept, partReplaced, {
    registry,
    spec: PART_SPEC,
    first: isPlaceList,
  });
  return fin.ok ? { ok: true, value: present(fin.value) } : fin;
}

/** What a place list is (#362): the `table` part with its `map` — kept as it is or replaced whole, never in part. */
export const isPlaceList = (p: unknown): p is Extract<MessagePart, { type: "table" }> =>
  !!p && typeof p === "object" && (p as { type?: unknown }).type === "table" && "map" in p;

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
  // PR #346 r6: checked in the form SQLite stores (a lone surrogate as U+FFFD, `wellFormed`; the same positions).
  const wf = wellFormed(text);
  const masks = opts.cache
    ? opts.cache.grownMasks(opts.name ?? "text", wf, registry, true)
    : knownMasks(wf, { registry });
  return masks.length || (wf !== text && knownMasks(text, { registry }).length)
    ? scrubKnown(text, { registry })
    : text;
}
