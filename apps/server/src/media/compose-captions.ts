import { nameKey, type ComposeTimeline } from "@agentlee/shared";
import { RENDER_LIMITS, type RenderJob } from "../artifacts/export.js";
import { scrubKnown } from "../secrets/known.js";
import { cueText, FF_COMMON, FPS, H264, PROGRESS, timedCues, type Plan } from "./compose-plan.js";

/**
 * Subtitles drawn into the picture (#238, `burnSubtitles`): this server's ffmpeg draws no text, so the isolated browser
 * of the artifact export draws the cues — one under another on a see-through sheet, each in a row of the same height —
 * and ffmpeg lays the row of the moment over the finished picture. No file is read and no program runs here.
 */

/** In pixels of a 720-pixel short side (1080p: × 1.5). */
const LOOK = { font: 40, line: 54, row: 144, padX: 20, padY: 8 };
const SCALE = 2; // the PNG export's device pixels per CSS pixel
/** A character's width in ems, an estimate on the wide side (measured). The sheet's height decides (`sheetFits`). */
const EM = (ch: string) =>
  ch === " "
    ? 0.3
    : /[a-ln-vx-z]/.test(ch)
      ? 0.56
      : /[%@MWmw]/.test(ch)
        ? 0.9
        : ch < "\x7f"
          ? 0.7
          : /[가-힣]/.test(ch)
            ? 0.87
            : 1;

type Frame = { width: number; height: number };
const unit = (f: Frame) => Math.min(f.width, f.height) / 720;
const lineEm = (f: Frame) => (f.width * 0.9) / unit(f) / LOOK.font - (2 * LOOK.padX) / LOOK.font;

/** A cue's text as it is drawn. */
export const drawnText = (raw: string) => cueText(raw).normalize("NFC");
/** Whether there is something to see in it. */
const seen = (raw: string) => nameKey(drawnText(raw)) !== "";

/** About how many lines a cue takes, wrapped at spaces (a longer word is broken). */
export function captionLines(text: string, f: Frame): number {
  const max = lineEm(f);
  let lines = 0;
  for (const l of drawnText(text).split("\n")) {
    let at = 0;
    lines++;
    const put = (w: number) => {
      if (at > 0 && at + w > max) {
        lines++;
        at = 0;
      }
    };
    for (const word of l.split(/(?<= )/)) {
      const ems = [...word].map(EM);
      put(ems.reduce((a, b) => a + b, 0));
      for (const w of ems) {
        put(w);
        at += w;
      }
    }
  }
  return lines;
}

/** Why these subtitles cannot be drawn in (undefined: they can), for the model: none at all, or over two lines. */
export function captionHint(t: ComposeTimeline, f: Frame): string | undefined {
  if (!(t.subtitles ?? []).some((s) => seen(s.text)))
    return "burnSubtitles: there is no subtitle to draw — add subtitles, or leave it out";
  const long = (t.subtitles ?? []).flatMap((s, i) =>
    seen(s.text) && captionLines(s.text, f) > 2 ? [i] : [],
  );
  return long.length
    ? `subtitles[${long.slice(0, 20).join(", ")}]: over two lines when drawn into the picture (a line is about ${Math.floor(lineEm(f))} Korean characters) — split each into shorter cues`
    : undefined;
}

/** `raw`: the cue's text as the timeline has it (`sheetBody` makes what is drawn of it). */
export type CaptionSheet = { rows: number; cues: { start: number; end: number; raw: string }[] };

/**
 * Which cues go on which sheet, and when (frames of the result): row 0 is empty (shown between cues), then a row per
 * cue. Undefined: not every cue has a frame of its own.
 */
export function captionSheets(t: ComposeTimeline, plan: Plan): CaptionSheet[] | undefined {
  const asked = (t.subtitles ?? []).filter((s) => seen(s.text));
  const cues = timedCues(asked, FPS, plan.frames / FPS);
  if (!cues.length || cues.length !== asked.length) return undefined;
  // Half the height a PNG may have: a full one of 1080p rows took 616 MB of the browser's 768 MB.
  const perSheet = Math.floor(RENDER_LIMITS.maxHeight / 2 / ((LOOK.row * unit(plan)) / SCALE)) - 1;
  const out: CaptionSheet[] = [];
  for (let i = 0; i < cues.length; i += perSheet) {
    const part = cues.slice(i, i + perSheet);
    out.push({
      rows: part.length + 1,
      cues: part.map((c, n) => ({ start: c.start, end: c.end, raw: asked[i + n]!.text })),
    });
  }
  return out;
}

/**
 * A sheet's page, made just before it is drawn: the texts go through the mask once more here. Undefined: nothing to see
 * is left of a cue.
 */
export function sheetBody(s: CaptionSheet, plan: Plan): string | undefined {
  const texts = s.cues.map((c) => scrubKnown(drawnText(c.raw)));
  if (texts.some((t) => !nameKey(t))) return undefined;
  const k = unit(plan) / SCALE;
  const px = (n: number) => `${n * k}px`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const style =
    `*{margin:0;box-sizing:border-box}html,body{background:transparent}` +
    `p{width:${plan.width / SCALE}px;min-height:${px(LOOK.row)};padding:0 ${(plan.width * 0.05) / SCALE}px;display:flex;align-items:flex-end;justify-content:center}` +
    `span{max-width:100%;padding:${px(LOOK.padY)} ${px(LOOK.padX)};border-radius:${px(10)};background:rgba(0,0,0,.62);color:#fff;text-align:center;` +
    `font:600 ${px(LOOK.font)}/${px(LOOK.line)} "Apple SD Gothic Neo","Noto Sans KR",sans-serif;white-space:pre-wrap;tab-size:2;word-break:keep-all;overflow-wrap:anywhere;text-wrap:balance}`;
  return `<!doctype html><html lang="ko"><meta charset="utf-8"><style>${style}</style><p></p>${texts
    .map((t) => `<p><span>${esc(t)}</span></p>`)
    .join("")}</html>`;
}

/** The render of a sheet. */
export const sheetJob = (s: CaptionSheet, plan: Plan): RenderJob => ({
  format: "png",
  doc: { type: "text/html; charset=utf-8", csp: ["default-src 'none'; style-src 'unsafe-inline'"], body: "" },
  lateBody: () => sheetBody(s, plan),
  scripts: false,
  clear: true,
});

/** The sheet's picture has exactly its rows: a cue that took more room than its row makes it taller. */
export const sheetFits = (png: Buffer, s: CaptionSheet, plan: Plan): boolean =>
  png.length > 24 &&
  png.readUInt32BE(20) === s.rows * LOOK.row * unit(plan) &&
  png.readUInt32BE(16) >= plan.width;

/** The finished picture with the rows over it (cwd `work/`): the pieces decoded once, encoded once more. */
export function burnArgs(plan: Plan, sheets: readonly CaptionSheet[]): string[] {
  const H = LOOK.row * unit(plan);
  // Above the edge: 5 %, on an upright picture 14 % (a phone app's own buttons lie there).
  const y = plan.height - H - Math.round(plan.height * (plan.height > plan.width ? 0.14 : 0.05));
  const graph = [`[0:v]settb=1/${FPS},setpts=N,fps=${FPS}[v0]`];
  for (const [i, s] of sheets.entries()) {
    const row = s.cues.map((c, k) => `${k + 1}*between(n,${c.start},${c.end - 1})`).join("+");
    graph.push(
      `[${i + 1}:v]format=yuva420p,loop=loop=-1:size=1:start=0,settb=1/${FPS},setpts=N,crop=${plan.width}:${H}:0:'${H}*(${row})'[c${i}]`,
      `[v${i}][c${i}]overlay=0:${y}:shortest=1[v${i + 1}]`,
    );
  }
  return [
    ...FF_COMMON,
    ...PROGRESS,
    "-protocol_whitelist",
    "file,pipe",
    "-f",
    "concat",
    "-safe",
    "1",
    "-i",
    "list.ffconcat",
    ...sheets.flatMap((_, i) => [
      "-protocol_whitelist",
      "file,pipe",
      "-f",
      "png_pipe",
      "-i",
      `captions-${i}.png`,
    ]),
    "-filter_complex",
    graph.join(";"),
    "-map",
    `[v${sheets.length}]`,
    ...H264,
    "burned.mp4",
  ];
}
