import { describe, expect, it, vi } from "vitest";
import { KNOWN_PLACEHOLDER, KnownSecrets, scrubKnown, scrubKnownDeep } from "../src/secrets/known.js";
import { scrubOneByOne } from "./helpers/scrub-one-by-one.js";

/**
 * #769: `scrubKnownDeep` looks at short strings together and again, one by one, at those something was found in. Its
 * result is the one-by-one result (`scrubOneByOne`), character for character. Made-up values only.
 */

type Opts = NonNullable<Parameters<typeof scrubOneByOne>[1]>;
const registryOf = (values: readonly string[]) => {
  const reg = new KnownSecrets();
  for (const v of values) reg.add(v);
  return reg;
};
/** The same unmasked value through both; the very same object back exactly when nothing is masked. */
function same(value: unknown, opts: Opts, label = "") {
  const want = scrubOneByOne(value, opts);
  const got = scrubKnownDeep(value, opts);
  expect(got, label).toStrictEqual(want);
  expect(got === value, label).toBe(want === value);
  return want !== value;
}

/** A seeded generator: the same cases every time. */
function rng(seed: number) {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

describe("scrubKnownDeep: short strings looked at together (#769)", () => {
  it("[C3, C4] random values: the one-by-one result — whole, cut, split and encoded values, keys, numbers, emoji, NUL", () => {
    const r = rng(769);
    const pick = <X>(a: readonly X[]) => a[r(a.length)]!;
    const alphabets = [
      "ab",
      "a1b2c3",
      "가나다 b",
      "abcdefghijklmnopqrstuvwxyzABCDEF0123456789",
      "01",
      "a\0b",
    ];
    alphabets.push("a😀%+\\");
    const word = (al: string, n: number) => Array.from({ length: n }, () => pick([...al])).join("");
    const hex = (v: string) => Buffer.from(v).toString("hex");
    const b64 = (v: string) => Buffer.from(v).toString("base64");
    const written: ((v: string) => string)[] = [
      (v) => v,
      (v) => v,
      (v) => v.slice(0, r(v.length + 1)),
      (v) => v.slice(r(v.length)),
      (v) => encodeURIComponent(v.replace(/[\uD800-\uDFFF]/g, "")),
      (v) => JSON.stringify(v).slice(1, -1),
      b64,
      (v) => b64("x" + v),
      (v) => b64(v).replace(/(.{5})/g, "$1\n"),
      (v) => Buffer.from(v).toString("base64url"),
      hex,
      (v) => hex(v).toUpperCase(),
      (v) => v.slice(0, 3) + KNOWN_PLACEHOLDER + v.slice(3),
    ];
    let masked = 0;
    let kept = 0;
    for (let t = 0; t < 1000; t++) {
      const al = pick(alphabets);
      const values = Array.from({ length: 1 + r(5) }, () =>
        r(7) === 0
          ? String(10_000_000 + r(9e7))
          : r(10) === 0
            ? `a${KNOWN_PLACEHOLDER}bcd`
            : word(r(3) ? al : pick(alphabets), 8 + r(r(10) ? 14 : 300)),
      );
      const calm = r(5) < 2;
      const str = (): string => {
        switch (calm ? 5 + r(3) : r(8)) {
          case 0:
            return word(al, r(12));
          case 1:
            return pick(written)(pick(values));
          case 2:
            return word(al, r(5)) + pick(written)(pick(values)) + word(al, r(5));
          case 3:
            return pick(values).slice(0, 1 + r(7));
          case 4:
            return pick(["%", "\\", "+", "\uD83D", "\uDE00", "50%", "%5", "\\u00", "", " ", "\n", "\0"]);
          case 5:
            return word(al, r(20) ? r(6) : 200 + r(120));
          default:
            return pick(["line", "kind", `${r(9999)}번째 줄`, "cell_range", "가".repeat(r(20))]);
        }
      };
      const digits = values.find((v) => /^\d+$/.test(v));
      const val = (depth: number): unknown => {
        const k = r(20);
        if (depth > 3 || k < 9) return str();
        if (k < 11)
          return digits && r(3) === 0 ? Number(digits) : pick([1, 0.1234, 1e21, null, true, undefined, 12n]);
        if (k < 16) return Array.from({ length: r(8) }, () => val(depth + 1));
        return Object.fromEntries(Array.from({ length: r(5) }, () => [str(), val(depth + 1)]));
      };
      // Two halves side by side: together they could make a value, or hide the one next to them.
      const s = pick(values);
      const c = r(s.length);
      const halves = r(2) ? [[s.slice(0, c), s.slice(c)], s + "\0" + s.slice(c), s.slice(c) + "!"] : [];
      const tail = pick([false, false, false, true, undefined]);
      const opts: Opts = {
        registry: registryOf(values),
        ...(tail === undefined ? {} : { tail }),
        ...(r(3) ? {} : { keys: false }),
        ...(r(3) ? {} : { numberMask: null }),
      };
      if (same([val(0), val(0), val(0), halves], opts, `case ${t}`)) masked++;
      else kept++;
    }
    expect(masked).toBeGreaterThan(200);
    expect(kept).toBeGreaterThan(200);
  });

  it("[C3, C4] a value at the very start, the very end and right beside other strings; empty strings", () => {
    const V = "made-up-value-77";
    const registry = registryOf([V, "84736251"]);
    const M = KNOWN_PLACEHOLDER;
    const deep = (v: unknown) => scrubKnownDeep(v, { registry, tail: false });
    expect(deep([V, "a", "b"])).toEqual([M, "a", "b"]);
    expect(deep(["a", "b", V])).toEqual(["a", "b", M]);
    expect(deep(["a", V, "b"])).toEqual(["a", M, "b"]);
    expect(deep(["a", `x${V}`, `${V}y`, "b"])).toEqual(["a", `x${M}`, `${M}y`, "b"]);
    expect(deep(["", V, ""])).toEqual(["", M, ""]);
    expect(deep([{ [V]: 84736251 }, 7])).toEqual([{ [M]: M }, 7]);
    // Twice the same string, and a value cut in two over neighbours: nothing of the file, left as it is.
    expect(deep([V, "a", V])).toEqual([M, "a", M]);
    for (let c = 1; c < V.length; c++) {
      const cut = [V.slice(0, c), V.slice(c)];
      expect(deep(cut)).toBe(cut);
    }
    // A value that holds the joining character itself spans two strings that are fine on their own.
    const nul = registryOf(["left-part\0right-part"]);
    const both = ["left-part", "right-part", "x"];
    expect(scrubKnownDeep(both, { registry: nul, tail: false })).toBe(both);
    // Half of an emoji is looked at as it is written too, U+FFFD (#297).
    const half = registryOf(["made-up\uFFFDvalue"]);
    expect(scrubKnownDeep(["made-up\uD83Dvalue", "a"], { registry: half, tail: false })).toEqual([M, "a"]);
  });

  it("[C4] a cut-off value is still masked at the end of each string when asked for (`tail`)", () => {
    const registry = registryOf(["made-up-value-77"]);
    const v = { a: "see made-up-value", b: ["made-up-v", "made-up"] };
    expect(scrubKnownDeep(v, { registry })).toEqual({
      a: `see ${KNOWN_PLACEHOLDER}`,
      b: [KNOWN_PLACEHOLDER, "made-up"],
    });
    expect(scrubKnownDeep(v, { registry, tail: false })).toBe(v);
  });

  it("[C4] many values that begin alike: where the search of one string runs out of its work, the same result", () => {
    let over = 0;
    const registry = registryOf(
      Array.from({ length: 400 }, (_, i) => "a".repeat(60) + String(i).padStart(5, "0")),
    );
    for (const n of [3, 12, 30, 64, 256, 257])
      for (const text of ["a".repeat(n), "가가" + "a".repeat(n), "ab".repeat(n >> 1)])
        if (same([text, "z"], { registry, tail: false }, `${n} ${text.slice(0, 3)}`)) over++;
    // Some are masked for that alone, with no value in them (`scanCore` fails safe).
    expect(over).toBeGreaterThan(0);
  });

  it("[C4] many values that begin alike, and strings with signs among the others: the same result", () => {
    const registry = registryOf([
      "made up value 7731",
      ...Array.from({ length: 50 }, (_, i) => "a".repeat(60) + String(i).padStart(3, "0")),
    ]);
    const signs = Array.from({ length: 60 }, (_, i) => `made+up+value+7731${i}`);
    for (const first of [26, 32, 38, 44]) {
      const others = Array.from({ length: 105 }, (_, i) => `${"a".repeat(i ? 45 : first)}+${i}`);
      expect(scrubKnownDeep([others, signs], { registry, tail: false })).toEqual([
        others,
        signs.map((_, i) => KNOWN_PLACEHOLDER + i),
      ]);
    }
  });

  it("[C2] thousands of different short strings take as many scans as a few; one with a value in it one more", () => {
    const V = "made-up-value-77";
    const registry = registryOf([V]);
    const scans = (v: unknown) => {
      const spy = vi.spyOn(registry, "matcher");
      scrubKnownDeep(v, { registry, tail: false });
      const n = spy.mock.calls.length;
      spy.mockRestore();
      return n;
    };
    const items = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ line: i + 1, label: `${i + 1}번째 줄` }));
    expect(scans(items(4000))).toBe(scans(items(40)));
    expect(scans(items(4000))).toBeLessThanOrEqual(3);
    const spy = vi.spyOn(registry, "matcher");
    scrubKnown(V, { registry, tail: false });
    const one = spy.mock.calls.length;
    spy.mockRestore();
    expect(scans([...items(4000), V, V])).toBe(scans(items(40)) + one);
  });
});
