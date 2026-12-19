import {
  hasMask,
  inKorea,
  placeMapUrl,
  publicParts,
  type MessagePart,
  type PublicPart,
  type StreamEvent,
} from "@agentlee/shared";
import { knownSecrets, scrubKnownDeep, scrubParts, type KnownSecrets } from "../secrets/known.js";
import { finalHits, keptStructure, PART_SPEC, replacementPart } from "../secrets/serialized.js";
import { projectPart, withheldFigure } from "../shares/views.js";

/**
 * A message's place lists (#362) — THE judgement of a list wherever it is written (round 4, the design in the PR):
 * a list is judged once, in every unit it is really written in, and that one result is what each of them holds.
 *
 * The units, each written as it really is (the list where it is in the array, its real neighbours, the real key
 * order — never a boundary no unit has):
 *   1. the message's parts as stored (`messages.parts`, reasoning parts too);
 *   2. the message as the API sends it, in each view it is sent in — its owner, a youth account (web pictures
 *      withheld), a share (no tool output) and a youth viewer of a share (`shares/views.ts`);
 *   3. the list's update event (`part_update` — stored and replayed as the same text).
 *
 * The judgement: the list masked as storage masks a part (by value, a value that ends in a secret's first characters
 * too, keys as they are); its links by the link rule (`linksOf`); the `[숨김]` part (`replacementPart`) when a mask
 * breaks its shape. Then each unit's text is checked for known values: one that touches the list's text makes it the
 * `[숨김]` part — in every unit. Until nothing more changes (a list that became the part changes its neighbours').
 */

/** What a place list is: the `table` part with its `map`. */
export const isPlaceList = (p: unknown): p is Extract<MessagePart, { type: "table" }> =>
  !!p && typeof p === "object" && (p as { type?: unknown }).type === "table" && "map" in p;

/** A stream event that is a place list's update. */
export const isPlaceUpdate = (e: unknown): e is Extract<StreamEvent, { type: "part_update" }> =>
  !!e &&
  typeof e === "object" &&
  (e as { type?: unknown }).type === "part_update" &&
  isPlaceList((e as { part?: unknown }).part);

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

/** A unit's text and the span `[start, end)` each element of `items` has in it: `head` + the array + `tail`. */
function arrayUnit(
  items: readonly unknown[],
  head = "",
  tail = "",
): { text: string; spans: [number, number][] } {
  let text = `${head}[`;
  const spans: [number, number][] = [];
  items.forEach((x, k) => {
    if (k) text += ",";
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

/**
 * The judgement (above): `parts` as stored, `shell` the message around them as the API sends it. `stored`: the parts
 * with each place list as judged (every other part as given — its own rules are `storedParts` and the reads');
 * `served`: the public parts as the owner is sent them — the others masked as read (`scrubParts`), the lists as judged.
 */
export function judgePlaceLists(
  parts: readonly MessagePart[],
  shell: MessageShell,
  registry: KnownSecrets = knownSecrets,
): { stored: MessagePart[]; served: PublicPart[] } {
  const read = scrubParts(publicParts(parts), { registry });
  const lists = parts.flatMap((p, k) => (isPlaceList(p) ? [k] : []));
  if (!lists.length || !registry.matcher()) return { stored: [...parts], served: read };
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
  for (const k of lists) set(k, maskedList(parts[k]!, registry));
  const head = `{${members(shell.before)},"parts":`;
  const tail = `,${members(shell.after)}}`;
  // A list made the `[숨김]` part is final; the others are looked at again with their new neighbours.
  for (let round = 0; round <= lists.length; round++) {
    const open = lists.filter((k) => isPlaceList(stored[k]));
    if (!open.length) break;
    const hidden = new Set<number>();
    const unit = arrayUnit(stored);
    const storedHits = finalHits(unit.text, registry);
    for (const k of open) if (touches(storedHits, unit.spans[k]!)) hidden.add(k);
    const texts = new Set<string>();
    for (const view of VIEWS) {
      const u = arrayUnit(view(served), head, tail);
      if (texts.has(u.text)) continue;
      texts.add(u.text);
      const hits = finalHits(u.text, registry);
      for (const k of open) if (touches(hits, u.spans[publicAt[k]!]!)) hidden.add(k);
    }
    for (const k of open) {
      const e = eventUnit(shell.before.id, publicAt[k]!, stored[k]);
      if (touches(finalHits(e.text, registry), e.span)) hidden.add(k);
    }
    if (!hidden.size) break;
    for (const k of hidden) set(k, replacementPart());
  }
  return { stored, served };
}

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
