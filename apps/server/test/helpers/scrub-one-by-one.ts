import { KNOWN_PLACEHOLDER, scrubKnown, type KnownSecrets } from "../../src/secrets/known.js";

type Opts = { tail?: boolean; registry?: KnownSecrets; numberMask?: string | null; keys?: boolean };

/**
 * What `scrubKnownDeep` means, in its plainest form (#769): `scrubKnown` on every string, object key and number, each on
 * its own. The product looks at short strings together; its result is compared with this one, from the same unmasked value.
 */
export function scrubOneByOne<T>(value: T, opts: Opts = {}): T {
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return scrubKnown(v, opts);
    if (typeof v === "number" || typeof v === "bigint") {
      if (scrubKnown(String(v), opts) === String(v)) return v;
      return opts.numberMask === undefined ? KNOWN_PLACEHOLDER : opts.numberMask;
    }
    if (!v || typeof v !== "object") return v;
    if (depth > 64) {
      const json = JSON.stringify(v);
      const t = scrubKnown(json, opts);
      return t === json ? v : t;
    }
    if (Array.isArray(v)) {
      const out = v.map((x) => walk(x, depth + 1));
      return out.some((x, i) => x !== v[i]) ? out : v;
    }
    const before = Object.entries(v);
    const after = before.map(([k, x]) => [opts.keys === false ? k : scrubKnown(k, opts), walk(x, depth + 1)]);
    return after.some(([k, x], i) => k !== before[i]![0] || x !== before[i]![1])
      ? Object.fromEntries(after)
      : v;
  };
  return walk(value, 0) as T;
}
