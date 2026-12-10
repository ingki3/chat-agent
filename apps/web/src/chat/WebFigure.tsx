import { createContext } from "react";
import type { FileFigure } from "@agentlee/shared";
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

export function WebFigure({ fig }: { fig: FigureRef }) {
  const { figure } = fig;
  const href = pageHref(figure.pageUrl);
  const site = figure.site || (href ? new URL(href).hostname : "");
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
            {...(figure.width && figure.height ? { width: figure.width, height: figure.height } : {})}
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
