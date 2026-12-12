/**
 * 답변 그림 최대 크기 (#332, 설정 → 화면): the most an answer's picture is drawn at — width and height, 200–1,600 px
 * each, 560 × 480 by default. Stored per browser like the theme (theme.ts), not an account setting, and applied as CSS
 * variables on the page root that every picture reads (web-figure.css): a change shows at once in this tab, nothing
 * redrawn. Another tab of the browser that is already open takes it when it is reloaded (as the theme).
 */
export type FigureSize = { width: number; height: number };

export const FIGURE_SIZE = { default: { width: 560, height: 480 }, min: 200, max: 1600 } as const;
const KEY = "agentlee.figureSize";

/** A limit we take: a whole number of px within 200–1,600. */
const allowed = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= FIGURE_SIZE.min && (v as number) <= FIGURE_SIZE.max;

/**
 * The stored limits, each side on its own: a side stored broken or out of range (or nothing stored, or no storage) is
 * the default's.
 */
export function getFigureSize(): FigureSize {
  let stored: unknown = null;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw !== null) stored = JSON.parse(raw);
  } catch {
    // Private mode, or not JSON: the defaults.
  }
  const o = stored !== null && typeof stored === "object" ? (stored as Record<string, unknown>) : {};
  return {
    width: allowed(o.width) ? o.width : FIGURE_SIZE.default.width,
    height: allowed(o.height) ? o.height : FIGURE_SIZE.default.height,
  };
}

/** What the settings fields say, when both are whole numbers within 200–1,600 written in digits; else undefined. */
export function parseFigureSize(width: string, height: string): FigureSize | undefined {
  const num = (t: string) => (/^\d{1,4}$/.test(t) ? Number(t) : NaN);
  const size = { width: num(width), height: num(height) };
  return allowed(size.width) && allowed(size.height) ? size : undefined;
}

/** Puts the limits on the page root, where every picture reads them. */
export function applyFigureSize(size: FigureSize = getFigureSize()): void {
  const root = document.documentElement.style;
  root.setProperty("--figure-max-width", `${size.width}px`);
  root.setProperty("--figure-max-height", `${size.height}px`);
}

/** Keeps the limits in this browser and applies them; false (nothing kept or applied) unless both are allowed. */
export function setFigureSize(size: FigureSize): boolean {
  if (!allowed(size.width) || !allowed(size.height)) return false;
  try {
    localStorage.setItem(KEY, JSON.stringify({ width: size.width, height: size.height }));
  } catch {
    // Private mode etc.: applied, just not kept.
  }
  applyFigureSize(size);
  return true;
}

/** Back to 560 × 480: nothing stored. */
export function resetFigureSize(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing kept to remove.
  }
  applyFigureSize(FIGURE_SIZE.default);
}
