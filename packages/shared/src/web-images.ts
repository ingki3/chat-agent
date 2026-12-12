import { z } from "zod";

/**
 * 답변 안 출처 이미지 (#307): a picture from a page the answer read — its representative image (og:image →
 * twitter:image) or a Google image search result (search-google `type: "images"`) — fetched by the server, checked,
 * decoded and re-encoded in a sandbox, and stored as a file of the conversation with its source. The browser only
 * ever loads the server's copy (`/api/files/<id>/content?inline=1`, same origin): never the site's address.
 *
 * In the answer a figure stands as a paragraph of its own, `[그림 N]` — N is the answer's own figure number, given by
 * the server (`web_image_attach`). The answer's `file_ref` part carries the same number (`figure.n`), so the marker
 * points at that answer's file only (a fork copies the file and its part; the marker stays the same).
 */

export const WEB_IMAGE_LIMITS = {
  /** Pictures one answer may hold (확정 2), whether the user asked for them or not (#328). */
  perAnswer: 3,
  /** Characters of a caption (written by the model, shown as text). */
  captionChars: 120,
  /** Characters of a source page address as stored and shown (`FileFigure.pageUrl`). */
  pageUrlChars: 2048,
  /**
   * A picture's sides and shape (the server's checks, `WEB_IMAGE_CHECKS`): each side at least 48 px, the stored copy's
   * long side at most 1600 px (re-encoded down to it), long side ÷ short side at most 8 — so a stored picture's size is
   * always within them. The screen shows any other size as "no size" (#332).
   */
  minSide: 48,
  storedMaxSide: 1600,
  maxAspect: 8,
} as const;

/**
 * A figure marker as it stands alone in a paragraph of the answer: `[그림 1]` … `[그림 9]` — in the markdown source
 * also with its brackets escaped (`\[그림 1\]`, which the screen shows as the same text).
 */
export const FIGURE_MARKER = /^\\?\[그림 ([1-9])\\?\]$/;

/** The marker of figure `n`. */
export const figureMarker = (n: number) => `[그림 ${n}]`;

const PICTURE_KO = "(?:사진|이미지|그림|짤)";
const PICTURE_EN = "(?:images?|pictures?|photos?|pics?)";
/**
 * Not wanted, said outright (no image search, no picture), in the same sentence as a picture word: `없이`, `빼고`,
 * `말고`, `제외`, `생략`, `금지`, `필요 없`, `안 …`, and every `…지 마/말/않` form (`첨부하지 마세요`, `포함하지 말아 줘`,
 * `넣지 않아도`); in English `no`, `without`, `skip`, `don't`, `do not`, `never`, `not … needed`.
 */
const NO_PICTURES = [
  new RegExp(
    `${PICTURE_KO}[^.?!\\n]{0,24}?(?:없이|빼고|빼서|말고|제외|생략|금지|필요\\s*(?:없|않)|지\\s*(?:마|말|않)|안\\s*(?:넣|붙|보여|줘|돼|해|첨부|포함|가져))`,
  ),
  new RegExp(
    `\\b(?:no|without|skip|omit|exclude|don'?t|do\\s+not|never|not)\\b[^.?!\\n]{0,30}\\b${PICTURE_EN}\\b`,
    "i",
  ),
  new RegExp(`\\b${PICTURE_EN}\\s+(?:are\\s+|is\\s+)?(?:not\\s+needed|unnecessary)\\b`, "i"),
];

/**
 * Whether a user's message refuses pictures outright — the only rule of a turn (#328: whether to add pictures is the
 * model's call; #307 확정 2 allowed them only when asked). On purpose a simple word check whose rule table is
 * docs/ops.md §17.4 (the table's examples are tests; a sentence outside it judged wrong is a best-effort miss, replan
 * RZ5): `사진 없이 설명해 줘`, `이미지 빼고 요약해 줘`, `no pictures` refuse; asking for pictures, talking about them
 * (`이미지 파일 형식의 차이`) or not naming them does not.
 */
export function refusesPictures(text: string): boolean {
  return NO_PICTURES.some((re) => re.test(text));
}

/** The figure number of a paragraph's text when it is exactly a marker (surrounding spaces ignored), else undefined. */
export function figureNumber(paragraph: string): number | undefined {
  const m = FIGURE_MARKER.exec(paragraph.trim());
  return m ? Number(m[1]) : undefined;
}

/**
 * What a `file_ref` of an answer's web picture carries (written by the server from its own record, never by a
 * runtime): the answer's figure number, the caption, the source page (the address the server read the page from, or
 * a search result's page) and its site, and the stored copy's size. `withheld`: a shared viewer who may not see web
 * pictures (a youth account, 확정 3) — the caption and the source link stay, the picture does not.
 */
export const FileFigure = z.object({
  n: z.number().int().min(1).max(9),
  caption: z.string().max(400),
  site: z.string().max(400),
  pageUrl: z.string().max(WEB_IMAGE_LIMITS.pageUrlChars),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  withheld: z.literal(true).optional(),
});
export type FileFigure = z.infer<typeof FileFigure>;
