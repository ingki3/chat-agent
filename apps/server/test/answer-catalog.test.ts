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

/**
 * The shapes the walk knows, each with the places of its definition that hold inner schemas. Any other shape, or a schema
 * anywhere else in one of these, stops the test with its place and name: nothing is passed over in silence.
 */
const SHAPES: Readonly<Record<string, readonly string[]>> = {
  string: [],
  number: [],
  boolean: [],
  null: [],
  unknown: [],
  literal: [],
  enum: [],
  optional: ["innerType"],
  nullable: ["innerType"],
  array: ["element"],
  tuple: ["items", "rest"],
  union: ["options"],
  record: ["keyType", "valueType"],
  object: ["shape", "catchall"],
};
const unknownShape = (at: string, what: string) =>
  new Error(
    `이 시험이 모르는 스키마 꼴: ${at}의 ${what}\n` +
      "안쪽에 비워 둘 수 있는 필드가 있어도 보지 못한다. apps/server/test/answer-catalog.test.ts에 이 꼴을 읽는 법을 먼저 적는다.",
  );

/** Every field in `s` that may be left out, however deep, by its own name. */
function fieldsLeftOut(s: z.ZodType, at: string): string[] {
  const def = s.def as unknown as { type: string } & Record<string, unknown>;
  const places = SHAPES[def.type];
  if (!places) throw unknownShape(at, `\`${def.type}\``);
  // `checks` (`.int()`, `.min()`) narrow a value and name no field.
  for (const [k, v] of Object.entries(def))
    if (k !== "checks" && !places.includes(k) && [v].flat().some((x) => x instanceof z.ZodType))
      throw unknownShape(at, `\`${def.type}\`의 \`${k}\``);

  const field = (k: string, v: z.ZodType, leftOut: boolean) => [
    ...fieldsLeftOut(v, `${at}.${k}`),
    ...(leftOut ? [`${at}.${k}`] : []),
  ];
  if (s instanceof z.ZodObject) {
    const rest = s.def.catchall as z.ZodType | undefined;
    // `looseObject`: a field of any name gets through, and none of them can be told here.
    if (rest?.def.type === "unknown") throw unknownShape(at, "`object`(이름을 적지 않은 필드도 받음)");
    return [
      ...Object.entries(s.shape as Record<string, z.ZodType>).flatMap(([k, v]) =>
        field(k, v, mayBeLeftOut(v)),
      ),
      // `strictObject` has `never` there: no other field.
      ...(rest && rest.def.type !== "never" ? fieldsLeftOut(rest, at) : []),
    ];
  }
  if (s instanceof z.ZodRecord) {
    const { keyType, valueType, mode, partial } = s.def as unknown as {
      keyType: z.ZodType;
      valueType: z.ZodType;
      mode?: string;
      partial?: boolean;
    };
    const loose = mode === "loose";
    // Any name (a table's row): no field of its own, only what each value holds.
    if (keyType.def.type === "string" && !loose) return fieldsLeftOut(valueType, at);
    if (loose || !(keyType instanceof z.ZodEnum || keyType instanceof z.ZodLiteral))
      throw unknownShape(at, `\`record\`(${loose ? "loose" : `키가 \`${keyType.def.type}\``})`);
    // Named keys are fields: `partialRecord` leaves any of them out, `record` one whose value may be left out.
    const keys = keyType instanceof z.ZodEnum ? keyType.options : [...keyType.values];
    return keys.flatMap((k) => field(String(k), valueType, partial === true || mayBeLeftOut(valueType)));
  }
  return places.flatMap((k) =>
    [def[k]].flat().flatMap((v) => (v instanceof z.ZodType ? fieldsLeftOut(v, at) : [])),
  );
}

/** Each part by every name its `type` may have, and its fields that may be left out. */
function namesIn(parts: readonly z.ZodType[]): string[] {
  const names = parts.flatMap((o) => {
    const type = o instanceof z.ZodObject ? (o.shape as Record<string, z.ZodType>).type : undefined;
    if (!(type instanceof z.ZodLiteral)) throw unknownShape("파트", `\`type\`(\`${(type ?? o).def.type}\`)`);
    return [...type.values].flatMap((name) => [String(name), ...fieldsLeftOut(o, String(name))]);
  });
  // Once each: two members of a union may have the same field.
  return [...new Set(names)];
}

const components = ANSWER_COMPONENTS.flatMap(({ message: m }) =>
  m.kind === "optional-field" ? [`${m.part}.${m.field}`] : m.kind === "part" ? [m.part] : [],
);
const listed = [...components, ...Object.keys(NOT_COMPONENTS)];
const missingFrom = (parts: readonly z.ZodType[]) => namesIn(parts).filter((s) => !listed.includes(s));

describe("a new part or field of an answer is listed first (#608)", () => {
  it("every message part and every field of one that may be left out: a component's, or listed with why it is none", () => {
    const missing = missingFrom(MessagePart.options);
    expect(missing, TODO(missing)).toEqual([]);
    // Each by its own name, once: no line for a group, none left behind by a field that is gone.
    expect([...listed].sort(), "목록에만 있거나 두 번 적힌 것이 있다").toEqual(
      namesIn(MessagePart.options).sort(),
    );
    for (const [name, why] of Object.entries(NOT_COMPONENTS)) expect(why.trim(), name).not.toBe("");
  });

  // The walk itself, on parts of our own: a field added to the real ones fails the test above alone.
  const table = (display: z.ZodType) => [z.object({ type: z.literal("table"), display })];
  const text = z.string();
  it.each<[string, z.ZodType[], string[]]>([
    ["a required field", table(text), []],
    ["a field left out", table(text.optional()), ["table.display"]],
    ["… or `exactOptional`", table(z.exactOptional(text)), ["table.display"]],
    [
      "named keys, each left out (`partialRecord`)",
      table(z.partialRecord(z.enum(["gauge", "sparkline"]), z.object({ zoom: text.optional() }))),
      [
        "table.display.gauge.zoom",
        "table.display.gauge",
        "table.display.sparkline.zoom",
        "table.display.sparkline",
      ],
    ],
    ["named keys, all required", table(z.record(z.literal(["gauge", "sparkline"]), text)), []],
    [
      "named keys whose value may be left out",
      table(z.record(z.literal("gauge"), text.optional())),
      ["table.display.gauge"],
    ],
    [
      "the value of any other field (`catchall`)",
      table(z.object({}).catchall(z.object({ zoom: text.optional() }))),
      ["table.display.zoom"],
    ],
    [
      "no other field (`strictObject`)",
      table(z.strictObject({ zoom: text.optional() })),
      ["table.display.zoom"],
    ],
    [
      "deep: a list, a pair, a choice",
      table(
        z.array(
          z.tuple([z.union([z.object({ a: text.optional() }), z.object({ b: text.nullable().optional() })])]),
        ),
      ),
      ["table.display.a", "table.display.b"],
    ],
    ["a new part", [z.object({ type: z.literal("gauge") })], ["gauge"]],
    [
      "a part of two names",
      [z.object({ type: z.literal(["text", "notice"]), text, zoom: text.optional() })],
      ["text.zoom", "notice", "notice.zoom"],
    ],
  ])("the walk names %s", (_n, parts, names) => {
    expect(missingFrom(parts)).toEqual(names);
  });

  it.each<[string, z.ZodType[], string]>([
    ["a shape", table(z.lazy(() => z.object({ zoom: text.optional() }))), "table.display의 `lazy`"],
    ["a shape around a known one", table(text.default("")), "table.display의 `default`"],
    [
      "a shape deep in a list",
      table(z.array(z.object({ a: text.transform(Number) }))),
      "table.display.a의 `pipe`",
    ],
    ["fields of any name", table(z.looseObject({})), "table.display의 `object`"],
    [
      "keys of another kind",
      table(z.record(z.templateLiteral(["g", z.number()]), text)),
      "table.display의 `record`",
    ],
    ["a loose record", table(z.looseRecord(z.enum(["gauge"]), text)), "table.display의 `record`(loose)"],
    ["a part whose name is no literal", [z.object({ type: z.enum(["gauge"]) })], "파트의 `type`(`enum`)"],
  ])("what the walk does not know stops it, with its place and name: %s", (_n, parts, said) => {
    expect(() => namesIn(parts)).toThrow(`이 시험이 모르는 스키마 꼴: ${said}`);
  });
});
