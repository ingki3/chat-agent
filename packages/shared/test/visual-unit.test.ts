import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { chartLayout, fitText, parseVisualBlock, textWidth, type InlineChart } from "../src/index.js";
import { overlaps, texts, type Text } from "./visual-letters.js";

/**
 * #575: a drawing says its unit whole, however long the name before it. Each axis is looked at by itself: the other
 * one's unit does not stand in for it.
 */
const HANGUL = "가나다라마바사아자차카타파하거너더러머버서어저처커터퍼허고노도로모보소오조초코토";
const LONG = HANGUL.slice(0, 20);
const NAMES = [
  undefined,
  "가",
  "가나",
  HANGUL.slice(0, 10),
  HANGUL,
  "GDP 10억 원당 CO2 배출량 (tCO2e)",
  "[;'|!]".repeat(6),
];
const UNITS = ["원", "백만 원", "A(ii)", "[kg]/[일]", LONG, "W".repeat(20), "|!;'[ ".repeat(3)];
const WIDTHS = [280, 288, 322, 360, 390, 545, 568, 720, 760];
type Axis = { at: "left" | "right" | "under"; name?: string | undefined; unit?: string | undefined };
type Case = { spec: { type: string } & Record<string, unknown>; axes: Axis[] };
type Layout = ReturnType<typeof chartLayout>;

const draw = (spec: object, width: number) => {
  const r = parseVisualBlock("chart", JSON.stringify(spec));
  if (!r.ok) throw new Error(r.reason);
  return chartLayout(r.block.spec as InlineChart, width);
};
const whole = ({ name, unit }: Axis) =>
  name ? (unit ? `${name} (${unit})` : name) : unit ? `단위: ${unit}` : "";
/** The caption drawn for an axis: whole, or its name cut before the whole unit; undefined where the unit is not whole. */
const drawn = (l: Layout, a: Axis): Text | undefined =>
  texts(l).find((t) => {
    const tail = a.unit ? `… (${a.unit})` : "…";
    return (
      t.fill === "muted" &&
      (a.at === "under"
        ? t.anchor === "middle"
        : a.at === "right"
          ? t.anchor === "end" && t.x === l.width - 12
          : t.anchor === "start" && t.x === 12) &&
      (t.t === whole(a) || (!!a.name && t.t.endsWith(tail) && a.name.startsWith(t.t.slice(0, -tail.length))))
    );
  });
/**
 * The room a caption under the plot had before, unrounded: worked out again from the labels, since a layout gives its
 * places rounded. So each drawing is on one side: as it was before (C2), or looked at for texts on each other (C3).
 */
function roomUnder(l: Layout, spec: Case["spec"]): number {
  const w = (s: string) => textWidth(s, 11);
  const ticks = (side: "x" | "y") => l.axes.find((x) => x.side === side)!.labels;
  const [first, last] = [w(ticks("x")[0]!) / 2, w(ticks("x").at(-1)!) / 2];
  if (spec.type === "scatter") {
    const left = Math.max(12 + (Math.max(...ticks("y").map(w)) + 8), first + 2);
    return Math.max(40, l.width - Math.max(22, last + 2) - left);
  }
  const name = Math.min(l.width * 0.34, Math.max(...labels.map(w))) + 10;
  const left = Math.max(12 + name, first + 2);
  const end = Math.max(...one[0]!.values.map((v) => w(v.toLocaleString("en-US")))) + 8;
  const plot = Math.max(40, l.width - 12 - Math.max(end, last) - left);
  return Math.min(plot, 2 * Math.min(left + plot / 2, l.width - left - plot / 2) - 4);
}
/** Whether the room each of `of` had before cut its unit. */
const cutBefore = (l: Layout, { spec, axes }: Case, of = axes) =>
  of.some((a) => {
    const line = l.width - 24;
    const own =
      a.at === "under"
        ? roomUnder(l, spec)
        : spec.type === "scatter"
          ? line
          : line / (axes.length > 1 || a.at === "right" ? 2 : 1) - 8;
    return !!a.unit && textWidth(whole(a), 11) > own;
  });

const labels = ["수도권과 강원 지역을 더한 곳", "영남"];
const one = [{ name: "값", values: [1234567, -20] }];
const two = [
  { name: "막대", values: [1, 2], mark: "bar" },
  { name: "선", values: [3, 4], mark: "line", axis: "right" },
];
const points = [
  {
    name: "점",
    points: [
      { x: 1, y: 2 },
      { x: 1000001, y: 4 },
    ],
  },
];
const combo = (l: Omit<Axis, "at">, r: Omit<Axis, "at">): Case => ({
  spec: { type: "combo", labels, series: two, yLabel: l.name, unit: l.unit, y2Label: r.name, unit2: r.unit },
  axes: [
    { at: "left" as const, ...l },
    { at: "right" as const, ...r },
  ].filter((a) => whole(a)),
});
const single = (type: string, name: string | undefined, unit: string | undefined): Case => ({
  spec: { type, labels, series: one, yLabel: name, unit },
  axes: [{ at: type === "hbar" ? "under" : "left", name, unit }],
});
const scatter = (y: Omit<Axis, "at">, x: Omit<Axis, "at">): Case => ({
  spec: { type: "scatter", series: points, yLabel: y.name, unit: y.unit, xLabel: x.name, xUnit: x.unit },
  axes: [
    { at: "left", ...y },
    { at: "under", ...x },
  ],
});
/** Every name with every unit; a second axis has another name and another unit, or no unit, or is not there. */
const CASES: Case[] = NAMES.flatMap((name, i) =>
  UNITS.flatMap((unit, k) => {
    const a = { name, unit };
    const b = { name: NAMES[(i + k + 1) % NAMES.length], unit: UNITS[(k + 1) % UNITS.length] };
    return [
      ...["bar", "stacked", "line", "area", "hbar"].map((type) => single(type, name, unit)),
      scatter(a, b),
      combo(a, b),
      combo(a, {}),
      combo({}, a),
      combo(a, { name: HANGUL }),
      combo({ name: "W".repeat(24) }, a),
    ];
  }),
);
/** What is wrong with a drawing: a unit not whole, or in one made anew a caption out of it or on another text. */
function wrong(c: Case, width: number, l = draw(c.spec, width)): string[] {
  const { spec, axes } = c;
  // A combo's two share a line, so both are made anew; a scatter's do not.
  const anew = axes.filter((a) => cutBefore(l, c, spec.type === "scatter" ? [a] : axes));
  const lost = axes
    .filter((a) => (a.unit || anew.includes(a)) && !drawn(l, a))
    .map((a) => `${whole(a)} is cut`);
  const met = overlaps(l).filter((o) =>
    anew.some((a) => {
      const t = drawn(l, a)?.t;
      return !!t && (o === `${t} is out` || o.startsWith(`${t} × `) || o.endsWith(` × ${t}`));
    }),
  );
  return [...lost, ...met].map((w) => `${spec.type} ${width}: ${w}`);
}

describe("#575: the unit of a value axis is whole, only its name is cut", () => {
  it("in the seven kinds, at each axis, whatever the lengths; a caption made anew is inside and on no other text (C1, C3)", () => {
    expect(CASES.flatMap((c) => WIDTHS.flatMap((w) => wrong(c, w)))).toEqual([]);
  });

  it("at every width from 280 to 760 (C1, C3: review 1)", () => {
    const found = [undefined, "가", HANGUL].flatMap((name) =>
      ["A(ii)", "[kg]/[일]", LONG].flatMap((unit) => [
        single("bar", name, unit),
        single("hbar", name, unit),
        scatter({ name, unit }, { name, unit: "|!;'[" }),
        combo({ name, unit }, { name: "이익률", unit: "%" }),
      ]),
    );
    // The left one was cut by its half; the right one was not, but is wide where letters are widest.
    found.push(combo({ name: "r".repeat(40), unit: LONG }, { name: "W".repeat(24), unit: "원" }));
    const bad: string[] = [];
    for (const c of found) for (let w = 280; w <= 760; w++) bad.push(...wrong(c, w));
    expect(bad).toEqual([]);
  });

  it("combo: two lines and 16px more only where a unit was cut, from there down at every width (C4)", () => {
    for (const [l, r] of [
      [
        { name: HANGUL, unit: "A(ii)" },
        { name: "이익률", unit: "%" },
      ],
      [
        { name: "매출", unit: "원" },
        { name: "r".repeat(30), unit: LONG },
      ],
      [{ name: HANGUL.slice(0, 12), unit: "만 원" }, { name: HANGUL }],
    ] as const) {
      const c = combo(l, r);
      for (let w = 280; w <= 760; w++) {
        const d = draw(c.spec, w);
        const line = (at: "left" | "right") =>
          texts(d).find(
            (t) =>
              t.y > 30 &&
              t.size === 11 &&
              (at === "left" ? t.anchor === "start" && t.x === 12 : t.anchor === "end" && t.x === w - 12),
          )!;
        const more = cutBefore(d, c) ? 16 : 0;
        const plain = draw(combo({ name: "가" }, { name: "나" }).spec, w);
        expect([line("right").y - line("left").y, d.height - plain.height], `${w}`).toEqual([more, more]);
      }
    }
  });

  it("combo with one caption has the whole line, no second one (C4)", () => {
    const h = draw(combo({ name: "가" }, {}).spec, 280).height;
    for (const c of [combo({ name: HANGUL, unit: LONG }, {}), combo({}, { name: HANGUL, unit: LONG })])
      expect(draw(c.spec, 280).height).toBe(h);
  });

  it.each([
    [280, 512, 10329, "9a7ceba3eb9e00aecd820d67f8ec146ff131b0207393915d5568c8e9c14b7629"],
    [520, 760, 14682, "9ca5876dc96b9209b109c6316d8d88fbf9a1bd9b6c222bb5ba7a67d98cc10d0a"],
  ])(
    "from %i to %i, a drawing whose units were whole, or that has none, is as it was, to the letter and the coordinate; any other is right (C2, C3)",
    (from, to, count, pin) => {
      // Pinned as made at dev `ebe6bb9b`, before the change. No drawing is left out: one made anew is looked at instead.
      const hash = crypto.createHash("sha256");
      const bad: string[] = [];
      let n = 0;
      const kept = [
        ...CASES,
        ...["bar", "hbar"].map((type) => single(type, HANGUL, undefined)),
        scatter({ name: HANGUL }, { name: HANGUL }),
        combo({ name: HANGUL }, { name: HANGUL }),
        combo({ name: "매출", unit: "만 원" }, { name: HANGUL }),
        combo({ name: HANGUL }, { unit: "%" }),
      ];
      for (const c of kept)
        for (let w = from; w <= to; w += 8) {
          const l = draw(c.spec, w);
          if (cutBefore(l, c)) {
            bad.push(...wrong(c, w, l));
            continue;
          }
          n++;
          hash.update(JSON.stringify(l));
        }
      expect(bad).toEqual([]);
      expect([n, hash.digest("hex")]).toEqual([count, pin]);
    },
  );

  it("a name without a unit is cut as it was (C2)", () => {
    expect(texts(draw(single("bar", HANGUL, undefined).spec, 280)).map((t) => t.t)).toContain(
      fitText(HANGUL, 11, 248),
    );
  });
});
