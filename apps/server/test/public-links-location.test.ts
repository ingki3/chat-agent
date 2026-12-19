import { describe, expect, it } from "vitest";
import { markdownHtml } from "../src/artifacts/markdown.js";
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

/**
 * #362 round 3: whether `/maps` is the whole first segment is read from how the address is written. A Markdown text is
 * pinned to the server's own renderer (`markdownHtml`): its links are counted as it makes them — the address in its
 * `href` a Google map (`/maps`, `/maps/…`) or not — and `countMapLinks` must agree.
 */
const G = "https://www.google.com/maps";
const isGoogleMap = (href: string) => {
  // Relative to an https page, as the public page resolves it.
  const u = new URL(href, "https://artifact.invalid/");
  return u.host === "www.google.com" && (u.pathname === "/maps" || u.pathname.startsWith("/maps/"));
};
const renderedMaps = (markdown: string) =>
  [...markdownHtml(markdown).matchAll(/href="([^"]*)"/g)].filter((m) =>
    isGoogleMap(m[1]!.replaceAll("&amp;", "&")),
  ).length;

describe("Google's /maps as the server's Markdown renderer links it (#362 round 3)", () => {
  it.each([
    [`**${G}**`, 1], // bold: the closing ** is not the address's
    [`*${G}*`, 1],
    [`_${G}_`, 1],
    [`~~${G}~~`, 1],
    [`**${G}**, 다음`, 1],
    [`|a|b|\n|-|-|\n|${G}|x|`, 1], // a table's cell ends at |
    [`| a | b |\n|---|---|\n| ${G} | x |`, 1],
    [`a | b\n--|--\n${G}|x`, 1], // a table without the outer pipes
    [`(${G})`, 1], // an unmatched closing parenthesis is the sentence's
    [`(see ${G}).`, 1],
    [`"${G}"`, 1],
    [`"${G})"`, 1],
    [`${G}.`, 1],
    [`${G}!`, 1],
    [`${G};`, 1],
    [`${G}&amp;`, 1],
    [`${G}]`, 1],
    [`${G}](x)`, 1],
    [`[지도](${G})`, 1],
    [`[지도](${G})뒤`, 1],
    [`[지도](${G} "제목")`, 1],
    [`[지도](<${G}>)`, 1],
    [`<${G}>`, 1],
    [`${G}<b>`, 1],
    [`${G}/place/x`, 1],
    // Characters the address keeps: another path.
    [`${G})foo`, 0],
    [`${G}).foo`, 0],
    [`${G}]bar`, 0],
    [`${G}*foo`, 0],
    [`${G}_old`, 0],
    [`${G}|x`, 0], // outside a table, | is the address's
    [`|a|\n|-|\n|${G}\\|x|`, 0], // an escaped pipe too
    [`**${G}**를 보세요`, 0], // a letter right after: the renderer keeps it all
    [`(${G})를`, 0],
    [`${G}.다음`, 0],
    [`${G}&amp;x`, 0],
    [`${G}"x`, 0],
    [`${G}>`, 0],
    [`${G}()`, 0],
    [`[지도](${G}*x)`, 0],
    [`<${G}*>`, 0],
  ] as const)("%s → %d", (markdown, n) => {
    expect(renderedMaps(markdown), "as the renderer links it").toBe(n);
    expect(countMapLinks(markdown)).toBe(n);
  });

  it("an address the page shows as text, not as a link, is still counted where it ends at /maps", () => {
    expect(renderedMaps(`\`${G}\``)).toBe(0);
    expect(countMapLinks(`\`${G}\``)).toBe(1); // a code span
    expect(renderedMaps(`[${G}]`)).toBe(0);
    expect(countMapLinks(`[${G}]`)).toBe(1); // brackets with no link after them
    expect(countMapLinks(`\`${G}*foo\``)).toBe(0);
  });
});

describe("Google's /maps in markup: an attribute's address ends only at its quote (#362 round 3)", () => {
  /** The attribute's value as the browser reads it: a map when its path's first segment is `maps`. */
  const parsed = (html: string) => {
    const v = /(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/.exec(html)!;
    return isGoogleMap((v[1] ?? v[2] ?? v[3])!.trim()) ? 1 : 0;
  };
  it.each([
    [`<a href="${G})foo">지도</a>`, 0],
    [`<a href="${G}]bar">지도</a>`, 0],
    [`<a href="${G})">지도</a>`, 0],
    [`<a href="${G}*">지도</a>`, 0],
    [`<a href='${G}|x'>지도</a>`, 0],
    [`<a href = "${G}.json">지도</a>`, 0],
    [`<a href="${G}">지도</a>`, 1],
    [`<a href='${G}'>지도</a>`, 1],
    [`<a href = "${G}">지도</a>`, 1],
    [`<a href="${G}?q=1">지도</a>`, 1],
    [`<a href="${G}/place/x">지도</a>`, 1],
    [`<a href=${G}>지도</a>`, 1],
    [`<img src="//www.google.com/maps">`, 1],
  ] as const)("%s → %d", (html, n) => {
    expect(parsed(html), "as the browser reads the attribute").toBe(n);
    expect(countMapLinks(html)).toBe(n);
  });

  it("a string in code: the address ends at its quote", () => {
    expect(countMapLinks(`{"url":"${G}"}`)).toBe(1);
    expect(countMapLinks(`const u = '${G}';`)).toBe(1);
    expect(countMapLinks(`{"url":"${G})x"}`)).toBe(0);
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
      // Round 3: how an address ends — trails, quotes, table rows.
      trails: `${G}${"*".repeat(60)}x `.repeat(N / 90),
      entities: `${G}${"&amp;".repeat(12)}x `.repeat(N / 90),
      quoted: `href="${G})" `.repeat(N / 40),
      tables: `|a|b|\n|-|-|\n${`|${G}|x|\n`.repeat(N / 34)}`,
      delimiters: "|-|\n".repeat(N / 4),
      dashes: `|x|\n|${"-".repeat(N - 8)}x`,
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
