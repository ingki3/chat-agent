import { expect } from "vitest";
import { KnownSecrets, REDACTED_CONTENT, scrubContent } from "../../src/secrets/known.js";

/** A table of 50 columns, `rows` rows: `a` and 12345 in turn — 25 matches a row of a secret that runs across the JSON. */
export const across = (rows: number) => {
  const row = Array.from({ length: 25 }, () => ["a", 12345]).flat();
  return JSON.stringify({
    columns: row.map((_, i) => `c${i}`),
    rows: Array.from({ length: rows }, () => row),
  });
};

/** The table decided with that secret registered: all of it hidden. */
export const decided = (table: string) => {
  const reg = new KnownSecrets();
  reg.add('a",12345');
  expect(scrubContent(table, { registry: reg })).toBe(REDACTED_CONTENT);
};
