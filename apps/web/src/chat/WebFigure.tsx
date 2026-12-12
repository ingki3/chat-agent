import { createContext, type CSSProperties } from "react";
import { WEB_IMAGE_LIMITS, type FileFigure } from "@agentlee/shared";
import { files } from "../api.js";
import "./web-figure.css";

/**
 * 답변 안 출처 이미지 (#307): one web picture of an answer — the server's stored copy only (same origin,
 * `/api/files/<id>/content?inline=1`: the browser never asks the picture's site), its caption as plain text and a link
 * to its source page (the page address the server checked, its domain shown). A withheld picture (a youth viewer of a
 * share, 확정 3) keeps the caption and the link, without the picture.
 */
export type FigureRef = { fileId: string; figure: FileFigure };

/**
 * The figures of the answer being drawn (its own `file_ref` parts, by number) — `[그림 N]` paragraphs of its text become
 * these. `pending`: the answer is still being written (its pictures come with its end): a marker without its figure
 * yet shows a placeholder.
 */
export const AnswerFigures = createContext<{
  figures: ReadonlyMap<number, FigureRef>;
  pending: boolean;
} | null>(null);

/** The safe link of a source page: http(s) only, otherwise no link. */
function pageHref(u: string): string | undefined {
  try {
    const x = new URL(u);
    return x.protocol === "https:" || x.protocol === "http:" ? x.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** The box's ratio (width ÷ height) is kept within 1:4 … 4:1 (#332). */
export const FIGURE_RATIO_LIMIT = 4;

/**
 * How a picture of a stored size is boxed (#332): `ratio` — its own width ÷ height limited to 1:4 … 4:1 (a limit itself
 * is not cut); `crop` — beyond them only the excess is cut, a tall picture keeping its top, a wide one its centre;
 * `naturalWidth` — the box's width at the picture's own scale, which it is never drawn wider than. The rest of the
 * sizing is web-figure.css (the column, the 설정 limits).
 */
export type FigureBox = { ratio: number; crop: "top" | "center" | null; naturalWidth: number };

/** A side of a size the server can have stored: a whole number of px, 48–1600. */
const storedSide = (v: unknown): v is number =>
  Number.isInteger(v) &&
  (v as number) >= WEB_IMAGE_LIMITS.minSide &&
  (v as number) <= WEB_IMAGE_LIMITS.storedMaxSide;

/**
 * The box of a picture by its stored size — or undefined, "no size" (C4: drawn only shrunk to the limits, its own ratio
 * kept, nothing cut), when there is none or it is one the server cannot have stored (a side outside 48–1600 px, or
 * beyond 8:1).
 */
export function figureBox(width: unknown, height: unknown): FigureBox | undefined {
  if (!storedSide(width) || !storedSide(height)) return undefined;
  if (Math.max(width, height) > WEB_IMAGE_LIMITS.maxAspect * Math.min(width, height)) return undefined;
  const k = FIGURE_RATIO_LIMIT;
  // Whole numbers compared as products: exactly 1:4 or 4:1 is within the limits.
  if (width * k < height) return { ratio: 1 / k, crop: "top", naturalWidth: width };
  if (width > height * k) return { ratio: k, crop: "center", naturalWidth: height * k };
  return { ratio: width / height, crop: null, naturalWidth: width };
}

export function WebFigure({ fig }: { fig: FigureRef }) {
  const { figure } = fig;
  const href = pageHref(figure.pageUrl);
  const site = figure.site || (href ? new URL(href).hostname : "");
  const box = figureBox(figure.width, figure.height);
  return (
    <figure className="web-figure" data-testid="web-figure" data-figure={figure.n}>
      {figure.withheld || !fig.fileId ? (
        <div className="web-figure-withheld" data-testid="web-figure-withheld">
          이 계정에서는 웹에서 가져온 그림을 볼 수 없어요.
        </div>
      ) : (
        <a href={files.url(fig.fileId, true)} target="_blank" rel="noopener noreferrer">
          <img
            className="web-figure-image"
            src={files.url(fig.fileId, true)}
            alt={figure.caption}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            // #332: a stored size boxes it (whole, or cut keeping its top or centre); no usable size — "free", only
            // shrunk (no size attributes then: they would fix its width).
            {...(box ? { width: figure.width, height: figure.height } : {})}
            data-fit={box ? (box.crop ?? "whole") : "free"}
            style={
              box
                ? ({
                    "--figure-ratio": String(box.ratio),
                    "--figure-natural-width": `${box.naturalWidth}px`,
                  } as CSSProperties)
                : undefined
            }
            data-testid="web-figure-image"
          />
        </a>
      )}
      <figcaption>
        <span className="web-figure-number">그림 {figure.n}</span>
        {figure.caption}
        {site && (
          <>
            {" · 출처: "}
            <span className="web-figure-source">
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer" data-testid="web-figure-source">
                  {site}
                </a>
              ) : (
                site
              )}
            </span>
          </>
        )}
        {!figure.withheld && fig.fileId && (
          <>
            {" · "}
            <a href={files.url(fig.fileId)} download data-testid="web-figure-download">
              내려받기
            </a>
          </>
        )}
      </figcaption>
    </figure>
  );
}

/** A marker whose picture has not come yet (the answer is still being written). */
export function FigurePending({ n }: { n: number }) {
  return (
    <div className="web-figure web-figure-pending" data-testid="web-figure-pending" role="status">
      그림 {n} 준비 중…
    </div>
  );
}
