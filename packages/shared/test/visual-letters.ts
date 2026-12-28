import type { ChartLayout, VzShape } from "../src/index.js";

/** A drawing's texts, and which of them would lie on each other or outside where letters are widest (#412 C5). */
export type Text = Extract<VzShape, { k: "text" }>;
export const texts = (l: ChartLayout) => l.shapes.filter((s): s is Text => s.k === "text");

/**
 * A text's width where it is widest (review 1 P1), as browsers drew each kind of letter at 11px: Hangul and "…" a full em
 * on a device without the fonts the drawing names, digits in Apple's, capitals in Arial's.
 */
const EM: [RegExp, number][] = [
  [/[가-힣…]/, 1],
  [/[MWmw%]/, 0.974],
  [/[A-Z]/, 0.778],
  [/[ilr.,:() ]/, 0.32],
  [/./, 0.643],
];
export const widest = (s: string, size: number) =>
  size * [...s].reduce((w, ch) => w + EM.find(([kind]) => kind.test(ch))![1], 0);
/** Texts that lie on each other, drawn that wide (80% of the size over the baseline, 20% under it). */
export function overlaps(l: ChartLayout): string[] {
  const box = texts(l).map((s) => {
    const w = widest(s.t, s.size);
    const x0 = s.anchor === "start" ? s.x : s.anchor === "end" ? s.x - w : s.x - w / 2;
    return { t: s.t, x0, x1: x0 + w, y0: s.y - s.size * 0.8, y1: s.y + s.size * 0.2 };
  });
  return box.flatMap((p, i) => [
    ...(p.x0 < -0.1 || p.x1 > l.width + 0.1 || p.y0 < 0 || p.y1 > l.height ? [`${p.t} is out`] : []),
    ...box
      .slice(i + 1)
      .filter((q) => p.x0 < q.x1 - 0.1 && q.x0 < p.x1 - 0.1 && p.y0 < q.y1 && q.y0 < p.y1)
      .map((q) => `${p.t} × ${q.t}`),
  ]);
}
