import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { MOTION_LIMITS } from "@agentlee/shared";
import type { Composer } from "../media/compose-run.js";
import { makeScratchDir, sweepScratch } from "../media/speech-audio.js";
import { removeTree } from "../python/service.js";
import { storagePaths } from "../storage/paths.js";
import type { ExportCode, Renderer } from "./export.js";
import type { Served } from "./serve.js";

export const MOTION_VIDEO_LIMITS = {
  /** Everything: the waits for a slot, the frames, the file. Past it all of it is stopped. */
  timeoutMs: 90_000,
  /** One render's share; then its slot goes to whoever waits. */
  budgetMs: 12_000,
  retryMs: 1000,
  maxFrameBytes: 400 * 1024 * 1024,
  maxFileBytes: 32 * 1024 * 1024,
};
export type MotionVideo = { ok: true; body: Buffer } | { ok: false; code: Exclude<ExportCode, "export_ok"> };

/**
 * A moving picture as an MP4 (#758), one at a time on this server: its frames by the isolated browser, a share at a
 * time, then the sandboxed ffmpeg. Who asks for the same page meanwhile waits for the same file; nothing is kept once
 * it is made. One deadline ends the wait, the render and the programs alike; the answer comes, and the next may start,
 * only after they are gone and the folder with them.
 */
export class MotionVideos {
  private now: { key: string; made: Promise<MotionVideo>; stop: AbortController } | undefined;
  private closed = false;
  /** False until every folder left behind is gone: tried again before the next one is made. */
  private swept = false;
  private readonly limits: typeof MOTION_VIDEO_LIMITS;

  constructor(
    private readonly o: {
      dataDir: string;
      renderer: Pick<Renderer, "render">;
      /** Undefined while this server cannot make one (no browser, no ffmpeg, or not checked yet). */
      composer: () => Composer | undefined;
      limits?: Partial<typeof MOTION_VIDEO_LIMITS>;
      /** A folder could not be removed (`media.sweep_failed`). */
      onLeft?: () => void;
    },
  ) {
    this.limits = { ...MOTION_VIDEO_LIMITS, ...o.limits };
  }

  /** Whether one can be made here now: its button is offered only then. */
  get ready(): boolean {
    return !this.closed && !!this.o.composer();
  }

  /** Folders left behind, by an earlier process or a removal that failed (none is in use when this is called). */
  sweep(): void {
    this.swept = sweepScratch(this.o.dataDir, storagePaths(this.o.dataDir).motionScratch);
    if (!this.swept) this.o.onLeft?.();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.now?.stop.abort();
    await this.now?.made;
  }

  /** `doc`: the page as served for an export (known secrets masked). */
  make(doc: Served, seconds: number): Promise<MotionVideo> {
    const key = crypto.createHash("sha256").update(doc.body).digest("hex");
    if (this.now?.key === key) return this.now.made;
    if (this.now) return Promise.resolve({ ok: false, code: "export_busy" });
    const composer = this.o.composer();
    if (!composer || this.closed) return Promise.resolve({ ok: false, code: "export_unavailable" });
    const stop = new AbortController();
    const deadlineAt = Date.now() + this.limits.timeoutMs;
    const timer = setTimeout(() => stop.abort(), this.limits.timeoutMs);
    const made = this.run(composer, doc, seconds * MOTION_LIMITS.fps, stop.signal, deadlineAt)
      .catch((): MotionVideo => ({ ok: false, code: "export_failed" }))
      .then((r): MotionVideo =>
        !r.ok && Date.now() >= deadlineAt ? { ok: false, code: "export_timeout" } : r,
      )
      .finally(() => {
        clearTimeout(timer);
        this.now = undefined;
      });
    this.now = { key, made, stop };
    return made;
  }

  private async run(
    composer: Composer,
    doc: Served,
    count: number,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<MotionVideo> {
    if (!this.swept) this.sweep();
    const dir = makeScratchDir(this.o.dataDir, storagePaths(this.o.dataDir).motionScratch);
    try {
      let bytes = 0;
      const onFrame = (n: number, png: Buffer) => {
        bytes += png.length;
        if (bytes > this.limits.maxFrameBytes) throw new Error("too many bytes");
        const name = `f-${String(n).padStart(5, "0")}.png`;
        fs.writeFileSync(path.join(dir, name), png, { flag: "wx", mode: 0o600 });
      };
      for (let from = 0; from < count;) {
        signal.throwIfAborted();
        const frames = { from, to: count, budgetMs: this.limits.budgetMs, onFrame };
        const r = await this.o.renderer.render({ format: "png", doc, scripts: true, frames, signal });
        if (r.ok) from = r.next!;
        else if (r.code === "export_busy") await wait(this.limits.retryMs, undefined, { signal });
        else return bytes > this.limits.maxFrameBytes ? { ok: false, code: "export_limit" } : r;
      }
      const file = await composer.frames({ dir, count, signal, deadlineAt });
      if (!file) return { ok: false, code: "export_failed" };
      if (fs.statSync(file).size > this.limits.maxFileBytes) return { ok: false, code: "export_limit" };
      return { ok: true, body: fs.readFileSync(file) };
    } finally {
      // The file is given all the same; the folder is tried again, as the video jobs' are.
      if (!removeTree(dir)) this.swept = false;
    }
  }
}
