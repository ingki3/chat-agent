import { describe, expect, it } from "vitest";
import { buildIdFromHtml, buildIdFromSrc } from "../src/index.js";

/** 새 버전 안내 (#262): server (index.html) and page (its script) name a build the same way. */
describe("build id", () => {
  it("is the entry file name of a script address, path or full URL, query and hash ignored", () => {
    expect(buildIdFromSrc("/assets/index-DbbmUyO-.js")).toBe("index-DbbmUyO-.js");
    expect(buildIdFromSrc("https://agent.example/assets/index-a_B1.js?v=1#x")).toBe("index-a_B1.js");
    for (const src of [
      "/src/main.tsx",
      "/assets/vendor-abc.js",
      "/assets/index-abc.css",
      "/assets/index-.js",
      "/x/index-abc.js",
      "/assets/index-abc.js/",
      "",
      null,
      undefined,
    ])
      expect(buildIdFromSrc(src), String(src)).toBeUndefined();
  });

  it("is the first module entry script of an index.html, whatever the attribute order or quotes", () => {
    expect(buildIdFromHtml('<script type="module" crossorigin src="/assets/index-AAA.js"></script>')).toBe(
      "index-AAA.js",
    );
    expect(buildIdFromHtml("<script src='/assets/index-BBB.js' type='module' crossorigin>")).toBe(
      "index-BBB.js",
    );
    expect(buildIdFromHtml("<SCRIPT crossorigin src=/assets/index-CCC.js type=module></SCRIPT>")).toBe(
      "index-CCC.js",
    );
    // Other scripts first: a classic one, a module that is not the entry, an inline module.
    expect(
      buildIdFromHtml(
        '<script src="/assets/index-OLD.js"></script>' +
          '<script type="module" src="/assets/vendor-X.js"></script>' +
          '<script type="module">import "/assets/index-INLINE.js"</script>' +
          '<script type="module" src="/assets/index-NEW.js"></script>' +
          '<script type="module" src="/assets/index-LATER.js"></script>',
      ),
    ).toBe("index-NEW.js");
  });

  it("is absent in development and for look-alike attributes", () => {
    expect(buildIdFromHtml('<script type="module" src="/src/main.tsx"></script>')).toBeUndefined();
    expect(buildIdFromHtml('<script type="module" data-src="/assets/index-X.js"></script>')).toBeUndefined();
    expect(buildIdFromHtml('<script data-type="module" src="/assets/index-X.js"></script>')).toBeUndefined();
    expect(buildIdFromHtml('<link rel="modulepreload" href="/assets/index-X.js">')).toBeUndefined();
    expect(buildIdFromHtml("")).toBeUndefined();
  });
});
