import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  placeTablePart,
  REDACTED,
  SKILL_REDACTED,
  type CheckedPlace,
  type PublicPart,
} from "@agentlee/shared";
import { Parts } from "../src/chat/Parts.js";

/**
 * 답변의 장소 목록 (#362 C1, C4 (e), C9, C15 on the screen's side; #367 T4): a `table` part with `map` is drawn as the
 * numbered place list — every row's name, category and address, '지도에서 보기' only for the server's Google Maps
 * link, the source line — and the map's box only where a place has coordinates. A table without `map` is drawn as
 * before.
 */

const place = (o: Partial<CheckedPlace> = {}): CheckedPlace => ({
  name: "합성 카페",
  category: "카페",
  address: "서울특별시 중구 예시동 1-1",
  roadAddress: "서울특별시 중구 예시로 1",
  lat: 37.5547,
  lng: 126.9707,
  ...o,
});

const render = (parts: PublicPart[]) =>
  renderToStaticMarkup(createElement(Parts, { parts, streaming: false }));
const AS_OF = "2026-12-19 10:00 KST";

describe("the place list", () => {
  it("rows by number with name, category, road address and a Google Maps link in a new tab; the source line", () => {
    const part = placeTablePart(
      [place(), place({ name: "합성 서점", category: "서점", lat: null, lng: null, roadAddress: "" })],
      AS_OF,
    );
    const html = render([part]);
    expect(html).toContain('data-testid="place-list"');
    expect(html.match(/data-testid="place-row"/g)).toHaveLength(2);
    expect(html).toContain("합성 카페");
    expect(html).toContain("서울특별시 중구 예시로 1");
    // No road address: the lot address.
    expect(html).toContain("서울특별시 중구 예시동 1-1");
    const links = [...html.matchAll(/<a [^>]*data-testid="place-link"[^>]*>/g)].map((m) => m[0]);
    expect(links).toHaveLength(2);
    for (const a of links) {
      expect(a).toContain('href="https://www.google.com/maps/search/?api=1&amp;query=');
      expect(a).toContain('target="_blank"');
      expect(a).toContain('rel="noopener noreferrer"');
    }
    // The link's name says which place (#367 T4).
    expect(links[0]).toContain('aria-label="합성 카페 지도에서 보기"');
    expect(links[1]).toContain('aria-label="합성 서점 지도에서 보기"');
    expect(html).toContain("출처: 네이버 지역 검색 · 기준: 2026-12-19 10:00 KST");
    // A place with coordinates: the map's box, not yet loaded (it loads when first on screen — C2).
    expect(html).toContain('data-testid="place-map"');
    expect(html).toContain('data-state="idle"');
    expect(html).not.toContain("<iframe");
  });

  it("no place with coordinates: no map box, no frame — the list and its links only (C4 (e))", () => {
    const html = render([placeTablePart([place({ lat: null, lng: null })], AS_OF)]);
    expect(html).not.toContain('data-testid="place-map"');
    expect(html).not.toContain("<iframe");
    expect(html.match(/data-testid="place-link"/g)).toHaveLength(1);
  });

  it("a link that is not the server's Google Maps link is not a link: masked, foreign, a script, empty (C9, C15)", () => {
    const part = placeTablePart(
      [place(), place({ name: "둘" }), place({ name: "셋" }), place({ name: "넷" }), place({ name: "다섯" })],
      AS_OF,
    );
    const good = part.map.places[0]!.url;
    part.map.places[0]!.url = good.replace("query=", `query=${encodeURIComponent(REDACTED)}`);
    part.map.places[1]!.url = "https://map.naver.com/p/search/x";
    part.map.places[2]!.url = "javascript:alert(1)";
    part.map.places[3]!.url = "";
    // The skill runner's own mask (#362 round 1): no link either.
    part.map.places[4]!.url = good.replace("query=", `query=${encodeURIComponent(SKILL_REDACTED)}`);
    const html = render([part]);
    expect(html).not.toContain('data-testid="place-link"');
    expect(html).not.toContain("map.naver.com");
    expect(html).not.toContain("javascript:");
    // The rows stay.
    expect(html.match(/data-testid="place-row"/g)).toHaveLength(5);
  });

  it("a masked name stays a row of the list (C15)", () => {
    const html = render([placeTablePart([place({ name: `합성 ${REDACTED}` })], AS_OF)]);
    expect(html).toContain(`합성 ${REDACTED}`);
    expect(html.match(/data-testid="place-row"/g)).toHaveLength(1);
  });

  it("a table without `map` is the table it was (M2: one part type, one optional field)", () => {
    const part = placeTablePart([place()], AS_OF);
    const plain: Partial<typeof part> = { ...part };
    delete plain.map;
    const html = render([plain as PublicPart]);
    expect(html).not.toContain('data-testid="place-list"');
    expect(html).toContain("<table");
    expect(html).toContain("합성 카페");
  });
});
