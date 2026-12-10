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

/**
 * Whether a user's message asks for pictures (확정 2: web pictures only when asked) — a plain word check, on purpose
 * simple and documented (docs/ops.md §17.4): 사진·이미지·그림·짤, or the English words photo(s), image(s),
 * picture(s), pic(s) as whole words. A turn that does not say so gets no image search and no web picture.
 */
export function asksForPictures(text: string): boolean {
  return /사진|이미지|그림|짤/.test(text) || /\b(photos?|images?|pictures?|pics?)\b/i.test(text);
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
