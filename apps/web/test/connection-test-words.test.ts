import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { RuntimeFailure } from "../../server/src/runtime/adapter.js";
import { testText } from "../src/pages/RuntimeConnections.js";

/** The named failures of a runtime (one added to `RuntimeFailure` does not compile here): can a connection test end with it? */
const NAMED: Record<RuntimeFailure["code"], boolean> = {
  runtime_auth: true,
  no_connection: true,
  runtime_policy: true,
  runtime_error: true,
  context_too_large: false, // raised by the run manager alone, for a turn's own message
};
/**
 * The codes the tester writes as literals in the three forms it uses today: `fail("…")`, `let stopped: …`,
 * `const code = …`. One written any other way (say, a constant given to `fail`) is not seen here, nor by the
 * compiler: the result's `code` is a plain string.
 */
function written(): string[] {
  const src = readFileSync(new URL("../../server/src/connections/tester.ts", import.meta.url), "utf8");
  const parts = [
    ...src.matchAll(/\bfail\((.*)\);/g),
    ...src.matchAll(/let stopped: ([^;]*);/g),
    ...src.matchAll(/const code = ([^;]*);/g),
  ];
  return parts.flatMap((p) => [...p[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
}
const named = Object.entries(NAMED).flatMap(([code, ends]) => (ends ? [code] : []));
const CODES = [...new Set([...written(), ...named])].sort();
const UNKNOWN = "까닭을 알 수 없는 결과예요. 다시 테스트해 주세요.";

describe("what a connection test came to, in words (#570 C4)", () => {
  it("the codes found in the tester and in RuntimeFailure are the ones counted", () => {
    expect(CODES).toEqual([
      "cancelled",
      "no_connection",
      "no_runtime",
      "ok",
      "runtime_auth",
      "runtime_error",
      "runtime_policy",
      "test_no_reply",
      "test_no_skill",
      "test_no_stream",
      "test_no_tool",
      "timeout",
      "usage_limit",
    ]);
  });
  it.each(CODES)("%s has words of its own", (code) => {
    expect(testText(code)).toMatch(/[가-힣]/);
    expect(testText(code)).not.toContain(UNKNOWN);
    expect(testText(code)).not.toContain(code);
  });
  it.each(["new_code", "constructor"])("a code without words is said to be one, and named: %s", (code) => {
    expect(testText(code)).toBe(`${UNKNOWN} (${code})`);
  });
  it.each([
    "toString",
    "__proto__",
    "",
    "Bad <b>thing</b>",
    "sk-synthetic-0001",
    "0a1b2c3d4e5f",
    "a".repeat(41),
  ])("what is not a code of ours is not shown: %s", (code) => {
    expect(testText(code)).toBe(UNKNOWN);
  });
});
