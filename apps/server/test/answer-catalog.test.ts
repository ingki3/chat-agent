import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ANSWER_COMPONENTS, MessagePart, NOT_COMPONENTS } from "@agentlee/shared";

/**
 * Every message part, and every field of one that may be left out (however deep), is in the catalogue (#608): a
 * component's, or listed with why it is none. The schema itself is asked, never the text of the code.
 */
const TODO = (what: string[]) =>
  `목록에 없는 것: ${what.join(", ")}\n` +
  "답변에 그림, 차트, 지도, 카드처럼 보이는 요소이면 규약(docs/decisions/answer-components.md)대로 ANSWER_COMPONENTS에 먼저 올린다.\n" +
  "요소가 아니면 packages/shared/src/answer-components.ts의 NOT_COMPONENTS에 까닭을 한 줄 적는다.";

/** Whether an object may leave this field out — asked of an object, as a message is read (`exactOptional` too). */
const mayBeLeftOut = (s: z.ZodType) => z.object({ k: s }).safeParse({}).success;

/** Every field of `s` that may be left out: lists, unions, records and wrappers are looked into. */
function fieldsLeftOut(s: unknown, at: string, out: string[] = []): string[] {
  if (!(s instanceof z.ZodType)) return out;
  if (s instanceof z.ZodObject) {
    for (const [k, v] of Object.entries(s.shape) as [string, z.ZodType][]) {
      if (mayBeLeftOut(v)) out.push(`${at}.${k}`);
      fieldsLeftOut(v, `${at}.${k}`, out);
    }
    return out;
  }
  // Wrappers and containers hold their inner schemas in `def` (innerType, element, items, options, valueType, in, out …).
  const def = s.def as unknown as Record<string, unknown>;
  const inner = typeof def.getter === "function" ? [(def.getter as () => unknown)()] : Object.values(def);
  for (const v of inner.flat()) fieldsLeftOut(v, at, out);
  return out;
}

describe("a new part or field of an answer is listed first (#608)", () => {
  it("every message part and every field of one that may be left out: a component's, or listed with why it is none", () => {
    const schema = MessagePart.options.flatMap((o) => [
      o.shape.type.value as string,
      ...fieldsLeftOut(o, o.shape.type.value),
    ]);
    const components = ANSWER_COMPONENTS.flatMap(({ message: m }) =>
      m.kind === "optional-field" ? [`${m.part}.${m.field}`] : m.kind === "part" ? [m.part] : [],
    );
    const listed = [...components, ...Object.keys(NOT_COMPONENTS)];
    const missing = schema.filter((s) => !listed.includes(s));
    expect(missing, TODO(missing)).toEqual([]);
    // Each by its own name, once: no line for a group, none left behind by a field that is gone.
    expect([...listed].sort(), "목록에만 있거나 두 번 적힌 것이 있다").toEqual([...schema].sort());
    for (const [name, why] of Object.entries(NOT_COMPONENTS)) expect(why.trim(), name).not.toBe("");
  });
});
