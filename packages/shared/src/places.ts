import { z } from "zod";
import { REDACTED, SKILL_REDACTED } from "./redact.js";
import { localParts } from "./zoned-time.js";

/**
 * Places in an answer (#362; docs/decisions/answer-components.md, entry `map`). The places the answer recommends — chosen
 * among its searches' results as the server checked them (#429) — are shown as a numbered list — name, category, address and a Google Maps link per place — with, where
 * coordinates are known, numbered pins on a Naver map drawn in an isolated frame (`/map-frame`). The message keeps
 * them as a `table` part with the optional `map` field: a build without the field drops it and shows the table.
 *
 * Every value here is the server's own: the provider's strings cleaned again, coordinates checked, and the links made
 * from those — never the provider's links (#362 plan review: a well-formed link could point at another place).
 */

export const PLACE_LIMITS = {
  /** Places of one list (the provider's limit too). */
  perList: 5,
  /** Lists of one answer: the places it recommends, chosen once (#429). */
  perAnswer: 1,
  /** Searches of one answer: the skill's calls per run (`maxCallsPerRun`). */
  searches: 6,
  /** The search words, after the spaces are folded. */
  query: 100,
  name: 100,
  category: 100,
  address: 200,
  /** The name and address a link without coordinates searches for. */
  mapQuery: 150,
} as const;

/** Korea, in degrees (edges included): the only coordinates a pin is drawn at. */
export const KOREA_BOX = { latMin: 33, latMax: 39, lngMin: 124, lngMax: 132 } as const;

export const PLACE_PROVIDER = "naver_local_search" as const;
/** The source line under a list ("출처: 네이버 지역 검색 · 기준: …"). */
export const PLACE_SOURCE_LABEL = "네이버 지역 검색";

/** Google Maps URLs' keyless search action (the documented form: `?api=1&query=…`). */
const MAP_SEARCH = "https://www.google.com/maps/search/";

/** One place of a list as the server keeps it until the answer has it. */
export type CheckedPlace = {
  name: string;
  category: string;
  address: string;
  roadAddress: string;
  lat: number | null;
  lng: number | null;
};

/** One pin of a list, row by row: its coordinates (or none) and the server's link. */
export const PlaceMapPin = z.object({
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  url: z.string(),
});
/** The `map` field of a place list's `table` part. */
export const PlaceMap = z.object({
  provider: z.literal(PLACE_PROVIDER),
  places: z.array(PlaceMapPin).max(PLACE_LIMITS.perList),
});
export type PlaceMap = z.infer<typeof PlaceMap>;

/** Finite numbers inside `KOREA_BOX`. */
export function inKorea(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= KOREA_BOX.latMin &&
    lat <= KOREA_BOX.latMax &&
    lng >= KOREA_BOX.lngMin &&
    lng <= KOREA_BOX.lngMax
  );
}

/** A map, not an object: a reference's name never reaches `Object.prototype`. */
const ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

/** HTML character references in a provider's string: the named five (and `nbsp`) and numeric ones. */
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code =
        body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : "";
    }
    return ENTITIES.get(body.toLowerCase()) ?? whole;
  });
}

/** Control characters become spaces, format characters (zero width, bidi) go. */
const CONTROL = /\p{Cc}/gu;
const FORMAT = /\p{Cf}/gu;
/** Either kind, for a yes/no question (no `g`: no state between calls). */
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

/**
 * A provider's string as plain text: tags (`<b>`) out, character references decoded (tags spelled with them, such as
 * `&lt;b&gt;`, stay text), control and format characters out, spaces folded, at most `max` characters.
 */
export function cleanPlaceText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  const text = decodeEntities(v.slice(0, max * 8).replace(/<\/?[A-Za-z][A-Za-z0-9]*(?:\s[^<>]*)?\/?>/g, ""))
    .replace(CONTROL, " ")
    .replace(FORMAT, "");
  return [...text.split(/\s+/).join(" ").trim()].slice(0, max).join("").trimEnd();
}

/**
 * The search words of a place search as the skill takes them (#362 plan review): no control or format character,
 * spaces folded, 1–`PLACE_LIMITS.query` characters. Undefined: refused.
 */
export function placeQuery(v: unknown): string | undefined {
  if (typeof v !== "string" || CONTROL_OR_FORMAT.test(v)) return undefined;
  const q = v.split(/\s+/).join(" ").trim();
  return q && [...q].length <= PLACE_LIMITS.query ? q : undefined;
}

/** Whether a text holds a mask — the registry's (`REDACTED`) or the skill runner's own (`SKILL_REDACTED`). */
export const hasMask = (t: string) => t.includes(REDACTED) || t.includes(SKILL_REDACTED);

/** One mask for the screen: the skill runner's own marker shown as the registry's (#362 C15). */
export const oneMask = (t: string) => t.split(SKILL_REDACTED).join(REDACTED);

const degrees = (v: number) => v.toFixed(7);

/** Where the first mask in `t` starts (`hasMask`'s two markers), or Infinity: none. */
function firstMask(t: string): number {
  const at = [t.indexOf(REDACTED), t.indexOf(SKILL_REDACTED)].filter((k) => k >= 0);
  return at.length ? Math.min(...at) : Infinity;
}

/**
 * The server's link for a place (`placeMapUrl`): its coordinates when it has them, else its name and address — the
 * same rule whether or not any place of the list has coordinates. Null: nothing to search for (such a place is not
 * listed).
 */
export function placeMapUrl(
  p: Pick<CheckedPlace, "lat" | "lng" | "name" | "address" | "roadAddress">,
): string | null {
  let query: string;
  if (p.lat !== null && p.lng !== null && inKorea(p.lat, p.lng))
    query = `${degrees(p.lat)},${degrees(p.lng)}`;
  else {
    const words = [p.name, p.roadAddress || p.address].filter(Boolean).join(" ");
    // The words the link searches for — the first 150 characters — decided first (#362 round 3). A mask that starts
    // in them makes no link (C15: the mask is nothing to search for, and a link never carries it); one past them
    // leaves the link, as a secret registered after the answer leaves it (its stored link never held those words).
    const used = [...words].slice(0, PLACE_LIMITS.mapQuery).join("");
    if (firstMask(words) < used.length) return null;
    query = used.trim();
    if (!query) return null;
  }
  return `${MAP_SEARCH}?${new URLSearchParams({ api: "1", query }).toString()}`;
}

/**
 * Whether `url` is a link the server makes (`placeMapUrl`) — the only kind the screen shows as a link. One a known
 * secret was masked in (`[숨김]`, #362 C15) is not: the row then has no link.
 */
export function isPlaceMapUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length > 2000 || hasMask(url)) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.host !== "www.google.com" || u.pathname !== "/maps/search/") return false;
  if (u.username || u.password || u.hash) return false;
  const keys = [...u.searchParams.keys()];
  const query = u.searchParams.get("query");
  return (
    keys.length === 2 &&
    keys[0] === "api" &&
    keys[1] === "query" &&
    u.searchParams.get("api") === "1" &&
    !!query &&
    !hasMask(query)
  );
}

/** "2026-12-19 14:03 KST": when the server got the list. */
export function placeAsOf(ms: number): string {
  const p = localParts(ms, "Asia/Seoul");
  const two = (n: number) => String(n).padStart(2, "0");
  return `${p.y}-${two(p.m)}-${two(p.d)} ${two(p.hh)}:${two(p.mm)} KST`;
}

/** The columns of a place list's table — what a build without the `map` field shows. */
export const PLACE_COLUMNS = [
  { key: "n", label: "번호" },
  { key: "name", label: "이름" },
  { key: "category", label: "분류" },
  { key: "address", label: "주소" },
] as const;

/**
 * A place list as the `table` part of an answer: one row per place (its number, name, category, road address or else
 * the lot address) and the `map` field with each row's coordinates and the server's link.
 */
export function placeTablePart(places: readonly CheckedPlace[], asOf: string) {
  const shown = places.slice(0, PLACE_LIMITS.perList);
  return {
    type: "table" as const,
    columns: PLACE_COLUMNS.map((c) => ({ ...c })),
    rows: shown.map((p, i) => ({
      n: i + 1,
      name: p.name,
      category: p.category,
      address: p.roadAddress || p.address,
    })),
    source: PLACE_SOURCE_LABEL,
    asOf,
    map: {
      provider: PLACE_PROVIDER,
      places: shown.map((p) => ({ lat: p.lat, lng: p.lng, url: placeMapUrl(p) ?? "" })),
    },
  };
}

/** The map frame's page (#362, apps/server/src/map-frame.ts): a sandboxed frame of its own, Naver's map inside. */
export const MAP_FRAME_PATH = "/map-frame";
/**
 * The messages between the app and the map frame: the frame's four states (the app accepts nothing else from it) and
 * the app's two messages (the pins — numbers and coordinates only — and whether the map may be moved).
 */
export const MAP_MESSAGES = {
  ready: "agentlee:map-ready",
  loaded: "agentlee:map-loaded",
  failed: "agentlee:map-failed",
  unavailable: "agentlee:map-unavailable",
  places: "agentlee:map-places",
  interact: "agentlee:map-interact",
} as const;
/** How long the app waits for the map, from the moment its box is first on screen (#362 C4). */
export const MAP_TIMEOUT_MS = 10_000;

/** The pins a list's map draws: the rows with coordinates, by their number. */
export function placePins(map: PlaceMap): { n: number; lat: number; lng: number }[] {
  return map.places.flatMap((p, i) =>
    p.lat !== null && p.lng !== null && inKorea(p.lat, p.lng) ? [{ n: i + 1, lat: p.lat, lng: p.lng }] : [],
  );
}
