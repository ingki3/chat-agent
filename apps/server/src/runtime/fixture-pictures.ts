/**
 * The e2e's synthetic web pictures (#307, #332): their sizes and coloured blocks, so the e2e can read back from the
 * screen which part of a picture is shown and at what scale along each axis. The FakeRuntime's fixtures paint them
 * (fake-citations.ts); free of imports on purpose: e2e/web-images.spec.ts loads it as source.
 */

/** The colours: far apart from each other and from the frame line drawn over a picture's edge. */
export const PICTURE_COLOURS = {
  red: [220, 40, 40],
  green: [40, 160, 60],
  blue: [40, 60, 220],
  yellow: [230, 200, 40],
  magenta: [200, 40, 200],
} as const;
export type PictureColour = keyof typeof PICTURE_COLOURS;

export type FixturePicture = {
  width: number;
  height: number;
  /** The colour of pixel (x, y). */
  paint: (x: number, y: number) => PictureColour;
};

/** A frame of bands a tenth thick — red on top, blue at the bottom, yellow at the sides — around green. */
function framed(width: number, height: number): FixturePicture {
  const bx = width / 10;
  const by = height / 10;
  return {
    width,
    height,
    paint: (x, y) =>
      y < by ? "red" : y >= height - by ? "blue" : x < bx || x >= width - bx ? "yellow" : "green",
  };
}

/** Magenta is what must never be shown: the part beyond 1:4 … 4:1. */
export const FIXTURE_PICTURES = {
  /** 성산일출봉 (#307): landscape within the range (8:5) — shown whole. */
  seongsan: framed(320, 200),
  /** Portrait within the range (3:5) — shown whole. */
  tall: framed(300, 500),
  /**
   * 1:5 — shown as 1:4, its top kept: rows 0–479 (red at 0–119 and 360–419, yellow sides), rows 480–599 magenta.
   */
  narrow: {
    width: 120,
    height: 600,
    paint: (x, y) =>
      y >= 480
        ? "magenta"
        : x < 12 || x >= 108
          ? "yellow"
          : y < 120 || (y >= 360 && y < 420)
            ? "red"
            : "green",
  },
  /**
   * 8:1 — shown as 4:1, its centre kept: columns 400–1199 (red at 400–599, yellow at 1000–1199, red top and bottom
   * rows between them), the 400 columns at either end magenta.
   */
  wide: {
    width: 1600,
    height: 200,
    paint: (x, y) =>
      x < 400 || x >= 1200
        ? "magenta"
        : x < 600
          ? "red"
          : x >= 1000
            ? "yellow"
            : y < 20 || y >= 180
              ? "red"
              : "green",
  },
} satisfies Record<string, FixturePicture>;
