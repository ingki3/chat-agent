import { placeQuery } from "@agentlee/shared";
import { MAP_PLACES_SKILL, type BundledSkill, type SkillSpec } from "@agentlee/mcp-tools/skills";
import type { SkillResult } from "@agentlee/mcp-tools";
import { maskSkillOutput, type SkillRunner } from "../mcp/service.js";

/**
 * SYNTHETIC place searches for the FakeRuntime mode and tests (#362) — never Naver. The scripted `map-places-skill`
 * answers a few fixed scenes, picked by the search words, with documents in the shape `scripts/map_places.py` prints
 * (its success and its error documents alike): no python, no key, no network. The server takes them through the same
 * checks as the real skill's (`SkillSpec.placeList`). Places are made-up names at fixed points near 서울역.
 */

type Doc = Record<string, unknown>;
const place = (o: Partial<Record<string, unknown>>): Doc => ({
  name: "",
  category: "",
  address: "",
  roadAddress: "",
  lat: null,
  lng: null,
  mapUrl: null,
  link: null,
  ...o,
});
const ok = (query: string, places: Doc[]): Doc => ({
  ok: true,
  command: "search",
  provider: "naver_local_search",
  query,
  sort: "relevance",
  total: places.length,
  count: places.length,
  places,
  warnings: [],
});
const fail = (error: string, status?: number): Doc => ({
  ok: false,
  error,
  message: "합성 실패",
  ...(status === undefined ? {} : { status }),
});

/** The three places of the ordinary scene: two with coordinates, one without (`mapx`·`mapy` missing). */
export const FIXTURE_PLACES = [
  place({
    name: "합성 카페 역앞점",
    category: "카페,디저트",
    address: "서울특별시 중구 합성동 1-1",
    roadAddress: "서울특별시 중구 합성대로 1",
    lat: 37.5547,
    lng: 126.9707,
    // The provider's own links: never shown, never carried (#362 C1) — the server makes the link.
    mapUrl: "https://map.naver.com/p/search/provider-map-link",
    link: "https://provider-home.example/cafe",
  }),
  place({
    name: "합성 서점",
    category: "서점",
    address: "서울특별시 용산구 예시동 2-2",
    roadAddress: "서울특별시 용산구 예시로 22",
    lat: 37.5512,
    lng: 126.9688,
  }),
  place({
    name: "합성 빵집",
    category: "베이커리",
    address: "서울특별시 중구 합성동 3-3",
    roadAddress: "",
  }),
];

/** Odd values the server must clean or refuse (#362 C9): the skill has already turned the raw coordinates. */
const ODD_PLACES = [
  place({
    name: "<b>합성</b> &amp; 가게\u0007​ 이름",
    category: "음식점&gt;한식",
    address: "서울특별시 중구 합성동 4-4",
    lat: 37.55,
    lng: 140.1, // outside Korea
    mapUrl: "https://www.google.com/maps/search/?api=1&query=35.6812%2C139.7671", // well formed, another place
    link: "javascript:alert(1)",
  }),
  place({ name: "가".repeat(130), address: "나".repeat(230), lat: "37.5", lng: "126.9" }),
  place({ name: "", address: "", roadAddress: "", lat: 37.55, lng: 126.97 }), // nothing to search for: not listed
  place({ name: "합성 여섯 곳 1", lat: 37.551, lng: 126.971 }),
  place({ name: "합성 여섯 곳 2", lat: 37.552, lng: 126.972 }),
  place({ name: "합성 여섯 곳 3", lat: 37.553, lng: 126.973 }),
  place({ name: "합성 여섯 곳 4", lat: 37.554, lng: 126.974 }),
  place({ name: "합성 여섯 곳 5", lat: 37.555, lng: 126.975 }),
];

/** The scenes, by the search words the FakeRuntime's `/places <words>` (and `/places-pick`, `/places-only`) sends. Any other words: the ordinary scene. */
export const PLACE_SCENES: Readonly<Record<string, Doc>> = {
  "좌표 없는 장소": ok("좌표 없는 장소", [
    place({ name: "합성 좌표 없는 곳 1", category: "카페", roadAddress: "서울특별시 중구 합성대로 5" }),
    place({ name: "합성 좌표 없는 곳 2", address: "서울특별시 중구 합성동 6-6" }),
  ]),
  "없는 장소": ok("없는 장소", []),
  // The second search of `/places-pick` (#429): other places than the ordinary scene's.
  "다른 동네": ok("다른 동네", [
    place({
      name: "합성 다른 동네 찻집",
      category: "카페",
      address: "서울특별시 종로구 예시동 7-7",
      roadAddress: "서울특별시 종로구 예시로 7",
      lat: 37.5721,
      lng: 126.9794,
    }),
    place({ name: "합성 다른 동네 분식", category: "분식", address: "서울특별시 종로구 예시동 8-8" }),
  ]),
  "이상한 값": ok("이상한 값", ODD_PLACES),
  "실패 401": fail("http_error", 401),
  "실패 403": fail("http_error", 403),
  "실패 429": fail("http_error", 429),
  "실패 500": fail("http_error", 500),
  "실패 시간 초과": fail("timeout"),
  "실패 연결": fail("network_error"),
  "실패 형식": fail("malformed_response"),
  "실패 키 없음": fail("missing_credentials"),
};

/** The scripted output for `query` (the ordinary scene unless one is named). */
export function fixturePlaceOutput(query: string): Doc {
  return Object.hasOwn(PLACE_SCENES, query) ? PLACE_SCENES[query]! : ok(query, FIXTURE_PLACES);
}

/**
 * The scripted place search for the FakeRuntime mode: the same definition as the real skill (name, description, input,
 * `placeList`) as a skill without a process — no files, hosts or secrets — and its runner.
 */
export function fixturePlacesSkill(): { skill: BundledSkill; run: SkillRunner } {
  const spec: SkillSpec = { ...MAP_PLACES_SKILL, kind: "node", files: [], hosts: [], secrets: [] };
  const skill: BundledSkill = {
    ...spec,
    dir: "/fixture/map-places-skill",
    entry: "/fixture/map-places-skill/none",
  };
  // Through the runner's own masking order (`maskSkillOutput`) as the document the skill would print — no secret of
  // its own here, every secret the server knows masked as for a real run.
  const run: SkillRunner = async (_skill, input): Promise<SkillResult> =>
    maskSkillOutput(JSON.stringify(fixturePlaceOutput(placeQuery(input.query) ?? "")), []);
  return { skill, run };
}
