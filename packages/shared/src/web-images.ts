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
  /** Pictures one answer may hold (확정 2). */
  perAnswer: 3,
  /** Characters of a caption (written by the model, shown as text). */
  captionChars: 120,
  /** Characters of a source page address as stored and shown (`FileFigure.pageUrl`). */
  pageUrlChars: 2048,
} as const;

/**
 * A figure marker as it stands alone in a paragraph of the answer: `[그림 1]` … `[그림 9]` — in the markdown source
 * also with its brackets escaped (`\[그림 1\]`, which the screen shows as the same text).
 */
export const FIGURE_MARKER = /^\\?\[그림 ([1-9])\\?\]$/;

/** The marker of figure `n`. */
export const figureMarker = (n: number) => `[그림 ${n}]`;

const PICTURE_KO = "(?:사진|이미지|그림|짤)";
/** "Without pictures", said outright: always wins (확정 2 — no image search, no picture). */
const NO_PICTURES = [
  new RegExp(
    `${PICTURE_KO}\\s*(?:은|는|이|가|을|를|도)?\\s*(?:없이|빼고|빼서|말고|제외|필요\\s*없|안\\s*(?:넣|붙|보여|줘|돼)|넣지|붙이지|보여\\s*주지|주지\\s*마|생략|금지)`,
  ),
  /\b(?:without|no|skip|omit|exclude)\s+(?:any\s+|the\s+)?(?:images?|pictures?|photos?|pics?)\b/i,
  /\b(?:don'?t|do\s+not|never)\s+(?:show|add|include|attach|use|send|give)\b[^.?!\n]{0,30}\b(?:images?|pictures?|photos?|pics?)\b/i,
  /\b(?:images?|pictures?|photos?|pics?)\s+(?:are\s+|is\s+)?(?:not\s+needed|unnecessary)\b/i,
];
/** Asking to be shown or given pictures: a picture word and, right after it, a verb of showing or giving. */
const GIVE_PICTURES = [
  new RegExp(
    `${PICTURE_KO}(?:들)?\\s*(?:도|을|를|이|가|은|는|로|으로|과|와|이랑|랑|하고|으로도|로도)?\\s*(?:(?:좀|하나|한\\s*장|몇\\s*장|두\\s*장|세\\s*장|같이|함께|도)\\s*)*(?:보여|보이|찾아|넣어|붙여|첨부|가져|띄워|곁들|포함|올려|달아|있으면|있어|있나|있을까|줘|주세|주실|부탁)`,
  ),
  /\b(?:show|find|add|include|attach|display|give|send|get)\b[^.?!\n]{0,30}\b(?:images?|pictures?|photos?|pics?)\b/i,
  /\b(?:images?|pictures?|photos?|pics?)\s+(?:of|please)\b/i,
  /\bwith\s+(?:some\s+|a\s+few\s+)?(?:images?|pictures?|photos?|pics?)\b/i,
];

/**
 * Whether a user's message asks for pictures (확정 2: web pictures only when asked) — on purpose a simple, documented
 * word check (docs/ops.md §17.4):
 * - saying they are not wanted wins (`사진 없이`, `이미지 빼고`, `without images`, `no pictures`, `don't show photos`);
 * - otherwise a picture word (사진·이미지·그림·짤, photo/image/picture/pic) with a verb of showing or giving right after
 *   it (`사진 보여줘`, `이미지도 넣어 줘`, `show me a photo`, `pictures of …`). Talking about pictures (`이미지 파일
 *   형식의 차이`) is not asking for one.
 */
export function asksForPictures(text: string): boolean {
  if (NO_PICTURES.some((re) => re.test(text))) return false;
  return GIVE_PICTURES.some((re) => re.test(text));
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
