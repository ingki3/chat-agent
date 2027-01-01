import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as mini from "zod/mini";
import {
  ANSWER_CARDS,
  ANSWER_COMPONENTS,
  type Catalogued,
  Message,
  MessagePart,
  NOT_COMPONENTS,
  TEXT_MARKS,
  catalogued,
  inOrder,
} from "@agentlee/shared";
import { LIST_IT, named, partNames, unknownShape } from "./helpers/answer-parts.js";

/**
 * Every message part, and every field of one or of the message itself (#725) that may be left out (however deep), is in
 * the catalogue (#608): a component's, a card's, or listed with why it is none. The schema itself is asked, never the text of the code.
 */
const TODO = (what: string[]) => `목록에 없는 것: ${what.join(", ")} — ${LIST_IT}`;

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

/**
 * Every field in `s` that may be left out, however deep, by its place: `table.display[union 2].zoom`. What is in brackets
 * tells two places apart and is no part of the name. `choices`: the other shapes a message may have here instead.
 */
function fieldsLeftOut(
  s: z.ZodType,
  at: string,
  above: readonly z.ZodType[] = [],
  choices: readonly z.ZodType[] = [],
): string[] {
  const def = s.def as unknown as { type: string } & Record<string, unknown>;
  const places = SHAPES[def.type];
  if (!places) throw unknownShape(at, `\`${def.type}\``);
  if (!(s instanceof z.ZodType)) throw unknownShape(at, `\`${def.type}\`(zod/mini)`);
  if (above.includes(s)) throw unknownShape(at, `\`${def.type}\`(자기를 다시 담음)`);
  // `checks` (`.int()`, `.min()`) narrow a value and name no field.
  for (const [k, v] of Object.entries(def))
    if (k !== "checks" && !places.includes(k) && [v].flat().some((x) => x instanceof z.core.$ZodType))
      throw unknownShape(at, `\`${def.type}\`의 \`${k}\``);

  const within = [...above, s];
  const field = (k: string, v: z.ZodType, leftOut: boolean) => {
    const place = `${at}.${named(k, at)}`;
    return [...fieldsLeftOut(v, place, within), ...(leftOut ? [place] : [])];
  };
  if (s instanceof z.ZodObject) {
    const rest = s.def.catchall as z.ZodType | undefined;
    // `strictObject` has `never` there: no other field.
    const others = rest && rest.def.type !== "never" ? fieldsLeftOut(rest, `${at}[catchall]`, within) : [];
    // `looseObject`, `.catchall(z.string())`: a field of any name gets through, and none of them can be told here.
    if (rest && rest.def.type !== "never" && !others.length)
      throw unknownShape(at, "`object`(이름을 적지 않은 필드도 받음)");
    // A field only one of the choices has may be left out, too: the message then has another choice.
    const lacked = (k: string) => choices.some((o) => !(o instanceof z.ZodObject && k in o.shape));
    return [
      ...Object.entries(s.shape as Record<string, z.ZodType>).flatMap(([k, v]) =>
        field(k, v, mayBeLeftOut(v) || lacked(k)),
      ),
      ...others,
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
    if (keyType.def.type === "string" && !loose) return fieldsLeftOut(valueType, at, within);
    if (loose || !(keyType instanceof z.ZodEnum || keyType instanceof z.ZodLiteral))
      throw unknownShape(at, `\`record\`(${loose ? "loose" : `키가 \`${keyType.def.type}\``})`);
    // Named keys are fields: `partialRecord` leaves any of them out, `record` one whose value may be left out.
    const keys = keyType instanceof z.ZodEnum ? keyType.options : [...keyType.values];
    return keys.flatMap((k) => field(String(k), valueType, partial === true || mayBeLeftOut(valueType)));
  }
  return places.flatMap((k) =>
    [def[k]].flat().flatMap((v, i, all) => {
      if (!(v instanceof z.core.$ZodType)) return [];
      const place = Array.isArray(def[k]) ? `${at}[${def.type} ${i + 1}]` : k === "rest" ? `${at}[rest]` : at;
      const instead = s instanceof z.ZodUnion ? (all as z.ZodType[]).filter((o) => o !== v) : [];
      return fieldsLeftOut(v as z.ZodType, place, within, [...choices, ...instead]);
    }),
  );
}

/**
 * Each part by every name its `type` may have, and its fields that may be left out; then the message's own (#725), its
 * `parts` aside: those are the parts already walked. No two places have one name.
 */
function namesIn(parts: readonly z.ZodType[], message?: z.ZodObject): string[] {
  const places = new Map<string, string>();
  const add = (name: string, place: string) => {
    const first = places.get(name);
    if (first !== undefined)
      throw new Error(
        `두 자리의 이름이 같다(${name}): ${first}, ${place} — 한쪽의 이름을 바꾸고 목록에 올린다: ${LIST_IT}`,
      );
    places.set(name, place);
  };
  const addFields = (s: z.ZodType, at: string) => {
    for (const place of fieldsLeftOut(s, at)) add(place.replace(/\[[^\]]*\]/g, ""), place);
  };
  for (const [i, part] of parts.entries())
    for (const name of partNames(part, `${i + 1}번째 파트`)) {
      add(name, `${i + 1}번째 파트`);
      addFields(part, name);
    }
  if (message) addFields(message.omit({ parts: true }), "message");
  return [...places.keys()];
}

const components = ANSWER_COMPONENTS.flatMap(({ message: m }) =>
  m.kind === "optional-field" ? [`${m.part}.${m.field}`] : m.kind === "part" ? [m.part] : [],
);
// Two cards of one part (깊이 조사, 토론): its name once.
const cardParts = new Set(ANSWER_CARDS.flatMap(({ message: m }) => (m.kind === "part" ? [m.part] : [])));
const listed = [...components, ...cardParts, ...Object.keys(NOT_COMPONENTS)];
const missingFrom = (parts: readonly z.ZodType[], message?: z.ZodObject) =>
  namesIn(parts, message).filter((s) => !listed.includes(s));

describe("a new part or field of an answer is listed first (#608)", () => {
  it("every message part and every field of one, or of the message, that may be left out: a component's, a card's, or listed with why it is none", () => {
    expect(
      Message.shape.parts.element,
      `메시지의 파트가 이 시험이 읽는 \`MessagePart\`와 다르다 — 새 파트는 \`MessagePart\`에 더하고 그 이름을 목록에 올린다: ${LIST_IT}`,
    ).toBe(MessagePart);
    const missing = missingFrom(MessagePart.options, Message);
    expect(missing, TODO(missing)).toEqual([]);
    // Each by its own name, once: no line for a group, none left behind by a field that is gone.
    expect([...listed].sort(), "목록에만 있거나 두 번 적힌 것이 있다").toEqual(
      namesIn(MessagePart.options, Message).sort(),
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
    [
      "what only one of the choices has",
      table(z.union([text, z.array(z.object({ zoom: z.object({ min: text }) }))])),
      ["table.display.zoom"],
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

  it("the walk names a new field of the message itself, and its parts' fields once (#725)", () => {
    const parts = table(text.optional());
    const message = z.object({
      id: text,
      parts: z.array(parts[0]!),
      card: z.object({ zoom: text }).optional(),
    });
    expect(missingFrom(parts, message)).toEqual(["table.display", "message.card"]);
    expect(missingFrom([], Message.extend({ card: text.optional() }))).toEqual(["message.card"]);
    expect(() => namesIn(parts, message.loose())).toThrow("이 시험이 모르는 스키마 꼴: message의 `object`");
  });

  const loop: z.ZodType = z.object({
    get next() {
      return loop.optional();
    },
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
    ["fields of any name, of one kind", table(z.object({}).catchall(text)), "table.display의 `object`"],
    ["a shape that holds itself", table(loop), "table.display.next의 `object`(자기를 다시 담음)"],
    [
      "a shape of zod/mini",
      table(mini.object({}) as unknown as z.ZodType),
      "table.display의 `object`(zod/mini)",
    ],
    ["a part whose name cannot be read", [z.object({ type: text })], "1번째 파트의 `type`(`string`)"],
  ])("what the walk does not know stops it, with its place and name: %s", (_n, parts, said) => {
    expect(() => namesIn(parts)).toThrow(`이 시험이 모르는 스키마 꼴: ${said}`);
  });

  // What a developer reads, whole: the place, what is wrong, and how to list it.
  const how =
    "답변에 그림, 차트, 지도, 카드처럼 보이는 요소이면 규약(docs/decisions/answer-components.md)대로 ANSWER_COMPONENTS(상태가 바뀌거나 누르는 카드는 ANSWER_CARDS)에 먼저 올리고, " +
    "요소가 아니면 packages/shared/src/answer-components.ts의 NOT_COMPONENTS에 까닭을 한 줄 적는다.";
  const badName = (at: string, name: string) =>
    `쓸 수 없는 이름: ${at}의 "${name}" — 빈 이름과 \`.\`, \`[\`, \`]\`가 든 이름은 다른 자리와 구별되지 않는다. 이름을 바꾸고 목록에 올린다: ${how}`;
  const said = (parts: z.ZodType[]) => {
    try {
      return TODO(missingFrom(parts));
    } catch (e) {
      return (e as Error).message;
    }
  };
  const zoom = z.object({ zoom: text.optional() });
  it.each<[string, z.ZodType[], string]>([
    [
      "a part named as a field's place",
      [
        z.object({ type: z.literal("table"), chart: text.optional() }),
        z.object({ type: z.literal("table.chart") }),
      ],
      badName("2번째 파트의 `type`", "table.chart"),
    ],
    [
      "a field named as a deeper field's place",
      [z.object({ type: z.literal("table"), "columns.unit": text.optional() })],
      badName("table", "columns.unit"),
    ],
    ["a required field with a bracket", table(z.object({ "a[0]": zoom })), badName("table.display", "a[0]")],
    ["a named key", table(z.partialRecord(z.enum(["a]"]), text)), badName("table.display", "a]")],
    ["an empty name", [z.object({ type: z.literal("") })], badName("1번째 파트의 `type`", "")],
    [
      "a part named by an enum",
      [z.object({ type: z.enum(["text", "notice"]) })],
      `목록에 없는 것: notice — ${how}`,
    ],
    [
      "a shape the walk does not know",
      table(text.default("")),
      "이 시험이 모르는 스키마 꼴: table.display의 `default` — 아는 꼴로 바꾸거나 apps/server/test/answer-catalog.test.ts에 읽는 법을 더하고, " +
        `그 이름을 목록에 올린다: ${how}`,
    ],
    [
      "a part whose name cannot be read",
      [z.object({ type: text })],
      "이 시험이 모르는 스키마 꼴: 1번째 파트의 `type`(`string`) — `literal`이나 `enum`으로 바꾸거나 apps/server/test/helpers/answer-parts.ts의 `partNames`에 읽는 법을 더하고, " +
        `그 이름을 목록에 올린다: ${how}`,
    ],
    [
      "one name in two choices",
      table(z.union([zoom, zoom.extend({ a: text })])),
      `두 자리의 이름이 같다(table.display.zoom): table.display[union 1].zoom, table.display[union 2].zoom — 한쪽의 이름을 바꾸고 목록에 올린다: ${how}`,
    ],
    [
      "one name for two parts",
      [...table(text), ...table(text)],
      `두 자리의 이름이 같다(table): 1번째 파트, 2번째 파트 — 한쪽의 이름을 바꾸고 목록에 올린다: ${how}`,
    ],
  ])("the whole of what it says: %s", (_n, parts, whole) => {
    expect(said(parts)).toBe(whole);
  });
});

/**
 * The places an answer's cards, marks and blocks go into (`readonly Catalogued<T>[]`: `Parts.tsx`, `Markdown.tsx`, the
 * server's `markdown.ts` and `visual.ts`) take only things that say a name of the catalogue (`catalogued`), and nothing
 * once they are made. The type check says so, not this run: `pnpm typecheck` fails here ("Unused '@ts-expect-error'
 * directive") when another name, or a late one, gets through.
 */
describe("a card, a mark or a block goes in by a name that is listed first (#608)", () => {
  const on = Math.random() < 2;
  const base = [catalogued("md.base", 1), catalogued("md.html", 2)];
  it("takes the names of the catalogue and gives the things back in the order they are written", () => {
    expect(inOrder(...base, ...(on ? [catalogued("md.math", 3)] : []), catalogued("visual", 4))).toEqual([
      1, 2, 3, 4,
    ]);
    expect(inOrder(...base, ...(on ? [] : [catalogued("md.math", 3)]))).toEqual([1, 2]);
    expect(inOrder(catalogued(on ? "md.math" : "card.schedule", 5))).toEqual([5]);
    // The same name twice: both stay, neither takes the other's place.
    expect(inOrder(...base, catalogued("md.base", 6))).toEqual([1, 2, 6]);
    for (const [name, why] of Object.entries(TEXT_MARKS)) expect(why.trim(), name).not.toBe("");
    expect([...ANSWER_COMPONENTS, ...ANSWER_CARDS].map((c) => c.id).filter((id) => id in TEXT_MARKS)).toEqual(
      [],
    );
  });

  it("any other name is a type error", () => {
    // @ts-expect-error a card that is not listed
    inOrder(...base, catalogued("card.form", 3));
    // @ts-expect-error … nor one added by a condition
    inOrder(...base, ...(on ? [catalogued("card.form", 3)] : []));
    // @ts-expect-error … nor one of two branches
    inOrder(...base, ...(on ? [catalogued("card.form", 3)] : [catalogued("md.math", 3)]));
    // @ts-expect-error … nor a name a condition chooses
    inOrder(...base, catalogued(on ? "card.form" : "md.math", 3));
    // @ts-expect-error … nor one whose value has no type of its own (a plugin without types)
    inOrder(...base, catalogued("card.form", JSON.parse("3")));
    // @ts-expect-error a message field is no name for a card or a mark
    inOrder(...base, catalogued("table.source", 3));
    // @ts-expect-error a name of any text
    inOrder(...base, catalogued(String(on), 3));
    // @ts-expect-error … nor the names of a table that does not say them
    inOrder(...Object.entries({} as Record<string, number>).map(([name, n]) => catalogued(name, n)));
    // @ts-expect-error a thing put in without a name
    inOrder(...base, 3);
    // @ts-expect-error … nor one made to look as if it had one
    inOrder(...base, { item: 3 });
  });

  it("nothing goes into a place once it is made", () => {
    const place: readonly Catalogued<number>[] = [...base];
    const late = () => {
      // @ts-expect-error a thing without a name put at the end
      place.push(3);
      // @ts-expect-error … nor one with a name of the catalogue: it is written where the place is made
      place.push(catalogued("md.math", 3));
      // @ts-expect-error put in another's stead
      place[0] = 3;
      // @ts-expect-error … nor one with a name
      place[0] = catalogued("md.math", 3);
      // @ts-expect-error put in between
      place.splice(0, 1, 3);
      // @ts-expect-error the thing under a name changed for another
      place[0]!.item = 3;
    };
    expect(late).toBeTypeOf("function");
    expect(inOrder(...place)).toEqual([1, 2]);
  });

  it("the error names what is missing and says how to list it, in the words of the failures above", () => {
    const said =
      "목록에 없는 것: card.form — 답변에 그림, 차트, 지도, 카드처럼 보이는 요소이면 규약(docs/decisions/answer-components.md)대로 ANSWER_COMPONENTS(상태가 바뀌거나 누르는 카드는 ANSWER_CARDS)에 먼저 올리고, 요소가 아니면 packages/shared/src/answer-components.ts의 TEXT_MARKS에 까닭을 한 줄 적는다.";
    // The type `catalogued` asks of such a name is this very text.
    type Asked = Parameters<typeof catalogued<"card.form", number>>[0];
    const same: Asked extends typeof said ? true : false = true;
    expect(same).toBe(true);
    expect(TODO(["card.form"]).replace("NOT_COMPONENTS", "TEXT_MARKS")).toBe(said);
  });
});
