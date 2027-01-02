import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposeTimeline } from "@agentlee/shared";
import {
  findBrowser,
  liveRenderCount,
  sandboxedLauncher,
  unsandboxedLauncher,
} from "../src/artifacts/browser.js";
import {
  Renderer,
  type RendererOptions,
  type RenderJob,
  type RenderResult,
} from "../src/artifacts/export.js";
import {
  burnArgs,
  captionHint,
  captionLines,
  captionSheets,
  drawnText,
  sheetBody,
  sheetFits,
  sheetJob,
} from "../src/media/compose-captions.js";
import { muxArgs, type Plan } from "../src/media/compose-plan.js";
import { sandboxedComposer, type ComposeOutcome } from "../src/media/compose-run.js";
import { runIsolated, type RunIsolatedOptions } from "../src/isolation/sandbox.js";
import { knownSecrets } from "../src/secrets/known.js";

/**
 * Subtitles drawn into the picture (#238, `burnSubtitles`): what fits, when each is shown, the page they are drawn on —
 * then the real browser (tag `browser`) and, on a Mac with it, the real ffmpeg. Made-up texts and pictures only.
 */

const FFMPEG = "/opt/homebrew/bin/ffmpeg";
const FFPROBE = "/opt/homebrew/bin/ffprobe";
const darwin = process.platform === "darwin";
const HAVE_FFMPEG = darwin && fs.existsSync(FFMPEG) && fs.existsSync(FFPROBE);
const BROWSER = findBrowser();

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-captions-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const register = (value: string) => {
  knownSecrets.add(value);
  closers.push(() => knownSecrets.remove(value));
};

/** How long a test waits for what it started. */
const until = (ok: () => boolean) =>
  vi.waitFor(() => expect(ok()).toBe(true), { timeout: 20_000, interval: 5 });

type Cue = { startSec: number; endSec: number; text: string };
const subs = (subtitles?: Cue[]) => ({ clips: [], subtitles }) as unknown as ComposeTimeline;
/** One cue a second, in order. */
const each = (...texts: string[]) => subs(texts.map((text, i) => ({ startSec: i, endSec: i + 1, text })));
const planOf = (width: number, height: number, frames = 9000) => ({ width, height, frames }) as Plan;
const WIDE = planOf(1280, 720);
const TALL = planOf(720, 1280);
const SIZES = [
  [1280, 720],
  [720, 1280],
  [720, 720],
  [1920, 1080],
  [1080, 1920],
  [1080, 1080],
] as const;
/** The texts of a page, as the browser shows them. */
const shown = (body: string | undefined) =>
  [...(body ?? "").matchAll(/<span>([^<]*)<\/span>/g)].map((m) =>
    m[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"),
  );

describe("subtitles to draw into the picture (pure)", () => {
  it("C1: without burnSubtitles the file is put together as before; with it, only the picture's input is another", () => {
    const io = ["-protocol_whitelist", "file,pipe"];
    const args = (picture: string[], subtitles: boolean) => [
      ...["-nostdin", "-hide_banner", "-nostats", "-v", "error", "-filter_threads", "1"],
      ...["-filter_complex_threads", "1", "-progress", "pipe:1"],
      ...[...io, ...picture, ...io, "-f", "mov", "-i", "audio.m4a"],
      ...(subtitles ? [...io, "-f", "ass", "-i", "subs.ass"] : []),
      ...["-map", "0:v:0", "-map", "1:a:0"],
      ...(subtitles ? ["-map", "2:s:0", "-c:s", "mov_text", "-metadata:s:s:0", "language=kor"] : []),
      ...["-c:v", "copy", "-c:a", "copy", "-map_metadata", "-1", "-map_chapters", "-1"],
      ...["-movflags", "+faststart", "-fs", "10", "-f", "mp4", "/o/result.mp4"],
    ];
    const pieces = ["-f", "concat", "-safe", "1", "-i", "list.ffconcat"];
    const file = { out: "/o/result.mp4", maxBytes: 9 };
    expect(muxArgs({ subtitles: true, ...file })).toEqual(args(pieces, true));
    expect(muxArgs({ subtitles: false, burned: false, ...file })).toEqual(args(pieces, false));
    expect(muxArgs({ subtitles: false, burned: true, ...file })).toEqual(
      args(["-f", "mov", "-i", "burned.mp4"], false),
    );
  });

  it("C4: about how many lines a subtitle takes; a word longer than a line is broken", () => {
    for (const [text, wide, tall] of [
      ["짧은 자막", 1, 1],
      ["가".repeat(31), 1, 2],
      ["가".repeat(32), 2, 2],
      ["가".repeat(63), 3, 4],
      ["첫 줄\n다음 줄", 2, 2],
      ["가\n나\n다", 3, 3],
      ["the light never went out again", 1, 2],
    ] as const)
      expect([text, captionLines(text, WIDE), captionLines(text, TALL)]).toEqual([text, wide, tall]);
    // The same text takes the same lines in 720p and 1080p.
    for (const n of [17, 18, 31, 32, 62, 63])
      expect(captionLines("가".repeat(n), planOf(1920, 1080))).toBe(captionLines("가".repeat(n), WIDE));
  });

  it("C4: nothing to draw, or over two lines: says which and what to do — what nobody sees does not count", () => {
    for (const none of [subs(), subs([]), each(""), each(" \n\t"), each("\u2060", "\u200b \u3164")])
      expect(captionHint(none, WIDE)).toContain("no subtitle to draw");
    expect(captionHint(each("짧은 자막", "다음"), WIDE)).toBeUndefined();
    const long = "가 ".repeat(60);
    expect(captionHint(each("짧은 자막", long, "셋째", long), WIDE)).toMatch(
      /^subtitles\[1, 3\]: over two lines .*split each/,
    );
    expect(captionHint(each("보이는 자막", "\u2060\n".repeat(40)), WIDE)).toBeUndefined();
    // Many of them: the first twenty by number, and how many there are.
    const all = (n: number) => captionHint(each(...Array.from({ length: n }, () => long)), WIDE);
    expect(all(20)).toMatch(/^subtitles\[0, .*, 19\]: over two lines /);
    expect(all(25)).toMatch(/^subtitles\[0, .*, 19\] and 5 more \(25 in all\): over two lines .*split each/);
  });

  it("C2: each subtitle on its frames; a full sheet goes on with the next; none without a frame of its own", () => {
    const text = "a\u2060b  ";
    expect(captionSheets(each("\u2060", text, "끝"), planOf(1280, 720, 75))).toEqual([
      {
        rows: 3,
        cues: [
          { start: 30, end: 60, raw: text },
          { start: 60, end: 75, raw: "끝" },
        ],
      },
    ]);
    const many = each(...Array.from({ length: 60 }, (_, i) => `자막 ${i}`));
    expect(captionSheets(many, planOf(1920, 1080))!.map((s) => [s.rows, s.cues[0]!.raw])).toEqual([
      [27, "자막 0"],
      [27, "자막 26"],
      [9, "자막 52"],
    ]);
    expect(captionSheets(many, WIDE)!.map((s) => s.rows)).toEqual([41, 21]);
    const dense = subs(
      Array.from({ length: 16 }, (_, i) => ({ startSec: i * 0.03, endSec: i * 0.03 + 0.03, text: "자막" })),
    );
    expect(captionSheets(dense, planOf(1280, 720, 15))).toBeUndefined();
    expect(captionSheets(each("보임", "영상 뒤"), planOf(1280, 720, 30))).toBeUndefined();
  });

  it("C6: a text is only text on its page; the page has no script and asks for nothing", () => {
    const texts = [
      "<b>굵게</b> & <script>alert(1)</script>",
      '</span></p><img src="https://example.invalid/x.png">',
      "&lt;",
    ];
    const sheet = captionSheets(each(...texts), WIDE)![0]!;
    const body = sheetBody(sheet, WIDE)!;
    expect(shown(body)).toEqual(texts);
    expect(body).not.toMatch(/<(?:b|script|img)\b|url\(|@import/);
    expect(sheetJob(sheet, WIDE)).toMatchObject({
      scripts: false,
      doc: { csp: ["default-src 'none'; style-src 'unsafe-inline'"], body: "" },
    });
  });

  it("C6: a registered value is masked as the page is made, whatever its characters and however it is written", () => {
    const hex = () => crypto.randomBytes(6).toString("hex");
    const written = [(s: string) => s, (s: string) => [...s.normalize("NFD")].join("\u0001")];
    for (const middle of ["", "é", "각", "&<", "&amp;"])
      for (const write of written) {
        const [a, b] = [hex(), hex()];
        const value = `syn-${a}${middle}${b}`;
        const sheet = captionSheets(each(`앞 ${write(value)} 뒤`), WIDE)![0]!;
        expect(shown(sheetBody(sheet, WIDE))).toEqual([`앞 ${value} 뒤`]);
        register(value);
        expect(shown(sheetBody(sheet, WIDE))).toEqual(["앞 [숨김] 뒤"]);
        expect(drawnText(drawnText(write(value)))).toBe(drawnText(write(value)));
      }
  });

  it("C5: a page with nothing to see in one of its rows is none", () => {
    const cue = (raw: string) => ({ start: 0, end: 1, raw });
    expect(sheetBody({ rows: 3, cues: [cue("보임"), cue("\u2060")] }, WIDE)).toBeUndefined();
  });

  it("C2: laid over the finished picture from its frame to its frame, above the edge", () => {
    const sheets = captionSheets(each("하나", "둘"), planOf(1280, 720, 60))!;
    const graph = (plan: Plan) => {
      const args = burnArgs(plan, sheets);
      return args[args.indexOf("-filter_complex") + 1]!;
    };
    expect(graph(WIDE)).toContain("crop=1280:144:0:'144*(1*between(n,0,29)+2*between(n,30,59))'");
    expect(graph(WIDE)).toContain("overlay=0:540:");
    expect(graph(TALL)).toContain("overlay=0:957:");
  });

  it("C2: every input of the run that lays them over has the limits of the other runs", () => {
    const sheets = captionSheets(each(...Array.from({ length: 50 }, (_, i) => `${i}`)), WIDE)!;
    const args = burnArgs(WIDE, sheets);
    const io = ["-protocol_whitelist", "file,pipe", "-threads", "2", "-f"];
    expect(args.slice(0, args.indexOf("-filter_complex"))).toEqual([
      ...["-nostdin", "-hide_banner", "-nostats", "-v", "error", "-filter_threads", "1"],
      ...["-filter_complex_threads", "1", "-progress", "pipe:1"],
      ...[...io, "concat", "-safe", "1", "-i", "list.ffconcat"],
      ...[...io, "png_pipe", "-i", "captions-0.png"],
      ...[...io, "png_pipe", "-i", "captions-1.png"],
    ]);
    expect(args.slice(-1)).toEqual(["burned.mp4"]);
  });
});

// ---------------------------------------------------------------- the real browser

/** In CI only the shard of the tag `browser` has the shell, and there it must be. */
const needBrowser = () => {
  if (BROWSER) return true;
  if (process.env.CI) throw new Error("CI must install the headless shell (playwright install)");
  return false;
};
function renderer(o: Partial<RendererOptions> = {}) {
  const tmpDir = tmp();
  const blocked: string[] = [];
  const connects: string[] = [];
  const r = new Renderer({
    browser: BROWSER,
    launcher: darwin ? sandboxedLauncher : unsandboxedLauncher,
    tmpDir,
    egress: {
      lookup: async (host: string) => (connects.push(host), []),
    },
    ...o,
    limits: { timeoutMs: 60_000, sampleTimeoutMs: 15_000, ...o.limits },
    test: { blocked: (u) => blocked.push(u), ...o.test },
  });
  closers.push(() => r.close());
  return { r, blocked, connects, left: () => [liveRenderCount(), fs.readdirSync(tmpDir)] };
}
const png = (r: RenderResult) => {
  if (!r.ok) throw new Error(`render failed: ${r.code}`);
  return r.body;
};
/** Each row of a page as the browser laid it out: its text, its box in the row, its lines, the words it broke. */
type Row = { text: string; inside: boolean; lines: number; broken: string[] };
const LAYOUT = `JSON.stringify([...document.querySelectorAll("p")].slice(1).map((p) => {
  const span = p.querySelector("span"), row = p.getBoundingClientRect(), box = span.getBoundingClientRect();
  const tops = (from, to) => {
    const r = document.createRange();
    r.setStart(span.firstChild, from);
    r.setEnd(span.firstChild, to);
    return new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
  };
  const text = span.textContent, style = getComputedStyle(span);
  return {
    text,
    inside: box.left >= 0 && box.right <= row.right + 0.01 && box.top >= row.top && box.bottom <= row.bottom + 0.01 &&
      span.scrollWidth <= Math.ceil(box.width),
    lines: Math.round((box.height - 2 * parseFloat(style.paddingTop)) / parseFloat(style.lineHeight)),
    broken: [...text.matchAll(/[^ \\n]+/g)].filter((m) => tops(m.index, m.index + m[0].length).size > 1).map((m) => m[0]),
  };
}))`;
type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;
const ask = async (send: Send, expression: string) =>
  ((await send("Runtime.evaluate", { expression })) as { result: { value: string } }).result.value;

describe("subtitles drawn by the real browser", { tags: ["browser"], timeout: 60_000 }, () => {
  it("C3 C4: in all six sizes each stays in its row, on two lines at most, its words whole", async (ctx) => {
    if (!needBrowser()) return ctx.skip();
    const pages: Row[][] = [];
    const { r } = renderer({
      test: { afterLoad: async (send) => void pages.push(JSON.parse(await ask(send, LAYOUT)) as Row[]) },
    });
    const word = "가나다라마바사아자차카타파하".repeat(2).slice(0, 20);
    const texts = [
      "짧은 자막",
      "옛날 눈 덮인 산골 마을에 등불을 만드는 아이가",
      "the light never went out again in town",
      "가족 👩‍👧 이 함께 🏮 걸었어요 ✨",
      `${word} 끝`,
      "첫 줄\n다음 줄",
      "항목\t값",
    ];
    // How wide a letter is depends on the fonts: the widest ones that are taken are tried with this server's own.
    const full = (plan: Plan) =>
      !darwin
        ? []
        : ["도담이는 창가에 등불을 ", "MMMM WOW 100% ", "the lanterns of town ", "漢字 “괜찮아” 😀 "].map(
            (t) => {
              let n = t.length;
              while (captionLines(t.repeat(9).slice(0, n + 1), plan) <= 2 && n < t.length * 9) n++;
              return t.repeat(9).slice(0, n);
            },
          );
    for (const [width, height] of SIZES) {
      const plan = planOf(width, height);
      const list = [...texts, ...full(plan)];
      expect(captionHint(each(...list), plan)).toBeUndefined();
      const sheet = captionSheets(each(...list), plan)![0]!;
      expect([width, height, sheetFits(png(await r.render(sheetJob(sheet, plan))), sheet, plan)]).toEqual([
        width,
        height,
        true,
      ]);
      const rows = pages.pop()!;
      expect(rows.map((x) => x.text)).toEqual(list);
      expect(rows.filter((x) => !x.inside || x.lines > 2)).toEqual([]);
      // Only the one word longer than a line of the narrow sizes may be broken.
      expect(rows.flatMap((x) => x.broken).filter((w) => w !== word || width > height)).toEqual([]);
    }
  });

  it("C5: a subtitle on a third line makes another height: never taken as drawn", async (ctx) => {
    if (!needBrowser()) return ctx.skip();
    const { r } = renderer();
    for (const text of ["가\n나\n다", "가".repeat(80)]) {
      const sheet = captionSheets(each("짧음", text), WIDE)![0]!;
      const body = png(await r.render(sheetJob(sheet, WIDE)));
      expect([text, sheetFits(body, sheet, WIDE)]).toEqual([text, false]);
    }
  });

  it("C6: tags and scripts are shown as text, nothing is asked for; the sheet is see-through", async (ctx) => {
    if (!needBrowser()) return ctx.skip();
    const seen: string[] = [];
    const { r, blocked, connects, left } = renderer({
      test: {
        afterLoad: async (send) =>
          void seen.push(
            await ask(
              send,
              `document.body.innerText + "|" + document.querySelectorAll("img,script,b,a").length`,
            ),
          ),
      },
    });
    const text = `<b>굵게</b> <img src="https://example.invalid/x.png"> <script>document.title=1</script> &amp;`;
    const sheet = captionSheets(each(text), WIDE)![0]!;
    const body = png(await r.render(sheetJob(sheet, WIDE)));
    expect(seen[0]!.replace(/\s+/g, " ").trim()).toBe(`${text}|0`);
    expect([blocked, connects]).toEqual([[], []]);
    expect(body[25]).toBe(6); // the PNG keeps its alpha
    expect(left()).toEqual([0, []]);
  });

  it("C6: the texts go through the mask once more just before they are drawn", async (ctx) => {
    if (!needBrowser()) return ctx.skip();
    const value = `syn-${crypto.randomBytes(12).toString("hex")}`;
    const seen: string[] = [];
    const { r } = renderer({
      limits: { concurrent: 1 },
      test: { afterLoad: async (send) => void seen.push(await ask(send, "document.body.innerText")) },
    });
    const sheet = captionSheets(each(`앞 ${value} 뒤`), WIDE)![0]!;
    const log: string[] = [];
    const draw = (name: string) => {
      const job = sheetJob(sheet, WIDE);
      const lateBody = () => (log.push(name), job.lateBody!());
      return r.render({ ...job, lateBody }).then((x) => (log.push(`${name} drawn`), x));
    };
    const both = [draw("one"), draw("two")];
    await until(() => log.length > 0);
    register(value);
    for (const x of await Promise.all(both)) expect(sheetFits(png(x), sheet, WIDE)).toBe(true);
    expect(log).toEqual(["one", "one drawn", "two", "two drawn"]);
    expect(seen.map((x) => x.trim())).toEqual([expect.any(String), "앞 [숨김] 뒤"]);
  });

  it("C6: a text that changes just before it is drawn is not drawn", async (ctx) => {
    if (!needBrowser()) return ctx.skip();
    const value = `syn-${crypto.randomBytes(12).toString("hex")}`;
    let opened = 0;
    const { r, left } = renderer({ test: { afterLoad: async () => void opened++ } });
    const sheet = captionSheets(each(`앞 ${value} 뒤`), WIDE)![0]!;
    const job = sheetJob(sheet, WIDE);
    const lateBody = () => {
      const made = job.lateBody!();
      register(value);
      return made;
    };
    expect(await r.render({ ...job, lateBody })).toEqual({ ok: false, code: "export_failed" });
    expect([opened, left()]).toEqual([0, [0, []]]);
    // Made once more, it is drawn with what is known now; a page of its own is masked and drawn as before.
    expect(sheetFits(png(await r.render(job)), sheet, WIDE)).toBe(true);
    const doc = { ...job.doc, body: `<p>${value}</p>` };
    expect((await r.render({ format: "png", scripts: false, doc })).ok).toBe(true);
    expect(opened).toBe(2);
  });

  it("C5: no page to draw: the render fails and leaves nothing", async (ctx) => {
    if (!needBrowser()) return ctx.skip();
    const { r, left } = renderer();
    const sheet = captionSheets(each("자막"), WIDE)![0]!;
    const none: RenderJob = { ...sheetJob(sheet, WIDE), lateBody: () => undefined };
    expect(await r.render(none)).toEqual({ ok: false, code: "export_failed" });
    expect(left()).toEqual([0, []]);
  });
});

// ---------------------------------------------------------------- with the real ffmpeg (a Mac that has it)

const REAL = { tags: ["browser"], timeout: 60_000 };
describe.skipIf(!HAVE_FFMPEG || !BROWSER)("a video with its subtitles in the picture", REAL, () => {
  /** A program of the test itself: ended for good when it does not end. */
  const END = { timeout: 30_000, killSignal: "SIGKILL" } as const;
  const ff = (...a: string[]) =>
    execFileSync(FFMPEG, ["-nostdin", "-v", "error", ...a], { maxBuffer: 1 << 30, ...END });
  const ROW = 144;

  /** Two pictures of one grey each: what is darker or brighter in the result is a subtitle. */
  async function compose(
    r: Pick<Renderer, "render">,
    timeline: Partial<ComposeTimeline>,
    o: { signal?: AbortSignal } = {},
  ): Promise<{ out: ComposeOutcome; dir: string; runs: RunIsolatedOptions[] }> {
    const runs: RunIsolatedOptions[] = [];
    const composer = sandboxedComposer({
      dataDir: tmp(),
      ffmpegPath: FFMPEG,
      renderer: () => r,
      run: (x) => (runs.push(x), runIsolated(x)),
    })!;
    expect(composer.draws!()).toBe(true);
    const dir = composer.workdir();
    const inputs = [];
    for (const [fileId, grey] of [
      ["a", "0x707070"],
      ["b", "0x909090"],
    ] as const) {
      const name = `in-${fileId}.png`;
      const file = path.join(dir, "in", name);
      ff("-f", "lavfi", "-i", `color=c=${grey}:s=320x180`, "-frames:v", "1", file);
      const p = await composer.probe(file, "png");
      if (!p.ok) throw new Error(p.reason);
      inputs.push({ ...p.info, fileId, name });
    }
    const out = await composer.compose({
      dir,
      timeline: { clips: [], burnSubtitles: true, ...timeline } as ComposeTimeline,
      inputs,
      signal: o.signal ?? new AbortController().signal,
      deadlineAt: Date.now() + 50_000,
      onProgress: () => {},
    });
    return { out, dir, runs };
  }
  /** Per frame, the subtitle's box (left, right) and its top, in points of the result; null: none. */
  function boxes(out: ComposeOutcome, width: number, height: number) {
    if (!out.ok) throw new Error(out.code);
    const raw = ff("-i", out.file, "-map", "0:v", "-vf", "format=gray", "-f", "rawvideo", "-");
    const size = width * height;
    return Array.from({ length: raw.length / size }, (_, n) => {
      const cols = new Uint16Array(width);
      const rows = new Uint16Array(height);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const v = raw[n * size + y * width + x]!;
          if (v > 75 && v < 165) continue;
          cols[x]!++;
          rows[y]!++;
        }
      // A few points alone are the encoder's (a scene that dissolves), not a subtitle's side.
      const side = (k: number) => k >= 12;
      if (!cols.some(side)) return null;
      return [cols.findIndex(side), cols.findLastIndex(side), rows.findIndex(side), rows.findLastIndex(side)];
    });
  }
  const shownFrames = (b: (number[] | null)[]) => b.flatMap((x, n) => (x ? [n] : []));
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => from + k);

  it.each(["slideleft", "dissolve", "wiperight"] as const)(
    "C2: on its frames and in its place while the scene changes (%s); no subtitle track",
    async (type) => {
      const { out, dir, runs } = await compose(renderer().r, {
        clips: [
          { fileId: "a", durationSec: 1, fit: "crop", transition: { type, durationSec: 0.5 } },
          { fileId: "b", durationSec: 1, fit: "crop" },
        ],
        subtitles: [{ startSec: 0.4, endSec: 1.2, text: "장면이 바뀌어도 그대로예요." }],
      });
      const all = boxes(out, 1280, 720);
      expect(all).toHaveLength(45);
      expect(shownFrames(all)).toEqual(range(12, 36));
      for (let k = 0; k < 4; k++) {
        const at = all.flatMap((b) => (b ? [b[k]!] : []));
        expect(Math.max(...at) - Math.min(...at)).toBeLessThanOrEqual(2);
      }
      const [x1, x2, y1, y2] = all[20]!;
      expect(Math.abs(x1! + x2! - 1279)).toBeLessThanOrEqual(4); // in the middle
      expect([y1! >= 720 - 36 - ROW, y2! <= 720 - 36]).toEqual([true, true]);
      const show = ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0"];
      const streams = execFileSync(FFPROBE, [...show, (out as { file: string }).file], END);
      expect(streams.toString().trim().split("\n")).toEqual(["video", "audio"]);
      // Laid over from what was made before, in its own folder: the inputs are not read again.
      const work = [path.join(dir, "work")];
      const over = runs.filter((x) => x.args.at(-1) === "burned.mp4");
      expect(over.map((x) => [x.read, x.write])).toEqual([[work, work]]);
    },
  );

  it("C2: a subtitle in the last frame of 31, and two in the last two of 30", async () => {
    const { r } = renderer();
    for (const [sec, subtitles, frames] of [
      [31 / 30, [{ startSec: 1.031, endSec: 1.032, text: "끝" }], [30]],
      [
        1,
        [
          { startSec: 0.955, endSec: 0.995, text: "하나" },
          { startSec: 0.996, endSec: 0.999, text: "둘이서 함께 갔어요" },
        ],
        [28, 29],
      ],
    ] as const) {
      const { out } = await compose(r, {
        clips: [{ fileId: "a", durationSec: sec, fit: "crop" }],
        subtitles: [...subtitles],
      });
      const all = boxes(out, 1280, 720);
      expect(shownFrames(all)).toEqual(frames);
      const widths = frames.map((n) => all[n]![1]! - all[n]![0]!);
      expect(widths).toEqual(widths.toSorted((a, b) => a - b));
      expect(new Set(widths).size).toBe(frames.length);
    }
  });

  it("C2: 9:16 at 1080p, over the edge of a sheet: every frame has its own subtitle", async () => {
    const len = (i: number) => 1 + (i % 7);
    const { out } = await compose(renderer().r, {
      output: { resolution: "1080p", aspectRatio: "9:16" },
      clips: [{ fileId: "a", durationSec: 2, fit: "crop" }],
      subtitles: range(0, 30).map((i) => ({
        startSec: i / 15,
        endSec: (i + 1) / 15,
        text: "가".repeat(len(i)),
      })),
    });
    const all = boxes(out, 1080, 1920);
    const width = (n: number) => all[n]![1]! - all[n]![0]!;
    expect(all).toHaveLength(60);
    expect(shownFrames(all)).toHaveLength(60);
    for (const n of range(0, 60)) {
      const same = 2 * ((n >> 1) % 7);
      expect([n, Math.abs(width(n) - width(same)) <= 4]).toEqual([n, true]);
    }
    expect(range(1, 7).every((k) => width(2 * k) > width(2 * k - 2) + 30)).toBe(true);
    // Above the buttons a phone app lays over an upright picture (14 %).
    expect(all.every((b) => b![3]! <= 1920 - Math.round(1920 * 0.14))).toBe(true);
  });

  const scene = { clips: [{ fileId: "a", durationSec: 2, fit: "crop" as const }] };
  const files = (dir: string) => [
    fs.readdirSync(path.join(dir, "work")).filter((f) => !f.startsWith("captions-")),
    fs.readdirSync(path.join(dir, "out")),
  ];

  it("C5: a third line, more subtitles than frames, no place in the queue: fails before the long work, no video", async () => {
    let busy = false;
    const release: (() => void)[] = [];
    const { r, left } = renderer({
      limits: { concurrent: 1, queue: 0 },
      test: { afterLoad: async () => (busy ? new Promise<void>((go) => release.push(go)) : undefined) },
    });
    const fails = async (subtitles: Cue[]) => {
      const { out, dir } = await compose(r, { ...scene, subtitles });
      expect(out).toEqual({ ok: false, code: "compose_captions_failed" });
      expect(files(dir)).toEqual([[], []]);
    };
    await fails([{ startSec: 0, endSec: 1, text: "가\n나\n다" }]);
    await fails(range(0, 70).map((i) => ({ startSec: i / 40, endSec: (i + 1) / 40, text: "자막" })));
    expect(left()).toEqual([0, []]);
    busy = true;
    const sheet = captionSheets(each("앞의 것"), WIDE)![0]!;
    const other = r.render(sheetJob(sheet, WIDE));
    await until(() => release.length > 0);
    await fails([{ startSec: 0, endSec: 1, text: "자막" }]);
    release[0]!();
    expect((await other).ok).toBe(true);
    expect(left()).toEqual([0, []]);
  });

  it.each(["waiting", "drawing"] as const)(
    "C5: stopped while a sheet is %s: no other sheet, no video, nothing left",
    async (when) => {
      const release: (() => void)[] = [];
      let drawn = 0;
      const { r, left } = renderer({
        limits: { concurrent: 1 },
        test: {
          launched: () => void drawn++,
          afterLoad: async () => new Promise<void>((go) => release.push(go)),
        },
      });
      const held = (n: number) => until(() => release.length >= n);
      const sheet = captionSheets(each("앞의 것"), WIDE)![0]!;
      const other = when === "waiting" ? r.render(sheetJob(sheet, WIDE)) : undefined;
      if (other) await held(1);
      const stop = new AbortController();
      // A render that was asked for has its place, drawn or in the queue, when the call is back.
      let asked = 0;
      const render: Renderer["render"] = (job) => {
        const drawing = r.render(job);
        asked++;
        return drawing;
      };
      const run = compose(
        { render },
        {
          ...scene,
          subtitles: range(0, 50).map((i) => ({ startSec: i / 30, endSec: (i + 1) / 30, text: `${i}` })),
        },
        { signal: stop.signal },
      );
      await until(() => asked === 1);
      if (!other) await held(1);
      stop.abort();
      if (other) {
        release[0]!();
        await held(2);
        release[1]!();
      } else release[0]!();
      const { out, dir } = await run;
      await other;
      expect(out).toEqual({ ok: false, code: "compose_failed" });
      expect(files(dir)).toEqual([[], []]);
      expect([asked, drawn]).toEqual([1, other ? 2 : 1]); // 50 of them take two sheets: the second is never drawn
      expect(left()).toEqual([0, []]);
    },
  );
});
