import {
  hasMask,
  inKorea,
  placeMapUrl,
  publicParts,
  type MessagePart,
  type PublicPart,
  type StreamEvent,
} from "@agentlee/shared";
import {
  knownSecrets,
  PartsScrubCache,
  scrubKnownDeep,
  scrubParts,
  type KnownSecrets,
} from "../secrets/known.js";
import {
  finalHits,
  isPlaceList,
  keptStructure,
  PART_SPEC,
  replacementPart,
  storedJson,
  storedParts,
  storedValues,
  type JsonCheck,
} from "../secrets/serialized.js";
import { projectPart, withheldFigure } from "../shares/views.js";

/**
 * A message's place lists (#362) — THE judgement of a list wherever it is written (round 4, the design in the PR):
 * a list is judged once, in every unit it is really written in, and that one result is what each of them holds.
 *
 * The units, each written as it really is (the list where it is in the array, its real neighbours, the real key
 * order — never a boundary no unit has), and only the units that are really there:
 *   1. the message's parts as stored (`messages.parts`, reasoning parts too);
 *   2. the message as the API sends it, in each view it is sent in — its owner, a youth account (web pictures
 *      withheld), a share (no tool output) and a youth viewer of a share (`shares/views.ts`);
 *   3. the list's update event (`part_update` — stored and replayed as the same text) — only where its message has
 *      one a replay can still send (round 5: a fork's copy has none, nor an answer whose run's events expired).
 *
 * The judgement: the list masked as storage masks a part (by value, a value that ends in a secret's first characters
 * too, keys as they are); its links by the link rule (`linksOf`); the `[숨김]` part (`replacementPart`) when a mask
 * breaks its shape. Then each unit's text is checked for known values: one that touches the list's text makes it the
 * `[숨김]` part — in every unit. Until nothing more changes (a list that became the part changes its neighbours').
 *
 * Stored lists are judged already (every writer judges: a new message, an answer as it ends, a restart, the background
 * rescrub). So a reader looks only for the values not yet applied to every row (`look`, round 5 — the rescrub's
 * pending values): nothing changes with those, the stored parts are the judgement; else everything is judged again.
 */

/** What a place list is: the `table` part with its `map` (`secrets/serialized.ts`, which replaces it first). */
export { isPlaceList };

/** A stream event that is an update of a part (`part_update`) — of a place list's slot or another's (`isPlaceSlot`). */
export const isPartUpdate = (e: unknown): e is Extract<StreamEvent, { type: "part_update" }> =>
  !!e &&
  typeof e === "object" &&
  (e as { type?: unknown }).type === "part_update" &&
  typeof (e as { partIndex?: unknown }).partIndex === "number" &&
  !!(e as { part?: unknown }).part;

/** Whether a stored part's text may be a place list: what the background rescrub looks for in a raw row. */
export const PLACE_LIST_MARK = '"map":{"provider":';

/** The message as the API sends it, around its parts: `toMessage`'s fields before and after them, in its order. */
export type MessageShell = {
  before: Record<string, unknown> & { id: string };
  after: Record<string, unknown>;
};

/**
 * The link rule (#362 rounds 3–4, as `placeMapUrl` makes a link): a row whose link searches its name and address (no
 * coordinates in Korea) has none when, masked, its words have a mask in the link's 150 characters; any link a mask
 * touched has none. Never a link brought back — only taken away (`""`, as when none was made).
 */
function linksOf(list: Extract<MessagePart, { type: "table" }>): Extract<MessagePart, { type: "table" }> {
  const map = list.map!;
  let changed = false;
  const places = map.places.map((pl, k) => {
    if (pl.url === "") return pl;
    const row = list.rows[k];
    const fromWords = !(pl.lat !== null && pl.lng !== null && inKorea(pl.lat, pl.lng));
    const words = (v: unknown) => (typeof v === "string" ? v : "");
    const dead =
      hasMask(pl.url) ||
      (fromWords &&
        placeMapUrl({
          lat: null,
          lng: null,
          name: words(row?.name),
          address: words(row?.address),
          roadAddress: "",
        }) === null);
    if (!dead) return pl;
    changed = true;
    return { ...pl, url: "" };
  });
  return changed ? { ...list, map: { ...map, places } } : list;
}

/** A place list masked as storage masks it, its links by the link rule; the `[숨김]` part when its shape breaks. */
function maskedList(p: MessagePart, registry: KnownSecrets): MessagePart {
  const masked = scrubKnownDeep(p, { registry, keys: false });
  if (masked !== p && !keptStructure(p, masked, PART_SPEC)) return replacementPart();
  return isPlaceList(masked) ? linksOf(masked) : replacementPart();
}

/**
 * A unit's text and the span `[start, end)` each element of `items` has in it: `head` + the array + `tail`. An
 * undefined element is not in it (an internal part storage leaves out, `storedValues`): an empty span where it was.
 */
function arrayUnit(
  items: readonly unknown[],
  head = "",
  tail = "",
): { text: string; spans: [number, number][] } {
  let text = `${head}[`;
  const spans: [number, number][] = [];
  let first = true;
  items.forEach((x) => {
    if (x === undefined) {
      spans.push([text.length, text.length]);
      return;
    }
    if (!first) text += ",";
    first = false;
    const json = JSON.stringify(x) ?? "null";
    spans.push([text.length, text.length + json.length]);
    text += json;
  });
  return { text: `${text}]${tail}`, spans };
}

/** An object's members as JSON text, without its braces (`{"a":1}` → `"a":1`). */
const members = (o: Record<string, unknown>) => JSON.stringify(o).slice(1, -1);

/** The views a message's parts are sent in (the owner's first): each a function of the owner's public parts. */
const VIEWS: ((parts: PublicPart[]) => readonly unknown[])[] = [
  (parts) => parts,
  (parts) => parts.map(withheldFigure),
  (parts) => parts.map((p) => projectPart(p, () => false)),
  (parts) => parts.map((p) => projectPart(p, () => true)),
];

/** The update event of the list at public index `at` of message `id`, as stored and replayed, around `part`. */
const eventUnit = (id: string, at: number, part: unknown) => {
  const head = `{"type":"part_update","messageId":${JSON.stringify(id)},"partIndex":${at},"part":`;
  const json = JSON.stringify(part);
  return { text: `${head}${json}}`, span: [head.length, head.length + json.length] as [number, number] };
};

const touches = (hits: readonly [number, number][], [a, b]: [number, number]) =>
  hits.some(([x, y]) => x < b && y > a);

/** What a judgement is told about the message: its update events, and the values to look for first. */
export type PlaceJudging = {
  /**
   * The public indices of the message's parts that have an update event a replay can still send (round 5) — or how to
   * find them (asked only when a list is judged).
   */
  events: ReadonlySet<number> | (() => ReadonlySet<number>);
  /** Every value known (default: the registry). */
  registry?: KnownSecrets;
  /**
   * The values not yet applied to every stored row: judged with these first, and with every value only when one of
   * them matches anything of the message (the stored lists are judged already). Absent: judged with every value.
   */
  look?: KnownSecrets | undefined;
  /**
   * A live answer's scans (design v4–v5 2.4), saved again and again: each unit scanned from where it grew — the same
   * result as a whole scan (`knownMasksFrom`'s contract: none found there is none found by `finalHits`; one found, the
   * unit is read whole by `finalHits`). Absent: every unit scanned whole.
   */
  scan?: PlaceScan;
};

/**
 * #362 design v5 2.4: what a live answer's judgement keeps from one save to the next — `stored`: the stored form's
 * (`storedParts` uses it too, so the stored array's text is scanned once a save, as the judgement's unit and as
 * storage's check); `read`: the read form's and the views'.
 */
export type PlaceScan = { stored: PartsScrubCache; read: PartsScrubCache };
export const newPlaceScan = (): PlaceScan => ({ stored: new PartsScrubCache(), read: new PartsScrubCache() });

type Judged = {
  stored: MessagePart[];
  served: PublicPart[];
  /** Whether a list was changed (masked, a link taken away, or made the `[숨김]` part). */
  changed: boolean;
  /**
   * Whether the registry matched anything of the message (design v3 2.3): a part its read masking changed (a list's
   * neighbour too), a list its stored masking changed, or a value in a unit — the stored array, a view, an event —
   * wherever it is, the list's text or not.
   */
  hit: boolean;
};

/**
 * The judgement (above): `parts` as stored, `shell` the message around them as the API sends it. `stored`: the parts
 * with each place list as judged (every other part as given — its own rules are `storedParts` and the reads');
 * `served`: the public parts as the owner is sent them — the others masked as read (`scrubParts`), the lists as judged;
 * `changed`: whether a list was changed (masked, a link taken away, or made the `[숨김]` part).
 */
export function judgePlaceLists(
  parts: readonly MessagePart[],
  shell: MessageShell,
  o: PlaceJudging,
): { stored: MessagePart[]; served: PublicPart[]; changed: boolean } {
  const registry = o.registry ?? knownSecrets;
  if (o.look && o.look !== registry && !judge(parts, shell, o.look, o.events).hit)
    return { stored: [...parts], served: scrubParts(publicParts(parts), { registry }), changed: false };
  return judge(parts, shell, registry, o.events, o.scan);
}

/**
 * #362 design v3 2.3 — a stored message's public parts as every reader is sent them (`ConversationStore.read`: the
 * API, a message's versions, a run's start, a share, the replay): each part masked as read (`scrubParts`) and each
 * place list (① — stored as a list) as stored: stored lists are the judgement (every writer judges). Only when a value
 * not yet applied to every stored row (`look`) matches anything of the message is it judged again, with every value
 * (`judgePlaceLists`). A `[숨김]` text where a list was is any other part: as read.
 */
export function servedParts(
  parts: readonly MessagePart[],
  shell: MessageShell,
  o: PlaceJudging,
): PublicPart[] {
  const registry = o.registry ?? knownSecrets;
  const shown = publicParts(parts);
  const read = scrubParts(shown, { registry });
  if (!parts.some(isPlaceList)) return read;
  if (o.look && (o.look === registry || judge(parts, shell, o.look, o.events).hit))
    return judge(parts, shell, registry, o.events).served;
  const out = read === shown ? [...shown] : [...read];
  let at = 0;
  for (const p of parts) {
    if (p.type === "reasoning") continue;
    if (isPlaceList(p)) out[at] = p;
    at++;
  }
  return out;
}

function judge(
  parts: readonly MessagePart[],
  shell: MessageShell,
  registry: KnownSecrets,
  eventsOf: PlaceJudging["events"],
  scan?: PlaceScan,
): Judged {
  const shown = publicParts(parts);
  const read = scrubParts(shown, { registry, ...(scan ? { cache: scan.read } : {}) });
  const lists = parts.flatMap((p, k) => (isPlaceList(p) ? [k] : []));
  if (!lists.length || !registry.matcher())
    return { stored: [...parts], served: read, changed: false, hit: read !== shown };
  let hit = read !== shown;
  let events: ReadonlySet<number> | undefined;
  // Each part's index among the public ones (a list is never a reasoning part).
  const publicAt: number[] = [];
  let n = 0;
  for (const p of parts) publicAt.push(p.type === "reasoning" ? -1 : n++);
  const stored = [...parts];
  const served = [...read];
  const set = (k: number, part: MessagePart) => {
    stored[k] = part;
    served[publicAt[k]!] = part as PublicPart;
  };
  for (const k of lists) {
    const masked = maskedList(parts[k]!, registry);
    if (masked !== parts[k]) hit = true;
    set(k, masked);
  }
  const head = `{${members(shell.before)},"parts":`;
  const tail = `,${members(shell.after)}}`;
  // A unit's matches: as `finalHits` finds them — with a live answer's scans, none when none is found from where the
  // unit grew (`grownMasks`, its fixed end after the parts not part of the prefix it keeps).
  const hitsOf = (cache: PartsScrubCache | undefined, name: string, text: string, fixedTail: number) =>
    cache && !cache.grownMasks(name, text, registry, false, fixedTail).length
      ? []
      : finalHits(text, registry);
  // Design v5 2.1: the stored array as storage writes it — every other part masked as storage masks it (a reasoning
  // part with the reasoning before and after it too), the lists as judged: a value a neighbour's mask makes at a
  // list's edge is found here, before storage would find it.
  const base = storedValues([...parts], { registry, ...(scan ? { cache: scan.stored } : {}) });
  // A list made the `[숨김]` part is final; the others are looked at again with their new neighbours.
  for (let round = 0; round <= lists.length; round++) {
    const open = lists.filter((k) => isPlaceList(stored[k]));
    if (!open.length) break;
    const hidden = new Set<number>();
    const unit = arrayUnit(base.map((p, k) => (lists.includes(k) ? stored[k]! : p)));
    // The name storage's own check uses (`storedParts`): the same text, scanned once.
    const storedHits = hitsOf(scan?.stored, "parts", unit.text, 0);
    if (storedHits.length) hit = true;
    for (const k of open) if (touches(storedHits, unit.spans[k]!)) hidden.add(k);
    const texts = new Set<string>();
    for (const [v, view] of VIEWS.entries()) {
      const u = arrayUnit(view(served), head, tail);
      if (texts.has(u.text)) continue;
      texts.add(u.text);
      const hits = hitsOf(scan?.read, `view${v}`, u.text, tail.length + 1);
      if (hits.length) hit = true;
      for (const k of open) if (touches(hits, u.spans[publicAt[k]!]!)) hidden.add(k);
    }
    events ??= typeof eventsOf === "function" ? eventsOf() : eventsOf;
    for (const k of open) {
      // Only an update the message really has (round 5): none in a fork's copy, none once its run's events expired.
      if (!events.has(publicAt[k]!)) continue;
      const e = eventUnit(shell.before.id, publicAt[k]!, stored[k]);
      const hits = finalHits(e.text, registry);
      if (hits.length) hit = true;
      if (touches(hits, e.span)) hidden.add(k);
    }
    if (!hidden.size) break;
    for (const k of hidden) set(k, replacementPart());
  }
  return { stored, served, changed: lists.some((k) => stored[k] !== parts[k]), hit };
}

/**
 * #362 design v5 2.4 (steps 1–3): a message's parts as committed — the judgement (`judgePlaceLists`, which changes
 * only its place lists) and storage (`storedParts`, computed: nothing written) together, again while either changes
 * something: their common fixed point, so what is stored is what every reader's judgement gives. It ends within
 * h + 2 rounds (h: the lists open at the start): neither opens a list (the judgement only hides one; storage keeps it
 * or replaces it whole, `scrubArrayForJson`'s `first`), and a round that hides none is storage's result, which stored
 * again is itself (`storedParts`, by its own check) — the judgement then changes nothing either. `{ ok: false }`:
 * storage could not make them clean (nothing to write), or — never, by the above — the rounds ran out (`capped`).
 */
export function placesStored(
  parts: MessagePart[],
  shell: MessageShell,
  o: { events: PlaceJudging["events"]; registry?: KnownSecrets; scan?: PlaceScan },
): JsonCheck<MessagePart[]> & { capped?: true } {
  const registry = o.registry ?? knownSecrets;
  const opts = { events: o.events, registry, ...(o.scan ? { scan: o.scan } : {}) };
  const open = parts.filter(isPlaceList).length;
  let cur = parts;
  for (let round = 0; round < open + 2; round++) {
    const judged = judgePlaceLists(cur, shell, opts).stored;
    // Storage's own result that the judgement leaves as it is: stored again, it is itself.
    if (round && judged.every((p, k) => p === cur[k])) return { ok: true, value: cur };
    const s = storedParts(judged, { registry, ...(o.scan ? { cache: o.scan.stored } : {}) });
    if (!s.ok) return s;
    if (s.value === judged || JSON.stringify(s.value) === JSON.stringify(judged))
      return { ok: true, value: s.value };
    cur = s.value;
  }
  return { ok: false, capped: true };
}

/**
 * A place list's `part_update` as stored (#362 rounds 4–5): its part the one its message holds (`part`), the event
 * checked as a new event is (`storedJson` as `RunManager.emit`: the schema, no known value left). An event whose text
 * holds a value with that part (one no replay sends any more — its run's events expired) holds the `[숨김]` part;
 * null only when not even that is clean (the event's own fields hold the value) — then it is left out.
 */
export function placeUpdateAsStored(
  data: Extract<StreamEvent, { type: "part_update" }>,
  part: MessagePart,
  registry: KnownSecrets = knownSecrets,
): string | null {
  for (const p of [part, replacementPart()]) {
    const fin = storedJson({ ...data, part: p }, { column: "run_events.data", tail: false, registry });
    if (fin.ok) return JSON.stringify(fin.value);
  }
  return null;
}

/**
 * #362 design v3 2.2: whether a stored update event is of a place list's slot — by what the slot was, never by what
 * its part looks like now: its own part is a list (②), or its message's part there, as stored, is (①). A `[숨김]` text
 * is neither (any part masked whole is one).
 */
export const isPlaceSlot = (
  e: Extract<StreamEvent, { type: "part_update" }>,
  stored: readonly PublicPart[] | undefined,
): boolean => isPlaceList(e.part) || isPlaceList(stored?.[e.partIndex]);

/**
 * A place list's update event judged on its own (#362 round 4): when its message does not hold the list (yet — a
 * stream replayed before the answer was saved). The list masked as `judgePlaceLists` masks it, then its event unit.
 */
export function judgedUpdatePart(
  e: Extract<StreamEvent, { type: "part_update" }>,
  registry = knownSecrets,
): MessagePart {
  if (!registry.matcher()) return e.part;
  const part = maskedList(e.part, registry);
  if (!isPlaceList(part)) return part;
  const u = eventUnit(e.messageId, e.partIndex, part);
  return touches(finalHits(u.text, registry), u.span) ? replacementPart() : part;
}
