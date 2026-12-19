import { describe, expect, it } from "vitest";
import {
  checkVersion,
  countAddresses,
  countCoordinates,
  countMapLinks,
  MAP_LINK_HOSTS,
} from "../src/public-links/check.js";

/**
 * #362 Q4 B (C11): the public link's pre-check also warns about where something is — Korean addresses, coordinate pairs
 * and map links. Best effort, like the emails and phone numbers: the patterns below are the ones decided, and each
 * boundary is pinned here. Left out of the answer when none, so a version without them answers as before.
 */

describe("map links: each link on its own, by its host and path", () => {
  it("two links to the same map host are two; a Google address that is not a map is none", () => {
    const text = [
      "https://www.google.com/maps/search/?api=1&query=37.55%2C126.97",
      "https://www.google.com/maps/place/x",
      "https://www.google.com/search?q=지도",
      "https://goo.gl/maps/abc",
      "https://goo.gl/xyz",
      "https://maps.google.co.kr/?q=1",
      "https://maps.app.goo.gl/abc",
      "https://map.naver.com/p/search/서울역",
      "https://m.map.naver.com/x",
      "https://map.kakao.com/link/map/1",
      "https://www.openstreetmap.org/#map=16/37.5/127.0",
      "https://www.naver.com/maps",
      "https://example.com/maps",
    ].join(" ");
    // 2 Google /maps + goo.gl/maps + maps.google.co.kr + maps.app.goo.gl + 2 Naver + Kakao + OSM = 9.
    expect(countMapLinks(text)).toBe(9);
    expect(countMapLinks("https://map.naver.com/a https://map.naver.com/b")).toBe(2);
    expect(countMapLinks("지도 없이 글만", "https://www.google.com/")).toBe(0);
    expect(MAP_LINK_HOSTS.has("map.naver.com")).toBe(true);
  });
});

describe("Google's /maps: wherever the address ends in its text (#362 round 1)", () => {
  it.each([
    ['<a href="https://www.google.com/maps">지도</a>', 1], // an attribute's quote
    ["<a href='https://www.google.com/maps'>지도</a>", 1],
    ["[지도](https://www.google.com/maps)", 1], // Markdown's closing bracket
    ["https://www.google.com/maps https://www.google.com/maps", 2], // two, joined by a space
    ["https://www.google.com/maps\nhttps://goo.gl/maps", 2],
    ["지도: https://www.google.com/maps. 다음 문장", 1], // a sentence's full stop
    ["https://www.google.com/maps?q=1", 1],
    ["https://www.google.com/maps#x", 1],
    ["https://www.google.com/maps/", 1],
    ["지도는 https://www.google.com/maps, 그리고 끝", 1],
    ["https://www.google.com/mapsx", 0], // another segment
    ["https://www.google.com/maps-old", 0],
    ["https://www.google.com/maps.json", 0],
    // Round 2: a segment that only begins with "maps" is another path — in markup too.
    ['<a href="https://www.google.com/maps+news">뉴스</a>', 0],
    ['<a href="https://www.google.com/maps한글">한글</a>', 0],
    ['<a href="https://www.google.com/maps=x">x</a>', 0],
    ["https://www.google.com/maps&x https://www.google.com/maps!x", 0],
  ] as const)("%s → %d", (text, n) => {
    expect(countMapLinks(text)).toBe(n);
  });
});

describe("addresses: road names with a building number, lots with a hyphenated number or 번지", () => {
  it.each([
    ["서울특별시 중구 합성대로 110", 1],
    ["서울특별시 용산구 예시로 22", 1],
    ["예시로35길 10-2", 1],
    ["예시동 2-2", 1],
    ["합성동 123번지", 1],
    ["도로명 예시로 1 그리고 지번 합성동 3-3", 2],
  ] as const)("%s → %d", (text, n) => {
    expect(countAddresses(text)).toBe(n);
  });
  it.each([
    ["합성대로를 따라 걸었다", 0], // no number
    ["주로 3번 갔다", 0], // one letter before 로
    ["예시동 123", 0], // a lot without a hyphen or 번지
    ["예시로", 0],
    ["길 2개", 0],
  ] as const)("%s → %d (boundary)", (text, n) => {
    expect(countAddresses(text)).toBe(n);
  });
});

describe("coordinates: a latitude and a longitude with four or more decimals", () => {
  it.each([
    ["37.5547, 126.9707", 1],
    ["126.9707,37.5547", 1], // either order
    ["37.5547 126.9707", 1],
    ["query=37.5547000%2C126.9707000", 1],
    ['{"lat": 37.5547, "lng": 126.9707}', 1],
    ["latitude=37.55471 longitude=126.97071", 1],
  ] as const)("%s → %d", (text, n) => {
    expect(countCoordinates(text)).toBe(n);
  });
  it.each([
    ["37.554, 126.970", 0], // three decimals
    ["237.5547, 326.9707", 0], // out of range either way
    ["1,234.5678", 0], // a thousands separator, not a pair
    ["버전 1.2345 2.3456 3.4567", 1], // two decimals of valid range read as a pair — best effort
  ] as const)("%s → %d (boundary)", (text, n) => {
    expect(countCoordinates(text)).toBe(n);
  });
});

describe("checkVersion: the warning fields", () => {
  it("counted over the title and the content; left out when none (the answer as before)", () => {
    const c = checkVersion({
      version: 1,
      title: "합성 카페 — 합성대로 110",
      content:
        "주소: 예시동 2-2\n위치: 37.5547, 126.9707\nhttps://map.naver.com/p/a https://map.naver.com/p/b https://www.google.com/search?q=x",
    });
    expect([c.addresses, c.coordinates, c.mapLinks]).toEqual([2, 1, 2]);
    const none = checkVersion({ version: 1, title: "t", content: "주소 없는 글 https://example.com/" });
    expect(none).toEqual({
      version: 1,
      secret: false,
      emails: 0,
      phones: 0,
      externalHosts: ["example.com"],
      externalHostsMore: 0,
    });
  });

  it("stays linear on the largest version (512 KiB), adversarial input for the new patterns too", () => {
    const N = 512 * 1024;
    const inputs = {
      hangul: "가".repeat(N),
      roads: "가나로".repeat(N / 3),
      lots: "가동 1-".repeat(N / 5),
      digits: "1.2345 ".repeat(N / 7),
      labelled: "lat=1.2345 ".repeat(N / 11),
      slashes: "//maps.app.goo.gl".repeat(N / 17),
      google: "https://www.google.com/".repeat(N / 23),
    };
    for (const [name, content] of Object.entries(inputs)) {
      const t = performance.now();
      checkVersion({ version: 1, title: "t", content });
      const ms = performance.now() - t;
      // A linear pass over 512 KiB takes a few ms; a quadratic one takes minutes. Generous for a loaded CI machine.
      expect(ms, name).toBeLessThan(1500);
    }
  });
});
